import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { FOLD_CHARS, FOLD_LINES, foldSource } from "../src/home-reply/home-reply-model.ts";
import { unfoldBlocks } from "./request-blocks-driver.mjs";

// T-9: a reply the user sent from Home shows in the conversation as its
// answer (Dev 7's hr5), drawn only from `_yuzunoHome`, the snapshot Core
// keeps with its receipt. The real Turn, with the app's Send to Agent and
// "Open on Home" stood in for; the real Home, with Core answered here.
// Synthetic data only; no Core, browser or web/dist writes.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "home-reply-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {Turn} from ${JSON.stringify(path.join(root, "src/components.tsx"))};
import {Home} from ${JSON.stringify(path.join(root, "src/home/Home.tsx"))};
import {HandoffContext} from ${JSON.stringify(path.join(root, "src/SendToAgent.tsx"))};
import {HomeReplyLinks} from ${JSON.stringify(path.join(root, "src/home-reply/HomeReply.tsx"))};
import {scopeRequests} from ${JSON.stringify(path.join(root, "src/api.ts"))};
window.scopeRequests=scopeRequests;
const root=createRoot(document.getElementById('root'));
const handoff={agents:()=>window.fixtureAgents,send:(source,agentId)=>{window.actions.push(['handoff',source,agentId]);return true;}};
const links={open:(origin,from)=>window.actions.push(['open',origin,from])};
window.renderTurn=(turn,agent,withLinks=true)=>flushSync(()=>root.render(<HandoffContext.Provider value={handoff}><HomeReplyLinks.Provider value={withLinks?links:null}><Turn turn={turn} index={0} agent={agent} onFile={()=>{}}/></HomeReplyLinks.Provider></HandoffContext.Provider>));
// A Project's page opens as the app opens it (YN-86): its id, and a jump to the card named.
function Shell({arrival}){
  const [project,setProject]=React.useState(null);
  const [jump,setJump]=React.useState(null);
  return <Home workspaceId="ws-1" revision={0} jobsRevision={0} agents={[]} projects={[]} readOnly={false} onNavigate={()=>{}} onChanged={()=>{}} arrival={arrival} onBackToReply={(link)=>window.actions.push(['back',link])}
    project={project} jumpTo={jump} onOpenProject={(id,key)=>{setProject(id);setJump((j)=>({projectId:id,sectionKey:key,n:(j?.n??0)+1}));}} onCloseProject={()=>setProject(null)}/>;
}
window.renderHome=(arrival)=>root.render(<Shell arrival={arrival}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "HomeReply", formats: ["iife"] } },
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
function mount({ phone = false, respond } = {}) {
  const errors = [];
  const requests = [];
  const copied = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://reply.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.matchMedia = (query) => ({ matches: phone && query === PHONE, media: query, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  // jsdom has no element scrolling; a Project's page starts at its top (Home.tsx).
  window.HTMLElement.prototype.scrollTo = function () {};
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
  const card = (id) => message(id)?.querySelector(".home-reply") ?? null;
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

const agent = { id: "a", name: "Mori", harness: "codex", status: "idle", cwd: "/fixture", model: "", color: "sage",
  createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 0, reviewedSeq: 0, goal: "" };
const identity = (key, version) => ({ projectId: "p1", key, version, workspaceId: "ws-1" });
const snapshot = (fields) => ({ format: 1, projectName: "atlas-notes", sectionKind: null, title: null, question: null, options: null,
  choice: null, text: null, form: null, ...fields });
const options = [{ id: "fifty", label: "每页 50 行（推荐）" }, { id: "hundred", label: "每页 100 行" }, { id: "scroll", label: "不分页，保持滚动" }];
// What Core composed and sent the Agent (project_brief/home.rs): its keys,
// option ids and handling instructions show only as the original message.
const raw = {
  both: "Reply from the user on Home, to version 3 of the Project Brief section `export-paging` (\"导出页分页方案\") of atlas-notes (Workspace ws-1, Project p1):\n> 导出页表格改为分页后，每页显示多少行？\n\nChose: 每页 50 行（推荐） (fifty)\n\n先用 50 行；手机上再看一下底部翻页按钮会不会挡住最后一行。\n\nThe ask is now replied and out of the user's Needs you. Act on this reply, then resolve it with brief_update {op:\"resolve\", key:\"export-paging\"}.",
  form: "Reply from the user on Home, to version 1 of the Project Brief section `weekly` (\"周报需要哪些部分？\") of atlas-notes (Workspace ws-1, Project p1):\n> 周报需要哪些部分？\n\nAnswers to “周报内容”:\n- 包含的部分: 进展, 风险\n- 截止时间: 周五 18:00\n- 补充说明: 风险部分请列出负责人。\n- 附件: (no answer)\n\n{\"formId\":\"weekly-form\",\"answers\":{\"parts\":[\"progress\",\"risks\"],\"due\":\"friday\",\"note\":\"风险部分请列出负责人。\",\"files\":[]}}\n\nThe ask is now replied … brief_update {op:\"resolve\", key:\"weekly\"}.",
  card: "Reply from the user on Home, to version 4 of the Project Brief section `progress` (\"本周进展\") of atlas-notes (Workspace ws-1, Project p1):\n\n第三项的数字和附件里的不一致，请核对后更新这张卡片。",
  project: "Reply from the user on Home, about the Project Brief of atlas-notes:\n\n这周先别加新卡片了，把已有的两张整理完再说。",
  earlier: "Reply from the user on Home, to the Project Brief section `weekly-plan` (\"本周计划\") of atlas-notes:\n> 本周先做哪一项？\n\nChose: 先做导出页 (export-first)\n\nThe ask is now replied … brief_update {op:\"resolve\", key:\"weekly-plan\"}.",
};
const user = (id, text, extra) => ({ id, type: "userMessage", clientId: `c-${id}`, content: [{ type: "text", text }], ...extra });
const home = (id, text, origin) => user(id, text, { _yuzunoInput: "home", _yuzunoHome: origin });
const bothOrigin = { ...identity("export-paging", 3), snapshot: snapshot({ sectionKind: "ask", title: "导出页分页方案",
  question: "导出页表格改为分页后，每页显示多少行？", options, choice: options[0], text: "先用 50 行；手机上再看一下底部翻页按钮会不会挡住最后一行。" }) };
const formOrigin = { ...identity("weekly", 1), snapshot: snapshot({ sectionKind: "ask", title: "周报需要哪些部分？", question: "周报需要哪些部分？",
  options: [], form: { id: "weekly-form", title: "周报内容", fields: [
    { id: "parts", label: "包含的部分", type: "multi", answer: ["进展", "风险"] },
    { id: "due", label: "截止时间", type: "single", answer: "周五 18:00" },
    { id: "note", label: "补充说明", type: "text", answer: "风险部分请列出负责人。" },
    { id: "files", label: "附件", type: "multi", answer: [] },
  ] } }) };
const cardOrigin = { ...identity("progress", 4), snapshot: snapshot({ sectionKind: "report", title: "本周进展", text: "第三项的数字和附件里的不一致，请核对后更新这张卡片。" }) };
const projectOrigin = { ...identity(null, null), snapshot: snapshot({ text: "这周先别加新卡片了，把已有的两张整理完再说。" }) };
const earlierOrigin = identity("weekly-plan", 2);
const turn = {
  id: "t1", status: "completed",
  items: [
    home("i-both", raw.both, bothOrigin),
    home("i-form", raw.form, formOrigin),
    home("i-card", raw.card, cardOrigin),
    home("i-project", raw.project, projectOrigin),
    home("i-earlier", raw.earlier, earlierOrigin),
    // The same words typed in the composer, even carrying a snapshot: not a reply from Home.
    user("i-typed", raw.both, { _yuzunoInput: "you", _yuzunoHome: bothOrigin }),
    // From Home by its receipt, with no identity Core attached: shown as sent.
    user("i-bare", raw.earlier, { _yuzunoInput: "home" }),
    { id: "r1", type: "agentMessage", text: "Noted." },
  ],
};
// Where the protocol shows: never in a card's default view.
const protocol = ["export-paging", "fifty", "brief_update", "Reply from the user on Home", "weekly-form", "progress)", "Workspace ws-1"];

test("a reply from Home shows its answer first, where it came from on one line, and no protocol until asked", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  const both = page.card("i-both");
  assert.equal(both.querySelector(".home-reply-source").textContent, "From Home·导出页分页方案·atlas-notes");
  assert.equal(both.querySelector(".home-reply-choice").textContent, "每页 50 行（推荐）");
  // The user's words, as Markdown: a paragraph (YN-201).
  assert.equal(both.querySelector(".home-reply-words").textContent.trim(), bothOrigin.snapshot.text);
  assert.deepEqual(page.actions("i-both"), ["Copy answer", "Question", "Original message", "Open on Home"]);
  // A form: each field with its answer, several as pills, an empty one said so.
  const form = page.card("i-form");
  assert.equal(form.querySelector(".home-reply-form-title").textContent, "Answers to “周报内容”");
  assert.deepEqual([...form.querySelectorAll("dt")].map((d) => d.textContent), ["包含的部分", "截止时间", "补充说明", "附件"]);
  assert.deepEqual([...form.querySelectorAll("dd")].map((d) => [d.textContent.trim(), d.hasAttribute("data-empty")]),
    [["进展风险", false], ["周五 18:00", false], ["风险部分请列出负责人。", false], ["Not answered", true]]);
  assert.deepEqual([...form.querySelectorAll("dd li")].map((li) => li.textContent), ["进展", "风险", "周五 18:00"]);
  // A card's version, and a reply to the whole Brief; neither has a Question.
  assert.equal(page.card("i-card").querySelector(".home-reply-source").textContent, "From Home·本周进展version 4·atlas-notes");
  assert.deepEqual(page.actions("i-card"), ["Copy answer", "Original message", "Open on Home"]);
  assert.equal(page.card("i-project").querySelector(".home-reply-source").textContent, "From Home·Project Brief·atlas-notes");
  for (const id of ["i-both", "i-form", "i-card", "i-project", "i-earlier"])
    for (const word of protocol) assert.ok(!page.card(id).textContent.includes(word), `${id} shows ${word}`);
  // The header is a message's: You, Send to Agent.
  assert.match(page.message("i-both").querySelector(".message-label").textContent, /You.*Send to Agent/);
  assert.deepEqual(page.errors, []);
});

