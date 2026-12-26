// R-70 (YN-254) in Chromium, every API answered here (no Core, no daily configuration), through the production build
// of #1168, #1169 and this change together:
//  - the whole of Home: Needs you first, then each project by name in Project Priority, with its requests counted as
//    its page counts them (R-115, YN-297) once read, nothing else of a project (no request's title); the jumps only
//    while an Ask waits, no Latest report among them; a new (default) layout puts no widget there;
//  - with nothing waiting, no Needs you, no jumps and no widgets: the projects alone, no empty state;
//  - a layout the user arranged earlier keeps what it shows: a pinned card is on Home, and nothing else;
//  - a request to accept names what it delivered: the report's name opens it over Home, Back returning to the name,
//    then Confirm done there; a PR's name links to GitHub;
//  - a project's name opens its page: no summary leads it; the project's own cards (its lead's status among them) are
//    under Other, folded; no release on its first view, which is under the team's Run details, opened when wanted;
//  - in the conversation, an R-n the front desk names (a recap of three requests) lands on that request's block: one the
//    page has read at once; an older one, past the first page, read alone when pressed (nothing older is read ahead) and
//    landed on in Done; a number above the Project's newest stays words;
//  - in English and Chinese, on a desktop (1440) and a phone (390): nothing is wider than the window.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> [YUZUNO_BROWSER_BIN=/usr/sbin/chromium] node tools/home-navigation-check.mjs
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
const report = { task: "YN-254", runs: [], confirms: [], writes: [], unexpected: [], errors: [] };
// The requests R-70's recap rests on (p-dev): R-1 is older than the first page, read only by its number.
const FIRST_PAGE_ABOVE = 1;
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
  { id: "p-site", name: "Site", defaultDirs: {}, createdAt: "", updatedAt: "" },
];
const owner = (agentId, name) => ({ agentId, name, state: "active" });
const body = (text) => ({ root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["t"] }, t: { type: "Markdown", props: { text } } } });
const doneTask = { id: "YN-90", title: "Settings layout", shortName: "Settings layout", status: "done", archived: false };
const reportSection = {
  id: 301, key: "yn-90", kind: "report", title: "Settings layout v2", version: 2, owner: owner("l", "lead-1"), updatedAt: at(25),
  updatedTurnId: "t1", body: body("Layout B ships with the new spacing. The copy pass follows in YN-92."), attachments: [], refs: {},
  seen: null, history: false, card: { task: doneTask, responsible: null },
};
// The lead's own status, bound to no task: under Other, never at the head of the page.
const overview = {
  id: 303, key: "development", kind: "status", title: "Project overview", version: 3, owner: owner("l", "lead-1"), updatedAt: at(60),
  updatedTurnId: "t1", body: body("0.4 is in review; the copy pass is next."), attachments: [], refs: {}, seen: null, history: false,
  status: { asOf: at(60), validFor: 86400, stale: false },
};
const ask = {
  id: 302, key: "release", kind: "ask", title: "Ship 0.4 this week?", version: 1, owner: owner("l", "lead-1"), updatedAt: at(40),
  updatedTurnId: "t1", body: body("The notes are ready. Shipping later keeps 0.3 on the users' machines another week."), attachments: [], refs: {},
  seen: null, history: false,
  ask: { question: "Ship 0.4 this week?", state: "open", reply: { options: [{ id: "yes", label: "Yes" }, { id: "later", label: "Next week" }], freeText: true } },
};
const accept = (projectId, projectName, n, title, result, minutes) => ({ kind: "request", projectId, projectName, agentId: projectId === "p-dev" ? "l" : "n",
  agentName: projectId === "p-dev" ? "lead-1" : "notes-1", n, title, untitled: false, result, since: at(minutes) });
