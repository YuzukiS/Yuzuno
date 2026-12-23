// YN-299 (R-119): text the user selects on Home stays selected while Home reads Core again. In Chromium on a
// production build, every API answered here by a stand-in Core with synthetic long text (no Core, no daily data).
// The selection is made with the browser's own mouse (pressed in the middle of a paragraph, dragged across lines,
// released); on the phone, where a check cannot long-press, the same range is set as selection handles leave it.
// Home is then made to read again in each way a live Workspace makes it: the same answer, a Project's requests, a
// reconnect's reset, an Agent's change, an unrelated card's new version, a taller card above. Each, after release and
// while the button is still down, must leave the same text selected and copied. Where the selected text itself
// changes, the new text shows and nothing stale is copied. Updates are never held: a card changed while text is
// selected shows its new words at once, a cleared selection stays cleared, and typing, clicks and switching projects
// work as before. Controls: the first look's words and the conversation (React text) and no read at all.
// Then, each on a page of its own, the page's order changes (a request comes in, the next one moves to Needs you)
// or the selected card's own time or state does, while the button is down and after: the words under a still
// pointer stay under it, and where the selected words themselves leave or change, that is what is checked.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/home-selection-check.mjs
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
const report = { task: "YN-299", fixture: "synthetic", cases: [], follow: [], failures: [], unexpected: [], errors: [] };
const HOST = "localhost:47299";
const ORIGIN = `http://${HOST}`;
// One clock for every read: the same state answers the same bytes.
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const executor = (id, task, title) => ({ ...base, id, name: `${task} · ${title}`, kind: "executor", status: "working",
  executor: { state: "running", task: { id: task, title, shortName: title } } });
const agents = [{ ...base, id: "l", name: "Dev Lead", kind: "lead" }, executor("e80", "YN-80", "导出页"), executor("e81", "YN-81", "采样调查"),
  executor("e82", "YN-82", "列宽"), { ...base, id: "m", name: "Lab Lead", kind: "lead", projectId: "p-lab", cwd: "/w/lab" }];