test("only Core's own marking makes a card: typed words, a message with no identity, and an earlier reply", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  // The same text typed in the composer, a snapshot on it or not, is your message as written.
  assert.equal(page.card("i-typed"), null);
  assert.equal(page.message("i-typed").querySelector(".user-text").textContent, raw.both);
  assert.equal(page.card("i-bare"), null);
  assert.equal(page.message("i-bare").querySelector(".user-text").textContent, raw.earlier);
  // An earlier reply: a small container, nothing read from its text, the message as sent one click away.
  const earlier = page.card("i-earlier");
  assert.ok(earlier.classList.contains("earlier"));
  assert.equal(earlier.querySelector(".home-reply-source").textContent, "From Home·an earlier reply, shown as sent");
  assert.deepEqual(page.actions("i-earlier"), ["Original message", "Open on Home"]);
  assert.ok(!earlier.textContent.includes("先做导出页"), "nothing is read from an earlier reply's text");
  await page.press("i-earlier", "Original message");
  assert.equal(earlier.querySelector(".home-reply-original pre").textContent, raw.earlier);
  assert.deepEqual(page.errors, []);
});

test("Copy answer copies the answer as shown; Copy original and Send to Agent the message exactly as sent", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  await page.press("i-both", "Copy answer");
  await page.press("i-form", "Copy answer");
  await page.press("i-card", "Copy answer");
  await until(() => page.copied.length === 3, "three answers copied");
  assert.deepEqual(page.copied, [
    `每页 50 行（推荐）\n\n${bothOrigin.snapshot.text}`,
    "包含的部分: 进展, 风险\n截止时间: 周五 18:00\n补充说明: 风险部分请列出负责人。\n附件: Not answered",
    cardOrigin.snapshot.text,
  ]);
  await until(() => page.actions("i-both")[0] === "Copied", "Copied shown");
  // The original message: exactly as sent, with its own copy.
  const toggle = await page.press("i-both", "Original message");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  const region = page.document.getElementById(toggle.getAttribute("aria-controls"));
  assert.equal(region.getAttribute("role"), "region");
  assert.equal(region.querySelector("pre").textContent, raw.both);
  await page.press("i-both", "Copy original");
  await until(() => page.copied.length === 4, "original copied");
  assert.equal(page.copied[3], raw.both);
  // Send to Agent hands on the message as sent, never the card's summary.
  [...page.message("i-both").querySelectorAll(".message-label button")].find((b) => /Send to Agent/.test(b.textContent)).click();
  await until(() => page.document.querySelector("[role=menuitem]"), "the Agent menu");
  [...page.document.querySelectorAll("[role=menuitem]")].find((b) => b.textContent.includes("Bo")).click();
  const [, source, to] = page.window.actions.find(([kind]) => kind === "handoff");
  assert.equal(to, "b");
  assert.equal(source.text, raw.both);
  assert.deepEqual(page.errors, []);
});

