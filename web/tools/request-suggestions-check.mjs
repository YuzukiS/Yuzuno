// R-72 (YN-259) in Chromium, every API answered here (no Core, no daily data), through the production build: the
// follow-ups a request's newest delivery suggests, beside Confirm done.
//  - Needs you and the request's block on its project's page show the same suggestions, from Core's one record: two
//    for R-1, one for R-2, none for R-3 (a delivery that suggested none) and none for R-4 (read from an older Core);
//  - picking one opens the request's follow-up in the composer with its words, which the user may change; nothing is
//    sent, nothing confirmed, and the request still waits for them in Needs you and on its page;
//  - picked while the draft holds something of the user's own (words, or a follow-up of another request), the draft is
//    never changed unasked: kept, its words and the request it follows up stay; or replaced, or added after, from the
//    block as from Needs you;
//  - R-2 is answered with no card (the front desk's direct answer), its answer's note suggesting one;
//  - only an explicit send follows the request up, as a follow-up without a suggestion does: Core's next read takes
//    its acceptance back, and neither view shows its suggestions any more;
//  - Confirm done is its own, whatever was picked: one confirmation with the delivery shown, no follow-up with it;
//  - a new delivery shows only its own suggestion, never the round before's;
//  - in English and Chinese, on a desktop (1440) and a phone (390): nothing is wider than the window, the suggestions
//    stay inside their card, and a phone's are a touch target.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> [YUZUNO_BROWSER_BIN=/usr/sbin/chromium] node tools/request-suggestions-check.mjs
// Synthetic names and data only.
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
const ORIGIN = "http://127.0.0.1:47395";
const WS = "ws-suggest";
const report = { task: "YN-259", runs: [], confirms: [], replies: [], writes: [], unexpected: [], errors: [] };
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const base = {
  harness: "codex", model: "gpt-6", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas",
};
const agents = [{ ...base, id: "l", name: "lead-1", kind: "lead", projectId: "p-dev" }];
const projects = [{ id: "p-dev", name: "Atlas app", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const owner = { agentId: "l", name: "lead-1", state: "active" };
const desk = { agentId: "l", name: "lead-1" };
const body = (text) => ({ root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["t"] }, t: { type: "Markdown", props: { text } } } });
const doneTask = { id: "YN-90", title: "Settings layout", shortName: "Settings layout", status: "done", archived: false };
const reportSection = {
  id: 301, key: "yn-90", kind: "report", title: "Settings layout v2", version: 2, owner, updatedAt: at(25), updatedTurnId: "t1",
  body: body("Layout B ships with the new spacing. The copy pass follows in YN-92."), attachments: [], refs: {}, seen: null, history: false,
  card: { task: doneTask, responsible: null },
};

// What each delivery suggests, in the run's language: Core keeps the words its Agent gave.
const SUGGEST = {
  en: {
    r1: ["Add an offline recovery test", "Check the layout on a 320px phone and on a tablet held sideways"],
    r2: ["Export only the selected rows too"],
    again: ["Add a column picker before the export"],
    mine: "Make the spacing a little tighter",
    more: " on the settings page",
  },
  "zh-Hans": {
    r1: ["补一个断网恢复的测试", "在 320 像素宽的手机和横放的平板上再看一遍布局"],
    r2: ["也支持只导出选中的行"],
    again: ["导出前加一个选列的开关"],
    mine: "间距再紧一点",
    more: "，设置页也一样",
  },
};
const words = {
  en: { label: "Suggested follow-ups", group: (n) => `Suggested follow-ups for R-${n}`, confirm: "Confirm done", follow: "Follow up",
    quoting: (n, title) => `Follow-up to R-${n} “${title}”`, ask: (n) => `Your draft already has words. Use the suggestion for R-${n}?`,
    other: (m, n) => `Your draft follows up R-${m}. Use the suggestion for R-${n} instead?`,
    keep: "Keep my draft", replace: "Replace", add: "Add after" },
  "zh-Hans": { label: "建议追问", group: (n) => `R-${n} 的建议追问`, confirm: "确认完成", follow: "继续跟进",
    quoting: (n, title) => `补充 R-${n}「${title}」`, ask: (n) => `草稿里已有文字。要用 R-${n} 的建议吗？`,
    other: (m, n) => `草稿是对 R-${m} 的追问。改用 R-${n} 的建议吗？`,
    keep: "保留草稿", replace: "替换", add: "加在后面" },
};

