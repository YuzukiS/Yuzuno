// YN-273 (R-87, the approved design v2): a request's conversation in Chromium with the real page, entered from Home, every
// API answered here (no Core, no daily data). Synthetic data, one request per part of the design:
//  - R-87 (§3.1): the request's words with three images and a file, follow-up #1 with none, #2 with one; image 2's thumbnail
//    cannot be read. Thumbnails whole at their own proportions, numbered, opening the original, the focus back on close;
//  - R-79 (§3.2 ⑤): follow-up #6 replied by the front desk, then the lead's delivery: a short answer, and a report whose
//    version 8 was delivered before #6. The reply right under its follow-up, the delivery by who and when;
//  - R-80 (§3.2 ③): the same delivery with no reply yet: the follow-up still waits, the result is no reply;
//  - R-85 (§3.3): the conversation reads its task's progress, results, completion and reopening, by who each record names,
//    older progress folded, the one Now shows marked.
// At 1360 px with the mouse and the keyboard, and on a 390 px phone by touch (a pinch in the viewer), in Chinese and in
// English. Screenshots and a JSON report go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-conversation-check.mjs
// Add --cards to exercise the R-105 progress popup and outputs on the same real page, --stage-checks for R-107's
// checks and decisions on a report (stage-check-cases.mjs), or --reply-details for R-118's whole answers under the
// front desk's notes (reply-detail-cases.mjs), or --wide for R-133's wide page, its columns, dock and wide cards
// (wide-layout-cases.mjs).
import assert from "node:assert/strict";
import { addCardCases, cardRuns, checkCards } from "./request-card-cases.mjs";
import { addStageCases, checkStages, stageAgents, stageRoute, stageRuns } from "./stage-check-cases.mjs";
import { addReplyCases, checkReplies, replyRuns } from "./reply-detail-cases.mjs";
import { addWideCases, checkWide, wideRuns } from "./wide-layout-cases.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const cards = process.argv.includes("--cards");
const stages = process.argv.includes("--stage-checks");
const replies = process.argv.includes("--reply-details");
const wide = process.argv.includes("--wide");
const report = { task: wide ? "YN-312" : replies ? "YN-298" : stages ? "YN-290" : cards ? "YN-287" : "YN-273", fixture: "synthetic", runs: [], reads: [], writes: [], unexpected: [], errors: [] };
const HOST = "localhost:47399";
let now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

