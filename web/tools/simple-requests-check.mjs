// R-124 in Chromium, the real built page with every API answered here (no Core, no daily data), synthetic records only,
// shaped as Core's request view gives them (state "done" with `autoClosed {at, kind, task?, setting?}`, and without it
// from an older Core). At 1360 and 390 px, Chinese and English:
//  - the whole of Home: the project's card counts what its page counts (R-115), Needs you lists only what is the user's
//    (Core's list), none of the requests closed on their own;
//  - the project's page: a question answered as one, and the one setting asked for, closed on their own, said so with
//    when Core closed them, never "Confirmed by you", in Done, nothing to confirm; confirmed in an earlier round and
//    then a question answered as one, the same; the user's own confirmation, on this Core and an older one, as before;
//    the same short answer still waiting for Confirm done (a setting Core did not take), an older Core's answered one,
//    a follow-up that became work and an open Ask, as before;
//  - each short answer once in its request's first look, the conversation keeping it; no sideways scroll;
//  - one closed on its own followed up from its card's Follow up, pressed, cancelled, asked over a draft of the user's
//    own and kept, then written and sent to its own request (a stub here, nothing else sent): in progress again, the
//    closed mark gone; answered again as a question only, closed on its own again at that answer's time; Home as before.
// Screenshots and a JSON report go to YUZUNO_BROWSER_OUTPUT. EXPECT=red records the run without failing it.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/simple-requests-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { launchBrowser } from "./browser-engine.mjs";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const RED = process.env.EXPECT === "red";
const HOST = "localhost:47399";
const PROJECT = "p-next";
const NOW = Date.now();
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const report = { task: "YN-295", request: "R-124", fixture: "synthetic", expect: RED ? "red" : "green", runs: [], failures: [], unexpected: [], errors: [], posts: [],
  replies: [] };
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

