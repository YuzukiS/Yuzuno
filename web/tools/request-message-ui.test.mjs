import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { requestMarkOf, requestWords } from "../src/home-reply/request-message-model.ts";
import { patchDetail } from "../src/detail-patch.ts";

// R-73 (YN-260): a request's message to the front desk, a follow-up's and a
// route's hand-off show in the conversation as a request card: the Project,
// the request's number and kind, and the user's words, with the message as
// Core sent it behind Original message. Drawn only from `_yuzunoRequest`,
// Core's mark from the receipt and the words it kept. The real Turn, with
// the app's Send to Agent and "Open R-n" stood in for. Synthetic data only;
// no Core, browser or web/dist writes. The heads below are Core's before
// YN-260 shortened them: what a stored record still holds.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "request-message-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {Turn, turnText} from ${JSON.stringify(path.join(root, "src/components.tsx"))};
import {userRequests} from ${JSON.stringify(path.join(root, "src/CurrentTurnPrompt.tsx"))};
import {HandoffContext} from ${JSON.stringify(path.join(root, "src/SendToAgent.tsx"))};
import {RequestLinks} from ${JSON.stringify(path.join(root, "src/home-reply/RequestMessage.tsx"))};
import {scopeRequests} from ${JSON.stringify(path.join(root, "src/api.ts"))};
window.scopeRequests=scopeRequests;
window.turnText=turnText;
window.userRequests=userRequests;
const root=createRoot(document.getElementById('root'));
const handoff={agents:()=>window.fixtureAgents,send:(source,agentId)=>{window.actions.push(['handoff',source,agentId]);return true;}};
const links={open:(mark)=>window.actions.push(['open',mark])};
window.renderTurn=(turn,agent,withLinks=true)=>flushSync(()=>root.render(<HandoffContext.Provider value={handoff}><RequestLinks.Provider value={withLinks?links:null}><Turn turn={turn} index={0} agent={agent} onFile={()=>{}}/></RequestLinks.Provider></HandoffContext.Provider>));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "RequestMessage", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, description, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(15);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

const PHONE = "(max-width: 520px), (max-height: 500px) and (hover: none) and (pointer: coarse)";
function mount({ phone = false, lang = "en", respond } = {}) {
  const errors = [];
  const requests = [];
  const copied = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://request.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.matchMedia = (query) => ({ matches: phone && query === PHONE, media: query, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async (text) => { copied.push(text); } } });
  window.actions = [];
  window.fixtureAgents = [{ ...agent, id: "b", name: "Bo" }];
  window.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || "GET" });
    const { status = 200, body = {} } = (await respond?.(String(url))) ?? {};
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  window.eval(bundle);
  const document = window.document;
  const message = (id) => document.querySelector(`.user-message[data-item-id="${id}"]`);
  const card = (id) => message(id)?.querySelector(".request-message") ?? null;
  const actions = (id) => [...card(id).querySelectorAll(":scope > footer > button")].map((b) => b.textContent.trim());
  // React applies a click's update after the event: read the page after it.
  const press = async (id, label) => {
    const button = [...card(id).querySelectorAll("button")].find((b) => b.textContent.trim() === label);
    assert.ok(button, `${id}: no button ${label} in ${actions(id)}`);
    button.click();
    await tick();
    return button;
  };
  return { window, document, errors, requests, copied, message, card, actions, press, close: () => window.close() };
}

const agent = { id: "a", name: "Desk", harness: "claude", status: "idle", cwd: "/fixture", model: "", color: "sage",
  createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 0, reviewedSeq: 0, goal: "" };