// As Core answers a request (progress.rs): its lists always there, empty when nothing is in them (`notes` included).
const request = (n, title, extra) => ({
  id: `q-${n}-${title.length}`, n, text: `${title}, please`, textBlocks: null, images: [], files: [], title, createdAt: at(300 - n * 10), messageId: `m${n}`,
  delivery: "accepted", replies: [], notes: [], routes: [], cards: [], progress: { cards: 0, ended: 0 }, lines: [], ...extra,
});
const desk = (agentId, name) => ({ agentId, name });
const panel = (id, name, editor, sections, unseen = 0) => ({
  project: { id, name }, contentEditors: { version: 1, editorAgentIds: [editor] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
  errors: [], pending: [], jobs: [], missing: [], unseen, brief: { version: 4, sections, history: [] },
});

function fixture(waiting) {
  const needsYou = waiting
    ? [
        { kind: "ask", projectId: "p-dev", agentId: "l", agentName: "lead-1", sectionKey: "release", title: "Ship 0.4 this week?", since: at(40) },
        accept("p-dev", "Atlas app", 2, "Settings page layout", { kind: "report", task: "YN-90", title: "Settings layout v2", key: "yn-90", sectionId: 301, version: 2, currentVersion: 2 }, 25),
        accept("p-notes", "Field notes", 1, "Export the visits as CSV", { kind: "pr", task: "FN-4", title: "Export as CSV", url: "https://github.com/example/field-notes/pull/4" }, 15),
      ]
    : [];
  return {
    home: {
      generatedAt: at(0),
      order: ["p-dev", "p-notes", "p-site"],
      needsYou,
      projects: [
        panel("p-dev", "Atlas app", "l", waiting ? [ask, reportSection, overview] : [reportSection, overview], 1),
        panel("p-notes", "Field notes", "n", []),
        panel("p-site", "Site", "l", []),
      ],
    },
    requests: {
      "p-dev": [
        request(4, "What did we decide this month?", {
          frontAgentId: "l", state: "answered",
          notes: [{ note: "Three requests: R-1 picked CSV over JSON, R-2 settled the settings layout (report “Settings layout v2”), and R-3 shipped the CSV export. R-40 is the old tracker's number, not a request here.",
            by: desk("l", "lead-1"), at: at(5) }],
        }),
        request(3, "Export as CSV", {
          frontAgentId: "l", state: "done", confirmedAt: at(100),
          notes: [{ note: "CSV export shipped.", by: desk("l", "lead-1"), at: at(120) }],
        }),
        request(2, "Settings page layout", {
          frontAgentId: "l", state: "ended", progress: { cards: 1, ended: 1 },
          notes: [{ note: "YN-90 takes it.", by: desk("l", "lead-1"), at: at(280) }],
          cards: [{ sectionId: 301, key: "yn-90", title: "Settings layout v2", live: true, task: { id: "YN-90", status: "done", archived: false }, responsible: null,
            result: { id: "r-90", status: "done", reportedAt: at(25) },
            deliverables: { resultId: "r-90", reportedAt: at(25), items: [{ kind: "report", title: "Settings layout v2", note: null, key: "yn-90", version: 2, sectionId: 301, state: "live", currentVersion: 2 }] } }],
        }),
        request(1, "Pick the export format", {
          frontAgentId: "l", state: "done", confirmedAt: at(250),
          notes: [{ note: "CSV: every visit is one row; JSON stays for the API.", by: desk("l", "lead-1"), at: at(260) }],
        }),
      ],
      "p-notes": [request(1, "Export the visits as CSV", { frontAgentId: "n", state: "ended" })],
      "p-site": [],
    },
  };
}

// Each project's card once its requests are read (R-115): [id, name, its look, its words as shown, its name to assistive
// technology]. Atlas app's first page is R-4, R-3 and R-2, with more pages and no `kept`, so at least: R-4 (answered)
// and R-2 (ended) need the user, R-3 is done; Field notes' R-1 ended; Site has none.
const rows = {
  en: [
    ["p-dev", "Atlas app", "open", ["2+ open", "2 requests need you", "Counted from the 3 requests read"],
      "Open Atlas app's project page. 2+ open, 2 requests need you, Counted from the 3 requests read."],
    ["p-notes", "Field notes", "open", ["1 open", "1 request needs you"], "Open Field notes's project page. 1 open, 1 request needs you."],
    ["p-site", "Site", "empty", ["No requests yet"], "Open Site's project page. No requests yet."],
  ],
  "zh-Hans": [
    ["p-dev", "Atlas app", "open", ["2+ 项未完成", "2 个请求等你", "只数了读到的 3 条请求"], "打开 Atlas app 的项目页。2+ 项未完成，2 个请求等你，只数了读到的 3 条请求。"],
    ["p-notes", "Field notes", "open", ["1 项未完成", "1 个请求等你"], "打开 Field notes 的项目页。1 项未完成，1 个请求等你。"],
    ["p-site", "Site", "empty", ["还没有请求"], "打开 Site 的项目页。还没有请求。"],
  ],
};
const words = {
  en: { projects: "Projects", openReport: "Open the report “Settings layout v2”", openPr: "Open the PR “Export as CSV” on GitHub", confirm: "Confirm done",
    follow: "Follow up", other: /^Other\s*1/, show: "Show R-3", runDetails: "Run details", release: "Running 2026.12.1-core.40", rows: rows.en },
  "zh-Hans": { projects: "项目", openReport: "打开报告「Settings layout v2」", openPr: "在 GitHub 打开 PR「Export as CSV」", confirm: "确认完成",
    follow: "继续跟进", other: /^其他\s*1/, show: "查看 R-3", runDetails: "运行详情", release: "运行 2026.12.1-core.40", rows: rows["zh-Hans"] },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [];
for (const language of ["en", "zh-Hans"])
  for (const [name, viewport, phone] of [["1440", { width: 1440, height: 1000 }, false], ["phone-390", { width: 390, height: 844 }, true]])
    runs.push({ name: `${language === "en" ? "en" : "zh"}-${name}`, viewport, phone, language });
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "home-navigation-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.writes, [], "nothing written but the confirmations and receipts");
for (const run of runs) assert.deepEqual(report.confirms.filter((c) => c.run === run.name).map((c) => c.path), ["/api/projects/p-dev/requests/2/confirm"], run.name);
console.log(`home-navigation-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const state = fixture(true);
  const result = { run: run.name, checks: [], shots: [], api: [], console: [], requestReads: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
  const w = words[run.language];
  const context = await browser.newContext({
    viewport: run.viewport,
    locale: run.language === "en" ? "en-US" : "zh-CN",
    timezoneId: "UTC",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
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
    // A link to GitHub opens nothing here: what it would open is kept.
    window.__opened = [];
    window.open = (url) => { window.__opened.push(String(url)); return null; };
  }, run.language);
  await context.route("**/*", async (route) => {
    const req = route.request(), url = new URL(req.url()), method = req.method(), path = url.pathname;
    if (url.origin !== ORIGIN) {
      report.unexpected.push(req.url());
      return route.abort();
    }
    if (path.startsWith("/api/")) result.api.push(`${method} ${path}`);
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-nav" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: state.home });
    if (path === "/api/home/needs") return route.fulfill({ json: { generatedAt: at(0), needsYou: state.home.needsYou } });
    const confirm = path.match(/^\/api\/projects\/([^/]+)\/requests\/(\d+)\/confirm$/);
    if (method === "POST" && confirm) {
      const [, projectId, n] = confirm;
      report.confirms.push({ run: run.name, path });
      state.home.needsYou = state.home.needsYou.filter((item) => !(item.kind === "request" && item.projectId === projectId && item.n === Number(n)));
      const found = state.requests[projectId].find((r) => r.n === Number(n));
      Object.assign(found, { state: "done", confirmedAt: at(0) });
      return route.fulfill({ json: { request: found } });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/projects\/[^/]+\/brief\/(opened|seen)$/.test(path)) return route.fulfill({ json: { recorded: true } });
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: {} });
      report.writes.push({ run: run.name, method, path });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const requests = path.match(/^\/api\/projects\/([^/]+)\/requests$/);
    if (requests) {
      // As Core pages them: the first page above R-1 for p-dev, then those numbered below `before`, `limit` of them.
      const all = state.requests[requests[1]] ?? [];
      result.requestReads.push(`${requests[1]}${url.search}`);
      const before = Number(url.searchParams.get("before")) || 0;
      if (before) {
        const below = all.filter((r) => r.n < before).sort((a, b) => b.n - a.n);
        const limit = Number(url.searchParams.get("limit")) || 20;
        return route.fulfill({ json: { requests: below.slice(0, limit), hasMore: below.length > limit } });
      }
      const first = requests[1] === "p-dev" ? all.filter((r) => r.n > FIRST_PAGE_ABOVE) : all;
      return route.fulfill({ json: { requests: first, hasMore: first.length < all.length,
        installedRelease: { releaseId: "yuzuno-core-2026.12.1-core.40", version: "2026.12.1-core.40", gitSha: "0123456789abcdef0123456789abcdef01234567" }, mergedAfterInstalled: 1 } });
    }
    const deskOf = path.match(/^\/api\/projects\/([^/]+)\/front-desk$/);
    if (deskOf) {
      const agentId = deskOf[1] === "p-notes" ? "n" : "l";
      return route.fulfill({ json: { version: 1, agentId, effectiveAgentId: agentId } });
    }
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
  const noOverflow = async () => {
    const widths = await page.evaluate(() => {
      const view = document.querySelector(".home-view");
      const edge = (view ?? document.body).getBoundingClientRect().right;
      const over = [...document.querySelectorAll(".home-needs-you, .home-request-accept, .home-request-accept *, .project-list, .project-list *, .request-blocks, .project-others, .project-talk-project")]
        .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > edge + 1)
        .map((el) => `${el.className}: ${Math.round(el.getBoundingClientRect().right)} > ${Math.round(edge)}`);
      return { page: document.scrollingElement.scrollWidth, window: innerWidth, over };
    });
    assert.ok(widths.page <= widths.window + 1, JSON.stringify(widths));
    assert.deepEqual(widths.over, [], JSON.stringify(widths));
    return widths;
  };
  const card = (projectId, n) => page.locator(`.home-needs-you [data-needs-you="request:${projectId}:${n}"]`);
  const toHome = async () => {
    await page.evaluate(() => { location.hash = "#/home?w=ws-nav"; });
    await page.locator(".project-list-row").first().waitFor({ timeout: 15_000 });
  };
  // A landing scrolls smoothly: settled once the element is inside Home's scrolled view (or the window).
  const landedInView = (selector) =>
    page.waitForFunction((selector) => {
      const el = document.querySelector(selector);
      if (!el) return false;
      const box = el.getBoundingClientRect();
      const view = el.closest(".home-view")?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
      return box.top >= view.top - 1 && box.top < view.bottom - 40;
    }, selector, { timeout: 10_000 });
  try {
    await page.goto(`${ORIGIN}/#/home?w=ws-nav`);
    await card("p-dev", 2).waitFor({ timeout: 15_000 });

    // 1. The whole of Home: Needs you, then the projects by name in their order, each with its requests counted once
    //    read; jumps while an Ask waits; this new (default) layout puts no widget there, Machines included.
    await page.waitForFunction(() => {
      const cards = [...document.querySelectorAll(".project-list-row .project-list-card")];
      return cards.length === 3 && cards.every((card) => card.dataset.summary && card.dataset.summary !== "reading");
    }, null, { timeout: 15_000 });
    const home = await page.evaluate(() => {
      const needs = document.querySelector(".home-needs-you");
      const list = document.querySelector(".project-list");
      return {
        needsFirst: !!needs && !!list && !!(needs.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING),
        title: list?.querySelector(".project-list-title")?.firstChild?.textContent ?? null,
        rows: [...document.querySelectorAll(".project-list-row")].map((row) => [row.dataset.projectRow, row.querySelector(".project-list-name").textContent,
          row.querySelector(".project-list-card").dataset.summary,
          [...row.querySelectorAll(".project-summary-total, .project-summary-key, .project-summary-note")].map((el) => el.textContent),
          row.querySelector(".project-list-open").getAttribute("aria-label")]),
        // The whole of a row's text: its name and those words, nothing else.
        texts: [...document.querySelectorAll(".project-list-row")].map((row) => row.textContent.trim()),
        jumps: [...document.querySelectorAll(".home-jumps [data-jump]")].map((jump) => jump.dataset.jump),
        glance: document.querySelectorAll("[data-glance-project], .project-glance").length,
        widgets: document.querySelectorAll(".home-widget-column, .home-machines").length,
        organize: !!document.querySelector(".home-header .home-widgets-open"),
        layout: localStorage.getItem("yuzuno.homeWidgets.ws-nav"),
      };
    });
    assert.equal(home.needsFirst, true, JSON.stringify(home));
    assert.equal(home.title, w.projects);
    assert.deepEqual(home.rows, w.rows, "each project in its order, by name, with its requests as the fixture has them");
    assert.deepEqual(home.texts, w.rows.map(([, name, , said]) => `${name}${said.join("")}`), "a row is its name and its count, nothing else");
    assert.equal(home.jumps.includes("report"), false, "no Latest report on the whole of Home");
    assert.equal(home.glance, 0);
    assert.deepEqual([home.widgets, home.organize, home.layout], [0, true, null], "no widget; Organize in the header; no layout saved");
    await noOverflow();
    await shot("home-waiting");
    pass("the whole of Home: Needs you first, then each project by name in its order; no Latest report jump; a new layout shows no widget", home);

    // 2. A request to accept: the report's name opens it over Home, Back returns to the name, then Confirm done.
    const name = card("p-dev", 2).locator(".home-request-accept-open");
    assert.equal(await name.getAttribute("aria-label"), w.openReport);
    assert.equal((await name.textContent()).trim(), "Settings layout v2");
    await card("p-dev", 2).scrollIntoViewIfNeeded();
    await shot("accept-names-deliverable");
    await tap(name);
    await page.locator(".home-report .report-head h1").waitFor({ timeout: 15_000 });
    assert.equal((await page.locator(".home-report .report-head h1").textContent()).trim(), "Settings layout v2");
    await shot("accept-report-open");
    await tap(page.locator(".home-report .report-back"));
    await page.locator(".home-report").waitFor({ state: "detached", timeout: 15_000 });
    await page.waitForFunction(() => document.activeElement?.classList.contains("home-request-accept-open"), null, { timeout: 10_000 });
    const pr = card("p-notes", 1).locator("a.home-request-accept-open");
    assert.deepEqual([await pr.getAttribute("href"), await pr.getAttribute("target"), await pr.getAttribute("aria-label")],
      ["https://github.com/example/field-notes/pull/4", "_blank", w.openPr]);
    await tap(card("p-dev", 2).getByRole("button", { name: new RegExp(`^${w.confirm}`) }));
    await card("p-dev", 2).waitFor({ state: "detached", timeout: 15_000 });
    assert.equal(await card("p-notes", 1).count(), 1, "the other request stays");
    pass("the report's name opens it over Home and Back returns to the name; Confirm done there; a PR's name links to GitHub");

    // 3. A project's name opens its page: no summary leads it; Other folded with its cards; no release on its first view.
    await tap(page.locator('.project-list-row[data-project-row="p-dev"] .project-list-open'));
    const projectPage = page.locator('[data-project-home="p-dev"]');
    await projectPage.locator('[data-block-key="r4"]').waitFor({ timeout: 15_000 });
    const other = projectPage.locator(".project-others");
    await other.waitFor({ timeout: 5_000 });
    const shape = await projectPage.evaluate((root) => ({
      head: root.querySelectorAll(".project-head, .project-head-lead").length,
      otherOpen: root.querySelector(".project-others").open,
      otherSummary: root.querySelector(".project-others > summary").textContent.trim(),
      runDetails: root.querySelector(".project-run-details > summary")?.textContent ?? null,
      runOpen: root.querySelector(".project-run-details")?.open ?? null,
      releaseShown: !!root.querySelector(".project-installed-release")?.checkVisibility(),
      releaseOutside: [...root.querySelectorAll(".project-installed")].filter((el) => !el.closest(".project-run-details")).length,
    }));
    assert.equal(shape.head, 0, "no summary leads the page");
    assert.equal(shape.otherOpen, false, "Other starts folded");
    assert.match(shape.otherSummary, w.other);
    assert.deepEqual([shape.runDetails, shape.runOpen, shape.releaseShown, shape.releaseOutside], [w.runDetails, false, false, 0], "no release on the first view");
    // R-4's first look says the front desk's recap, its R-1, R-2 and R-3 each one step to their blocks; R-40 stays words.
    const inBlock = await projectPage.locator('[data-block-key="r4"] [data-look="fact"] .request-mention').evaluateAll((els) => els.map((el) => el.dataset.mention));
    assert.deepEqual(inBlock, ["1", "2", "3"]);
    await noOverflow();
    await shot("project-page");
    await tap(other.locator("summary"));
    await projectPage.locator("#home-section-p-dev-development").waitFor({ timeout: 5_000 });
    await projectPage.locator("#home-section-p-dev-development").scrollIntoViewIfNeeded();
    await shot("project-other-open");
    // Wide enough for the team beside the cards (the page at 1250 px or more; 1440 with the sidebar is not): the team
    // panel is open on the first view, and the release in it stays under Run details, folded, last.
    let beside = null;
    if (!run.phone) {
      await page.setViewportSize({ width: 1720, height: 1000 });
      await projectPage.locator("aside.project-team").waitFor({ timeout: 10_000 });
      // The first view: the page at its top, the team beside the cards.
      await projectPage.evaluate((root) => root.closest(".home-view")?.scrollTo({ top: 0 }));
      beside = await projectPage.evaluate((root) => {
        const team = root.querySelector("aside.project-team");
        const details = team.querySelector(".project-run-details");
        return {
          summaryShown: !!details?.querySelector(":scope > summary")?.checkVisibility(),
          open: details?.open ?? null,
          last: team.lastElementChild === details,
          releaseShown: !!root.querySelector(".project-installed-release")?.checkVisibility(),
          releaseOutside: [...root.querySelectorAll(".project-installed")].filter((el) => !el.closest(".project-run-details")).length,
        };
      });
      assert.deepEqual(beside, { summaryShown: true, open: false, last: true, releaseShown: false, releaseOutside: 0 }, "the team beside: no release on the first view");
      await shot("project-page-wide");
      await tap(projectPage.locator("aside.project-team .project-run-details > summary"));
      const wideRelease = projectPage.locator("aside.project-team .project-run-details .project-installed-release");
      await wideRelease.waitFor({ state: "visible", timeout: 5_000 });
      assert.equal((await wideRelease.textContent()).trim(), w.release);
      await shot("project-run-details-wide");
      await page.setViewportSize(run.viewport);
      await projectPage.locator("details.project-team").waitFor({ timeout: 10_000 });
    }
    // Run details, opened when wanted: the release this Core runs and what waits for the next one. Narrower, the team
    // panel is folded under the cards and opened first.
    await tap(projectPage.locator("details.project-team > summary"));
    await tap(projectPage.locator(".project-run-details > summary"));
    const release = projectPage.locator(".project-run-details .project-installed-release");
    await release.waitFor({ state: "visible", timeout: 5_000 });
    assert.equal((await release.textContent()).trim(), w.release);
    await release.scrollIntoViewIfNeeded();
    await shot("project-run-details");
    pass("a project's page: no summary at its head; Other folded with the lead's status; no release on its first view, beside the cards or under them, which is under Run details", { ...shape, beside });

    // 4. The conversation: a recap of three requests names them; R-3, read with the first page, lands on its block.
    await tap(projectPage.locator('[data-tab="chat"]'));
    const mention = projectPage.locator('.project-talk-project .request-mention[data-mention="3"]');
    await mention.waitFor({ timeout: 10_000 });
    const mentions = await projectPage.locator(".project-talk-project .request-mention").evaluateAll((els) => els.map((el) => [el.textContent, el.getAttribute("aria-label")]));
    assert.deepEqual(mentions.map(([text]) => text), ["R-1", "R-2", "R-3"], "R-40, above the newest, stays words");
    assert.deepEqual(mentions[2], ["R-3", w.show]);
    await mention.scrollIntoViewIfNeeded();
    await noOverflow();
    await shot("recap-sources");
    await tap(mention);
    await page.waitForFunction(() => document.activeElement?.matches('[data-project-home="p-dev"] [data-block-key="r3"]'), null, { timeout: 10_000 });
    await landedInView('[data-project-home="p-dev"] [data-block-key="r3"]');
    await shot("recap-landed");
    pass("a recap names R-1, R-2 and R-3, not R-40; R-3 lands on its block from the conversation", { mentions });

    // 4b. R-1 is older than the page read: pressed, it is read alone and landed on, in Done, opened; nothing older is read
    //     ahead.
    const olderReads = () => result.requestReads.filter((read) => read.startsWith("p-dev?"));
    assert.deepEqual(olderReads(), [], "nothing older read before it is pressed");
    assert.equal(await projectPage.locator('[data-block-key="r1"]').count(), 0, "R-1 is not on the page yet");
    await tap(projectPage.locator('[data-tab="chat"]'));
    const older = projectPage.locator('.project-talk-project .request-mention[data-mention="1"]');
    await older.waitFor({ timeout: 10_000 });
    await older.scrollIntoViewIfNeeded();
    await tap(older);
    await page.waitForFunction(() => document.activeElement?.matches('[data-project-home="p-dev"] .request-group[data-group="done"][open] [data-block-key="r1"]'), null, { timeout: 10_000 });
    assert.deepEqual([...new Set(olderReads())], ["p-dev?before=2&limit=1"], "R-1 alone, by its number");
    await landedInView('[data-project-home="p-dev"] [data-block-key="r1"]');
    await shot("recap-older-landed");
    pass("an older request the page had not read: R-1 read alone when pressed and landed on in Done, opened", { reads: olderReads() });

    // 5. Nothing waiting: the whole of Home has no Needs you and no jumps, only the projects.
    state.home.needsYou = [];
    state.home.projects[0].brief.sections = [reportSection, overview];
    await toHome();
    await page.getByRole("button", { name: run.language === "en" ? "Refresh Home" : "刷新 Home" }).first().click().catch(() => undefined);
    await page.waitForFunction(() => !document.querySelector(".home-needs-you"), null, { timeout: 15_000 });
    const empty = await page.evaluate(() => ({
      needs: document.querySelectorAll(".home-needs-you").length,
      jumps: document.querySelectorAll(".home-jumps").length,
      widgets: document.querySelectorAll(".home-widget-column, .home-machines").length,
      rows: document.querySelectorAll(".project-list-row").length,
    }));
    assert.deepEqual(empty, { needs: 0, jumps: 0, widgets: 0, rows: 3 });
    await noOverflow();
    await shot("home-nothing-waiting");
    pass("with nothing waiting: no Needs you, no jumps, no widgets, the projects only", empty);

    // 6. A layout the user arranged earlier on this device: its pinned card is on Home, and nothing else (no Machines).
    await page.evaluate(() => localStorage.setItem("yuzuno.homeWidgets.ws-nav", JSON.stringify({ order: [], hidden: [],
      pins: [{ projectId: "p-dev", key: "yn-90", id: 301, title: "Settings layout v2", projectName: "Atlas app" }] })));
    // Read again from the start, as on the next visit; the reload may restore the last agent opened, so Home is opened.
    await page.reload();
    await toHome();
    const pinned = page.locator('.home-widget-column [data-widget="pin:p-dev:301:yn-90"]');
    await pinned.waitFor({ timeout: 15_000 });
    const arranged = await page.evaluate(() => ({
      slots: [...document.querySelectorAll(".home-widget-slot")].map((slot) => slot.dataset.widget),
      machines: document.querySelectorAll(".home-machines").length,
      organize: !!document.querySelector(".home-header .home-widgets-open"),
      order: [...document.querySelector(".home-layout").children].map((el) => el.className),
    }));
    assert.deepEqual(arranged, { slots: ["pin:p-dev:301:yn-90"], machines: 0, organize: false, order: ["home-needs-area", "home-projects", "home-widget-column"] });
    await pinned.scrollIntoViewIfNeeded();
    await noOverflow();
    await shot("home-pinned");
    pass("a layout arranged earlier keeps its pinned card on Home, and nothing else", arranged);
  } catch (error) {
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