// ---- Synthetic records ----
const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 4, reviewedSeq: 4, goal: "", connectionState: "connected", status: "idle", cwd: "/w/next", projectId: PROJECT,
};
const agents = [{ ...base, id: "lead", name: "Dev Lead", kind: "lead" }];
const lead = { agentId: "lead", name: "Dev Lead", state: "active" };
const desk = { agentId: "lead", name: "Dev Lead" };
let ids = 1240;
const body = (text) => ({ root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["a"] }, a: { type: "Markdown", props: { text } } } });
const section = (key, kind, title, minutes, extra = {}) => ({
  id: ids++, key, kind, title, version: 1, owner: lead, author: desk, authorKnown: true, updatedAt: at(minutes), updatedTurnId: "t",
  body: body(`${title}。`), attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const bind = (task, status, responsible = null, extra = {}) => ({ task: { id: task, title: task, status, archived: false }, responsible, ...extra });
const answerRoute = (n, minutes) => ({ kind: "answer", index: 0, request: n, at: at(minutes), state: "done", why: "一句话能答", by: desk, to: null,
  task: null, cardKey: null, sectionId: null });
const cardRoute = (n, minutes, s, task) => ({ kind: "card", index: 0, request: n, at: at(minutes), state: "done", why: "我来处理", by: desk, to: desk,
  task, cardKey: s.key, sectionId: s.id, title: s.title });
const followUp = (n, minutes, text) => ({ n, text, textBlocks: null, images: [], files: [], at: at(minutes), messageId: `f-${n}-${minutes}`,
  deliveredTo: [{ agentId: "lead", delivery: "accepted", name: "Dev Lead" }] });
function request(n, title, text, minutes, state, cards, extra = {}) {
  return {
    id: `req-${n}`, n, text, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "lead",
    messageId: `m${n}`, delivery: "accepted", replies: [], notes: [], routes: [], cards, state,
    progress: { cards: cards.length, ended: cards.filter((c) => c.task.status === "done").length }, lines: [], confirmedAt: null, autoClosed: null,
    ...extra,
  };
}
const asked = (n, title, text, minutes, state, note, extra = {}) =>
  request(n, title, text, minutes, state, [], { notes: [{ n: 1, note, by: desk, at: at(minutes - 2) }], routes: [answerRoute(n, minutes - 2)], ...extra });
/** A card the front desk routed to itself, which delivered one short answer and ended. */
function settingCard(key, task, title, answer, progress) {
  const s = section(key, "status", title, 60, { status: { asOf: at(60), validFor: 3600, stale: false }, card: bind(task, "done", null, { placeholder: true }) });
  const routed = {
    sectionId: s.id, key: s.key, title: s.title, live: true, responsible: null,
    task: { id: task, status: "done", archived: false, ...(progress ? { progress, progressAt: at(15), progressBy: { ...desk, kind: "lead" } } : {}) },
    result: { id: `res-${task}`, status: "done", reportedAt: at(20), reportedBy: { ...desk, kind: "lead" } },
    deliverables: { resultId: `res-${task}`, reportedAt: at(20), reportedBy: { ...desk, kind: "lead" },
      items: [{ kind: "answer", title: "已设置", note: null, text: answer, since: at(20) }] },
    prs: { items: [] },
  };
  return { section: s, routed, line: { kind: "done", task, status: "done", at: at(20), cardSectionId: s.id, title: s.title } };
}

const ANSWERS = {
  41: "在 设置 → 导出，文件按日期命名。",
  42: "design 模板以后新派发的执行者推理强度用 high，已有执行者不变。",
  43: "LA 以后新派发的执行者默认用 Auto，已有执行者不变。",
  44: "按日期命名，例如 2026-12-24.csv。",
  45: "大约十分钟。",
  46: "包括单元测试和浏览器检查。",
  47: "桌面版和手机版都有。",
  48: "CSV 和 Excel 都支持。",
  49: "design 模板以后新派发的执行者用 fast 档。",
};

function fixtures() {
  ids = 1240;
  const s42 = settingCard("yn-12", "YN-12", "design 模板推理强度改为 high", ANSWERS[42], ANSWERS[42]);
  const s43 = settingCard("yn-13", "YN-13", "LA 新执行者默认用 Auto", ANSWERS[43], ANSWERS[43]);
  const s49 = settingCard("yn-15", "YN-15", "design 模板改用 fast 档", ANSWERS[49], null);
  const c48 = section("yn-14", "status", "正在把导出的默认格式改为 Excel", 5, { status: { asOf: at(5), validFor: 3600, stale: false },
    card: bind("YN-14", "doing", { agentId: "lead", name: "Dev Lead", kind: "lead", state: "active" }) });
  const c50 = section("yn-16", "status", "日期筛选的两种放法已画好", 25, { status: { asOf: at(25), validFor: 3600, stale: false },
    card: bind("YN-16", "doing", { agentId: "lead", name: "Dev Lead", kind: "lead", state: "active" }) });
  const ask50 = section("yn-16/where", "ask", "日期筛选放在哪里？", 24, {
    ask: { question: "日期筛选放在列表上方还是侧栏？", reply: { options: [{ id: "top", label: "列表上方" }, { id: "side", label: "侧栏" }], freeText: true }, state: "open" },
    card: bind("YN-16", "doing", { agentId: "lead", name: "Dev Lead", kind: "lead", state: "active" }),
  });
  const routedLive = (s, task) => ({ sectionId: s.id, key: s.key, title: s.title, live: true, task: { id: task, status: "doing", archived: false },
    responsible: { agentId: "lead", name: "Dev Lead", kind: "lead", state: "active" }, result: null, deliverables: null, prs: { items: [] } });
  const older = (r) => {
    // An older Core: no autoClosed field at all.
    const { autoClosed: _, ...rest } = r;
    return rest;
  };
  const requests = [
    // A question answered as one, closed on its own.
    asked(41, "导出文件的位置", "导出的文件在哪里？", 40, "done", ANSWERS[41], { autoClosed: { at: at(38), kind: "answer" }, deliveredAt: at(38) }),
    // The one setting asked for, saved and read back: closed on its own.
    request(42, "design 模板推理强度改为 high", "以后 design 模板的新执行者推理强度用 high", 70, "done", [s42.routed], {
      notes: [{ n: 1, note: "我来改 design 模板。", by: desk, at: at(68) }], routes: [cardRoute(42, 68, s42.section, "YN-12")], lines: [s42.line],
      deliveredAt: at(20), autoClosed: { at: at(20), kind: "setting", task: "YN-12", setting: { kind: "executorTemplate", version: 33, template: "design" } },
    }),
    // The same short answer Core did not close (a new template and a handover change in one Turn): yours to confirm.
    request(43, "LA 新执行者默认用 Auto", "以后 LA 新执行者默认用 Auto", 70, "ended", [s43.routed], {
      notes: [{ n: 1, note: "我来改 LA 的模板和交接。", by: desk, at: at(68) }], routes: [cardRoute(43, 68, s43.section, "YN-13")], lines: [s43.line],
      deliveredAt: at(20),
    }),
    // Confirmed by the user in an earlier round, then a question answered as one: closed on its own now.
    asked(44, "导出按钮的位置", "导出按钮在哪？", 400, "done", "在列表右上角。", {
      replies: [followUp(1, 100, "文件名是什么格式？")],
      notes: [{ n: 1, note: "在列表右上角。", by: desk, at: at(398) }, { n: 2, note: ANSWERS[44], by: desk, at: at(90), replyTo: [1], answerOnly: true }],
      confirmedAt: at(250), deliveredAt: at(90), autoClosed: { at: at(90), kind: "answer" },
    }),
    // The user's own confirmation, on this Core.
    asked(45, "构建时长", "构建要多久？", 30, "done", ANSWERS[45], { confirmedAt: at(10), deliveredAt: at(28) }),
    // An older Core: answered, waiting for the user; and done, the user's confirmation.
    older(asked(46, "测试范围", "测试包括在内吗？", 30, "answered", ANSWERS[46], { deliveredAt: at(28) })),
    older(asked(47, "两端是否都有", "桌面和手机两边都有吗？", 600, "done", ANSWERS[47], { confirmedAt: at(500) })),
    // Answered, then a follow-up asking for work: on a card now, in progress.
    asked(48, "导出格式", "导出支持哪些格式？", 300, "doing", ANSWERS[48], {
      cards: [routedLive(c48, "YN-14")], replies: [followUp(1, 60, "把默认改成 Excel")],
      routes: [answerRoute(48, 298), { ...cardRoute(48, 58, c48, "YN-14"), index: 1 }], progress: { cards: 1, ended: 0 },
    }),
    // A setting Core did not take (its check failed): the same short answer, yours to confirm.
    request(49, "design 模板改用 fast 档", "以后 design 模板用 fast 档", 70, "ended", [s49.routed], {
      notes: [{ n: 1, note: "我来改。", by: desk, at: at(68) }], routes: [cardRoute(49, 68, s49.section, "YN-15")], lines: [s49.line], deliveredAt: at(20),
    }),
    // An open Ask: yours to decide.
    request(50, "导出页加日期筛选", "导出页加一个日期筛选", 30, "doing", [routedLive(c50, "YN-16")], {
      notes: [{ n: 1, note: "先画两种放法。", by: desk, at: at(29) }], routes: [cardRoute(50, 29, c50, "YN-16")],
      lines: [{ kind: "ask", sectionId: ask50.id, key: ask50.key, title: ask50.title, state: "open", at: at(24), task: "YN-16", cardSectionId: c50.id }],
    }),
  ];
  return { requests, sections: [s42.section, s43.section, s49.section, c48, c50, ask50] };
}

/** The whole of Home as Core gives it: Needs you lists what is the user's (acceptance.rs), never one closed on its own. */
function home(d) {
  const accept = d.requests.filter((r) => r.state === "ended" || r.state === "answered");
  const needsYou = [
    ...accept.map((r) => ({ kind: "request", projectId: PROJECT, projectName: "yuzuno-next", agentId: "lead", agentName: "Dev Lead", n: r.n, title: r.title,
      result: r.cards.length ? { kind: "answer", task: r.cards[0].task.id, title: "已设置", text: ANSWERS[r.n] } : { kind: "note", text: ANSWERS[r.n] },
      deliveredAt: r.deliveredAt ?? null, since: r.deliveredAt ?? r.createdAt })),
    ...d.sections.filter((s) => s.ask?.state === "open").map((s) => ({ kind: "ask", projectId: PROJECT, agentId: "lead", agentName: "Dev Lead",
      sectionKey: s.key, title: s.title, since: s.updatedAt })),
  ];
  return {
    generatedAt: at(0), order: [PROJECT], needsYou,
    projects: [{ project: { id: PROJECT, name: "yuzuno-next" }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
      contentEditors: { version: 1, editorAgentIds: ["lead"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
      brief: { version: 9, history: [], sections: d.sections } }],
  };
}

// ---- What each run should show (green) ----
const words = {
  en: { closed: "Closed on its own", confirmed: "Confirmed by you", confirm: "Confirm done" },
  "zh-Hans": { closed: "已自动结束", confirmed: "你已确认", confirm: "确认完成" },
};
const expected = {
  groups: { 41: "done", 42: "done", 43: "needs", 44: "done", 45: "done", 46: "needs", 47: "done", 48: "doing", 49: "needs", 50: "needs" },
  settle: { 41: "closed", 42: "closed", 44: "closed", 45: "confirmed", 47: "confirmed" },
  confirm: [43, 46, 49],
  needsYou: [`request:${PROJECT}:43`, `request:${PROJECT}:46`, `request:${PROJECT}:49`, `ask:${PROJECT}:yn-16/where`],
};

const browser = await launchBrowser();
const runs = [
  { name: "zh-1360", viewport: { width: 1360, height: 900 }, language: "zh-Hans" },
  { name: "en-1360", viewport: { width: 1360, height: 900 }, language: "en" },
  { name: "zh-390", viewport: { width: 390, height: 844 }, language: "zh-Hans", phone: true },
  { name: "en-390", viewport: { width: 390, height: 844 }, language: "en", phone: true },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "simple-requests-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
const checks = report.runs.reduce((n, run) => n + run.checks.length, 0);
console.log(`simple-requests-check: ${report.runs.length} runs, ${checks} checks passed, ${report.failures.length} failed`);
if (!RED) {
  assert.deepEqual(report.failures, [], "every check");
  assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
  assert.deepEqual(report.errors, [], "no page errors");
  assert.deepEqual(report.posts, [], "nothing sent");
}

async function check(run) {
  const result = { run: run.name, checks: [], facts: {}, shots: [] };
  report.runs.push(result);
  const expect = (name, fn) => {
    try {
      fn();
      result.checks.push(name);
      console.log(`PASS [${run.name}] ${name}`);
    } catch (error) {
      report.failures.push({ run: run.name, name, error: error.message.split("\n").slice(0, 6).join("\n") });
      console.log(`FAIL [${run.name}] ${name}: ${error.message.split("\n")[0]}`);
    }
  };
  const w = words[run.language];
  const d = fixtures();
  const put = (n, change) => {
    const i = d.requests.findIndex((r) => r.n === n);
    d.requests[i] = change(d.requests[i]);
    return d.requests[i];
  };
  // As Core shows a request once a follow-up to it is kept (progress.rs `settle`): with no card its answer taken back,
  // waiting; with its cards ended, ended, the follow-up waiting for a reply. Closed on its own no longer (closing.rs
  // reads it again on every read).
  const reopen = (n, reply) => put(n, (was) => ({ ...was, replies: [...was.replies, reply], state: was.cards.length ? "ended" : "waiting", autoClosed: null }));
  // The front desk's reply to follow-up #m answered as a question only: Core closes it on its own again, at that reply.
  const answerOnly = (n, m, note) => {
    const now = new Date().toISOString();
    return put(n, (was) => ({ ...was, state: "done", deliveredAt: now, autoClosed: { at: now, kind: "answer" },
      notes: [...was.notes, { n: was.notes.length + 1, note, by: desk, at: now, replyTo: [m], answerOnly: true }] }));
  };
  const context = await browser.newContext({
    viewport: run.viewport, locale: run.language === "en" ? "en-US" : "zh-CN", timezoneId: "UTC", reducedMotion: "reduce", colorScheme: "light",
    ...(run.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top || location.protocol === "about:") return;
    // Core's live events, said here only when the check says Core would (a follow-up kept, a reply written).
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
    window.__emit = (event) => { for (const source of window.__sources) if (source.readyState !== 2) source.onmessage?.({ data: JSON.stringify(event), lastEventId: "" }); };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, run.language);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-124" }, agents, runtime: { connected: true }, defaultCwd: "/w",
      projects: [{ id: PROJECT, name: "yuzuno-next", defaultDirs: {}, createdAt: "", updatedAt: "" }] } });
    if (path === "/api/home") return route.fulfill({ json: home(d) });
    if (path === `/api/projects/${PROJECT}/front-desk`) return route.fulfill({ json: { version: 1, agentId: "lead", effectiveAgentId: "lead" } });
    if (path === `/api/projects/${PROJECT}/requests` && method === "GET") return route.fulfill({ json: { requests: d.requests, hasMore: false, kept: [] } });
    if (/^\/api\/projects\/[^/]+\/requests\/\d+\/updates$/.test(path)) return route.fulfill({ json: { items: [], more: [] } });
    if (method !== "GET") {
      if (/\/brief\/(seen|opened)$/.test(path)) return route.fulfill({ json: { ok: true, recorded: true } });
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
      if (path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
      // The follow-up this check sends on purpose, to this stub only: Core keeps it on the request it names and, as for
      // any follow-up after the work ended, takes the answer back (progress.rs `answered`: a reply newer than the note).
      const follow = method === "POST" && path.match(new RegExp(`^/api/projects/${PROJECT}/requests/(\\d+)/replies$`));
      if (follow) {
        const sent = JSON.parse(request.postData() || "{}");
        report.replies.push({ run: run.name, path, text: sent.text });
        const n = Number(follow[1]);
        const was = d.requests.find((r) => r.n === n);
        if (!was) return route.fulfill({ status: 404, json: { error: "request_not_found" } });
        let reply = was.replies.find((r) => r.messageId === sent.clientMessageId);
        if (!reply) {
          reply = { n: was.replies.length + 1, text: sent.text, textBlocks: null, images: [], files: [], at: new Date().toISOString(),
            messageId: sent.clientMessageId, deliveredTo: [{ agentId: "lead", delivery: "accepted", name: "Dev Lead" }] };
          reopen(n, reply);
        }
        return route.fulfill({ json: { reply: { n: reply.n }, receipts: [{ agentId: "lead", status: "accepted", clientMessageId: sent.clientMessageId }] } });
      }
      report.posts.push({ run: run.name, method, path });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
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
  const shot = async (name, locator) => {
    const file = `${run.name}-${name}.png`;
    try {
      await (locator ?? page).screenshot({ path: join(output, file) });
      result.shots.push(file);
    } catch (error) {
      report.failures.push({ run: run.name, name: `shot ${name}`, error: error.message.split("\n")[0] });
    }
  };
  try {
    // ---- The whole of Home ----
    await page.goto(`http://${HOST}/#/home?w=ws-124`);
    await page.locator(`[data-project-row="${PROJECT}"] .project-list-card[data-summary]`).waitFor({ timeout: 15_000 });
    await page.waitForFunction((id) => document.querySelector(`[data-project-row="${id}"] .project-list-card`)?.dataset.summary === "open", PROJECT,
      { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(300);
    const whole = await page.evaluate((id) => ({
      card: document.querySelector(`[data-project-row="${id}"] .project-list-card`)?.textContent.replace(/\s+/g, " ").trim() ?? "",
      summary: document.querySelector(`[data-project-row="${id}"] .project-list-card`)?.dataset.summary ?? null,
      needs: [...new Set([...document.querySelectorAll(".home-needs-you [data-needs-you]")].map((el) => el.dataset.needsYou))],
      needsText: document.querySelector(".home-needs-you")?.textContent.replace(/\s+/g, " ").trim() ?? "",
    }), PROJECT);
    result.facts.home = whole;
    expect("the whole of Home: the project's card counts 4 need you and 1 in progress (R-115)", () => {
      const n = (re) => Number(whole.card.match(re)?.[1] ?? NaN);
      assert.equal(whole.summary, "open");
      if (run.language === "en") assert.deepEqual([n(/(\d+) open/), n(/(\d+) need you/), n(/(\d+) in progress/)], [5, 4, 1], whole.card);
      else assert.deepEqual([n(/(\d+) 项未完成/), n(/(\d+) 等你/), n(/(\d+) 进行中/)], [5, 4, 1], whole.card);
    });
    expect("Needs you lists only what is the user's: R-43, R-46, R-49 and R-50's Ask", () => {
      assert.deepEqual([...whole.needs].sort(), [...expected.needsYou].sort());
      for (const n of [41, 42, 44]) assert.ok(!whole.needsText.includes(ANSWERS[n]), `R-${n}'s answer not in Needs you`);
    });
    await shot("home");

    // ---- The project's page ----
    await page.goto(`http://${HOST}/#/home?w=ws-124&p=${PROJECT}`);
    await page.locator(`[data-project-home="${PROJECT}"]`).waitFor({ timeout: 15_000 });
    await page.locator('[data-request-block="41"]').waitFor({ state: "attached", timeout: 15_000 });
    // Done is folded until opened, as a reader would.
    await page.evaluate(() => {
      for (const group of document.querySelectorAll("details.request-group:not([open])")) {
        group.open = true;
        group.dispatchEvent(new Event("toggle"));
      }
    });
    await page.waitForTimeout(300);
    const read = await page.evaluate((answers) => {
      const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? "";
      const out = {};
      for (const el of document.querySelectorAll("[data-request-block]")) {
        const n = Number(el.dataset.requestBlock);
        const look = el.querySelector(".request-look");
        const settle = el.querySelector(".request-block-settle");
        const time = el.querySelector(".request-block-fact-meta time");
        out[n] = {
          group: el.closest(".request-group")?.dataset.group ?? el.dataset.group ?? null,
          fact: text(el.querySelector(".request-block-fact-line")),
          meta: text(el.querySelector(".request-block-fact-meta")),
          settle: settle?.dataset.confirmation ?? null,
          settleText: text(settle),
          settleAt: time?.getAttribute("datetime") ?? null,
          actions: [...el.querySelectorAll(".request-block-action")].map((b) => b.dataset.action),
          look: text(look),
          answerTimes: answers[n] ? text(look).split(answers[n]).length - 1 : null,
          wide: el.scrollWidth > el.clientWidth + 1,
        };
      }
      const view = document.querySelector(".home-view");
      return { blocks: out, sideways: (view && view.scrollWidth > view.clientWidth + 1) || document.documentElement.scrollWidth > innerWidth + 1 };
    }, ANSWERS);
    result.facts.blocks = read.blocks;
    const b = read.blocks;
    const req = (n) => d.requests.find((r) => r.n === n);
    expect("each request in its group: closed on its own in Done, the user's to accept or decide in Needs you", () => {
      assert.deepEqual(Object.fromEntries(Object.entries(b).map(([n, one]) => [n, one.group])), Object.fromEntries(Object.entries(expected.groups).map(([n, g]) => [n, g])));
    });
    expect("closed on its own: said so with Core's time, never as the user's confirmation, nothing to confirm", () => {
      for (const n of [41, 42, 44]) {
        assert.equal(b[n].settle, "closed", `R-${n} ${b[n].meta}`);
        assert.equal(b[n].settleText, w.closed, `R-${n}`);
        assert.equal(b[n].settleAt, req(n).autoClosed.at, `R-${n}: when Core closed it`);
        assert.ok(!b[n].look.includes(w.confirmed), `R-${n}: never "${w.confirmed}"`);
        assert.deepEqual(b[n].actions, [], `R-${n}: nothing to confirm`);
      }
      assert.notEqual(b[44].settleAt, req(44).confirmedAt, "R-44: never the earlier round's confirmation");
    });
    expect("the user's own confirmation, on this Core and an older one: confirmed by you, when they confirmed it", () => {
      for (const n of [45, 47]) {
        assert.equal(b[n].settle, "confirmed", `R-${n}`);
        assert.equal(b[n].settleText, w.confirmed, `R-${n}`);
        assert.equal(b[n].settleAt, req(n).confirmedAt, `R-${n}`);
      }
    });
    expect("a question answered with no card and done keeps the project's answer as its line, never an empty task ended", () => {
      for (const n of [41, 45, 47]) assert.ok(b[n].fact.includes(ANSWERS[n]), `R-${n}: ${b[n].fact}`);
      for (const n of [41, 45, 47]) assert.doesNotMatch(b[n].fact, /^ ?(ended|已结束)|nothing to open|没有可打开/, `R-${n}`);
    });
    expect("the same short answer Core did not close, an older Core's answered one, a setting not taken: Confirm done", () => {
      for (const n of expected.confirm) assert.ok(b[n].actions.includes("confirm"), `R-${n}: ${JSON.stringify(b[n].actions)}`);
      assert.equal(b[48].settle, null, "R-48 in progress: nothing settled");
    });
    expect("each short answer once in its request's first look, closed on its own or not", () => {
      for (const n of [41, 42, 43, 44, 45, 46, 47, 49]) assert.equal(b[n].answerTimes, 1, `R-${n}: ${b[n].look}`);
    });
    expect("nothing wider than the window", () => {
      assert.equal(read.sideways, false);
      for (const [n, one] of Object.entries(b)) assert.equal(one.wide, false, `R-${n}`);
    });
    for (const n of [41, 42, 43, 44, 45]) await shot(`r${n}`, page.locator(`[data-request-block="${n}"]`));
    // Its conversation keeps the answer (the result stays in the request's history).
    const thread = page.locator('[data-request-block="41"] .request-block-more[data-view="thread"]');
    await thread.click();
    await page.locator('[data-request-block="41"] .request-block-body').waitFor({ timeout: 5000 }).catch(() => {});
    const history = await page.locator('[data-request-block="41"]').evaluate((el) => el.querySelector(".request-block-body")?.textContent ?? "");
    expect("the conversation keeps the answer of one closed on its own", () => assert.ok(history.includes(ANSWERS[41]), history.slice(0, 200)));
    await shot("r41-thread", page.locator('[data-request-block="41"]'));
    if (!run.phone) {
      // Why it closed on its own, in its mark's tip.
      const mark = page.locator('[data-request-block="42"] .request-block-settle');
      if (await mark.count()) {
        await mark.hover();
        const tip = page.locator(".tip").last();
        await tip.waitFor({ timeout: 3000 }).catch(() => {});
        const said = (await tip.textContent().catch(() => "")) ?? "";
        result.facts.tip42 = said;
        expect("the closed mark's tip says why, naming the setting's task, and that a follow-up reopens it", () => {
          assert.match(said, run.language === "en" ? /YN-12 saved the setting you asked for.*A follow-up reopens it/ : /YN-12 已保存你要的这项设置.*追问会重新打开/);
        });
        await shot("r42-tip");
        await page.mouse.move(0, 0);
      } else {
        report.failures.push({ run: run.name, name: "the closed mark's tip", error: "no settle mark on R-42" });
      }
    }
    await followThrough();
  } finally {
    await context.close();
  }

  // ---- Following up one closed on its own (R-124: its result stays in its history, followed up whenever) ----
  async function followThrough() {
    const tap = (locator) => (run.phone ? locator.tap() : locator.click());
    const block = (n) => page.locator(`[data-request-block="${n}"]`);
    const foot = (n) => block(n).locator(".request-block-foot .request-block-follow");
    const form = page.locator("form.project-talk-compose").first();
    const field = form.locator("[data-composer-input]");
    const quoting = form.locator(".project-talk-quoting");
    const offer = form.locator(".project-talk-offer");
    // The composer's words, a line a line (CodeMirror's); an empty one shows its placeholder in the line, which is no word.
    const composed = () => field.evaluate((el) => [...el.querySelectorAll(".cm-line")].map((line) => (line.querySelector(".cm-placeholder") ? "" : line.textContent)).join("\n"));
    const written = (text) => page.waitForFunction((text) => {
      const el = document.querySelector("form.project-talk-compose [data-composer-input]");
      return el && [...el.querySelectorAll(".cm-line")].map((line) => (line.querySelector(".cm-placeholder") ? "" : line.textContent)).join("\n") === text;
    }, text, { timeout: 10_000 });
    const draft = () => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem("yuzuno.project-talk-drafts.v1") || "{}"))[0] ?? null);
    const sent = () => report.replies.filter((r) => r.run === run.name);
    const until = async (done, what, timeout = 10_000) => {
      for (const end = Date.now() + timeout; !done(); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, `waited for ${what}`);
    };
    const expandAll = () => page.evaluate(() => {
      for (const group of document.querySelectorAll("details.request-group:not([open])")) {
        group.open = true;
        group.dispatchEvent(new Event("toggle"));
      }
    });
    const state = (n) => block(n).evaluate((el) => ({
      group: el.closest(".request-group")?.dataset.group ?? el.dataset.group ?? null,
      settle: el.querySelector(".request-block-settle")?.dataset.confirmation ?? null,
      settleAt: el.querySelector(".request-block-fact-meta time")?.getAttribute("datetime") ?? null,
      actions: [...el.querySelectorAll(".request-block-action")].map((b) => b.dataset.action),
      follow: !!el.querySelector(".request-block-foot .request-block-follow"),
      look: el.querySelector(".request-look")?.textContent.replace(/\s+/g, " ").trim() ?? "",
    }));
    const live = () => page.evaluate((id) => window.__emit({ type: "workspace.changed", scope: "requests", projectId: id }), PROJECT);
    const en = run.language === "en";
    const title = d.requests.find((r) => r.n === 41).title;
    const ASK = en ? "Can the exports go into a folder per project?" : "导出的文件能按项目分文件夹吗？";
    const OWN = en ? "Also, an import would help" : "另外想加一个导入功能";
    const ANSWER = en ? "Yes: turn on Folder per project in Settings → Export." : "可以：在 设置 → 导出 打开「按项目分文件夹」。";

    const ways = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-request-block]")].map((el) => [el.dataset.requestBlock, {
      foot: !!el.querySelector(".request-block-foot .request-block-follow"),
      text: el.querySelector(".request-block-foot .request-block-follow")?.textContent.trim() ?? null,
      actions: [...el.querySelectorAll(".request-block-action")].map((b) => b.dataset.action),
    }])));
    result.facts.ways = ways;
    expect("closed on its own: the foot's Follow up, no Confirm done; the user's own, an older Core's and the ones to confirm as before", () => {
      for (const n of [41, 42, 44]) {
        assert.equal(ways[n].text, en ? "↩ Follow up" : "↩ 追问", `R-${n}`);
        assert.deepEqual(ways[n].actions, [], `R-${n}: nothing to confirm`);
      }
      for (const n of [45, 47]) assert.equal(ways[n].foot, false, `R-${n}`);
      for (const n of expected.confirm) {
        assert.equal(ways[n].foot, false, `R-${n}`);
        assert.deepEqual(ways[n].actions, ["confirm", "follow"], `R-${n}`);
      }
    });
    if (!ways[41]?.foot) {
      report.failures.push({ run: run.name, name: "following up one closed on its own", error: "no Follow up on R-41's card" });
      return;
    }
    try {
      // 1. Pressed: the composer follows R-41 up, by its number and title; nothing sent, R-41 as it was.
      const before = await state(41);
      await foot(41).scrollIntoViewIfNeeded();
      await tap(foot(41));
      await quoting.waitFor({ timeout: 5_000 });
      const pressed = { quoting: (await quoting.locator("span").first().textContent())?.trim(), draft: await draft(), state: await state(41), sent: sent().length };
      result.facts.pressed = pressed;
      expect("Follow up pressed: the composer follows R-41 up by its number and title; nothing sent, R-41 as it was", () => {
        assert.equal(pressed.quoting, en ? `Follow-up to R-41 “${title}”` : `补充 R-41「${title}」`);
        assert.equal(pressed.draft?.quote, 41);
        assert.equal(pressed.sent, 0);
        assert.deepEqual(pressed.state, before);
      });
      await shot("r41-follow-open");
      // 2. Not a follow-up after all: nothing sent, R-41 as it was.
      await tap(quoting.locator("button"));
      await quoting.waitFor({ state: "detached", timeout: 5_000 });
      const cancelled = { draft: await draft(), state: await state(41), sent: sent().length };
      expect("cancelled: no longer a follow-up, nothing sent, R-41 as it was", () => {
        assert.equal(cancelled.draft?.quote ?? null, null);
        assert.equal(cancelled.sent, 0);
        assert.deepEqual(cancelled.state, before);
      });
      // 3. The draft holds words of a new request: R-42's Follow up asks first; kept, nothing changes.
      const before42 = await state(42);
      await field.click();
      await page.keyboard.type(OWN);
      await written(OWN);
      await foot(42).scrollIntoViewIfNeeded();
      await tap(foot(42));
      await offer.waitFor({ timeout: 5_000 });
      const asked = { held: await offer.getAttribute("data-held"), text: await composed(), quoting: await quoting.count(), sent: sent().length };
      result.facts.asked = asked;
      expect("over a draft of the user's own, R-42's Follow up asks first and changes nothing", () => {
        assert.deepEqual(asked, { held: "new", text: OWN, quoting: 0, sent: 0 });
      });
      await offer.scrollIntoViewIfNeeded();
      await shot("r42-follow-asked");
      await tap(offer.locator('[data-offer="keep"]'));
      await offer.waitFor({ state: "detached", timeout: 5_000 });
      const kept = { text: await composed(), draft: await draft(), state: await state(42), sent: sent().length };
      expect("kept: the user's words as they were, a new request still, R-42 as it was, nothing sent", () => {
        assert.equal(kept.text, OWN);
        assert.equal(kept.draft?.quote ?? null, null);
        assert.equal(kept.sent, 0);
        assert.deepEqual(kept.state, before42);
      });
      await field.click();
      await page.keyboard.press("Control+a");
      await page.keyboard.press("Backspace");
      await written("");
      // 4. Followed up and sent: to R-41 by its own number, its words.
      await foot(41).scrollIntoViewIfNeeded();
      await tap(foot(41));
      await quoting.waitFor({ timeout: 5_000 });
      await field.click();
      await page.keyboard.type(ASK);
      await written(ASK);
      await shot("r41-follow-written");
      await tap(form.locator(".project-talk-send"));
      await until(() => sent().length > 0, "the follow-up sent");
      await page.waitForFunction(() => document.querySelector("form.project-talk-compose")?.dataset.state !== "sending", null, { timeout: 10_000 });
      // As Core says once it keeps a follow-up.
      await live();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-request-block="41"]');
        return el && !el.querySelector('.request-block-settle[data-confirmation="closed"]') && el.closest(".request-group")?.dataset.group === "doing";
      }, null, { timeout: 10_000 }).catch(() => {});
      await expandAll();
      const reopened = { state: await state(41), sent: sent().map((r) => [r.path, r.text]),
        blocks: await page.locator("[data-request-block]").evaluateAll((all) => all.map((el) => Number(el.dataset.requestBlock)).sort((a, b) => a - b)) };
      result.facts.reopened = reopened;
      expect("sent: one follow-up to R-41's own address with its words; R-41 in progress again, the earlier round's closed mark gone, no new request", () => {
        assert.deepEqual(reopened.sent, [[`/api/projects/${PROJECT}/requests/41/replies`, ASK]]);
        assert.equal(reopened.state.group, "doing");
        assert.equal(reopened.state.settle, null);
        assert.deepEqual(reopened.state.actions.filter((a) => a === "confirm"), []);
        assert.ok(reopened.state.look.includes(ASK), reopened.state.look);
        assert.deepEqual(reopened.blocks, [41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
      });
      await block(41).scrollIntoViewIfNeeded();
      await shot("r41-followed", block(41));
      // 5. The front desk answers it as a question only: Core closes it on its own again, at that answer.
      const again = answerOnly(41, 1, ANSWER);
      await live();
      await page.waitForFunction((at) => document.querySelector('[data-request-block="41"] .request-block-fact-meta time')?.getAttribute("datetime") === at,
        again.autoClosed.at, { timeout: 10_000 }).catch(() => {});
      await expandAll();
      const closed = await state(41);
      result.facts.closedAgain = closed;
      expect("answered again as a question: closed on its own again at that answer's time, not the first round's; its Follow up still there", () => {
        assert.equal(closed.group, "done");
        assert.equal(closed.settle, "closed");
        assert.equal(closed.settleAt, again.autoClosed.at);
        assert.notEqual(closed.settleAt, at(38));
        assert.deepEqual(closed.actions, []);
        assert.equal(closed.follow, true);
        assert.equal(closed.look.split(ANSWER).length - 1, 1, closed.look);
        assert.ok(closed.look.includes(ASK), "the follow-up stays");
      });
      await block(41).scrollIntoViewIfNeeded();
      await shot("r41-closed-again", block(41));
      expect("nothing else sent: no confirmation, no other request", () => {
        assert.deepEqual(report.posts.filter((p) => p.run === run.name), []);
        assert.equal(sent().length, 1);
      });
      // Whole Home again: R-41 neither in Needs you nor counted as the user's; the counts as before.
      await page.goto(`http://${HOST}/#/home?w=ws-124`);
      await page.locator(`[data-project-row="${PROJECT}"] .project-list-card[data-summary]`).waitFor({ timeout: 15_000 });
      await page.waitForTimeout(300);
      const after = await page.evaluate((id) => ({
        card: document.querySelector(`[data-project-row="${id}"] .project-list-card`)?.textContent.replace(/\s+/g, " ").trim() ?? "",
        needs: [...new Set([...document.querySelectorAll(".home-needs-you [data-needs-you]")].map((el) => el.dataset.needsYou))],
      }), PROJECT);
      result.facts.homeAfter = after;
      expect("the whole of Home after: the same counts and Needs you, R-41 in neither", () => {
        assert.equal(after.card, result.facts.home.card);
        assert.deepEqual([...after.needs].sort(), [...expected.needsYou].sort());
      });
    } catch (error) {
      report.failures.push({ run: run.name, name: "following up one closed on its own", error: error.message.split("\n").slice(0, 4).join("\n") });
      await shot("follow-failed");
    }
  }
}