test("the question as the user saw it opens on demand, its options with the chosen one marked", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  const toggle = await page.press("i-both", "Question");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  const region = page.document.getElementById(toggle.getAttribute("aria-controls"));
  assert.equal(region.querySelector(".home-reply-meta").textContent, "The question as you saw it · version 3");
  assert.equal(region.querySelector("p").textContent, bothOrigin.snapshot.question);
  assert.deepEqual([...region.querySelectorAll("li")].map((li) => [li.textContent, li.classList.contains("chosen")]),
    [["每页 50 行（推荐） (your choice)", true], ["·每页 100 行", false], ["·不分页，保持滚动", false]]);
  // The dot is drawn only: what is read out is the option.
  assert.ok([...region.querySelectorAll("li .dot")].every((dot) => dot.getAttribute("aria-hidden") === "true"));
  await page.press("i-both", "Question");
  assert.equal(page.document.getElementById(toggle.getAttribute("aria-controls")), null);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.deepEqual(page.errors, []);
});

test("Open on Home names the version answered and the message to come back to", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  await page.press("i-both", "Open on Home");
  await page.press("i-earlier", "Open on Home");
  const opened = page.window.actions.filter(([kind]) => kind === "open");
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [
    ["open", bothOrigin, { agentId: "a", turnId: "t1", itemId: "i-both" }],
    ["open", earlierOrigin, { agentId: "a", turnId: "t1", itemId: "i-earlier" }],
  ]);
  // Where Home can't be opened from here, there is no such button.
  page.window.renderTurn(turn, agent, false);
  assert.deepEqual(page.actions("i-both"), ["Copy answer", "Question", "Original message"]);
  assert.deepEqual(page.errors, []);
});

test("a long reply is read whole: its original message is read in full before it is shown or copied", async (t) => {
  const full = `${"很长的补充说明。".repeat(1500)}结尾`;
  const page = mount({
    respond: (url) => url.includes("/items/i-long/payload")
      ? { body: { fields: { content: [{ type: "text", text: full }] } } }
      : undefined,
  });
  t.after(page.close);
  const long = home("i-long", full.slice(0, 2000), { ...identity(null, null), snapshot: snapshot({ text: "也请看附件。" }) });
  long._yuzunoTruncated = { content: { bytes: new TextEncoder().encode(full).length, lines: 1, keep: "head" } };
  page.window.renderTurn({ id: "t2", status: "completed", items: [long] }, agent);
  await page.press("i-long", "Original message");
  await until(() => page.card("i-long").querySelector(".home-reply-original pre")?.textContent === full, "the whole message");
  assert.ok(page.requests.some((r) => r.url.includes("/items/i-long/payload?") && r.url.includes("turnId=t2")));
  await page.press("i-long", "Copy original");
  await until(() => page.copied.length === 1, "original copied");
  assert.equal(page.copied[0], full);
  assert.deepEqual(page.errors, []);
});

// YN-201: a reply from Home too large for the conversation's window, as
// Core sends it (conversation_window.rs bounded_item): its preview, which
// keeps who sent it, when, and the reply as the user saw it; its text only a
// start. The whole message is read from its original.
const bigText = ["按下面的表处理：", "", "| 字段 | 规则 |", "| --- | --- |",
  ...Array.from({ length: 400 }, (_, n) => `| field_${n} | 第 ${n} 条规则 |`), "", "最后一行：超过 5% 先停下来。"].join("\n");
const bigOrigin = { ...identity("cleaning/ask", 3), snapshot: snapshot({ sectionKind: "ask", title: "旧数据清洗规则", question: "怎么清洗？", options: [],
  form: { id: "rules", title: "清洗规则", fields: [{ id: "rules", label: "字段规则", type: "text", answer: bigText }] } }) };
const bigRaw = `Reply from the user on Home, to version 3 of the Project Brief section \`cleaning/ask\` …\n\nAnswers to “清洗规则”:\n- 字段规则: ${bigText}`;
const bigTurn = () => ({ id: "t3", status: "completed", items: [
  { id: "i-big", type: "historyPreview", status: "completed", _yuzunoWindowPreview: { type: "userMessage", bytes: 51_234 },
    text: bigRaw.slice(0, 300), _yuzunoInput: "home", _yuzunoTime: { at: 1_794_800_000_000, source: "core" }, _yuzunoHome: bigOrigin },
  { id: "r3", type: "agentMessage", text: "Noted." },
] });
const originalOf = (text) => ({ body: { id: "i-big", type: "userMessage", content: [{ type: "text", text }] } });
const originalUrl = "/api/agents/a/items/i-big/original?turnId=t3";

test("a reply from Home too large for the window is its card all the same, drawn from what Core kept of it (YN-201)", async (t) => {
  const page = mount({ respond: (url) => (url === originalUrl ? originalOf(bigRaw) : undefined) });
  t.after(page.close);
  page.window.scopeRequests("ws-1");
  page.window.renderTurn(bigTurn(), agent);
  const card = page.card("i-big");
  assert.ok(card, "the card, not Large item · preview");
  assert.equal(page.document.querySelector(".history-item-preview"), null);
  assert.equal(card.querySelector(".home-reply-source").textContent, "From Home·旧数据清洗规则·atlas-notes");
  // It opens its Turn as your message does; nothing to send on, its text being only a start.
  const label = page.message("i-big").querySelector(".message-label").textContent;
  assert.match(label, /You/);
  assert.doesNotMatch(label, /Send to Agent/);
  assert.equal(page.document.querySelectorAll(".input-divider").length, 0, "not a message mid-Turn");
  assert.match(page.document.querySelector(".turn-divider").textContent, /YOUR INPUT/);
  // Its words are Markdown: the table's head and first rows folded, the whole once shown all.
  const words = () => card.querySelector(".home-reply-words");
  assert.ok(words().classList.contains("folded"));
  assert.ok(words().querySelector("table th"), "a table");
  assert.ok(!words().textContent.includes("最后一行"), "folded, only its start is drawn");
  await page.press("i-big", "Show all");
  assert.equal(words().querySelectorAll("tbody tr").length, 400);
  assert.match(words().textContent, /最后一行：超过 5% 先停下来。/);
  // Original message: read whole from its original, for this Turn, and copied whole.
  await page.press("i-big", "Original message");
  await until(() => card.querySelector(".home-reply-original pre")?.textContent === bigRaw, "the whole message");
  assert.ok(page.requests.some((r) => r.url === originalUrl));
  await page.press("i-big", "Copy original");
  await until(() => page.copied.length === 1, "original copied");
  assert.equal(page.copied[0], bigRaw);
  assert.deepEqual(page.errors, []);
});