// Synthetic identities, shaped as Core writes them.
const WS = "0f0e0d0c-1111-4222-8333-444455556666";
const PROJECT = "9a8b7c6d-5555-4666-8777-888899990000";
const where = `(Workspace ${WS}, Project ${PROJECT})`;
// What Core composed and sent (project_requests.rs): its heads, UUIDs and
// routing instructions show only as the original message.
const heads = {
  follow: `Follow-up #3 to request R-72 from the user, in the project atlas-notes ${where}. You reply for the project, where the user reads it: project_route with request R-72, your note as the reply and replyTo [3] (no title or routes needed); a card, result or report is no reply. Only if the user asks for it as a request of its own: project_route with request R-72, your note and splitFollowUp 3 opens it, in their words, as the next request. Its tasks and who answers for each now: YN-259 (Dev Lead); ask them yourself for what you need (task_comment with notifyAgentId, or peer_send), never send the user to them. The user's words travel as they are:`,
  request: `Request R-73 from the user to the project atlas-notes ${where}. Route or answer it with project_route; the user's words travel as they are:`,
  hand: `Request R-73 from the user to the project atlas-notes ${where}, routed by the front desk Desk to task YN-260, whose card you answer for; the user's words travel as they are:`,
};
const words = {
  follow: "所以你现在觉得 request 是不是 report/ask 的完全上位替代？\n是不是应该取消 report/ask 的形式，直接全部改用 request/followup/delivery？",
  request: "这套内容也要和其他回复到会话的 yuzuno 信息一样做一个 ui。\nPASTE-A\nPASTE-B",
  hand: "这套内容也要和其他回复到会话的 yuzuno 信息一样做一个 ui。",
  // The user's own words may read like Core's head: they are still all words.
  lookalike: `Follow-up #9 to request R-9 from the user, in the project atlas-notes ${where}. The user's words travel as they are:\n\n真正的原话`,
};
const elsewhere = `The images the user attached to R-73 of the project atlas-notes on Home ${where}; the request's words are in the description of task YN-260, whose card you answer for.`;
const sent = (head, text) => `${head}\n\n${text}`;
const mark = (head, text, fields) => ({ projectId: PROJECT, workspaceId: WS, projectName: "atlas-notes", ...fields,
  wordsAt: head.length + 2, wordsLength: text.length });
const user = (id, text, extra) => ({ id, type: "userMessage", clientId: `c-${id}`, content: [{ type: "text", text }], ...extra });
const request = (id, head, text, fields, extra) => user(id, sent(head, text), { _yuzunoInput: "home", _yuzunoRequest: mark(head, text, fields), ...extra });
const pasteStart = heads.request.length + 2 + words.request.indexOf("PASTE-A");
const image = `/synthetic/data/input-images/a/${"a".repeat(64)}.png`;
const followMark = mark(heads.follow, words.follow, { request: 72, kind: "followUp", followUp: 3 });
const turn = {
  id: "t1", status: "completed",
  items: [
    request("i-follow", heads.follow, words.follow, { request: 72, kind: "followUp", followUp: 3 }),
    request("i-request", heads.request, words.request, { request: 73, kind: "request" },
      { _yuzunoTextBlocks: [{ id: "p1", start: pasteStart, end: pasteStart + "PASTE-A\nPASTE-B".length }] }),
    request("i-hand", heads.hand, words.hand, { request: 73, kind: "handOff", task: "YN-260" }),
    request("i-lookalike", heads.follow, words.lookalike, { request: 72, kind: "followUp", followUp: 3 }),
    user("i-elsewhere", elsewhere, { _yuzunoInput: "home", content: [{ type: "text", text: elsewhere }, { type: "localImage", path: image }],
      _yuzunoRequest: { projectId: PROJECT, workspaceId: WS, projectName: "atlas-notes", request: 73, kind: "handOff", task: "YN-260" } }),
    // The same text typed in the composer, even carrying a mark: your message as written.
    user("i-typed", sent(heads.follow, words.follow), { _yuzunoInput: "you", _yuzunoRequest: followMark }),
    // From Home by its receipt, with no mark: shown as sent.
    user("i-bare", sent(heads.follow, words.follow), { _yuzunoInput: "home" }),
    // A text the mark does not fit (not the message Core sent): shown as it is.
    user("i-misfit", `${sent(heads.follow, words.follow)}\n[a harness's note]`, { _yuzunoInput: "home", _yuzunoRequest: followMark }),
    { id: "r1", type: "agentMessage", text: "Noted." },
  ],
};
// Core's protocol: never in a card's default view.
const protocol = [WS, PROJECT, "project_route", "replyTo", "task_comment", "splitFollowUp", "Workspace", "travel as they are"];