/** A PNG drawn row by row: `paint(y)` gives one row, 3 bytes a pixel. */
function png(width, height, paint) {
  const raw = Buffer.alloc((1 + width * 3) * height);
  for (let y = 0; y < height; y++) paint(y).copy(raw, y * (1 + width * 3) + 1);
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
/** Two bands, so a crop or a stretch would show. */
const banded = (width, height, top, bottom) => png(width, height, (y) => {
  const row = Buffer.alloc(width * 3);
  for (let x = 0; x < width; x++) row.set(y < height / 2 ? top : bottom, x * 3);
  return row;
});
// Each image's original and its thumbnail, as Core keeps them; image 2 is gone (both 404).
const images = {
  "aaa1.png": { original: banded(1600, 900, [122, 156, 110], [94, 129, 172]), thumb: banded(320, 180, [122, 156, 110], [94, 129, 172]), size: [1600, 900] },
  "ccc3.png": { original: banded(600, 1200, [196, 148, 92], [250, 250, 246]), thumb: banded(160, 320, [196, 148, 92], [250, 250, 246]), size: [600, 1200] },
  "ddd4.png": { original: banded(900, 900, [88, 117, 82], [196, 64, 60]), thumb: banded(240, 240, [88, 117, 82], [196, 64, 60]), size: [900, 900] },
};

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const executor = (id, task, label, title) => ({ ...base, id, name: `${task} · ${label}`, kind: "executor", status: "working",
  executor: { state: "running", task: { id: task, title, shortName: title } } });
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  executor("e273", "YN-273", "Build", "Images"),
  executor("e271", "YN-271", "Quick fix", "Two rows"),
  executor("e266", "YN-266", "Design", "Restarts"),
  executor("e267", "YN-267", "Design", "Runners"),
];
const projects = [{ id: "p-dev", name: "atlas", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const desk = { agentId: "l", name: "Dev Lead" };
const leadBy = { agentId: "l", name: "Dev Lead", kind: "lead" };
const exec271 = { agentId: "e271", name: "YN-271 · Quick fix", kind: "executor" };
const who = (id) => {
  const agent = agents.find((a) => a.id === id);
  return { agentId: id, name: agent.name, kind: agent.kind, state: agent.kind === "executor" ? "running" : "active" };
};
const ownerOf = (id) => ({ agentId: id, name: agents.find((a) => a.id === id).name, state: "active" });
let ids = 900;
const summary = (text) => ({ root: "body", elements: { body: node("BriefBody", { summary: { lead: "lead", size: "wide" } }, ["lead"]), lead: node("Markdown", { text }) } });
const section = (key, kind, title, minutes, owner, text, extra = {}) => ({
  id: ids++, key, kind, title, version: 2, owner, author: { agentId: owner.agentId, name: owner.name }, authorKnown: true, updatedAt: at(minutes),
  updatedTurnId: "t", body: summary(text), attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const bind = (task, title, agent, status = "doing") => ({ task: { id: task, title, shortName: title, status, archived: false }, responsible: who(agent) });
const follow = (n, minutes, text, images = []) => ({ n, text, textBlocks: null, images, files: [], at: at(minutes), messageId: `f-${n}-${minutes}`,
  deliveredTo: [{ agentId: "l", name: "Dev Lead", delivery: "accepted" }] });

const R79_REPLY = "Yes. Design the local host first: start from the Claude host on this machine, keep the remote runner for later, and check "
  + "the approval wait against version 8 before anything else, so the takeover that failed last time is covered by the design itself.";
const R79_ANSWER = "Start with the local Claude host, the desktop shell checking the interface.";

function data() {
  ids = 900;
  // R-87: images in the conversation.
  const s87 = section("yn-273", "status", "R-87 · images in the conversation", 5, ownerOf("e273"), "Images under each message.", {
    status: { asOf: at(5), validFor: 3600, stale: false }, card: bind("YN-273", "Images", "e273") });
  // R-79 and R-80: the lead's delivery after follow-up #6, with or without the front desk's reply first.
  const delivery = (n, task, key, agent, replied, pulls = []) => {
    const s = section(key, "report", `Core restarts and running turns ${n}`, 14, ownerOf(agent), "Version 8 of the design.", {
      version: 8, card: bind(task, "Restarts", agent, "done") });
    const v8 = { kind: "report", title: s.title, note: null, key, version: 8, sectionId: s.id, state: "live", currentVersion: 8, since: at(14) };
    const answer = { kind: "answer", title: "Go ahead", note: null, text: R79_ANSWER, since: at(2) };
    const card = { sectionId: s.id, key, title: s.title, live: true, responsible: who("l"),
      task: { id: task, status: "done", archived: false, progress: "Re-checking version 8.", progressAt: at(2.4), progressBy: leadBy, blocker: null },
      result: { id: `r-${n}`, status: "done", reportedAt: at(2), reportedBy: desk },
      deliverables: { resultId: `r-${n}`, reportedAt: at(2), reportedBy: desk, items: [...(pulls.length ? pulls : [answer]), v8] }, prs: { items: [] } };
    const r = request(n, 600, `Detailed design ${n}`, [card], { state: "ended", deliveredAt: at(2), reopenedBy: null,
      replies: [follow(6, 9, "Can we start the detailed design now?")],
      notes: [{ n: 1, note: "On it.", by: desk, at: at(599), replyTo: null }, ...(replied ? [{ n: 2, note: R79_REPLY, by: desk, at: at(8.9), replyTo: [6] }] : [])] });
    return { s, r };
  };
  const d79 = delivery(79, "YN-266", "yn-266", "e266", true);
  const pull = (number, title) => ({ kind: "pr", title, number, repository: "example/atlas",
    url: `https://example.test/pull/${number}`, note: null, since: at(2) });
  const d80 = delivery(80, "YN-267", "yn-267", "e267", false,
    [pull(1208, "Simplify the New agent form"), pull(1209, "Browse folders on the selected machine")]);
  // R-85: a task's way, read from the request's updates.
  const s85 = section("yn-271", "status", "Two rows apart", 2, ownerOf("e271"), "Two rows apart.", {
    status: { asOf: at(2), validFor: 3600, stale: false }, card: bind("YN-271", "Two rows", "e271") });
  const card = (s, task, agent, extra = {}) => ({ sectionId: s.id, key: s.key, title: s.title, live: true, responsible: who(agent),
    task: { id: task, status: "doing", archived: false, progress: null, progressAt: null, blocker: null }, prs: { items: [] }, ...extra });
  const r85 = request(85, 30, "Two rows apart", [card(s85, "YN-271", "e271", {
    task: { id: "YN-271", status: "doing", archived: false, progress: "PR #1195 open, waiting for CI.", progressAt: at(1), progressBy: exec271, blocker: null } })], {
    notes: [{ n: 1, note: "The two get folded together; I'll split them by author.", by: desk, at: at(25), replyTo: null }],
    lines: [{ kind: "done", task: "YN-271", status: "done", at: at(20), cardSectionId: s85.id, title: s85.title }] });
  const r87 = request(87, 60, "Images in the conversation", [card(s87, "YN-273", "e273")], {
    text: "See images 1 and 2: the project's answer is needed too. See image 3.",
    images: ["aaa1.png", "bbb2.png", "ccc3.png"], files: [{ id: "f-1", name: "notes.txt", bytes: 120 }],
    notes: Array.from({ length: 20 }, (_, i) => ({ n: i + 1, note: `Progress update ${i + 1}.`, by: desk, at: at(35 - i) })),
    replies: [follow(1, 50, "Show my images in the conversation too."), follow(2, 10, "And this one, from the phone.", ["ddd4.png"])] });
  const updates = {
    85: { items: [
      { kind: "progress", task: "YN-271", seq: 1, at: at(24), by: exec271, text: "Step one.", status: null },
      { kind: "progress", task: "YN-271", seq: 2, at: at(23), by: exec271, text: "Step two.", status: null },
      { kind: "progress", task: "YN-271", seq: 3, at: at(22), by: null, text: "Step three.", status: null },
      { kind: "progress", task: "YN-271", seq: 4, at: at(21.5), by: exec271, text: "Step three. ", status: null },
      { kind: "progress", task: "YN-271", seq: 5, at: at(21), by: exec271, text: "Removed the fold; each letter is its own row.", status: null },
      { kind: "result", task: "YN-271", seq: 6, at: at(20), by: exec271, resultId: "r6", status: "done",
        deliverables: [{ kind: "pr", title: "Split letters", note: null, url: "https://example.test/pull/1195", repository: "o/r", number: 1195 }] },
      { kind: "state", task: "YN-271", seq: 6, at: at(20), by: exec271, from: "doing", to: "done" },
      { kind: "state", task: "YN-271", seq: 7, at: at(10), by: leadBy, from: "done", to: "doing" },
      { kind: "progress", task: "YN-271", seq: 7, at: at(10), by: leadBy, text: "Reopened for the phone layout.", status: "doing" },
      { kind: "status", task: "YN-271", at: at(2), by: exec271, sectionId: s85.id, key: "yn-271", version: 2, title: s85.title, lead: "Two rows apart.", asOf: at(2) },
      { kind: "progress", task: "YN-271", seq: 8, at: r85.cards[0].task.progressAt, by: exec271, text: "PR #1195 open, waiting for CI.", status: null },
    ], more: [{ task: "YN-271", kind: "progress" }] },
  };
  return {
    sections: [s87, d79.s, d80.s, s85],
    requests: { requests: [r87, r85, d80.r, d79.r], hasMore: false, kept: [],
      installedRelease: { releaseId: "core-20261207-abcdef0", version: "core.41", gitSha: "a".repeat(40) }, mergedAfterInstalled: 0 },
    updates,
  };
}
function request(n, minutes, title, cards, extra = {}) {
  return { id: `req-${n}`, n, text: `Words of R-${n}`, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "l",
    messageId: `m${n}`, delivery: "accepted", replies: [], notes: [], routes: [], cards, state: "doing", confirmedAt: null,
    progress: { cards: cards.length, ended: 0 }, lines: [], from: null, proposals: [], ...extra };
}
const home = (sections, needsYou = []) => ({
  generatedAt: at(0), order: ["p-dev"], needsYou,
  projects: [{
    project: { id: "p-dev", name: "atlas" }, agents: { working: 4, idle: 1, waiting: 0, error: 0, offline: 0, total: 5 },
    contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
    brief: { version: 9, history: [], sections },
  }],
});
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const near = (a, b, slack, what) => assert.ok(Math.abs(a - b) <= slack, `${what}: ${a} vs ${b}`);
const touch = (cdp, type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });

// --wide keeps Chromium's classic scrollbar, which takes its gutter from Home's scroller and not from the dock.
const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium",
  ...(wide ? { ignoreDefaultArgs: ["--hide-scrollbars"] } : {}) });
const runs = wide ? wideRuns : replies ? replyRuns : stages ? stageRuns : cards ? cardRuns : [
  { name: "zh-1360", viewport: { width: 1360, height: 900 }, phone: false, language: "zh-Hans" },
  { name: "en-1360", viewport: { width: 1360, height: 900 }, phone: false, language: "en" },
  { name: "zh-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans" },
  { name: "en-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "en" },
];
let passed = 0;
try {
  for (const run of runs) {
    try {
      await check(run);
    } catch (error) {
      if (!cards && !stages && !replies && !wide) throw error;
      report.errors.push(`${run.name}: ${error.stack}`);
      console.error(run.name, error);
    }
  }
} finally {
  await browser.close();
  await writeFile(join(output, wide ? "wide-layout.json" : replies ? "reply-details.json" : stages ? "stage-checks.json" : cards ? "request-cards.json" : "request-conversation-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
console.log(`request-conversation-check: ${report.runs.length} runs, ${passed} checks`);

function pass(run, what, facts) {
  passed += 1;
  console.log(`PASS [${run.name}] ${what}${facts ? ` ${JSON.stringify(facts)}` : ""}`);
}

async function check(run) {
  now = Date.now();
  const zh = run.language === "zh-Hans";
  const w = (en, cn) => (zh ? cn : en);
  const result = { run: run.name, viewport: run.viewport, facts: {}, shots: [] };
  report.runs.push(result);
  const context = await browser.newContext({
    viewport: run.viewport, locale: zh ? "zh-CN" : "en-US", timezoneId: "UTC", deviceScaleFactor: run.phone ? 2 : 1,
    colorScheme: run.theme ?? (run.language === "en" ? "dark" : "light"), reducedMotion: "reduce",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript(({ language, stream }) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    if (stream) {
      // --reply-details: Core's live stream, played by the check as in home-selection-check.mjs: `__fire(event)` sends
      // one message to every open stream, so Home reads again as a live Workspace makes it.
      const streams = new Set();
      let id = 0;
      window.EventSource = class {
        constructor(url) {
          this.url = url;
          this.readyState = 0;
          streams.add(this);
          setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
        }
        addEventListener() {}
        close() { this.readyState = 2; streams.delete(this); }
      };
      window.__fire = (event) => {
        for (const one of streams) one.onmessage?.({ data: JSON.stringify(event), lastEventId: String(++id) });
      };
    }
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "system" }));
  }, { language: run.language, stream: replies });
  const d = data();
  if (cards) addCardCases(d, { section, request, node, follow, desk, leadBy, bind, who, ownerOf, at });
  if (wide) addWideCases(d, { section, request, node, follow, desk, leadBy, bind, who, ownerOf, at });
  if (replies) addReplyCases(d, { section, request, node, follow, desk, bind, who, ownerOf, at });
  if (stages) {
    stageAgents(agents, base);
    addStageCases(d, { section, request, node, follow, desk, leadBy, bind, who, ownerOf, at });
  }
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-273" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: home(d.sections, d.needsYou) });
    if (method !== "GET") {
      report.writes.push({ run: run.name, method, path });
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
      if (method === "PUT" && /^\/api\/agents\/\w+\/reading$/.test(path)) return route.fulfill({ json: { accepted: true } });
      if (/\/brief\/(seen|opened)$/.test(path)) return route.fulfill({ json: { ok: true, recorded: true } });
      if (path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
      report.unexpected.push(`${method} ${path}`);
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    if ((cards || wide) && path.includes("/brief/attachments/yn-287/") && path.endsWith(".png")) {
      const kept = path.endsWith("sidebar-light.png") ? images["aaa1.png"] : images["ddd4.png"];
      return route.fulfill({ body: kept.original, contentType: "image/png" });
    }
    const image = path.match(/^\/api\/projects\/p-dev\/images\/([\w.]+)$/);
    if (image) {
      const thumb = url.searchParams.get("thumb") === "true";
      report.reads.push({ run: run.name, image: image[1], thumb });
      const kept = images[image[1]];
      return kept ? route.fulfill({ body: thumb ? kept.thumb : kept.original, contentType: "image/png" })
        : route.fulfill({ status: 404, json: { error: "This image is no longer kept." } });
    }
    const updates = path.match(/^\/api\/projects\/p-dev\/requests\/(\d+)\/updates$/);
    if (updates) {
      report.reads.push({ run: run.name, updates: Number(updates[1]) });
      return route.fulfill({ json: d.updates[updates[1]] ?? { items: [], more: [] } });
    }
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    if (path === "/api/projects/p-dev/front-desk") return route.fulfill({ json: { version: 1, agentId: "l", effectiveAgentId: "l" } });
    if (path === "/api/projects/p-dev/requests") {
      if (url.searchParams.get("before")) return route.fulfill({ json: { requests: [], hasMore: false } });
      if (replies) report.reads.push({ run: run.name, requests: true });
      return route.fulfill({ json: d.requests });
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
    const kept = stages ? stageRoute(path, d) : null;
    if (kept) return route.fulfill({ json: kept });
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
  const shot = async (name, target = page) => {
    const file = `${run.name}-${name}.png`;
    const height = target === page ? 0 : await target.evaluate((el) => el.getBoundingClientRect().height);
    const tall = height > run.viewport.height - 200;
    // The window as it is now (--wide changes its width), to come back to.
    const size = page.viewportSize();
    if (tall) {
      await page.setViewportSize({ width: size.width, height: Math.min(Math.ceil(height) + 400, 4000) });
      await target.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(200);
    }
    await target.screenshot({ path: join(output, file) });
    if (tall) await page.setViewportSize(size);
    result.shots.push(file);
  };
  const tap = async (locator) => (run.phone ? locator.tap() : locator.click());
  const text = (locator) => locator.evaluate((el) => el.textContent.replace(/\s+/g, " ").trim());
  const texts = (locator) => locator.evaluateAll((all) => all.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
  const block = (n) => page.locator(`[data-request-block="${n}"]`);
  const line = (n, kind) => block(n).locator(`.request-look .request-look-line[data-look="${kind}"]`);
  const looks = (n) => block(n).locator(".request-look .request-look-line").evaluateAll((all) => all.map((el) => el.dataset.look));
  const wider = (n) => block(n).evaluate((blockEl) => {
    const view = document.querySelector(".home-view").getBoundingClientRect();
    return [blockEl, ...blockEl.querySelectorAll("*")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > view.right + 1 || r.left < view.left - 1); })
      .map((el) => el.className || el.tagName).slice(0, 10);
  });
  const conversation = async (n) => {
    await tap(block(n).locator('.request-block-foot > .request-block-more[data-view="thread"]'));
    await block(n).locator('.request-block-body[data-view="thread"]').waitFor({ timeout: 5000 });
    await page.waitForTimeout(250);
  };
  const scrollTo = (n) => block(n).evaluate((el) => el.scrollIntoView({ block: "start" }));
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-273`);
    const enter = page.locator('[data-project-row="p-dev"] .project-list-open');
    await enter.waitFor({ timeout: 15_000 });
    await tap(enter);
    await block(87).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(500);

    if (replies) {
      await checkReplies({ run, page, block, tap, shot, result, pass: (what, facts) => pass(run, what, facts),
        reads: () => report.reads.filter((r) => r.run === run.name && r.requests).length });
      return;
    }
    if (wide) {
      await checkWide({ run, page, shot, result, pass: (what, facts) => pass(run, what, facts) });
      return;
    }
    if (cards) {
      await checkCards({ run, page, block, tap, shot, result, reads: report.reads, pass: (what) => pass(run, what) });
      return;
    }
    if (stages) {
      await checkStages({ run, page, block, tap, shot, result, pass: (what) => pass(run, what),
        writes: () => report.writes.filter((x) => x.run === run.name) });
      return;
    }

    // ---- R-87 §3.1: each message's own images, in order, whole; the viewer on the original and back ----
    await scrollTo(87);
    const figures = line(87, "follow").locator(".request-look-figures");
    assert.equal(await text(figures), w("1 image ↓", "附图 1 ↓"), "the newest follow-up says it took an image");
    if (run.phone) await figures.tap();
    else {
      await figures.focus();
      await page.keyboard.press("Enter");
    }
    await block(87).locator('.request-block-body[data-view="thread"]').waitFor({ timeout: 5000 });
    await page.waitForFunction(() => document.activeElement?.matches('[data-request-block="87"] .request-thread > li[data-reply="2"]'), null, { timeout: 5000 });
    const thread = block(87).locator(".request-block-body > .request-thread");
    const longThread = await thread.evaluate((list) => {
      const reply = list.querySelector('[data-reply="2"]').getBoundingClientRect();
      const box = list.getBoundingClientRect();
      return { height: list.clientHeight, content: list.scrollHeight, scrollTop: list.scrollTop,
        targetVisible: reply.top < box.bottom && reply.bottom > box.top };
    });
    assert.ok(longThread.height < longThread.content && longThread.height <= run.viewport.height * 0.55 + 1);
    assert.ok(longThread.scrollTop > 0 && longThread.targetVisible, "the jump reveals the follow-up inside the thread");
    pass(run, "long conversation scrolls inside the card and reveals the selected follow-up", longThread);
    const mineRow = block(87).locator('.request-thread > li[data-thread-item="mine"]');
    await mineRow.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForFunction(() => {
      const shown = [...document.querySelectorAll('[data-request-block="87"] .input-images[data-layout="whole"] > .input-image')];
      return shown.length === 4 && shown.every((el) => el.hasAttribute("data-missing") || (el.querySelector("img")?.complete && el.querySelector("img").naturalWidth > 0));
    }, null, { timeout: 10_000 });
    const thumbs = await block(87).locator('.input-images[data-layout="whole"] > .input-image').evaluateAll((all) => all.map((el) => {
      const img = el.querySelector("img"), button = el.querySelector(".input-image-open"), r = (img ?? button).getBoundingClientRect();
      return { figure: el.dataset.figure, missing: el.hasAttribute("data-missing"), n: el.querySelector(".input-image-n")?.textContent ?? null,
        said: el.querySelector(".input-image-missing")?.textContent ?? null, src: img?.getAttribute("src") ?? null,
        natural: img ? [img.naturalWidth, img.naturalHeight] : null, box: [Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10],
        left: Math.round(r.left), top: Math.round(r.top), reply: el.closest("li").dataset.reply ?? "request", label: button.getAttribute("aria-label") };
    }));
    assert.deepEqual(thumbs.map((t) => [t.reply, t.figure, t.n]), [["request", "1", "1"], ["request", "2", "2"], ["request", "3", "3"], ["2", "1", null]],
      "the request's three, numbered in the order kept, then follow-up #2's one, unnumbered");
    assert.deepEqual(thumbs.map((t) => t.src), ["/api/projects/p-dev/images/aaa1.png?thumb=true", null, "/api/projects/p-dev/images/ccc3.png?thumb=true",
      "/api/projects/p-dev/images/ddd4.png?thumb=true"], "thumbnails, not the originals");
    assert.equal(thumbs[1].said, w("Image 2 unavailable", "图 2 取不到"), "image 2 keeps its place and says so");
    assert.ok(thumbs[0].left < thumbs[1].left || thumbs[0].top < thumbs[1].top, "in order");
    assert.ok(thumbs[1].left < thumbs[2].left || thumbs[1].top < thumbs[2].top, "in order");
    const high = run.phone ? 48 : 64;
    for (const t of thumbs.filter((t) => !t.missing)) {
      assert.ok(t.box[1] <= high + 0.5, `figure ${t.figure} at most ${high} px high: ${t.box}`);
      if (!run.phone) assert.ok(t.box[0] <= 240.5, `figure ${t.figure} at most 240 px wide: ${t.box}`);
      near(t.box[0] / t.box[1], t.natural[0] / t.natural[1], 0.05, `figure ${t.figure} whole, at its own proportions`);
    }
    assert.deepEqual(thumbs.filter((t) => !t.missing).map((t) => t.box[1]), [high, high, high], "each as high as the row allows");
    assert.equal(await text(block(87).locator('.request-thread > li[data-thread-item="mine"] .input-file-name')), "notes.txt");
    assert.equal(await block(87).locator('.request-thread > li[data-reply="1"] .input-image').count(), 0, "follow-up #1 took none");
    assert.deepEqual(await wider(87), [], "nothing wider than the page");
    result.facts.thumbs = thumbs.map(({ figure, reply, box, missing }) => ({ reply, figure, box, missing }));
    pass(run, "§3.1 thumbnails: in order and numbered, whole at their proportions, the missing one in place", result.facts.thumbs);
    await shot("r87-thread", block(87));

    // The viewer: the original, then the focus back on the thumbnail it opened from, still in view.
    const dialog = page.getByRole("dialog");
    const viewer = () => page.evaluate(() => {
      const box = document.querySelector('[role="dialog"]');
      const img = box?.querySelector(".image-viewer-stage img");
      const stage = box?.querySelector(".image-viewer-stage");
      if (!img || !stage) return null;
      const i = img.getBoundingClientRect(), s = stage.getBoundingClientRect();
      return { src: img.getAttribute("src"), natural: [img.naturalWidth, img.naturalHeight], scale: i.width / img.naturalWidth,
        title: box.querySelector("h2")?.textContent ?? "", stage: { x: s.left + s.width / 2, y: s.top + s.height / 2 }, page: visualViewport.scale };
    });
    const opened = async (src) => {
      await dialog.waitFor();
      await page.waitForFunction((src) => {
        const img = document.querySelector('[role="dialog"] .image-viewer-stage img');
        return img?.complete && img.naturalWidth > 0 && img.getAttribute("src") === src;
      }, src, { timeout: 10_000 });
      await page.waitForTimeout(300);
      return viewer();
    };
    const back = (selector) => page.evaluate((selector) => {
      const el = document.querySelector(selector), r = el.getBoundingClientRect();
      return { focused: document.activeElement === el, inView: r.top >= 0 && r.bottom <= innerHeight };
    }, selector);
    const first = '[data-request-block="87"] .request-thread > li[data-thread-item="mine"] .input-image[data-figure="1"] .input-image-open';
    const fourth = '[data-request-block="87"] .request-thread > li[data-reply="2"] .input-image[data-figure="1"] .input-image-open';
    const closeLabel = w("Close dialog", "关闭对话框");
    if (run.phone) {
      await page.locator(first).tap();
      const s = await opened("/api/projects/p-dev/images/aaa1.png");
      assert.deepEqual(s.natural, images["aaa1.png"].size, "the original");
      // Two fingers apart about the middle: the image grows, the page does not zoom.
      const cdp = await context.newCDPSession(page);
      const c = s.stage;
      await touch(cdp, "touchStart", [[c.x - 40, c.y], [c.x + 40, c.y]]);
      for (let i = 1; i <= 8; i++) await touch(cdp, "touchMove", [[c.x - 40 - i * 15, c.y], [c.x + 40 + i * 15, c.y]]);
      await touch(cdp, "touchEnd", []);
      await page.waitForTimeout(300);
      const pinched = await viewer();
      assert.ok(pinched.scale > s.scale * 2, `pinched: ${s.scale} → ${pinched.scale}`);
      assert.equal(pinched.page, 1, "the page is not zoomed");
      await shot("r87-pinched");
      await dialog.getByRole("button", { name: closeLabel }).tap();
      await dialog.waitFor({ state: "hidden" });
      await page.waitForTimeout(200);
      const after = await back(first);
      assert.deepEqual(after, { focused: true, inView: true }, "✕: back on image 1, where it was");
      result.facts.viewer = { natural: s.natural, scale: [s.scale, pinched.scale], closed: "✕" };
      // Follow-up #2's image, by touch too, closed by ✕.
      await page.locator(fourth).tap();
      const s4 = await opened("/api/projects/p-dev/images/ddd4.png");
      assert.deepEqual(s4.natural, images["ddd4.png"].size);
      await dialog.getByRole("button", { name: closeLabel }).tap();
      await dialog.waitFor({ state: "hidden" });
      await page.waitForTimeout(200);
      assert.deepEqual(await back(fourth), { focused: true, inView: true }, "✕: back on follow-up #2's image");
      pass(run, "§3.1 viewer by touch: the original, pinched about its middle, ✕ back on the thumbnail", result.facts.viewer);
    } else {
      // By keyboard: Enter opens, Escape closes; Tab goes from image 1 to image 2 (the missing one) to image 3.
      await page.locator(first).focus();
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement?.closest(".input-image")?.dataset.figure), "2", "Tab: image 2, in its place");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
        w("Open image 2 · Image 2 unavailable", "打开图 2 · 图 2 取不到"));
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement?.closest(".input-image")?.dataset.figure), "3", "Tab: image 3");
      await page.locator(first).focus();
      await page.keyboard.press("Enter");
      const s = await opened("/api/projects/p-dev/images/aaa1.png");
      assert.deepEqual(s.natural, images["aaa1.png"].size, "the original, not the thumbnail");
      assert.match(s.title, zh ? /图 1/ : /Image 1/);
      await shot("r87-viewer");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await page.waitForTimeout(200);
      assert.deepEqual(await back(first), { focused: true, inView: true }, "Esc: back on image 1, where it was");
      // With the mouse: follow-up #2's image, closed by ✕.
      await page.locator(fourth).click();
      const s4 = await opened("/api/projects/p-dev/images/ddd4.png");
      assert.deepEqual(s4.natural, images["ddd4.png"].size);
      await dialog.getByRole("button", { name: closeLabel }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.waitForTimeout(200);
      assert.deepEqual(await back(fourth), { focused: true, inView: true }, "✕: back on follow-up #2's image");
      result.facts.viewer = { natural: s.natural, title: s.title, closed: ["Esc", "✕"] };
      pass(run, "§3.1 viewer by keyboard and mouse: Tab through the three in order, the original, Esc and ✕ back on the thumbnail", result.facts.viewer);
    }
    const originals = report.reads.filter((r) => r.run === run.name && r.image && !r.thumb).map((r) => r.image);
    assert.deepEqual([...new Set(originals)].sort(), ["aaa1.png", "ddd4.png"], "an original is read only when opened");

    // ---- R-79 §3.2 ⑤: the reply right under its follow-up; the delivery by who and when, its versions ----
    await scrollTo(79);
    assert.deepEqual(await looks(79), ["follow", "project", "delivery"], "the follow-up, its reply, then the delivery");
    assert.deepEqual(await texts(line(79, "follow").locator(".request-look-tag")), [w("Replied", "已回复")]);
    const reply = line(79, "project").locator(".request-look-said");
    assert.equal((await text(reply)).replace(/\s+/g, " "), R79_REPLY);
    const more = line(79, "project").locator(".request-look-more");
    if (await more.count()) {
      assert.equal(await text(more), w("More", "展开"));
      await tap(more);
      await page.waitForFunction(() => {
        const said = document.querySelector('[data-request-block="79"] .request-look-line[data-look="project"] .request-look-said');
        return said.hasAttribute("data-open") && said.scrollHeight <= said.clientHeight + 1;
      });
      assert.equal(await text(more), w("Less", "收起"));
      result.facts.r79more = true;
    }
    if (run.phone) assert.ok(result.facts.r79more, "on a phone the long reply is cut, with More");
    const delivered = line(79, "delivery");
    assert.equal(await text(delivered.locator(".request-look-label")), w("Delivered", "交付"));
    assert.equal(await text(delivered.locator(".request-look-by")), w("Dev Lead · 2 min ago", "Dev Lead · 2 分钟前"));
    assert.deepEqual(await delivered.locator(".request-look-item").evaluateAll((all) => all.map((el) => el.dataset.item)), ["answer", "report"]);
    assert.equal(await text(delivered.locator('[data-item="answer"] .request-look-said')), `Go ahead ${R79_ANSWER}`);
    assert.equal(await text(delivered.locator('[data-item="report"] .request-look-said')), w("Core restarts and running turns 79 · version 8",
      "Core restarts and running turns 79 · 第 8 版"));
    assert.equal(await text(delivered.locator('[data-item="report"] .request-look-tag')), w("Delivered before your follow-up", "追问前已交"));
    assert.equal(await text(block(79).locator(".request-state")), w("For you to accept", "等你验收"), "acceptance as before");
    assert.equal(await block(79).locator('[data-action="confirm"]').count(), 1);
    assert.deepEqual(await wider(79), []);
    result.facts.r79 = { looks: await looks(79), more: !!result.facts.r79more };
    pass(run, "§3.2 ⑤: the reply under its follow-up, the delivery by who and when with its versions, acceptance as before", result.facts.r79);
    await shot("r79-look", block(79));

    // ---- R-80 §3.2 ③: the result first; it passes for no reply ----
    await scrollTo(80);
    assert.deepEqual(await looks(80), ["follow", "delivery"], "no project line");
    assert.deepEqual(await texts(line(80, "follow").locator(".request-look-tag")), [w("Waiting for the project's reply", "等项目回复")]);
    assert.equal(await text(line(80, "delivery").locator(".request-look-by")), w("Dev Lead · 2 min ago", "Dev Lead · 2 分钟前"));
    assert.equal(await text(block(80).locator(".request-state")), w("For you to accept", "等你验收"));
    assert.deepEqual(await wider(80), []);
    pass(run, "§3.2 ③: the result first, the follow-up still waiting for its reply");
    const deliveredItems = line(80, "delivery").locator(".request-look-item");
    assert.deepEqual(await deliveredItems.evaluateAll((items) => items.map((el) => el.dataset.item)), ["pr", "pr", "report"]);
    assert.deepEqual(await texts(deliveredItems.locator(".request-look-tag")), [w("New", "新"), w("New", "新"), w("Delivered before your follow-up", "追问前已交")]);
    assert.equal(await line(80, "delivery").locator(".request-look-item:visible").count(), 2, "show two outputs until All is opened");
    await tap(line(80, "delivery").locator(".request-output-toggle"));
    await deliveredItems.nth(2).waitFor({ state: "visible" });
    const rowBounds = await deliveredItems.evaluateAll((items) => items.map((el) => {
      const box = el.getBoundingClientRect();
      const button = el.querySelector(".request-look-step");
      const action = button.getBoundingClientRect();
      return { title: el.querySelector(".request-look-item-title").textContent, label: button.getAttribute("aria-label"),
        top: box.top, bottom: box.bottom, actionInside: box.left <= action.left && action.right <= box.right && box.top <= action.top && action.bottom <= box.bottom };
    }));
    for (const [i, row] of rowBounds.entries()) {
      assert.ok(row.actionInside && row.label.includes(row.title), "each delivery has its own named action inside its row");
      if (i > 0) assert.ok(row.top - rowBounds[i - 1].bottom >= 4, "adjacent deliverables are visibly separated");
    }
    pass(run, "two PRs and a report each keep their title, status and action together");
    await shot("r80-look", block(80));
    await conversation(80);
    const shortThread = await block(80).locator(".request-block-body > .request-thread").evaluate((list) => ({
      height: list.clientHeight, content: list.scrollHeight,
    }));
    assert.equal(shortThread.height, shortThread.content, "a short conversation fits without scrolling");
    assert.ok(shortThread.height < run.viewport.height * 0.55, "a short conversation does not reserve the height limit");
    pass(run, "short conversation keeps its natural height", shortThread);

    // ---- R-85 §3.3: the task's way in the conversation, by who each record names, Now marked ----
    await scrollTo(85);
    assert.equal(await text(line(85, "now").locator(".request-look-sub")), w("YN-271 Quick fix · in progress", "YN-271 Quick fix · 进行中"));
    assert.equal(report.reads.filter((r) => r.run === run.name && r.updates === 85).length, 0, "folded: nothing read");
    await conversation(85);
    await block(85).locator('.request-thread:not(.request-thread-folded) > li[data-who="progress"]').first().waitFor({ timeout: 5000 });
    const rows = block(85).locator(".request-thread:not(.request-thread-folded) > li");
    assert.deepEqual(await rows.evaluateAll((all) => all.map((li) => li.dataset.who)),
      ["you", "project", "more", "fold", "progress", "progress", "progress", "result", "progress", "progress", "progress"]);
    assert.equal(await text(rows.nth(2)), w("Earlier ones are on YN-271", "更早的在 YN-271 上"));
    assert.equal(await text(rows.nth(5).locator(":scope > b")), w("Progress · Task progress", "进展 · 任务进展"), "no author recorded: none named");
    assert.equal(await text(rows.nth(7).locator(":scope > b")), w("Result · YN-271 · Quick fix", "结果 · YN-271 · Quick fix"));
    assert.equal(await rows.nth(7).locator("a").getAttribute("href"), "https://example.test/pull/1195");
    assert.deepEqual(await texts(rows.nth(7).locator(".request-thread-tag")), [w("Task done", "任务完成")]);
    assert.equal(await text(rows.nth(8).locator(":scope > b")), w("Progress · Dev Lead", "进展 · Dev Lead"));
    assert.deepEqual(await texts(rows.nth(8).locator(".request-thread-tag")), [w("Task reopened", "任务重开")]);
    assert.equal(await block(85).locator("[data-now]").count(), 1);
    assert.deepEqual(await texts(rows.nth(10).locator(".request-thread-tag")), [w("Now", "现在")]);
    assert.equal(await block(85).locator('.request-thread > li[data-who="core"]').count(), 0, "the Done line the result says is not said again");
    // R5: the older progress folded; open it by keyboard or touch.
    const summaryEl = rows.nth(3).locator("summary");
    assert.equal(await text(summaryEl), w("1 earlier progress update", "更早 1 条进展"));
    if (run.phone) await summaryEl.tap();
    else {
      await summaryEl.focus();
      await page.keyboard.press("Enter");
    }
    await page.waitForFunction(() => document.querySelector('[data-request-block="85"] .request-thread-fold')?.open);
    assert.equal(await text(rows.nth(3).locator(".request-thread-folded > li > span")), "Step one.");
    assert.equal(report.reads.filter((r) => r.run === run.name && r.updates === 85).length >= 1, true, "read once it opened");
    assert.deepEqual(await wider(85), []);
    result.facts.r85 = { rows: await rows.evaluateAll((all) => all.map((li) => li.dataset.who)) };
    pass(run, "§3.3: progress, the result with Done, the reopening, the status, Now marked once, older progress folded and opened", result.facts.r85);
    await shot("r85-thread", block(85));
  } catch (error) {
    await shot("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