test("a large reply's original is read and kept for the Workspace the window is in; another's late answer is dropped (YN-201)", async (t) => {
  // T-195: one address can answer as another Workspace, where the same ids name another reply.
  const answers = [];
  const page = mount({ respond: (url) => (url === originalUrl ? new Promise((resolve) => answers.push(resolve)) : undefined) });
  t.after(page.close);
  const pre = () => page.card("i-big").querySelector(".home-reply-original pre").textContent;
  // Until the Workspace is known, nothing of it is read.
  page.window.scopeRequests("");
  page.window.renderTurn(bigTurn(), agent);
  await page.press("i-big", "Original message");
  await tick(60);
  assert.equal(answers.length, 0, "no Workspace yet: nothing read");
  page.window.scopeRequests("ws-1");
  page.window.renderTurn(bigTurn(), agent);
  await until(() => answers.length === 1, "ws-1 asked");
  // The window goes to another Workspace at this address before ws-1 answers.
  page.window.scopeRequests("ws-2");
  page.window.renderTurn(bigTurn(), agent);
  await until(() => answers.length === 2, "ws-2 asked anew");
  answers[0](originalOf("ws-1's message"));
  await tick(60);
  assert.equal(pre(), "", "ws-1's late answer is no one's");
  answers[1](originalOf("ws-2's message"));
  await until(() => pre() === "ws-2's message", "ws-2's own");
  // Back in ws-1: what ws-2 read is not ws-1's.
  page.window.scopeRequests("ws-1");
  page.window.renderTurn(bigTurn(), agent);
  await tick();
  assert.notEqual(pre(), "ws-2's message");
  await until(() => answers.length === 3, "ws-1 asked again");
  answers[2](originalOf("ws-1's message"));
  await until(() => pre() === "ws-1's message", "ws-1's own");
  // Copied for the Workspace it is pressed in: never another's text, never the preview's start.
  page.window.scopeRequests("ws-2");
  await page.press("i-big", "Copy original");
  await until(() => [...page.card("i-big").querySelectorAll("button")].some((b) => b.textContent.trim() === "Couldn't copy"), "the copy refused");
  assert.deepEqual(page.copied, []);
  // Drawn again in ws-2, the open message is read for ws-2, and only its own answer shows.
  await until(() => answers.length === 4, "read for ws-2");
  assert.notEqual(pre(), "ws-1's message");
  answers[3](originalOf("ws-2's message"));
  await until(() => pre() === "ws-2's message", "ws-2's own");
  assert.deepEqual(page.errors, []);
});

test("a reply's words are Markdown cleaned as the conversation's are, folded to a bounded start wherever it cuts (YN-201)", async (t) => {
  const page = mount();
  t.after(page.close);
  const hostile = "Look: <img src=x onerror=\"window.hit=1\"> ![pic](https://example.com/a.png) <iframe src=\"https://example.com\"></iframe> [the plan](https://example.com/plan)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
  // Folds that cut inside a table, a link and a fenced code block.
  const table = ["| k | v |", "| --- | --- |", ...Array.from({ length: 60 }, (_, n) => `| k${n} | v${n} |`)].join("\n");
  const link = `${"字".repeat(2990)}[a link cut short](https://example.com/${"x".repeat(40)})`;
  const code = ["```js", ...Array.from({ length: 60 }, (_, n) => `const line${n} = "<b>${n}</b>";`), "```", "after the code"].join("\n");
  const reply = (id, text) => home(id, "raw", { ...identity(id, 1), snapshot: snapshot({ sectionKind: "ask", title: id, question: "?", options: [], text }) });
  page.window.renderTurn({ id: "t4", status: "completed",
    items: [reply("i-hostile", hostile), reply("i-table", table), reply("i-link", link), reply("i-code", code)] }, agent);
  await tick();
  const hostileCard = page.card("i-hostile");
  assert.equal(hostileCard.querySelectorAll("img, iframe, script").length, 0);
  assert.ok(!hostileCard.innerHTML.includes("onerror"));
  assert.equal(page.window.hit, undefined);
  assert.ok(hostileCard.querySelector(".home-reply-words table"));
  assert.equal(hostileCard.querySelector(".home-reply-words a")?.textContent, "the plan");
  for (const [id, last] of [["i-table", "k59"], ["i-link", "a link cut short"], ["i-code", "after the code"]]) {
    const words = () => page.card(id).querySelector(".home-reply-words");
    assert.ok(words().classList.contains("folded"), `${id} folds`);
    assert.ok(words().textContent.trim().length <= FOLD_CHARS, `${id}: ${words().textContent.trim().length} characters drawn`);
    assert.ok(!words().textContent.includes(last), `${id}: its end is not drawn folded`);
    assert.equal(words().querySelectorAll("img, iframe, script, b").length, 0, `${id}: Markdown only`);
    await page.press(id, "Show all");
    assert.ok(words().textContent.includes(last), `${id}: whole once shown all`);
  }
  // Where each cuts: whole lines; a first line too long, at FOLD_CHARS, never inside a character.
  assert.equal(foldSource(table), `${table.split("\n").slice(0, FOLD_LINES).join("\n")}\n`);
  assert.equal(foldSource(link), link.slice(0, FOLD_CHARS));
  assert.equal(foldSource(code).split("\n").length - 1, FOLD_LINES);
  const cats = foldSource(`a${"🐈".repeat(2000)}`);
  assert.ok(cats.length < FOLD_CHARS && !/[\uD800-\uDBFF]$/.test(cats));
  assert.equal(foldSource("short"), "short");
  assert.equal(foldSource(""), "");
  assert.deepEqual(page.errors, []);
});

test("on a phone the actions go in the rows they show: Copy answer and Open on Home, then the rest", async (t) => {
  const page = mount({ phone: true });
  t.after(page.close);
  page.window.renderTurn(turn, agent);
  assert.equal(page.card("i-both").dataset.layout, "phone");
  assert.deepEqual(page.actions("i-both"), ["Copy answer", "Open on Home", "Question", "Original message"]);
  assert.deepEqual(page.actions("i-card"), ["Copy answer", "Open on Home", "Original message"]);
  assert.deepEqual(page.actions("i-earlier"), ["Original message", "Open on Home"]);
  assert.deepEqual([...page.card("i-both").querySelectorAll("footer > button.second")].map((b) => b.textContent.trim()), ["Question", "Original message"]);
  assert.deepEqual(page.errors, []);
});

// Home, as Core reads it, for arrivals. Section `id` is Core's identity on
// Home: kept through edits, a resolve and a seen card written again; new for
// a key written anew. Versions only rise under a key; resolving adds one,
// removing and marking seen keep the version (project_brief, update.rs).
const owner = { agentId: "a", name: "Mori", state: "active" };
const body = { root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["note"] }, note: { type: "Markdown", props: { text: "手机上翻页按钮会挡住最后一行。" } } } };
const section = (key, id, version, extra = {}) => ({ id, key, kind: "report", title: `About ${key}`, version, owner,
  updatedAt: "2026-11-01T14:05:00Z", updatedTurnId: null, body, attachments: [], refs: {}, seen: null, history: false, ...extra });
const ask = (key, id, version, extra = {}) => section(key, id, version, { kind: "ask", title: "导出页分页方案",
  ask: { question: "改成每页 40 行？", reply: { options: [{ id: "forty", label: "每页 40 行" }, { id: "keep", label: "保持 50 行" }] }, state: "open" }, ...extra });
