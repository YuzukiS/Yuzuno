// YN-291: review routing in the UI. Settings → Routing's Reviews tab (the Workspace's review order: fixed or by
// order, reordered by the arrows, each candidate's own review switch, what can't review shown with why and not
// addable, the takeover switch, the trial, saved whole against the version read, a newer version and a refusal
// said where they are); a project's choice (inherit, fixed, by order) and the requests each makes; a review's attempt
// trail with its recovery; Home's PR row for a review that stopped. Fixture HTTP only, synthetic ids; no Core.
import "./jsdom-guard.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "review-order-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  const src = (file) => JSON.stringify(path.join(root, "src", file));
  await writeFile(entry, `import React from 'react';
import {createRoot} from 'react-dom/client';
import {ExecutorRouting} from ${src("ExecutorRouting.tsx")};
import {ReviewSettings} from ${src("ReviewSettings.tsx")};
import {PrReviews} from ${src("PrReviews.tsx")};
import {SaveBarScope} from ${src("SettingsSaveBar.tsx")};
import {DeliveryRow} from ${src("home/RequestDelivery.tsx")};
import {deliveryOf} from ${src("home/request-delivery.ts")};
const root=createRoot(document.getElementById('root'));
window.renderRouting=()=>root.render(<SaveBarScope><ExecutorRouting active onOpenReview={() => { window.openedReview = (window.openedReview || 0) + 1; }}/></SaveBarScope>);
window.renderProject=(props={})=>root.render(<SaveBarScope><ReviewSettings active projectId="p1" {...props}/></SaveBarScope>);
window.renderReviews=(props)=>root.render(<PrReviews {...props}/>);
window.renderDelivery=(prs)=>root.render(<DeliveryRow delivery={deliveryOf(prs)}/>);`);
  const result = await build({
    root, configFile: false, logLevel: "silent", plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "ReviewOrderUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
async function until(check, what, ms = 4000) {
  const deadline = Date.now() + ms;
  const holds = () => { try { return check(); } catch { return false; } };
  while (!holds()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const clone = (v) => JSON.parse(JSON.stringify(v));

// Execution routing's candidates, as saved in the policy (synthetic), and whether each can review, as Core says it.
const usable = { state: "usable", code: "usable", message: "Can review", messageZh: "可用于审查" };
const CANDIDATES = [
  { id: "opus-main", enabled: true, harness: "claude", model: "opus", credential: { kind: "login" }, conditions: [{ kind: "quota", weekLeftPct: 20 }], unknown: "skip", review: usable },
  { id: "sol-home", label: "Codex spare", enabled: false, harness: "codex", model: "gpt-6.1-sol", credential: { kind: "codexHome", id: "spare" }, conditions: [{ kind: "quota", weekLeftPct: 10 }], unknown: "skip", review: usable },
  { id: "sol-default", enabled: true, harness: "codex", model: "", credential: { kind: "login" }, conditions: [], unknown: "skip",
    review: { state: "usable", code: "codexSol", message: "Can review; reviews always use GPT-6.1 Sol", messageZh: "可用于审查；审查固定用 GPT-6.1 Sol" } },
  { id: "flash-key", enabled: true, harness: "opencode", model: "deepseek/deepseek-flash", credential: { kind: "apiKey", keyId: "deepseek-lab" }, conditions: [{ kind: "dailyApiCap", usd: 5 }], unknown: "skip",
    review: { state: "blocked", code: "apiKey", message: "Pay-as-you-go API keys are not used for reviews in this version", messageZh: "按量计费的 API 密钥，第一版不用于审查" } },
  { id: "pool-opus", label: "Opus pool", enabled: true, harness: "claude", model: "opus", credential: { kind: "pool", manager: "cswap", accounts: "all", pick: "mostRemaining" }, conditions: [], unknown: "skip",
    review: { state: "blocked", code: "pool", message: "This version can't confirm this account's identity: Claude Code doesn't name a claude-swap account before the prompt is sent, so it doesn't review", messageZh: "这一版无法确认该账号身份：发出提示前 Claude Code 给不出 claude-swap 账号是哪一个，所以不用于审查" } },
  { id: "remote-only", enabled: true, harness: "claude", model: "sonnet", credential: { kind: "login" }, conditions: [{ kind: "machine", machines: ["mx-1"] }], unknown: "skip",
    review: { state: "skipped", code: "notLocal", message: "Its machine condition leaves out this Core host", messageZh: "它的机器条件不含这台 Core 主机" } },
];
const policyOf = () => ({ version: 1, limits: { candidates: 8 }, policy: { enabled: true, whenNone: "wait",
  candidates: CANDIDATES.map(({ review: _, ...c }) => c) } });
const workspaceView = (order) => ({ scope: "workspace", order, fixed: { harness: "claude", model: "opus", source: "workspace" },
  effective: { mode: order?.enabled ? "order" : "fixed", source: "workspace" }, policyVersion: 1, limits: { items: 8 }, candidates: clone(CANDIDATES) });
const ORDER = { version: 2, updatedAt: "2026-12-20T03:00:00Z", enabled: false, autoFallback: false, items: [{ id: "opus-main", enabled: true }, { id: "sol-home", enabled: true }] };
const TRIAL = { mode: "order", source: "workspace", orderVersion: -1, policyVersion: 1, evaluatedAt: "2026-12-21T02:00:00Z", chosen: null,
  candidates: [
    { id: "sol-home", label: "Codex spare", harness: "codex", model: "gpt-6.1-sol", state: "skipped", readings: [],
      reasons: [{ code: "quotaLow", message: "4% left this week, below 10%", messageZh: "本周只剩 4%，低于 10%" }] },
    { id: "opus-main", harness: "claude", model: "opus", state: "off", readings: [], reasons: [{ code: "off", message: "Off for reviews", messageZh: "审查里已关闭" }] },
    { id: "flash-key", harness: "opencode", model: "deepseek/deepseek-flash", state: "blocked", readings: [],
      reasons: [{ code: "apiKey", message: "Pay-as-you-go API keys are not used for reviews in this version", messageZh: "按量计费的 API 密钥，第一版不用于审查" }] },
  ],
  earliest: { at: "2026-12-24T09:00:00Z", candidate: "sol-home" } };

/** Core as the routes answer: `put` decides a save's answer; by default it keeps it at the next version. */
function core({ order = clone(ORDER), put, project } = {}) {
  const state = { order, evaluated: [], project: project ?? null };
  return { state, route(url, method, body) {
    const u = new URL(url, "http://isolated.test");
    const p = u.pathname;
    if (p === "/api/routing/policy" && method === "GET") return [200, policyOf()];
    if (p === "/api/routing/keys") return [200, { keys: [], onePasswordToken: { set: false } }];
    if (p === "/api/routing/accounts") return [200, { cswap: { command: "cswap", pinned: "1.0.0", accounts: [] }, codexHomes: [{ id: "spare", label: "Spare", home: "/home/fixture/.codex-spare" }] }];
    if (p === "/api/routing/evaluate") return [200, { at: "preview", chosen: null, candidates: [] }];
    if (p === "/api/routing/review-evaluate" && method === "POST") { state.evaluated.push(body); return [200, clone(TRIAL)]; }
    if (p === "/api/routing/review-order" && method === "GET") return [200, workspaceView(state.order)];
    if (p === "/api/routing/review-order" && method === "PUT") {
      const answer = put?.(body, state);
      if (answer) return answer;
      if (body.expectedVersion !== (state.order?.version ?? 0)) return [409, { code: "version_conflict", error: "version_conflict", current: workspaceView(state.order) }];
      state.order = { version: (state.order?.version ?? 0) + 1, updatedAt: "2026-12-21T03:00:00Z", ...body.order };
      return [200, workspaceView(state.order)];
    }
    if (p.startsWith("/api/projects/p1/") && state.project) return state.project(p, method, body, state);
    return [404, { error: `not answered: ${method} ${p}` }];
  } };
}

const windows = [];
after(() => { for (const window of windows) window.close(); });
function mount(server, language) {
  const calls = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  windows.push(window);
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body && JSON.parse(init.body);
    calls.push({ url, method, body });
    const [status, value] = await server.route(url, method, body);
    return { ok: status < 400, status, json: async () => value, text: async () => JSON.stringify(value) };
  };
  window.eval(bundle);
  return { window, document: window.document, calls, errors };
}
const button = (page, label, within = page.document) =>
  [...within.querySelectorAll("button")].find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label);
const byLabel = (page, label) => page.document.querySelector(`[aria-label="${label}"]`);
const bar = (page) => page.document.querySelector(".settings-savebar");
const items = (page) => [...page.document.querySelectorAll(".review-order-item")];
const titles = (page) => items(page).map((li) => li.querySelector(".routing-cand-title > span").textContent);
const writes = (page) => page.calls.filter((c) => c.method !== "GET" && !c.url.endsWith("/evaluate") && !c.url.endsWith("/review-evaluate"));
async function save(page, words = "Save") {
  await until(() => { const b = button(page, words, bar(page)); return b && !b.disabled; }, "Save ready");
  button(page, words, bar(page)).click();
  await tick();
}
async function reviewsTab(page) {
  await until(() => button(page, "Reviews"), "the Reviews tab");
  button(page, "Reviews").click();
  await until(() => page.document.querySelector("#review-order-title"), "the review order");
  await until(() => page.document.querySelector(".review-order-mode"), "its mode");
}

test("the Reviews tab: fixed until By order; arrows, switches, what can't review, the takeover switch, saved whole", async () => {
  const server = core();
  const page = mount(server);
  page.window.renderRouting();
  await until(() => page.document.querySelector(".routing-cand"), "Executors' candidates");
  const tabs = [...page.document.querySelectorAll(".routing-tabs button")];
  assert.deepEqual(tabs.map((b) => [b.textContent, b.getAttribute("aria-pressed")]), [["Executors", "true"], ["Reviews", "false"]]);
  assert.equal(page.calls.some((c) => c.url.includes("review-order")), false, "nothing of reviews is read before its tab is opened");
  await reviewsTab(page);
  assert.equal(page.document.querySelector(".routing-tabs button[aria-pressed='true']").textContent, "Reviews");
  const text = () => page.document.querySelector(".executor-routing").textContent;
  assert.match(text(), /Every new review uses Claude Code · opus\./);
  assert.equal(items(page).length, 0, "the saved order is off: no list");
  button(page, "Change it under Code review").click();
  assert.equal(page.window.openedReview, 1);
  button(page, "By order").click();
  await until(() => items(page).length === 2, "the order's candidates");
  assert.match(text(), /Switching to By order keeps this setting; switch back and it is Claude Code · opus again\./);
  assert.deepEqual(titles(page), ["Claude Code · opus", "Codex spare"]);
  const [opus, spare] = items(page);
  assert.match(opus.textContent, /Week left ≥ 20%/, "the conditions as Executors' chips");
  assert.match(opus.querySelector(".review-elig").textContent, /Can review/);
  assert.match(spare.textContent, /Off for executors/);
  assert.match(spare.querySelector(".routing-cand-sub").textContent, /Codex account: Spare/);
  // The arrows, then the candidate's own switch for reviews.
  button(page, "Move Claude Code · opus down").click();
  await until(() => titles(page).join() === "Codex spare,Claude Code · opus", "moved by the arrow");
  assert.equal(byLabel(page, "Move Codex spare up").disabled, true);
  const opusSwitch = byLabel(page, "Use Claude Code · opus for reviews");
  assert.equal(opusSwitch.checked, true);
  opusSwitch.click();
  await tick();
  assert.equal(byLabel(page, "Use Claude Code · opus for reviews").checked, false);
  // Adding: what can't review is shown with why, and can't be added; a candidate whose machine leaves out this host can.
  button(page, "Add a candidate").click();
  await until(() => page.document.querySelector(".review-order-picker li"), "the candidates to add");
  const picker = page.document.querySelector(".review-order-picker");
  assert.equal(byLabel(page, "Add OpenCode · deepseek-flash · API").disabled, true);
  assert.match(picker.textContent, /Pay-as-you-go API keys are not used for reviews in this version/);
  assert.equal(byLabel(page, "Add Opus pool").disabled, true);
  assert.match(picker.textContent, /This version can't confirm this account's identity/);
  assert.match(picker.textContent, /Can review; reviews always use GPT-6.1 Sol/);
  assert.equal(byLabel(page, "Add Claude Code · sonnet").disabled, false);
  byLabel(page, "Add Claude Code · sonnet").click();
  await until(() => items(page).length === 3, "added");
  assert.match(items(page)[2].querySelector(".review-elig").textContent, /Its machine condition leaves out this Core host/);
  // Removed, and added back.
  button(page, "Remove Claude Code · sonnet").click();
  await until(() => items(page).length === 2, "removed");
  button(page, "Add a candidate").click();
  await until(() => byLabel(page, "Add Claude Code · sonnet"), "the picker again");
  byLabel(page, "Add Claude Code · sonnet").click();
  await until(() => items(page).length === 3, "added again");
  // The takeover switch: off by default, its conditions spelled out.
  const takeover = byLabel(page, "On a launch failure, try the next one");
  assert.equal(takeover.checked, false);
  const when = page.document.querySelector(".review-order-when");
  assert.match(when.querySelector("summary").textContent, /When it hands over/);
  for (const words of [/403 permission_error/, /quota was refused/, /never from error text/, /At most one more full attempt/, /never beside it/, /what is left of the same round's time/,
    /Never for a continuation, an incremental round or a delivery round/]) assert.match(when.textContent, words);
  takeover.click();
  await tick();
  await save(page);
  const put = writes(page).at(-1);
  assert.equal(put.method, "PUT");
  assert.ok(put.url.endsWith("/api/routing/review-order"));
  assert.deepEqual(put.body, { expectedVersion: 2, order: { enabled: true, autoFallback: true,
    items: [{ id: "sol-home", enabled: true }, { id: "opus-main", enabled: false }, { id: "remote-only", enabled: true }] } });
  await until(() => /version 3/.test(text()), "the saved version");
  assert.deepEqual(page.errors, []);
});

test("a trial of the order: Core's rows with their states and reasons, none chosen, and the earliest back", async () => {
  const server = core({ order: { ...clone(ORDER), enabled: true } });
  const page = mount(server);
  page.window.renderRouting();
  await reviewsTab(page);
  await until(() => page.document.querySelectorAll(".review-trial-rows li").length === 3, "the trial's rows");
  // The saved order: nothing sent with it, so Core tries the saved one.
  assert.deepEqual(server.state.evaluated[0], {});
  // Dev Lead #15299: it says it estimates, and that accounts are checked only when a review starts.
  const help = page.document.querySelector(".review-trial .settings-block-help").textContent;
  assert.match(help, /An estimate from the order and its conditions/);
  assert.match(help, /checks no account/);
  assert.match(help, /checked only when a review starts, so the reviewer it actually gets may differ/);
  const rows = [...page.document.querySelectorAll(".review-trial-rows li")];
  assert.deepEqual(rows.map((li) => li.querySelector(".routing-state").textContent), ["Skipped", "Off", "Can't review"]);
  assert.match(rows[0].textContent, /Codex spare · 4% left this week, below 10%/);
  assert.match(rows[2].textContent, /OpenCode · deepseek-flash · API · Pay-as-you-go API keys/);
  const none = page.document.querySelector(".review-trial-none").textContent;
  assert.match(none, /No candidate now: a review request is refused and no review starts\./);
  assert.match(none, /The earliest back is Codex spare, from /);
  // A change is tried as a draft.
  button(page, "Move Claude Code · opus down").click();
  await until(() => server.state.evaluated.length === 2, "the draft tried");
  assert.deepEqual(server.state.evaluated[1], { order: { enabled: true, autoFallback: false, items: [{ id: "sol-home", enabled: true }, { id: "opus-main", enabled: true }] } });
  await until(() => page.document.querySelector(".review-trial-draft"), "said to include the changes");
  assert.deepEqual(page.errors, []);
});

test("what can't be saved is said before a save; a newer version and a refused item are said where they are", async () => {
  // A saved order holding a candidate that can't review and one no longer a candidate.
  const order = { ...clone(ORDER), enabled: true, items: [{ id: "opus-main", enabled: true }, { id: "pool-opus", enabled: true }, { id: "gone-1", enabled: true }] };
  let conflictNext = true;
  let refusedOnce = false;
  const server = core({ order, put: (body, state) => {
    if (conflictNext) {
      conflictNext = false;
      state.order = { ...state.order, version: 5, items: [{ id: "opus-main", enabled: true }] };
      return [409, { code: "version_conflict", error: "version_conflict: the review order changed", current: workspaceView(state.order) }];
    }
    if (!refusedOnce) { refusedOnce = true; return [400, { code: "invalid", error: "order.items[0]: refused by the fixture", path: "order.items[0]" }]; }
    return [503, { code: "record_busy", error: "record_busy" }];
  } });
  const page = mount(server);
  page.window.renderRouting();
  await reviewsTab(page);
  await until(() => items(page).length === 3, "the saved order");
  const [, pool, gone] = items(page);
  assert.ok(pool.classList.contains("is-blocked"));
  assert.equal(byLabel(page, "Use Opus pool for reviews").disabled, true);
  assert.match(gone.textContent, /Removed candidate gone-1/);
  assert.match(gone.textContent, /No longer a candidate: it was removed from Executors/);
  assert.match(page.document.querySelector(".review-order-blocking").textContent, /Remove what can't review to save: Opus pool, Removed candidate gone-1\./);
  // Any change joins the bar, held until they are removed.
  byLabel(page, "On a launch failure, try the next one").click();
  await until(() => /Correct the marked block to save/.test(bar(page).textContent), "held");
  button(page, "Remove Opus pool").click();
  button(page, "Remove Removed candidate gone-1").click();
  await save(page);
  await until(() => page.document.querySelector(".routing-conflict"), "the newer version");
  const conflict = page.document.querySelector(".routing-conflict").textContent;
  assert.match(conflict, /A newer version \(5/);
  assert.match(conflict, /Nothing was overwritten; your changes are still here\./);
  assert.ok(byLabel(page, "On a launch failure, try the next one").checked, "the change is kept");
  button(page, "Keep mine, to save over it").click();
  await until(() => !page.document.querySelector(".routing-conflict"), "the newer version set aside");
  await save(page);
  await until(() => writes(page).length === 2, "saved again");
  await until(() => page.document.querySelector(".routing-refused"), "the refusal");
  assert.match(page.document.querySelector(".routing-refused").textContent, /Core didn't accept candidate 1 of the review order: order\.items\[0\]: refused by the fixture/);
  assert.ok(items(page)[0].classList.contains("is-refused"));
  assert.equal(writes(page).filter((c) => c.method === "PUT").at(-1).body.expectedVersion, 5, "saved over the version shown");
  // Core busy with another write to the record (503 record_busy): said as a retry, the changes kept.
  await save(page);
  await until(() => writes(page).length === 3, "saved a third time");
  await until(() => /Core is saving another change to this order\. Try again in a moment\./.test(page.document.querySelector(".executor-routing").textContent), "busy");
  assert.equal(page.document.querySelector(".routing-refused"), null);
  assert.ok(byLabel(page, "On a launch failure, try the next one").checked, "the change is still kept");
  assert.deepEqual(page.errors, []);
});

test("the Reviews tab in Chinese", async () => {
  const server = core();
  const page = mount(server, "zh-Hans");
  page.window.renderRouting();
  await until(() => button(page, "审查"), "the tab");
  assert.deepEqual([...page.document.querySelectorAll(".routing-tabs button")].map((b) => b.textContent), ["执行", "审查"]);
  button(page, "审查").click();
  await until(() => button(page, "按顺序"), "the mode");
  const text = () => page.document.querySelector(".executor-routing").textContent;
  assert.match(text(), /审查路由/);
  assert.match(text(), /新审查都用 Claude Code · opus。/);
  button(page, "按顺序").click();
  await until(() => items(page).length === 2, "the order");
  for (const words of [/审查顺序/, /启动失败时换下一位/, /什么时候会换/, /403 permission_error/, /绝不并跑/, /续审、增量和交付流程（delivery）的轮次从不换人/, /执行里已关闭/, /可用于审查/, /试算顺序/, /只按顺序和条件、用现有读数估算/, /也不核验账号/, /正式开始审查时才核验审查者的账号，实际选中的审查者可能不同/])
    assert.match(text(), words);
  assert.ok(byLabel(page, "下移 Claude Code · opus"));
  assert.ok(byLabel(page, "审查时使用 Codex spare"));
  await until(() => page.document.querySelectorAll(".review-trial-rows li").length === 3, "the trial");
  assert.deepEqual([...page.document.querySelectorAll(".review-trial-rows .routing-state")].map((s) => s.textContent), ["跳过", "已停用", "不能审查"]);
  assert.match(page.document.querySelector(".review-trial-rows").textContent, /本周只剩 4%，低于 10%/);
  assert.deepEqual(page.errors, []);
});

test("a project inherits, takes a fixed reviewer or an order of its own, each with its own requests", async () => {
  let own = null;
  let order = null;
  const settingsView = () => ({ ...(own ? { ...own, source: "project" } : { harness: "claude", model: "opus", source: "workspace" }),
    builtIn: { harness: "codex", model: "gpt-6.1-sol" }, projectId: "p1", saved: own, inherited: { harness: "claude", model: "opus", source: "workspace" } });
  const orderView = () => ({ scope: "project", projectId: "p1", order, fixed: own,
    inherited: { mode: "order", source: "workspace", order: { version: 2, updatedAt: null, enabled: true, autoFallback: false, items: [{ id: "opus-main", enabled: true }, { id: "sol-home", enabled: true }] },
      fixed: { harness: "claude", model: "opus", source: "workspace" } },
    effective: { mode: order?.enabled ? "order" : own ? "fixed" : "order", source: order?.enabled || own ? "project" : "workspace" },
    policyVersion: 1, limits: { items: 8 }, candidates: clone(CANDIDATES) });
  const server = core({ project: (p, method, body) => {
    if (p === "/api/projects/p1/review-settings") {
      if (method === "POST") own = body;
      if (method === "DELETE") own = null;
      return [200, settingsView()];
    }
    if (p === "/api/projects/p1/review-order") {
      if (method === "PUT") {
        if (body.expectedVersion !== (order?.version ?? 0)) return [409, { code: "version_conflict", error: "conflict", current: orderView() }];
        order = { version: (order?.version ?? 0) + 1, updatedAt: null, ...body.order };
      }
      if (method === "DELETE") order = null;
      return [200, orderView()];
    }
    return [404, { error: "not here" }];
  } });
  const route = server.route;
  server.route = (url, method, body) => (url.includes("/models?") ? [200, { models: [{ id: "opus", model: "opus", displayName: "Opus" }] }] : route(url, method, body));
  const page = mount(server);
  page.window.renderProject();
  const section = () => page.document.querySelector('[aria-label="Code review for this project"]');
  const radio = (label) => [...section().querySelectorAll(".choice-chip")].find((l) => l.textContent.includes(label))?.querySelector("input");
  await until(() => radio("Inherit the Workspace's"), "the choice");
  assert.equal(radio("Inherit the Workspace's").checked, true);
  await until(() => /Inherits the review order set for this Workspace: Claude Code · opus → Codex spare\./.test(section().textContent), "what it inherits");
  assert.equal(byLabel(page, "Review Harness"), null, "no reviewer to choose while it inherits");
  // An order of its own.
  radio("An order (this project)").click();
  await until(() => section().querySelector(".review-order-editor"), "its order");
  assert.match(section().textContent, /No candidate yet\. Add one below\./);
  button(page, "Add a candidate").click();
  await until(() => byLabel(page, "Add Codex"), "the candidates");
  byLabel(page, "Add Codex").click();
  await until(() => items(page).length === 1, "added");
  await save(page);
  await until(() => /This project chooses its reviewer by its own review order\./.test(section().textContent), "saved as an order");
  assert.deepEqual(writes(page).map((c) => [c.method, new URL(c.url, "http://x").pathname, c.body]), [
    ["PUT", "/api/projects/p1/review-order", { expectedVersion: 0, order: { enabled: true, autoFallback: false, items: [{ id: "sol-default", enabled: true }] } }],
  ]);
  await until(() => page.calls.some((c) => c.url.endsWith("/review-evaluate") && c.body.projectId === "p1"), "the project's own trial");
  // A fixed reviewer: the reviewer is saved, then the order deleted.
  const before = writes(page).length;
  radio("A fixed reviewer (this project)").click();
  await until(() => byLabel(page, "Review Harness"), "the reviewer");
  const harness = byLabel(page, "Review Harness");
  Object.getOwnPropertyDescriptor(page.window.HTMLSelectElement.prototype, "value").set.call(harness, "codex");
  harness.dispatchEvent(new page.window.Event("change", { bubbles: true }));
  await tick();
  await save(page);
  await until(() => writes(page).length === before + 2 && /Set for this project/.test(section().textContent), "saved as a fixed reviewer");
  assert.deepEqual(writes(page).slice(before).map((c) => [c.method, new URL(c.url, "http://x").pathname, c.body ?? null]), [
    ["POST", "/api/projects/p1/review-settings", { harness: "codex", model: "gpt-6.1-sol" }],
    ["DELETE", "/api/projects/p1/review-order", null],
  ]);
  // Inherit: both deleted, the order last.
  const then = writes(page).length;
  radio("Inherit the Workspace's").click();
  await save(page);
  await until(() => writes(page).length === then + 2 && radio("Inherit the Workspace's").checked, "inherits again");
  assert.deepEqual(writes(page).slice(then).map((c) => [c.method, new URL(c.url, "http://x").pathname]), [
    ["DELETE", "/api/projects/p1/review-settings"],
    ["DELETE", "/api/projects/p1/review-order"],
  ]);
  assert.deepEqual(page.errors, []);
});

test("a project leaving its order: the order goes last; a failed step leaves the order deciding, said, and retried only when asked", async () => {
  const ORDER = { version: 1, updatedAt: null, enabled: true, autoFallback: false, items: [{ id: "sol-default", enabled: true }] };
  let own = null;
  let order = clone(ORDER);
  // The next requests of each kind that fail: an answer of 500 or 503, or a removal that goes through but whose answer is lost.
  const fail = { post: 0, clear: 0, remove: 0, lost: 0 };
  const settingsView = () => ({ ...(own ? { ...own, source: "project" } : { harness: "claude", model: "opus", source: "workspace" }),
    builtIn: { harness: "codex", model: "gpt-6.1-sol" }, projectId: "p1", saved: own, inherited: { harness: "claude", model: "opus", source: "workspace" } });
  const orderView = () => ({ scope: "project", projectId: "p1", order, fixed: own,
    inherited: { mode: "fixed", source: "workspace", order: null, fixed: { harness: "claude", model: "opus", source: "workspace" } },
    effective: { mode: order?.enabled ? "order" : "fixed", source: order?.enabled || own ? "project" : "workspace" },
    policyVersion: 1, limits: { items: 8 }, candidates: clone(CANDIDATES) });
  const server = core({ project: (p, method, body) => {
    if (p === "/api/projects/p1/review-settings") {
      if (method === "POST") { if (fail.post && fail.post--) return [500, { error: "The reviewer couldn't be saved" }]; own = body; }
      if (method === "DELETE") { if (fail.clear && fail.clear--) return [500, { error: "The reviewer couldn't be cleared" }]; own = null; }
      return [200, settingsView()];
    }
    if (p === "/api/projects/p1/review-order") {
      if (method === "DELETE") {
        if (fail.remove && fail.remove--) return [503, { code: "record_busy", error: "record_busy" }];
        order = null;
        if (fail.lost && fail.lost--) throw new TypeError("Failed to fetch");
      }
      return [200, orderView()];
    }
    return [404, { error: "not here" }];
  } });
  const route = server.route;
  server.route = (url, method, body) => (url.includes("/models?") ? [200, { models: [{ id: "opus", model: "opus", displayName: "Opus" }] }] : route(url, method, body));
  const writesOf = (page, from) => writes(page).slice(from).map((c) => [c.method, new URL(c.url, "http://x").pathname]);
  const POST = ["POST", "/api/projects/p1/review-settings"];
  const CLEAR = ["DELETE", "/api/projects/p1/review-settings"];
  const REMOVE = ["DELETE", "/api/projects/p1/review-order"];
  const open = async () => {
    const page = mount(server);
    page.window.renderProject();
    const section = () => page.document.querySelector('[aria-label="Code review for this project"]');
    const radio = (label) => [...section().querySelectorAll(".choice-chip")].find((l) => l.textContent.includes(label))?.querySelector("input");
    await until(() => radio("An order (this project)")?.checked, "the project's own order");
    return { page, section, radio, alert: () => section().querySelector(".updates-error")?.textContent ?? "" };
  };
  const byOwnOrder = /This project chooses its reviewer by its own review order\./;

  // To a fixed reviewer, its save refused: nothing is removed, the order still decides, and Save is there again.
  let { page, section, radio, alert } = await open();
  radio("A fixed reviewer (this project)").click();
  await until(() => byLabel(page, "Review Harness"), "the reviewer");
  const harness = byLabel(page, "Review Harness");
  Object.getOwnPropertyDescriptor(page.window.HTMLSelectElement.prototype, "value").set.call(harness, "codex");
  harness.dispatchEvent(new page.window.Event("change", { bubbles: true }));
  await tick();
  fail.post = 1;
  let from = writes(page).length;
  await save(page);
  await until(() => /The reviewer couldn't be saved/.test(alert()), "the refused save said");
  assert.deepEqual(writesOf(page, from), [POST], "a refused reviewer removes no order");
  assert.ok(order && own === null, "Core kept the order and no reviewer");
  assert.match(section().textContent, byOwnOrder);
  assert.equal(radio("A fixed reviewer (this project)").checked, true, "the choice stays, to save again");
  // Saved, but the order not removed: read again and said; the order still decides; nothing is sent again unasked.
  fail.remove = 1;
  from = writes(page).length;
  let reads = page.calls.length;
  await save(page);
  await until(() => /The fixed reviewer was saved, but its review order wasn't removed .*so new reviews of this project still follow that order\. Save again to remove it\./.test(alert()), "the kept order said");
  assert.deepEqual(writesOf(page, from), [POST, REMOVE]);
  assert.ok(page.calls.slice(reads).some((c) => c.method === "GET" && c.url.endsWith("/api/projects/p1/review-order")), "what decides now is read again");
  assert.ok(order && own?.harness === "codex", "Core still has the order, now with the fixed reviewer under it");
  assert.match(section().textContent, byOwnOrder, "not shown as switched");
  await tick(); await tick();
  assert.deepEqual(writesOf(page, from), [POST, REMOVE], "no request is sent again unasked");
  // Saved again by the user: the order goes.
  from = writes(page).length;
  await save(page);
  await until(() => /Set for this project/.test(section().textContent), "saved as a fixed reviewer");
  assert.deepEqual(writesOf(page, from), [POST, REMOVE]);
  assert.equal(order, null);
  assert.equal(alert(), "");
  assert.deepEqual(page.errors, []);

  // To inherit, with an order and a reviewer of its own: the reviewer's removal refused, then the order's answer lost.
  own = { harness: "codex", model: "gpt-6.1-sol" };
  order = clone(ORDER);
  ({ page, section, radio, alert } = await open());
  radio("Inherit the Workspace's").click();
  fail.clear = 1;
  from = writes(page).length;
  await save(page);
  await until(() => /The reviewer couldn't be cleared/.test(alert()), "the refused clear said");
  assert.deepEqual(writesOf(page, from), [CLEAR], "a refused clear removes no order");
  assert.ok(order && own, "Core kept both");
  assert.match(section().textContent, byOwnOrder);
  // The order's removal went through but its answer was lost: read again, it is gone, so the project inherits.
  fail.lost = 1;
  from = writes(page).length;
  reads = page.calls.length;
  await save(page);
  await until(() => radio("Inherit the Workspace's").checked && !byOwnOrder.test(section().textContent) && /Inherits Claude Code · opus/.test(section().textContent), "inherits, as Core has it");
  assert.deepEqual(writesOf(page, from), [CLEAR, REMOVE], "the removal is sent once");
  assert.ok(page.calls.slice(reads).some((c) => c.method === "GET" && c.url.endsWith("/api/projects/p1/review-order")), "read again before it says so");
  assert.equal(order, null);
  assert.equal(own, null);
  assert.equal(alert(), "");
  // To inherit again from an order kept by a failed removal: said for inherit, in Chinese too.
  own = { harness: "codex", model: "gpt-6.1-sol" };
  order = clone(ORDER);
  const zh = mount(server, "zh-Hans");
  zh.window.renderProject();
  const zhSection = () => zh.document.querySelector('[aria-label="此项目的代码审查"]');
  const zhRadio = (label) => [...zhSection().querySelectorAll(".choice-chip")].find((l) => l.textContent.includes(label))?.querySelector("input");
  await until(() => zhRadio("按顺序（本项目）")?.checked, "the order, in Chinese");
  zhRadio("继承 Workspace").click();
  fail.remove = 1;
  from = writes(zh).length;
  await save(zh, "保存");
  await until(() => /已清除此项目自己的审查者，但它的审查顺序没有删除.*此项目的新审查仍按这个顺序选审查者。再保存一次即可删除顺序。/.test(zhSection().querySelector(".updates-error")?.textContent ?? ""), "said in Chinese");
  assert.deepEqual(writesOf(zh, from), [CLEAR, REMOVE]);
  assert.ok(order && own === null);
  assert.deepEqual(zh.errors, []);
});

test("a project on a Core without review orders shows its reviewer as before", async () => {
  const server = core({ project: (p, method) => (p.endsWith("/review-settings") && method === "GET"
    ? [200, { harness: "claude", model: "opus", source: "workspace", saved: null, inherited: { harness: "claude", model: "opus", source: "workspace" } }]
    : [404, { error: "no such route" }]) });
  const route = server.route;
  server.route = (url, method, body) => (url.includes("/models?") ? [200, { models: [{ id: "opus", model: "opus", displayName: "Opus" }] }] : route(url, method, body));
  const page = mount(server);
  page.window.renderProject();
  await until(() => byLabel(page, "Review Harness"), "the reviewer");
  assert.equal(page.document.querySelector(".choice-chips"), null, "no choice of how");
  assert.match(page.document.body.textContent, /Inherits Claude Code · opus \(set for this Workspace\)\./);
});

// ---- A review's attempts.
const link = { id: "7:pull:1", kind: "pull", repository: "owner/repo", number: 1, snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40) } };
const run = (id, extra) => ({ id, linkId: link.id, repository: link.repository, number: 1, status: "completed", phase: "completed", requestedHarness: "codex", requestedModel: "gpt-6.1-sol",
  actualHarness: "codex", actualModel: "gpt-6.1-sol", baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "c".repeat(40), conclusion: "no_findings", error: null,
  createdAt: "2026-12-21T01:00:00Z", outdated: false, findings: [], round: 1, ...extra });
const attempt = (extra) => ({ n: 1, candidateId: "opus-main", label: null, harness: "claude", model: "opus", account: { kind: "login" }, startedAt: "2026-12-21T01:00:00Z",
  promptSentAt: "2026-12-21T01:00:01Z", endedAt: "2026-12-21T01:00:02Z", outcome: "failed", reads: 0, totalCostUsd: 0, shutDown: true, ...extra });
const TAKEN = run("run-taken", { round: 3, cursor: 4, reviewRoute: { source: "workspace", orderVersion: 3, policyVersion: 1, autoFallback: true, items: [] }, attempts: [
  attempt({ failure: { class: "auth_rejected", stage: "after_prompt", code: "oauth_not_allowed_for_organization" }, takeover: { allowed: true, why: "taken", to: "sol-home" },
    nativeUsage: { input_tokens: 10 }, rateLimit: { status: "rejected" } }),
  attempt({ n: 2, candidateId: "sol-home", label: "Codex spare", harness: "codex", model: "gpt-6.1-sol", account: { kind: "codexHome", id: "spare" }, outcome: "completed", failure: null,
    reads: 20, totalCostUsd: null, takeover: null }),
] });
const STOPPED = run("run-stopped", { round: 2, cursor: 3, status: "failed", conclusion: "unknown", error: "The reviewer stopped", reviewRoute: { source: "project" }, attempts: [
  attempt({ failure: { class: "quota_rejected", stage: "after_prompt", code: "rate_limit_rejected" }, totalCostUsd: null, takeover: { allowed: false, why: "off" } }),
] });
const RESTARTED = run("run-restart", { round: 1, cursor: 5, status: "failed", conclusion: "unknown", attempts: [
  attempt({ outcome: "unknown", shutDown: false, failure: { class: "unclassified", stage: "after_prompt", code: "unknown" }, takeover: { allowed: false, why: "restart" } })] });
const NEWER = run("run-newer", { round: 1, cursor: 6, attempts: [
  attempt({ outcome: "completed", failure: null, nativeUsage: null, takeover: { allowed: false, why: "aReasonFromANewerCore" } })] });
const COUNTED = run("run-counted", { round: 1, cursor: 2, status: "failed", conclusion: "unknown", attempts: 1 });
const PLAIN = run("run-plain", { round: 1, cursor: 1 });

test("a round's attempt trail: who, how it ended, the takeover and why not; a stopped round's way on; others as before", async () => {
  const server = { route(url) {
    if (url.includes("peers_list")) return [200, { peers: [] }];
    if (url.includes("/run-counted?")) return [200, { ...COUNTED, rawReport: "", attempts: [attempt({ harness: "codex", model: "gpt-6.1-sol", candidateId: "sol-home", label: "Codex spare",
      account: { kind: "codexHome", id: "spare" }, promptSentAt: null, failure: { class: "before_prompt", stage: "before_prompt", code: "home_missing" }, takeover: { allowed: false, why: "noNext" } })] }];
    if (url.includes("/pr-reviews?")) return [200, { reviews: [TAKEN, STOPPED, RESTARTED, NEWER, COUNTED, PLAIN], settings: { mode: "order", source: "workspace", version: 3, autoFallback: true, items: [] }, hasMore: false, nextBefore: null }];
    return [404, { error: "not here" }];
  } };
  const page = mount(server);
  page.window.renderReviews({ taskId: "T-1", links: [link], disabled: false });
  await until(() => page.document.querySelectorAll("article").length === 6, "the rounds");
  assert.match(page.document.querySelector(".pr-reviews .github-hint").textContent, /with the first reviewer of the Workspace’s review order that can review now/);
  const article = (id) => [...page.document.querySelectorAll("article")].find((a) => a.textContent.includes(`Review ID: ${id}`));
  const taken = article("run-taken").querySelector(".pr-review-attempts");
  assert.equal(taken.querySelector(".pr-review-attempts-head").textContent, "2 attempts · chosen by the Workspace's review order");
  const [first, second] = taken.querySelectorAll(".pr-review-attempt");
  for (const words of ["Attempt 1 · Claude Code · opus", "Failed", "Sign-in or subscription refused", "this host's login", "0 reads", "$0.00 as the harness reported it",
    "after the prompt was sent", "oauth_not_allowed_for_organization", "Handed this round to Codex spare."]) assert.ok(first.textContent.includes(words), words);
  for (const words of ["Attempt 2 · Codex spare", "Completed", "Codex · GPT-6.1 Sol", "Codex account spare", "20 reads"]) assert.ok(second.textContent.includes(words), words);
  assert.equal(taken.querySelector(".pr-review-recovery"), null, "a round that ended with a report has no way on");
  const stopped = article("run-stopped").querySelector(".pr-review-attempts");
  assert.match(stopped.textContent, /1 attempt · chosen by the project's review order/);
  assert.match(stopped.textContent, /Quota refused/);
  assert.match(stopped.textContent, /Not handed over: “On a launch failure, try the next one” is off\./);
  assert.equal(stopped.querySelector(".pr-review-recovery").textContent,
    "What to do: Wait for the quota to reset, or put another reviewer first, then request a new round. A new round is a new request: the PR and its commit stay as they are.");
  const restarted = article("run-restart").querySelector(".pr-review-attempts");
  assert.match(restarted.textContent, /Outcome unknown/);
  assert.match(restarted.textContent, /its process wasn't confirmed to have exited/);
  assert.match(restarted.textContent, /Not handed over: Core restarted during the round, and a round is never retried\./);
  assert.match(restarted.querySelector(".pr-review-recovery").textContent, /^What to do: /);
  const newer = article("run-newer").querySelector(".pr-review-attempts");
  assert.equal(newer.querySelector(".pr-review-takeover").textContent, "Not handed on.", "a reason this client doesn't know, said plainly");
  assert.equal(newer.querySelector(".pr-review-recovery"), null);
  // A row that says only how many: its record is read once, for its trail.
  await until(() => article("run-counted").querySelector(".pr-review-attempt"), "the counted round's trail");
  const counted = article("run-counted").querySelector(".pr-review-attempts");
  assert.match(counted.textContent, /Failed before the prompt/);
  assert.match(counted.textContent, /home_missing/);
  assert.match(counted.textContent, /Not handed over: no other reviewer in the order could review now\./);
  assert.match(counted.querySelector(".pr-review-recovery").textContent, /Fix the reviewer's sign-in, Codex home or model, or reorder the review order, then request a new round\./);
  assert.equal(page.calls.filter((c) => c.url.includes("/run-counted?")).length, 1);
  assert.equal(article("run-plain").querySelector(".pr-review-attempts"), null, "a round without attempts as before");
  assert.deepEqual(page.errors, []);
});

test("the attempt trail in Chinese", async () => {
  const server = { route(url) {
    if (url.includes("peers_list")) return [200, { peers: [] }];
    if (url.includes("/pr-reviews?")) return [200, { reviews: [TAKEN, STOPPED], settings: { harness: "codex", model: "gpt-6.1-sol" }, hasMore: false, nextBefore: null }];
    return [404, { error: "not here" }];
  } };
  const page = mount(server, "zh-Hans");
  page.window.renderReviews({ taskId: "T-1", links: [link], disabled: false });
  await until(() => page.document.querySelectorAll(".pr-review-attempts").length === 2, "the trails");
  const [taken, stopped] = page.document.querySelectorAll(".pr-review-attempts");
  for (const words of ["共 2 次尝试 · 按 Workspace 的审查顺序选人", "第 1 次 · Claude Code · opus", "登录或订阅被拒", "本机登录", "读取 0 次", "已把这一轮交给 Codex spare。", "第 2 次 · Codex spare", "完成"])
    assert.ok(taken.textContent.includes(words), words);
  assert.ok(stopped.textContent.includes("没有换人：「启动失败时换下一位」关着。"));
  assert.equal(stopped.querySelector(".pr-review-recovery").textContent, "怎么办：等额度重置，或把另一位审查者排到前面，再请求新一轮审查。新一轮是一次新的请求：PR 和提交保持不变。");
  assert.deepEqual(page.errors, []);
});

// ---- Home's PR row.
const pull = (number, review) => ({ number, title: `PR ${number}`, url: `https://example.test/o/r/pull/${number}`, repository: "o/r", state: "open", mergedAt: null, installed: null,
  delivery: { headSha: "a".repeat(40), observedAt: new Date().toISOString(), stale: false, readFailed: false, lastAttemptAt: null,
    checks: { state: "success", complete: true, failed: [], cancelled: [], pending: [], passed: 3 }, review, earlierReview: false, mergeQueue: null } });

test("Home's PR row: a review that stopped says why and what to do; without why, as before", async () => {
  for (const [language, stoppedWords, plainWords] of [
    ["en", "#12 Review did not finish: the reviewer's sign-in or subscription was refused; restore the subscription or sign in again, or put another reviewer first, then request a new round", "#13 Review did not finish"],
    ["zh-Hans", "#12 审查没有完成：审查者的登录或订阅被拒；恢复订阅或重新登录，或把另一位审查者排到前面，再请求新一轮审查", "#13 审查没有完成"],
  ]) {
    const page = mount({ route: () => [404, {}] }, language);
    page.window.renderDelivery([
      pull(12, { reviewId: "r-12", status: "failed", conclusion: "unknown", findings: {}, stopped: { class: "auth_rejected", code: "oauth_not_allowed_for_organization" } }),
      pull(13, { reviewId: "r-13", status: "failed", conclusion: "unknown", findings: {} }),
      pull(14, { reviewId: "r-14", status: "completed", conclusion: "no_findings", findings: {}, stopped: { class: "auth_rejected", code: "x" } }),
    ]);
    await until(() => page.document.querySelectorAll(".request-delivery li").length === 3, "the rows");
    const rows = [...page.document.querySelectorAll(".request-delivery li")].map((li) => [li.dataset.stage, li.querySelector(".request-delivery-text").textContent]);
    assert.deepEqual(rows.slice(0, 2), [["reviewUnfinished", stoppedWords], ["reviewUnfinished", plainWords]]);
    assert.equal(rows[2][0], "mergeReady", "a finished review is not stopped, whatever it carries");
    assert.deepEqual(page.errors, []);
  }
});
