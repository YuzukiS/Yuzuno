import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// Claude calls that did not run (YN-267), through the real components:
// each call's capsule says "not run" and who decided, never "failed"; the
// ended Turn lists them below its reply as "Replied · N actions not run",
// with a link to the reply and one to each call; the switch to Ask before
// actions only saves the mode. The approval card says why Claude Code asks,
// the session's warnings link only to Claude Code's docs, and the rail says
// a result's unrun calls. Every reason is plain text. Shapes are Core's
// (core/src/claude_permissions.rs); values are synthetic. No Core, no
// browser, no web/dist writes, and nothing is fetched.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "turn-unrun-ui-"));
const src = (file) => JSON.stringify(path.join(root, "src", file));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {Turn} from ${src("components.tsx")};
import {ClaudePermission} from ${src("ClaudeControls.tsx")};
import {ClaudeSessionNotice} from ${src("ClaudeSessionNotices.tsx")};
import {AgentRailRow} from ${src("AgentRailRow.tsx")};
import {MessageLinks, messageLinkHref} from ${src("deep-link.ts")};
const root=createRoot(document.getElementById('root'));
window.opened=[];
const links={
  href:(agent,turnId,itemId)=>messageLinkHref('http://isolated.test/',{workspaceId:'w',agentId:agent.id,turnId,itemId}),
  open:(link)=>window.opened.push(link),
  reportHref:()=>null, openReport:()=>{},
};
window.renderTurn=({turn,agent,linked=true})=>flushSync(()=>root.render(
  <MessageLinks.Provider value={linked?links:null}>
    <Turn turn={turn} index={0} agent={agent} onFile={()=>{}} onRewindDraft={()=>{}} isLatestAgentTurn={true}/>
  </MessageLinks.Provider>));
window.renderPermission=(props)=>flushSync(()=>root.render(<ClaudePermission refresh={()=>{}} disabled={false} {...props}/>));
window.renderNotice=(detail)=>flushSync(()=>root.render(<ClaudeSessionNotice detail={detail}/>));
window.renderRow=(agent)=>flushSync(()=>root.render(<AgentRailRow agent={agent} statusLabel="Ready" idle={true} selected={false} onSelect={()=>{}}/>));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "TurnUnrunUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const agent = (extra = {}) => ({
  id: "a", name: "Mori", harness: "claude", color: "green", status: "idle", cwd: "/work/fixture", goal: "", model: "claude-fixture",
  createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 0, reviewedSeq: 0,
  settings: { model: "claude-fixture", permissionMode: "auto" }, ...extra,
});
const user = { id: "u", type: "userMessage", content: [{ type: "text", text: "Write the marker file" }] };
const reply = { id: "r", type: "agentMessage", phase: "final_answer", text: "The marker file was not written." };
const bash = (id, command, permission, output = "Permission to use Bash has been denied.") => ({
  id, type: "claudeToolUse", name: "Bash", status: "failed", input: { command }, output, ...(permission ? { permission } : {}),
});
// As Core settles a result: on the call its permission, on the Turn the list.
const unrun = (items) => items.filter((item) => item.permission).map(({ id, name, permission: { outcome, ...rest } }) => ({ toolUseId: id, name, ...rest }));
const turn = (items, extra = {}) => ({ id: "t1", status: "completed", items: [user, ...items], unrun: unrun(items), ...extra });

const unchecked = { outcome: "denied", by: "classifier", code: "auto_mode_no_check_in_session", unchecked: "no_check_in_session", reason: "Classifier unavailable" };
const sources = [
  bash("toolu_user", "touch /work/fixture/user.txt", { outcome: "denied", by: "user", reason: "keep the folder unchanged" }),
  bash("toolu_rule", "touch /work/fixture/rule.txt", { outcome: "denied", by: "rule" }),
  bash("toolu_classifier", "rm -r /work/fixture/out", { outcome: "denied", by: "classifier", reason: "Deletes files outside the task" }),
  bash("toolu_unchecked", "touch /work/fixture/unchecked.txt", unchecked),
  bash("toolu_mode", "touch /work/fixture/mode.txt", { outcome: "denied", by: "mode" }),
  bash("toolu_none", "touch /work/fixture/none.txt", { outcome: "denied" }),
];