const ended = (make, key, id, version, reason) => make(key, id, version, { history: true, historyReason: reason,
  ...(make === ask ? { ask: { question: "?", reply: { freeText: true }, state: reason === "resolved" ? "resolved" : "open" } } : {}) });
const homeData = (sections, history = [], teamSections = undefined) => ({
  generatedAt: "2026-11-01T14:30:00Z", order: ["p1"], needsYou: [],
  projects: [{ project: { id: "p1", name: "atlas-notes" }, agents: { working: 0, idle: 0, waiting: 0, error: 0, offline: 0, total: 0 },
    errors: [], pending: [], jobs: [], unseen: 0, missing: [], brief: { version: 3, sections, history, ...(teamSections ? { teamSections } : {}) } }],
});
const machine = { at: "2026-11-01T14:30:00Z", cpu: { cores: 4, totalPct: 0, jobsPct: 0, agentsPct: 0, otherPct: 0 },
  memory: { totalMiB: 4096, usedMiB: 0, availableMiB: 4096, jobsMiB: 0, agentsMiB: 0 }, gpus: null, jobs: [] };
const back = { workspaceId: "ws-1", agentId: "a", turnId: "t1", itemId: "i-both" };
// The ask answered at version 3, section 10; a report answered at version 1, section 30.
const askReply = { ...bothOrigin, sectionId: 10 };
const reportReply = { ...identity("plan", 1), sectionId: 30, snapshot: snapshot({ sectionKind: "report", title: "About plan", text: "Looks right." }) };
async function arrive(data, origin, n = 1) {
  const page = mount({ respond: (url) => ({ body: url === "/api/home" ? data : url === "/api/machine-load" ? machine : { repositories: [], links: [] } }) });
  page.window.renderHome({ origin, back, n });
  // Its project's page (YN-86), or, its project gone, the whole of Home saying so.
  await until(() => page.document.querySelector(".project-home, .home-projects > .home-reply-arrival"), "Home read");
  await tick(40);
  return page;
}
const note = (page) => page.document.querySelector(".home-reply-arrival");
const cardOf = (page, key) => (unfoldBlocks(page.document), page.document.querySelector(`[data-section-key="${key}"]`));
// The landing waits for the page's requests (a card is in its request's block); since W5 an open Ask is drawn on the
// page's first render, so the card is there before the focus is: wait for the focus, not a fixed time.
const focused = (page, card, label = "the card it answered is focused") => until(() => page.document.activeElement === card(), label);
const pressBack = (page) => [...note(page).querySelectorAll("button")].find((b) => b.textContent === "Back to your reply").click();
async function arrivals(cases) {
  for (const [label, data, origin, check] of cases) {
    const page = await arrive(data, origin);
    try {
      await check(page);
      assert.deepEqual(page.errors, [], label);
    } catch (error) {
      error.message = `${label}: ${error.message}`;
      throw error;
    } finally {
      page.close();
    }
  }
}
const above = (page, said) => {
  assert.equal(note(page)?.textContent, said);
  assert.ok(note(page).parentElement.classList.contains("project-home-main"), "above the project's cards");
};

test("on Home, the same section later says which version was answered, in its card, with the way back", async (t) => {
  const page = await arrive(homeData([ask("export-paging", 10, 4)]), askReply);
  t.after(page.close);
  assert.equal(note(page).closest('[data-section-key="export-paging"]'), cardOf(page, "export-paging"));
  assert.equal(note(page).textContent, "You replied to version 3 of this ask. It has changed since; this is version 4, not the one you answered.Back to your reply");
  await focused(page, () => cardOf(page, "export-paging"));
  pressBack(page);
  assert.deepEqual(JSON.parse(JSON.stringify(page.window.actions)), [["back", back]]);
  assert.deepEqual(page.errors, []);
});

test("on Home, a resolved, removed or seen section is said from its own record, the same version only shown", async () => {
  await arrivals([
    ["same version", homeData([ask("export-paging", 10, 3)]), askReply, async (page) => {
      assert.equal(note(page), null);
      await focused(page, () => cardOf(page, "export-paging"));
    }],
    // Resolving adds a version: the record is the section's by its identity, not by version.
    ["resolved", homeData([], [ended(ask, "export-paging", 10, 4, "resolved")]), askReply, (page) =>
      above(page, "You replied to version 3. Its author has resolved this ask; it is under History on this project.")],
    ["removed", homeData([], [ended(ask, "export-paging", 10, 3, "removed")]), askReply, (page) =>
      above(page, "You replied to version 3. Its author removed this card from Home.")],
    ["seen", homeData([], [ended(section, "plan", 30, 1, "seen")]), reportReply, (page) =>
      above(page, "You replied to version 1. This card is now under History on this project.")],
    // YN-86 S2a: archived with its task, never said as removed by its author.
    ["archived", homeData([], [ended(section, "plan", 30, 1, "archived")]), reportReply, (page) =>
      above(page, "You replied to version 1. This card was archived when its task ended; it is under History on this project.")],
    // YN-195: its author no longer a lead, never said as removed by its author either.
    ["lead-left", homeData([], [ended(section, "plan", 30, 1, "lead-left")]), reportReply, (page) =>
      above(page, "You replied to version 1. Its author no longer leads this project, so the card is under History on this project.")],
    // A seen card its owner writes again is the same section on Home.
    ["seen, written again", homeData([section("plan", 30, 2)]), reportReply, (page) => {
      assert.equal(note(page).textContent, "You replied to version 1 of this card. It has changed since; this is version 2, not the one you answered.Back to your reply");
      assert.ok(note(page).closest('[data-section-key="plan"]'));
    }],
  ]);
});

test("on Home, a key written anew is another section: its fate is never told as the one answered", async () => {
  const never = (page) => {
    assert.equal(note(page).querySelector("button")?.textContent, "Back to your reply");
    assert.ok(!cardOf(page, "plan") || page.document.activeElement !== cardOf(page, "plan"), "another card is not opened as the one answered");
    assert.ok(!cardOf(page, "plan")?.hasAttribute("data-home-highlight"));
    assert.ok(!note(page).closest("[data-section-key]"), "not in another card");
  };
  await arrivals([
    // The report answered was removed; its key was then written as an ask and resolved.
    ["removed, key asked anew and resolved", homeData([], [ended(section, "plan", 30, 1, "removed"), ended(ask, "plan", 31, 3, "resolved")]), reportReply,
      (page) => above(page, "You replied to version 1. Its author removed this card from Home.")],
    // The same, with the report's own History expired: nothing is said of it but that Home can't tell.
    ["history expired, key asked anew and resolved", homeData([], [ended(ask, "plan", 31, 3, "resolved")]), reportReply, (page) => {
      above(page, "You replied to version 1. Home has no record of what became of it.Back to your reply");
      never(page);
      pressBack(page);
      assert.deepEqual(JSON.parse(JSON.stringify(page.window.actions)), [["back", back]]);
    }],
    // Another live card under the key now.
    ["history expired, key live again", homeData([ask("plan", 31, 2)]), reportReply, (page) => {
      above(page, "You replied to version 1. Home can't tell whether this card is the one you answered; under this name it is version 2 now.Back to your reply");
      never(page);
    }],
    ["no record at all", homeData([section("other", 40, 1)]), reportReply, (page) => {
      above(page, "You replied to version 1. Home has no record of what became of it.Back to your reply");
    }],
  ]);
});

