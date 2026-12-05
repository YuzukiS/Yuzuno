// YN-239 (R-54, the approved design 10 "按状态选重点"): each project's glance on the whole of Home, in Chromium with the real
// page, entered by Home's own button (its address on a phone), every API answered here (no Core, no daily data). Synthetic projects, in the order
// the user set, one for each thing a glance puts first:
//  - atlas-app moves from waiting (an Ask and an approval) to running (an executor and a Job on its task, its card with
//    an expected time, a new report) to settled (nothing changed for three days), keeping its place;
//  - field-notes has two unread reports of the last day;
//  - lab-runs is the original screenshot's conflict: nothing in Needs you, its executors and Jobs at work on a task with
//    no card, and its lead's status still saying two questions wait for the user, out of date, with an expected time;
//    one of its Agents failed;
//  - handbook changed in the last day, everything read; old-site last spoke more than a year ago; new-idea has no card.
// At 1440 px with the mouse and the keyboard, and on a 390 px phone by touch, in Chinese and in English: what each glance
// says, that each item opens where it is answered and each card named opens its project's page at it, Reorder, nothing
// wider than the page, and screenshots of the three states. Screenshots and a JSON report go to YUZUNO_BROWSER_OUTPUT.
// YUZUNO_GLANCE_REQUEST=1, for a build with #1148 (YN-241): atlas-app also waits for the user to accept its R-7, which
// its glance lists with the rest and opens on its project's page.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/project-glance-check.mjs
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
const REQUEST = process.env.YUZUNO_GLANCE_REQUEST === "1";
const report = { task: "YN-239", fixture: "synthetic: six projects, one moving through three states", request: REQUEST, runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47398";
let now = Date.now();
const DAY = 24 * 60;
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
const ahead = (minutes) => new Date(now + minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas",
};
const executor = (id, projectId, task, title, state) => ({
  ...base, id, projectId, name: `${task} · Build`, kind: "executor", status: state === "running" ? "working" : "idle",
  executor: { state, agentId: id, task: { id: task, title, shortName: title } },
});
/** The Workspace's Agents in a phase of atlas-app: its executor runs only while it is at work. */
const agentsIn = (phase) => [
  { ...base, id: "la", projectId: "p-atlas", name: "Atlas lead", kind: "lead" },
  executor("e12", "p-atlas", "YN-12", "Export page", phase === "quiet" ? "archived" : "running"),
  { ...base, id: "ln", projectId: "p-notes", name: "Notes lead", kind: "lead" },
  executor("e31", "p-lab", "LR-31", "Policy round 38", "running"),
  executor("e32", "p-lab", "LR-32", "Seed sweep", "queued"),
  { ...base, id: "ll", projectId: "p-lab", name: "Lab lead", kind: "lead" },
  { ...base, id: "ld", projectId: "p-docs", name: "Docs lead", kind: "lead" },
  { ...base, id: "ls", projectId: "p-site", name: "Site lead", kind: "lead" },
];
const names = { "p-atlas": "atlas-app", "p-notes": "field-notes", "p-lab": "lab-runs", "p-docs": "handbook", "p-site": "old-site", "p-empty": "new-idea" };
const ORDER = ["p-atlas", "p-notes", "p-lab", "p-docs", "p-site", "p-empty"];
const projects = ORDER.map((id) => ({ id, name: names[id], defaultDirs: {}, createdAt: "", updatedAt: "" }));
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const summary = (text) => ({ root: "body", elements: { body: node("BriefBody", { summary: { lead: "lead" } }, ["lead"]), lead: node("Markdown", { text }) } });
const person = (agentId, name) => ({ agentId, name, state: "active" });
let ids = 500;
const section = (key, kind, title, minutes, owner, text, extra = {}) => ({
  id: ids++, key, kind, title, version: 2, owner, author: { agentId: owner.agentId, name: owner.name }, updatedAt: at(minutes), updatedTurnId: "t",
  body: summary(text), attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const read = (minutes) => ({ seen: { version: 2, at: at(minutes) } });
const status = (minutes, validFor = 14_400) => ({ status: { asOf: at(minutes), validFor, stale: false } });
const bind = (task, title, agentId, name) => ({ task: { id: task, title, shortName: title, status: "doing", archived: false },
  responsible: { agentId, name, kind: "executor", state: "running" } });
const panel = (id, sections, extra = {}) => ({
  project: { id, name: names[id] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
  contentEditors: { version: 1, editorAgentIds: [{ "p-atlas": "la", "p-notes": "ln", "p-lab": "ll", "p-docs": "ld", "p-site": "ls" }[id] ?? "none"] },
  errors: [], pending: [], jobs: [], unseen: 0, missing: [], brief: { version: 3, history: [], sections }, ...extra,
});

const ATLAS_SAID = "Export page v2 is the focus this week. The table layout comes first.";
const ATLAS_RUN = "Export page v2 builds the table layout. Column widths follow.";
const NOTES_NEW = "Three sites logged this week. The fourth waits for the rain to stop.";
const LAB_SAID = "Two questions wait for your decision. Seeds and budget are open.";
const DOCS_SAID = "Chapter 4 is drafted. Review starts Monday.";
const SITE_SAID = "The site moved to the new host. Nothing else is planned.";

/** Home's read in a phase of atlas-app: "ask", "run" or "quiet" (three days later for atlas-app alone). */
function home(phase) {
  ids = 500;
  const lead = person("la", "Atlas lead");
  const builder = person("e12", "YN-12 · Build");
  const later = phase === "quiet" ? 3 * DAY : 0;
  const atlas = [
    section("overview", "status", "Atlas this week", 40 + later, lead, ATLAS_SAID, status(40 + later, 86_400)),
    section("yn-12", "status", "YN-12 · Export page", (phase === "run" ? 4 : 50) + later, builder, phase === "run" ? ATLAS_RUN : "Two layouts are ready to choose from.", {
      ...status((phase === "run" ? 4 : 50) + later), card: bind("YN-12", "Export page", "e12", "YN-12 · Build"),
      ...(phase === "run" ? { time: { eta: ahead(90) } } : {}),
    }),
    section("yn-12/layout", "ask", "Which export layout?", 45 + later, builder, "Table or cards for the export page?", {
      card: bind("YN-12", "Export page", "e12", "YN-12 · Build"),
      ask: phase === "ask"
        ? { question: "Table or cards?", state: "open", reply: { options: [{ id: "table", label: "Table" }, { id: "cards", label: "Cards" }], freeText: true } }
        : { question: "Table or cards?", state: "replied", repliedAt: at(30 + later), replyText: "Table", reply: { options: [{ id: "table", label: "Table" }, { id: "cards", label: "Cards" }], freeText: true } },
      ...(phase === "ask" ? {} : read(30 + later)),
    }),
    section("yn-11", "report", "YN-11 · Import page", (phase === "ask" ? 26 * 60 : 120) + later, person("la", "Atlas lead"), "The import page shipped with core.41. It reads CSV and JSON.",
      phase === "quiet" ? read(later) : {}),
  ];
  const sections = {
    "p-atlas": atlas,
    "p-notes": [
      section("week", "status", "Field week", 2 * DAY, person("ln", "Notes lead"), "Fieldwork runs until Friday.", { ...status(2 * DAY, 604_800), ...read(DAY) }),
      section("field-log", "report", "Field log", 120, person("ln", "Notes lead"), NOTES_NEW),
      section("soil", "report", "Soil samples", 360, person("ln", "Notes lead"), "Soil samples are back from the lab. Two sites differ."),
      section("old-log", "report", "Last week's log", 3 * DAY, person("ln", "Notes lead"), "Two sites logged.", read(2 * DAY)),
    ],
    "p-lab": [
      // Written before the user answered: out of date, still waiting for them, with an expected time of its own.
      section("plan", "status", "Lab plan", 300, person("ll", "Lab lead"), LAB_SAID, {
        status: { asOf: at(300), validFor: 14_400, stale: true }, time: { eta: ahead(120) }, ...read(290),
      }),
      section("round-37", "report", "Round 37 result", 280, person("ll", "Lab lead"), "Spike memory beats GRU and ALIF in round 37."),
    ],
    "p-docs": [
      section("progress", "status", "Handbook progress", 180, person("ld", "Docs lead"), DOCS_SAID, { ...status(180, 86_400), ...read(170) }),
      section("ch3", "report", "Chapter 3", 20 * 60, person("ld", "Docs lead"), "Chapter 3 is final.", read(19 * 60)),
    ],
    "p-site": [
      section("state", "status", "Site state", 400 * DAY, person("ls", "Site lead"), SITE_SAID, { ...status(400 * DAY, 86_400), ...read(399 * DAY) }),
      section("launch", "report", "Launch", 410 * DAY, person("ls", "Site lead"), "The site launched.", read(409 * DAY)),
    ],
    "p-empty": [],
  };
  const needsYou = phase === "ask"
    ? [
      { kind: "ask", projectId: "p-atlas", agentId: "e12", agentName: "YN-12 · Build", sectionKey: "yn-12/layout", title: "Which export layout?", since: at(45) },
      { kind: "approval", projectId: "p-atlas", agentId: "e12", agentName: "YN-12 · Build", requestId: "r-9", title: "Run the export build", since: at(20) },
      // A request waiting for the user to accept it, as #1148's Core puts it in Needs you: its front desk is its agent.
      ...(REQUEST ? [{ kind: "request", projectId: "p-atlas", projectName: names["p-atlas"], agentId: "la", agentName: "Atlas lead", n: 7,
        title: "Import page", untitled: false, result: { kind: "note", text: "The import page shipped with core.41." }, since: at(10) }] : []),
    ]
    : [];
  return {
    generatedAt: at(0), order: state.order, needsYou,
    projects: [
      panel("p-atlas", sections["p-atlas"], {
        unseen: phase === "quiet" ? 0 : 2,
        pending: phase === "ask" ? [{ id: "r-9", agentId: "e12", agentName: "YN-12 · Build", method: "item/commandExecution/requestApproval",
          params: { command: "npm run build", reason: "Run the export build" }, createdAt: at(20) }] : [],
        jobs: phase === "run" ? [{ id: "j-12", name: "web build", status: "running", agentId: "e12", agentName: "YN-12 · Build", taskRef: "YN-12" }] : [],
      }),
      panel("p-notes", sections["p-notes"], { unseen: 2 }),
      panel("p-lab", sections["p-lab"], {
        unseen: 2,
        errors: [{ agentId: "e30", agentName: "LR-30 · Probe", message: "Codex exited unexpectedly", at: at(15) }],
        jobs: [
          { id: "j-a", name: "train policy A", status: "running", agentId: "e31", agentName: "LR-31 · Build", taskRef: "LR-31" },
          { id: "j-b", name: "train policy B", status: "running", agentId: "e31", agentName: "LR-31 · Build", taskRef: "LR-31" },
          { id: "j-c", name: "seed sweep", status: "queued", agentId: "e32", agentName: "LR-32 · Build", taskRef: "LR-32" },
        ],
      }),
      panel("p-docs", sections["p-docs"]),
      panel("p-site", sections["p-site"]),
      panel("p-empty", sections["p-empty"]),
    ],
  };
}
/** atlas-app's R-7, answered by its front desk and waiting for the user to accept it (#1148's shape). */
const atlasRequest = () => ({
  id: "q-7", n: 7, text: "Ship the import page, please", textBlocks: null, images: [], files: [], title: "Import page", createdAt: at(600),
  frontAgentId: "la", messageId: "m7", delivery: "accepted", replies: [], routes: [], cards: [], progress: { cards: 0, ended: 0 }, lines: [],
  state: "answered", confirmedAt: null, from: null, proposals: [],
  notes: [{ n: 1, note: "The import page shipped with core.41.", by: { agentId: "la", name: "Atlas lead" }, at: at(10), replyTo: null }],
});
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const state = { phase: "ask", order: [...ORDER], reads: [] };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
// The daily look, dark Yuzu, on a desktop and a phone; the light default in English beside it.
const DARK_YUZU = { theme: "dark", palette: "yuzu", fontSize: 16 };
const runs = [
  { name: "zh-1440-dark-yuzu", viewport: { width: 1440, height: 1000 }, phone: false, language: "zh-Hans", appearance: DARK_YUZU },
  { name: "en-1440-light", viewport: { width: 1440, height: 1000 }, phone: false, language: "en", appearance: null },
  { name: "zh-phone-390-dark-yuzu", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans", appearance: DARK_YUZU },
  { name: "en-phone-390-light", viewport: { width: 390, height: 844 }, phone: true, language: "en", appearance: null },
];
let passed = 0;
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "project-glance-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
console.log(`project-glance-check: ${report.runs.length} runs, ${passed} checks`);

function pass(run, what, facts) {
  passed += 1;
  report.runs.at(-1).passed.push(what);
  console.log(`PASS [${run.name}] ${what}${facts ? ` ${JSON.stringify(facts)}` : ""}`);
}

async function check(run) {
  now = Date.now();
  state.phase = "ask";
  state.order = [...ORDER];
  const zh = run.language === "zh-Hans";
  const w = (en, cn) => (zh ? cn : en);
  const result = { run: run.name, viewport: run.viewport, passed: [], facts: {}, shots: [] };
  report.runs.push(result);
  const context = await browser.newContext({
    viewport: run.viewport, locale: zh ? "zh-CN" : "en-US", timezoneId: "UTC", deviceScaleFactor: run.phone ? 2 : 1,
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript(({ language, appearance }) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    if (appearance) localStorage.setItem("yuzuno.appearance", JSON.stringify(appearance));
  }, { language: run.language, appearance: run.appearance });
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/workspace") {
      state.reads.push({ phase: state.phase, at: Date.now() });
      return route.fulfill({ json: { workspace: { id: "ws-239" }, agents: agentsIn(state.phase), projects, runtime: { connected: true }, defaultCwd: "/w" } });
    }
    if (path === "/api/home") return route.fulfill({ json: home(state.phase) });
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
      if (method === "PUT" && /^\/api\/agents\/\w+\/reading$/.test(path)) return route.fulfill({ json: { accepted: true } });
      if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
      if (method === "POST" && path === "/api/home/order") {
        const body = JSON.parse(request.postData() || "{}");
        report.posts.push({ run: run.name, path, order: body.projectIds });
        state.order = body.projectIds;
        return route.fulfill({ json: { order: body.projectIds } });
      }
      report.posts.push({ run: run.name, method, path, unexpected: true });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agentsIn(state.phase).find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    if (/^\/api\/projects\/[^/]+\/front-desk$/.test(path)) return route.fulfill({ json: { version: 1, agentId: null, effectiveAgentId: null } });
    if (/^\/api\/projects\/[^/]+\/requests$/.test(path)) {
      const requests = REQUEST && path === "/api/projects/p-atlas/requests" && !url.searchParams.get("before") ? [atlasRequest()] : [];
      return route.fulfill({ json: { requests, hasMore: false, kept: [] } });
    }
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-load": { at: at(0), cpu: { cores: 16, totalPct: 10, jobsPct: 4, agentsPct: null, otherPct: null },
        memory: { totalMiB: 65536, usedMiB: 16000, availableMiB: 49536, jobsMiB: 2048, agentsMiB: null }, gpus: null, jobs: [] },
      "/api/machine-live": { machines: [] }, "/api/collaboration/github_repositories": { repositories: [], links: [] },
      "/api/catchup": { items: [], generatedAt: at(0), source: "records", coverage: { fromSeq: 0, toSeq: 0 } },
      "/api/executor-templates": { available: [] },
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
  const tap = async (locator) => (run.phone ? locator.tap() : locator.click());
  // What a reader sees of it: its rendered text, each flex item apart.
  const text = (locator) => locator.evaluate((el) => el.innerText.replace(/\s+/g, " ").trim());
  const glance = (id) => page.locator(`[data-glance-project="${id}"]`);
  const order = () => page.locator("[data-glance-project]").evaluateAll((els) => els.map((el) => el.dataset.glanceProject));
  const focuses = () => page.locator("[data-glance-project]").evaluateAll((els) => els.map((el) => el.dataset.glanceFocus));
  const listed = (id) => glance(id).locator(".project-glance-recent .project-glance-card").evaluateAll((els) => els.map((el) => el.textContent));
  const shot = async (name) => {
    const file = `${run.name}-${name}.png`;
    const list = page.locator(".project-glance-list");
    // A phone's list is taller than its screen, and the part past it is not drawn: the screen grows for the picture.
    const tall = run.phone && (await list.evaluate((el) => el.scrollHeight)) + 200 > run.viewport.height;
    if (tall) await page.setViewportSize({ width: run.viewport.width, height: (await list.evaluate((el) => el.scrollHeight)) + 400 });
    await list.screenshot({ path: join(output, file) });
    if (tall) await page.setViewportSize(run.viewport);
    result.shots.push(file);
    if (run.phone) await onScreen(name);
  };
  // What a phone's screen shows of atlas-app: its card in view, its title and its last line under nothing else.
  const onScreen = async (name) => {
    const card = glance("p-atlas");
    await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const seen = await card.evaluate((el) => {
      const shown = (target) => {
        if (!target) return true;
        const r = target.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + r.height / 2);
        return !!hit && target.contains(hit);
      };
      return { title: shown(el.querySelector("h3")), last: shown([...el.querySelectorAll(".project-glance-recent li")].at(-1) ?? null) };
    });
    assert.deepEqual(seen, { title: true, last: true }, `atlas-app's title and last line are on the screen, under nothing (${name})`);
    const file = `${run.name}-${name}-screen.png`;
    await page.screenshot({ path: join(output, file) });
    result.shots.push(file);
  };
  // Nothing of a glance is wider than Home, and each line it puts first is there to read.
  const fits = () => page.evaluate(() => {
    const view = document.querySelector(".home-view").getBoundingClientRect();
    const wide = [...document.querySelectorAll(".project-glance, .project-glance *")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > view.right + 1 || r.left < view.left - 1); })
      .map((el) => el.className || el.tagName).slice(0, 10);
    const lines = [...document.querySelectorAll(".project-glance-line strong")].map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent, height: Math.round(r.height), size: parseFloat(getComputedStyle(el).fontSize) };
    });
    return { wide, lines };
  });
  const home_ = async () => {
    if (run.phone) await page.goBack();
    else await page.locator(".catchup-nav:not(.collab-nav)").first().click();
    await glance("p-atlas").waitFor({ timeout: 15_000 });
  };
  const marked = (selector) => page.waitForFunction((s) => document.querySelector(s)?.hasAttribute("data-home-highlight"), selector, { timeout: 10_000 });
  const refresh = async (focus) => {
    const since = Date.now();
    await page.locator(".home-refresh").click();
    try {
      await page.waitForFunction((f) => document.querySelector('[data-glance-project="p-atlas"]')?.dataset.glanceFocus === f, focus, { timeout: 20_000 });
    } catch (error) {
      const atlas = glance("p-atlas");
      const seen = { focus: await atlas.getAttribute("data-glance-focus"), text: await text(atlas),
        workspaceReads: state.reads.filter((r) => r.at >= since).map((r) => r.phase), visibility: await page.evaluate(() => document.visibilityState) };
      throw new Error(`atlas-app did not become ${focus}: ${JSON.stringify(seen)}`, { cause: error });
    }
  };
  try {
    // Home as the user enters it: its own button, or on a phone its address, as a link from elsewhere opens it.
    if (run.phone) await page.goto(`http://${HOST}/#/home?w=ws-239`);
    else {
      await page.goto(`http://${HOST}/`);
      await page.locator(".catchup-nav:not(.collab-nav)").first().click();
    }
    await glance("p-empty").waitFor({ timeout: 15_000 });
    assert.deepEqual(await order(), ORDER, "the projects in the order the user set");
    assert.deepEqual(await focuses(), ["needs", "reports", "working", "updated", "settled", "settled"]);
    pass(run, "each project's glance puts first what its state does, in the user's order", await focuses());

    // Waiting: the items of Needs you, counted as its chip counts them, each opening where it is answered.
    const atlas = glance("p-atlas");
    const waitingCount = REQUEST ? 3 : 2;
    assert.equal(await text(atlas.locator(".project-glance-line")), w(`${waitingCount} things wait for you`, `${waitingCount} 项等你处理`));
    assert.deepEqual(await listed("p-atlas"), ["Which export layout?", "Run the export build", ...(REQUEST ? ["Import page"] : [])]);
    assert.equal(await text(atlas.locator(".home-chip.is-attention")), w(`${waitingCount} need you`, `${waitingCount} 项需要你`));
    await shot("1-waiting");
    const layout = await fits();
    assert.deepEqual(layout.wide, [], "nothing wider than Home");
    assert.ok(layout.lines.every((l) => l.text && l.height > 0 && l.size >= 12), `each first line is there to read: ${JSON.stringify(layout.lines)}`);
    result.facts.waiting = layout.lines;
    pass(run, "waiting: what needs the user, counted as its chip, nothing wider than Home", layout.lines.map((l) => l.text));
    await tap(atlas.locator(".project-glance-recent button").first());
    await marked('[data-needs-you="ask:p-atlas:yn-12/layout"] > [data-section-key]');
    if (run.phone) {
      await tap(atlas.locator(".project-glance-recent button").nth(1));
    } else {
      // The keyboard: the glance's own buttons, Enter on the second.
      await atlas.locator(".project-glance-recent button").nth(1).focus();
      await page.keyboard.press("Enter");
    }
    await marked('[data-needs-you="approval:r-9"]');
    pass(run, `each item opens at its card in Needs you, ${run.phone ? "by touch" : "by mouse and by the keyboard"}`);
    if (REQUEST) {
      // #1148: a request to accept opens its block on its project's page, as Needs you opens it.
      await tap(atlas.locator(".project-glance-recent button").nth(2));
      await page.locator('[data-project-home="p-atlas"] [data-request-block="7"]').waitFor({ timeout: 15_000 });
      await page.screenshot({ path: join(output, `${run.name}-1b-request-opened.png`) });
      result.shots.push(`${run.name}-1b-request-opened.png`);
      pass(run, "a request waiting for acceptance opens its block on its project's page");
      await home_();
    }

    // Running: the same project in its place, its work, the card that says what it is, and the newest report.
    state.phase = "run";
    await refresh("working");
    assert.equal((await order()).indexOf("p-atlas"), 0, "atlas-app keeps its place");
    // Said once, by the task's card, named as its source; not listed again under it.
    assert.equal(await text(atlas.locator(".project-glance-line strong")), "Export page v2 builds the table layout.");
    assert.equal(await text(atlas.locator(".project-glance-source")), "YN-12 · Build · YN-12 · Export page");
    assert.match(await text(atlas.locator(".project-glance-facts")), zh ? /执行者 运行 1.*Job 运行中 1/ : /Executors: 1 running.*1 Job running/);
    assert.match(await text(atlas.locator(".project-glance-more")), zh ? /^卡片预计 .+ 完成$/ : /^Expected by .+, as its card says$/);
    assert.deepEqual(await listed("p-atlas"), ["The import page shipped with core.41."]);
    await tap(atlas.locator(".project-glance-work > summary"));
    assert.match(await text(atlas.locator(".project-glance-work")), zh
      ? /查看运行中的工作 YN-12 · Export page 运行中 web build · YN-12 · Build 运行中/
      : /What is running YN-12 · Export page running web build · YN-12 · Build running/);
    assert.equal(await page.locator("[data-project-home]").count(), 0, "opening what runs stays on Home");
    await shot("2-running");
    pass(run, "running: atlas-app in its place says its work, its card's expected time, its basis and newest report");
    // The original screenshot's conflict: Needs you is empty, lab-runs runs, and its lead's status still says it waits.
    assert.equal(await text(page.locator("#home-needs-title .nav-count")), "0");
    const lab = glance("p-lab");
    assert.equal(await lab.getAttribute("data-glance-focus"), "working");
    assert.equal(await text(lab.locator(".project-glance-line")), "LR-31 · Policy round 38", "what runs says what goes on");
    assert.equal(await lab.locator(".project-glance-more").count(), 0, "the old status gives no expected time");
    const [oldBasis, newest] = await listed("p-lab");
    assert.equal(oldBasis, `${zh ? "5 小时前" : "5 h ago"} · Two questions wait for your decision.`, "the old status says first when it was true");
    assert.equal(newest, "Spike memory beats GRU and ALIF in round 37.");
    assert.equal(await lab.locator(".project-glance-recent li.is-stale").count(), 1, "only the old status is set apart as then");
    result.facts.conflict = { line: await text(lab.locator(".project-glance-line")), basis: oldBasis };
    pass(run, "the screenshot's conflict: Needs you 0, lab-runs headed by what runs, its old status a basis dated as then", result.facts.conflict);
    // The card a line comes from: its project's page, at that card.
    await tap(atlas.locator(".project-glance-source"));
    await marked("#home-section-p-atlas-yn-12");
    pass(run, "the line's source opens atlas-app's page at that card");
    await home_();

    // Settled three days later: its last word, dated, in the same place, and the way to that card.
    state.phase = "quiet";
    await refresh("settled");
    assert.equal((await order()).indexOf("p-atlas"), 0, "atlas-app keeps its place");
    const quiet = await text(atlas.locator(".project-glance-line"));
    assert.match(quiet, /^\d{1,2}\/\d{1,2} · Export page v2 is the focus this week\.$/);
    assert.match(await text(atlas.locator(".project-glance-facts")), zh ? /24 小时无卡片更新 无待处理或运行中的工作 查看当时记录 ›/ : /No card changed in 24 hours Nothing waits or runs View that card ›/);
    await shot("3-settled");
    result.facts.settled = quiet;
    pass(run, "settled: atlas-app in its place says its last word with its date", quiet);
    await tap(atlas.locator(".project-glance-link"));
    await marked("#home-section-p-atlas-overview");
    pass(run, "View that card opens the page at the card the line comes from");
    await home_();

    // The other states, each readable and each opening its page.
    assert.deepEqual(await listed("p-notes"), ["Three sites logged this week.", "Soil samples are back from the lab."]);
    assert.equal(await text(glance("p-notes").locator(".project-glance-line")), w("2 unread reports from the last 24 hours", "近 24 小时有 2 份未读报告"));
    await tap(glance("p-notes").locator(".project-glance-recent button").first());
    await marked("#home-section-p-notes-field-log");
    await home_();
    pass(run, "reports: the unread reports of the last day, each opening its page at it");
    assert.match(await text(glance("p-lab").locator(".project-glance-facts")), zh ? /执行者 运行 1 · 排队 1.*Job 运行中 2.*Job 等待中 1.*错误 1/ : /Executors: 1 running · 1 queued.*2 Jobs running.*1 Job waiting.*1 error/);
    pass(run, "lab-runs: its work counted as Core counts it, its Agent's error said");
    assert.equal(await text(glance("p-docs").locator(".project-glance-line p")), "Chapter 4 is drafted.");
    assert.equal(await text(glance("p-docs").locator(".project-glance-source")), "Docs lead · Handbook progress");
    assert.deepEqual(await listed("p-docs"), ["Chapter 3 is final."]);
    pass(run, "updated: what the project says now, where it comes from, and what else changed");
    const old = await text(glance("p-site").locator(".project-glance-line"));
    const year = String(new Date(now - 400 * DAY * 60_000).getUTCFullYear());
    assert.ok(old.includes(year) && old.endsWith("The site moved to the new host."), `an old project's date says its year: ${old}`);
    await tap(glance("p-site").locator("h3"));
    await page.locator('[data-project-home="p-site"]').waitFor({ timeout: 15_000 });
    await home_();
    pass(run, "an old project: its last word with its year, the card opens its page", old);
    assert.equal(await text(glance("p-empty").locator(".project-glance-line")), w("No cards yet", "还没有卡片"));
    if (run.phone) await tap(glance("p-empty").locator(".project-glance-open"));
    else {
      await glance("p-empty").locator(".project-glance-open").focus();
      await page.keyboard.press("Enter");
    }
    await page.locator('[data-project-home="p-empty"]').waitFor({ timeout: 15_000 });
    await home_();
    pass(run, "an empty project says so and opens its page");

    // Reorder as before: the arrows move a project, the order is saved, what each glance says goes with it.
    await page.getByRole("button", { name: w("Reorder", "调整顺序"), exact: true }).click();
    await tap(page.getByRole("button", { name: w(`Move ${names["p-notes"]} up`, `上移 ${names["p-notes"]}`) }));
    await page.waitForFunction(() => document.querySelector("[data-glance-project]")?.dataset.glanceProject === "p-notes", null, { timeout: 10_000 });
    assert.deepEqual(state.order.slice(0, 2), ["p-notes", "p-atlas"], "the order saved");
    assert.deepEqual(await focuses(), ["reports", "settled", "working", "updated", "settled", "settled"]);
    await page.getByRole("button", { name: w("Done", "完成"), exact: true }).click();
    pass(run, "Reorder moves a glance and saves the order");
    assert.deepEqual((await fits()).wide, [], "nothing wider than Home");
  } finally {
    await context.close();
  }
}