test("a request message shows its Project, number and kind, then the user's words, and no protocol until asked", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  const follow = page.card("i-follow");
  assert.equal(follow.getAttribute("aria-label"), "Request from Home");
  assert.equal(follow.querySelector(".home-reply-source").textContent, "From Home·R-72 · Follow-up #3·atlas-notes");
  assert.equal(follow.querySelector(".request-message-words").textContent, words.follow, "the words as written, line break kept");
  assert.deepEqual(page.actions("i-follow"), ["Copy words", "Original message", "Open R-72"]);
  assert.equal(page.card("i-request").querySelector(".home-reply-source").textContent, "From Home·R-73 · New request·atlas-notes");
  assert.equal(page.card("i-hand").querySelector(".home-reply-source").textContent, "From Home·R-73 · Handed to YN-260·atlas-notes");
  assert.equal(page.card("i-hand").querySelector(".request-message-words").textContent, words.hand);
  assert.equal(page.card("i-lookalike").querySelector(".request-message-words").textContent, words.lookalike, "a lookalike head is words");
  for (const id of ["i-follow", "i-request", "i-hand"])
    for (const word of protocol) assert.ok(!page.card(id).textContent.includes(word), `${id} shows ${word}`);
  // The header is a message's: You, Send to Agent, Copy link.
  assert.match(page.message("i-follow").querySelector(".message-label").textContent, /You.*Send to Agent/);
  // A pasted block is a chip over the same text, moved back past the head.
  const chip = page.card("i-request").querySelector(".request-message-words button");
  assert.ok(chip, "the pasted block is a chip");
  assert.equal(page.card("i-request").querySelector(".request-message-words").textContent.startsWith("这套内容也要"), true);
  assert.ok(!page.card("i-request").querySelector(".request-message-words").textContent.includes("PASTE-B"), "the block folds its text");
  assert.deepEqual(page.errors, []);
});

test("only Core's mark that fits the text makes a card: typed, unmarked and changed text show as sent", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  for (const id of ["i-typed", "i-bare", "i-misfit"]) {
    assert.equal(page.card(id), null, id);
    assert.equal(page.message(id).querySelector(".user-text").textContent, turn.items.find((item) => item.id === id).content[0].text, id);
  }
  assert.deepEqual(page.errors, []);
});

test("a hand-off whose words went elsewhere says so; its images and files still show", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn({ ...turn, items: [{ ...turn.items[4], _yuzunoFiles: [{ id: "f1", name: "spec.pdf", bytes: 2048, path: "/synthetic/files/spec.pdf" }] }] }, agent);
  const card = page.card("i-elsewhere");
  assert.equal(card.querySelector(".home-reply-source").textContent, "From Home·R-73 · Handed to YN-260·atlas-notes");
  assert.equal(card.querySelector(".request-message-words"), null);
  assert.equal(card.querySelector(".request-message-note").textContent, "The request's words aren't in this message; Original message shows what it says.");
  assert.deepEqual(page.actions("i-elsewhere"), ["Original message", "Open R-73"]);
  for (const word of protocol) assert.ok(!card.textContent.includes(word), `shows ${word}`);
  assert.ok(page.message("i-elsewhere").querySelector(".input-images"), "the images");
  assert.ok(page.message("i-elsewhere").querySelector(".input-files"), "the files");
  await page.press("i-elsewhere", "Original message");
  assert.equal(card.querySelector(".home-reply-original pre").textContent, elsewhere);
  assert.deepEqual(page.errors, []);
});

test("Copy words copies the words; Original message and Copy original have the message exactly as sent", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  await page.press("i-follow", "Copy words");
  await until(() => page.copied.length === 1, "the words copied");
  assert.equal(page.copied[0], words.follow);
  await page.press("i-request", "Copy words");
  await until(() => page.copied.length === 2, "the request's words copied");
  assert.equal(page.copied[1], words.request, "a pasted block's whole text");
  const toggle = await page.press("i-follow", "Original message");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  const original = page.card("i-follow").querySelector(".home-reply-original");
  assert.equal(original.querySelector("pre").textContent, sent(heads.follow, words.follow));
  await page.press("i-follow", "Copy original");
  await until(() => page.copied.length === 3, "the original copied");
  assert.equal(page.copied[2], sent(heads.follow, words.follow));
  assert.deepEqual(page.errors, []);
});