test("on Home, a reply that names no section is told only by its very version", async () => {
  const legacy = { ...bothOrigin };
  assert.equal(legacy.sectionId, undefined);
  await arrivals([
    ["same version", homeData([ask("export-paging", 10, 3)]), legacy, async (page) => {
      assert.equal(note(page), null);
      await focused(page, () => cardOf(page, "export-paging"));
    }],
    // A later version may be another section: Home can't tell, and opens no card as the one answered.
    ["later version", homeData([ask("export-paging", 11, 4)]), legacy, (page) => {
      above(page, "You replied to version 3. Home can't tell whether this card is the one you answered; under this name it is version 4 now.Back to your reply");
      assert.notEqual(page.document.activeElement, cardOf(page, "export-paging"));
    }],
    // Removing and marking seen keep the version: that very record is the one answered.
    ["removed at that version", homeData([], [ended(ask, "export-paging", 10, 3, "removed")]), legacy, (page) =>
      above(page, "You replied to version 3. Its author removed this card from Home.")],
    // Resolving adds a version: without the section's identity, nothing proves it was the one answered.
    ["resolved after", homeData([], [ended(ask, "export-paging", 10, 4, "resolved")]), legacy, (page) =>
      above(page, "You replied to version 3. Home has no record of what became of it.Back to your reply")],
  ]);
});

// R1 839f91d1: a section kept out of view (its author no longer a content
// editor) is the Project's own (YN-212: before, the page's closed "Cards from
// the team"): a reply to it opens what holds it.
// W5, R-27 §3.5: the Project's open Ask stands in Needs you, so landing on it opens nothing; its card is unfolded and
// focused.
test("on Home, the section answered from the team is shown: in Needs you, unfolded and focused, again on each opening", async (t) => {
  const team = (version) => homeData([section("other", 40, 1)], [], [ask("export-paging", 10, version)]);
  const group = (page) => page.document.querySelector("[data-project-block]");
  const shown = (page) => page.document.querySelector('[data-section-key="export-paging"]');
  await arrivals([
    ["same version", team(3), askReply, async (page) => {
      assert.ok(shown(page).closest(".project-ask")?.closest('.request-group[data-group="needs"]'), "the Project's Ask, on its own in Needs you");
      assert.equal(note(page), null);
      await focused(page, () => shown(page));
    }],
    ["changed", team(4), askReply, async (page) => {
      assert.ok(shown(page).closest(".project-ask"));
      assert.equal(note(page).closest('[data-section-key="export-paging"]'), shown(page), "the note in the card it answered");
      await focused(page, () => shown(page));
    }],
  ]);
  // Opened again after the user folded the card and the block: shown again. The user folds it once the page has
  // landed on it (the landing waits for the page's requests, after its first render): before, a late landing could
  // unfold it again (YN-227, the lead's comment 12398). Folded, it stays folded: nothing lands after.
  const page = await arrive(team(4), askReply);
  t.after(page.close);
  await focused(page, () => shown(page), "landed before the user folds it");
  shown(page).querySelector(".home-fold").click();
  await tick(40);
  assert.ok(shown(page).querySelector(".home-card-body").hidden, "folded by the user");
  await tick(200);
  assert.ok(shown(page).querySelector(".home-card-body").hidden, "and still folded: no landing comes after it");
  // The Project's one other card, a report, is under Other (YN-237 ①); the Ask is not: nothing of Other holds it.
  assert.ok(group(page) && !group(page).contains(shown(page)));
  page.window.renderHome({ origin: askReply, back, n: 2 });
  await until(() => shown(page) && !shown(page).querySelector(".home-card-body").hidden, "shown again");
  assert.ok(!group(page).contains(shown(page)), "nothing opened for it: the Ask is in Needs you");
  await tick(40);
  assert.equal(page.document.activeElement, shown(page));
  assert.ok(note(page).closest('[data-section-key="export-paging"]'));
  assert.deepEqual(page.errors, []);
});

// YN-227 (the lead's comment 12405): a reply's landing waits for the page's requests, and the card it lands on may be
// drawn before then; a fold the user makes meanwhile is theirs, and the landing that comes keeps it. Another Open on
// Home is another landing: it unfolds the card.
test("on Home, a card the user folds while its landing waits for the requests stays folded; Open on Home again unfolds it", async (t) => {
  const team = homeData([section("other", 40, 1)], [], [ask("export-paging", 10, 4)]);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const page = mount({ respond: async (url) => {
    if (/\/requests(\?|$)/.test(url)) await held;
    return { body: url === "/api/home" ? team : url === "/api/machine-load" ? machine : { repositories: [], links: [] } };
  } });
  t.after(page.close);
  const shown = () => page.document.querySelector('[data-section-key="export-paging"]');
  page.window.renderHome({ origin: askReply, back, n: 1 });
  await until(() => shown() && page.requests.some((r) => /\/requests/.test(r.url)), "the Ask drawn while the requests are read");
  assert.notEqual(page.document.activeElement, shown(), "not landed yet: the requests are not read");
  shown().querySelector(".home-fold").click();
  await tick(40);
  assert.ok(shown().querySelector(".home-card-body").hidden, "folded by the user");
  release();
  await focused(page, () => shown(), "the landing comes once the requests are read");
  await tick(200);
  assert.ok(shown().querySelector(".home-card-body").hidden, "and keeps the user's fold");
  page.window.renderHome({ origin: askReply, back, n: 2 });
  await until(() => shown() && !shown().querySelector(".home-card-body").hidden, "Open on Home again unfolds it");
  assert.deepEqual(page.errors, []);
});

// Review 63e8f668: the user's last choice counts. Folded and opened again while the landing waits, the card is open
// when the landing comes, as the user left it.
test("on Home, a card folded and opened again while its landing waits is left open", async (t) => {
  const team = homeData([section("other", 40, 1)], [], [ask("export-paging", 10, 4)]);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const page = mount({ respond: async (url) => {
    if (/\/requests(\?|$)/.test(url)) await held;
    return { body: url === "/api/home" ? team : url === "/api/machine-load" ? machine : { repositories: [], links: [] } };
  } });
  t.after(page.close);
  const shown = () => page.document.querySelector('[data-section-key="export-paging"]');
  page.window.renderHome({ origin: askReply, back, n: 1 });
  await until(() => shown() && page.requests.some((r) => /\/requests/.test(r.url)), "the Ask drawn while the requests are read");
  shown().querySelector(".home-fold").click();
  await tick(40);
  assert.ok(shown().querySelector(".home-card-body").hidden, "folded");
  shown().querySelector(".home-fold").click();
  await tick(40);
  assert.ok(!shown().querySelector(".home-card-body").hidden, "and opened again");
  release();
  await focused(page, () => shown(), "the landing comes once the requests are read");
  await tick(200);
  assert.ok(!shown().querySelector(".home-card-body").hidden, "open, as the user left it");
  assert.deepEqual(page.errors, []);
});