function mount() {
  const errors = [];
  const calls = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
  };
  window.eval(bundle);
  const document = window.document;
  const speak = (language) => {
    window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    window.dispatchEvent(new window.StorageEvent("storage", { key: "yuzuno.language" }));
  };
  const openTools = async () => {
    for (const group of document.querySelectorAll(".tool-activity")) if (!group.open) group.querySelector(":scope > summary").click();
    await tick();
  };
  const capsule = (id) => {
    const summary = document.getElementById(`item-${id}`).querySelector(":scope > summary");
    return {
      note: summary.querySelector(".tool-call-note")?.textContent ?? null,
      end: summary.querySelector(".tool-result")?.textContent ?? null,
      tone: summary.getAttribute("data-tone"),
    };
  };
  const section = () => document.querySelector(".turn-unrun");
  const listed = () => [...document.querySelectorAll(".turn-unrun-list li")].map((li) => ({
    name: li.querySelector(".turn-unrun-call strong")?.textContent,
    target: li.querySelector(".turn-unrun-call code")?.textContent ?? null,
    why: li.querySelector(".turn-unrun-why")?.textContent,
  }));
  const button = (text) => [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === text);
  return { window, document, errors, calls, speak, openTools, capsule, section, listed, button, close: () => window.close() };
}
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

test("a reply whose only error is a call auto mode couldn't check says it replied, and that the call did not run", async (t) => {
  const page = mount();
  t.after(page.close);
  const call = bash("toolu_fixture_unchecked_1", "touch /work/fixture/marker.txt", unchecked,
    "Auto mode is unavailable for this action (synthetic).");
  page.window.renderTurn({ turn: turn([call, reply]), agent: agent() });
  await tick();
  const section = page.section();
  assert.ok(section, "the Turn lists its calls that did not run");
  assert.equal(section.querySelector("h3").textContent, "Replied · 1 action not run");
  assert.equal(section.getAttribute("aria-labelledby"), section.querySelector("h3").id);
  assert.match(section.querySelector(".turn-unrun-note").textContent, /the reply doesn't mean they did/);
  assert.deepEqual(page.listed(), [{
    name: "Bash", target: "touch /work/fixture/marker.txt",
    why: "Auto mode couldn't check it (not a judgment that it is unsafe): Classifier unavailable",
  }]);
  // Nothing in it says the request, a task or the delivery is done.
  assert.doesNotMatch(section.textContent, /done|complete|delivered|完成|交付/i);
  // The call's own capsule: not run, never failed; its reason and code in its facts.
  await page.openTools();
  assert.deepEqual(page.capsule("toolu_fixture_unchecked_1"), {
    note: "Auto mode couldn't check it (not a judgment that it is unsafe): Classifier unavailable", end: "not run", tone: "notRun",
  });
  const overview = page.document.querySelector('.tool-overview-part[data-count-key="notRun"]');
  assert.equal(overview?.getAttribute("data-tone"), "notRun");
  assert.equal(page.document.querySelector('.tool-overview-part[data-count-key="failed"]'), null);
  // What Claude was told stays readable when the call is opened.
  page.document.querySelector("#item-toolu_fixture_unchecked_1 > summary").click();
  await tick();
  assert.match(page.document.getElementById("item-toolu_fixture_unchecked_1").textContent, /Auto mode is unavailable for this action \(synthetic\)/);
  assert.deepEqual(page.errors, []);
});

test("the reply and each call have their own link, reached by keyboard, opening in the app", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn({ turn: turn([sources[3], sources[1], reply]), agent: agent() });
  await tick();
  const anchors = [...page.section().querySelectorAll("a.turn-unrun-link")];
  assert.deepEqual(anchors.map((a) => [a.getAttribute("aria-label"), new URL(a.href).hash]), [
    ["This Turn's reply", "#/message?w=w&a=a&t=t1&i=r"],
    ["Show Bash in this Turn", "#/message?w=w&a=a&t=t1&i=toolu_unchecked"],
    ["Show Bash in this Turn", "#/message?w=w&a=a&t=t1&i=toolu_rule"],
  ]);
  for (const anchor of anchors) {
    anchor.focus();
    assert.equal(page.document.activeElement, anchor, "each entry takes keyboard focus");
  }
  anchors[1].click();
  await tick();
  assert.deepEqual(Array.from(page.window.opened, (link) => link.itemId), ["toolu_unchecked"], "opened in the app, not by the browser");
  // Where the app offers no links, the same words are shown as text.
  page.window.renderTurn({ turn: turn([sources[3], reply]), agent: agent(), linked: false });
  await tick();
  assert.equal(page.section().querySelectorAll("a").length, 0);
  assert.equal(page.section().querySelector(".turn-unrun-reply").textContent, "This Turn's reply");
});