const projects = [{ id: "p-dev", name: "atlas-notes", defaultDirs: {}, createdAt: "", updatedAt: "" },
  { id: "p-lab", name: "orbit-lab", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const labLead = { agentId: "m", name: "Lab Lead", state: "active" };
const desk = { agentId: "l", name: "Dev Lead" };
const who = (id) => {
  const agent = agents.find((a) => a.id === id);
  return { agentId: id, name: agent.name, kind: agent.kind, state: agent.kind === "executor" ? "running" : "active" };
};
const ownerOf = (id) => ({ agentId: id, name: agents.find((a) => a.id === id).name, state: "active" });

// Long synthetic words; the check finds its points by the bracketed markers and the phrases in TARGETS.
const WORDS = {
  reply: "【回复甲】我会先在合成数据上复现这个问题，再按页面的实际结构拆开排查：先看后台刷新会不会替换正文，再看卡片重排、上方高度变化和时间更新各自的影响。" +
    "每一种情况都用浏览器自己的鼠标拖选，记录松手前后选中的文字和复制出来的内容，确认原因之后再动代码。【回复乙】修复只改网页，不改 Core 的数据。",
  progress: "【进展甲】导出页的分页已经做完，列宽的拖动正在补测试；窄屏上每一列至少保留八个字符，超出的部分折到下一行显示。" +
    "大文件导出排在列宽之后，预计还需要两轮本地检查。【进展乙】",
  status: "【状态甲】采样跑完十分钟，旧版的高负载现场还没有复现；新版在同样的负载下峰值低了三成，平均值基本持平。" +
    "下一步换一台更慢的机器，再按同样的步骤跑一遍，结果写进这张卡。【状态乙】这一段之后还有一段说明，用来跨行选择。",
  report: "【报告甲】结论：在四十次合成运行里，新排法让首屏可读的信息多了两行，滚动次数少了一次；窄屏上没有横向滚动。" +
    "\n\n【报告乙】这一段是报告的第二段，说明样本只覆盖合成数据，不能说明真实项目的分布。【报告丙】\n\n" +
    Array.from({ length: 30 }, (_, i) => `第 ${i + 3} 段列出还没有检查的情况之一：极长的标题、混排的 English words 和很长的链接，每一种都要在宽窄两种窗口里看一遍。`).join("\n\n") +
    "\n\n【报告丁】最后一段。",
  ask: "【提问甲】两种排法在合成数据上各跑了二十次：甲方案首屏多两行，乙方案滚动少一次。" +
    "请选一种作为默认，另一种留作设置；选完之后我会按你的选择改卡片，并在窄屏上再核对一遍。【提问乙】",
  other: "列宽实测排在分页之后。",
  lab: "【实验甲】轨道实验室的周报：三组样本都已归档，下一组排在周五。",
};
const SELF_ADDED = "（这张卡刚刚改写了一句。）";

/** The pages' sections and requests in `state`: `other` (the unrelated card's version), `above` (the top card's
 * length), `self` (the selected status card's own words changed); for the order cases `t80` and `t81` (when R-80's
 * and R-81's cards were written), `v81` (R-81's card's version), `status81` (its task's state), `insert` (R-85 came
 * in) and `ask80` (an open Ask on R-80's task). */
function data(state) {
  let ids = 900;
  const summary = (text, children = [], extra = {}) => ({ root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", size: "wide", ...extra } }, ["lead", ...children.map(([id]) => id)]),
    lead: node("Markdown", { text }), ...Object.fromEntries(children) } });
  const section = (key, kind, title, minutes, owner, body, extra = {}) => ({
    id: ids++, key, kind, title, version: 2, owner, author: { agentId: owner.agentId, name: owner.name }, updatedAt: at(minutes), updatedTurnId: "t",
    body, attachments: [], refs: {}, seen: null, history: false, ...extra,
  });
  const bind = (task, title, agent, status = "doing") => ({ task: { id: task, title, shortName: title, status, archived: false }, responsible: who(agent) });
  const plan = node("Plan", { steps: [
    { id: "s1", text: "分页做完并补上测试", state: "done" },
    { id: "s2", text: "列宽拖动与窄屏折行", state: "doing" },
    { id: "s3", text: "大文件导出实测", state: "todo" }] });
  const s82 = section("yn-82", "status", "R-82 · 列宽实测", 50, ownerOf("e82"),
    summary(`${WORDS.other}${state.other ? ` 第 ${state.other} 次更新。` : ""}`), {
      version: 2 + state.other, status: { asOf: at(50), validFor: 14_400, stale: false }, card: bind("YN-82", "列宽", "e82") });
  const s80 = section("yn-80", "status", "R-80 · 导出页进展", 30, ownerOf("e80"), summary(WORDS.progress, [["plan", plan]], { progress: "plan" }), {
    version: 2 + (state.t80 ? 1 : 0), updatedAt: state.t80 ?? at(30),
    status: { asOf: state.t80 ?? at(30), validFor: 14_400, stale: false }, card: bind("YN-80", "导出页", "e80") });
  const s81 = section("yn-81", "status", "R-81 · 采样调查", 20, ownerOf("e81"), summary(`${WORDS.status}${SELF_ADDED.repeat(state.self)}`), {
    version: 2 + state.self + state.v81, updatedAt: state.t81 ?? at(20),
    status: { asOf: state.t81 ?? at(20), validFor: 14_400, stale: false }, card: bind("YN-81", "采样调查", "e81", state.status81 ?? "doing") });
  // A new request, once `insert` is set (the order cases).
  const s85 = section("yn-85", "status", "R-85 · 新插入的请求", 0, lead, summary("新插入的请求，排在进行中的最上面。"), {
    updatedAt: state.insert ?? at(0), status: { asOf: state.insert ?? at(0), validFor: 14_400, stale: false }, card: bind("YN-85", "新请求", "l") });
  const r83 = section("yn-83", "report", "R-83 · 新排法的结论", 120, lead, summary(WORDS.report), { card: bind("YN-83", "新排法", "l", "review") });
  // The top block's card, longer once `above` is set.
  const s84 = section("yn-84", "status", "R-84 · 顶部的卡", 5, lead,
    summary(state.above ? `顶部卡的新内容。${"这一句让它变高。".repeat(12 * state.above)}` : "顶部卡的内容。"), {
      version: 2 + state.above, status: { asOf: at(5), validFor: 14_400, stale: false }, card: bind("YN-84", "顶部", "l") });
  // An open Ask on R-80's task, once `ask80` is set: R-80 goes to Needs you, from under R-81 to above it.
  const ask80 = section("yn-80/pick", "ask", "导出页先做哪一步？", 0, ownerOf("e80"), summary("导出页先做分页还是列宽？"), {
    updatedAt: state.ask80 ?? at(0), card: bind("YN-80", "导出页", "e80"),
    ask: { question: "导出页先做哪一步？", state: "open", reply: { options: [{ id: "a", label: "分页" }, { id: "b", label: "列宽" }], freeText: false } } });
  // An open Ask, on the whole of Home in Needs you.
  const ask = section("layout/pick", "ask", "默认用哪种排法？", 15, lead, summary(WORDS.ask), {
    ask: { question: "默认用哪种排法？", state: "open", reply: { options: [{ id: "a", label: "甲方案" }, { id: "b", label: "乙方案" }], freeText: true } } });
  const lab = section("weekly", "report", "周报", 60, labLead, summary(WORDS.lab));
  const request = (n, minutes, title, cards, extra = {}) => ({
    id: `req-${n}`, n, text: `R-${n} 的原话`, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "l",
    messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ n: 1, note: "好，交给执行者。", by: desk, at: at(minutes - 1), replyTo: null }],
    routes: [], cards, state: "doing", confirmedAt: null, progress: { cards: cards.length, ended: 0 }, lines: [], from: null, proposals: [], ...extra,
  });
  const card = (s, task, agent, extra = {}) => ({ sectionId: s?.id ?? null, key: s?.key ?? null, title: s?.title ?? null, live: !!s, responsible: who(agent),
    task: { id: task, status: "doing", archived: false, progress: null, progressAt: null, blocker: null }, prs: { items: [] }, ...extra });
  const reportItem = (s) => ({ kind: "report", title: s.title, note: null, key: s.key, version: s.version, sectionId: s.id, state: "live", currentVersion: s.version });
  const requests = [
    request(84, 10, "顶部的请求", [card(s84, "YN-84", "l")]),
    request(80, 3000, "导出页分两步做", [card(s80, "YN-80", "e80", {
      task: { id: "YN-80", status: "doing", archived: false, progress: WORDS.progress, progressAt: at(25), blocker: null } })], {
      notes: [{ n: 1, note: WORDS.reply, by: desk, at: at(2999), replyTo: null }],
    }),
    request(81, 900, "检查旧版的高负载", [card(s81, "YN-81", "e81", { task: { id: "YN-81", status: state.status81 ?? "doing", archived: false, progress: null,
      progressAt: null, blocker: state.status81 === "blocked" ? "等一台更慢的机器。" : null } })], { notes: [{ n: 1, note: WORDS.reply, by: desk, at: at(899), replyTo: null }] }),
    ...(state.insert ? [{ ...request(85, 0, "新插入的请求", [card(s85, "YN-85", "l")]), createdAt: state.insert }] : []),
    request(82, 1300, "列宽实测", [card(s82, "YN-82", "e82")]),
    request(83, 1500, "比较两种排法", [card(r83, "YN-83", "l", { result: { id: "res-83", status: "review", reportedAt: at(120) },
      deliverables: { resultId: "res-83", reportedAt: at(120), items: [reportItem(r83)] },
      task: { id: "YN-83", status: "review", archived: false, progress: null, progressAt: null, blocker: null } })], { state: "ended" }),
  ];
  return {
    sections: { "p-dev": [s84, s80, s81, s82, r83, ask, ...(state.insert ? [s85] : []), ...(state.ask80 ? [ask80] : [])], "p-lab": [lab] },
    needsYou: [{ kind: "ask", projectId: "p-dev", agentId: "l", agentName: "Dev Lead", sectionKey: ask.key, title: ask.title, since: at(15) }],
    requests: { requests, hasMore: false, kept: [], installedRelease: { releaseId: "core-20261220-abcdef0", version: "core.44", gitSha: "a".repeat(40) },
      mergedAfterInstalled: 0 },
  };
}
const home = (d) => ({
  generatedAt: at(0), order: ["p-dev", "p-lab"], needsYou: d.needsYou,
  projects: projects.map(({ id, name }) => ({
    project: { id, name }, agents: { working: id === "p-dev" ? 3 : 0, idle: 1, waiting: 0, error: 0, offline: 0, total: id === "p-dev" ? 4 : 1 },
    contentEditors: { version: 1, editorAgentIds: [id === "p-dev" ? "l" : "m"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
    brief: { version: 9, history: [], sections: d.sections[id] },
  })),
});
const noRequests = { requests: [], hasMore: false, kept: [], installedRelease: null, mergedAfterInstalled: 0 };
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });

/** A page on the production build whose API this answers from `session.state`. */
async function open(run) {
  const session = { state: { other: 0, above: 0, self: 0, t80: null, t81: null, v81: 0, status81: null, insert: null, ask80: null },
    reads: { home: 0, requests: 0 } };
  const context = await browser.newContext({
    viewport: run.viewport, locale: "zh-CN", timezoneId: "UTC", deviceScaleFactor: 1,
    ...(run.touch ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  await context.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: "zh-Hans" }));
    // Core's live stream, played by the check: `__fire(event)` sends one message to every open stream.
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
      for (const stream of streams) stream.onmessage?.({ data: JSON.stringify(event), lastEventId: String(++id) });
    };
  });
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    const d = data(session.state);
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-299" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") {
      session.reads.home++;
      return route.fulfill({ json: home(d) });
    }
    if (path === "/api/home/needs") return route.fulfill({ json: { generatedAt: at(0), needsYou: d.needsYou } });
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
      if (method === "PUT" && /^\/api\/agents\/\w+\/reading$/.test(path)) return route.fulfill({ json: { accepted: true } });
      if (/\/brief\/(seen|opened)$/.test(path)) return route.fulfill({ json: { ok: true } });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const desk_ = path.match(/^\/api\/projects\/(p-\w+)\/front-desk$/);
    if (desk_) return route.fulfill({ json: { version: 1, agentId: desk_[1] === "p-dev" ? "l" : "m", effectiveAgentId: desk_[1] === "p-dev" ? "l" : "m" } });
    const requests = path.match(/^\/api\/projects\/(p-\w+)\/requests$/);
    if (requests) {
      session.reads.requests++;
      if (requests[1] !== "p-dev" || url.searchParams.get("before")) return route.fulfill({ json: noRequests });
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
  return { context, page, session };
}

/** In the page: watches what happens to the selection and the DOM around it until `__stop()`. */
function watch() {
  const selection = getSelection();
  const range = selection.rangeCount ? selection.getRangeAt(0) : null;
  const scroller = document.querySelector(".home-view") ?? document.scrollingElement;
  const start = { anchor: selection.anchorNode, anchorOffset: selection.anchorOffset, focus: selection.focusNode, text: selection.toString(),
    top: range?.getBoundingClientRect().top ?? null, scroll: scroller?.scrollTop ?? null };
  const log = { selectionchange: 0, focusin: [], scroll: 0, removedHolding: 0, removed: 0, added: 0, characterData: 0, ghosts: 0, samples: [] };
  const holds = (node) => node && (node === start.anchor || node === start.focus || node.contains?.(start.anchor) || node.contains?.(start.focus));
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "characterData") log.characterData++;
      for (const removed of record.removedNodes) {
        log.removed++;
        if (holds(removed)) {
          log.removedHolding++;
          if (log.samples.length < 6) log.samples.push({ removed: removed.nodeName, from: record.target.className?.toString().slice(0, 60) });
        }
      }
      for (const added of record.addedNodes) {
        log.added++;
        if (added.classList?.contains("card-ghost")) log.ghosts++;
      }
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  const onChange = () => log.selectionchange++;
  const onFocus = (event) => log.focusin.push(event.target.className?.toString().slice(0, 60) || event.target.nodeName);
  const onScroll = () => log.scroll++;
  document.addEventListener("selectionchange", onChange);
  document.addEventListener("focusin", onFocus);
  document.addEventListener("scroll", onScroll, true);
  window.__stop = () => {
    observer.disconnect();
    document.removeEventListener("selectionchange", onChange);
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("scroll", onScroll, true);
    const s = getSelection();
    const r = s.rangeCount ? s.getRangeAt(0) : null;
    return {
      ...log,
      during: start.text,
      after: s.toString(),
      anchorConnected: !!start.anchor?.isConnected,
      // The selection still starts where it started (for a drag, where the mouse went down).
      anchorKept: s.anchorNode === start.anchor && s.anchorOffset === start.anchorOffset,
      startScroll: start.scroll === null ? null : Math.round(start.scroll),
      holding: !!document.querySelector(".is-holding-selection"),
      focusConnected: !!start.focus?.isConnected,
      moved: r && start.top !== null ? Math.round(r.getBoundingClientRect().top - start.top) : null,
      scrolled: scroller && start.scroll !== null ? Math.round(scroller.scrollTop - start.scroll) : null,
      active: document.activeElement?.className?.toString().slice(0, 60) || document.activeElement?.nodeName,
    };
  };
}