test("on Home, another section under the key kept out of view is not opened as the one answered", async () => {
  await arrivals([
    ["key written anew, kept out of view", homeData([section("other", 40, 1)], [], [ask("plan", 31, 2)]), reportReply, (page) => {
      above(page, "You replied to version 1. Home can't tell whether this card is the one you answered; under this name it is version 2 now.Back to your reply");
      assert.notEqual(page.document.activeElement, page.document.querySelector('[data-section-key="plan"]'));
    }],
  ]);
});

test("on Home, a reply to the whole Brief opens its project; a project Home no longer has is said", async (t) => {
  const whole = await arrive(homeData([section("other", 40, 1)]), projectOrigin);
  t.after(whole.close);
  assert.equal(note(whole), null);
  // Its page, at its heading: a page opened is not a card landed on, so nothing frames it (R-23).
  const projectPage = whole.document.querySelector('.project-home[data-project-home="p1"]');
  assert.ok(projectPage, "its project's page is shown");
  await until(() => whole.document.activeElement === projectPage.querySelector(".project-home-head h1"), "its heading has the focus");
  assert.equal(whole.document.querySelector("[data-home-highlight]"), null, "nothing on it is marked, the page least of all");
  const gone = await arrive(homeData([]), { ...askReply, projectId: "p-gone" });
  t.after(gone.close);
  assert.equal(note(gone).textContent, "The project this reply was about is not on Home now.");
  assert.deepEqual([...whole.errors, ...gone.errors], []);
});

test("on a phone, Back to your reply is a 44px target too", async (t) => {
  const page = mount({ phone: true, respond: (url) => ({ body: url === "/api/home" ? homeData([ask("export-paging", 10, 4)]) : url === "/api/machine-load" ? machine : { repositories: [], links: [] } }) });
  t.after(page.close);
  page.window.renderHome({ origin: askReply, back, n: 1 });
  await until(() => note(page), "the arrival note");
  assert.equal(note(page).dataset.layout, "phone");
  assert.deepEqual(page.errors, []);
});

// R-38 §2.1 (the lead's comment 12534): a Project whose requests could not be read is not one with none for the user.
// Read and empty, Needs you says none, quietly; not read, it says so, and the page never says it has nothing.
test("on a Project's page, requests that could not be read never read as Needs you · none", async (t) => {
  // Not read, with no card either: still not "nothing here". Read and empty, with a card: none for the user.
  for (const [status, body, sections, said] of [
    [500, { error: "unavailable" }, [], "Needs you · requests could not be read"],
    [200, { requests: [], hasMore: false }, [section("other", 40, 1)], "Needs you · none"],
  ]) {
    const page = mount({ respond: (url) => (/\/requests(\?|$)/.test(url) ? { status, body }
      : { body: url === "/api/home" ? homeData(sections) : url === "/api/machine-load" ? machine : { repositories: [], links: [] } }) });
    t.after(page.close);
    page.window.renderHome({ origin: projectOrigin, back, n: 1 });
    const line = await until(() => page.document.querySelector(".request-group-none"), `${status}: its Needs you line`);
    assert.equal(line.textContent.trim(), said);
    assert.equal(line.hasAttribute("data-unknown"), status !== 200);
    assert.equal(page.document.querySelector(".home-brief-empty"), null, "the page never says it has nothing");
    assert.deepEqual(page.errors, []);
  }
});

// R-50 (YN-237 ②, review 4324938d): what a request keeps under Details — an answered Ask of its task, its second
// task's card, a task's earlier card — is found by its section's key. Open on Home opens that Details (and no other
// fold of the block) and lands on the section with the focus; another Open on Home into the same request lands too,
// after the user folded Details again.
test("on Home, Open on Home lands under a request's Details: an answered Ask, a second task's card, an earlier card", async (t) => {
  const responsible = { agentId: "a", name: "Mori", kind: "executor", state: "running" };
  const bound = (task) => ({ task: { id: task, title: task, status: "doing", archived: false }, responsible });
  const status = (key, id, at, task) => section(key, id, 2, { kind: "status", updatedAt: at, status: { asOf: at, validFor: 86_400, stale: false },
    card: bound(task) });
  const now = status("yn-91", 41, "2026-11-01T14:20:00Z", "YN-91");
  const second = status("yn-93", 42, "2026-11-01T13:50:00Z", "YN-93");
  const earlier = status("yn-91/lead", 44, "2026-11-01T12:00:00Z", "YN-91");
  const answered = section("yn-91/copy", 43, 2, { kind: "ask", title: "Copy tone", card: bound("YN-91"),
    ask: { question: "Casual copy?", state: "replied", repliedAt: "2026-11-01T14:10:00Z", replyText: "Yes", reply: { freeText: true } } });
  const routedCard = (s, task) => ({ sectionId: s.id, key: s.key, title: s.title, live: true, task: { id: task, status: "doing", archived: false }, responsible });
  const r9 = { id: "req-9", n: 9, text: "Words of R-9", textBlocks: null, images: [], files: [], title: "Request 9", createdAt: "2026-11-01T11:00:00Z",
    frontAgentId: "a", messageId: "m9", delivery: "accepted", replies: [], notes: [], routes: [], state: "doing", lines: [],
    cards: [routedCard(now, "YN-91"), routedCard(second, "YN-93")], progress: { cards: 2, ended: 0 } };
  const data = homeData([now, second, earlier, answered]);
  const page = mount({ respond: (url) => ({ body: url === "/api/home" ? data : /\/api\/projects\/p1\/requests(\?|$)/.test(url)
    ? { requests: [r9], hasMore: false } : url === "/api/machine-load" ? machine : { repositories: [], links: [] } }) });
  t.after(page.close);
  const doc = page.document;
  const at = (key) => doc.getElementById(`home-section-p1-${key}`);
  const block = () => doc.querySelector('[data-request-block="9"]');
  const details = () => block().querySelector(".request-block-details");
  const earlierFold = () => block().querySelector('.request-task[data-task="YN-91"] > .request-task-earlier');
  const origin = (key, sectionId, kind, fields = {}) => ({ ...identity(key, 2), sectionId, snapshot: snapshot({ sectionKind: kind, title: `About ${key}`, ...fields }) });

  // The answered Ask: Details and its line open, and the landing is on its card, with the focus.
  page.window.renderHome({ origin: origin("yn-91/copy", 43, "ask", { question: "Casual copy?", text: "Yes" }), back, n: 1 });
  await focused(page, () => at("yn-91/copy"), "lands on the answered Ask's card");
  assert.equal(details().hidden, false, "the Details it is under opened");
  assert.ok(details().contains(at("yn-91/copy")));
  assert.equal(block().querySelector('[data-answered="yn-91/copy"] > .request-task-answered').getAttribute("aria-expanded"), "true");
  assert.equal(earlierFold().open, false, "no other fold of the block opens for it");

  // The user folds Details again, from its way in (R-55: Details is what it opens); a second Open on Home into the same
  // request lands on its second task's card.
  block().querySelector('.request-block-foot > .request-block-more[data-view="cards"]').click();
  await tick(40);
  assert.equal(details(), null, "folded by the user");
  page.window.renderHome({ origin: origin("yn-93", 42, "status"), back, n: 2 });
  await focused(page, () => at("yn-93"), "lands on the second task's card");
  assert.equal(details().hidden, false);
  assert.ok(details().contains(at("yn-93")));
  assert.equal(earlierFold().open, false);

  // A third, on the first task's earlier card: the earlier cards' fold opens with it.
  page.window.renderHome({ origin: origin("yn-91/lead", 44, "status"), back, n: 3 });
  await focused(page, () => at("yn-91/lead"), "lands on the earlier card");
  assert.equal(earlierFold().open, true);
  assert.deepEqual(page.errors, []);
});