test("Open R-n opens the request it is, as Core marked it; with no way to Home, there is none", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  await page.press("i-follow", "Open R-72");
  // The mark as the page's realm has it: compared by its fields.
  assert.deepEqual(JSON.parse(JSON.stringify(page.window.actions.at(-1))), ["open", followMark]);
  page.window.renderTurn(turn, agent, false);
  assert.deepEqual(page.actions("i-follow"), ["Copy words", "Original message"]);
  assert.deepEqual(page.errors, []);
});

test("in Chinese, and on a phone, the card reads and orders its actions as Home's do", async (t) => {
  const page = mount({ lang: "zh", phone: true });
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  const follow = page.card("i-follow");
  assert.equal(follow.dataset.layout, "phone");
  assert.equal(follow.getAttribute("aria-label"), "来自 Home 的请求");
  assert.equal(follow.querySelector(".home-reply-source").textContent, "来自 Home·R-72 · 追问 #3·atlas-notes");
  assert.equal(page.card("i-request").querySelector(".home-reply-source").textContent, "来自 Home·R-73 · 新请求·atlas-notes");
  assert.equal(page.card("i-hand").querySelector(".home-reply-source").textContent, "来自 Home·R-73 · 转交 YN-260·atlas-notes");
  assert.deepEqual(page.actions("i-follow"), ["复制原话", "打开 R-72", "原始消息"]);
  assert.deepEqual([...follow.querySelectorAll("footer > button.second")].map((b) => b.textContent.trim()), ["原始消息"]);
  assert.equal(page.card("i-elsewhere").querySelector(".request-message-note").textContent, "这条消息不含请求原话；原始消息里有它的全文。");
  assert.deepEqual(page.errors, []);
});

test("a request opened from a follow-up or a proposal says where from", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn({ id: "t2", status: "completed", items: [
    request("i-split", heads.request, words.hand, { request: 74, kind: "request", opened: { from: "split", request: 72, followUp: 3 } }),
    request("i-proposal", heads.request, words.hand, { request: 75, kind: "request", opened: { from: "proposal", request: 70 } }),
  ] }, agent);
  assert.equal(page.card("i-split").querySelector(".home-reply-title").textContent, "R-74 · Opened from follow-up #3 of R-72");
  assert.equal(page.card("i-proposal").querySelector(".home-reply-title").textContent, "R-75 · From a proposal under R-70");
  assert.deepEqual(page.errors, []);
});

