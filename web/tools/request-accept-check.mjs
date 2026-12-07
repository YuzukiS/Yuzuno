// YN-241 in Chromium, every API answered here (no Core, no daily configuration), through the production build:
//  - the whole of Home: two projects' R-1, each waiting for the user to accept it, are two cards in Needs you, each
//    named by its project and number with what it delivered in a line (a report's first sentence, a note), beside
//    the other needs, counted with them;
//  - Follow up opens that request's block on its project's page, in Needs you there, the composer quoting it;
//  - Confirm done asks Core from Home's card, and Core's next read takes the card out;
//  - with this device's "A request is ready for you to accept" on, a request that comes to wait while the user looks
//    elsewhere is one system notification, and its click opens that request on its project's page;
//  - Settings → Notifications offers the kind, off until chosen;
//  - in English and Chinese, on a desktop (1440) and a phone (390): nothing is wider than the window.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> [YUZUNO_BROWSER_BIN=/usr/sbin/chromium] node tools/request-accept-check.mjs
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
// A loopback page is a secure one: Chromium offers notifications there.
const ORIGIN = "http://127.0.0.1:47394";
const report = { task: "YN-241", runs: [], confirms: [], writes: [], unexpected: [], errors: [] };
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
const owner = (agentId, name) => ({ agentId, name, state: "active" });
const body = (text) => ({ root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["t"] }, t: { type: "Markdown", props: { text } } } });
const doneTask = { id: "YN-90", title: "Settings layout", shortName: "Settings layout", status: "done", archived: false };
const reportSection = {
  id: 301, key: "yn-90", kind: "report", title: "Settings layout v2", version: 2, owner: owner("l", "lead-1"), updatedAt: at(25),
  updatedTurnId: "t1", body: body("Layout B ships with the new spacing. The copy pass follows in YN-92."), attachments: [], refs: {},
  seen: null, history: false, card: { task: doneTask, responsible: null },
};
const ask = {
  id: 302, key: "release", kind: "ask", title: "Ship 0.4 this week?", version: 1, owner: owner("l", "lead-1"), updatedAt: at(40),
  updatedTurnId: "t1", body: body("The notes are ready."), attachments: [], refs: {}, seen: null, history: false,
  ask: { question: "Ship 0.4 this week?", state: "open", reply: { options: [{ id: "yes", label: "Yes" }], freeText: true } },
};
const accept = (projectId, projectName, n, title, result, minutes) => ({ kind: "request", projectId, projectName, agentId: projectId === "p-dev" ? "l" : "n",
  agentName: projectId === "p-dev" ? "lead-1" : "notes-1", n, title, untitled: false, result, since: at(minutes) });
const request = (n, title, extra) => ({
  id: `q-${n}-${title.length}`, n, text: `${title}, please`, textBlocks: null, images: [], files: [], title, createdAt: at(300), messageId: `m${n}`,
  delivery: "accepted", replies: [], routes: [], cards: [], progress: { cards: 0, ended: 0 }, lines: [], ...extra,
});
const desk = (agentId, name) => ({ agentId, name });

