// R-70 (YN-254) in Chromium, every API answered here (no Core, no daily configuration), through the production build
// of #1168, #1169 and this change together:
//  - the whole of Home: Needs you first, then each project by name in Project Priority, nothing else of a project; the
//    jumps only while an Ask waits, no Latest report among them;
//  - with nothing waiting, no Needs you and no jumps: no empty state;
//  - a request to accept names what it delivered: the report's name opens it over Home, Back returning to the name,
//    then Confirm done there; a PR's name links to GitHub;
//  - a project's name opens its page: no summary leads it; the project's own cards (its lead's status among them) are
//    under Other, folded; the release it runs is in its team panel;
//  - in the conversation, an R-n the front desk names (a recap of two requests) lands on that request's block;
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
const request = (n, title, extra) => ({
  id: `q-${n}-${title.length}`, n, text: `${title}, please`, textBlocks: null, images: [], files: [], title, createdAt: at(300 - n * 10), messageId: `m${n}`,
  delivery: "accepted", replies: [], routes: [], cards: [], progress: { cards: 0, ended: 0 }, lines: [], ...extra,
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
        accept("p-dev", "Atlas app", 1, "Settings page layout", { kind: "report", task: "YN-90", title: "Settings layout v2", key: "yn-90", sectionId: 301, version: 2, currentVersion: 2 }, 25),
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
        request(3, "What came of this month's work?", {
          frontAgentId: "l", state: "answered",
          notes: [{ note: "Two requests this month: R-1 settled the settings layout (report “Settings layout v2”), and R-2 shipped the CSV export.", by: desk("l", "lead-1"), at: at(5) }],
        }),
        request(2, "Export as CSV", {
          frontAgentId: "l", state: "done", confirmedAt: at(100),
          notes: [{ note: "CSV export shipped.", by: desk("l", "lead-1"), at: at(120) }],
        }),
        request(1, "Settings page layout", {
          frontAgentId: "l", state: "ended", progress: { cards: 1, ended: 1 },
          notes: [{ note: "YN-90 takes it.", by: desk("l", "lead-1"), at: at(290) }],
          cards: [{ sectionId: 301, key: "yn-90", title: "Settings layout v2", live: true, task: { id: "YN-90", status: "done", archived: false }, responsible: null,
            result: { id: "r-90", status: "done", reportedAt: at(25) },
            deliverables: { resultId: "r-90", reportedAt: at(25), items: [{ kind: "report", title: "Settings layout v2", note: null, key: "yn-90", version: 2, sectionId: 301, state: "live", currentVersion: 2 }] } }],
        }),
      ],
      "p-notes": [request(1, "Export the visits as CSV", { frontAgentId: "n", state: "ended" })],
      "p-site": [],
    },
  };
}