// Long words sent with no pasted blocks fold to a Long text, as Home shows
// the same request's words (RequestBlocks.tsx); Copy words has them all.
test("long words with no pasted blocks fold as Home folds them", async (t) => {
  const page = mount();
  t.after(page.close);
  const long = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行`).join("\n");
  page.window.renderTurn({ id: "t4", status: "completed", items: [request("i-long", heads.request, long, { request: 76, kind: "request" })] }, agent);
  const words = page.card("i-long").querySelector(".request-message-words");
  assert.ok(words.querySelector(".pasted-text-chip"), "a Long text chip");
  assert.match(words.textContent, /Long text/);
  assert.ok(!words.textContent.includes("第 14 行"));
  await page.press("i-long", "Copy words");
  await until(() => page.copied.length === 1, "the words copied");
  assert.equal(page.copied[0], long);
  assert.deepEqual(page.errors, []);
});

// YN-201: a request message too large for the window is Core's preview, its
// start only, with the mark kept: the card shows the start of the words, and
// the whole is read from the original on demand.
test("a large request message shows the start of its words and reads the whole on demand", async (t) => {
  const long = `${"很长的原话。".repeat(40)}\n${"下一段。".repeat(4000)}`;
  const whole = sent(heads.follow, long);
  const start = whole.slice(0, 1800);
  const big = { id: "i-big", type: "historyPreview", status: "completed", _yuzunoWindowPreview: { type: "userMessage", bytes: 51_234 },
    _yuzunoInput: "home", _yuzunoRequest: mark(heads.follow, long, { request: 72, kind: "followUp", followUp: 3 }), text: start };
  const page = mount({ respond: (url) => url === "/api/agents/a/items/i-big/original?turnId=t3"
    ? { body: { id: "i-big", type: "userMessage", content: [{ type: "text", text: whole }] } } : undefined });
  t.after(page.close);
  page.window.scopeRequests("ws-1");
  page.window.renderTurn({ id: "t3", status: "completed", items: [big, { id: "r3", type: "agentMessage", text: "Noted." }] }, agent);
  const card = page.card("i-big");
  assert.ok(card, "a preview with Core's mark is a request card");
  assert.equal(card.querySelector(".request-message-words").textContent, start.slice(heads.follow.length + 2));
  assert.match(card.querySelector(".request-message-note").textContent, /^Only the start of this long message is shown\./);
  assert.equal(card.querySelector(".request-message-words .message-text-block"), null, "the start is no Long text opening only the start");
  const originals = () => page.requests.filter((r) => r.url.includes("/original")).map((r) => r.url);
  assert.deepEqual(originals(), [], "nothing read until asked");
  await page.press("i-big", "Show the whole message");
  await until(() => card.querySelector(".request-message-words").textContent === long, "the whole words");
  assert.equal(card.querySelector(".request-message-words .message-text-block"), null, "asked for, the whole is drawn");
  assert.equal(card.querySelector(".request-message-note"), null);
  assert.deepEqual(originals(), ["/api/agents/a/items/i-big/original?turnId=t3"]);
  await page.press("i-big", "Copy words");
  await until(() => page.copied.length === 1, "the whole words copied");
  assert.equal(page.copied[0], long);
  assert.deepEqual(page.errors, []);
});

test("the mark is checked in the shapes Core writes, and placed only where the text fits", () => {
  const item = (extra) => ({ id: "x", type: "userMessage", _yuzunoInput: "home", ...extra });
  assert.deepEqual(requestMarkOf(item({ _yuzunoRequest: followMark })), followMark);
  for (const bad of [
    { ...followMark, request: 0 }, { ...followMark, kind: "reply" }, { ...followMark, followUp: undefined },
    { ...followMark, wordsAt: undefined }, { ...followMark, wordsAt: 1 }, { ...followMark, projectId: 7 },
    { ...followMark, kind: "request", wordsAt: undefined, wordsLength: undefined },
  ]) assert.equal(requestMarkOf(item({ _yuzunoRequest: bad })), null, JSON.stringify(bad));
  assert.equal(requestMarkOf(item({ _yuzunoInput: "you", _yuzunoRequest: followMark })), null);
  assert.equal(requestMarkOf({ id: "x", type: "agentMessage", _yuzunoInput: "home", _yuzunoRequest: followMark }), null);
  const text = sent(heads.follow, words.follow);
  assert.deepEqual(requestWords(followMark, text, undefined, false), { kind: "words", words: words.follow, blocks: undefined, partial: false });
  assert.deepEqual(requestWords(followMark, text, [], false).blocks, [], "blocks given, even none: the words are never folded as unblocked text");
  assert.equal(requestWords(followMark, `${text}!`, undefined, false), null, "longer than the message Core sent");
  assert.equal(requestWords(followMark, text.replace("\n\n", "\n "), undefined, false), null, "no blank line before the words");
  assert.deepEqual(requestWords(followMark, text.slice(0, 20), undefined, true), { kind: "words", words: "", partial: true }, "a preview cut in the head");
  assert.deepEqual(requestWords({ ...followMark, wordsAt: undefined, wordsLength: undefined, kind: "handOff" }, elsewhere, undefined, false), { kind: "elsewhere" });
  // UTF-16, as Core counts for the web: an astral character is two units.
  const fox = { ...followMark, wordsAt: "🦊头".length + 2, wordsLength: "原话😀".length };
  assert.deepEqual(requestWords(fox, "🦊头\n\n原话😀", undefined, false), { kind: "words", words: "原话😀", blocks: undefined, partial: false });
});

// Live (T-6, T-9, R-73): a streamed copy of a user message lacks what Core
// reads from its receipt; the copy keeps the shown message's marks until
// the detail is read again.
test("a streamed copy of a request message keeps its marks", () => {
  const shown = request("i-follow", heads.follow, words.follow, { request: 72, kind: "followUp", followUp: 3 });
  const detail = { agent, turns: [{ id: "t1", status: "inProgress", items: [shown] }], pending: [], artifacts: [] };
  const streamed = { id: "i-follow", type: "userMessage", clientId: "c-i-follow", content: [{ type: "text", text: sent(heads.follow, words.follow) }] };
  const patched = patchDetail(detail, { type: "agent.item", agentId: "a", rev: 2, turnId: "t1", item: streamed });
  const item = patched.turns[0].items[0];
  assert.equal(item._yuzunoInput, "home");
  assert.deepEqual(item._yuzunoRequest, shown._yuzunoRequest);
  assert.equal(item._yuzunoHome, undefined);
  // A new message's copy, or one Core has marked again, is as it came.
  const again = patchDetail(detail, { type: "agent.item", agentId: "a", rev: 3, turnId: "t1", item: { ...streamed, _yuzunoInput: "you" } });
  assert.equal(again.turns[0].items[0]._yuzunoInput, "you");
  assert.equal(again.turns[0].items[0]._yuzunoRequest, undefined);
});

// YN-260: wherever a message's text is listed, copied or sent on by
// default, a request from Home gives the user's words, as its card shows
// them; the message as sent stays behind Original message.
test("the Turn's list, its pin, Copy turn and Send to Agent give a request's words, not Core's head", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  // What the pin, the Turn navigator and the rail's Turn index list.
  const listed = Object.fromEntries(JSON.parse(JSON.stringify(page.window.userRequests(turn))).map((r) => [r.id, r]));
  assert.equal(listed["i-follow"].text, words.follow);
  assert.equal(listed["i-request"].text, words.request);
  const paste = words.request.indexOf("PASTE-A");
  assert.deepEqual(listed["i-request"].blocks, [{ id: "p1", start: paste, end: paste + "PASTE-A\nPASTE-B".length }], "the block, over the words");
  assert.equal(listed["i-hand"].text, words.hand);
  assert.equal(listed["i-lookalike"].text, words.lookalike, "a lookalike head is words");
  // Not a request's words: as sent.
  assert.equal(listed["i-elsewhere"].text, `${elsewhere}\n[Image]`);
  for (const id of ["i-typed", "i-bare", "i-misfit"]) assert.equal(listed[id].text, turn.items.find((item) => item.id === id).content[0].text, id);
  // Copy turn.
  const copied = page.window.turnText(turn).split("\n\nYou\n");
  assert.equal(copied[0], `You\n${words.follow}`);
  assert.equal(copied[1], words.request);
  assert.equal(copied[2], words.hand);
  for (const part of copied.slice(0, 3)) for (const word of protocol) assert.ok(!part.includes(word), `Copy turn has ${word}`);
  assert.equal(copied[5], sent(heads.follow, words.follow), "typed text is copied as typed");
  // Send to Agent: the words go on as the user's message.
  page.message("i-follow").querySelector(".send-to-agent-button").click();
  await tick();
  const bo = await until(() => [...page.document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((b) => b.textContent.includes("Bo")), "Bo offered");
  bo.click();
  await tick();
  const [kind, source, to] = JSON.parse(JSON.stringify(page.window.actions.at(-1)));
  assert.deepEqual([kind, to], ["handoff", "b"]);
  assert.deepEqual([source.author, source.text, source.excerpt], [{ kind: "user" }, words.follow, false]);
  page.message("i-typed").querySelector(".send-to-agent-button").click();
  await tick();
  (await until(() => [...page.document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((b) => b.textContent.includes("Bo")), "Bo offered")).click();
  await tick();
  assert.equal(JSON.parse(JSON.stringify(page.window.actions.at(-1)))[1].text, sent(heads.follow, words.follow), "typed text goes on as typed");
  // The card's Original message still has the message as sent.
  await page.press("i-follow", "Original message");
  assert.equal(page.card("i-follow").querySelector(".home-reply-original pre").textContent, sent(heads.follow, words.follow));
  assert.deepEqual(page.errors, []);
});