test("each source reads as its own, with the reason as plain text and honestly none where none was given, in English and Chinese", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn({ turn: turn([...sources, reply]), agent: agent() });
  await tick();
  assert.equal(page.section().querySelector("h3").textContent, "Replied · 6 actions not run");
  assert.deepEqual(page.listed().map((row) => row.why), [
    "You declined it: keep the folder unchanged",
    "Denied by a permission rule",
    "Blocked by auto mode: Deletes files outside the task",
    "Auto mode couldn't check it (not a judgment that it is unsafe): Classifier unavailable",
    "Not allowed in this permission mode",
    "Not run (no reason given)",
  ]);
  await page.openTools();
  assert.deepEqual(sources.map(({ id }) => page.capsule(id).tone), Array(6).fill("notRun"));
  page.speak("zh-Hans");
  await tick();
  assert.equal(page.section().querySelector("h3").textContent, "已回复 · 6 项操作未执行");
  assert.equal(page.section().getAttribute("lang"), "zh-Hans");
  assert.deepEqual(page.listed().map((row) => row.why), [
    "你已拒绝：keep the folder unchanged",
    "权限规则拒绝",
    "自动模式阻止：Deletes files outside the task",
    "自动模式未能检查（不是判定为不安全）：Classifier unavailable",
    "当前权限模式不允许",
    "未运行（未提供原因）",
  ]);
  assert.equal(page.capsule("toolu_rule").end, "未运行");
  assert.ok(page.button("切换到操作前询问"));

  // A reason is the decider's text, never markup.
  const markup = bash("toolu_markup", "touch /work/fixture/x", { outcome: "denied", by: "classifier",
    reason: '<img src="x" onerror="window.pwned=1"> **bold** [link](https://example.invalid)' });
  page.speak("en");
  page.window.renderTurn({ turn: turn([markup, reply]), agent: agent() });
  await tick();
  assert.equal(page.section().querySelector("img, strong + strong, a[href^='https://example']"), null);
  assert.equal(page.listed()[0].why, 'Blocked by auto mode: <img src="x" onerror="window.pwned=1"> **bold** [link](https://example.invalid)');
  assert.equal(page.window.pwned, undefined);
});

test("a Turn that failed or was stopped keeps how it ended, and says Replied only beside a final reply", async (t) => {
  const page = mount();
  t.after(page.close);
  // Mixed errors: the failure stays, the reply and the call each have their entry.
  page.window.renderTurn({ turn: turn([sources[3], reply], { status: "failed", error: { message: "API error (synthetic)\n[auto_mode_unchecked]" } }), agent: agent() });
  await tick();
  assert.match(page.document.querySelector('[role="alert"].inline-error').textContent, /API error \(synthetic\)/);
  assert.equal(page.section().querySelector("h3").textContent, "Replied · 1 action not run");
  assert.ok(page.section().querySelector(".turn-unrun-reply a"));
  // Stopped: no reply is claimed, even where an answer had begun.
  page.window.renderTurn({ turn: turn([sources[3], reply], { status: "interrupted" }), agent: agent() });
  await tick();
  assert.equal(page.section().querySelector("h3").textContent, "1 action not run");
  assert.equal(page.section().querySelector(".turn-unrun-note").textContent, "The actions below did not run.");
  assert.equal(page.section().querySelector(".turn-unrun-reply"), null);
  // No final reply: the count alone.
  page.window.renderTurn({ turn: turn([sources[1]]), agent: agent() });
  await tick();
  assert.equal(page.section().querySelector("h3").textContent, "1 action not run");
  // Still running: nothing yet.
  page.window.renderTurn({ turn: turn([sources[1]], { status: "inProgress" }), agent: agent({ status: "working" }) });
  await tick();
  assert.equal(page.section(), null);
});

test("an old Turn without the record reads as before: a failed call, no list", async (t) => {
  const page = mount();
  t.after(page.close);
  const old = bash("toolu_old", "touch /work/fixture/old.txt", null, "Permission to use Bash has been denied.");
  page.window.renderTurn({ turn: { id: "t1", status: "failed", error: { message: "API error (synthetic)" }, items: [user, old] }, agent: agent() });
  await tick();
  assert.equal(page.section(), null);
  await page.openTools();
  assert.equal(page.capsule("toolu_old").tone, "failed");
});