/** Scrolls the words `from` starts in to the middle of the window (a report page is taller than it). */
async function reveal(page, scope, from) {
  await page.evaluate(({ scope, from }) => {
    const root = document.querySelector(scope);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      if (node.data.includes(from)) return node.parentElement.scrollIntoView({ block: "center" });
    root.scrollIntoView({ block: "center" });
  }, { scope, from });
  await page.waitForTimeout(300);
}

/** In the page: where `word` starts (or, `end`, its last character) in `root`'s text, if it is in sight: one clipped
 * away (under a card's line clamp) has something else drawn at its place, where a drag would end instead (the
 * narrow card's time label, the lead's 15935). */
function sightOf() {
  window.__sight = (root, word, end) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const i = node.data.indexOf(word);
      if (i < 0) continue;
      const range = document.createRange();
      const offset = end ? i + word.length - 1 : i;
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const box = range.getClientRects()[0];
      if (!box) return null;
      const point = { x: end ? box.right - 1 : box.left + 1, y: box.top + box.height / 2 };
      const hit = document.caretRangeFromPoint(point.x, point.y);
      return hit?.startContainer === node ? { ...point, node, offset: end ? offset + 1 : offset } : null;
    }
    return null;
  };
}

/** Where `from` starts and `to` ends in `scope`'s text, each in sight: a point to press and one to release. `to` may
 * name several words, the first in sight taken (a narrow card clamps the farther one away). */
async function points(page, scope, from, to) {
  await page.evaluate(sightOf);
  return page.evaluate(({ scope, from, to }) => {
    const root = document.querySelector(scope);
    if (!root) return null;
    const a = window.__sight(root, from, false);
    for (const word of [to].flat()) {
      const b = window.__sight(root, word, true);
      if (a && b) return { a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y }, to: word };
    }
    return null;
  }, { scope, from, to });
}

/** The range from `from` to the end of `to` in `scope` (the first of its words in sight), set as the phone's
 * selection handles leave it. */
async function handles(page, scope, from, to) {
  await page.evaluate(sightOf);
  return page.evaluate(({ scope, from, to }) => {
    const root = document.querySelector(scope);
    if (!root) return false;
    const a = window.__sight(root, from, false);
    const b = [to].flat().map((word) => window.__sight(root, word, true)).find(Boolean);
    if (!a || !b) return false;
    getSelection().setBaseAndExtent(a.node, a.offset, b.node, b.offset);
    return true;
  }, { scope, from, to });
}

/** Drags with the mouse from `a` to `b`: pressed, moved, released; `during` runs halfway, the button still down. */
async function drag(page, { a, b }, during) {
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  await page.mouse.move(mid.x, mid.y, { steps: 6 });
  if (during) {
    await page.evaluate(watch);
    await during();
    // The mouse held still while Home read again; then it moves on to the end.
    await page.mouse.move(mid.x + 1, mid.y, { steps: 1 });
  }
  await page.mouse.move(b.x, b.y, { steps: 6 });
  await page.mouse.up();
}

/** What Control+C puts on the clipboard. */
const copied = async (page) => {
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.keyboard.press("Control+C");
  return page.evaluate(() => navigator.clipboard.readText());
};
const clear = async (page) => page.evaluate(() => getSelection().removeAllRanges());
const fire = (event) => async (page) => page.evaluate((e) => window.__fire(e), event);
const brief = fire({ type: "workspace.changed", scope: "brief", projectId: "p-dev" });

