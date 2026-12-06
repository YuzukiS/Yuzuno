// YN-240 (R-55, the approved design A "正文直出 + 一行入口"): one request read on a Project's page, in Chromium with the
// real page, entered from Home, every API answered here (no Core, no daily data). Synthetic data in yuzuno-next's shape on
// 12-04, one request per state of the design's §4:
//  - R-55, a first request: routed, no card and no progress yet: who it is with, and the front desk's note;
//  - R-54, a research promise: one status that only promises a report: its words whole, "not delivered yet", its task once;
//  - R-53, R-54 today: the report delivered after that status: the result in its place, the old status under Details;
//  - R-60, replied: follow-up #3 answered while the work goes on, its status written before it; its Plan's last step planned;
//  - R-61, to decide: a lead's proposal with three options, answered in the first look itself, folded;
//  - R-62, delivered: ended with its report and PRs, waiting for the user's confirmation;
//  - R-63, several tasks and old material: a newer status, an older result, a second task, an earlier card, a decision.
// At 1280 px with the mouse and the keyboard, and on a 390 px phone by touch, in Chinese and in English, each request
// folded and unfolded: the design's §5 acceptance (1–10), each checked where it applies, and screenshots of each state.
// Screenshots and a JSON report go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-reading-check.mjs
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
const report = { task: "YN-240", fixture: "synthetic, yuzuno-next's shape on 12-04", runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47399";
let now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const executor = (id, task, label, title) => ({ ...base, id, name: `${task} · ${label}`, kind: "executor", status: "working",
  executor: { state: "running", task: { id: task, title, shortName: title } } });
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  executor("e239", "YN-239", "只读调查", "全局首页调研"),
  executor("e240", "YN-240", "只读调查", "请求卡信息取舍"),
  executor("e221", "YN-221", "按批准的设计实现", "运行改进"),
  executor("e241", "YN-241", "按批准的设计实现", "导出页"),
  executor("e242", "YN-242", "按批准的设计实现", "导出测试"),
];
const projects = [{ id: "p-dev", name: "yuzuno-next", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const desk = { agentId: "l", name: "Dev Lead" };
const who = (id) => {
  const agent = agents.find((a) => a.id === id);
  return { agentId: id, name: agent.name, kind: agent.kind, state: agent.kind === "executor" ? "running" : "active" };
};
const ownerOf = (id) => ({ agentId: id, name: agents.find((a) => a.id === id).name, state: "active" });
let ids = 900;
const summary = (text, children = [], extra = {}) => ({ root: "body", elements: {
  body: node("BriefBody", { summary: { lead: "lead", size: "wide", ...extra } }, ["lead", ...children.map(([id]) => id)]),
  lead: node("Markdown", { text }), ...Object.fromEntries(children) } });
const section = (key, kind, title, minutes, owner, body, extra = {}) => ({
  id: ids++, key, kind, title, version: 2, owner, author: { agentId: owner.agentId, name: owner.name }, updatedAt: at(minutes), updatedTurnId: "t",
  body, attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const bind = (task, title, agent, status = "doing") => ({ task: { id: task, title, shortName: title, status, archived: false }, responsible: who(agent) });
const reportItem = (s) => ({ kind: "report", title: s.title, note: null, key: s.key, version: s.version, sectionId: s.id, state: "live", currentVersion: s.version });
const pull = (number, state, installed, minutes = 300) => ({ number, title: `[YN-221] 第 ${number} 号`, url: `https://example.test/pull/${number}`,
  repository: "o/r", state, mergedAt: state === "merged" ? at(minutes) : null, installed });

const R54_STATUS = "正在做只读调研，结论会写成一份中文报告发到这张卡。";
const R54_REPLY = "我会用图中四个项目对照 MSN 和智能界面的研究，把值得借鉴的版式、信息取舍和我的建议回到这条请求。";
const R53_RESULT = "不太符合。截图上的数字都对，问题出在取什么、怎么排：全局卡取最新状态卡的第一段原文，不标时间；负责人指定的图或数字进不了概览。";
const R55_NOTE = "R-55 和 R-54 是两个界面，我另派一项调研。";
const R60_NOW = "同轮去重 #1144 审查通过、等入队。";
const R60_FOLLOW = "统一按编号保留待回复清单。\n我还希望换设备时能找到上次追问的原话。请在手机上检查长句能否完整换行，并确认回复展开后问题仍然可见。";
const R60_REPLY = "我来实现。新请求按 R 编号、追问按各自序号进入待回复清单，答复写回原请求后逐条清除。";
const R62_RESULT = "主线 macOS Cargo 构建 33′48″ → 12′46″（2 次观测）。满两周复盘。";
const R63_NOW = "导出页的分页做完，正在补列宽。";
const R63_OLD = "第一版导出页已随 core.39 安装。";
const PROPOSAL = "阶段 Job 只读一遍";

/** The page's sections and requests; `answered`: the user answered R-61's proposal "later" (Core's next read). */
function data({ answered = false } = {}) {
  ids = 900;
  // R-54: a status that only promises its report.
  const s54 = section("yn-239", "status", "R-54 · 全局 Home 的卡片方向：调研中", 1, ownerOf("e239"), summary(R54_STATUS), {
    status: { asOf: at(1), validFor: 10_800, stale: false }, card: bind("YN-239", "全局首页调研", "e239"),
  });
  // R-53, R-54 today: the same card, now its report; its first version was the promise.
  const r53 = section("yn-238", "report", "R-54 · 全局 Home 的卡片方向：结论", 2, ownerOf("e239"), summary(`**${R53_RESULT.slice(0, 5)}**${R53_RESULT.slice(5)}`), {
    version: 3, card: bind("YN-238", "全局首页调研", "e239", "review"),
    revisions: [{ version: 2, author: { agentId: "e239", name: "YN-239 · 只读调查" }, at: at(240) }],
  });
  // R-60: its status before follow-up #3, its Plan's last step not begun.
  const plan = node("Plan", { steps: [
    { id: "s1", text: "前 10 项 — 随 core.39", state: "done", prs: [1108] },
    { id: "s2", text: "同轮去重 #1144", state: "doing", prs: [1144] },
    { id: "s3", text: "Windows 窗口实测", state: "todo" }] });
  const s60 = section("yn-221", "status", "R-60 · 运行改进进展", 120, ownerOf("e221"), summary(R60_NOW, [["plan", plan]], { progress: "plan" }), {
    status: { asOf: at(120), validFor: 14_400, stale: false }, card: bind("YN-221", "运行改进", "e221"),
  });
  // R-61: a lead's proposal, bound to no task, three options.
  const s61 = section("yn-242", "status", "R-61 · 导出测试", 40, ownerOf("e242"), summary("导出测试跑完一半。"), {
    status: { asOf: at(40), validFor: 14_400, stale: false }, card: bind("YN-242", "导出测试", "e242"),
  });
  const proposal = section("r61/split", "ask", "拆出一项新请求？", 12, lead, summary("执行中发现：推进一个运行时，阶段 Job 被整体读了四遍。"), {
    ask: { question: "执行中发现：阶段 Job 被读了四遍，要不要单独做？", state: answered ? "replied" : "open",
      ...(answered ? { repliedAt: at(0), replyText: "先记下" } : {}),
      reply: { options: [{ id: "new", label: "新建请求并关联" }, { id: "merge", label: "并入 R-61" }, { id: "later", label: "先记下" }], freeText: true },
      proposal: { request: 61, title: PROPOSAL, text: "每次访问只读一遍阶段 Job。" } },
  });
  // R-62: the lead's report delivered, its PRs merged.
  const r62 = section("yn-235", "report", "R-62 · PR 拆分与 CI 等待", 120, lead, summary(R62_RESULT), {
    card: bind("YN-235", "PR 成本", "l", "review"),
  });
  // R-63: a newer status on YN-241, its older result, an earlier card, a decision made; YN-242's status going on.
  const s63 = section("yn-241", "status", "R-63 · 导出页进展", 30, ownerOf("e241"), summary(R63_NOW), {
    status: { asOf: at(30), validFor: 14_400, stale: false }, card: bind("YN-241", "导出页", "e241"),
  });
  const old63 = section("yn-241/v1", "report", "R-63 · 第一版导出页", 600, ownerOf("e241"), summary(R63_OLD), { card: bind("YN-241", "导出页", "e241") });
  const earlier63 = section("yn-241/notes", "status", "R-63 · 早先的范围说明", 2000, ownerOf("e241"), summary("先做分页，再做列宽。"), {
    status: { asOf: at(2000), validFor: 31_536_000, stale: false }, card: bind("YN-241", "导出页", "e241"),
  });
  const decision63 = section("yn-241/scope", "ask", "先做哪一项？", 1500, ownerOf("e241"), summary("分页和列宽先做哪一项？"), {
    ask: { question: "分页和列宽先做哪一项？", state: "replied", repliedAt: at(1490), replyText: "先做分页",
      reply: { options: [{ id: "page", label: "先做分页" }, { id: "width", label: "先做列宽" }] } }, card: bind("YN-241", "导出页", "e241"),
  });
  const s63b = section("yn-243", "status", "R-63 · 导出的大文件实测", 50, ownerOf("e242"), summary("大文件导出实测排在列宽之后。"), {
    status: { asOf: at(50), validFor: 14_400, stale: false }, card: bind("YN-243", "大文件实测", "e242"),
  });
  const request = (n, minutes, title, cards, extra = {}) => ({
    id: `req-${n}`, n, text: `R-${n} 的原话`, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "l",
    messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ n: 1, note: "好，交给执行者。", by: desk, at: at(minutes - 1), replyTo: null }],
    routes: [], cards, state: "doing", confirmedAt: null, progress: { cards: cards.length, ended: 0 }, lines: [], from: null, proposals: [], ...extra,
  });
  const card = (s, task, agent, extra = {}) => ({ sectionId: s?.id ?? null, key: s?.key ?? null, title: s?.title ?? null, live: !!s, responsible: who(agent),
    task: { id: task, status: "doing", archived: false, progress: null, progressAt: null, blocker: null }, prs: { items: [] }, ...extra });
  const delivered = (s, minutes, status = "review") => ({ result: { id: `res-${s.key}`, status, reportedAt: at(minutes) },
    deliverables: { resultId: `res-${s.key}`, reportedAt: at(minutes), items: [reportItem(s)] } });
  const requests = [
    request(63, 3000, "导出页分两步做", [card(s63, "YN-241", "e241", delivered(old63, 600, "doing")), card(s63b, "YN-243", "e242")]),
    request(62, 1300, "找出 PR 拆分与 CI 等待的主要成本", [card(r62, "YN-235", "l", { ...delivered(r62, 120),
      task: { id: "YN-235", status: "review", archived: false, progress: null, progressAt: null, blocker: null },
      prs: { items: [pull(1140, "merged", true), pull(1141, "merged", false), pull(1142, "merged", false)] } })], { state: "ended" }),
    request(61, 200, "导出测试", [card(s61, "YN-242", "e242")]),
    request(60, 2900, "选择下一批 Core 与桌面端运行改进", [card(s60, "YN-221", "e221", { prs: { items: [pull(1108, "merged", true), pull(1144, "open", null)] } })], {
      replies: [{ n: 3, text: R60_FOLLOW, textBlocks: null, images: [], files: [], at: at(90), messageId: "m60-3",
        deliveredTo: [{ agentId: "l", name: "Dev Lead", delivery: "accepted" }] }],
      notes: [{ n: 1, note: "好，交给执行者。", by: desk, at: at(2899), replyTo: null }, { n: 2, note: R60_REPLY, by: desk, at: at(80), replyTo: [3] }],
    }),
    request(55, 1, "请求卡的重复入口、空摘要与正文折叠", [card(null, "YN-240", "e240")], {
      notes: [{ n: 1, note: R55_NOTE, by: desk, at: at(1), replyTo: null }],
    }),
    request(54, 3, "研究全局 Home 如何让人一眼看出项目重点", [card(s54, "YN-239", "e239")], {
      notes: [{ n: 1, note: R54_REPLY, by: desk, at: at(2), replyTo: null }],
    }),
    request(53, 250, "R-54 今天：全局 Home 的卡片方向", [card(r53, "YN-238", "e239", { ...delivered(r53, 2),
      task: { id: "YN-238", status: "review", archived: false, progress: null, progressAt: null, blocker: null } })], {
      state: "ended", notes: [{ n: 1, note: R54_REPLY, by: desk, at: at(249), replyTo: null }],
    }),
  ];
  return {
    sections: [s54, r53, s60, s61, proposal, r62, s63, old63, earlier63, decision63, s63b],
    requests: { requests, hasMore: false, kept: [], installedRelease: { releaseId: "core-20261204-abcdef0", version: "core.40", gitSha: "a".repeat(40) },
      mergedAfterInstalled: 0 },
  };
}
const home = (sections) => ({
  generatedAt: at(0), order: ["p-dev"], needsYou: [],
  projects: [{
    project: { id: "p-dev", name: "yuzuno-next" }, agents: { working: 5, idle: 1, waiting: 0, error: 0, offline: 0, total: 6 },
    contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], jobs: [], unseen: 3, missing: [],
    brief: { version: 9, history: [], sections },
  }],
});
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "zh-1280", viewport: { width: 1280, height: 900 }, phone: false, language: "zh-Hans" },
  { name: "en-1280", viewport: { width: 1280, height: 900 }, phone: false, language: "en" },
  { name: "zh-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans" },
  { name: "en-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "en" },
];
let passed = 0;
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "request-reading-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
console.log(`request-reading-check: ${report.runs.length} runs, ${passed} checks`);