test("switching to Ask before actions only saves the mode, offered only where auto mode decided and is still on", async (t) => {
  const page = mount();
  t.after(page.close);
  const offered = () => !!page.button("Switch to Ask before actions");
  for (const [label, items, who] of [
    ["user and rule only", [sources[0], sources[1]], agent()],
    ["default mode", [sources[3]], agent({ settings: { model: "claude-fixture", permissionMode: "default" } })],
    ["closed Agent", [sources[3]], agent({ closedAt: "2026-12-01T00:00:00Z" })],
  ]) {
    page.window.renderTurn({ turn: turn([...items, reply]), agent: who });
    await tick();
    assert.equal(offered(), false, label);
  }
  page.window.renderTurn({ turn: turn([sources[2], reply]), agent: agent() });
  await tick();
  assert.match(page.section().querySelector(".turn-unrun-ask").textContent, /Switching doesn't run or approve them/);
  const button = page.button("Switch to Ask before actions");
  button.focus();
  assert.equal(page.document.activeElement, button);
  button.click();
  await tick();
  assert.deepEqual(page.calls, [{ url: "/api/agents/a/settings", method: "POST", body: { model: "claude-fixture", permissionMode: "default" } }]);
  assert.match(page.section().querySelector('[role="status"]').textContent, /These actions still didn't run/);
  assert.equal(offered(), false);
});

test("the approval card says why Claude Code asks and the path it names, as plain text", async (t) => {
  const page = mount();
  t.after(page.close);
  const request = { id: "p1", agentId: "a", method: "claude/canUseTool", createdAt: "now", params: {
    toolName: "Bash", input: { command: "touch /work/fixture/ask.txt" }, toolUseId: "toolu_ask", turnId: "t1",
    title: "Claude wants to run touch", decisionReason: "<b>Changes files</b> in this folder (synthetic)", blockedPath: "/work/fixture/ask.txt",
  } };
  page.window.renderPermission({ request });
  await tick();
  const why = page.document.querySelector(".claude-permission-why");
  assert.ok(why);
  assert.equal(why.querySelector("p").textContent, "Claude wants to run touch");
  assert.deepEqual([...why.querySelectorAll("dt")].map((n) => n.textContent), ["Why Claude Code asks", "Path"]);
  assert.deepEqual([...why.querySelectorAll("dd")].map((n) => n.textContent), ["<b>Changes files</b> in this folder (synthetic)", "/work/fixture/ask.txt"]);
  assert.equal(why.querySelector("b"), null);
  page.speak("zh-Hans");
  await tick();
  assert.deepEqual([...page.document.querySelectorAll(".claude-permission-why dt")].map((n) => n.textContent), ["为什么要你确认", "涉及的路径"]);
  // A request without them shows the card as before.
  page.window.renderPermission({ request: { ...request, params: { toolName: "Bash", input: { command: "echo hello" } } } });
  await tick();
  assert.equal(page.document.querySelector(".claude-permission-why"), null);
});

test("the session's warning shows in auto mode in Claude Code's words, linking only to its docs, and can be hidden", async (t) => {
  const page = mount();
  t.after(page.close);
  const text = "Auto mode could not reach its check server at http://127.0.0.1:40000 (synthetic). See https://code.claude.com/docs/en/permission-modes.";
  const detail = (permissionMode, notices = [{ tag: "auto_mode_no_server_check", text }]) => ({
    agent: agent({ settings: { model: "claude-fixture", permissionMode } }), claudeRuntime: { notices },
  });
  page.window.renderNotice(detail("auto"));
  await tick();
  const notice = page.document.querySelector(".claude-session-notice");
  assert.ok(notice);
  assert.equal(notice.querySelector("p").textContent, text);
  assert.deepEqual([...notice.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.target]),
    [["https://code.claude.com/docs/en/permission-modes", "_blank"]], "the trailing full stop is not part of the link");
  page.document.querySelector('.claude-session-notice button[aria-label="Hide this notice"]').click();
  await tick();
  assert.equal(page.document.querySelector(".claude-session-notice"), null);
  // A new warning shows again; another address is never a link.
  page.window.renderNotice(detail("auto", [{ text: "See https://example.invalid/docs for details (synthetic)." }]));
  await tick();
  assert.equal(page.document.querySelectorAll(".claude-session-notice a").length, 0);
  page.window.renderNotice(detail("default"));
  await tick();
  assert.equal(page.document.querySelector(".claude-session-notice"), null);
});

test("the rail says a result's calls that did not run", async (t) => {
  const page = mount();
  t.after(page.close);
  const summary = (unrunCount) => ({ kind: "result", source: "agent", text: "The marker file was not written.", turnId: "t1", ...(unrunCount ? { unrun: unrunCount } : {}) });
  page.window.renderRow(agent({ workSummary: summary(2) }));
  await tick();
  assert.match(page.document.querySelector(".agent-work-summary").textContent, /^Replied · 2 not run · /);
  page.speak("zh-Hans");
  await tick();
  assert.match(page.document.querySelector(".agent-work-summary").textContent, /^已回复 · 2 项操作未执行 · /);
  page.speak("en");
  page.window.renderRow(agent({ workSummary: summary(0) }));
  await tick();
  assert.doesNotMatch(page.document.querySelector(".agent-work-summary").textContent, /not run/);
});