function fixture() {
  return {
    home: {
      generatedAt: at(0),
      order: ["p-dev", "p-notes"],
      needsYou: [
        { kind: "ask", projectId: "p-dev", agentId: "l", agentName: "lead-1", sectionKey: "release", title: "Ship 0.4 this week?", since: at(40) },
        accept("p-dev", "Atlas app", 1, "Settings page layout", { kind: "report", task: "YN-90", title: "Settings layout v2", key: "yn-90", sectionId: 301, version: 2, currentVersion: 2 }, 25),
        accept("p-notes", "Field notes", 1, "Summarise the June visits", { kind: "note", text: "The June summary is in the shared notes: three sites, one revisit." }, 15),
      ],
      projects: [
        { project: { id: "p-dev", name: "Atlas app" }, contentEditors: { version: 1, editorAgentIds: ["l"] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
          errors: [], pending: [], jobs: [], missing: [], unseen: 1, brief: { version: 4, sections: [ask, reportSection], history: [] } },
        { project: { id: "p-notes", name: "Field notes" }, contentEditors: { version: 1, editorAgentIds: ["n"] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
          errors: [], pending: [], jobs: [], missing: [], unseen: 0, brief: { version: 2, sections: [], history: [] } },
      ],
    },
    requests: {
      "p-dev": [request(1, "Settings page layout", {
        frontAgentId: "l", state: "ended", progress: { cards: 1, ended: 1 },
        notes: [{ note: "YN-90 takes it.", by: desk("l", "lead-1"), at: at(290) }],
        cards: [{ sectionId: 301, key: "yn-90", title: "Settings layout v2", live: true, task: { id: "YN-90", status: "done", archived: false }, responsible: null,
          result: { id: "r-90", status: "done", reportedAt: at(25) },
          deliverables: { resultId: "r-90", reportedAt: at(25), items: [{ kind: "report", title: "Settings layout v2", note: null, key: "yn-90", version: 2, sectionId: 301, state: "live", currentVersion: 2 }] } }],
      })],
      "p-notes": [request(1, "Summarise the June visits", {
        frontAgentId: "n", state: "answered",
        notes: [{ note: "The June summary is in the shared notes: three sites, one revisit.", by: desk("n", "notes-1"), at: at(15) }],
      })],
    },
  };
}

const words = {
  en: { confirm: "Confirm done", follow: "Follow up", from: "Request", quoting: "Follow-up to R-1 “Settings page layout”", kind: "A request is ready for you to accept",
    report: "Report", answer: "Answer" },
  "zh-Hans": { confirm: "确认完成", follow: "继续跟进", from: "请求", quoting: "补充 R-1「Settings page layout」", kind: "请求待验收", report: "报告", answer: "答复" },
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
  await writeFile(join(output, "request-accept-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.writes, [], "nothing written but the confirmations");
for (const run of runs) assert.deepEqual(report.confirms.filter((c) => c.run === run.name).map((c) => c.path), ["/api/projects/p-notes/requests/1/confirm"], run.name);
console.log(`request-accept-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const state = fixture();
  // `api` and `console` are what the page asked and said: kept to tell why a step failed.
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
    permissions: ["notifications"],
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    if (!sessionStorage.getItem("seeded")) {
      localStorage.setItem("yuzuno.notifications", JSON.stringify({ enabled: true, categories: { requestAccept: true } }));
      sessionStorage.setItem("seeded", "1");
    }
    // What was asked of Chromium's Notification; the notification is its own.
    window.__shown = [];
    const Real = window.Notification;
    if (Real)
      window.Notification = class extends Real {
        constructor(title, options = {}) {
          super(title, options);
          window.__shown.push({ title, body: options.body ?? "", tag: options.tag ?? "" });
          window.__last = this;
        }
      };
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
    window.__away = false;
    Object.defineProperty(Document.prototype, "visibilityState", { get: () => (window.__away ? "hidden" : "visible"), configurable: true });
    Document.prototype.hasFocus = () => !window.__away;
  }, run.language);
  await context.route("**/*", async (route) => {
    const req = route.request(), url = new URL(req.url()), method = req.method(), path = url.pathname;
    if (url.origin !== ORIGIN) {
      report.unexpected.push(req.url());
      return route.abort();
    }
    if (path.startsWith("/api/")) result.api.push(`${method} ${path}`);
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-accept" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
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
    if (requests) return route.fulfill({ json: { requests: state.requests[requests[1]] ?? [], hasMore: false } });
    const deskOf = path.match(/^\/api\/projects\/([^/]+)\/front-desk$/);
    if (deskOf) {
      const agentId = deskOf[1] === "p-dev" ? "l" : "n";
      return route.fulfill({ json: { version: 1, agentId, effectiveAgentId: agentId } });
    }
    // An Agent's own panels are not this check's: not in the fixture, as home-card-chart-check answers them.
    if (/^\/api\/agents\/\w+\/(codex\/usage|codex\/mcp|conversation\/inputs)$/.test(path))
      return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((a) => a.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-live": { machines: [] },
      // Read while this device notifies (T-196, YN-113 R4): no refreshes, no backup run.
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
      const over = [...document.querySelectorAll(".home-needs-you, .home-request-accept, .home-request-accept *, .request-blocks, .project-talk-quoting")]
        .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > edge + 1)
        .map((el) => `${el.className}: ${Math.round(el.getBoundingClientRect().right)} > ${Math.round(edge)}`);
      return { page: document.scrollingElement.scrollWidth, window: innerWidth, over };
    });
    assert.ok(widths.page <= widths.window + 1, JSON.stringify(widths));
    assert.deepEqual(widths.over, [], JSON.stringify(widths));
    return widths;
  };
  const card = (projectId, n) => page.locator(`.home-needs-you [data-needs-you="request:${projectId}:${n}"]`);
  try {
    await page.goto(`${ORIGIN}/#/home?w=ws-accept`);
    await card("p-dev", 1).waitFor({ timeout: 15_000 });
    await card("p-notes", 1).waitFor({ timeout: 5_000 });

    // 1. Two projects' R-1: two cards, each named by its project, with what it delivered in a line.
    const seen = await page.evaluate(() => [...document.querySelectorAll(".home-needs-you [data-request-accept]")].map((el) => ({
      key: el.closest("[data-needs-you]").dataset.needsYou,
      from: el.closest("[data-needs-you]").querySelector(".home-needs-from").textContent.trim(),
      n: el.querySelector(".request-block-n").textContent,
      title: el.querySelector(".home-request-accept-title").textContent,
      kind: el.querySelector(".home-request-accept-kind")?.textContent ?? null,
      line: el.querySelector(".home-request-accept-line").textContent,
    })));
    assert.deepEqual(seen, [
      { key: "request:p-dev:1", from: `Atlas app · ${w.from}`, n: "R-1", title: "Settings page layout", kind: w.report, line: "Layout B ships with the new spacing." },
      { key: "request:p-notes:1", from: `Field notes · ${w.from}`, n: "R-1", title: "Summarise the June visits", kind: w.answer, line: "The June summary is in the shared notes: three sites, one revisit." },
    ]);
    const counted = await page.locator(".home-needs-you .nav-count").first().textContent();
    assert.equal(counted, "3", "the Ask and the two requests");
    await card("p-dev", 1).scrollIntoViewIfNeeded();
    const widths = await noOverflow();
    await shot("home-needs-you");
    pass("two projects' R-1 are two cards in Needs you, each with its project, number and delivered line", { seen, widths });

    // 2. Follow up: the request's block on its project's page, in Needs you there, the composer quoting it.
    await tap(card("p-dev", 1).getByRole("button", { name: new RegExp(`^${w.follow}`) }));
    const quoting = page.locator(".project-talk-quoting");
    await quoting.waitFor({ timeout: 15_000 });
    assert.equal((await quoting.locator("span").first().textContent()).trim(), w.quoting);
    const block = page.locator('[data-project-home="p-dev"] [data-request-block="1"]');
    await block.waitFor({ timeout: 5_000 });
    assert.equal(await block.evaluate((el) => el.closest(".request-group")?.dataset.group), "needs");
    await noOverflow();
    await shot("follow-up-on-page");
    pass("Follow up opens the block on its project's page, in Needs you, the composer quoting it");

    // 3. Back on Home: Confirm done on Field notes' R-1; Core's next read takes it out.
    await page.evaluate(() => { location.hash = "#/home?w=ws-accept"; });
    await card("p-notes", 1).waitFor({ timeout: 15_000 });
    await tap(card("p-notes", 1).getByRole("button", { name: new RegExp(`^${w.confirm}`) }));
    await card("p-notes", 1).waitFor({ state: "detached", timeout: 15_000 });
    assert.equal(await card("p-dev", 1).count(), 1, "the other project's R-1 stays");
    await shot("after-confirm");
    pass("Confirm done asks Core from Home; the card leaves, the other project's R-1 stays");

    // 4. Looking elsewhere, a request comes to wait: one notification; its click opens it on its project's page.
    if (!run.phone) {
      await page.evaluate(() => {
        window.__away = true;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      state.home.needsYou.push(accept("p-dev", "Atlas app", 2, "Export as CSV", { kind: "note", text: "CSV export shipped." }, 1));
      state.requests["p-dev"].unshift(request(2, "Export as CSV", { frontAgentId: "l", state: "answered",
        notes: [{ note: "CSV export shipped.", by: desk("l", "lead-1"), at: at(1) }] }));
      await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
      await page.waitForFunction(() => window.__shown.some((n) => n.tag === "yuzuno:requestAccept:p-dev:2"), null, { timeout: 15_000 });
      const shown = await page.evaluate(() => window.__shown);
      assert.deepEqual(shown, [{ title: "Atlas app · R-2 is ready for you to accept", body: "Its work is delivered: confirm it done, or follow it up.", tag: "yuzuno:requestAccept:p-dev:2" }]);
      await page.evaluate(() => {
        window.__away = false;
        document.dispatchEvent(new Event("visibilitychange"));
        window.__last.dispatchEvent(new Event("click"));
      });
      await page.locator('[data-project-home="p-dev"] [data-request-block="2"]').waitFor({ timeout: 15_000 });
      await shot("notification-opened");
      pass("a request that comes to wait while away is one notification; its click opens it on its project's page", { shown });
    }

    // 5. Settings → Notifications offers the kind (on here, as this device chose it), with its words.
    if (run.phone) await page.evaluate(() => { location.hash = "#/home?w=ws-accept"; });
    await page.getByRole("button", { name: run.language === "en" ? "Settings and updates" : "设置与更新" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.locator("#settings-tab-notifications").click();
    const editor = dialog.locator("#settings-notifications");
    await editor.waitFor();
    const row = editor.locator("label.settings-row", { hasText: w.kind });
    await row.scrollIntoViewIfNeeded();
    assert.equal(await row.locator("input").isChecked(), true, "as this device chose it");
    const fits = await page.evaluate(() => {
      const pane = document.querySelector(".settings-pane");
      return { sideways: pane.scrollWidth > pane.clientWidth + 1, width: pane.clientWidth };
    });
    assert.equal(fits.sideways, false, JSON.stringify(fits));
    await shot("settings-request-accept");
    pass("Settings → Notifications offers the kind with its words, fitting the pane", fits);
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
