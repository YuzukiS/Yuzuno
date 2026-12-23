// R-112 M7 and M9 in Chromium against the production bundle, every API answered here (no Core, routing, key, account,
// approval or dispatch is touched):
//  - Settings → Executor templates: a template's page says what Core holds, what applies with routing, what is told;
//  - a task given to a new executor: the template's line, and one model designated for this dispatch (preferred or
//    required) sent with it; no control where none can be sent (a fixed template, routing off);
//  - a task's executor says what became of its designation: fell back and where, or stopped and why;
//  - Home: a lead's designation Ask shown whole, its two choices as Core takes them, words alone approving nothing,
//    an expired one not approvable, an approval and a decline each sent as their own id; one whose time runs out while
//    the page is open (the page's clock moved by Playwright) takes its approve back and sends none, the send reading
//    the clock itself; answered, its record says the choice by its id, as Core's real reply snapshot keeps the lead's
//    labels (here the wrong way round, and alike), with the user's words and what an edit after it means.
// In English on a desktop and in Chinese on a phone, each surface fitting its width. Screenshots and report.json go
// to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/executor-designation-check.mjs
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
const report = { task: "YN-294", checks: [], writes: [], unexpected: [], errors: [], console: [], unmodelled: {}, shots: [] };
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};
const HOST = "yuzuno-designation.test";
const now = Date.now();
const iso = (ms) => new Date(now + ms).toISOString();
const HOUR = 3_600_000;

// ---- Synthetic fixtures.
const you = { kind: "user", id: "user", name: "You" };
const base = { status: "idle", harness: "claude", cwd: "/fixture/app", model: "", projectId: "p1", createdAt: "", updatedAt: "",
  unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, goal: "", connectionState: "connected", closedAt: null };
const lead = { ...base, id: "lead", name: "Dev Lead", color: "sage" };
const agents = [lead];
const projects = [{ id: "p1", name: "Sample app", defaultDirs: { local: "/fixture/app" }, archivedAt: null, createdAt: "", updatedAt: "" }];
const levels = [
  { level: "read-only", label: "Read only", labelZh: "只读", codex: { permissionPreset: "read-only" }, claude: { permissionMode: "plan" }, opencode: null },
  { level: "ask", label: "Ask you first", labelZh: "先问你", codex: { permissionPreset: "ask" }, claude: { permissionMode: "default" }, opencode: null },
  { level: "auto", label: "Auto-approve", labelZh: "自动审批", codex: { permissionPreset: "auto" }, claude: { permissionMode: "auto" }, opencode: null },
  { level: "full", label: "Full access", labelZh: "完全放开", codex: { permissionPreset: "full" }, claude: null, opencode: null },
];
const templates = [
  { id: "design", label: "Design", tier: "strong", deliveryMode: "none", whenToChoose: "Deciding how something should work, before it is built.",
    steps: [{ kind: "materials" }, { kind: "work" }, { kind: "gate", approver: "user" }, { kind: "result" }] },
  { id: "builder", label: "Builder", tier: "fast", deliveryMode: "pr", whenToChoose: "Building what was decided." },
  { id: "survey", label: "只读调查", permissionLevel: "auto", deliveryMode: "none", whenToChoose: "只读调查代码，不改仓库。" },
  { id: "fixed", label: "Fixed reviewer", harness: "claude", routing: "fixed", deliveryMode: "none" },
];
const templatesView = {
  workspace: { version: 4, templates }, available: templates.map((template) => ({ template, source: "workspace" })), presets: [],
  defaultNamePattern: "{task} · {label}", limits: { templates: 50, instructionsBytes: 8192, maxConcurrent: 64 }, opencodeEnabled: false,
  general: { label: "Executor", harness: "codex", harnessSource: "builtin" }, levels,
  appliesTo: "Dispatches from a template from now on; executors already created keep their own settings.",
};
const candidate = (id, harness, model, extra = {}) => ({ id, enabled: true, harness, model, credential: { kind: "login" }, conditions: [], unknown: "skip", ...extra });
let routingOn = true;
const policy = () => ({ version: 7, updatedAt: iso(-48 * HOUR), limits: { candidates: 8 }, policy: { enabled: routingOn, whenNone: "wait", candidates: [
  candidate("c-opus", "claude", "opus", { tiers: ["strong"] }),
  candidate("c-codex", "codex", "gpt-5.5", { label: "Codex nightly" }),
  candidate("c-glm", "opencode", "zai/glm-5", { enabled: false }),
] } });
const routeCandidates = [
  { id: "c-opus", label: "", harness: "claude", model: "opus" },
  { id: "c-codex", label: "Codex nightly", harness: "codex", model: "gpt-5.5" },
];
const task = (id, title, patch = {}) => ({ id, title, description: "A synthetic task for this check.", status: "todo", progress: "", blocker: "",
  result: null, github: [], projectId: "p1", version: 1, assigneeAgentId: null, assignee: null, createdAt: "", createdBy: you, updatedAt: "", updatedBy: you, ...patch });