// Review 4d93b1ad (the lead's comment 12875): a lead's proposal is found in the request it was made under on any later
// visit, by its key, from Open on Home: bound to no task and answered (an Answered line under Details), its request
// done (in Done, opened for it), bound to a task (that task's line), or open under a done request (in Needs you, that
// request still done). Each once on the page, none the Project's. And the Project's own open Ask is landed on in Needs
// you, Other left closed (review 4d93b1ad, P3): a page with requests keeps Other closed until asked.
test("on Home, Open on Home lands on a lead's proposal in its request on a later visit: bound to no task, its request done, bound to a task, open", async (t) => {
  const responsible = { agentId: "a", name: "Mori", kind: "executor", state: "running" };
  const bound = (task) => ({ task: { id: task, title: task, status: "doing", archived: false }, responsible });
  const reply = { options: [{ id: "new", label: "新建" }, { id: "merge", label: "并入" }, { id: "later", label: "先记下" }] };
  const proposal = (key, id, n, state, extra = {}) => section(key, id, 2, { kind: "ask", title: `提议 ${key}`,
    ask: { question: `${key}?`, state, reply, proposal: { request: n, title: key, text: `${key} 的话` },
      ...(state === "open" ? {} : { repliedAt: "2026-11-01T14:10:00Z", replyText: "先记下" }) }, ...extra });
  const card = section("yn-91", 51, 2, { kind: "status", updatedAt: "2026-11-01T14:20:00Z",
    status: { asOf: "2026-11-01T14:20:00Z", validFor: 86_400, stale: false }, card: bound("YN-91") });
  const free = proposal("r9/split", 52, 9, "replied");
  const doneAnswered = proposal("r8/again", 53, 8, "replied");
  const onTask = proposal("yn-91/later", 54, 9, "replied", { card: bound("YN-91") });
  const doneOpen = proposal("r7/more", 55, 7, "open");
  const r = (n, state, cards, extra = {}) => ({ id: `req-${n}`, n, text: `Words of R-${n}`, textBlocks: null, images: [], files: [],
    title: `Request ${n}`, createdAt: "2026-11-01T11:00:00Z", frontAgentId: "a", messageId: `m${n}`, delivery: "accepted", replies: [],
    notes: [], routes: [], state, lines: [], cards, progress: { cards: cards.length, ended: 0 }, ...extra });
  const routedCard = { sectionId: card.id, key: card.key, title: card.title, live: true, task: { id: "YN-91", status: "doing", archived: false }, responsible };
  const requests = [r(9, "doing", [routedCard]), r(8, "done", [], { confirmedAt: "2026-11-01T12:00:00Z" }),
    r(7, "done", [], { confirmedAt: "2026-11-01T12:00:00Z" })];
  const notes = section("notes", 56, 1, { updatedAt: "2026-11-01T13:00:00Z" });
  const own = ask("pick-one", 57, 2);
  const data = homeData([card, free, doneAnswered, onTask, doneOpen, notes, own]);
  const page = mount({ respond: (url) => ({ body: url === "/api/home" ? data : /\/api\/projects\/p1\/requests(\?|$)/.test(url)
    ? { requests, hasMore: false } : url === "/api/machine-load" ? machine : { repositories: [], links: [] } }) });
  t.after(page.close);
  const doc = page.document;
  const at = (key) => doc.getElementById(`home-section-p1-${key}`);
  // Once on the page: its Answered line (its card, opened, in it), or its card where no line holds it.
  const once = (key) => doc.querySelectorAll(`[data-answered="${key}"]`).length
    + [...doc.querySelectorAll(`[data-section-key="${key}"]`)].filter((el) => !el.closest("[data-answered]")).length;
  const origin = (key, id) => ({ ...identity(key, 2), sectionId: id, snapshot: snapshot({ sectionKind: "ask", title: `提议 ${key}`, question: `${key}?`, text: "先记下" }) });
  const cases = [["r9/split", 52, 9], ["r8/again", 53, 8], ["yn-91/later", 54, 9], ["r7/more", 55, 7]];
  for (const [index, [key, id, n]] of cases.entries()) {
    page.window.renderHome({ origin: origin(key, id), back, n: index + 1 });
    await focused(page, () => at(key), `lands on ${key}`);
    assert.equal(at(key).closest("[data-request-block]")?.dataset.requestBlock, String(n), `${key} in R-${n}`);
    assert.equal(once(key), 1, `${key} once on the page`);
    assert.ok(!at(key).closest("[data-project-block]"), `${key} is not the Project's`);
  }
  // Open under a done request: that request is in Needs you, still done.
  const seven = doc.querySelector('[data-request-block="7"]');
  assert.ok(seven.closest('.request-group[data-group="needs"]'), "R-7 in Needs you");
  assert.ok(doc.querySelector('[data-request-block="8"]').closest('.request-group[data-group="done"]'), "R-8, its proposal answered, in Done");
  // The Project's own open Ask: in Needs you, landed on there; Other, holding the Project's report, stays closed.
  const other = () => doc.querySelector("[data-project-block]");
  assert.equal(other().open, false, "a page with requests: Other closed");
  page.window.renderHome({ origin: { ...askReply, ...identity("pick-one", 2), sectionId: 57 }, back, n: cases.length + 1 });
  await focused(page, () => at("pick-one"), "lands on the Project's Ask");
  assert.ok(at("pick-one").closest('.request-group[data-group="needs"]'), "in Needs you");
  assert.equal(other().open, false, "Other left closed");
  assert.deepEqual(page.errors, []);
});
