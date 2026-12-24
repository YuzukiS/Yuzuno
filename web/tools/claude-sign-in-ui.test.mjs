import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// YN-283: a machine's Claude Code login as the Machines list, a machine's
// page, New agent and a failed Turn show it. An in-memory bundle: no Core,
// browser, SSH, Claude Code or web/dist writes; every machine and account
// here is made up.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "claude-sign-in-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {MachinesPage} from ${JSON.stringify(path.join(root, "src/MachinesPage.tsx"))};
import {ClaudeSignInSection, ClaudeSignInCard} from ${JSON.stringify(path.join(root, "src/ClaudeSignIn.tsx"))};
import {CodexSignIn} from ${JSON.stringify(path.join(root, "src/SignInLaunch.tsx"))};
import {signInView} from ${JSON.stringify(path.join(root, "src/claude-sign-in.ts"))};
const root=createRoot(document.getElementById('root'));
window.signInView=signInView;
window.renderMachines=(props)=>root.render(<MachinesPage {...props}/>);
window.renderSection=(props)=>root.render(<ClaudeSignInSection {...props}/>);
window.renderCard=(props)=>root.render(<ClaudeSignInCard {...props}/>);
window.renderCodex=(props)=>root.render(<CodexSignIn {...props}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "ClaudeSignInUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await tick();
  }
}
const NOW = Date.parse("2026-12-16T12:00:00Z");
const at = (msBefore) => new Date(NOW - msBefore).toISOString();
const claude = (signIn, extra = {}) => ({ harness: "claude", supported: true, found: signIn?.state !== "signedOut",
  version: "2.1.337 (Claude Code)", ...(signIn ? { signIn } : {}), ...extra });
const check = (harnesses, extra = {}) => ({ machineId: "m", startedAt: at(60e3), checkedAt: at(60e3), durationMs: 40, reachable: true,
  host: { hostname: "lab-host", platform: "Linux", home: "/home/lab", user: "lab" }, harnesses, ...extra });
const auth = (extra = {}) => ({ scope: "login", failure: null, plan: null, quota: null, others: [], ...extra });
// The week resets four days from now: a reading whose reset has passed is no reading of this week (claude-sign-in.ts).
const week = (leftPct, observedMsBefore = 30e3, extra = {}) => ({ source: "cswap", observedAt: at(observedMsBefore),
  stale: observedMsBefore > 600e3, account: { number: 2, fingerprint: "bb12" },
  week: { leftPct, resetsAt: new Date(Date.now() + 4 * 864e5).toISOString() }, ...extra });
const subscription = claude({ state: "signedIn", method: "claude.ai", provider: "firstParty", folder: "/home/lab/.claude" });
const plan = { value: "max", at: at(120e3), agentId: "a", agentName: "Mori" };

/** The app in jsdom, its page at `url`: an origin of its own by default, or
 * the Core host's own loopback. */
function mount(handler, url = "http://isolated.test/") {
  const calls = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", ...(init.body ? { body: JSON.parse(init.body) } : {}),
      key: init.headers?.["X-Yuzuno-Sign-In-Key"] });
    const answer = (await handler?.(url, init)) ?? {};
    const status = answer.__status ?? 200;
    const text = JSON.stringify({ ...answer, __status: undefined });
    return { ok: status < 400, status, json: async () => JSON.parse(text), text: async () => text };
  };
  window.eval(bundle);
  return { window, document: window.document, calls, errors, close: () => window.close() };
}
const facts = (view) => Object.fromEntries(view.facts);