const executorOf = (id, name) => ({ assigneeAgentId: id, assignee: { kind: "agent", id, name }, status: "doing" });
let tasks;
const resetTasks = () => {
  tasks = [
    task("YN-7", "Export settings"),
    task("YN-8", "Import settings", { ...executorOf("x-8", "Import · Builder"), executorSlot: { state: "running", agentId: "x-8", templateId: "builder", label: "Builder",
      route: { version: 7, chosen: "c-codex", candidates: routeCandidates, designation: { candidate: "c-opus", harness: "claude", model: "opus",
        mode: "preferred", by: "user", approval: null, outcome: "fellBack", reason: "its weekly quota is below 10%", chosen: "c-codex", waiting: false } } } }),
    task("YN-9", "Settings format", { ...executorOf("x-9", "Format · Design"), status: "blocked",
      blocker: "Its executor couldn't start twice: designation_unavailable: Its required candidate c-opus can't be given to it now: its key was removed.",
      executorSlot: { state: "waiting", agentId: "x-9", templateId: "design", label: "Design",
        route: { version: 7, chosen: null, candidates: routeCandidates, waiting: false,
          stopped: { code: "designationUnavailable", message: "Its required candidate c-opus can't be given to it now: its key was removed", messageZh: "必须指定的候选 c-opus 此刻不能给它" },
          designation: { candidate: "c-opus", harness: "claude", model: "opus", mode: "required", by: "lead", outcome: "stopped", reason: "its key was removed",
            approval: { askKey: "yn-9/model", askVersion: 2, policyVersion: 7, repliedAt: iso(-3 * HOUR), expiresAt: iso(20 * HOUR) } } } } }),
  ];
};

// Home: a lead's designation Ask for YN-9, an expired one for YN-8, and one already approved.
const owner = { agentId: "lead", name: "Dev Lead", state: "active" };
const body = (text) => ({ root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["text"] }, text: { type: "Markdown", props: { text } } } });
// The lead's own words, as Core requires them: the question names the model and the mode (designation.rs). Its two
// options' labels are the lead's too: Core gives meaning only to their ids, so here they are the wrong way round for
// YN-9 and alike for YN-8.
const question = (zh, taskId, mode) => zh
  ? `给 ${taskId} 的下一个执行者指定 opus（${mode === "required" ? "必须" : "优先"}）？${mode === "required" ? "不可用时不派发。" : "不可用时照常路由。"}`
  : `Give ${taskId}'s next executor opus, ${mode}? ${mode === "required" ? "If it isn't available, nothing is dispatched." : "If it isn't available, routing chooses."}`;
const designationAsk = (zh, key, taskId, labels, patch = {}, ask = {}) => {
  const designation = { taskId, candidateId: "c-opus", harness: "claude", model: "opus", policyVersion: 7, mode: "required",
    reason: "The format is a design decision that later work depends on.", expiresAt: iso(20 * HOUR), ...patch };
  return {
    key, kind: "ask", title: `A model for ${taskId}`, version: 2, owner, updatedAt: iso(-20 * 60_000), updatedTurnId: null,
    attachments: [], refs: {}, seen: null, history: false, body: body("The design needs the strongest model we have."),
    ask: { question: question(zh, taskId, designation.mode), state: "open",
      reply: { options: [{ id: "approve", label: labels[0] }, { id: "decline", label: labels[1] }] }, designation, ...ask },
  };
};
/** A reply as Core keeps it (home.rs `snapshot`, `reply_text`): the options and the choice as the lead labelled them,
 * the user's words apart, and its text `label: words`. */
const replied = (section, choiceId, text, at = new Date().toISOString()) => {
  const options = section.ask.reply.options;
  const choice = options.find((o) => o.id === choiceId);
  return { ...section.ask, state: "replied", repliedAt: at, replyText: text ? `${choice.label}: ${text}` : choice.label,
    replySnapshot: { format: 1, projectName: "Sample app", sectionKind: "ask", title: section.title, question: section.ask.question,
      options, choice, text: text || null, form: null } };
};
let sections;
const resetSections = (zh) => {
  const inverted = zh ? ["拒绝", "批准"] : ["Decline", "Approve"];
  sections = [
    designationAsk(zh, "yn-9/model", "YN-9", inverted),
    designationAsk(zh, "yn-8/model", "YN-8", ["OK", "OK"], { mode: "preferred", expiresAt: iso(-2 * HOUR) }),
    designationAsk(zh, "yn-7/model", "YN-7", inverted, { mode: "preferred" }),
  ];
  sections[2].ask = replied(sections[2], "approve", "", iso(-10 * 60_000));
};
const home = () => ({
  generatedAt: new Date().toISOString(), order: ["p1"],
  needsYou: sections.filter((s) => s.ask.state === "open").map((s) => ({ kind: "ask", projectId: "p1", agentId: "lead", agentName: "Dev Lead", sectionKey: s.key, title: s.title, since: s.updatedAt })),
  projects: [{ project: { id: "p1", name: "Sample app" }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
    errors: [], pending: [], jobs: [], brief: { version: 9, sections, history: [] }, unseen: sections.length, missing: [] }],
});
const usage = { revision: 1, status: "unknown", account: null, accountId: null, source: { generation: "fixture", label: "Claude Code", machineId: null, runtimeId: null },
  checkedAt: null, observedAt: null, ordinaryUsageAllowed: null, error: null, buckets: [] };
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