const words = {
  en: { projects: "Projects", openReport: "Open the report “Settings layout v2”", openPr: "Open the PR “Export as CSV” on GitHub", confirm: "Confirm done",
    follow: "Follow up", other: /^Other\s*1/, show: "Show R-2", release: "Running 2026.12.1-core.40" },
  "zh-Hans": { projects: "项目", openReport: "打开报告「Settings layout v2」", openPr: "在 GitHub 打开 PR「Export as CSV」", confirm: "确认完成",
    follow: "继续跟进", other: /^其他\s*1/, show: "查看 R-2", release: "运行 2026.12.1-core.40" },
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
for (const run of runs) assert.deepEqual(report.confirms.filter((c) => c.run === run.name).map((c) => c.path), ["/api/projects/p-dev/requests/1/confirm"], run.name);
console.log(`home-navigation-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const state = fixture(true);
  const result = { run: run.name, checks: [], shots: [], api: [], console: [] };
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
    if (requests)
      return route.fulfill({ json: { requests: state.requests[requests[1]] ?? [], hasMore: false,
        installedRelease: { releaseId: "yuzuno-core-2026.12.1-core.40", version: "2026.12.1-core.40", gitSha: "0123456789abcdef0123456789abcdef01234567" }, mergedAfterInstalled: 1 } });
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
  try {
    await page.goto(`${ORIGIN}/#/home?w=ws-nav`);
    await card("p-dev", 1).waitFor({ timeout: 15_000 });

    // 1. The whole of Home: Needs you, then the projects by name in their order; jumps while an Ask waits.
    const home = await page.evaluate(() => {
      const needs = document.querySelector(".home-needs-you");
      const list = document.querySelector(".project-list");
      return {
        needsFirst: !!needs && !!list && !!(needs.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING),
        title: list?.querySelector(".project-list-title")?.firstChild?.textContent ?? null,
        rows: [...document.querySelectorAll(".project-list-row")].map((row) => [row.dataset.projectRow, row.querySelector(".project-list-name").textContent, row.textContent.trim()]),
        jumps: [...document.querySelectorAll(".home-jumps [data-jump]")].map((jump) => jump.dataset.jump),
        glance: document.querySelectorAll("[data-glance-project], .project-glance").length,
      };
    });
    assert.equal(home.needsFirst, true, JSON.stringify(home));
    assert.equal(home.title, w.projects);
    assert.deepEqual(home.rows, [["p-dev", "Atlas app", "Atlas app"], ["p-notes", "Field notes", "Field notes"], ["p-site", "Site", "Site"]], "a row is its name, nothing else");
    assert.equal(home.jumps.includes("report"), false, "no Latest report on the whole of Home");
    assert.equal(home.glance, 0);
    await noOverflow();
    await shot("home-waiting");
    pass("the whole of Home: Needs you first, then each project by name in its order; no Latest report jump", home);

    // 2. A request to accept: the report's name opens it over Home, Back returns to the name, then Confirm done.
    const name = card("p-dev", 1).locator(".home-request-accept-open");
    assert.equal(await name.getAttribute("aria-label"), w.openReport);
    assert.equal((await name.textContent()).trim(), "Settings layout v2");
    await card("p-dev", 1).scrollIntoViewIfNeeded();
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
    await tap(card("p-dev", 1).getByRole("button", { name: new RegExp(`^${w.confirm}`) }));
    await card("p-dev", 1).waitFor({ state: "detached", timeout: 15_000 });
    assert.equal(await card("p-notes", 1).count(), 1, "the other request stays");
    pass("the report's name opens it over Home and Back returns to the name; Confirm done there; a PR's name links to GitHub");

    // 3. A project's name opens its page: no summary leads it; Other folded with its cards; the release in its team panel.
    await tap(page.locator('.project-list-row[data-project-row="p-dev"] .project-list-open'));
    const projectPage = page.locator('[data-project-home="p-dev"]');
    await projectPage.locator('[data-block-key="r3"]').waitFor({ timeout: 15_000 });
    const other = projectPage.locator(".project-others");
    await other.waitFor({ timeout: 5_000 });
    const shape = await projectPage.evaluate((root) => ({
      head: root.querySelectorAll(".project-head, .project-head-lead").length,
      otherOpen: root.querySelector(".project-others").open,
      otherSummary: root.querySelector(".project-others > summary").textContent.trim(),
      release: root.querySelector(".project-installed-release")?.textContent ?? null,
    }));
    assert.equal(shape.head, 0, "no summary leads the page");
    assert.equal(shape.otherOpen, false, "Other starts folded");
    assert.match(shape.otherSummary, w.other);
    assert.equal(shape.release, w.release);
    // R-3's first look says the front desk's recap, its R-1 and R-2 each one step to their blocks.
    const inBlock = await projectPage.locator('[data-block-key="r3"] [data-look="fact"] .request-mention').evaluateAll((els) => els.map((el) => el.dataset.mention));
    assert.deepEqual(inBlock, ["1", "2"]);
    await noOverflow();
    await shot("project-page");
    await tap(other.locator("summary"));
    await projectPage.locator("#home-section-p-dev-development").waitFor({ timeout: 5_000 });
    await projectPage.locator("#home-section-p-dev-development").scrollIntoViewIfNeeded();
    await shot("project-other-open");
    pass("a project's page: no summary at its head; Other folded with the lead's status; the release in its team panel", shape);

    // 4. The conversation: a recap of two requests names them; R-2 lands on its block.
    await tap(projectPage.locator('[data-tab="chat"]'));
    const mention = projectPage.locator('.project-talk-project .request-mention[data-mention="2"]');
    await mention.waitFor({ timeout: 10_000 });
    const mentions = await projectPage.locator(".project-talk-project .request-mention").evaluateAll((els) => els.map((el) => [el.textContent, el.getAttribute("aria-label")]));
    assert.equal(mentions.length, 2, JSON.stringify(mentions));
    assert.deepEqual(mentions[1], ["R-2", w.show]);
    await mention.scrollIntoViewIfNeeded();
    await noOverflow();
    await shot("recap-sources");
    await tap(mention);
    await page.waitForFunction(() => document.activeElement?.matches('[data-project-home="p-dev"] [data-block-key="r2"]'), null, { timeout: 10_000 });
    await shot("recap-landed");
    pass("a recap names R-1 and R-2; R-2 lands on its block from the conversation", { mentions });

    // 5. Nothing waiting: the whole of Home has no Needs you and no jumps, only the projects.
    state.home.needsYou = [];
    state.home.projects[0].brief.sections = [reportSection, overview];
    await toHome();
    await page.getByRole("button", { name: run.language === "en" ? "Refresh Home" : "刷新 Home" }).first().click().catch(() => undefined);
    await page.waitForFunction(() => !document.querySelector(".home-needs-you"), null, { timeout: 15_000 });
    const empty = await page.evaluate(() => ({
      needs: document.querySelectorAll(".home-needs-you").length,
      jumps: document.querySelectorAll(".home-jumps").length,
      rows: document.querySelectorAll(".project-list-row").length,
    }));
    assert.deepEqual(empty, { needs: 0, jumps: 0, rows: 3 });
    await noOverflow();
    await shot("home-nothing-waiting");
    pass("with nothing waiting: no Needs you, no jumps, the projects only", empty);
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