test("one view of a machine's Claude Code login: each way it signs in, its plan and week, said apart", () => {
  const page = mount();
  try {
    const view = (machine, language = "en") => page.window.signInView({ kind: "local", ...machine }, language, NOW);
    // A subscription login, its plan as a session reported it, its account's week read now.
    const own = view({ lastCheck: check([subscription]), claudeAuth: auth({ plan, quota: week(64) }) });
    assert.equal(own.tone, "ok");
    assert.equal(own.method, "Claude subscription");
    assert.equal(own.row, "Claude subscription · Max · 64% of the week left");
    assert.match(own.state, /^Subscription sign-in found at the last check$/);
    assert.match(own.source, /^Core host · account week read /);
    assert.equal(facts(own)["Runs as"], "lab");
    assert.equal(facts(own)["Claude config"], "/home/lab/.claude");
    assert.equal(facts(own).Account, "claude-swap account #2 · bb12");
    assert.match(facts(own).Plan, /^Max \(reported by Mori, /);
    assert.equal(facts(own)["Account week left"], "64%");
    assert.equal(own.needsSignIn, false);
    // The same in Chinese.
    const zh = view({ lastCheck: check([subscription]), claudeAuth: auth({ plan, quota: week(64) }) }, "zh-Hans");
    assert.equal(zh.row, "Claude 订阅 · Max · 本周剩余 64%");
    assert.deepEqual(Array.from(zh.facts, ([label]) => label).slice(0, 7), ["执行用户", "Claude 配置", "账号标识", "套餐", "账户周剩余", "额度重置", "额度读数"]);

    // API billing is never a subscription: no plan, account or week, even with a week read.
    const key = view({ lastCheck: check([claude({ state: "signedIn", method: "api_key", provider: "firstParty", keySource: "ANTHROPIC_API_KEY" })]),
      claudeAuth: auth({ plan, quota: week(64) }) });
    assert.equal(key.method, "API key");
    assert.equal(key.row, "Claude · API key");
    assert.equal(key.state, "Uses API billing (ANTHROPIC_API_KEY)");
    assert.equal(key.source, "Core host · API billing");
    for (const label of ["Account", "Plan", "Account week left", "Week resets", "Week reading"]) assert.equal(facts(key)[label], "Not applicable", label);
    // A long-lived token and a cloud provider: said as what they are.
    const token = view({ lastCheck: check([claude({ state: "signedIn", method: "oauth_token", provider: "firstParty" })]), claudeAuth: auth({ plan }) });
    assert.equal(token.method, "OAuth token");
    assert.equal(facts(token).Plan, "Not reported");
    const cloud = view({ lastCheck: check([claude({ state: "signedIn", method: "claude.ai", provider: "bedrock" })]), claudeAuth: auth({ quota: week(64) }) });
    assert.equal(cloud.method, "Cloud · bedrock");
    assert.equal(facts(cloud)["Account week left"], "Not applicable");

    // Signed out: Core's reason, here once.
    const out = view({ lastCheck: check([claude({ state: "signedOut", method: "none" }, { error: "Claude Code on the Core host is not signed in for Core." })]) });
    assert.deepEqual([out.tone, out.method, out.row, out.needsSignIn], ["warn", "Needs sign-in", "Claude · Needs sign-in", true]);
    assert.equal(out.hint, "Claude Code on the Core host is not signed in for Core.");
    // A Turn that failed after a check that found a login is newer than it.
    const failure = { at: at(30e3), agentId: "a", agentName: "Mori", turnId: "t2", message: "OAuth session expired" };
    const failed = view({ lastCheck: check([subscription]), claudeAuth: auth({ failure }) });
    assert.deepEqual([failed.tone, failed.method, failed.needsSignIn], ["warn", "Needs sign-in", true]);
    assert.match(failed.state, /^A Turn could not sign in \(/);
    // A check after it that found a login: found, not yet confirmed by a Turn.
    const after = view({ lastCheck: check([subscription], { checkedAt: at(10e3) }), claudeAuth: auth({ failure }) });
    assert.equal(after.state, "Sign-in found after the failed Turn · not yet confirmed by a Turn");
    assert.equal(after.foundAfterFailure, true);

    // Unreachable, never checked, no CLI: no sign-in state is made up.
    const down = view({ lastCheck: check([], { reachable: false, error: "ssh: timed out" }) });
    assert.deepEqual([down.method, down.row], ["Unknown", null]);
    assert.match(down.state, /Couldn’t reach it at the last check/);
    const never = view({ lastCheck: null });
    assert.deepEqual([never.method, never.row, never.checkedAt], ["Not checked", null, undefined]);
    assert.equal(view({ lastCheck: check([]) }).method, "Not installed");
    // Old values are labelled: an old check, an old week reading not in the row.
    assert.match(view({ lastCheck: check([subscription], { checkedAt: at(2 * 3600e3) }) }).state, /may be out of date$/);
    const old = view({ lastCheck: check([subscription]), claudeAuth: auth({ plan, quota: week(21, 3 * 3600e3) }) });
    assert.equal(old.row, "Claude subscription · Max");
    assert.match(old.source, /last read 21% left \(.*\); that reading is old$/);
    assert.match(facts(old)["Week reading"], / · out of date$/);
    // A reading that couldn't tell says why; none read says so.
    const unknown = view({ lastCheck: check([subscription]), claudeAuth: auth({ quota: { source: "cswap", observedAt: at(30e3), stale: false,
      unknown: { code: "noActiveAccount", message: "claude-swap marks no account as this host's login", messageZh: "claude-swap 没有把任何账号标为这台主机的登录" } } }) });
    assert.equal(unknown.source, "Core host · claude-swap marks no account as this host's login");
    assert.equal(facts(view({ lastCheck: check([subscription]), claudeAuth: auth() }))["Week reading"], "No matching reading");
    // The machine's other logins, each by name.
    const others = view({ lastCheck: check([subscription]), claudeAuth: auth({ others: [
      { scope: "cswap:aa34", failure, plan: null, quota: week(10, 30e3, { account: { number: 1, fingerprint: "aa34" } }) },
      { scope: "key:anthropic", failure: null, plan, quota: null }] }) }).others;
    assert.equal(others[0].name, "claude-swap account #1 · aa34");
    assert.match(others[0].line, /^a Turn could not sign in \(.*\) · 10% of the account week left$/);
    assert.equal(others[0].failed, true);
    assert.equal(others[1].name, "Routing key anthropic");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("the Machines list and a machine's page show the login once, its details on request", async () => {
  const hint = "Claude Code is installed there but not logged in for SSH sessions.";
  const machines = [
    { id: "local", name: "Core host", kind: "local", defaultCwd: "/home/lab", lastCheck: check([subscription], { checkedAt: new Date().toISOString() }),
      claudeAuth: auth({ plan, quota: { ...week(64), observedAt: new Date().toISOString() } }) },
    { id: "mini", name: "Lab mini", kind: "ssh", target: "lab-mini", codex: "codex", defaultCwd: "/Users/lab",
      lastCheck: check([claude({ state: "signedOut", method: "none" }, { error: hint })], { machineId: "mini", checkedAt: new Date().toISOString() }),
      claudeAuth: auth() },
  ];
  const page = mount((url) => (url.endsWith("/machines") ? { machines } : undefined));
  try {
    page.window.renderMachines({ open: true, agents: [], projects: [], revision: 0, onOpenAgent() {} });
    const row = (id) => page.document.querySelector(`[data-machine-row="${id}"]`);
    await until(() => row("mini"), "the list");
    assert.match(row("local").querySelector(".claude-sign-in-row.ok").textContent, /^Claude subscription · Max · 64% of the week left$/);
    assert.equal(row("mini").querySelector(".claude-sign-in-row.warn").textContent, "Claude · Needs sign-in");
    row("mini").click();
    const card = () => page.document.querySelector('[data-machine-id="mini"]');
    await until(card, "the machine's page");
    const section = card().querySelector('[data-claude-sign-in="detail"]');
    assert.match(section.textContent, /Claude sign-in.*Needs sign-in/);
    assert.match(section.querySelector("p").textContent, /^Not signed in at the last check · SSH · no week reading for this login$/);
    // Its reason once: in the section, not again under the check.
    assert.equal(card().textContent.split(hint).length - 1, 1);
    assert.equal(card().querySelector(".last-check-error"), null);
    // The details on request.
    assert.equal(section.querySelector("dl"), null);
    const more = [...section.querySelectorAll("button")].find((b) => /Subscription details/.test(b.textContent));
    assert.equal(more.getAttribute("aria-expanded"), "false");
    more.click();
    await until(() => section.querySelector("dl"), "the details");
    assert.equal(more.getAttribute("aria-expanded"), "true");
    const shown = Object.fromEntries([...section.querySelectorAll("dl > div")].map((d) => [d.querySelector("dt").textContent, d.querySelector("dd").textContent]));
    assert.deepEqual(shown, { "Runs as": "lab", "Claude config": "Not reported", Account: "Not reported", Plan: "Not reported",
      "Account week left": "Unknown", "Week resets": "Unknown", "Week reading": "No matching reading" });
    // Only reads: no check, sign-in or anything else asked of Core.
    assert.deepEqual(page.calls.filter((c) => c.method !== "GET"), []);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("New agent's section names the machine and has no details", async () => {
  const page = mount();
  try {
    page.window.renderSection({ place: "create", language: "zh-Hans", now: NOW,
      machine: { id: "mini", name: "Lab mini", kind: "ssh", defaultCwd: "/", lastCheck: check([subscription]), claudeAuth: auth({ plan }) } });
    await until(() => page.document.querySelector('[data-claude-sign-in="create"]'), "the section");
    const section = page.document.querySelector('[data-claude-sign-in="create"]');
    assert.match(section.textContent, /Claude 认证.*Claude 订阅/);
    assert.equal(section.querySelector("p").textContent, "上次检查找到订阅登录 · Lab mini");
    assert.equal(section.querySelector("button"), null);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a failed Turn's card: an earlier Turn only says it; another login's Turn says whose and checks nothing", async () => {
  const error = { message: "Invalid API key · Please run /login", kind: "claudeSignIn", machineId: "local" };
  const agent = { id: "a", name: "Mori", harness: "claude" };
  const turn = { id: "t2", status: "failed", items: [], error, _yuzunoCompletedAt: NOW - 60e3 };
  const failure = { at: at(60e3), agentId: "a", agentName: "Mori", turnId: "t2", message: error.message };
  const machines = [{ id: "local", name: "Core host", kind: "local", defaultCwd: "/", lastCheck: check([subscription]),
    claudeAuth: auth({ others: [{ scope: "cswap:aa34", failure, plan: null, quota: week(10, 30e3, { account: { number: 1, fingerprint: "aa34" } }) }] }) }];
  const page = mount((url) => (url.endsWith("/machines") ? { machines } : undefined));
  const drafts = [];
  try {
    // An earlier Turn: its words and machine only, nothing read or offered.
    page.window.renderCard({ agent, turn, error, latest: false, text: "Run it again.", language: "en", onDraft: (...a) => drafts.push(a) });
    await until(() => page.document.querySelector('[data-claude-sign-in="chat"]'), "the card");
    const card = () => page.document.querySelector('[data-claude-sign-in="chat"]');
    assert.match(card().textContent, /^\s*Claude Code couldn’t sign in.*Core host.*Invalid API key · Please run \/login$/);
    assert.equal(card().querySelector("button"), null);
    await tick(30);
    assert.deepEqual(page.calls, []);
    // The latest, in a claude-swap account's login: whose it is, no machine check, the message back on request.
    page.window.renderCard({ agent, turn, error, latest: true, text: "Run it again.", hasFiles: true, language: "en", onDraft: (...a) => drafts.push(a) });
    await until(() => /claude-swap account #1 · aa34/.test(card().textContent), "whose login");
    assert.match(card().textContent, /checking the machine doesn’t check it/);
    assert.equal([...card().querySelectorAll("button")].find((b) => /Check sign-in again/.test(b.textContent)), undefined);
    assert.match(card().textContent, /Its text only: add its files again yourself\./);
    [...card().querySelectorAll("button")].find((b) => /Put the failed message back/.test(b.textContent)).click();
    await until(() => drafts.length === 1, "the text put back");
    assert.deepEqual(drafts, [["a", "Run it again.", "claude-sign-in:t2"]]);
    assert.deepEqual(page.calls.filter((c) => c.method !== "GET"), [], "nothing checked or sent");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

// Signing in from Yuzuno (YN-283): Core's sign-in routes stood in for here.
const dialog = (page) => page.document.querySelector('[data-sign-in="dialog"]');
const box = (page) => page.document.querySelector(".sign-in-dialog");
function press(root, text) {
  const button = [...root.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
  assert.ok(button, `a button "${text}"`);
  button.click();
}
const fields = (root) => root.querySelectorAll("input, textarea, select, [contenteditable]").length;

const LINK = "https://claude.ai/oauth/authorize?z-SyntheticChallenge0123456789abcdefghijklmnopq";
const CODE = "SyntheticCode0123#SyntheticState4567";
/** Types into a React field as a user would. */
function type(page, input, value) {
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set.call(input, value);
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
}
const codeField = (page) => box(page)?.querySelector('[data-sign-in="claude-code"] input');

test("where Core takes the code (tests and the isolated preview), a machine's Claude sign-in starts only on consent, shows Anthropic's page to the page that started it, and passes its code on once", async () => {
  const hint = "Claude Code is installed there but not logged in for SSH sessions.";
  const mini = { id: "mini", name: "Lab mini", kind: "ssh", target: "lab-mini", codex: "codex", defaultCwd: "/Users/lab",
    lastCheck: check([claude({ state: "signedOut", method: "none", folder: "/Users/lab/.claude" }, { error: hint })], { machineId: "mini" }),
    claudeAuth: auth() };
  const KEY = "a".repeat(64);
  const launch = (phase, extra = {}) => ({ id: "l1", machineId: "mini", harness: "claude", phase, startedAt: at(0),
    deadline: new Date(Date.now() + 600e3).toISOString(), ...extra });
  const asking = (extra = {}) => launch("waiting", { authorize: { url: LINK }, ...extra });
  let current = null;
  let post = () => { current = asking(); return { launch: launch("starting"), key: KEY }; };
  let given = () => { current = launch("verifying"); return { launch: current }; };
  const page = mount((url, init) => {
    if (url.endsWith("/api/machines/mini/sign-in") && init.method === "POST") return post();
    if (url.endsWith("/api/machines/mini/sign-in")) {
      if (!current) return { launches: [], takesCode: true };
      const { authorize, ...rest } = current;
      return { launches: [init.headers?.["X-Yuzuno-Sign-In-Key"] === KEY ? current : rest], takesCode: true };
    }
    if (/\/api\/machines\/mini\/sign-in\/[^/]+\/code$/.test(url)) return given();
    const cancelled = url.match(/\/api\/machines\/mini\/sign-in\/([^/]+)$/);
    if (cancelled && init.method === "DELETE") {
      current = launch("cancelled", { id: cancelled[1], reason: "cancelled", exitCode: 143, endedAt: at(0) });
      return { launch: current };
    }
  });
  const sent = () => page.calls.filter((c) => c.url.endsWith("/code")).map((c) => [c.url, c.body, c.key]);
  try {
    page.window.renderSection({ place: "detail", machine: mini, language: "en", now: NOW });
    const section = () => page.document.querySelector('[data-claude-sign-in="detail"]');
    await until(() => section()?.querySelector('[data-sign-in="open"]'), "the sign-in button");
    assert.equal(section().querySelector('[data-sign-in="open"]').textContent, "Sign in to Claude subscription");
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page), "the dialog");
    assert.equal(dialog(page).dataset.phase, "consent");
    assert.match(box(page).textContent, /Sign in to Claude subscription on Lab mini/);
    assert.match(box(page).textContent, /Lab mini · lab · \/Users\/lab\/\.claude/);
    assert.match(box(page).textContent, /Let Yuzuno start one official Claude Code sign-in on this machine for you\?/);
    assert.match(box(page).textContent, /Paste it here and Yuzuno types it once into that same Claude Code, which finishes the sign-in and keeps it\. Yuzuno doesn't keep the code\./);
    assert.equal(box(page).querySelector("code").textContent, "claude auth login --claudeai");
    assert.equal(fields(box(page)), 0, "nothing is asked for before consent");
    assert.deepEqual(page.calls.filter((c) => c.method !== "GET"), [], "nothing starts before consent");

    press(box(page), "Authorize and start");
    await until(() => box(page)?.querySelector('[data-sign-in="claude-page"]'), "Anthropic's page", 8000);
    assert.deepEqual(page.calls.filter((c) => c.method === "POST").map((c) => [c.url, c.body]), [["/api/machines/mini/sign-in", { harness: "claude" }]]);
    assert.ok(page.calls.some((c) => c.method === "GET" && c.url.endsWith("/mini/sign-in") && c.key === KEY), "read back with its own key");
    const link = box(page).querySelector('[data-sign-in="claude-page"]');
    assert.equal(link.getAttribute("href"), LINK);
    assert.equal(link.getAttribute("target"), "_blank");
    assert.equal(link.getAttribute("rel"), "noopener noreferrer");
    assert.equal(link.textContent, "Open Anthropic's sign-in pageclaude.ai");
    assert.match(box(page).textContent, /1\. Open Anthropic's sign-in page and sign in\.Open Anthropic's sign-in pageclaude\.ai2\. Paste the code Anthropic's page shows, before /);
    assert.match(box(page).textContent, /The code goes once to Claude Code on Lab mini; Yuzuno doesn't keep it\./);
    assert.equal(fields(box(page)), 1, "one field: the code");
    const field = codeField(page);
    assert.deepEqual([field.type, field.getAttribute("autocomplete"), field.getAttribute("spellcheck"), field.getAttribute("name")],
      ["text", "off", "false", null]);

    // Closing doesn't cancel: the section says it goes on, and opens it again with its link.
    press(box(page), "Close (the sign-in goes on)");
    await until(() => !dialog(page), "the dialog closed");
    await until(() => section().querySelector('[data-sign-in="going"]'), "in progress");
    assert.match(section().querySelector('[data-sign-in="going"]').textContent, /^Sign-in in progress/);
    assert.equal(page.calls.filter((c) => c.method === "DELETE").length, 0);
    press(section().querySelector('[data-sign-in="going"]'), "View");
    await until(() => box(page)?.querySelector('[data-sign-in="claude-page"]'), "the dialog again, its link shown");

    // Not the whole code: said here, and nothing is sent.
    type(page, codeField(page), "SyntheticCode0123");
    press(box(page), "Finish sign-in");
    await until(() => box(page).querySelector('[data-sign-in="code-hint"]'), "the hint");
    assert.match(box(page).querySelector('[data-sign-in="code-hint"]').textContent, /That isn't the whole code: copy all of it, including the # in the middle\./);
    assert.deepEqual(sent(), []);

    // The whole code, pasted with a line end: sent once, trimmed, with this page's key, the field emptied at once.
    type(page, codeField(page), `  ${CODE}\n`);
    assert.equal(box(page).querySelector('[data-sign-in="code-hint"]'), null, "typing again clears the hint");
    press(box(page), "Finish sign-in");
    await until(() => dialog(page)?.dataset.phase === "verifying", "verifying", 8000);
    assert.deepEqual(sent(), [["/api/machines/mini/sign-in/l1/code", { code: CODE }, KEY]]);
    assert.match(box(page).textContent, /Checking that the CLI is signed in…/);
    assert.doesNotMatch(page.document.body.innerHTML, /SyntheticCode0123|SyntheticState4567/, "the code is nowhere on the page");

    // Claude Code asked again: the dialog waits for another, saying why, its field empty.
    current = asking({ reason: "claudeCodeIncomplete" });
    await until(() => box(page)?.querySelector('[data-sign-in="code-hint"]'), "asked again", 8000);
    assert.match(box(page).querySelector('[data-sign-in="code-hint"]').textContent, /Claude Code asked for the whole code again/);
    assert.equal(codeField(page).value, "");

    // Core refuses a code it isn't waiting for: said in this page's words.
    given = () => ({ __status: 409, error: "This sign-in is not waiting for a code", code: "sign_in_not_asking" });
    type(page, codeField(page), CODE);
    press(box(page), "Finish sign-in");
    await until(() => box(page).querySelector('[role="alert"].inline-error'), "the refusal");
    assert.equal(box(page).querySelector('[role="alert"].inline-error').textContent, "This sign-in isn't waiting for a code any more.");
    assert.equal(codeField(page).value, "", "a sent code isn't kept, even when refused");

    // Signed in: then the machine is checked again.
    given = () => { current = launch("verifying"); return { launch: current }; };
    type(page, codeField(page), CODE);
    press(box(page), "Finish sign-in");
    await until(() => dialog(page)?.dataset.phase === "verifying", "verifying again", 8000);
    current = launch("signedIn", { account: { signedIn: true, method: "claude.ai", provider: "firstParty" }, endedAt: at(0), checked: true });
    await until(() => /The machine was checked again\./.test(box(page).textContent), "signed in and checked", 8000);
    assert.match(box(page).textContent, /Claude Code on Lab mini reports it is signed in \(claude\.ai\)\./);
    assert.equal(sent().length, 3);
    press(box(page), "Back to the page");
    await until(() => !dialog(page), "closed");

    // Refused by Anthropic, expired, a link not Anthropic's, or a page that came back but didn't finish: said so, nothing shown or asked for.
    for (const [id, ended, words] of [
      ["l2", { phase: "failed", reason: "claudeLoginFailed", message: "Invalid authorization code …" },
        /Anthropic didn't accept that code, so Claude Code on Lab mini isn't signed in\. Start again for a new link and code\.The CLI said: Invalid authorization code …/],
      ["l3", { phase: "expired", reason: "claudeCodeExpired", message: "Authorization code … has expired" }, /This sign-in expired.*The code is no longer valid/],
      ["l4", { phase: "failed", reason: "claudeUnverifiedPage", unverifiedHost: "claude.example.test" },
        /Claude Code on Lab mini gave a sign-in link on claude\.example\.test, not Anthropic's own page \(claude\.ai\)\. Yuzuno didn't show it, and stopped this sign-in\./],
      ["l5", { phase: "failed", reason: "claudeUnreadable" }, /asked for a code without a sign-in link Yuzuno could read/],
      ["l7", { phase: "failed", reason: "claudeReturnFailed", message: "Invalid state parameter" },
        /Anthropic's page came back, but Claude Code on Lab mini couldn't finish the sign-in, so it isn't signed in\. Start again for a new link\.The CLI said: Invalid state parameter/],
    ]) {
      post = () => { current = launch(ended.phase, { id, ...ended, endedAt: at(0) }); return { launch: launch("starting", { id }), key: KEY }; };
      section().querySelector('[data-sign-in="open"]').click();
      await until(() => dialog(page)?.dataset.phase === "consent", `consent for ${id}`);
      press(box(page), "Authorize and start");
      await until(() => words.test(box(page)?.textContent ?? ""), `${id} said`, 8000);
      assert.equal(box(page).querySelector('[data-sign-in="claude-page"]'), null);
      assert.equal(fields(box(page)), 0);
      press(box(page), "Start again");
      await until(() => dialog(page)?.dataset.phase === "consent", "consent again");
      press(box(page), "Cancel");
      await until(() => !dialog(page), "closed");
    }

    // One already running, started on another page: neither its link nor a field here.
    post = () => { current = asking({ id: "l6" });
      return { __status: 409, error: "A sign-in is already running", code: "sign_in_running", launch: launch("waiting", { id: "l6" }) }; };
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page)?.dataset.phase === "consent", "consent");
    press(box(page), "Authorize and start");
    await until(() => box(page)?.querySelector('[data-sign-in="elsewhere"]'), "another page's sign-in", 8000);
    assert.match(box(page).textContent, /This sign-in was started on another page, or before this page reloaded/);
    assert.equal(box(page).querySelector('[data-sign-in="claude-page"]'), null);
    assert.equal(fields(box(page)), 0);
    press(box(page), "Cancel sign-in");
    await until(() => dialog(page)?.dataset.phase === "cancelled", "cancelled");
    assert.equal(sent().length, 3, "no code went to a sign-in another page started");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

const RETURN = "https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code"
  + "&redirect_uri=http%3A%2F%2Flocalhost%3A43123%2Fcallback&code_challenge=SyntheticChallenge&state=SyntheticState";
/** The check address Core gives the page that started launch `id` (Core's `reach`). */
const checkOf = (id) => `http://localhost:43999/yuzuno-reach/${(id === "r1" ? "c" : "d").repeat(64)}`;
const CORE_HOST = "http://127.0.0.1:4318/";
const ELSEWHERE = "http://lab-core.example.test:4318/";
const UNSUPPORTED = "Yuzuno Core couldn't confirm that this browser is on the computer it runs on (a page opened through a tunnel, say), so the sign-in can't come back to Claude Code on Lab mini by itself from here, and no link is given. Signing in this way isn't supported here yet. Cancel this sign-in and start it in a browser on the computer Yuzuno Core runs on.";

/** A Core that gives the return link only once the page that started a launch opened that launch's
 * check and Core saw it: `answer` says what a request to the check meets (Core here, another HTTP
 * service at this browser's own localhost, or nothing). */
function checkingCore(launch, { answer = "core", takesCode = false, extra = {} } = {}) {
  const core = { current: null, answer, reached: new Set(), post: null };
  core.post = () => { core.current = launch("waiting", { ...extra }); return { launch: launch("starting"), key: "b".repeat(64) }; };
  core.handler = (path, init) => {
    if (path.startsWith("http://localhost:")) {
      if (core.answer === "nothing") throw new TypeError("Failed to fetch");
      const seen = core.current && path === checkOf(core.current.id);
      if (core.answer === "core" && seen) core.reached.add(core.current.id);
      return {};
    }
    if (path.endsWith("/api/machines/mini/sign-in") && init.method === "POST") return core.post();
    if (path.endsWith("/api/machines/mini/sign-in")) {
      const now = core.current;
      const shown = now?.phase === "waiting"
        ? { ...now, ...(core.reached.has(now.id) ? { returnPage: { url: RETURN } } : { reach: { url: checkOf(now.id) } }) } : now;
      return { launches: shown ? [shown] : [], takesCode };
    }
    const cancelled = path.match(/\/api\/machines\/mini\/sign-in\/([^/]+)$/);
    if (cancelled && init.method === "DELETE") {
      core.current = launch("cancelled", { id: cancelled[1], reason: "cancelled", exitCode: 143, endedAt: at(0) });
      return { launch: core.current };
    }
  };
  return core;
}

test("as users run it, no code: on the Core host the link comes only once Core saw this browser open this sign-in's check there, and it comes back by itself; any other answer gives no link; elsewhere nothing starts", async () => {
  const mini = { id: "mini", name: "Lab mini", kind: "ssh", target: "lab-mini", codex: "codex", defaultCwd: "/Users/lab",
    lastCheck: check([claude({ state: "signedOut", method: "none", folder: "/Users/lab/.claude" })], { machineId: "mini" }),
    claudeAuth: auth() };
  const KEY = "b".repeat(64);
  const launch = (phase, extra = {}) => ({ id: "r1", machineId: "mini", harness: "claude", phase, startedAt: at(0),
    deadline: new Date(Date.now() + 600e3).toISOString(), ...extra });
  const open = async (page, where) => {
    page.window.renderSection({ place: "detail", machine: mini, language: "en", now: NOW });
    const section = () => page.document.querySelector('[data-claude-sign-in="detail"]');
    await until(() => section()?.querySelector('[data-sign-in="open"]'), `${where}: the sign-in button`);
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page), `${where}: the dialog`);
    return section;
  };
  // A page served on the Core host: Core saw this browser at the check, another HTTP service at
  // this browser's own localhost answered it, or nothing did.
  for (const answer of ["core", "another service", "nothing"]) {
    const core = checkingCore(launch, { answer });
    const page = mount(core.handler, CORE_HOST);
    const unsupported = async (what) => {
      await until(() => box(page)?.querySelector('[data-sign-in="unreachable"]'), `${what}: said so`, 8000);
      assert.equal(box(page).querySelector('[data-sign-in="unreachable"]').textContent, UNSUPPORTED);
      assert.deepEqual([box(page).querySelector('[data-sign-in="claude-return"]'), fields(box(page))], [null, 0], `${what}: no link`);
      const stop = [...box(page).querySelectorAll("button")].find((button) => button.textContent === "Cancel sign-in");
      assert.equal(stop.className, "primary-button");
      stop.click();
      await until(() => dialog(page)?.dataset.phase === "cancelled", `${what}: cancelled`);
    };
    try {
      const section = await open(page, answer);
      assert.match(box(page).textContent, /Open it in a browser on this computer and sign in: the page comes back to that same Claude Code, which finishes the sign-in and keeps it\. No code passes through Yuzuno\./);
      assert.doesNotMatch(box(page).textContent, /code to paste/);
      press(box(page), "Authorize and start");
      const probes = () => page.calls.filter((c) => c.url.startsWith("http://localhost:"));
      if (answer === "core") {
        await until(() => box(page)?.querySelector('[data-sign-in="claude-return"]'), `${answer}: the link`, 8000);
        const back = box(page).querySelector('[data-sign-in="claude-return"]');
        assert.deepEqual([back.getAttribute("href"), back.getAttribute("target"), back.getAttribute("rel"), back.textContent],
          [RETURN, "_blank", "noopener noreferrer", "Open Anthropic's sign-in pageclaude.com"]);
        assert.match(box(page).textContent, /Open Anthropic's sign-in page and sign in\. It comes back to Claude Code on Lab mini by itself, and Yuzuno checks Lab mini again\.Open Anthropic's sign-in pageclaude\.comNo code passes through Yuzuno: Claude Code on Lab mini finishes the sign-in with Anthropic and keeps it\./);
        assert.deepEqual([box(page).querySelector('[data-sign-in="claude-instead"]'), box(page).querySelector('[data-sign-in="claude-page"]'), fields(box(page))],
          [null, null, 0], "no code, nor a link that ends in one");
        // Asked once, at Core's check for this sign-in, sending nothing; never at the CLI's address.
        assert.deepEqual(probes(), [{ url: checkOf("r1"), method: "GET", key: undefined }]);
        // It came back: signed in, the machine checked again, no code sent.
        core.current = launch("signedIn", { account: { signedIn: true, method: "claude.ai", provider: "firstParty" }, endedAt: at(0), checked: true });
        await until(() => /The machine was checked again\./.test(box(page)?.textContent ?? ""), "signed in by itself", 8000);
        assert.equal(page.calls.filter((c) => c.url.endsWith("/code")).length, 0);
        press(box(page), "Back to the page");
        await until(() => !dialog(page), "closed");
        // A later sign-in, its check answered by something else: the earlier one's link is not its own.
        core.answer = "another service";
        core.post = () => { core.current = launch("waiting", { id: "r2" }); return { launch: launch("starting", { id: "r2" }), key: KEY }; };
        section().querySelector('[data-sign-in="open"]').click();
        await until(() => dialog(page)?.dataset.phase === "consent", "consent for r2");
        press(box(page), "Authorize and start");
        await unsupported("a later sign-in");
        assert.deepEqual(probes().map((c) => c.url), [checkOf("r1"), checkOf("r2")]);
        press(box(page), "Close");
        await until(() => !dialog(page), "closed");
        // Ended with no way back: said why, with nothing more to try here.
        for (const [id, reason, words, extra] of [
          ["n1", "claudeNoReturn", /Claude Code on Lab mini gave no link that comes back to it by itself, so this sign-in was stopped\. This version of Yuzuno doesn't take the code Anthropic's page shows instead\./],
          ["n2", "claudeReturnPortTaken", /The port Claude Code on Lab mini comes back to is already in use on the computer Yuzuno Core runs on, so this sign-in was stopped\. Starting again gives Claude Code a new port\./],
          ["n3", "claudeReturnForwardFailed", /Yuzuno couldn't keep the address the sign-in comes back to forwarded from Lab mini to the computer Yuzuno Core runs on over SSH, so this sign-in was stopped\. Check that Lab mini allows SSH port forwarding \(AllowTcpForwarding\)\./],
          ["n4", "claudeReturnPortUnknown", /Yuzuno couldn't tell whether the port Claude Code on Lab mini comes back to is free on the computer Yuzuno Core runs on, so this sign-in was stopped\. Start again\./],
          // A contained machine's folders refused at the start: which and why, said once, not as the CLI's words.
          ["n5", "foldersRefused", /The folders Yuzuno keeps for Claude's sessions on Lab mini can't be used, so Claude Code wasn't started and nothing was signed in\. Why: \/home\/lab\/\.yuzuno\/xdg must be private\. Fix that folder on Lab mini, check the machine again, then sign in\./,
            { message: "/home/lab/.yuzuno/xdg must be private" }],
        ]) {
          core.post = () => { core.current = launch("failed", { id, reason, endedAt: at(0), ...(extra ?? {}) }); return { launch: launch("starting", { id }), key: KEY }; };
          section().querySelector('[data-sign-in="open"]').click();
          await until(() => dialog(page)?.dataset.phase === "consent", `consent for ${id}`);
          press(box(page), "Authorize and start");
          await until(() => words.test(box(page)?.textContent ?? ""), `${id} said`, 8000);
          assert.equal(fields(box(page)), 0);
          assert.doesNotMatch(box(page).textContent, /stopped before it finished|The CLI said/, `${id}: its own reason`);
          press(box(page), "Close");
          await until(() => !dialog(page), "closed");
        }
      } else {
        // An answer from anything but Core, or none: no link, said so, Cancel first.
        await unsupported(answer);
        assert.deepEqual(probes(), [{ url: checkOf("r1"), method: "GET", key: undefined }]);
      }
      assert.deepEqual(page.calls.filter((c) => /callback|:43123/.test(c.url)), [], "never the CLI's address");
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  }

  // A phone or another computer: said what this version does from there, and nothing starts.
  for (const language of ["en", "zh-Hans"]) {
    const page = mount((path) => path.endsWith("/api/machines/mini/sign-in") ? { launches: [], takesCode: false } : undefined, ELSEWHERE);
    try {
      page.window.renderSection({ place: "detail", machine: mini, language, now: NOW });
      const section = () => page.document.querySelector('[data-claude-sign-in="detail"]');
      await until(() => section()?.querySelector('[data-sign-in="open"]'), `${language}: the sign-in button`);
      section().querySelector('[data-sign-in="open"]').click();
      await until(() => box(page)?.querySelector('[data-sign-in="not-here"]'), `${language}: not from here`);
      assert.match(box(page).textContent, language === "en"
        ? /Claude Code on Lab mini can't be signed in from this device yet\. After you sign in, Anthropic's page sends the browser back to Claude Code at localhost on the computer Yuzuno Core runs on, and only a browser on that computer gets there\. Open Yuzuno in a browser on that computer and sign in there; this page shows the result once Lab mini is checked again\.This version of Yuzuno doesn't take the code Anthropic's page can show instead\./
        : /暂时无法在这台设备上为 Lab mini 的 Claude Code 登录。.*请在那台电脑的浏览器中打开 Yuzuno 登录；重新检查 Lab mini 后，这里会显示结果。这一版 Yuzuno 不接收 Anthropic 页面可能显示的代码。/);
      assert.deepEqual([...box(page).querySelectorAll("button")].map((button) => button.textContent || button.getAttribute("aria-label")).filter((name) => name !== "Close" && name !== "关闭"), [], "only Close");
      assert.equal(fields(box(page)), 0);
      assert.deepEqual(page.calls.filter((c) => c.method !== "GET"), [], "nothing starts");
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  }
});

test("where Core takes the code (the isolated preview): on the Core host the code is folded under the link that comes back; elsewhere the code", async () => {
  const mini = { id: "mini", name: "Lab mini", kind: "ssh", target: "lab-mini", codex: "codex", defaultCwd: "/Users/lab",
    lastCheck: check([claude({ state: "signedOut", method: "none", folder: "/Users/lab/.claude" })], { machineId: "mini" }),
    claudeAuth: auth() };
  const launch = (phase, extra = {}) => ({ id: "r1", machineId: "mini", harness: "claude", phase, startedAt: at(0),
    deadline: new Date(Date.now() + 600e3).toISOString(), ...extra });
  for (const [where, url] of [["the Core host", CORE_HOST], ["another device", ELSEWHERE]]) {
    const core = checkingCore(launch, { takesCode: true, extra: { authorize: { url: LINK } } });
    const page = mount(core.handler, url);
    try {
      page.window.renderSection({ place: "detail", machine: mini, language: "en", now: NOW });
      const section = () => page.document.querySelector('[data-claude-sign-in="detail"]');
      await until(() => section()?.querySelector('[data-sign-in="open"]'), `${where}: the sign-in button`);
      section().querySelector('[data-sign-in="open"]').click();
      await until(() => dialog(page), `${where}: the dialog`);
      // The consent says which way it goes, from where.
      assert.match(box(page).textContent, where === "the Core host"
        ? /Open it on this computer and sign in: the page comes back to that same Claude Code, which finishes the sign-in and keeps it\. If it can't come back, Anthropic's page shows a code to paste here instead\./
        : /Open it on this device and sign in; Anthropic's page then shows a code\. Paste it here/);
      press(box(page), "Authorize and start");
      await until(() => box(page)?.querySelector('[data-sign-in="claude-page"]'), `${where}: the links`, 8000);
      const back = box(page).querySelector('[data-sign-in="claude-return"]');
      const instead = box(page).querySelector('[data-sign-in="claude-instead"]');
      if (where === "the Core host") {
        assert.equal(back.getAttribute("href"), RETURN);
        // The link with a code, folded: for a page that doesn't come back.
        assert.equal(instead.open, false);
        assert.equal(instead.querySelector("summary").textContent, "The page didn't come back? Use a code instead");
        assert.ok(instead.contains(codeField(page)) && instead.contains(box(page).querySelector('[data-sign-in="claude-page"]')));
        assert.doesNotMatch(box(page).textContent, /Opened from Yuzuno on the computer Core runs on/);
        assert.deepEqual(page.calls.filter((c) => c.url.startsWith("http://localhost:")).map((c) => c.url), [checkOf("r1")]);
        core.current = launch("signedIn", { account: { signedIn: true, method: "claude.ai", provider: "firstParty" }, endedAt: at(0), checked: true });
        await until(() => /The machine was checked again\./.test(box(page)?.textContent ?? ""), "signed in by itself", 8000);
        assert.equal(page.calls.filter((c) => c.url.endsWith("/code")).length, 0);
      } else {
        // A phone or another computer can't be sent back to the Core host: the code, and no check opened.
        assert.equal(back, null);
        assert.equal(instead, null);
        assert.equal(fields(box(page)), 1);
        assert.match(box(page).textContent, /The code goes once to Claude Code on Lab mini; Yuzuno doesn't keep it\. Opened from Yuzuno on the computer Core runs on, the sign-in comes back by itself, with no code\./);
        assert.deepEqual(page.calls.filter((c) => c.url.startsWith("http://localhost:")), []);
      }
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  }
});

test("where Core takes the code, a Claude code typed for one machine reaches that machine's sign-in only, and never another's", async () => {
  const lab = (id, name) => ({ id, name, kind: "ssh", target: `lab-${id}`, codex: "codex", defaultCwd: "/home/lab",
    lastCheck: check([claude({ state: "signedOut", method: "none", folder: "/home/lab/.claude" })], { machineId: id }), claudeAuth: auth() });
  const A = lab("ma", "Lab A");
  const B = lab("mb", "Lab B");
  const keys = { ma: "e".repeat(64), mb: "f".repeat(64) };
  const codes = { ma: "CodeForMachineA#StateA0001", mb: "CodeForMachineB#StateB0002" };
  const launchOf = (machine, phase, extra = {}) => ({ id: `${machine}-1`, machineId: machine, harness: "claude", phase,
    startedAt: at(0), deadline: new Date(Date.now() + 600e3).toISOString(), ...extra });
  const now = { ma: null, mb: null };
  const holding = new Set();
  const held = [];
  const answer = (machine, kind, init) => {
    if (kind === "start") {
      now[machine] = launchOf(machine, "waiting", { authorize: { url: LINK } });
      return { launch: launchOf(machine, "starting"), key: keys[machine] };
    }
    if (kind === "code") {
      now[machine] = launchOf(machine, "verifying");
      return { launch: now[machine] };
    }
    if (!now[machine]) return { launches: [], takesCode: true };
    const { authorize, ...rest } = now[machine];
    return { launches: [init.headers?.["X-Yuzuno-Sign-In-Key"] === keys[machine] ? now[machine] : rest], takesCode: true };
  };
  const page = mount((url, init) => {
    const [, machine, tail] = url.match(/\/api\/machines\/([^/]+)\/sign-in(.*)$/) ?? [];
    if (!machine) return undefined;
    const kind = tail.endsWith("/code") ? "code" : init.method === "POST" ? "start" : "read";
    if (holding.has(`${kind} ${machine}`)) return new Promise((resolve) => held.push({ machine, kind, let: resolve }));
    return answer(machine, kind, init);
  });
  const section = () => page.document.querySelector('[data-claude-sign-in="detail"]');
  const sent = () => page.calls.filter((c) => c.url.endsWith("/code")).map((c) => [c.url, c.body.code, c.key]);
  const begin = async (machine) => {
    page.window.renderSection({ place: "detail", machine, language: "en", now: NOW });
    await until(() => section()?.querySelector('[data-sign-in="open"]'), `${machine.name}'s button`);
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page)?.dataset.phase === "consent", `${machine.name}'s consent`);
    press(box(page), "Authorize and start");
    await until(() => codeField(page), `${machine.name}'s field`, 8000);
  };
  try {
    // A code typed for A, not sent, doesn't follow the page to B, nor come back with A.
    await begin(A);
    type(page, codeField(page), codes.ma);
    page.window.renderSection({ place: "detail", machine: B, language: "en", now: NOW });
    await until(() => !dialog(page), "A's dialog closed with A");
    await until(() => section()?.querySelector('[data-sign-in="open"]'), "B's button");
    assert.doesNotMatch(page.document.body.innerHTML, /CodeForMachineA/);
    page.window.renderSection({ place: "detail", machine: A, language: "en", now: NOW });
    await until(() => section()?.querySelector('[data-sign-in="going"]'), "A's sign-in in progress");
    press(section().querySelector('[data-sign-in="going"]'), "View");
    await until(() => codeField(page), "A's field again", 8000);
    assert.equal(codeField(page).value, "", "the code typed before isn't kept");

    // A's code, sent and slow to answer; the page moves to B meanwhile. It went to A's launch with A's key only.
    holding.add("code ma");
    type(page, codeField(page), codes.ma);
    press(box(page), "Finish sign-in");
    await until(() => held.length === 1, "A's code sent");
    await begin(B);
    holding.clear();
    held.shift().let({ launch: launchOf("ma", "verifying") });
    await tick(150);
    assert.equal(dialog(page)?.dataset.phase, "waiting", "A's late answer doesn't move B's dialog");
    assert.equal(codeField(page).value, "");
    type(page, codeField(page), codes.mb);
    press(box(page), "Finish sign-in");
    await until(() => dialog(page)?.dataset.phase === "verifying", "B verifying", 8000);
    assert.deepEqual(sent(), [["/api/machines/ma/sign-in/ma-1/code", codes.ma, keys.ma], ["/api/machines/mb/sign-in/mb-1/code", codes.mb, keys.mb]]);
    assert.doesNotMatch(page.document.body.innerHTML, /CodeForMachine/);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a Codex device sign-in shows OpenAI's page and code to the page that started it, then what Codex reported", async () => {
  const KEY = "b".repeat(64);
  const codex = { harness: "codex", supported: true, found: true, version: "codex-cli 0.177.4" };
  const mini = { id: "mini", name: "Lab mini", kind: "ssh", target: "lab-mini", codex: "codex", defaultCwd: "/Users/lab",
    lastCheck: check([codex], { machineId: "mini" }) };
  const device = { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" };
  const launch = (phase, extra = {}) => ({ id: "c1", machineId: "mini", harness: "codex", phase, startedAt: at(0),
    deadline: new Date(Date.now() + 900e3).toISOString(), ...extra });
  let current = null;
  let post = () => { current = launch("waiting", { device }); return { launch: launch("starting"), key: KEY }; };
  const page = mount((url, init) => {
    if (url.endsWith("/api/machines/mini/sign-in") && init.method === "POST") return post();
    if (url.endsWith("/api/machines/mini/sign-in")) {
      if (!current) return { launches: [] };
      const { device: code, ...rest } = current;
      return { launches: [init.headers?.["X-Yuzuno-Sign-In-Key"] === KEY && code ? current : rest] };
    }
  });
  let changed = 0;
  try {
    page.window.renderCodex({ machine: mini, language: "zh-Hans", now: NOW, onChanged: () => changed++ });
    const section = () => page.document.querySelector('[data-sign-in="codex"]');
    await until(() => section(), "the Codex section");
    await until(() => page.calls.some((c) => c.url === "/api/machines/mini/sign-in"), "its running sign-in read");
    await tick(60);
    assert.match(section().textContent, /Codex 登录未读取这次检查没有读取 Lab mini 的 Codex 登录。重新检查这台机器即可读取。/, "a check from before says it didn't read it");
    assert.equal(section().querySelector('[data-sign-in="open"]'), null, "and offers no sign-in on it (YN-293)");
    // Signed out at a check under an hour old: the sign-in.
    const signedOut = { ...mini, lastCheck: check([{ ...codex, account: { state: "signedOut" } }], { machineId: "mini" }) };
    page.window.renderCodex({ machine: signedOut, language: "zh-Hans", now: NOW, onChanged: () => changed++ });
    await until(() => section()?.querySelector('[data-sign-in="open"]'), "the sign-in");
    assert.equal(section().querySelector('[data-sign-in="open"]').textContent, "用 ChatGPT 登录 Codex");
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page), "the dialog");
    assert.match(box(page).textContent, /在 Lab mini 用 ChatGPT 登录 Codex/);
    assert.match(box(page).textContent, /允许 Yuzuno 在这台机器上为你启动一次官方 Codex 设备码登录？/);
    assert.match(box(page).querySelector("code").textContent, /chatgptDeviceCode/);
    press(box(page), "授权并开始登录");
    await until(() => box(page)?.querySelector('[data-sign-in="code"] strong')?.textContent === "ABCD-1234", "the device code", 8000);
    const link = box(page).querySelector("a.sign-in-page");
    assert.equal(link.getAttribute("href"), "https://auth.openai.com/codex/device");
    assert.equal(link.getAttribute("target"), "_blank");
    assert.match(link.getAttribute("rel"), /noopener/);
    assert.equal(fields(box(page)), 0, "the code is shown, never asked for");
    assert.match(box(page).textContent, /设备码登录可能需要在 ChatGPT 安全设置中开启/);

    // Codex reports ChatGPT and its plan; once the machine was checked again, the page is told once.
    current = launch("signedIn", { account: { signedIn: true, method: "chatgpt", plan: "plus" } });
    await until(() => /正在重新检查这台机器/.test(box(page).textContent), "checking again", 8000);
    assert.match(box(page).textContent, /Lab mini 的 Codex 已用 ChatGPT 登录 · plus/);
    assert.equal(changed, 0);
    current = launch("signedIn", { account: { signedIn: true, method: "chatgpt", plan: "plus" }, endedAt: at(0), checked: true });
    await until(() => changed === 1, "told once it ended", 8000);
    assert.match(box(page).textContent, /已重新检查这台机器。/);
    press(box(page), "返回原页面");
    await until(() => !dialog(page), "closed");

    // Opened again, an ended sign-in asks for consent again. An API key is said as such, not as a subscription.
    post = () => { current = launch("signedIn", { id: "c2", account: { signedIn: true, method: "apiKey" }, endedAt: at(0) });
      return { launch: launch("starting", { id: "c2" }), key: KEY }; };
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page)?.dataset.phase === "consent", "consent again");
    press(box(page), "授权并开始登录");
    await until(() => /Codex 报告的是 apiKey 登录，不是 ChatGPT 订阅。/.test(box(page).textContent), "an API key said as such", 8000);
    press(box(page), "返回原页面");
    await until(() => !dialog(page), "closed");

    // Turned off for this account or workspace: said so, with Codex's words.
    post = () => { current = launch("disabled", { id: "c3", reason: "disabled", endedAt: at(0),
      message: "device code login is not enabled for this Codex server. Use the browser login or verify the server URL." });
      return { launch: launch("starting", { id: "c3" }), key: KEY }; };
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page)?.dataset.phase === "consent", "consent");
    press(box(page), "授权并开始登录");
    await until(() => /设备码登录未开启/.test(box(page).textContent), "turned off", 8000);
    assert.match(box(page).textContent, /CLI 的原话: device code login is not enabled for this Codex server/);
    press(box(page), "关闭");
    await until(() => !dialog(page), "closed");

    // A page other than OpenAI's: Core showed neither it nor its code, and the page says whose host it was.
    post = () => { current = launch("failed", { id: "c5", reason: "codexUnverifiedPage", unverifiedHost: "auth.example.test", endedAt: at(0) });
      return { launch: launch("starting", { id: "c5" }), key: KEY }; };
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page)?.dataset.phase === "consent", "consent");
    press(box(page), "授权并开始登录");
    await until(() => /不是 OpenAI 官方页面/.test(box(page).textContent), "the page not shown", 8000);
    assert.match(box(page).textContent, /Lab mini 的 Codex 给出的登录页位于 auth\.example\.test，不是 OpenAI 官方页面（auth\.openai\.com\/codex\/device）/);
    assert.equal(box(page).querySelector("a.sign-in-page"), null);
    assert.equal(box(page).querySelector('[data-sign-in="code"]'), null);
    press(box(page), "关闭");
    await until(() => !dialog(page), "closed");

    // One already running (started on another device): shown, its code not.
    post = () => { current = launch("waiting", { id: "c4", device });
      return { __status: 409, error: "A sign-in is already running", code: "sign_in_running", launch: launch("waiting", { id: "c4" }) }; };
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page)?.dataset.phase === "consent", "consent");
    press(box(page), "授权并开始登录");
    await until(() => dialog(page)?.dataset.phase === "waiting", "the running one", 8000);
    assert.equal(box(page).querySelector('[data-sign-in="code"]'), null, "another page's code is not shown");
    assert.match(box(page).textContent, /这次登录是在另一个页面（或本页刷新前）开始的，它要求的内容只在那里显示。/);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("another machine's sign-in starts from nothing: late answers for the one before reach neither its page, code nor buttons", async () => {
  const codex = { harness: "codex", supported: true, found: true, version: "codex-cli 0.177.4" };
  // Signed out at a check under an hour old: each offers its sign-in (YN-293).
  const lab = (id, name) => ({ id, name, kind: "ssh", target: `lab-${id}`, codex: "codex", defaultCwd: "/home/lab",
    lastCheck: check([{ ...codex, account: { state: "signedOut" } }], { machineId: id }) });
  const A = lab("ma", "Lab A");
  const B = lab("mb", "Lab B");
  const PAGE = "https://auth.openai.com/codex/device";
  const keys = { ma: "c".repeat(64), mb: "d".repeat(64) };
  const codes = { ma: "AAAA-1111", mb: "BBBB-2222" };
  const launchOf = (machine, phase, extra = {}) => ({ id: `${machine}-1`, machineId: machine, harness: "codex", phase,
    startedAt: at(0), deadline: new Date(Date.now() + 900e3).toISOString(), ...extra });
  const waitingWithCode = (machine) => launchOf(machine, "waiting", { device: { verificationUrl: PAGE, userCode: codes[machine] } });
  // Each machine's launch as Core has it; a request named in `holding` is answered only when let go, with what the test gives.
  const now = { ma: null, mb: null };
  const holding = new Set();
  const held = [];
  const answer = (machine, method, init) => {
    if (method === "POST") {
      now[machine] = waitingWithCode(machine);
      return { launch: launchOf(machine, "starting"), key: keys[machine] };
    }
    if (method === "DELETE") {
      now[machine] = launchOf(machine, "cancelled", { reason: "cancelled", endedAt: at(0) });
      return { launch: now[machine] };
    }
    if (!now[machine]) return { launches: [] };
    const { device, ...rest } = now[machine];
    return { launches: [init.headers?.["X-Yuzuno-Sign-In-Key"] === keys[machine] && device ? now[machine] : rest] };
  };
  const page = mount((url, init) => {
    const machine = url.match(/\/api\/machines\/([^/]+)\/sign-in/)?.[1];
    if (!machine) return undefined;
    const method = init.method || "GET";
    if (holding.has(`${method} ${machine}`)) return new Promise((resolve) => held.push({ machine, method, let: resolve }));
    return answer(machine, method, init);
  });
  const section = () => page.document.querySelector('[data-sign-in="codex"]');
  const writes = () => page.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`);
  try {
    // A's first read is slow, and the page moves on to B before it comes back with A's running sign-in and code.
    holding.add("GET ma");
    page.window.renderCodex({ machine: A, language: "en", now: NOW });
    await until(() => held.length === 1, "A's first read asked");
    page.window.renderCodex({ machine: B, language: "en", now: NOW });
    await until(() => section()?.querySelector('[data-sign-in="open"]'), "B's sign-in button");
    holding.clear();
    held.shift().let({ launches: [waitingWithCode("ma")] });
    await tick(150);
    assert.ok(section().querySelector('[data-sign-in="open"]'), "B is not shown A's sign-in");
    assert.equal(section().querySelector('[data-sign-in="going"]'), null);
    assert.doesNotMatch(page.document.body.textContent, /AAAA-1111/);

    // B's own sign-in: its dialog names B, its start goes to B, the code is B's.
    section().querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page)?.dataset.phase === "consent", "B's consent");
    assert.match(box(page).textContent, /Sign in to Codex with ChatGPT on Lab B/);
    press(box(page), "Authorize and start");
    await until(() => box(page)?.querySelector('[data-sign-in="code"] strong')?.textContent === codes.mb, "B's code", 8000);
    assert.deepEqual(writes(), ["POST /api/machines/mb/sign-in"]);

    // B's next read and its cancel are slow; meanwhile the page moves to A, where a sign-in another page started runs.
    holding.add("GET mb");
    holding.add("DELETE mb");
    await until(() => held.some((h) => h.method === "GET"), "B's next read asked", 8000);
    press(box(page), "Cancel sign-in");
    await until(() => held.some((h) => h.method === "DELETE"), "B's cancel asked");
    now.ma = waitingWithCode("ma");
    page.window.renderCodex({ machine: A, language: "en", now: NOW });
    await until(() => !dialog(page), "B's dialog closed with B");
    await until(() => section()?.querySelector('[data-sign-in="going"]'), "A's sign-in in progress");
    holding.clear();
    for (const h of held.splice(0)) {
      h.let(h.method === "DELETE" ? { launch: launchOf("mb", "cancelled", { reason: "cancelled", endedAt: at(0) }) }
        : { launches: [waitingWithCode("mb")] });
    }
    await tick(150);
    assert.equal(dialog(page), null, "B's late answers open nothing on A");
    assert.ok(section().querySelector('[data-sign-in="going"]'), "A's own state stands");
    assert.doesNotMatch(page.document.body.textContent, /BBBB-2222/);

    // A's View and Cancel are A's: another page started it, so its code isn't shown here.
    press(section().querySelector('[data-sign-in="going"]'), "View");
    await until(() => dialog(page)?.dataset.phase === "waiting", "A's dialog");
    assert.match(box(page).textContent, /Sign in to Codex with ChatGPT on Lab A/);
    assert.equal(box(page).querySelector('[data-sign-in="code"]'), null);
    assert.doesNotMatch(box(page).textContent, /AAAA-1111|BBBB-2222/);
    press(box(page), "Cancel sign-in");
    await until(() => dialog(page)?.dataset.phase === "cancelled", "A cancelled");
    assert.deepEqual(writes(), ["POST /api/machines/mb/sign-in", "DELETE /api/machines/mb/sign-in/mb-1", "DELETE /api/machines/ma/sign-in/ma-1"]);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("each machine's Codex login as its check read it: ChatGPT with plan and week, an API key, signed out and unknown, said apart", async () => {
  const codexWith = (account) => ({ harness: "codex", supported: true, found: true, version: "codex-cli 0.177.4", ...(account ? { account } : {}) });
  const lab = (id, name, account) => ({ id, name, kind: "ssh", target: `lab-${id}`, codex: "codex", defaultCwd: "/home/lab",
    lastCheck: check([codexWith(account)], { machineId: id }) });
  const machines = {
    plus: lab("plus", "Lab plus", { state: "signedIn", method: "chatgpt", plan: "plus", week: { leftPct: 64, resetsAt: "2026-12-18T09:00:00Z" } }),
    key: lab("key", "Lab key", { state: "signedIn", method: "apiKey" }),
    out: lab("out", "Lab out", { state: "signedOut" }),
    silent: lab("silent", "Lab silent", { state: "unknown", detail: "machineUnreachable" }),
    nolimits: lab("nolimits", "Lab nolimits", { state: "signedIn", method: "chatgpt", plan: "pro", detail: "limitsUnreadable" }),
    past: lab("past", "Lab past", { state: "signedIn", method: "chatgpt", week: { leftPct: 10, resetsAt: "2026-12-15T09:00:00Z" } }),
    old: { ...lab("old", "Lab old"), lastCheck: check([codexWith({ state: "signedOut" })], { machineId: "old", startedAt: at(2 * 3600e3), checkedAt: at(2 * 3600e3) }) },
    unread: lab("unread", "Lab unread"),
  };
  // The button each state gets on the machine's page (YN-293), once its running sign-in was read.
  const ask = async (expected, quiet) => {
    if (expected) {
      await until(() => section().querySelector('[data-sign-in="open"]'), `${expected}`);
      const button = section().querySelector('[data-sign-in="open"]');
      assert.equal(button.textContent, expected);
      assert.equal(button.classList.contains("quiet-button"), quiet, `${expected}: ${quiet ? "quiet" : "the action"}`);
    } else {
      await tick(100);
      assert.equal(section().querySelector('[data-sign-in="open"]'), null, "no button");
    }
  };
  const page = mount(() => ({ launches: [] }));
  const section = () => page.document.querySelector('[data-sign-in="codex"]');
  const label = () => section().querySelector(".claude-sign-in-label");
  const line = () => section().querySelector(".claude-sign-in-summary + p").textContent;
  const facts = async () => {
    press(section(), "Sign-in details");
    await until(() => section().querySelector(".claude-sign-in-facts"), "the details");
    return Object.fromEntries([...section().querySelectorAll(".claude-sign-in-facts > div")]
      .map((row) => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]));
  };
  const show = async (machine, language = "en") => {
    page.window.renderCodex({ machine, language, now: NOW });
    await tick(60);
    await until(() => section()?.dataset.codexAccount === (machine.lastCheck.harnesses[0].account?.state ?? "unread"), `${machine.name}'s section`);
  };
  try {
    await show(machines.plus);
    assert.equal(label().textContent, "ChatGPT subscription · Plus");
    assert.ok(label().classList.contains("ok"));
    assert.equal(line(), "Signed in with ChatGPT · Plus · 64% of the week left");
    let shown = await facts();
    assert.equal(shown["Signed in with"], "ChatGPT subscription · Plus");
    assert.equal(shown.Plan, "Plus");
    assert.equal(shown["Week left"], "64%");
    assert.notEqual(shown["Week resets"], "Unknown");
    assert.match(shown.Read, /by the machine check$/);
    assert.equal(shown["Runs as"], "lab");
    await ask("Switch account…", true);

    // Another machine, another state: an API key has no plan or week, and is never said to be a subscription.
    await show(machines.key);
    assert.equal(section().dataset.codexAccount, "signedIn");
    assert.equal(label().textContent, "API key");
    assert.match(line(), /^Codex on Lab key is signed in with an API key, not a ChatGPT subscription/);
    shown = await facts();
    assert.deepEqual([shown.Plan, shown["Week left"], shown["Week resets"]], ["Not applicable", "Not applicable", "Not applicable"]);
    assert.doesNotMatch(section().textContent, /ChatGPT subscription ·|Plus/);
    await ask("Switch account…", true);

    await show(machines.out);
    assert.equal(label().textContent, "Not signed in");
    assert.equal(line(), "Codex on Lab out is not signed in.");
    await ask("Sign in to Codex with ChatGPT", false);
    await show(machines.old);
    await ask("Sign in anyway…", true);
    await show(machines.unread);
    await ask(null);

    await show(machines.silent);
    assert.equal(label().textContent, "Unknown");
    assert.equal(line(), "Whether Codex on Lab silent is signed in couldn't be read: the machine didn't answer the read.");
    shown = await facts();
    assert.deepEqual([shown.Plan, shown["Week left"]], ["Unknown", "Unknown"], "unread is unknown, never signed out");
    await ask("Sign in anyway…", true);

    await show(machines.nolimits);
    assert.equal(line(), "Signed in with ChatGPT · Pro · week unknown (Codex didn't give its limits)");
    await show(machines.past);
    assert.equal(line(), "Signed in with ChatGPT · plan unknown · the week has reset since this check");

    // In Chinese (New agent says it in its status, machine-status-ui.test.mjs).
    await show(machines.plus, "zh-Hans");
    assert.equal(line(), "已用 ChatGPT 登录 · Plus · 本周剩余 64%");
    assert.equal(label().textContent, "ChatGPT 订阅 · Plus");
    await ask("切换账号…", true);
    await show(machines.key, "zh-Hans");
    assert.match(line(), /^Lab key 的 Codex 已用 API key 登录，不是 ChatGPT 订阅：.*周额度。$/, "a sentence naming the machine, not named twice");
    await show(machines.out, "zh-Hans");
    assert.equal(line(), "Lab out 的 Codex 未登录。");
    await ask("用 ChatGPT 登录 Codex", false);
    await show(machines.silent, "zh-Hans");
    await ask("仍要登录…", true);

    // Showing what a check read starts nothing: only reads of each machine's running sign-in.
    assert.ok(page.calls.length > 0);
    assert.deepEqual(page.calls.filter((c) => c.method !== "GET"), [], "no sign-in is started by showing a login");
    assert.ok(page.calls.every((c) => /^\/api\/machines\/[a-z]+\/sign-in$/.test(c.url)), JSON.stringify(page.calls));
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a contained machine runs no Codex, so none is signed in there", async () => {
  const codex = { harness: "codex", supported: true, found: true, version: "codex-cli 0.177.4" };
  const page = mount(() => ({ launches: [] }));
  try {
    page.window.renderCodex({ machine: { id: "box", name: "Lab box", kind: "ssh", contained: true, defaultCwd: "/", lastCheck: check([codex], { machineId: "box" }) }, language: "en" });
    await until(() => page.document.querySelector('[data-sign-in="codex"]'), "the section");
    assert.match(page.document.querySelector('[data-sign-in="codex"]').textContent, /Codex doesn't run on this contained machine/);
    assert.equal(page.document.querySelector('[data-sign-in="open"]'), null);
    assert.deepEqual(page.calls, []);
  } finally {
    page.close();
  }
});

// YN-283 (Lead 15016): a contained machine before its first Claude start.
// Its check finds the CLI and says its folders are not set up yet; signing in
// sets them up, so the button is there at once, on its page and in New
// agent. A CLI that is missing, kept from running by its folders, or without
// Node says so, with no button.
const NOT_SET_UP = "Claude Code is installed there, but Yuzuno's folders for its sessions on this machine are not set up yet. Signing in from this machine's page sets them up.";
const FOLDERS = "/Users/lab/.yuzuno-lab 必须是当前用户独占的目录，且不能是符号链接";
const notSetUp = claude({ state: "notSetUp", folder: "/Users/lab/.yuzuno-lab/claude-config" },
  { found: false, executable: "/Users/lab/.local/bin/claude", error: NOT_SET_UP });
const labMachine = (id, harness, extra = {}) => ({ id, name: `Lab ${id}`, kind: "ssh", target: `lab-${id}`, codex: "codex",
  defaultCwd: "/Users/lab", contained: true, lastCheck: check([harness], { machineId: id, checkedAt: new Date().toISOString(), ...extra }),
  claudeAuth: auth() });
const kept = {
  missing: claude(undefined, { found: false, version: undefined, error: "找不到 claude" }),
  folders: claude(undefined, { found: false, version: undefined, executable: "/Users/lab/.local/bin/claude", error: FOLDERS }),
  node: claude(undefined, { found: false, executable: "/Users/lab/.local/bin/claude", error: "Claude Code was found, but node (needed by Yuzuno's Claude bridge) was not" }),
};

test("a contained machine not set up yet is signed in from its page at once; one whose CLI is missing or kept from running says so, with no button", async () => {
  const machines = [labMachine("fresh", notSetUp), ...Object.entries(kept).map(([id, harness]) => labMachine(id, harness))];
  const page = mount((url) => (url.endsWith("/machines") ? { machines } : url.endsWith("/sign-in") ? { launches: [], takesCode: true } : undefined));
  try {
    page.window.renderMachines({ open: true, agents: [], projects: [], revision: 0, onOpenAgent() {} });
    const row = (id) => page.document.querySelector(`[data-machine-row="${id}"]`);
    await until(() => row("node"), "the list");
    assert.equal(row("fresh").querySelector(".claude-sign-in-row.warn").textContent, "Claude · Needs sign-in");
    const card = (id) => page.document.querySelector(`[data-machine-id="${id}"]`);
    const section = (id) => card(id)?.querySelector('[data-claude-sign-in="detail"]');
    row("fresh").click();
    await until(() => section("fresh")?.querySelector('[data-sign-in="open"]'), "the fresh machine's sign-in button");
    assert.match(section("fresh").textContent, /Claude sign-in.*Needs sign-in/);
    assert.equal(section("fresh").querySelector("p").textContent,
      "Claude Code is installed; Yuzuno’s folders for it there aren’t set up yet. Signing in sets them up. · SSH · no week reading for this login");
    assert.equal(section("fresh").querySelector('[data-sign-in="open"]').textContent, "Sign in to Claude subscription");
    // Found, not missing: no error under the check, which the section says instead.
    assert.equal(card("fresh").querySelector(".last-check-error"), null);
    assert.match(card("fresh").querySelector(".harness-chip.found").textContent, /Claude Code/);
    // Signed in at once: the button opens the sign-in's consent, with no check first.
    section("fresh").querySelector('[data-sign-in="open"]').click();
    await until(() => dialog(page), "the dialog");
    assert.equal(dialog(page).dataset.phase, "consent");
    assert.match(box(page).textContent, /Lab fresh · lab · \/Users\/lab\/\.yuzuno-lab\/claude-config/);
    assert.deepEqual(page.calls.filter((c) => c.method !== "GET" || /\/check$/.test(c.url)), []);
    press(box(page), "Cancel");
    await until(() => !dialog(page), "the dialog closed");
    for (const [id, method, state, error] of [
      ["missing", "Not installed", "Claude Code wasn’t found at the last check", "找不到 claude"],
      ["folders", "Not usable", "Claude Code was found at the last check but can’t be used yet; the check says why", FOLDERS],
      ["node", "Not usable", "Claude Code was found at the last check but can’t be used yet; the check says why", "node (needed by Yuzuno's Claude bridge) was not"],
    ]) {
      // Back to the list, then that machine's page.
      page.document.querySelector(".settings-crumb").click();
      await until(() => row(id), `${id}: the list`);
      row(id).click();
      await until(() => section(id), `${id}: its page`);
      assert.equal(section(id).querySelector(".claude-sign-in-label").textContent, method, id);
      assert.equal(section(id).querySelector("p").textContent, `${state} · SSH · no week reading for this login`, id);
      assert.equal(section(id).querySelector('[data-sign-in="open"]'), null, `${id}: no button`);
      assert.match(card(id).querySelector(".last-check-error").textContent, new RegExp(`^Claude Code: .*${error.replace(/[()]/g, "\\$&")}`), id);
    }
    // In the list, a CLI missing or kept from running has no sign-in line.
    page.document.querySelector(".settings-crumb").click();
    await until(() => row("node"), "the list again");
    for (const id of Object.keys(kept)) assert.equal(row(id).querySelector(".claude-sign-in-row"), null, `${id}: no sign-in line in the list`);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("New agent's section offers a not-set-up machine's sign-in at once, in its language; a missing or unusable CLI gets none", async () => {
  const page = mount(() => ({ launches: [], takesCode: false }));
  try {
    page.window.renderSection({ place: "create", language: "zh-Hans", now: NOW, machine: labMachine("fresh", notSetUp) });
    const section = () => page.document.querySelector('[data-claude-sign-in="create"]');
    await until(() => section()?.querySelector('[data-sign-in="open"]'), "the sign-in button");
    assert.equal(section().querySelector("p").textContent, "已安装 Claude Code；Yuzuno 在那里为它准备的目录还没建立，登录时会一并建立。 · Lab fresh");
    assert.equal(section().querySelector('[data-sign-in="open"]').textContent, "登录 Claude 订阅");
    for (const [id, state] of [["missing", "上次检查未找到 Claude Code"], ["folders", "上次检查找到了 Claude Code，但还不能使用；原因见检查结果"]]) {
      page.window.renderSection({ place: "create", language: "zh-Hans", now: NOW, machine: labMachine(id, kept[id]) });
      await until(() => section()?.querySelector("p").textContent.startsWith(state), `${id}: said`);
      assert.equal(section().querySelector('[data-sign-in="open"]'), null, `${id}: no button`);
    }
    // Unreachable at the check: not known, no button, whatever it said before.
    page.window.renderSection({ place: "create", language: "en", now: NOW, machine: labMachine("fresh", notSetUp, { reachable: false }) });
    await until(() => /Couldn’t reach it/.test(section()?.textContent), "unreachable");
    assert.equal(section().querySelector('[data-sign-in="open"]'), null);
    assert.deepEqual(page.calls.filter((c) => c.method !== "GET"), []);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});