async function serve(route) {
  const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
  if (url.hostname !== HOST) {
    report.unexpected.push(request.url());
    return route.abort();
  }
  if (/^\/api\/agents\/[^/]+\/reading$/.test(path)) return route.fulfill({ json: method === "GET" ? { handoff: null } : { accepted: true, sourceSeq: 0 } });
  if (method === "POST" && path === "/api/collaboration/task_dispatch") {
    const sent = JSON.parse(request.postData() || "{}");
    report.writes.push({ method, path, body: sent });
    const at = tasks.findIndex((t) => t.id === sent.taskId);
    tasks[at] = { ...tasks[at], ...executorOf("x-new", "Export · Builder"), version: tasks[at].version + 1 };
    return route.fulfill({ json: { task: tasks[at], agentId: "x-new", message: { id: "m-1" } } });
  }
  if (method === "POST" && path === "/api/projects/p1/brief/reply") {
    const sent = JSON.parse(request.postData() || "{}");
    report.writes.push({ method, path, body: sent });
    const section = sections.find((s) => s.key === sent.key);
    if (sent.intent !== "note") section.ask = replied(section, sent.choice, sent.text);
    return route.fulfill({ json: { input: { text: sent.text, clientMessageId: sent.clientMessageId }, status: "accepted", turnId: "lead-t2", error: null } });
  }
  if (method !== "GET" && path.startsWith("/api/collaboration/")) {
    const op = path.split("/").at(-1);
    const sent = JSON.parse(request.postData() || "{}");
    const answer = {
      task_list: () => ({ tasks, counts: { todo: 1, doing: 1, blocked: 1 }, hasMore: false, nextAfterSeq: null }),
      task_get: () => ({ task: tasks.find((t) => t.id === sent.taskId) ?? tasks[0], activities: [], executions: [], hasMore: false }),
      github_links: () => ({ links: [], repositories: [], refreshing: false }),
      github_refresh: () => ({ links: [], repositories: [], refreshing: false }),
      github_repositories: () => ({ repositories: [], links: [] }),
      delivery_get: () => ({ flow: null, settings: { harness: "claude", model: "opus" } }),
      peers_list: () => ({ peers: agents.map((a) => ({ id: a.id, name: a.name })) }),
      peer_read: () => ({ messages: [], hasMore: false }),
    }[op];
    if (!answer) {
      report.writes.push({ method, path, body: sent });
      return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
    }
    return route.fulfill({ json: answer() });
  }
  if (method !== "GET" && path.startsWith("/api/")) {
    report.writes.push({ method, path });
    return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
  }
  const json = {
    "/api/workspace": () => ({ workspace: { id: "ws-designation" }, projects, projectUsage: { p1: { agents: 1, tasks: tasks.length } }, agents, runtime: { connected: true }, defaultCwd: "/fixture" }),
    "/api/home": home,
    "/api/executor-templates": () => templatesView,
    "/api/routing/policy": policy,
    "/api/pr-operations": () => ({ operations: [], repositories: [], hasMore: false, nextBefore: null }),
    "/api/pr-reviews": () => ({ settings: { harness: "claude", model: "opus" }, reviews: [], hasMore: false, nextBefore: null }),
    "/api/updates": () => unmanagedUpdates, "/api/jobs/budget": () => idleJobsBudget, "/api/jobs": () => noJobs, "/api/jobs/live": () => noLiveJobs,
    "/api/ci": () => noCiRuns, "/api/ci/live": () => noCiRuns, "/api/ci/runs": () => noCiRuns, "/api/reviews": () => noReviews,
    "/api/backlog": () => ({ observedAt: new Date().toISOString(), agents: {} }),
    "/api/machines": () => ({ machines: [{ id: "local", name: "Core host", kind: "local", defaultCwd: "/fixture", lastCheck: null }] }),
    "/api/models": () => ({ models: [] }),
    "/api/catchup": () => ({ items: [], generatedAt: "", source: "records", coverage: { fromSeq: 0, toSeq: 0 } }),
    "/api/projects/p1/requests": () => ({ requests: [], hasMore: false }),
  }[path];
  if (json) return route.fulfill({ json: json() });
  if (path === `/api/agents/${lead.id}`) return route.fulfill({ json: { agent: lead, pending: [], messageReceipts: [], artifacts: [], turns: [] } });
  if (path.endsWith("/usage")) return route.fulfill({ json: usage });
  if (path.endsWith("/mcp")) return route.fulfill({ json: { state: "observed", reason: "", generation: 1, more: 0, servers: [] } });
  if (path.startsWith("/api/")) {
    report.unmodelled[path] = (report.unmodelled[path] || 0) + 1;
    return route.fulfill({ json: {} });
  }
  const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
  assert.ok(file.startsWith(dist + "/"));
  try {
    await route.fulfill({ body: await readFile(file), contentType: types[extname(file)] || "application/octet-stream" });
  } catch {
    await route.fulfill({ status: 404, body: "" });
  }
}