// Each way Home reads again while text is selected; `change` sets what Core's next answer holds.
const TRIGGERS = {
  same: { fire: brief },
  requests: { fire: fire({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }) },
  reset: { fire: fire({ type: "reset", reason: "open" }) },
  agent: { fire: fire({ type: "agent.changed", agentId: "e81", lastSeq: 41 }) },
  other: { fire: brief, change: (state) => state.other++ },
  above: { fire: brief, change: (state) => state.above++ },
};
const foot = (n, view) => `[data-request-block="${n}"] .request-block-foot .request-block-more[data-view="${view}"]`;
const unfold = (n, view) => async (page) => {
  const button = page.locator(foot(n, view));
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  await page.locator(`[data-request-block="${n}"] .request-block-body`).waitFor({ timeout: 5000 });
  await page.waitForTimeout(600);
};
const toProject = (id) => async (page) => {
  await page.goto(`${ORIGIN}/#/home?w=ws-299`);
  const enter = page.locator(`[data-project-row="${id}"] .project-list-open`);
  await enter.waitFor({ timeout: 15_000 });
  await enter.click();
  if (id === "p-dev") await page.locator('[data-request-block="80"]').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(800);
};
const toHome = async (page) => {
  await page.goto(`${ORIGIN}/#/home?w=ws-299`);
  await page.locator('[data-project-row="p-dev"]').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(800);
};
const reportPage = async (page) => {
  await page.locator('[data-request-block="83"] .request-look-step[data-step="report"]').first().click();
  await page.locator(".report-page").waitFor({ timeout: 5000 });
  await page.waitForTimeout(800);
};
const showRest = async (page) => {
  const more = page.locator(".report-page details.brief-markdown-more").first();
  if (!(await more.evaluate((el) => el.open))) await more.locator("summary").click();
  await page.waitForTimeout(400);
};
// Where the user selects: from the middle of a paragraph, across lines. `markdown`: Markdown a card draws (the bug's
// place); the others are React text, the controls.
const TARGETS = [
  { where: "needs-ask", page: "home", markdown: true, scope: '.home-section[data-section-key="layout/pick"]', from: "两种排法在合成", to: "【提问乙】",
    open: toHome },
  { where: "look", page: "project", markdown: false, scope: '[data-request-block="81"] .request-look', from: "旧版的高负载", to: "峰值低了三成",
    open: toProject("p-dev") },
  { where: "card", page: "project", markdown: true, scope: '[data-request-block="81"] .request-block-body', from: "旧版的高负载", to: ["【状态乙】", "平均值基本持平"],
    open: unfold(81, "cards") },
  { where: "thread", page: "project", markdown: false, scope: '[data-request-block="80"] .request-block-body', from: "合成数据上复现", to: "【回复乙】",
    open: unfold(80, "thread") },
  { where: "report-page", page: "project", markdown: true, scope: ".report-page", from: "新排法让首屏", to: "横向滚动", open: reportPage },
  { where: "report-rest", page: "project", markdown: true, scope: ".report-page details.brief-markdown-more", from: "说明样本只覆盖", to: "第 3 段列出",
    open: showRest, fold: true },
];
const RUNS = [
  { name: "wide-1280", viewport: { width: 1280, height: 900 }, mouse: true, follow: true },
  { name: "narrow-390", viewport: { width: 390, height: 844 }, mouse: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, touch: true },
];

// The lead's 15927 and 15935: the page's order, or the selected card's own time or state, changes while the selected
// words stay the same; each case on a page of its own, as Home keeps its order for a visit. `order` is what the page's
// order does: `held` (ProjectHome.tsx useHeldBlocks), `moves80` (R-80, under R-81, goes to Needs you above it) or
// `inserts85` (R-85 comes in above the requests in progress). While the button is down the pointer stays where it
// was until the page has changed, then goes on to where the words were: they have to be there still.
const nowIso = () => new Date().toISOString();
const ORDER_TRIGGERS = {
  // R-80, under the selected request, has the newest card: the order is kept for the visit.
  "held-sort": { order: "held", fire: brief, change: (state) => { state.t80 = nowIso(); } },
  "adjacent-to-needs": { order: "moves80", fire: brief, change: (state) => { state.ask80 = nowIso(); } },
  insert: { order: "inserts85", fire: brief, change: (state) => { state.insert = nowIso(); } },
  // The selected card's new version with the same words.
  "self-version-time": { order: "held", fire: brief, change: (state) => { state.v81++; state.t81 = nowIso(); } },
  // Only the selected card's time.
  "self-time": { order: "held", fire: brief, change: (state) => { state.t81 = nowIso(); } },
  // Only its task's state: blocked, with what it waits for; the card's state grows above its words.
  "self-status": { order: "held", fire: brief, change: (state) => { state.status81 = "blocked"; } },
};
// `expect` names a case whose selected words really change: `leaves` (a blocked request's first look shows what it
// waits for in place of its status), `label` (the selection takes in the card's time label, which is new).
const ORDER_TARGETS = [
  { where: "card", scope: '[data-request-block="81"] .request-block-body', from: "旧版的高负载", to: ["【状态乙】", "平均值基本持平"],
    open: unfold(81, "cards") },
  { where: "look", scope: '[data-request-block="81"] .request-look', from: "旧版的高负载", to: "峰值低了三成", expect: { "self-status": "leaves" } },
  { where: "card-time", scope: '[data-request-block="81"] .request-block-body', from: "旧版的高负载", to: "数据截至", open: unfold(81, "cards"),
    triggers: ["self-time"], expect: { "self-time": "label" } },
];
const ORDER_HOLDS = {
  held: (b, a) => JSON.stringify(b) === JSON.stringify(a),
  moves80: (b, a) => b.indexOf(80) > b.indexOf(81) && a.indexOf(80) >= 0 && a.indexOf(80) < a.indexOf(81),
  inserts85: (b, a) => !b.includes(85) && a.includes(85) && a.indexOf(85) < a.indexOf(81),
};
const order = (page) => page.evaluate(() => [...document.querySelectorAll("[data-request-block]")].map((el) => Number(el.dataset.requestBlock)));

const fail = (entry, why) => {
  entry.fail = [...(entry.fail ?? []), why];
  report.failures.push(`${entry.run} ${entry.where} ${entry.trigger}/${entry.phase}: ${why}`);
};

/** One selection, one way Home reads again, in one phase: what was selected and copied, against the same selection
 * made with no read at all. */
async function selectCase(page, session, run, target, name, phase, baseline, trigger = TRIGGERS[name]) {
  await clear(page);
  await reveal(page, target.scope, target.from);
  const reads = { ...session.reads };
  const go = async () => {
    trigger?.change?.(session.state);
    await trigger?.fire(page);
    await page.waitForTimeout(1200);
  };
  if (run.mouse) {
    const p = await points(page, target.scope, target.from, target.to);
    if (!p) return { missing: true };
    if (phase === "after") {
      await drag(page, p);
      await page.waitForTimeout(150);
      await page.evaluate(watch);
      await go();
    } else {
      await drag(page, p, go);
      await page.waitForTimeout(150);
    }
  } else {
    if (!(await handles(page, target.scope, target.from, target.to))) return { missing: true };
    await page.evaluate(watch);
    await go();
  }
  const result = await page.evaluate(() => window.__stop());
  const clip = await copied(page);
  return { ...result, copied: clip, reads: { home: session.reads.home - reads.home, requests: session.reads.requests - reads.requests } };
}