const suggestion = (task, resultId, reportedAt, items) => ({ task, resultId, note: null, reportedAt, items });
// A direct answer's: its note's (project_requests/suggested.rs).
const answered = (note, reportedAt, items) => ({ task: null, resultId: null, note, reportedAt, items });
const accept = (n, title, result, delivered, extra = {}) => ({ kind: "request", projectId: "p-dev", projectName: "Atlas app", agentId: "l",
  agentName: "lead-1", n, title, untitled: false, result, since: delivered, deliveredAt: delivered, ...extra });
const request = (n, title, extra) => ({
  id: `q-${n}`, n, text: `${title}, please`, textBlocks: null, images: [], files: [], title, createdAt: at(300), messageId: `m${n}`,
  frontAgentId: "l", delivery: "accepted", replies: [], routes: [], cards: [], progress: { cards: 0, ended: 0 }, lines: [], ...extra,
});

function fixture(language) {
  const s = SUGGEST[language];
  const delivered = { 1: at(25), 2: at(18), 3: at(12), 4: at(8) };
  const r1 = suggestion("YN-90", "r-90", delivered[1], s.r1);
  const r2 = answered(1, delivered[2], s.r2);
  const note = (text, minutes) => [{ n: 1, note: text, by: desk, at: at(minutes), replyTo: [] }];
  return {
    home: {
      generatedAt: at(0),
      order: ["p-dev"],
      needsYou: [
        accept(1, "Settings page layout", { kind: "report", task: "YN-90", title: "Settings layout v2", key: "yn-90", sectionId: 301, version: 2, currentVersion: 2 },
          delivered[1], { suggestedFollowUps: r1 }),
        accept(2, "Export as CSV", { kind: "note", text: "CSV export shipped in 0.4." }, delivered[2], { suggestedFollowUps: r2 }),
        accept(3, "Import contacts", { kind: "note", text: "Contacts import from a vCard file." }, delivered[3], { suggestedFollowUps: null }),
        // From an older Core: no such field.
        accept(4, "Dark mode", { kind: "note", text: "Dark mode follows the system." }, delivered[4]),
      ],
      projects: [
        { project: { id: "p-dev", name: "Atlas app" }, contentEditors: { version: 1, editorAgentIds: ["l"] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
          errors: [], pending: [], jobs: [], missing: [], unseen: 1, brief: { version: 4, sections: [reportSection], history: [] } },
      ],
    },
    requests: [
      request(4, "Dark mode", { state: "answered", deliveredAt: delivered[4], notes: note("Dark mode follows the system.", 8) }),
      request(3, "Import contacts", { state: "answered", deliveredAt: delivered[3], reopenedBy: null, suggestedFollowUps: null,
        notes: note("Contacts import from a vCard file.", 12) }),
      request(2, "Export as CSV", { state: "answered", deliveredAt: delivered[2], reopenedBy: null, suggestedFollowUps: r2,
        notes: note("CSV export shipped in 0.4.", 18) }),
      request(1, "Settings page layout", {
        state: "ended", progress: { cards: 1, ended: 1 }, deliveredAt: delivered[1], reopenedBy: null, suggestedFollowUps: r1,
        notes: [{ n: 1, note: "YN-90 takes it.", by: desk, at: at(290), replyTo: [] }],
        cards: [{ sectionId: 301, key: "yn-90", title: "Settings layout v2", live: true, task: { id: "YN-90", status: "done", archived: false }, responsible: null,
          result: { id: "r-90", status: "done", reportedAt: delivered[1] },
          deliverables: { resultId: "r-90", reportedAt: delivered[1], items: [{ kind: "report", title: "Settings layout v2", note: null, key: "yn-90", version: 2, sectionId: 301, state: "live", currentVersion: 2 }] } }],
      }),
    ],
  };
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [];
for (const language of ["en", "zh-Hans"])
  for (const [name, viewport, phone] of [["1440", { width: 1440, height: 1000 }, false], ["phone-390", { width: 390, height: 844 }, true]])
    runs.push({ name: `${language === "en" ? "en" : "zh"}-${name}`, viewport, phone, language });
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "request-suggestions-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.writes, [], "nothing written but the follow-up sent and the confirmation");
for (const run of runs) {
  assert.deepEqual(report.replies.filter((r) => r.run === run.name).map((r) => r.path), ["/api/projects/p-dev/requests/2/replies"], run.name);
  assert.deepEqual(report.confirms.filter((c) => c.run === run.name).map((c) => c.path), ["/api/projects/p-dev/requests/1/confirm"], run.name);
}
console.log(`request-suggestions-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const state = fixture(run.language);
  const s = SUGGEST[run.language];
  const w = words[run.language];
  // `api` and `console` are what the page asked and said: kept to tell why a step failed.
  const result = { run: run.name, checks: [], shots: [], api: [], console: [], homeReads: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
  const context = await browser.newContext({
    viewport: run.viewport,
    locale: run.language === "en" ? "en-US" : "zh-CN",
    timezoneId: "UTC",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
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
  }, run.language);
  await context.route("**/*", async (route) => {
    const req = route.request(), url = new URL(req.url()), method = req.method(), path = url.pathname;
    if (url.origin !== ORIGIN) {
      report.unexpected.push(req.url());
      return route.abort();
    }
    if (path.startsWith("/api/")) result.api.push(`${method} ${path}`);
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: WS }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    // Each read of Needs you, when and what Core listed, so a step can tell an earlier read still shown from a request
    // Core still lists.
    const listed = () => state.home.needsYou.filter((item) => item.kind === "request").map((item) => item.n);
    if (path === "/api/home") {
      result.homeReads.push({ path, at: Date.now(), needs: listed() });
      return route.fulfill({ json: state.home });
    }
    if (path === "/api/home/needs") {
      result.homeReads.push({ path, at: Date.now(), needs: listed() });
      return route.fulfill({ json: { generatedAt: at(0), needsYou: state.home.needsYou } });
    }
    const confirm = path.match(/^\/api\/projects\/p-dev\/requests\/(\d+)\/confirm$/);
    if (method === "POST" && confirm) {
      const n = Number(confirm[1]);
      report.confirms.push({ run: run.name, path, body: JSON.parse(req.postData() || "{}") });
      state.home.needsYou = state.home.needsYou.filter((item) => !(item.kind === "request" && item.n === n));
      const found = state.requests.find((r) => r.n === n);
      Object.assign(found, { state: "done", confirmedAt: at(0) });
      return route.fulfill({ json: { request: found } });
    }
    // A follow-up, as project_requests.rs keeps it: after the request's work ended, it takes back what was delivered,
    // so Core's next read lists it neither in Needs you nor as waiting, and shows its suggestions no more.
    const follow = path.match(/^\/api\/projects\/p-dev\/requests\/(\d+)\/replies$/);
    if (method === "POST" && follow) {
      const sent = JSON.parse(req.postData() || "{}");
      report.replies.push({ run: run.name, path, text: sent.text, at: Date.now() });
      const target = state.requests.find((r) => r.n === Number(follow[1]));
      let reply = target.replies.find((r) => r.messageId === sent.clientMessageId);
      if (!reply) {
        reply = { n: target.replies.length + 1, text: sent.text, textBlocks: null, images: [], files: [], at: new Date().toISOString(),
          messageId: sent.clientMessageId, deliveredTo: [{ agentId: "l", delivery: "accepted" }] };
        target.replies = [...target.replies, reply];
        Object.assign(target, { reopenedBy: reply.n, suggestedFollowUps: null });
        state.home.needsYou = state.home.needsYou.filter((item) => !(item.kind === "request" && item.n === target.n));
      }
      const receipt = { input: { text: sent.text, clientMessageId: sent.clientMessageId }, status: "accepted", turnId: "t2", error: null };
      return route.fulfill({ json: { reply, receipts: [receipt] } });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/projects\/[^/]+\/brief\/(opened|seen)$/.test(path)) return route.fulfill({ json: { recorded: true } });
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: {} });
      report.writes.push({ run: run.name, method, path });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    if (path === "/api/projects/p-dev/requests") return route.fulfill({ json: { requests: state.requests, hasMore: false } });
    if (path === "/api/projects/p-dev/front-desk") return route.fulfill({ json: { version: 1, agentId: "l", effectiveAgentId: "l" } });
    // An Agent's own panels are not this check's: not in the fixture, as home-card-chart-check answers them.
    if (/^\/api\/agents\/\w+\/(codex\/usage|codex\/mcp|conversation\/inputs)$/.test(path))
      return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((a) => a.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-live": { machines: [] },
      "/api/brief-refreshes": { total: { cards: 0, active: 0, weeklyRuns: 0 }, items: [] },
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
  page.on("console", (message) => message.type() === "error" && !answered404(message) && result.console.push(message.text().slice(0, 300)));
  const shot = async (name) => {
    const file = `${run.name}-${name}.png`;
    await page.screenshot({ path: join(output, file), animations: "disabled" });
    result.shots.push(file);
  };
  const tap = (locator) => (run.phone ? locator.tap() : locator.click());
  const home = async () => {
    await page.evaluate((ws) => { location.hash = `#/home?w=${ws}`; }, WS);
    await card(1).or(card(3)).first().waitFor({ timeout: 15_000 });
  };
  const card = (n) => page.locator(`.home-needs-you [data-needs-you="request:p-dev:${n}"]`);
  const block = (n) => page.locator(`[data-project-home="p-dev"] [data-request-block="${n}"]`);
  const picks = (root) => root.locator(".accept-suggestion");
  const shown = (root) => picks(root).evaluateAll((all) => all.map((b) => b.textContent));
  const field = page.locator(".home-dock [data-composer-input]");
  const offer = page.locator(".home-dock .project-talk-offer");
  // The composer's words, a line a line (CodeMirror's), and the draft this device keeps for the project.
  const composed = () => field.evaluate((el) => [...el.querySelectorAll(".cm-line")].map((line) => line.textContent).join("\n"));
  const draft = () => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem("yuzuno.project-talk-drafts.v1") || "{}"))[0] ?? null);
  const quoting = () => page.locator(".home-dock .project-talk-quoting span").first().textContent().then((t) => t.trim());
  const written = (words) => page.waitForFunction((words) => {
    const el = document.querySelector(".home-dock [data-composer-input]");
    return el && [...el.querySelectorAll(".cm-line")].map((line) => line.textContent).join("\n") === words;
  }, words, { timeout: 10_000 });
  const until = async (done, what, timeout = 10_000) => {
    for (const end = Date.now() + timeout; !done(); await new Promise((r) => setTimeout(r, 50)))
      assert.ok(Date.now() < end, `waited for ${what}`);
  };
  const sentSoFar = () => report.replies.filter((r) => r.run === run.name).length + report.confirms.filter((c) => c.run === run.name).length;
  const groupOf = (n) => block(n).evaluate((el) => el.closest(".request-group")?.dataset.group ?? null);
  // Nothing wider than the window, each suggestion inside its card or block, and on a phone a touch target.
  const fits = async () => {
    const seen = await page.evaluate(() => {
      const view = document.querySelector(".home-view");
      const edge = (view ?? document.body).getBoundingClientRect().right;
      const over = [...document.querySelectorAll(".home-needs-you, .home-request-accept, .home-request-accept *, .request-blocks, .accept-suggestions, .accept-suggestions *, .project-talk-offer, .project-talk-offer *, .project-talk-quoting")]
        .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > edge + 1)
        .map((el) => `${el.className}: ${Math.round(el.getBoundingClientRect().right)} > ${Math.round(edge)}`);
      const outside = [...document.querySelectorAll(".accept-suggestion")].filter((el) => el.getBoundingClientRect().width > 0).flatMap((el) => {
        const box = el.closest(".home-request-accept, [data-request-block]").getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return r.left < box.left - 1 || r.right > box.right + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1 ? [el.textContent] : [];
      });
      const heights = [...document.querySelectorAll(".accept-suggestion")].filter((el) => el.getBoundingClientRect().width > 0)
        .map((el) => Math.round(el.getBoundingClientRect().height));
      return { page: document.scrollingElement.scrollWidth, window: innerWidth, over, outside, heights };
    });
    assert.ok(seen.page <= seen.window + 1, JSON.stringify(seen));
    assert.deepEqual(seen.over, [], JSON.stringify(seen));
    assert.deepEqual(seen.outside, [], JSON.stringify(seen));
    if (run.phone) assert.ok(seen.heights.every((h) => h >= 36), `a phone's touch target: ${JSON.stringify(seen.heights)}`);
    return seen;
  };
  try {
    await page.goto(`${ORIGIN}/#/home?w=${WS}`);
    await card(1).waitFor({ timeout: 15_000 });
    await card(4).waitFor({ timeout: 5_000 });

    // 1. Needs you: two suggestions for R-1, one for R-2, none for a delivery with none (R-3) or from an older Core (R-4);
    // Confirm done and Follow up stay as they were.
    const listed = {};
    for (const n of [1, 2, 3, 4]) listed[n] = await shown(card(n));
    assert.deepEqual(listed, { 1: s.r1, 2: s.r2, 3: [], 4: [] });
    assert.equal(await card(1).locator(".accept-suggestions-label").textContent(), w.label);
    assert.equal(await card(1).locator(".accept-suggestions").getAttribute("aria-label"), w.group(1));
    for (const n of [1, 2, 3, 4]) {
      assert.equal(await card(n).locator('[data-action="confirm"]').textContent(), w.confirm, `R-${n}: Confirm done`);
      assert.equal(await card(n).locator('[data-action="follow"]').textContent(), w.follow, `R-${n}: Follow up`);
    }
    await card(1).scrollIntoViewIfNeeded();
    const homeFit = await fits();
    await shot("needs-you");
    pass("Needs you: 2, 1 and 0 suggestions as each delivery gave them, none from an older Core, beside Confirm done and Follow up", { listed, homeFit });

    // 2. Picked in Needs you: R-1's follow-up on its project's page, those words in the composer; nothing sent, R-1 still
    // waits, its block showing the same two.
    await tap(picks(card(1)).first());
    await page.locator(".home-dock .project-talk-quoting").waitFor({ timeout: 15_000 });
    await written(s.r1[0]);
    assert.equal(await quoting(), w.quoting(1, "Settings page layout"));
    assert.deepEqual(await draft().then((d) => [d?.text, d?.quote]), [s.r1[0], 1], "kept as the draft");
    await block(1).waitFor({ timeout: 5_000 });
    assert.equal(await groupOf(1), "needs", "still waiting for the user");
    assert.deepEqual(await shown(block(1)), s.r1, "its block: the same two");
    assert.deepEqual(await shown(block(2)), s.r2, "R-2's block: its one");
    assert.deepEqual([await shown(block(3)), await shown(block(4))], [[], []], "none for R-3 and R-4");
    assert.equal(sentSoFar(), 0, "nothing sent, nothing confirmed");
    await block(1).scrollIntoViewIfNeeded();
    const pageFit = await fits();
    await shot("picked-on-page");
    pass("a suggestion picked in Needs you: the follow-up on its page with its words, nothing sent, the block the same", { pageFit });

    // 3. The words are the user's to change: typed after them, still nothing sent.
    await field.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(s.more);
    await written(`${s.r1[0]}${s.more}`);
    assert.equal(sentSoFar(), 0);
    pass("the suggestion's words are changed in the composer like any draft, nothing sent");

    // 4. The other suggestion picked on the block while the draft has words of its own: asked first; kept, nothing changes;
    // asked again, replaced.
    const mine = `${s.r1[0]}${s.more}`;
    await tap(picks(block(1)).nth(1));
    await offer.waitFor({ timeout: 5_000 });
    assert.equal(await composed(), mine, "unchanged until they choose");
    assert.match(await offer.textContent(), new RegExp(w.ask(1).replace(/[?？.]/g, "\\$&")));
    assert.ok((await offer.textContent()).includes(s.r1[1]), "the suggestion it would use");
    await offer.scrollIntoViewIfNeeded();
    await fits();
    await shot("draft-asked");
    await tap(offer.locator('[data-offer="keep"]'));
    await offer.waitFor({ state: "detached", timeout: 5_000 });
    assert.equal(await composed(), mine, "kept");
    await tap(picks(block(1)).nth(1));
    await offer.waitFor({ timeout: 5_000 });
    await tap(offer.locator('[data-offer="replace"]'));
    await written(s.r1[1]);
    assert.deepEqual(await draft().then((d) => [d?.text, d?.quote]), [s.r1[1], 1]);
    assert.equal(sentSoFar(), 0);
    pass("picked over the user's own words: asked first, kept as it was, or replaced when they choose");

    // 5. From Needs you again, for R-2, over R-1's draft: asked on the page as well. Kept: R-1's words and R-1 stay.
    // Asked again, added after: it follows R-2 up.
    await home();
    assert.deepEqual(await shown(card(1)), s.r1, "R-1 still waits in Needs you, its two unchanged");
    await tap(picks(card(2)).first());
    await offer.waitFor({ timeout: 15_000 });
    assert.equal(await offer.locator("span").first().textContent(), w.other(1, 2));
    assert.equal(await composed(), s.r1[1], "R-1's draft unchanged");
    assert.equal(await quoting(), w.quoting(1, "Settings page layout"), "still following R-1 up until they choose");
    await fits();
    await shot("other-draft-asked");
    await tap(offer.locator('[data-offer="keep"]'));
    await offer.waitFor({ state: "detached", timeout: 5_000 });
    assert.deepEqual([await composed(), await quoting()], [s.r1[1], w.quoting(1, "Settings page layout")], "kept: R-1's, as it was");
    assert.deepEqual(await draft().then((d) => [d?.text, d?.quote]), [s.r1[1], 1]);
    await home();
    await tap(picks(card(2)).first());
    await offer.waitFor({ timeout: 15_000 });
    await tap(offer.locator('[data-offer="add"]'));
    await written(`${s.r1[1]}\n${s.r2[0]}`);
    assert.equal(await quoting(), w.quoting(2, "Export as CSV"));
    assert.equal(sentSoFar(), 0);
    await shot("added-after");
    pass("picked in Needs you over another request's draft: asked on the page, kept as it was, or added after to follow it up");

    // 6. Sent, explicitly: R-2 followed up as any follow-up is; Core's next read takes its acceptance back, and neither its
    // block nor Needs you shows its suggestion.
    if (run.phone) await tap(page.locator(".home-dock .project-talk-send"));
    else {
      await field.click();
      await page.keyboard.press("Enter");
    }
    await until(() => report.replies.some((r) => r.run === run.name), "the follow-up sent");
    await page.waitForFunction(() => document.querySelector(".home-dock .project-talk-compose")?.dataset.state !== "sending", null, { timeout: 10_000 });
    // As Core says once it keeps a follow-up.
    await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
    await page.waitForFunction(() => !document.querySelector('[data-project-home="p-dev"] [data-request-block="2"] .accept-suggestions'), null, { timeout: 10_000 });
    const replied = report.replies.filter((r) => r.run === run.name);
    assert.deepEqual(replied.map((r) => [r.path, r.text]), [["/api/projects/p-dev/requests/2/replies", `${s.r1[1]}\n${s.r2[0]}`]]);
    assert.equal(await block(2).locator('.request-block-action[data-action="confirm"]').count(), 0, "nothing to confirm until a new delivery");
    assert.deepEqual(await shown(block(1)), s.r1, "R-1 waits as it did");
    await block(2).scrollIntoViewIfNeeded();
    await shot("sent");
    // Home reads Core again for the event, a quarter second after it (App.tsx, scope "requests"). Core's list after the
    // follow-up no longer has R-2, and Needs you drops it once that read is answered; until then Home shows its read
    // from before, which is recorded below as what the page showed on the way back.
    const sentAt = replied[0].at;
    await home();
    const onReturn = { shown: await card(2).count(), readSinceSent: result.homeReads.some((r) => r.path === "/api/home" && r.at > sentAt) };
    await until(() => result.homeReads.some((r) => r.path === "/api/home" && r.at > sentAt), "Home's read after the follow-up");
    const since = result.homeReads.filter((r) => r.at > sentAt);
    assert.ok(since.every((r) => !r.needs.includes(2)), `Core's list after the follow-up: ${JSON.stringify(since)}`);
    await card(2).waitFor({ state: "detached", timeout: 5_000 }).catch(() => assert.fail("out of Needs you once Home's read is answered"));
    assert.deepEqual(await shown(card(1)), s.r1);
    assert.deepEqual(await page.locator('.home-needs-you [data-needs-you^="request:p-dev:"]').evaluateAll((all) => all.map((el) => el.dataset.needsYou)),
      ["request:p-dev:1", "request:p-dev:3", "request:p-dev:4"], "Needs you as the page: R-2 in neither");
    pass("sent explicitly: the request followed up as any follow-up, its acceptance and suggestions taken back in both views",
      { onReturn, homeReadsSinceSent: since.map((r) => ({ path: r.path, afterMs: r.at - sentAt, needs: r.needs })) });

    // 7. Confirm done is its own: R-1, whose suggestions were picked, confirmed from its block with the delivery shown;
    // no follow-up goes with it.
    await tap(card(1).locator('[data-action="follow"]'));
    await block(1).waitFor({ timeout: 15_000 });
    await tap(block(1).locator('.request-block-action[data-action="confirm"]'));
    await until(() => report.confirms.some((c) => c.run === run.name), "R-1 confirmed");
    await page.waitForFunction(() => !document.querySelector('[data-project-home="p-dev"] [data-request-block="1"] .accept-suggestions'), null, { timeout: 10_000 });
    const confirmed = report.confirms.filter((c) => c.run === run.name);
    assert.deepEqual(confirmed.map((c) => [c.path, c.body]), [["/api/projects/p-dev/requests/1/confirm", { workspaceId: WS, deliveredAt: state.requests.find((r) => r.n === 1).deliveredAt }]]);
    assert.equal(report.replies.filter((r) => r.run === run.name).length, 1, "no follow-up with it");
    assert.equal(await block(1).locator(".accept-suggestions").count(), 0, "confirmed: no suggestions");
    pass("Confirm done is its own: one confirmation with the delivery shown, no follow-up sent with it");

    // 8. A new delivery for R-2: its own suggestion only, in both views; the round before's is shown nowhere.
    const again = at(0);
    Object.assign(state.requests.find((r) => r.n === 2), { deliveredAt: again, reopenedBy: null, suggestedFollowUps: answered(2, again, s.again),
      notes: [{ n: 1, note: "CSV export shipped in 0.4.", by: desk, at: at(18), replyTo: [] }, { n: 2, note: "Selected rows export too.", by: desk, at: at(0), replyTo: [1] }] });
    state.home.needsYou.push(accept(2, "Export as CSV", { kind: "note", text: "Selected rows export too." }, again,
      { suggestedFollowUps: answered(2, again, s.again) }));
    await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
    await page.waitForFunction(() => document.querySelector('[data-project-home="p-dev"] [data-request-block="2"] .accept-suggestions'), null, { timeout: 15_000 });
    assert.deepEqual(await shown(block(2)), s.again, "its own suggestion only");
    assert.equal(await groupOf(2), "needs", "waiting for the user again");
    await block(2).scrollIntoViewIfNeeded();
    await fits();
    await shot("delivered-again");
    await home();
    await card(2).waitFor({ timeout: 15_000 });
    assert.deepEqual(await shown(card(2)), s.again);
    const anywhere = await page.evaluate((old) => [...document.querySelectorAll(".accept-suggestion")].some((b) => b.textContent === old), s.r2[0]);
    assert.equal(anywhere, false, "the round before's suggestion is offered nowhere");
    await card(2).scrollIntoViewIfNeeded();
    await fits();
    await shot("needs-you-again");
    pass("a new delivery shows only its own suggestion, in Needs you and on its block, the round before's nowhere");
  } catch (error) {
    // What the page showed when a step failed, beside the error.
    await page.screenshot({ path: join(output, `${run.name}-failure.png`) }).catch(() => undefined);
    result.failure = {
      message: String(error.message).split("\n")[0],
      url: page.url(),
      text: await page.evaluate(() => document.body.innerText.slice(0, 2000)).catch(() => null),
    };
    throw error;
  } finally {
    await context.close();
  }
}