const browser = await launchBrowser();
const VIEWS = {
  desktop: { width: 1440, height: 1000, touch: false, locale: "en-US", language: null,
    names: { tasks: "Tasks & messages", give: "Give to agent", newExecutor: "A new executor", settings: "Settings and updates", search: "executor", editor: "Executor templates", send: "Create and send" } },
  phone: { width: 390, height: 844, touch: true, locale: "zh-CN", language: "zh-Hans",
    names: { tasks: "任务与消息", give: "交给 Agent", newExecutor: "新建执行者", settings: "设置与更新", search: "执行者", editor: "执行者模板", send: "创建并发送" } },
};
async function open(view, { clock = false } = {}) {
  const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch,
    locale: view.locale, timezoneId: "Asia/Shanghai", reducedMotion: "reduce" });
  // The page's own clock, to move as a page left open would find it (it runs on from now meanwhile).
  if (clock) await context.clock.install({ time: new Date() });
  await context.addInitScript((language) => {
    window.EventSource = class { constructor() { setTimeout(() => this.onopen?.(), 50); } close() {} };
    if (!localStorage.getItem("yuzuno.appearance")) localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "light", fontSize: 16, palette: "garden" }));
    if (language) localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, view.language);
  await context.route("**/*", serve);
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.on("console", (message) => message.type() === "error" && report.console.push(message.text()));
  await page.goto(`https://${HOST}/`);
  return page;
}
const shot = async (locator, name) => {
  const path = join(output, `${name}.png`);
  await locator.screenshot({ path });
  report.shots.push(`${name}.png`);
};
const fits = (locator) => locator.evaluate((el) => ({
  box: el.scrollWidth <= el.clientWidth + 1,
  wider: [...el.querySelectorAll("input, select, textarea, button, dd, p")].filter((c) => c.getBoundingClientRect().right > el.getBoundingClientRect().right + 1)
    .map((c) => (c.getAttribute("aria-label") || c.textContent).slice(0, 60)),
}));
const writesTo = (path) => report.writes.filter((w) => w.path === path);

async function settings(page, view) {
  await page.locator(`button[aria-label="${view.names.settings}"]:visible`).first().click({ timeout: 10_000 });
  await page.locator(".settings-search input").waitFor({ timeout: 10_000 });
  await page.locator(".settings-search input").fill(view.names.search);
  await page.locator(".settings-catalog-card").filter({ has: page.locator("h4", { hasText: view.names.editor }) }).first().locator("button").click({ timeout: 10_000 });
  const box = page.locator("#settings-editor-executor-templates");
  await box.waitFor({ timeout: 10_000 });
  return box;
}
/** Opens Tasks & messages on a page just opened, then the task. */
async function openTask(page, view, id) {
  await page.getByRole("button", { name: view.names.tasks, exact: true }).click({ timeout: 10_000 });
  await page.locator(`.collab-task-card[data-task-id="${id}"]`).click({ timeout: 10_000 });
  const detail = page.locator(".collab-detail").last();
  await detail.locator(".collab-task-id").filter({ hasText: id }).waitFor({ timeout: 10_000 });
  return detail;
}
async function dispatchForm(page, view) {
  const detail = await openTask(page, view, "YN-7");
  await detail.getByRole("button", { name: view.names.give }).click({ timeout: 10_000 });
  const form = page.locator(".collab-detail .collab-inset").filter({ has: page.locator(".collab-dispatch-from") });
  await form.waitFor({ timeout: 10_000 });
  await form.getByLabel(view.names.newExecutor).check();
  // What it is made as: the select offering the templates (the designation's is another).
  const picker = form.locator("select").filter({ has: page.locator('option[value="builder"]') });
  await picker.waitFor({ timeout: 10_000 });
  await page.waitForFunction((el) => el.options.length === 5 && !el.disabled, await picker.elementHandle(), { timeout: 10_000 });
  return { form, picker };
}
const card = (page, key) => page.locator(`[data-section-key="${key}"]`).first();
/** Once its reply is taken, no open decision is left for an Ask anywhere on Home: its card says it was replied, or,
 * once Home reads it again, leaves Needs you for its Project's page. The reply itself went to Core's endpoint. */