try {
  for (const run of RUNS) {
    const { context, page, session } = await open(run);
    for (const target of TARGETS) {
      await target.open(page);
      const facts = await page.evaluate(({ scope }) => {
        const root = document.querySelector(scope);
        return { found: !!root, markdown: root?.querySelectorAll(".brief-markdown").length ?? 0, fold: !!root?.closest(".brief-markdown-fold") ||
          (root?.querySelectorAll(".brief-markdown-fold").length ?? 0) > 0 };
      }, { scope: target.scope });
      assert.ok(facts.found, `${run.name} ${target.where}: its text is on the page`);
      if (target.markdown) assert.ok(facts.markdown > 0, `${run.name} ${target.where}: drawn as Markdown`);
      if (target.fold) assert.ok(facts.fold, `${run.name} ${target.where}: the long report folds`);
      await reveal(page, target.scope, target.from);
      await page.screenshot({ path: join(output, `${run.name}-${target.where}.png`) });
      // The same selection with no read at all.
      const none = await selectCase(page, session, run, target, "none", "after", null);
      assert.ok(!none.missing, `${run.name} ${target.where}: its words are found`);
      const baseline = none.after;
      assert.ok(baseline.startsWith(target.from.slice(0, 2)) && baseline.length >= target.from.length + Math.min(...[target.to].flat().map((w) => w.length)),
        `${run.name} ${target.where}: the drag selects across its words (${JSON.stringify(baseline)})`);
      report.cases.push({ run: run.name, where: target.where, trigger: "none", phase: "after", ...none, facts });
      const phases = run.mouse ? ["after", "during"] : ["after"];
      for (const name of Object.keys(TRIGGERS)) {
        for (const phase of phases) {
          const result = await selectCase(page, session, run, target, name, phase, baseline);
          const entry = { run: run.name, where: target.where, markdown: target.markdown, trigger: name, phase, baseline, ...result };
          report.cases.push(entry);
          if (result.missing) fail(entry, "its words are no longer found");
          else {
            if (entry.after !== baseline) fail(entry, `selected ${JSON.stringify(entry.after)}, not ${JSON.stringify(baseline)}`);
            if (entry.copied !== baseline) fail(entry, `copied ${JSON.stringify(entry.copied)}`);
            if (phase === "after" && entry.removedHolding) fail(entry, "the selected text's nodes were replaced");
            if (entry.reads.home + entry.reads.requests === 0) fail(entry, "Home did not read again");
          }
          console.log(`${entry.fail ? "FAIL" : "PASS"} ${run.name} ${target.where} ${name}/${phase}: after=${JSON.stringify((entry.after ?? "").slice(0, 20))} ` +
            `copied=${JSON.stringify((entry.copied ?? "").slice(0, 20))} replaced=${entry.removedHolding} moved=${entry.moved} scrolled=${entry.scrolled} reads=${JSON.stringify(entry.reads)}`);
          if (entry.fail) await page.screenshot({ path: join(output, `${run.name}-${target.where}-${name}-${phase}.png`) });
        }
      }
      // The report page closes before the next target; its rest is read on it.
      if (target.where === "report-rest") {
        await page.keyboard.press("Escape");
        await page.locator(".report-page").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
      }
    }
    if (run.follow) await followThrough(page, session, run);
    await context.close();
  }
  await orderCases();
} finally {
  await browser.close();
  await writeFile(join(output, "home-selection-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.failures, [], "every selection stays as it was made");
const orders = report.cases.filter((c) => c.order);
for (const name of Object.keys(ORDER_TRIGGERS)) {
  const seen = [...new Set(orders.filter((c) => c.trigger === name).map((c) => `${c.orderBefore.join(",")} -> ${c.orderAfter.join(",")}`))];
  console.log(`order ${name}: ${seen.join(" | ")}`);
}
console.log(`home-selection-check: ${report.cases.length} cases (${orders.length} of order), ${report.follow.length} follow-through checks`);

/** Each order case on a page of its own: the selection made with no read, then the same with the change. */
async function orderCases() {
  for (const run of RUNS) for (const target of ORDER_TARGETS) for (const [name, trigger] of Object.entries(ORDER_TRIGGERS)) {
    if (target.triggers && !target.triggers.includes(name)) continue;
    for (const phase of run.mouse ? ["after", "during"] : ["after"]) {
      const { context, page, session } = await open(run);
      try {
        await toProject("p-dev")(page);
        if (target.open) await target.open(page);
        const none = await selectCase(page, session, run, target, "none", "after", null, null);
        const baseline = none.after;
        assert.ok(!none.missing && baseline?.startsWith(target.from.slice(0, 2)), `${run.name} ${target.where}: the selection with no read (${JSON.stringify(none)})`);
        const before = await order(page);
        const result = await selectCase(page, session, run, target, name, phase, baseline, trigger);
        const after = await order(page);
        const lookShows = await page.locator('[data-request-block="81"] .request-look').evaluate((el) => el.innerText.includes("旧版的高负载")).catch(() => null);
        const expect = target.expect?.[name] ?? "same";
        const entry = { order: true, run: run.name, where: target.where, trigger: name, phase, expect, baseline, orderBefore: before, orderAfter: after,
          lookShows, ...result };
        report.cases.push(entry);
        if (result.missing) fail(entry, "its words are no longer found");
        else if (expect === "leaves") {
          // Its words leave the first look: nothing of them stays selected or copied; released, nothing is selected.
          if (lookShows !== false) fail(entry, "the selected words are still in the first look");
          if (entry.after.includes(target.from)) fail(entry, `old words still selected: ${JSON.stringify(entry.after)}`);
          if (entry.copied !== entry.after) fail(entry, `copied ${JSON.stringify(entry.copied)}, selected ${JSON.stringify(entry.after)}`);
          if (phase === "after" && entry.after !== "") fail(entry, `selected ${JSON.stringify(entry.after)} after its words left`);
        } else {
          // `label`, released before it changed: the part of the selection in the label's new text is gone (the DOM
          // moves a point in replaced text to its start); the card's words before it stay selected.
          const cut = baseline.lastIndexOf("数据截至");
          const want = expect === "label" && phase === "after" ? baseline.slice(0, cut) : baseline;
          if (expect === "label" && cut <= 0) fail(entry, `the selection does not reach the label: ${JSON.stringify(baseline)}`);
          if (entry.after !== want) fail(entry, `selected ${JSON.stringify(entry.after)}, not ${JSON.stringify(want)}`);
          if (entry.copied !== want) fail(entry, `copied ${JSON.stringify(entry.copied)}`);
          if (!entry.anchorKept) fail(entry, "the selection no longer starts where it started");
          if (phase === "after" && entry.removedHolding) fail(entry, "the selected text's nodes were replaced");
        }
        if (entry.holding) fail(entry, "the page still holds after the release");
        if (entry.reads && entry.reads.home + entry.reads.requests === 0) fail(entry, "Home did not read again");
        if (!ORDER_HOLDS[trigger.order](before, after)) fail(entry, `order ${before.join(",")} -> ${after.join(",")}, not ${trigger.order}`);
        console.log(`${entry.fail ? "FAIL" : "PASS"} ${run.name} ${target.where} ${name}/${phase} [${expect}]: order ${before.join(",")} -> ${after.join(",")} ` +
          `after=${JSON.stringify((entry.after ?? "").slice(0, 16))}…${JSON.stringify((entry.after ?? "").slice(-6))} copied=${entry.copied === entry.after ? "=after" : JSON.stringify((entry.copied ?? "").slice(0, 16))} ` +
          `anchorKept=${entry.anchorKept} replaced=${entry.removedHolding} moved=${entry.moved} scrolled=${entry.scrolled} startScroll=${entry.startScroll} ` +
          `lookShows=${lookShows} reads=${JSON.stringify(entry.reads)}`);
        if (entry.fail) await page.screenshot({ path: join(output, `order-${run.name}-${target.where}-${name}-${phase}.png`) });
      } finally {
        await context.close();
      }
    }
  }
}

/** Updates are never held, a cleared selection stays cleared, the selected words' own change shows, and typing,
 * clicks, the keyboard and switching projects work as before. */
async function followThrough(page, session, run) {
  const step = (what, facts, ok) => {
    report.follow.push({ run: run.name, what, facts, ok });
    console.log(`${ok ? "PASS" : "FAIL"} ${run.name} follow: ${what} ${JSON.stringify(facts)}`);
    if (!ok) report.failures.push(`${run.name} follow: ${what}`);
  };
  const card = TARGETS.find((t) => t.where === "card");
  await toProject("p-dev")(page);
  await unfold(81, "cards")(page);
  const select = async () => {
    await clear(page);
    await reveal(page, card.scope, card.from);
    await drag(page, await points(page, card.scope, card.from, card.to));
    await page.waitForTimeout(150);
    return page.evaluate(() => getSelection().toString());
  };
  const said = (n) => page.locator(`[data-request-block="${n}"]`).evaluate((el) => el.innerText);
  // An unrelated card's new words show while the text stays selected: nothing is held.
  let selected = await select();
  session.state.other++;
  await brief(page);
  await page.waitForTimeout(1200);
  let facts = { selected: selected.slice(0, 12), still: (await page.evaluate(() => getSelection().toString())) === selected,
    other: (await said(82)).includes(`第 ${session.state.other} 次更新`) };
  step("an unrelated card's new version shows at once while text is selected", facts, facts.still && facts.other);
  // Cleared by a click in the selected words, then read again twice: nothing comes back, and the last change shows.
  const inside = await points(page, card.scope, card.from, card.to);
  await page.mouse.click(inside.a.x + 20, inside.a.y);
  const cleared = await page.evaluate(() => getSelection().toString());
  session.state.other++;
  await brief(page);
  await page.waitForTimeout(1200);
  await brief(page);
  await page.waitForTimeout(1200);
  facts = { cleared, selection: await page.evaluate(() => getSelection().toString()), other: (await said(82)).includes(`第 ${session.state.other} 次更新`) };
  step("a cleared selection stays cleared and the last change shows", facts, cleared === "" && facts.selection === "" && facts.other);
  // Changed to other words: the new selection holds through a read, not the old.
  await clear(page);
  const thread = TARGETS.find((t) => t.where === "thread");
  await unfold(80, "thread")(page);
  await reveal(page, thread.scope, thread.from);
  await drag(page, await points(page, thread.scope, thread.from, thread.to));
  const changed = await page.evaluate(() => getSelection().toString());
  await brief(page);
  await page.waitForTimeout(1200);
  facts = { changed: changed.slice(0, 12), now: (await page.evaluate(() => getSelection().toString())).slice(0, 12) };
  step("a selection changed to other words keeps the new one through a read", facts, facts.now === facts.changed && !facts.now.includes("旧版"));
  // The keyboard extends the selection after a read as before it.
  await unfold(81, "cards")(page);
  selected = await select();
  await page.keyboard.press("Shift+ArrowRight");
  const grown = (await page.evaluate(() => getSelection().toString())).length - selected.length;
  selected = await select();
  await brief(page);
  await page.waitForTimeout(1200);
  await page.keyboard.press("Shift+ArrowRight");
  const grownAfter = (await page.evaluate(() => getSelection().toString())).length - selected.length;
  facts = { withoutRead: grown, afterRead: grownAfter };
  step("Shift+Arrow extends the selection after a read as without one", facts, grown === grownAfter);
  // The selected words' own change: the new words show, nothing stale is copied, and a new selection works.
  selected = await select();
  await page.evaluate(watch);
  session.state.self++;
  await brief(page);
  await page.waitForTimeout(1200);
  const own = await page.evaluate(() => window.__stop());
  const ownCopied = await copied(page);
  const shown = await page.locator(card.scope).evaluate((el) => el.innerText);
  const again = await select();
  facts = { before: selected.slice(0, 16), after: own.after.slice(0, 16), copied: ownCopied.slice(0, 16), replaced: own.removedHolding,
    newShown: shown.includes(SELF_ADDED), reselected: again.slice(0, 16) };
  step("the selected words' own change shows the new words, copies nothing stale, and selecting works again", facts,
    facts.newShown && (ownCopied === "" || shown.replace(/\s+/g, "").includes(ownCopied.replace(/\s+/g, ""))) && again.length > 8);
  // The same while the button is still down: the browser starts the selection again in the new words; what is
  // copied is in them, never the old.
  await clear(page);
  await reveal(page, card.scope, card.from);
  await drag(page, await points(page, card.scope, card.from, card.to), async () => {
    session.state.self++;
    await brief(page);
    await page.waitForTimeout(1200);
  });
  await page.waitForTimeout(150);
  const held = await page.evaluate(() => window.__stop());
  const heldCopied = await copied(page);
  const heldShown = await page.locator(card.scope).evaluate((el) => el.innerText);
  facts = { during: held.during.slice(0, 16), after: held.after.slice(0, 24), copied: heldCopied.slice(0, 24), replaced: held.removedHolding,
    newShown: heldShown.includes(`${SELF_ADDED}`) };
  step("the selected words' own change during a drag shows the new words and copies only what is in them", facts,
    facts.newShown && heldShown.replace(/\s+/g, "").includes(heldCopied.replace(/\s+/g, "")));
  // A click still folds a block after a selection and a read.
  await select();
  await brief(page);
  await page.waitForTimeout(800);
  const title = page.locator('[data-request-block="82"] .request-block-title');
  const was = await title.getAttribute("aria-expanded");
  await title.click();
  await page.waitForTimeout(500);
  facts = { was, now: await title.getAttribute("aria-expanded") };
  step("a click on a block's title still unfolds it after a selection and a read", facts, facts.was !== facts.now);
  // Typing in a follow-up keeps its words and focus through reads.
  const follow = page.locator('[data-request-block="81"] .request-block-follow');
  if (await follow.count()) {
    await follow.click();
    await page.waitForTimeout(600);
    const typed = await page.evaluate(() => {
      const el = document.activeElement;
      return el && (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "INPUT") ? el.className.toString().slice(0, 60) || el.tagName : null;
    });
    if (typed) {
      await page.keyboard.type("先写一半");
      await brief(page);
      await page.waitForTimeout(1200);
      await page.keyboard.type("再写一半");
      const value = await page.evaluate(() => {
        const el = document.activeElement;
        return el.isContentEditable ? el.innerText : el.value;
      });
      facts = { field: typed, value: value.trim() };
      step("typing in a follow-up keeps its words and its focus through a read", facts, value.includes("先写一半再写一半"));
      // Nothing is left as a draft.
      await page.keyboard.press("Control+A");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Escape");
    } else step("typing in a follow-up keeps its words and its focus through a read", { field: null }, false);
  } else step("typing in a follow-up keeps its words and its focus through a read", { follow: 0 }, false);
  // While the button is down the page holds the words under it (selection-hold.ts) against the page's own changes
  // only: a wheel scroll stands, leaving the window ends the hold, and released the browser's anchoring is back.
  await unfold(81, "cards")(page);
  await clear(page);
  await reveal(page, card.scope, card.from);
  const spot = await points(page, card.scope, card.from, card.to);
  const view = page.locator(".home-view");
  await page.mouse.move(spot.a.x, spot.a.y);
  await page.mouse.down();
  await page.mouse.move((spot.a.x + spot.b.x) / 2, (spot.a.y + spot.b.y) / 2, { steps: 6 });
  const holding = () => page.evaluate(() => !!document.querySelector(".home-view.is-holding-selection"));
  const pressed = await holding();
  const top = await view.evaluate((el) => el.scrollTop);
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(500);
  const wheeled = Math.round((await view.evaluate((el) => el.scrollTop)) - top);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  const blurred = await holding();
  await page.mouse.up();
  facts = { pressed, wheeled, blurred, released: await holding(), anchoring: await view.evaluate((el) => getComputedStyle(el).overflowAnchor) };
  step("a drag holds the page while pressed; a wheel scroll stands, leaving the window ends it, released the anchoring is back", facts,
    pressed && wheeled > 40 && !blurred && !facts.released && facts.anchoring === "auto");
  // Switching to another project and back shows each one's own words.
  await toProject("p-lab")(page);
  const lab = await page.locator(".home-view").evaluate((el) => el.innerText.includes("【实验甲】"));
  await toProject("p-dev")(page);
  const dev = await said(81);
  facts = { lab, dev: dev.includes("旧版的高负载") };
  step("switching projects shows each project's own words", facts, lab && facts.dev);
}