function pass(run, what, facts) {
  passed += 1;
  console.log(`PASS [${run.name}] ${what}${facts ? ` ${JSON.stringify(facts)}` : ""}`);
}

async function check(run) {
  now = Date.now();
  const zh = run.language === "zh-Hans";
  const w = (en, cn) => (zh ? cn : en);
  const state = { answered: false, replies: [] };
  const result = { run: run.name, viewport: run.viewport, facts: {}, shots: [] };
  report.runs.push(result);
  const context = await browser.newContext({
    viewport: run.viewport, locale: zh ? "zh-CN" : "en-US", timezoneId: "UTC", deviceScaleFactor: run.phone ? 2 : 1,
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, run.language);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    const d = data({ answered: state.answered });
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-240" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: home(d.sections) });
    if (method === "POST" && path === "/api/projects/p-dev/brief/reply") {
      const body = JSON.parse(request.postData() || "{}");
      state.replies.push(body);
      report.posts.push({ run: run.name, path, key: body.key, choice: body.choice ?? null });
      if (body.key === "r61/split") state.answered = true;
      return route.fulfill({ json: { input: { clientMessageId: body.clientMessageId, text: "reply", textBlocks: null, images: [] }, status: "accepted",
        turnId: "t1", error: null } });
    }
    if (method === "POST" && /^\/api\/projects\/[^/]+\/brief\/opened$/.test(path)) {
      const body = JSON.parse(request.postData() || "{}");
      report.posts.push({ run: run.name, path, key: body.key });
      return route.fulfill({ json: { projectId: "p-dev", sectionId: body.sectionId, key: body.key, version: body.version, at: at(0), recorded: true } });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/projects\/p-dev\/cards\/\d+\/reassign$/.test(path)) {
      const body = JSON.parse(request.postData() || "{}");
      report.posts.push({ run: run.name, path, to: body.to });
      return route.fulfill({ json: { route: { kind: "reassign", index: null, request: null, at: at(0), state: "done", why: body.why ?? "", by: null,
        to: { agentId: "l", name: "Dev Lead" }, task: "YN-239", cardKey: "yn-239", sectionId: 900, from: { agentId: "e239", name: "YN-239 · 只读调查" } },
        released: { agentId: "e239", note: "Releasing ends what the earlier executor was doing." } } });
    }
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
      if (method === "PUT" && /^\/api\/agents\/\w+\/reading$/.test(path)) return route.fulfill({ json: { accepted: true } });
      if (/\/brief\/seen$/.test(path)) {
        report.posts.push({ run: run.name, path });
        return route.fulfill({ json: { ok: true } });
      }
      report.posts.push({ run: run.name, method, path, unexpected: true });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    if (path === "/api/projects/p-dev/front-desk") return route.fulfill({ json: { version: 1, agentId: "l", effectiveAgentId: "l" } });
    if (path === "/api/projects/p-dev/requests") {
      if (url.searchParams.get("before")) return route.fulfill({ json: { requests: [], hasMore: false } });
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
  // A block taller than the window is cut by the page's scroller and its composer: for its picture the window grows
  // in height only (the width stays the run's), then is put back.
  const shot = async (name, target = page) => {
    const file = `${run.name}-${name}.png`;
    const height = target === page ? 0 : await target.evaluate((el) => el.getBoundingClientRect().height);
    const tall = height > run.viewport.height - 200;
    if (tall) {
      await page.setViewportSize({ width: run.viewport.width, height: Math.min(Math.ceil(height) + 400, 4000) });
      await target.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(200);
    }
    await target.screenshot({ path: join(output, file) });
    if (tall) await page.setViewportSize(run.viewport);
    result.shots.push(tall ? { file, viewport: { width: run.viewport.width, height: Math.min(Math.ceil(height) + 400, 4000) } } : file);
  };
  const tap = async (locator) => (run.phone ? locator.tap() : locator.click());
  const text = (locator) => locator.evaluate((el) => el.textContent.replace(/\s+/g, " ").trim());
  const block = (n) => page.locator(`[data-request-block="${n}"]`);
  const line = (n, kind) => block(n).locator(`.request-look > .request-look-line[data-look="${kind}"]`);
  const looks = (n) => block(n).locator(".request-look > .request-look-line").evaluateAll((all) => all.map((el) => el.dataset.look));
  // What a reader sees of a block, and whether anything of it is wider than the page (§5.10).
  const seen = (n) => block(n).evaluate((el) => el.innerText);
  const wider = () => page.evaluate(() => {
    const view = document.querySelector(".home-view").getBoundingClientRect();
    return [...document.querySelectorAll(".request-block, .request-block *")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > view.right + 1 || r.left < view.left - 1); })
      .map((el) => el.className || el.tagName).slice(0, 10);
  });
  // A said line not cut: its text fits in its box (three lines at most, R-55 §4 rule 1).
  const whole = (locator) => locator.evaluate((el) => el.scrollHeight <= el.clientHeight + 1);
  const replies = () => report.posts.filter((p) => p.run === run.name && p.path?.endsWith("/brief/reply")).length;
  // §5.3: each block's one way to its conversation and to its details; no tab list.
  const ways = (n) => block(n).evaluate((el) => {
    const clickable = [...el.querySelectorAll("button, a, [role='tab']")].map((b) => b.textContent.replace(/\s+/g, " ").trim());
    return {
      conversation: clickable.filter((t) => /^(对话|Conversation) \d+$/.test(t)).length,
      details: clickable.filter((t) => /^(详情|Details)( \d+)?$/.test(t) || /^(进展与结果|Progress and results)$/.test(t)).length,
      tablist: el.querySelectorAll("[role='tablist']").length,
      sources: el.querySelectorAll(".card-source").length,
    };
  });
  const unfold = async (n) => {
    const details = block(n).locator('.request-block-foot > .request-block-more[data-view="cards"]');
    await tap(details);
    await block(n).locator(".request-block-body").waitFor({ timeout: 5000 });
    await page.waitForTimeout(250);
  };
  const fold = async (n) => {
    await tap(block(n).locator('.request-block-foot > .request-block-more[aria-expanded="true"]'));
    await block(n).locator(".request-block-body").waitFor({ state: "detached", timeout: 5000 });
  };
  const scrollTo = (n) => block(n).evaluate((el) => el.scrollIntoView({ block: "start" }));
  // R-55 §6.4: a card's actions in its request's block, under its "More actions" button. By the keyboard at 1280 px: it
  // opens, Escape closes it, and the focus is back on it after the reassign dialog is cancelled or done and after the
  // reply is closed; tabbed past its last item, it closes and the focus stays where it went (review b021789d). By touch
  // on the phone: it opens inside the window, and its Reassign opens the dialog.
  const moreActions = async (n) => {
    const more = block(n).locator(".home-card-more-open");
    const list = block(n).locator(".home-card-more .home-summary-more-list");
    const item = (label) => list.locator("button", { hasText: label });
    const focusedOnMore = () => more.evaluate((el) => document.activeElement === el);
    const dialog = page.locator('[role="dialog"]');
    const facts = {};
    if (run.phone) {
      await more.tap();
      await list.waitFor({ state: "visible", timeout: 3000 });
      const box = await list.boundingBox();
      facts.menu = { left: Math.round(box.x), right: Math.round(box.x + box.width), top: Math.round(box.y) };
      assert.ok(box.x >= 0 && box.x + box.width <= run.viewport.width, "the menu inside the window");
      await shot(`r${n}-more-actions`, block(n));
      await item(w("Reassign", "改派")).tap();
      await dialog.waitFor({ timeout: 5000 });
      await shot(`r${n}-reassign-dialog`);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached", timeout: 5000 });
      facts.listHidden = !(await list.isVisible());
      assert.equal(facts.listHidden, true);
    } else {
      await more.focus();
      await page.keyboard.press("Enter");
      await list.waitFor({ state: "visible", timeout: 3000 });
      facts.expanded = await more.getAttribute("aria-expanded");
      await page.keyboard.press("Tab");
      facts.firstItem = await page.evaluate(() => document.activeElement?.textContent.trim());
      await shot(`r${n}-more-actions`, block(n));
      await page.keyboard.press("Escape");
      await list.waitFor({ state: "hidden", timeout: 3000 });
      facts.afterEscape = await focusedOnMore();
      // Reassign, cancelled: back on More actions.
      await page.keyboard.press("Enter");
      await item(w("Reassign", "改派")).focus();
      await page.keyboard.press("Enter");
      await dialog.waitFor({ timeout: 5000 });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached", timeout: 5000 });
      await page.waitForTimeout(150);
      facts.afterCancel = await focusedOnMore();
      // Reassign, done: to Dev Lead, sent; the dialog closes, back on More actions.
      await page.keyboard.press("Enter");
      await item(w("Reassign", "改派")).focus();
      await page.keyboard.press("Enter");
      await dialog.waitFor({ timeout: 5000 });
      await dialog.locator('input[value="agent:l"]').check();
      await dialog.locator("button[type=submit]").first().focus();
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached", timeout: 5000 });
      await page.waitForTimeout(150);
      facts.afterDone = await focusedOnMore();
      facts.reassigned = await text(block(n).locator(".home-card-reassigned"));
      // Reply: its box opens; closed, back on More actions.
      await page.keyboard.press("Enter");
      await item(w("Reply", "回复")).focus();
      await page.keyboard.press("Enter");
      const box = block(n).locator(".home-card-reply");
      await box.waitFor({ timeout: 5000 });
      await box.locator(".home-card-reply-head .icon-button").focus();
      await page.keyboard.press("Enter");
      await box.waitFor({ state: "detached", timeout: 5000 });
      facts.afterReply = await focusedOnMore();
      // Tabbed past its last item: closed, the focus on what comes next, not taken back.
      await page.keyboard.press("Enter");
      await list.locator("button").last().focus();
      await page.keyboard.press("Tab");
      await list.waitFor({ state: "hidden", timeout: 3000 });
      facts.tabbedPast = await page.evaluate(() => {
        const at = document.activeElement;
        return { onMore: !!at?.classList.contains("home-card-more-open"), inMenu: !!at?.closest(".home-card-more"), on: at?.tagName ?? null };
      });
      facts.expandedAfterTab = await more.getAttribute("aria-expanded");
      assert.deepEqual([facts.expanded, facts.firstItem, facts.afterEscape, facts.afterCancel, facts.afterDone, facts.afterReply],
        ["true", w("Reply", "回复"), true, true, true, true], JSON.stringify(facts));
      assert.deepEqual([facts.tabbedPast.onMore, facts.tabbedPast.inMenu, facts.expandedAfterTab], [false, false, "false"], JSON.stringify(facts));
    }
    result.facts[`r${n}more`] = facts;
    pass(run, "More actions: opens, closes, keeps the focus through the dialog and the reply, closes when tabbed past (§6.4)", facts);
  };
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-240`);
    const enter = page.locator('[data-glance-project="p-dev"] .project-glance-open');
    await enter.waitFor({ timeout: 15_000 });
    await tap(enter);
    await block(54).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(500);

    // R-54, a research promise (§5.1, §5.2, §5.5, §5.8): its status's words whole with when, "not delivered yet" after
    // them; its task once; no placeholder, no count of zero PRs.
    await scrollTo(54);
    const r54 = await seen(54);
    const facts54 = {
      taskKey: r54.split("YN-239").length - 1,
      placeholder: /还没有进度摘要|No progress summary/.test(r54),
      zeroPrs: /0 个 PR|0 PRs/.test(r54),
      said: await text(line(54, "now").locator(".request-look-said")),
      whole: await whole(line(54, "now").locator(".request-look-said")),
      meta: await text(line(54, "now").locator(".request-look-meta")),
      task: await text(line(54, "now").locator(".request-look-sub")),
      looks: await looks(54),
      state: await block(54).locator(".request-state").count(),
      time: await block(54).locator(".request-block-time time").evaluate((el) => [el.textContent, el.getAttribute("datetime")]),
    };
    result.facts.r54 = facts54;
    assert.equal(facts54.taskKey, 1, "its task's key once (§5.1)");
    assert.equal(facts54.placeholder, false);
    assert.equal(facts54.zeroPrs, false);
    assert.equal(facts54.said, R54_STATUS);
    assert.equal(facts54.whole, true, "not cut (§5.2)");
    assert.match(facts54.meta, zh ? /^未交付截至 / : /^Not delivered yetas of /, "Core's fact after the promise, then as of when (§5.8)");
    assert.equal(facts54.task, w("YN-239 只读调查 · in progress", "YN-239 只读调查 · 进行中"));
    assert.deepEqual(facts54.looks, ["now"], "the front desk's plan is in the conversation, not the first look");
    assert.equal(facts54.state, 0, "in progress: no mark the group says already (§4 rule 6)");
    assert.match(facts54.time[0], zh ? /更新$/ : /^updated /, "its head's time is its last change (§5.6)");
    await shot("r54-promise-folded", block(54));
    pass(run, "R-54, a promise: its words whole, not delivered yet, its task once, nothing of zero", facts54);
    // The head's time: its last change, the status at 1 min; made 3 min ago, in its tip.
    if (!run.phone) {
      await block(54).locator(".request-block-time time").hover();
      const tip = page.locator("[role='tooltip']").last();
      await tip.waitFor({ timeout: 3000 });
      const tipText = await text(tip);
      assert.match(tipText, zh ? /更新于 .*创建于 / : /Updated .*Created /);
      result.facts.r54.tip = tipText;
      await page.mouse.move(0, 0);
      pass(run, "the head's time: when it last changed; when it was made, in its tip (§5.6)", { tip: tipText });
    }
    // Unfolded by its title, as the user does: one way to each place, its card's foot says no more than its task's line.
    await tap(block(54).locator(".request-block-title"));
    await block(54).locator(".request-block-body").waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);
    const open54 = await seen(54);
    const unfolded54 = {
      ways: await ways(54),
      doubled: open54.includes("YN-239 · YN-239"),
      byline: await block(54).locator(".home-card-author").count(),
      responsibleBar: await block(54).locator(".home-card-responsible-name, .home-card-task").count(),
      visible: await block(54).locator(".home-card-responsible button:visible").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label") || b.textContent.trim())),
      actions: await block(54).locator(".home-card-more .home-summary-more-list button").evaluateAll((all) => all.map((b) => b.textContent.trim() || b.getAttribute("aria-label"))),
      // Lead 13004: one More actions on each card, none left in its head.
      menus: await block(54).locator(".home-summary-card").evaluateAll((all) => all.map((c) => c.querySelectorAll(".home-summary-more").length)),
      headMenus: await block(54).locator(".home-summary-head .home-summary-more, .home-summary-head .home-pin").count(),
      looksStay: await looks(54),
    };
    result.facts.r54.unfolded = unfolded54;
    assert.deepEqual(unfolded54.ways, { conversation: 1, details: 1, tablist: 0, sources: 0 }, "§5.3, §5.4");
    assert.equal(unfolded54.doubled, false, "§5.5");
    assert.equal(unfolded54.byline, 0, "its author answers for it: no Written by (§5.5)");
    assert.equal(unfolded54.responsibleBar, 0, "no second line of who, its state and its task");
    const title54 = "R-54 · 全局 Home 的卡片方向：调研中";
    assert.deepEqual(unfolded54.visible, [w(`More actions for “${title54}”`, `「${title54}」的更多操作`)], "one button in its foot (§6.4)");
    assert.deepEqual(unfolded54.actions, [w("Reply", "回复"), w("Open session", "打开会话"), w("Reassign", "改派"),
      w("Pin to My widgets", "固定到我的组件")], "all its actions, its own Pin too, in words, in its one menu");
    assert.ok(unfolded54.menus.length > 0 && unfolded54.menus.every((count) => count === 1), `one More actions on each card: ${unfolded54.menus}`);
    assert.equal(unfolded54.headMenus, 0, "none in its head");
    assert.deepEqual(unfolded54.looksStay, ["now"], "the first look stays unfolded");
    await shot("r54-promise-unfolded", block(54));
    pass(run, "R-54 unfolded: one way each, no tab list, no source line, every action of its card under its one More actions", unfolded54);
    await moreActions(54);
    await fold(54);

    // R-55, a first request (§4 "没有进展"): with whom, and that nothing is written yet; the front desk's note its own line.
    await scrollTo(55);
    const facts55 = {
      looks: await looks(55),
      fact: await text(line(55, "fact").locator(".request-block-fact-line")),
      reply: await text(line(55, "reply").locator(".request-look-said")),
      foot: await block(55).locator(".request-block-foot button").evaluateAll((all) => all.map((b) => b.textContent.trim())),
      ways: await ways(55),
    };
    result.facts.r55 = facts55;
    assert.deepEqual(facts55.looks, ["fact", "reply"]);
    assert.equal(facts55.fact, w("With YN-240 · 只读调查; no progress written yet", "已交给 YN-240 · 只读调查，还没写进展"));
    assert.equal(facts55.reply, R55_NOTE);
    assert.deepEqual(facts55.foot, [w("↩ Follow up", "↩ 追问"), w("Conversation 2", "对话 2"), w("Details 1", "详情 1")]);
    await shot("r55-first-folded", block(55));
    pass(run, "R-55, a first request: with whom, nothing written yet, the front desk's note; one row of ways in", facts55);

    // R-53, R-54 today (§5.8): the result in the place of the promise, its conclusion whole; the promise under Details,
    // as the card's earlier version, dated.
    await scrollTo(53);
    const facts53 = {
      looks: await looks(53),
      said: await text(line(53, "result").locator(".request-look-said")),
      whole: await whole(line(53, "result").locator(".request-look-said")),
      state: await text(block(53).locator(".request-state")),
      actions: await block(53).locator(".request-block-action").evaluateAll((all) => all.map((b) => b.textContent.trim())),
      promise: (await seen(53)).includes(R54_STATUS),
    };
    assert.deepEqual(facts53.looks, ["result"], "no now line beside the result");
    assert.equal(facts53.said, R53_RESULT);
    assert.equal(facts53.whole, true);
    assert.equal(facts53.state, w("For you to accept", "等你验收"));
    assert.deepEqual(facts53.actions, [w("Confirm done", "确认完成"), w("Follow up", "继续跟进")]);
    assert.equal(facts53.promise, false, "the promise is not said beside its result");
    await shot("r53-today-folded", block(53));
    await unfold(53);
    facts53.versions = await text(block(53).locator(".request-task-versions summary"));
    facts53.ways = await ways(53);
    facts53.listedAgain = await block(53).locator(".request-block-delivered li").count();
    assert.equal(facts53.versions, w("Earlier version 1", "旧版本 1"));
    assert.equal(facts53.listedAgain, 0, "its result, under its card, not listed again as delivered");
    // A report's card: its Copy report too, in its one menu (Lead 13004).
    facts53.menu = await block(53).locator(".home-summary-card").first().locator(".home-card-more .home-summary-more-list button")
      .evaluateAll((all) => all.map((b) => b.textContent.trim() || b.getAttribute("aria-label")));
    facts53.menus = await block(53).locator(".home-summary-card").evaluateAll((all) => all.map((c) => c.querySelectorAll(".home-summary-more").length));
    assert.ok(facts53.menu.includes(w("Copy report", "复制报告")), JSON.stringify(facts53.menu));
    assert.ok(facts53.menus.length > 0 && facts53.menus.every((count) => count === 1), `one More actions on each card: ${facts53.menus}`);
    assert.deepEqual(facts53.ways, { conversation: 1, details: 1, tablist: 0, sources: 0 });
    result.facts.r53 = facts53;
    await shot("r53-today-unfolded", block(53));
    await fold(53);
    pass(run, "R-54 today: the result in the promise's place, whole; the promise its earlier version under Details", facts53);

    // R-60, replied: the working status before the answered exchange; the reply
    // and its delivery said apart; Conversation is its one way in, landing on follow-up #3 with the focus.
    await scrollTo(60);
    const question = line(60, "follow").locator(".request-look-said");
    const exchange = line(60, "follow").locator("details");
    assert.equal(await question.isVisible(), true);
    assert.equal(await question.textContent(), R60_FOLLOW);
    assert.equal(await whole(question), true);
    assert.equal(await text(exchange.locator("summary")), w("Project reply", "项目回复"));
    assert.equal(await exchange.locator(".request-look-reply").isVisible(), false);
    await exchange.locator("summary").click();
    assert.equal(await exchange.locator(".request-look-reply").isVisible(), true);
    const facts60 = {
      looks: await looks(60),
      follow: await text(line(60, "follow").locator(":scope > .request-look-text > .request-look-said")),
      answer: await text(exchange.locator(".request-look-reply")),
      nowMeta: await text(line(60, "now").locator(".request-look-meta")),
      talkSteps: await block(60).locator('.request-look [data-step="talk"]').count(),
    };
    assert.deepEqual(facts60.looks, ["now", "follow"], "an answered follow-up follows the working status");
    assert.equal(facts60.follow, R60_FOLLOW);
    assert.equal(facts60.answer, R60_REPLY);
    assert.match(facts60.nowMeta, zh ? /写于你追问之前/ : /Written before your follow-up/);
    assert.equal(facts60.talkSteps, 0, "no second way to the conversation in the lines");
    await shot("r60-replied-folded", block(60));
    const talk = block(60).locator('.request-block-foot > .request-block-more[data-view="thread"]');
    if (run.phone) await talk.tap();
    else {
      await talk.focus();
      await page.keyboard.press("Enter");
    }
    const reply = block(60).locator('.request-thread > li[data-reply="3"]');
    await reply.waitFor({ timeout: 5000 });
    await page.waitForTimeout(700);
    facts60.landed = await page.evaluate(() => {
      const view = document.querySelector(".home-view").getBoundingClientRect();
      const b = document.querySelector('[data-request-block="60"]');
      const target = b.querySelector('.request-thread > li[data-reply="3"]').getBoundingClientRect();
      return {
        focused: document.activeElement?.matches?.('[data-request-block="60"] .request-thread > li[data-reply="3"]') ?? false,
        marked: [...b.querySelectorAll(".request-thread > li[data-focus]")].map((li) => li.dataset.threadItem),
        inView: target.top >= view.top - 1 && target.bottom <= view.bottom + 1,
        expanded: b.querySelector('.request-block-foot > .request-block-more[data-view="thread"]').getAttribute("aria-expanded"),
      };
    });
    assert.deepEqual(facts60.landed, { focused: true, marked: ["reply:3", "note:2"], inView: true, expanded: "true" });
    facts60.ways = await ways(60);
    assert.deepEqual(facts60.ways, { conversation: 1, details: 1, tablist: 0, sources: 0 });
    await shot("r60-conversation", block(60));
    // Details from the same row: its bar, its Plan's last step planned, not counted done (§5.8).
    await tap(block(60).locator('.request-block-foot > .request-block-more[data-view="cards"]'));
    await block(60).locator(".request-bar").waitFor({ timeout: 5000 });
    facts60.bar = await text(block(60).locator(".request-bar-label"));
    facts60.planned = await block(60).locator(".request-bar-seg").last().getAttribute("aria-label");
    assert.equal(facts60.bar, w("Done 1/3 · usable 1", "完成 1/3 · 可用 1"));
    assert.equal(facts60.planned, w("Windows 窗口实测: planned", "Windows 窗口实测：计划"));
    result.facts.r60 = facts60;
    await shot("r60-replied-unfolded", block(60));
    await fold(60);
    pass(run, "R-60, replied: the answered follow-up after the status, Conversation its one way in, the plan said planned", facts60);

    // R-61, to decide (§5.9): the proposal answered in the first look, folded; unfolding, Full text and Seen send no
    // reply; choosing an option and sending it sends that choice alone.
    await scrollTo(61);
    const ask61 = line(61, "ask").locator('.request-look-card [data-section-key="r61/split"]');
    const facts61 = {
      looks: await looks(61),
      group: await block(61).getAttribute("data-group"),
      options: await ask61.locator(".home-ask-pick input").evaluateAll((all) => all.map((input) => input.value)),
      preview: await text(line(61, "ask").locator(".request-proposal-preview")),
    };
    assert.equal(facts61.group, "needs");
    assert.deepEqual(facts61.looks, ["now", "ask"]);
    assert.deepEqual(facts61.options, ["new", "merge", "later"]);
    await shot("r61-decide-folded", block(61));
    const before = replies();
    await unfold(61);
    await tap(line(61, "now").locator('[data-step="status"]'));
    await page.locator(".home-report").waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.locator(".home-report").waitFor({ state: "detached", timeout: 5000 });
    await fold(61);
    facts61.repliesWhileReading = replies() - before;
    facts61.stillOpen = await ask61.locator(".home-ask-pick input").count();
    assert.equal(facts61.repliesWhileReading, 0, "reading sends no reply (§5.9)");
    assert.equal(facts61.stillOpen, 3, "the Ask still open, where it was");
    await tap(ask61.locator(".home-ask-pick", { hasText: "先记下" }));
    assert.equal(replies() - before, 0, "choosing alone sends nothing");
    await tap(ask61.locator("button.primary-button"));
    await page.waitForFunction(() => document.querySelector('[data-request-block="61"] .request-look-card .is-answer, [data-request-block="61"] .request-look-card .home-answer'),
      null, { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(500);
    const sent = state.replies.at(-1);
    facts61.sent = { key: sent?.key, choice: sent?.choice, count: replies() - before };
    facts61.held = await line(61, "ask").locator('.request-look-card [data-section-key="r61/split"]').count();
    assert.deepEqual(facts61.sent, { key: "r61/split", choice: "later", count: 1 });
    assert.equal(facts61.held, 1, "answered in this visit, it stays where it was");
    result.facts.r61 = facts61;
    await shot("r61-decide-answered", block(61));
    pass(run, "R-61, to decide: answered in the first look; reading sends nothing, sending sends that choice alone", facts61);

    // R-62, delivered: its result whole with its PRs, waiting for the user's confirmation.
    await scrollTo(62);
    const facts62 = {
      looks: await looks(62),
      said: await text(line(62, "result").locator(".request-look-said")),
      prs: await line(62, "result").locator("[data-evidence]").count(),
      state: await text(block(62).locator(".request-state")),
    };
    assert.deepEqual(facts62.looks, ["result"]);
    assert.equal(facts62.said, R62_RESULT);
    assert.equal(facts62.prs, 0);
    assert.equal(facts62.state, w("For you to accept", "等你验收"));
    result.facts.r62 = facts62;
    await shot("r62-delivered-folded", block(62));
    await block(62).locator('.request-block-more[data-view="cards"]').click();
    const pending = block(62).locator('.request-evidence [data-evidence="pending"]');
    assert.equal(await pending.locator("li").count(), 2);
    assert.equal(await pending.isVisible(), true);
    await fold(62);
    pass(run, "R-62 shows the conclusion on its face and the individual pull requests under Details", facts62);

    // R-63, several tasks and old material: the newer status first, the older result after it, the other task named; old
    // material only under Details, dated.
    await scrollTo(63);
    const facts63 = {
      looks: await looks(63),
      now: await text(line(63, "now").locator(".request-look-said")),
      sub: await text(line(63, "now").locator(".request-look-sub")),
      result: await text(line(63, "result").locator(".request-look-said")),
      meta: await text(line(63, "result").locator(".request-look-meta")),
    };
    assert.deepEqual(facts63.looks, ["now", "result"]);
    assert.equal(facts63.now, R63_NOW);
    assert.equal(facts63.sub, w("YN-241 按批准的设计实现 · in progress1 more in progress", "YN-241 按批准的设计实现 · 进行中另 1 项进行中"));
    assert.equal(facts63.result, R63_OLD);
    assert.match(facts63.meta, zh ? /小时前$/ : /(h|hours?) ago$/);
    await shot("r63-several-folded", block(63));
    await unfold(63);
    facts63.tasks = await block(63).locator(".request-task").evaluateAll((all) => all.map((el) => el.dataset.task));
    facts63.earlier = await text(block(63).locator(".request-task-earlier summary").first());
    facts63.decisions = await block(63).locator(".request-details-decisions .request-task-answered").evaluateAll((all) => all.map((b) => b.textContent.trim()));
    facts63.ways = await ways(63);
    assert.deepEqual(facts63.tasks, ["YN-241", "YN-243"]);
    assert.equal(facts63.earlier, w("Earlier cards 2", "更早的卡 2"));
    assert.deepEqual(facts63.decisions, [w("Answered: 分页和列宽先做哪一项？ → 先做分页", "已答：分页和列宽先做哪一项？ → 先做分页")]);
    assert.deepEqual(facts63.ways, { conversation: 1, details: 1, tablist: 0, sources: 0 });
    facts63.wider = await wider();
    assert.deepEqual(facts63.wider, [], "nothing wider than the page (§5.10)");
    result.facts.r63 = facts63;
    await shot("r63-several-unfolded", block(63));
    await fold(63);
    pass(run, "R-63, several tasks: the newer status, the older result, the other task; old material under Details", facts63);

    // The whole page folded, nothing wider than it (§5.10).
    await page.evaluate(() => document.querySelector(".home-view")?.scrollTo(0, 0));
    await page.waitForTimeout(200);
    const widerFolded = await wider();
    result.facts.wider = widerFolded;
    assert.deepEqual(widerFolded, []);
    await shot("page");
    pass(run, "the page: nothing wider than the window", { wider: widerFolded });
  } catch (error) {
    report.errors.push(`${run.name}: ${error.message}`);
    await page.screenshot({ path: join(output, `${run.name}-error.png`) }).catch(() => {});
  } finally {
    await context.close();
  }
}