async function answeredOn(page, key) {
  await page.waitForFunction((key) => ![...document.querySelectorAll("[data-section-key]")]
    .some((el) => el.dataset.sectionKey === key && el.querySelector(".home-ask-decision")), key, { timeout: 10_000 });
  assert.ok(writesTo("/api/projects/p1/brief/reply").some((w) => w.body.key === key), `a reply to ${key} was sent`);
}
/** On its Project's page, an answered Ask bound to no task is an answer card in the Project cards group. */
async function answerCard(page, key) {
  const group = page.locator("details[data-project-block]").first();
  await group.waitFor({ state: "attached", timeout: 15_000 });
  if (!(await group.evaluate((el) => el.open))) await group.locator("summary").first().click();
  const card = page.locator(`details[data-project-block] .home-section.is-answer[data-section-key="${key}"]`).first();
  await card.waitFor({ timeout: 10_000 });
  return card;
}
async function goHome(page) {
  await page.locator(".toolbar-nav .catchup-nav").first().click({ timeout: 10_000 });
  await card(page, "yn-9/model").waitFor({ timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
}

try {
  for (const [name, view] of Object.entries(VIEWS)) {
    const zh = view.language === "zh-Hans";
    resetTasks();
    resetSections(zh);
    routingOn = true;
    const mark = report.writes.length;

    // ---- 1. Settings: what the Design template holds its executors to.
    let page = await open(view);
    const box = await settings(page, view);
    await box.locator(".executor-template-row").filter({ hasText: "Design" }).first().click({ timeout: 10_000 });
    const holds = box.locator(".executor-template-holds");
    await holds.waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => /\((it is now)\)|（现在开着）/.test(document.querySelector(".executor-template-holds")?.textContent ?? ""), null, { timeout: 10_000 });
    const groups = await holds.locator("[data-holds]").evaluateAll((els) => els.map((el) => [el.dataset.holds, el.querySelectorAll("dd").length]));
    assert.deepEqual(groups, [["held", 2], ["conditional", 2], ["told", 4]], JSON.stringify(groups));
    assert.match(await holds.textContent(), zh ? /等批准的步骤：Core 只核对批准提问/ : /A gate step: Core checks only that its approval Ask/);
    assert.deepEqual(await fits(box), { box: true, wider: [] });
    await shot(holds, `${name}-1-settings-holds`);
    await box.locator(".settings-crumb").click();
    await box.locator(".executor-template-row").filter({ hasText: "只读调查" }).first().click({ timeout: 10_000 });
    const words = box.locator(".executor-template-words");
    await words.waitFor({ timeout: 10_000 });
    assert.match(await words.textContent(), zh ? /它的文字写着「只读」，但权限不是「只读」/ : /Its words say read only, but its permission isn't Read only/);
    await shot(box.locator(".executor-template-holds"), `${name}-2-settings-read-only-words`);
    check(`${name}: a template's page sorts held, conditional and told; words saying read only without the level hold nothing`, { groups });
    await page.context().close();

    // ---- 2. Dispatch: the template's line, and a designated model for this dispatch only.
    page = await open(view);
    let { form, picker } = await dispatchForm(page, view);
    await picker.selectOption("builder");
    const facts = form.locator(".collab-template-facts-line");
    assert.equal(await facts.textContent(), zh ? "跟随路由 · 快档 · 通过 PR" : "Follows routing · Fast work · Pull request");
    const model = form.locator(".collab-designation select");
    await model.waitFor({ timeout: 10_000 });
    assert.deepEqual(await model.locator("option").allTextContents(), zh
      ? ["自动：按路由顺序", "Claude Code · opus（不接快档）", "Codex nightly · gpt-5.5"]
      : ["Automatic: routing's order", "Claude Code · opus (doesn't take fast work)", "Codex nightly · gpt-5.5"]);
    assert.equal(await model.inputValue(), "", "automatic by default");
    await shot(form, `${name}-3-dispatch-automatic`);
    await model.selectOption("c-codex");
    await form.locator(".collab-designation-modes").waitFor();
    assert.equal(await form.locator('.collab-designation-mode[data-mode="preferred"] input').isChecked(), true, "preferred by default");
    const modes = await form.locator(".collab-designation-mode").evaluateAll((els) => els.map((el) => el.querySelector("strong").textContent));
    assert.deepEqual(modes, zh ? ["优先：不可用时自动选择", "必须：不可用时停止派发"]
      : ["Preferred: if unavailable, choose automatically", "Required: if unavailable, stop the dispatch"]);
    assert.equal(await form.locator(".collab-designation-modes legend").textContent(), zh ? "模型不可用时" : "If this model is unavailable");
    assert.doesNotMatch(await form.textContent(), zh ? /给不了|快活|强活|The task shows/ : /can't be given|The task shows where/);
    await shot(form, `${name}-4-dispatch-preferred`);
    // The model and its two modes alone, readable on a phone.
    await shot(form.locator(".collab-designation"), `${name}-4b-dispatch-modes`);
    await form.locator('.collab-designation-mode[data-mode="required"]').click();
    assert.equal(await form.locator('.collab-designation-mode[data-mode="required"] input').isChecked(), true);
    await model.selectOption("c-opus");
    await form.locator(".collab-designation-warning").waitFor();
    assert.deepEqual(await fits(form), { box: true, wider: [] }, "the form fits its width");
    await shot(form, `${name}-5-dispatch-required-tier-warning`);
    await model.selectOption("c-codex");
    await form.getByRole("button", { name: view.names.send }).click();
    await page.waitForFunction(() => !document.querySelector(".collab-dispatch-from"), null, { timeout: 10_000 });
    const [dispatch] = writesTo("/api/collaboration/task_dispatch").slice(-1);
    const { requestId, ...sent } = dispatch.body;
    assert.equal(typeof requestId, "string");
    assert.deepEqual(sent, { taskId: "YN-7", expectedVersion: 1, priority: "normal",
      executor: { templateId: "builder", designation: { candidateId: "c-codex", mode: "required" } } });
    check(`${name}: a model designated for one dispatch, preferred unless required, sent with its template`, { executor: sent.executor });

    await page.context().close();

    // A fixed template: no control, a line why, nothing sent.
    tasks[0] = task("YN-7", "Export settings");
    page = await open(view);
    ({ form, picker } = await dispatchForm(page, view));
    assert.equal(await form.locator(".collab-designation select").inputValue(), "", "a new dispatch starts automatic");
    await form.locator(".collab-designation select").selectOption("c-codex");
    await picker.selectOption("fixed");
    await form.locator('[data-designation="fixed"]').waitFor({ timeout: 10_000 });
    assert.equal(await form.locator(".collab-designation select").count(), 0);
    await shot(form, `${name}-6-dispatch-fixed`);
    await form.getByRole("button", { name: view.names.send }).click();
    await page.waitForFunction(() => !document.querySelector(".collab-dispatch-from"), null, { timeout: 10_000 });
    assert.deepEqual(writesTo("/api/collaboration/task_dispatch").at(-1).body.executor, { templateId: "fixed" });
    check(`${name}: a fixed template offers no designation and sends none`);
    await page.context().close();

    // Routing off: a line why, the template's tier said as told only, the payload as before.
    routingOn = false;
    tasks[0] = task("YN-7", "Export settings");
    page = await open(view);
    ({ form, picker } = await dispatchForm(page, view));
    await picker.selectOption("builder");
    await form.locator('[data-designation="routingOff"]').waitFor({ timeout: 10_000 });
    assert.equal(await form.locator(".collab-designation select").count(), 0);
    assert.match(await form.locator(".collab-template-facts-line").textContent(), zh ? /快档（只是告知）/ : /Fast work \(told only\)/);
    await shot(form, `${name}-7-dispatch-routing-off`);
    await form.getByRole("button", { name: view.names.send }).click();
    await page.waitForFunction(() => !document.querySelector(".collab-dispatch-from"), null, { timeout: 10_000 });
    assert.deepEqual(writesTo("/api/collaboration/task_dispatch").at(-1).body.executor, { templateId: "builder" });
    check(`${name}: with routing off, no designation is offered and the dispatch is sent as before`);
    routingOn = true;
    await page.context().close();

    // ---- 3. Where the executor went: fell back to another candidate; stopped, and why.
    page = await open(view);
    let detail = await openTask(page, view, "YN-8");
    let outcome = detail.locator(".collab-designation-outcome");
    await outcome.waitFor({ timeout: 10_000 });
    assert.equal(await outcome.getAttribute("data-outcome"), "fellBack");
    assert.match(await outcome.textContent(), zh ? /此刻不可用（its weekly quota is below 10%）：已自动选择 Codex nightly。/ : /Unavailable now \(its weekly quota is below 10%\): routing chose Codex nightly instead\./);
    if (!zh) await shot(detail, `${name}-8-outcome-fell-back`);
    await shot(outcome, `${name}-8b-outcome-fell-back-line`);
    await page.context().close();
    page = await open(view);
    detail = await openTask(page, view, "YN-9");
    outcome = detail.locator('.collab-designation-outcome[data-outcome="stopped"]');
    await outcome.waitFor({ timeout: 10_000 });
    assert.match(await outcome.textContent(), zh ? /负责人提议、你在 Home 批准（yn-9\/model）/ : /proposed by a lead, approved by you on Home \(yn-9\/model\)/);
    assert.match(await outcome.textContent(), zh ? /此刻不可用（its key was removed）。必须这个模型，不换别的候选/ : /Unavailable now \(its key was removed\)\. A required model takes no other/);
    assert.deepEqual(await fits(detail), { box: true, wider: [] });
    if (!zh) await shot(detail, `${name}-9-outcome-stopped`);
    await shot(outcome, `${name}-9b-outcome-stopped-line`);
    check(`${name}: a task says where its designated executor went, or that it stopped and why`);
    await page.context().close();

    // ---- 4. Home: a lead's designation Ask.
    page = await open(view);
    await goHome(page);
    const ask = card(page, "yn-9/model");
    const facts9 = await ask.locator(".home-designation-facts [data-fact]").evaluateAll((els) => els.map((el) => el.dataset.fact));
    assert.deepEqual(facts9, ["task", "candidate", "mode", "unavailable", "why", "until", "policy"]);
    const options = await ask.locator(".home-ask-decision input[type=radio]").evaluateAll((els) => els.map((el) => [el.value, el.closest("label").textContent.trim().slice(0, 24), el.disabled]));
    assert.deepEqual(options.map(([id, , off]) => [id, off]), [["approve", false], ["decline", false]]);
    // The lead labelled approve “Decline”: the choices say what Core does with each id.
    assert.match(options[0][1], zh ? /^批准这次指定/ : /^Approve this designation/);
    assert.match(options[1][1], zh ? /^拒绝：不指定/ : /^Decline: no designation/);
    assert.equal(await ask.locator('[data-fact="mode"] dd').textContent(), zh ? "必须：不可用时停止派发" : "Required: if unavailable, stop the dispatch");
    assert.equal(await ask.locator('[data-fact="unavailable"] dt').textContent(), zh ? "模型不可用时" : "If this model is unavailable");
    // Words alone approve nothing.
    await ask.locator(".home-ask-words [data-composer-input]").click();
    await page.keyboard.insertText(zh ? "可以，用 opus。" : "Fine, use opus.");
    const primary = ask.locator(".home-ask-decision .home-ask-actions .primary-button");
    assert.equal(await primary.isDisabled(), true, "words alone send nothing");
    assert.deepEqual(await fits(ask), { box: true, wider: [] });
    await shot(ask, `${name}-10-home-ask`);
    // Split for a phone: the proposal's facts (task, model, mode, what it leads to, why, until, policy), then the choices.
    await shot(ask.locator(".home-designation"), `${name}-10a-home-ask-facts`);
    await shot(ask.locator(".home-ask-decision"), `${name}-10b-home-ask-choices`);
    await ask.locator(".home-ask-decision input[value=approve]").check();
    assert.equal(await primary.isDisabled(), false);
    await primary.click();
    await answeredOn(page, "yn-9/model");
    const approved = writesTo("/api/projects/p1/brief/reply").at(-1).body;
    assert.deepEqual([approved.key, approved.choice, approved.askVersion, approved.text], ["yn-9/model", "approve", 2, zh ? "可以，用 opus。" : "Fine, use opus."]);
    check(`${name}: a designation Ask shows its facts; words alone approve nothing; approve sends its own id with the words`);

    const expired = card(page, "yn-8/model");
    await expired.locator(".home-designation-expired").waitFor({ timeout: 10_000 });
    assert.equal(await expired.locator(".home-ask-decision input[value=approve]").isDisabled(), true, "an expired approval isn't offered");
    await shot(expired.locator(".home-ask-decision"), `${name}-11-home-expired`);
    await expired.locator(".home-ask-decision input[value=decline]").check();
    await expired.locator(".home-ask-decision .home-ask-actions .primary-button").click();
    await answeredOn(page, "yn-8/model");
    assert.equal(writesTo("/api/projects/p1/brief/reply").at(-1).body.choice, "decline");
    check(`${name}: an expired designation can't be approved, only declined`);

    // Answered, an Ask is an answer card on its Project's page: its line, then its record (one toggle), say the choice
    // by its id, whatever the lead labelled it, with the user's words; the record keeps the proposal's facts.
    await page.goto(`https://${HOST}/#/home?w=ws-designation&p=p1`);
    const said = {
      approve: zh ? "批准这次指定" : "Approve this designation", decline: zh ? "拒绝：不指定" : "Decline: no designation",
      choice: zh ? "你的选择" : "Your choice", note: zh ? "你的补充" : "Your note",
    };
    for (const [key, chose, other, words, shotName] of [
      ["yn-9/model", said.approve, said.decline, zh ? "可以，用 opus。" : "Fine, use opus.", "12-project-approved"],
      ["yn-8/model", said.decline, said.approve, null, "13-project-declined"],
    ]) {
      const answered = await answerCard(page, key);
      assert.equal((await answered.locator(".home-answer-line .home-answer-value > :first-child").textContent()).trim(), chose, `${key}: its line`);
      await shot(answered, `${name}-${shotName}-line`);
      await answered.locator(".home-answer-toggle").click({ timeout: 10_000 });
      await answered.locator(".home-designation .home-designation-facts").waitFor({ timeout: 10_000 });
      const fields = Object.fromEntries(await answered.locator(".home-answer-fields > div").evaluateAll((rows) =>
        rows.map((row) => [row.querySelector("dt").textContent.trim(), row.querySelector("dd").textContent.trim()])));
      assert.equal(fields[said.choice], chose, `${key}: the record's choice, by its id`);
      assert.equal(fields[said.note], words ?? undefined, `${key}: the user's words as written`);
      assert.deepEqual(await answered.locator(".home-answer-others li > :last-child").allTextContents(), [other], `${key}: the other option`);
      assert.equal(await answered.locator(".home-designation-expired").count(), 0, "no expiry warning on an answered Ask");
      assert.match(await answered.locator(".home-designation-answered").textContent(), zh ? /对旧版的批准就不能再用/ : /an approval of the earlier version can't be used/);
      assert.deepEqual(await fits(answered), { box: true, wider: [] });
      await shot(answered.locator(".home-answer-record"), `${name}-${shotName}-record`);
      await shot(answered.locator(".home-designation"), `${name}-${shotName}-facts`);
    }
    check(`${name}: an answered designation Ask says its choice by id (the lead's labels inverted, then alike), the user's words, and keeps its facts`);
    await page.context().close();

    // ---- 5. Left open past its time: the approve picked is taken back; the send reads the clock itself.
    resetSections(zh);
    const lapsedMark = writesTo("/api/projects/p1/brief/reply").length;
    page = await open(view, { clock: true });
    await goHome(page);
    let open9 = card(page, "yn-9/model");
    await open9.locator(".home-ask-decision input[value=approve]").check();
    const send9 = open9.locator(".home-ask-decision .home-ask-actions .primary-button");
    assert.equal(await send9.isDisabled(), false);
    // Its time runs out with the page open: the page's timers fire as they would.
    await page.clock.fastForward("21:00:00");
    await open9.locator(".home-designation-lapsed").waitFor({ timeout: 10_000 });
    assert.equal(await open9.locator(".home-ask-decision input[value=approve]").isDisabled(), true);
    assert.equal(await open9.locator(".home-ask-decision input[value=approve]").isChecked(), false, "the approve picked is taken back");
    assert.equal(await send9.isDisabled(), true, "nothing to send");
    assert.match(await open9.locator(".home-designation-lapsed").textContent(), zh ? /你的批准没有发送/ : /your approval wasn't sent/);
    assert.match(await open9.locator('[data-fact="until"] dd').textContent(), zh ? /（已过期）$/ : /\(expired\)$/);
    await shot(open9.locator(".home-ask-decision"), `${name}-14-home-lapsed-on-page`);
    assert.equal(writesTo("/api/projects/p1/brief/reply").length, lapsedMark, "no approve sent");
    // Decline still goes.
    await open9.locator(".home-ask-decision input[value=decline]").check();
    await send9.click();
    await answeredOn(page, "yn-9/model");
    assert.equal(writesTo("/api/projects/p1/brief/reply").at(-1).body.choice, "decline");
    await page.context().close();
    // The page's clock moved on without its timers (a tab waking): the send itself reads it, and sends no approve.
    resetSections(zh);
    page = await open(view, { clock: true });
    await goHome(page);
    open9 = card(page, "yn-9/model");
    await open9.locator(".home-ask-decision input[value=approve]").check();
    const before = writesTo("/api/projects/p1/brief/reply").length;
    await page.clock.setSystemTime(new Date(Date.now() + 21 * HOUR));
    await open9.locator(".home-ask-decision .home-ask-actions .primary-button").click();
    await open9.locator(".home-designation-lapsed").waitFor({ timeout: 10_000 });
    assert.equal(writesTo("/api/projects/p1/brief/reply").length, before, "the send read the clock: no approve went");
    assert.equal(await open9.locator(".home-ask-decision input[value=approve]").isDisabled(), true);
    check(`${name}: left open past its time, a picked approve is taken back and not sent, by timer or at the send; decline still goes`);
    await page.context().close();

    report.writes.slice(mark).forEach((w) => (w.view = name));
  }

  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.unexpected, []);
  const kinds = report.writes.map((w) => `${w.method} ${w.path}`);
  assert.ok(kinds.every((k) => k === "POST /api/collaboration/task_dispatch" || k === "POST /api/projects/p1/brief/reply"), JSON.stringify(kinds));
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.failure = String(error?.stack || error);
  console.log(`FAIL ${report.failure}`);
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
process.exitCode = report.status === "passed" ? 0 : 1;
