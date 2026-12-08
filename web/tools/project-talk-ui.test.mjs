import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { composerText, setComposerText } from "./composer-driver.mjs";

// YN-86 S3b, YN-212 W3: "Talk to the project" on a Project's page. It reads
// the requests for the page's blocks, draws the conversation (the words,
// the project's short replies, follow-ups, Core's lines) as the page's
// Conversation view, runs the blocks' actions (follow up, confirm done,
// send again) and keeps the composer; what is said goes to Core as a request
// or a follow-up, sent again as it was. And the front desk chosen among the
// leads in a Project's settings. The real components with a stand-in Core;
// synthetic data only.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "project-talk-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {ProjectTalk} from ${JSON.stringify(path.join(root, "src/home/ProjectTalk.tsx"))};
import {CardAgents} from ${JSON.stringify(path.join(root, "src/home/card-responsible.ts"))};
import {ProjectTalkLink} from ${JSON.stringify(path.join(root, "src/home/talk-link.ts"))};
import {ProjectMembers} from ${JSON.stringify(path.join(root, "src/ProjectLeads.tsx"))};
import {MessageLinks} from ${JSON.stringify(path.join(root, "src/deep-link.ts"))};
const root=createRoot(document.getElementById('root'));
window.navigated=[];
window.shownRequests=[];
window.chats=0;
window.busy=null;
window.read=null;
window.arrivals=[];
window.dismissed=0;
window.mentioned=[];
const linked=(talk)=>window.linkRequests?<ProjectTalkLink.Provider value={{requests:window.linkRequests,reveal(){},showCard(){},showRequest:(n)=>{window.mentioned.push(n);return window.mentionAnswer?window.mentionAnswer(n):Promise.resolve("shown");}}}>{talk}</ProjectTalkLink.Provider>:talk;
window.openedReports=[];
// YN-269: with window.reportLinks, the app's report links, which record each report version opened.
const reportLinked=(talk)=>window.reportLinks?<MessageLinks.Provider value={{href:()=>null,open(){},reportHref:()=>null,openReport:(link)=>window.openedReports.push(link)}}>{talk}</MessageLinks.Provider>:talk;
window.renderTalk=(props={})=>flushSync(()=>root.render(<CardAgents.Provider value={new Map(window.agents.map((a)=>[a.id,a]))}>{reportLinked(linked(<ProjectTalk projectId="p1" projectName="Atlas" workspaceId="ws" readOnly={false} revision={0} leadCount={1} onArrival={(arrival)=>window.arrivals.push(arrival)} onDismissNotice={()=>window.dismissed++} onNavigate={(target)=>window.navigated.push(target)} onShowRequest={(n)=>window.shownRequests.push(n)} onShowChat={()=>window.chats++} onBusy={(busy)=>{window.busy={confirming:[...busy.confirming],resending:[...busy.resending],errors:[...busy.errors]};}} onRequests={(requests)=>{window.read=requests.map((r)=>r.n);}} {...props}/>))}</CardAgents.Provider>));
window.renderMembers=(props)=>flushSync(()=>root.render(<ProjectMembers {...props}/>));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "ProjectTalk", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, description, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(15);
  }
  assert.fail(`Timed out waiting for ${description}`);
}
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
/** Read across the window's realm as plain data. */
const plain = (value) => JSON.parse(JSON.stringify(value));

const base = { model: "m", color: "sage", cwd: "/w/atlas", goal: "", createdAt: "2026-11-12T00:00:00Z", updatedAt: "",
  unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, projectId: "p1", harness: "codex" };
const agents = [
  { ...base, id: "d", name: "Dev Lead", kind: "lead", status: "idle" },
  { ...base, id: "e", name: "Ops Lead", kind: "lead", status: "idle" },
  { ...base, id: "x", name: "YN-91 · Design", kind: "executor", status: "working",
    executor: { agentId: "x", state: "running", task: { id: "YN-91", title: "Settings layout", shortName: "Design" }, dispatchedAt: ago(30) } },
];
const desk = { agentId: "d", name: "Dev Lead" };
const LONG = `${"A long line of pasted log text, 0123456789.\n".repeat(60)}end`;
const done = (status) => ({ id: "YN-90", status, archived: false });
/** Four requests, newest first as Core gives them: R-1 done (joined to a card), R-2 not confirmed, R-3 in progress
 * with two cards, a follow-up and an Ask, R-4 just said and long. */
const requests = (t39 = ago(39), t119 = ago(119)) => [
  { id: "r4", n: 4, text: LONG, textBlocks: null, title: null, createdAt: ago(5), frontAgentId: "d", messageId: "m4",
    delivery: "accepted", replies: [], notes: [], routes: [], cards: [], state: "waiting", progress: { cards: 0, ended: 0 }, lines: [] },
  { id: "r3", n: 3, text: "Rework the settings page and make the copy casual", textBlocks: null, title: "Settings page layout",
    createdAt: ago(40), frontAgentId: "d", messageId: "m3", delivery: "accepted",
    replies: [{ n: 1, text: "Also the phone layout", textBlocks: null, at: ago(30), messageId: "m3-1",
      deliveredTo: [{ agentId: "x", delivery: "accepted" }, { agentId: "d", delivery: "queued" }] }],
    notes: [{ note: "OK, split into two cards", by: desk, at: t39 }],
    routes: [
      { kind: "card", index: 0, request: 3, at: t39, state: "done", why: "A design with an end", by: desk,
        to: { agentId: "x", name: "YN-91 · Design" }, task: "YN-91", cardKey: "yn-91", sectionId: 21, title: "Settings layout" },
      { kind: "card", index: 1, request: 3, at: t39, state: "done", why: "Words only", by: desk,
        to: desk, task: "YN-92", cardKey: "yn-92", sectionId: 22, title: "Casual copy" },
    ],
    cards: [
      { sectionId: 21, key: "yn-91", title: "Settings layout", live: true, task: { id: "YN-91", status: "doing", archived: false },
        responsible: { agentId: "x", name: "YN-91 · Design", kind: "executor", state: "running" } },
      { sectionId: 22, key: "yn-92", title: "Casual copy", live: true, task: { id: "YN-92", status: "doing", archived: false },
        responsible: { agentId: "d", name: "Dev Lead", kind: "lead", state: "idle" } },
    ],
    state: "doing", progress: { cards: 2, ended: 0 },
    lines: [{ kind: "ask", sectionId: 31, key: "yn-91/pick", title: "Pick a layout", state: "open", at: ago(20), task: "YN-91", cardSectionId: 21 }] },
  { id: "r2", n: 2, text: "Make the backup faster please", textBlocks: null, title: null, createdAt: ago(50), frontAgentId: "d",
    messageId: "m2", delivery: "uncertain", replies: [], notes: [], routes: [], cards: [], state: "waiting", progress: { cards: 0, ended: 0 }, lines: [] },
  { id: "r1", n: 1, text: "Compare export formats again", textBlocks: null, title: "Export formats", createdAt: ago(120), frontAgentId: "d",
    messageId: "m1", delivery: "accepted", replies: [], notes: [{ note: "Same thing as the export card", by: desk, at: t119 }],
    routes: [{ kind: "existing", index: 0, request: 1, at: t119, state: "done", why: "The same thing as the earlier request", by: desk,
      to: { agentId: "x", name: "YN-91 · Design" }, task: "YN-90", cardKey: "yn-90", sectionId: 20 }],
    cards: [{ sectionId: 20, key: "yn-90", title: "Export research", live: false, task: done("done"), responsible: null }],
    state: "done", progress: { cards: 1, ended: 1 },
    lines: [{ kind: "done", task: "YN-90", status: "done", at: ago(100), cardSectionId: 20, title: "Export research" }] },
];

function mount({ width = 1440, lang = "en", storage = {}, front = { version: 1, agentId: null, effectiveAgentId: "d" }, fail = 0 } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://project-talk.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.Range.prototype.getClientRects ||= () => [];
  window.Range.prototype.getBoundingClientRect ||= () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
  window.HTMLElement.prototype.scrollTo = function () {};
  window.HTMLElement.prototype.scrollIntoView ||= function () {};
  // JSDOM lays nothing out: the window's width, as a media query reads it, says whether the two sides fit.
  window.matchMedia = (query) => {
    const most = query.match(/\(max-width: (\d+)px\)/);
    return { media: query, matches: most ? width <= Number(most[1]) : false, addEventListener() {}, removeEventListener() {} };
  };
  for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  window.agents = agents;
  const calls = [];
  const state = { fail, front, requests: requests() };
  const answer = (body, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(body), text: async () => JSON.stringify(body) });
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const call = { url: String(url), method, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    if (method === "GET" && call.url.endsWith("/front-desk")) return answer(state.front);
    if (method === "PUT" && call.url.endsWith("/front-desk")) {
      state.front = { version: state.front.version + 1, agentId: call.body.agentId, effectiveAgentId: call.body.agentId };
      return answer(state.front);
    }
    if (method === "GET" && call.url.endsWith("/leads")) return answer({ version: 1, leadAgentIds: ["d", "e"] });
    if (method === "GET" && /\/requests(\?|$)/.test(call.url)) {
      // YN-269: a read held until state.holdRead settles; state.takesAbout, a Core that says it takes `about`.
      if (state.holdRead) await state.holdRead;
      if (state.takesAbout) return answer({ requests: state.requests, hasMore: false, followUpAbout: true });
      // R-70: with state.older, the requests below the first page, read by number (before, limit) as Core pages them;
      // state.failOne fails that many reads of one request.
      if (!state.older) return answer({ requests: state.requests, hasMore: false });
      const query = new URL(call.url, "https://project-talk.test/").searchParams;
      if (query.get("limit") === "1" && state.failOne > 0) {
        state.failOne--;
        return answer({ error: "Core is busy" }, 503);
      }
      if (!query.get("before")) return answer({ requests: state.requests, hasMore: state.older.length > 0 });
      const below = [...state.requests, ...state.older].filter((r) => r.n < Number(query.get("before"))).sort((a, b) => b.n - a.n);
      const limit = Number(query.get("limit")) || 20;
      return answer({ requests: below.slice(0, limit), hasMore: below.length > limit });
    }
    if (method === "POST" && state.fail > 0) {
      state.fail--;
      throw new TypeError("Failed to fetch");
    }
    // YN-184: the user's confirmation; Core refuses it with state.refuse, else the request is done.
    const confirmed = call.url.match(/\/requests\/(\d+)\/confirm$/);
    if (method === "POST" && confirmed) {
      if (state.refuse) return answer({ error: state.refuse }, 400);
      const n = Number(confirmed[1]);
      state.requests = state.requests.map((r) => (r.n === n ? { ...r, state: "done", confirmedAt: new Date().toISOString() } : r));
      return answer({ request: state.requests.find((r) => r.n === n) });
    }
    const receipt = { input: { text: call.body?.text, clientMessageId: call.body?.clientMessageId }, status: "accepted", turnId: "t1", error: null };
    // YN-269: state.replyAnswers scripts the follow-ups' answers, one each: "older" is an older Core's refusal of `about`
    // (axum's plain-text 422), "network" no answer, "busy" a 503; then Core keeps it.
    if (method === "POST" && call.url.endsWith("/replies")) {
      const next = state.replyAnswers?.shift();
      if (next === "older")
        return { ok: false, status: 422, json: async () => { throw new SyntaxError("not JSON"); },
          text: async () => "Failed to deserialize the JSON body into the target type: unknown field `about`, expected one of `workspaceId`, `text`, `textBlocks`, `clientMessageId`, `images`, `files` at line 1 column 140" };
      if (next === "network") throw new TypeError("Failed to fetch");
      if (next === "busy") return answer({ error: "Core is busy" }, 503);
      return answer({ reply: { n: 2 }, receipts: [receipt] });
    }
    // A new request (YN-226): Core keeps it, lists it from then on when state.listOnPost, answers when state.hold
    // lets it, with the whole request when state.full (as project_requests.rs does), else with its number only.
    if (method === "POST" && call.url.endsWith("/requests")) {
      const made = { id: "r5", n: 5, text: call.body.text, textBlocks: null, title: null, createdAt: new Date().toISOString(), frontAgentId: "d",
        messageId: call.body.clientMessageId, delivery: state.delivery ?? "accepted", replies: [], notes: [], routes: [], cards: [],
        state: "waiting", progress: { cards: 0, ended: 0 }, lines: [] };
      state.made = made;
      if (state.listOnPost) state.requests = [made, ...state.requests.filter((r) => r.n !== 5)];
      if (state.hold) await state.hold;
      return answer({ request: state.full ? made : { n: 5 }, receipt });
    }
    return answer({});
  };
  window.eval(bundle);
  const document = window.document;
  const talk = () => document.querySelector(".project-talk-page");
  const words = (n) => document.querySelector(`.project-talk-mine[data-words="${n}"]`);
  const button = (label, scope = document) =>
    [...scope.querySelectorAll("button")].find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label);
  const field = () => document.querySelector(".project-talk-field [data-composer-input]");
  const posts = () => calls.filter((c) => c.method !== "GET");
  return { window, document, errors, calls, state, talk, words, button, field, posts, close: () => window.close() };
}

async function talk(options, props = {}) {
  const page = mount(options);
  page.window.renderTalk(props);
  await until(() => page.window.read?.length, "the requests are read");
  await tick();
  return page;
}

test("the requests are read for the page, and the conversation is drawn only as its Conversation view", async (t) => {
  const page = await talk({}, { mode: "requests" });
  t.after(page.close);
  assert.deepEqual(plain(page.window.read), [4, 3, 2, 1], "every request read, for the blocks");
  assert.ok(page.talk().hidden, "the Requests view draws no conversation");
  assert.ok(page.document.querySelector(".project-talk-compose"), "the composer still");
  page.window.renderTalk({ mode: "chat" });
  await tick();
  assert.ok(!page.talk().hidden);
  // With a dock, the composer is there, not under the conversation.
  const dock = page.document.createElement("div");
  page.document.body.append(dock);
  page.window.renderTalk({ mode: "chat", dock });
  await tick();
  assert.ok(dock.querySelector(".project-talk-compose.project-dock-form"));
  assert.ok(!page.talk().querySelector(".project-talk-compose"));
  assert.deepEqual(page.errors, []);
});

test("the conversation has each request's words once, the project's short replies, follow-ups and Core's lines", async (t) => {
  const page = await talk();
  t.after(page.close);
  const chat = page.talk();
  // The words, in a bubble; nowhere else on the page.
  assert.equal(page.words(3).querySelector(".project-talk-bubble").textContent, "Rework the settings page and make the copy casual");
  assert.equal(page.document.body.textContent.split("Rework the settings page").length - 1, 1);
  // A long message without blocks is one block, its text not in the page until opened.
  const long = page.words(4).querySelector(".project-talk-bubble");
  assert.equal(long.querySelectorAll(".pasted-text-chip, [aria-haspopup='dialog']").length >= 1, true, "a long message is a block");
  assert.ok(long.textContent.length < 200, `the block's label, not its ${LONG.length} characters`);
  // The project's short reply, with its request; "looking at it" while there is none.
  const note = [...chat.querySelectorAll(".project-talk-project")].find((li) => li.textContent.includes("OK, split into two cards"));
  assert.ok(page.button("Request →", note));
  assert.equal(note.querySelector(".project-talk-who").textContent, "Project");
  const looking = chat.querySelector(".project-talk-project[data-looking]");
  assert.match(looking.textContent, /^ProjectLooking at it… \d+ min$/);
  // A follow-up quotes its request; Core says who it went to.
  const follow = chat.querySelector('[data-reply="3:1"]');
  assert.equal(follow.querySelector(".project-talk-quote-ref").textContent, "Follow-up to “Settings page layout”");
  assert.equal(follow.querySelector(".project-talk-receipt").textContent, "Passed to YN-91 · Design, Dev Lead");
  // Core's lines: an Ask to answer.
  const ask = chat.querySelector('.project-talk-line[data-line="ask"]');
  assert.equal(ask.querySelector(".project-talk-line-text").textContent, "“Pick a layout” needs you to choose");
  // R-2's words did not reach the front desk: said so, with Send again.
  assert.match(page.words(2).querySelector(".project-talk-unconfirmed").textContent, /^Not confirmed delivered · Send again$/);
  // Before the oldest request still going on, the conversation is folded.
  assert.ok(!page.words(1), "R-1 is earlier");
  const earlier = page.button("Earlier 3", chat);
  assert.ok(earlier, "R-1's words, its reply and its done line");
  earlier.click();
  await tick();
  assert.ok(page.words(1));
  assert.equal(chat.querySelector('.project-talk-line[data-line="done"] .project-talk-line-text').textContent, "“Export research” is done");
  // In time order, the newest last.
  const order = [...chat.querySelectorAll(".project-talk-thread > li")].map((li) => li.dataset.words ?? li.dataset.reply ?? li.dataset.line ?? (li.dataset.looking !== undefined ? "looking" : "note"));
  assert.deepEqual(order, ["1", "note", "done", "2", "3", "note", "3:1", "ask", "4", "looking"]);
  assert.deepEqual(page.errors, []);
});

test("a request's links in the conversation show its block; a card's See words shows its words here", async (t) => {
  const page = await talk();
  t.after(page.close);
  const note = [...page.talk().querySelectorAll(".project-talk-project")].find((li) => li.textContent.includes("OK, split"));
  page.button("Request →", note).click();
  page.button("Answer", page.talk()).click();
  assert.deepEqual(plain(page.window.shownRequests), [3, 3]);
  // See words: the page is asked for the conversation, the earlier part opened, the words focused.
  page.window.renderTalk({ reveal: { n: 1, seq: 1 } });
  await until(() => page.words(1), "the earlier conversation is open");
  await tick();
  assert.equal(page.window.chats, 1);
  assert.equal(page.document.activeElement, page.words(1));
  assert.deepEqual(page.errors, []);
});

// R-70: a recap the front desk gives names the requests it rests on; on a Project's page each R-n of another request the
// page has read opens that request's block. Its own number, one the page has no request of, and "PR-2" stay words.
test("R-70 an R-n in the front desk's words opens that request's block on a Project's page; elsewhere the words are words", async (t) => {
  const words = "Recap: R-1 compared the formats and R-2 sped up the backup (PR-2). R-3 is this one; R-9 is not here.";
  const recap = (page) => {
    page.state.requests = page.state.requests.map((r) => (r.n === 3 ? { ...r, notes: [{ ...r.notes[0], note: words }] } : r));
  };
  const note = (page) => [...page.talk().querySelectorAll(".project-talk-project")].find((li) => li.textContent.includes("Recap:"));
  // Off a Project's page (no link to its requests): the words as they are.
  const off = mount();
  t.after(off.close);
  recap(off);
  off.window.renderTalk();
  await until(() => off.window.read?.length && note(off), "the recap");
  assert.equal(note(off).querySelectorAll(".request-mention").length, 0);
  // On its page: R-1 and R-2 open their blocks, in the words' place.
  const page = mount();
  t.after(page.close);
  recap(page);
  page.window.linkRequests = page.state.requests;
  page.window.renderTalk();
  await until(() => page.window.read?.length && note(page), "the recap");
  const mentions = [...note(page).querySelectorAll(".request-mention")];
  assert.deepEqual(mentions.map((m) => [m.textContent, m.dataset.mention, m.getAttribute("aria-label")]), [["R-1", "1", "Show R-1"], ["R-2", "2", "Show R-2"]]);
  assert.match(note(page).querySelector("p").textContent, /^Recap: R-1 compared the formats and R-2 sped up the backup \(PR-2\)\. R-3 is this one; R-9 is not here\. /,
    "the words read as written");
  mentions[1].click();
  mentions[0].click();
  assert.deepEqual(plain(page.window.mentioned), [2, 1]);
  assert.deepEqual(plain(page.window.shownRequests), [], "its own Request → is still the way to R-3");
  assert.deepEqual(page.errors, []);
});

test("R-70 in Chinese, an R-n in the front desk's words says where it goes", async (t) => {
  const page = mount({ lang: "zh" });
  t.after(page.close);
  page.state.requests = page.state.requests.map((r) => (r.n === 3 ? { ...r, notes: [{ ...r.notes[0], note: "回顾：见R-1，导出格式已比较。" }] } : r));
  // R-1 not read yet: read when pressed, and here the Project has none.
  page.window.linkRequests = page.state.requests.filter((r) => r.n >= 2);
  page.window.mentionAnswer = () => Promise.resolve("missing");
  page.window.renderTalk();
  await until(() => page.document.querySelector(".request-mention"), "the mention");
  assert.equal(page.document.querySelector(".request-mention").getAttribute("aria-label"), "查看 R-1");
  page.document.querySelector(".request-mention").click();
  await until(() => page.document.querySelector('[data-mention-note="1"]')?.textContent.trim() === "本项目没有 R-1。", "none such, in Chinese");
  assert.deepEqual(page.errors, []);
});

// R-70: an R-n the page has not read (an older request) is read when pressed, on its own; nothing older is read ahead.
test("R-70 an older request is read on its own when the page asks: one read of it alone, a block's request but not the conversation's, read again with Home's next read", async (t) => {
  const page = mount();
  t.after(page.close);
  const r1 = page.state.requests.find((r) => r.n === 1);
  page.state.requests = page.state.requests.filter((r) => r.n > 1);
  page.state.older = [r1];
  let fetch = null;
  let whole = [];
  const props = { onFetch: (f) => (fetch = f), onRequests: (read) => (whole = read) };
  page.window.renderTalk(props);
  await until(() => whole.length === 3 && fetch, "the first page");
  const reads = () => page.calls.filter((c) => c.method === "GET" && /\/requests(\?|$)/.test(c.url)).map((c) => c.url.replace(/^.*\/requests/, ""));
  assert.deepEqual(reads(), [""], "the first page alone: nothing older is read ahead");
  // R-1, asked for: read alone, by its number.
  assert.equal(await fetch(1), true);
  await until(() => whole.some((r) => r.n === 1), "R-1 among the requests");
  assert.deepEqual(reads(), ["", "?before=2&limit=1"]);
  assert.equal(page.words(1), null, "not in the conversation, which pages as it did");
  // Home's next read reads it again: it follows its cards.
  page.state.older = [{ ...r1, title: "Export formats, compared" }];
  page.window.renderTalk({ ...props, revision: 1 });
  await until(() => whole.find((r) => r.n === 1)?.title === "Export formats, compared", "R-1 read again");
  assert.deepEqual(reads().slice(2).sort(), ["", "?before=2&limit=1"]);
  // A number the Project has none of: false, and nothing added.
  page.state.older = [];
  assert.equal(await fetch(7), false);
  assert.ok(!whole.some((r) => r.n === 7));
  // A read that fails rejects; what was read stays.
  page.state.failOne = 1;
  await assert.rejects(fetch(1));
  assert.ok(whole.some((r) => r.n === 1), "R-1 as read before");
  assert.deepEqual(page.errors, []);
});

test("R-70 an R-n of a request the page has not read is read when pressed: it says it reads, that the Project has none, or why it could not, and is pressed again to retry", async (t) => {
  const page = mount();
  t.after(page.close);
  const words = "Recap: R-1 compared the formats; R-2 is waiting; R-9 is a typo.";
  page.state.requests = page.state.requests.map((r) => (r.n === 3 ? { ...r, notes: [{ ...r.notes[0], note: words }] } : r));
  // The page has read R-3 and R-2: R-1 is older; none is above R-3.
  page.window.linkRequests = page.state.requests.filter((r) => r.n >= 2);
  let settle = null;
  page.window.mentionAnswer = () => new Promise((resolve, reject) => (settle = { resolve, reject }));
  page.window.renderTalk();
  const note = () => [...page.talk().querySelectorAll(".project-talk-project")].find((li) => li.textContent.includes("Recap:"));
  await until(() => page.window.read?.length && note()?.querySelector(".request-mention"), "the recap");
  assert.deepEqual([...note().querySelectorAll(".request-mention")].map((m) => m.dataset.mention), ["1", "2"], "R-9, above the newest, stays words");
  const one = () => note().querySelector('.request-mention[data-mention="1"]');
  const said = () => note().querySelector('[data-mention-note="1"]');
  one().click();
  await until(() => said(), "it says it reads");
  assert.equal(said().textContent.trim(), "Reading R-1…");
  assert.equal(said().getAttribute("role"), "status");
  assert.equal(one().getAttribute("aria-busy"), "true");
  one().click();
  assert.deepEqual(plain(page.window.mentioned), [1], "pressed while reading, nothing more is asked");
  settle.resolve("missing");
  await until(() => said()?.textContent.trim() === "This project has no R-1.", "none such");
  assert.equal(one().getAttribute("aria-busy"), null);
  one().click();
  // An error of the page's own realm, as its reads reject with.
  settle.reject(new page.window.Error("Core is busy"));
  await until(() => said()?.getAttribute("role") === "alert", "why it could not be read");
  assert.equal(said().textContent.trim(), "R-1 could not be read: Core is busy. Press R-1 to try again.");
  one().click();
  settle.resolve("shown");
  await until(() => !said(), "shown: nothing more to say");
  assert.deepEqual(plain(page.window.mentioned), [1, 1, 1]);
  // R-2, read already, is shown at once, with nothing said.
  note().querySelector('.request-mention[data-mention="2"]').click();
  assert.deepEqual(plain(page.window.mentioned), [1, 1, 1, 2]);
  assert.equal(note().querySelector('[data-mention-note="2"]'), null);
  assert.deepEqual(page.errors, []);
});

test("a block's actions run here: Confirm done asks Core and says why it refused, Follow up quotes, Send again goes as kept", async (t) => {
  const page = mount();
  page.state.requests = page.state.requests.map((r) => (r.n === 1 ? { ...r, state: "ended", deliveredAt: "2026-03-02T10:00:00Z", reopenedBy: null } : r));
  page.state.refuse = "request_not_ready: R-1 still has a card going on. Nothing was confirmed.";
  page.window.renderTalk({ mode: "requests" });
  await until(() => page.window.read?.length, "the requests are read");
  t.after(page.close);

  page.window.renderTalk({ mode: "requests", command: { kind: "confirm", n: 1, seq: 1 } });
  await until(() => page.window.busy?.errors.length, "Core's refusal is told to the page");
  assert.deepEqual(plain(page.window.busy.errors), [[1, "request_not_ready: R-1 still has a card going on. Nothing was confirmed."]]);
  assert.equal(page.posts().length, 1);
  assert.match(page.posts()[0].url, /\/api\/projects\/p1\/requests\/1\/confirm$/);
  assert.deepEqual(plain(page.posts()[0].body), { workspaceId: "ws", deliveredAt: "2026-03-02T10:00:00Z" }, "the delivery the page showed (R-61)");
  // The same command again does nothing; a new one tries again.
  page.window.renderTalk({ mode: "requests", command: { kind: "confirm", n: 1, seq: 1 } });
  await tick();
  assert.equal(page.posts().length, 1);
  page.state.refuse = "";
  page.window.renderTalk({ mode: "requests", command: { kind: "confirm", n: 1, seq: 2 } });
  await until(() => page.posts().length === 2 && !page.window.busy.errors.length && !page.window.busy.confirming.length, "done, the refusal gone");

  // Follow up: the request quoted in the composer, which takes the focus; the view stays.
  page.window.renderTalk({ mode: "requests", command: { kind: "follow", n: 3, seq: 3 } });
  await until(() => page.document.querySelector(".project-talk-quoting"), "quoted");
  assert.equal(page.document.querySelector(".project-talk-quoting span").textContent, "Follow-up to R-3 “Settings page layout”");
  assert.ok(page.talk().hidden, "still the requests");

  // Send again: R-2's words as Core keeps them.
  page.window.renderTalk({ mode: "requests", command: { kind: "resend", n: 2, seq: 4 } });
  await until(() => page.posts().length === 3, "R-2 is sent again");
  assert.deepEqual(plain(page.posts()[2].body), { workspaceId: "ws", text: "Make the backup faster please", clientMessageId: "m2" });
  assert.deepEqual(page.errors, []);
});

test("what is said goes as a request or a follow-up; unconfirmed words go again as they were", async (t) => {
  const page = await talk({ fail: 1 });
  t.after(page.close);
  const send = () => page.document.querySelector(".project-talk-send");
  assert.ok(send().disabled, "nothing to send yet");
  // A new request, which fails to get an answer: kept, and sent again under the same ID.
  setComposerText(page.field(), "  Add a dark mode  ");
  await tick();
  send().click();
  await until(() => page.document.querySelector('.project-talk-compose [role="alert"]'), "the failure is shown");
  assert.match(page.document.querySelector(".project-talk-compose").textContent, /No answer from Core yet/);
  send().click();
  await until(() => page.posts().length === 2, "sent again");
  const [first, retry] = page.posts();
  assert.match(first.url, /\/api\/projects\/p1\/requests$/);
  assert.deepEqual(Object.keys(first.body).sort(), ["clientMessageId", "text", "workspaceId"]);
  assert.equal(first.body.text, "Add a dark mode", "trimmed, as replies are");
  assert.equal(first.body.workspaceId, "ws");
  assert.equal(retry.body.clientMessageId, first.body.clientMessageId, "the same message, never a second one");
  await until(() => !page.document.querySelector(".project-talk-compose [role=alert]") && !composerText(page.field()), "sent and emptied");
  assert.equal(page.window.localStorage.getItem("yuzuno.project-talk-outbox.v1"), null, "Core keeps it now");

  // A follow-up: quoted, sent to that request; Esc would let it go, × too.
  page.window.renderTalk({ command: { kind: "follow", n: 3, seq: 1 } });
  await until(() => page.document.querySelector(".project-talk-quoting"), "quoted");
  setComposerText(page.field(), "And the phone");
  await tick();
  send().click();
  await until(() => page.posts().length === 3, "the follow-up is sent");
  assert.match(page.posts()[2].url, /\/api\/projects\/p1\/requests\/3\/replies$/);
  assert.equal(page.posts()[2].body.text, "And the phone");
  await until(() => !page.document.querySelector(".project-talk-quoting"), "no longer quoting");

  // R-2 did not reach the front desk: sent again from its words, as Core keeps it.
  page.button("Send again", page.words(2)).click();
  await until(() => page.posts().length === 4, "R-2 is sent again");
  assert.deepEqual(plain(page.posts()[3].body), { workspaceId: "ws", text: "Make the backup faster please", clientMessageId: "m2" });
  assert.deepEqual(page.errors, []);
});

test("past the limit, nothing is sent and the words are kept", async (t) => {
  const page = await talk();
  t.after(page.close);
  setComposerText(page.field(), "长".repeat(30_667));
  await tick();
  assert.match(page.document.querySelector(".home-reply-length").textContent, /too long to send/);
  assert.ok(page.document.querySelector(".project-talk-send").disabled);
  page.document.querySelector(".project-talk-compose").requestSubmit();
  await tick();
  assert.equal(page.posts().length, 0);
  const kept = JSON.parse(page.window.localStorage.getItem("yuzuno.project-talk-drafts.v1"));
  assert.equal(Object.values(kept)[0].text.length, 30_667);
  assert.deepEqual(page.errors, []);
});

test("with several leads and no front desk, it says so under the field and links to the settings", async (t) => {
  const page = await talk({ front: { version: 2, agentId: null, effectiveAgentId: null } });
  t.after(page.close);
  page.window.renderTalk({ leadCount: 2 });
  await tick();
  assert.match(page.document.querySelector(".project-talk-compose .project-talk-hint[data-missing]").textContent, /^Choose a front desk first/);
  assert.equal(page.document.querySelector(".project-talk-compose .home-composer").dataset.readonly, "");
  page.button("Choose in settings").click();
  assert.deepEqual(plain(page.window.navigated), [{ kind: "projectSettings", projectId: "p1" }]);
  assert.deepEqual(page.errors, []);
});

test("in Chinese", async (t) => {
  const page = await talk({ lang: "zh" });
  t.after(page.close);
  assert.equal(page.document.querySelector('[data-reply="3:1"] .project-talk-receipt').textContent, "已转给 YN-91 · Design、Dev Lead");
  assert.ok(page.button("更早的对话 3 条"));
  assert.ok(page.button("请求 →"));
  assert.equal(page.document.querySelector(".project-talk-hint").textContent, "项目（前台 Dev Lead）会转给合适的负责人或新开卡片，你的原话原样带过去");
  assert.deepEqual(page.errors, []);
});

test("a Project's front desk is chosen among its saved leads, saved at once against the version read", async (t) => {
  const page = mount({ front: { version: 2, agentId: null, effectiveAgentId: null } });
  t.after(page.close);
  page.window.renderMembers({ project: { id: "p1", name: "Atlas" }, agents, projects: [{ id: "p1", name: "Atlas" }], disabled: false, onChanged: () => {} });
  const choices = await until(() => {
    const found = [...page.document.querySelectorAll(".project-front-desk input[type=radio]")];
    return found.length ? found : null;
  }, "the front desk choices");
  assert.deepEqual(choices.map((input) => input.value), ["d", "e"], "the open leads, not the executor");
  assert.ok(choices.every((input) => !input.checked));
  assert.match(page.document.querySelector(".project-front-desk").textContent, /No front desk yet/);
  choices[1].click();
  await until(() => page.calls.some((c) => c.method === "PUT"), "the choice is saved");
  assert.deepEqual(plain(page.calls.find((c) => c.method === "PUT").body), { expectedVersion: 2, agentId: "e" });
  await until(() => page.document.querySelector('.project-front-desk input[value="e"]').checked, "e is the front desk");
  assert.match(page.document.querySelector(".project-front-desk").textContent, /Chosen as the front desk/);
  assert.deepEqual(page.errors, []);
});

// YN-226: what the user sends lands once, as soon as Core's answer or a read of the requests has it.
const gate = () => {
  let open;
  const promise = new Promise((resolve) => (open = resolve));
  return { promise, open };
};
const requestReads = (page) => page.calls.filter((c) => c.method === "GET" && /\/requests$/.test(c.url)).length;
const count = (list, n) => list.filter((x) => x === n).length;

test("a new request lands once, drawn from Core's answer at once; a read that does not list it yet keeps it", async (t) => {
  const page = await talk({}, { mode: "requests" });
  t.after(page.close);
  page.state.full = true;
  setComposerText(page.field(), "Add a dark mode");
  await tick();
  const reads = requestReads(page);
  page.document.querySelector(".project-talk-send").click();
  await until(() => page.window.arrivals.length, "it lands");
  assert.deepEqual(plain(page.window.arrivals), [{ kind: "request", n: 5, seq: 1, fresh: true, delivered: true }]);
  await until(() => page.window.read?.[0] === 5, "drawn from Core's answer");
  // The read after the send does not list R-5 yet (it started before Core kept it here): R-5 stays.
  await until(() => requestReads(page) > reads, "read again");
  await tick();
  assert.deepEqual(plain(page.window.read), [5, 4, 3, 2, 1]);
  assert.equal(composerText(page.field()), "", "the words went");
  assert.equal(page.document.querySelector(".project-talk-compose").dataset.state, "idle");
  // Listed from now on; Home's reads read it again: one R-5, told once.
  page.state.requests = [page.state.made, ...page.state.requests];
  page.window.renderTalk({ mode: "requests", revision: 1 });
  await until(() => requestReads(page) > reads + 1, "Home's read");
  await tick();
  assert.equal(count(plain(page.window.read), 5), 1);
  assert.equal(page.window.arrivals.length, 1, "a read tells nothing");
  assert.deepEqual(page.errors, []);
});

test("while the words go, the field takes more, at its contrast; what the user wrote or chose meanwhile stays", async (t) => {
  const page = await talk({}, { mode: "requests" });
  t.after(page.close);
  const hold = gate();
  Object.assign(page.state, { full: true, hold: hold.promise });
  setComposerText(page.field(), "Add a dark mode");
  await tick();
  page.document.querySelector(".project-talk-send").click();
  const form = () => page.document.querySelector(".project-talk-compose");
  await until(() => form().dataset.state === "sending", "going");
  const status = form().querySelector('.project-talk-arrival[role="status"]');
  assert.ok(status.hasAttribute("data-sending"), "said, for reduced motion, where the spinner stands still");
  assert.equal(status.textContent, "Sending…");
  assert.equal(form().querySelector(".project-talk-send").getAttribute("aria-busy"), "true");
  assert.doesNotMatch(form().textContent, /No answer from Core yet/, "not while it goes");
  assert.equal(form().querySelector(".home-composer").dataset.readonly, undefined, "the field takes more");
  // More words after them, and another request to follow up: a new request's draft moves to R-3 only as the user
  // chooses (R-72).
  setComposerText(page.field(), "Add a dark mode and a light one");
  page.window.renderTalk({ mode: "requests", command: { kind: "follow", n: 3, seq: 1 } });
  await until(() => page.document.querySelector('.project-talk-offer [data-offer="move"]'), "asked first");
  page.document.querySelector('.project-talk-offer [data-offer="move"]').click();
  await until(() => page.document.querySelector(".project-talk-quoting"), "R-3 chosen meanwhile");
  assert.equal(page.window.arrivals.length, 0, "nothing lands before Core answers");
  hold.open();
  await until(() => page.window.arrivals.length, "it lands");
  await tick();
  assert.equal(composerText(page.field()), "and a light one", "the words sent leave; those written after them stay");
  assert.ok(page.document.querySelector(".project-talk-quoting"), "R-3 is still the one followed up");
  const kept = JSON.parse(page.window.localStorage.getItem("yuzuno.project-talk-drafts.v1"));
  assert.deepEqual([Object.values(kept)[0].text, Object.values(kept)[0].quote], ["and a light one", 3]);
  assert.equal(page.posts()[0].body.text, "Add a dark mode", "only what was there when it went");
  // A press of Send leaves the focus in the field: a phone's keyboard stays up.
  const press = new page.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
  page.document.querySelector(".project-talk-send").dispatchEvent(press);
  assert.ok(press.defaultPrevented);
  assert.deepEqual(page.errors, []);
});

test("a read that lists the request before Core's answer tells it; the answer then tells nothing more", async (t) => {
  const page = await talk({}, { mode: "requests" });
  t.after(page.close);
  const hold = gate();
  Object.assign(page.state, { full: true, hold: hold.promise, listOnPost: true });
  setComposerText(page.field(), "Add a dark mode");
  await tick();
  page.document.querySelector(".project-talk-send").click();
  await until(() => page.state.made, "Core keeps it");
  // Home reads again (Core said the project changed) before the answer comes.
  page.window.renderTalk({ mode: "requests", revision: 1 });
  await until(() => page.window.arrivals.length, "it lands from the read");
  assert.deepEqual(plain(page.window.arrivals), [{ kind: "request", n: 5, seq: 1, fresh: true, delivered: true }]);
  assert.equal(page.document.querySelector(".project-talk-compose").dataset.state, "sending", "the answer is still to come");
  hold.open();
  await until(() => page.document.querySelector(".project-talk-compose").dataset.state === "idle", "answered");
  await tick(80);
  assert.equal(page.window.arrivals.length, 1, "once");
  assert.equal(count(plain(page.window.read), 5), 1);
  assert.deepEqual(page.errors, []);
});

test("an answer without the whole request goes the reading way; a send that fails tells nothing, its retry once", async (t) => {
  const page = await talk({ fail: 1 }, { mode: "requests" });
  t.after(page.close);
  page.state.listOnPost = true;
  setComposerText(page.field(), "Add a dark mode");
  await tick();
  const send = () => page.document.querySelector(".project-talk-send");
  send().click();
  await until(() => page.document.querySelector('.project-talk-compose [role="alert"]'), "the failure is shown");
  assert.equal(page.window.arrivals.length, 0, "nothing lands");
  assert.equal(composerText(page.field()), "Add a dark mode", "the draft stays");
  // Sent again under the same ID; Core answers with its number only (state.full unset): the read has it.
  send().click();
  await until(() => page.window.arrivals.length, "it lands from the read");
  assert.equal(page.posts()[1].body.clientMessageId, page.posts()[0].body.clientMessageId);
  assert.deepEqual(plain(page.window.arrivals), [{ kind: "request", n: 5, seq: 1, fresh: true, delivered: true }]);
  assert.equal(count(plain(page.window.read), 5), 1);
  assert.deepEqual(page.errors, []);
});

test("a follow-up lands on its request; a request Core kept but did not deliver says so", async (t) => {
  const page = await talk({}, { mode: "requests" });
  t.after(page.close);
  page.window.renderTalk({ mode: "requests", command: { kind: "follow", n: 3, seq: 1 } });
  await until(() => page.document.querySelector(".project-talk-quoting"), "quoted");
  setComposerText(page.field(), "And the phone");
  await tick();
  page.document.querySelector(".project-talk-send").click();
  await until(() => page.window.arrivals.length, "it lands");
  // With the follow-up's number, for Show to land on it (R-82 §2.7).
  assert.deepEqual(plain(page.window.arrivals), [{ kind: "follow", n: 3, seq: 1, fresh: false, delivered: true, reply: 2 }]);
  Object.assign(page.state, { full: true, delivery: "uncertain" });
  setComposerText(page.field(), "Make the export faster");
  await tick();
  page.document.querySelector(".project-talk-send").click();
  await until(() => page.window.arrivals.length === 2, "it lands");
  assert.deepEqual(plain(page.window.arrivals[1]), { kind: "request", n: 5, seq: 2, fresh: true, delivered: false });
  assert.deepEqual(page.errors, []);
});

test("the notice above the field says where it went, shows its request on Show and takes no focus", async (t) => {
  const page = await talk({}, { mode: "requests" });
  t.after(page.close);
  const notice = () => page.document.querySelector(".project-talk-notice");
  page.window.renderTalk({ mode: "requests", notice: { kind: "request", n: 5, seq: 1, fresh: true, delivered: true } });
  await tick();
  assert.equal(notice().closest('[role="status"]').className, "project-talk-arrival");
  assert.equal(notice().querySelector(".project-talk-notice-text").textContent, "Recorded as R-5");
  assert.equal(notice().dataset.tone, undefined);
  assert.ok(!notice().contains(page.document.activeElement), "no focus taken");
  const show = page.button("Show", notice());
  assert.equal(show.getAttribute("aria-label"), "Show request R-5");
  show.click();
  assert.deepEqual(plain(page.window.shownRequests), [5]);
  assert.equal(page.window.dismissed, 1);
  page.window.renderTalk({ mode: "requests", notice: { kind: "request", n: 5, seq: 2, fresh: true, delivered: false } });
  await tick();
  assert.equal(notice().querySelector(".project-talk-notice-text").textContent, "Recorded as R-5 · not confirmed delivered");
  assert.equal(notice().dataset.tone, "attention");
  page.window.renderTalk({ mode: "requests", notice: { kind: "follow", n: 3, seq: 3, fresh: false, delivered: true } });
  await tick();
  assert.equal(notice().querySelector(".project-talk-notice-text").textContent, "Added to R-3");
  page.button("Dismiss", notice()).click();
  assert.equal(page.window.dismissed, 2);
  // A new send closes it.
  setComposerText(page.field(), "Add a dark mode");
  await tick();
  page.document.querySelector(".project-talk-send").click();
  assert.equal(page.window.dismissed, 3);
  assert.deepEqual(page.errors, []);
});

test("the notice in Chinese", async (t) => {
  const page = await talk({ lang: "zh" }, { mode: "requests" });
  t.after(page.close);
  page.window.renderTalk({ mode: "requests", notice: { kind: "request", n: 5, seq: 1, fresh: true, delivered: false } });
  await tick();
  const notice = page.document.querySelector(".project-talk-notice");
  assert.equal(notice.querySelector(".project-talk-notice-text").textContent, "已记下为 R-5 · 没确认送达");
  assert.equal(page.button("查看", notice).getAttribute("aria-label"), "查看请求 R-5");
  assert.ok(page.button("关闭", notice));
  page.window.renderTalk({ mode: "requests", notice: { kind: "follow", n: 3, seq: 2, fresh: false, delivered: true } });
  await tick();
  assert.equal(page.document.querySelector(".project-talk-notice-text").textContent, "已追加到 R-3");
  assert.deepEqual(page.errors, []);
});

// R-72: Follow up, or a suggested follow-up, of a request never moves a draft that holds something else unasked: a
// follow-up of another request (words, or only that request chosen), a new request's words, or attachments. Its words,
// attachments and what it follows up stay until the user chooses; kept, nothing changes. An empty draft, or the
// request's own with nothing a suggestion would replace, takes it at once. Nothing is sent.
const DRAFTS = "yuzuno.project-talk-drafts.v1";
const SLOT = JSON.stringify(["ws", "p1", "request"]);
const seeded = (draft) => ({ storage: { [DRAFTS]: JSON.stringify({ [SLOT]: { at: new Date().toISOString(), ...draft } }) } });
const keptDraft = (page) => {
  const kept = JSON.parse(page.window.localStorage.getItem(DRAFTS) || "{}")[SLOT] ?? null;
  return kept && { text: kept.text, quote: kept.quote ?? null, files: (kept.files ?? []).map((f) => f.name) };
};
const offerOf = (page) => page.document.querySelector(".project-talk-offer");
const choices = (page) => [...offerOf(page).querySelectorAll("[data-offer]")].map((b) => `${b.dataset.offer}:${b.textContent}`);
const plan = { id: "1".padStart(64, "0"), name: "plan.pdf", bytes: 4 };
const pick = (page, n, words, seq) => page.window.renderTalk({ mode: "requests", command: { kind: "follow", n, words, seq } });

test("R-72 Follow up and a suggestion move a draft held for another request, a new request or with attachments only as the user chooses", async (t) => {
  // Another request's follow-up, with words: R-3's suggestion asks; kept, nothing changes; added after, it follows R-3 up.
  let page = await talk(seeded({ text: "About the backup", quote: 2 }), { mode: "requests" });
  t.after(() => page.close());
  pick(page, 3, "Try it on a phone", 1);
  await until(() => offerOf(page), "asked first");
  assert.equal(offerOf(page).dataset.held, "other");
  assert.equal(offerOf(page).querySelector("span").textContent, "Your draft follows up R-2. Use the suggestion for R-3 instead?");
  assert.deepEqual(choices(page), ["replace:Replace", "add:Add after", "keep:Keep my draft"]);
  assert.deepEqual(keptDraft(page), { text: "About the backup", quote: 2, files: [] }, "nothing changed yet");
  offerOf(page).querySelector('[data-offer="keep"]').click();
  await until(() => !offerOf(page), "kept");
  assert.deepEqual(keptDraft(page), { text: "About the backup", quote: 2, files: [] });
  // Follow up R-3 alone, without a suggestion: asked too; moved, the words go with it.
  pick(page, 3, undefined, 2);
  await until(() => offerOf(page), "asked again");
  assert.equal(offerOf(page).querySelector("span").textContent, "Your draft follows up R-2. Follow up R-3 with it instead?");
  assert.deepEqual(choices(page), ["move:Move it to R-3", "keep:Keep my draft"]);
  offerOf(page).querySelector('[data-offer="move"]').click();
  await until(() => keptDraft(page)?.quote === 3, "moved");
  assert.deepEqual(keptDraft(page), { text: "About the backup", quote: 3, files: [] });
  assert.equal(composerText(page.field()), "About the backup");
  // Now R-3's own: its suggestion over its words asks; added after.
  pick(page, 3, "Try it on a phone", 3);
  await until(() => offerOf(page)?.dataset.held === "words", "its own words");
  offerOf(page).querySelector('[data-offer="add"]').click();
  await until(() => keptDraft(page)?.text === "About the backup\nTry it on a phone", "added after");
  assert.deepEqual(page.posts(), [], "nothing sent");
  page.close();

  // Only another request chosen, no words: the suggestion asks still; used, it follows R-3 up.
  page = await talk(seeded({ text: "", quote: 2 }), { mode: "requests" });
  pick(page, 3, "Try it on a phone", 1);
  await until(() => offerOf(page), "asked");
  assert.deepEqual(choices(page), ["replace:Use it", "keep:Keep my draft"]);
  offerOf(page).dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await until(() => !offerOf(page), "Escape keeps it");
  assert.deepEqual(keptDraft(page), { text: "", quote: 2, files: [] });
  pick(page, 3, "Try it on a phone", 2);
  await until(() => offerOf(page), "asked again");
  offerOf(page).querySelector('[data-offer="replace"]').click();
  await until(() => keptDraft(page)?.quote === 3, "used");
  assert.deepEqual(keptDraft(page), { text: "Try it on a phone", quote: 3, files: [] });
  page.close();

  // A new request's words: asked, in Chinese as well.
  page = await talk({ ...seeded({ text: "加一个深色模式" }), lang: "zh" }, { mode: "requests" });
  pick(page, 3, "手机上也试一次", 1);
  await until(() => offerOf(page), "asked");
  assert.equal(offerOf(page).dataset.held, "new");
  assert.equal(offerOf(page).querySelector("span").textContent, "草稿是一条新请求。改用 R-3 的建议吗？");
  assert.deepEqual(choices(page), ["replace:替换", "add:加在后面", "keep:保留草稿"]);
  offerOf(page).querySelector('[data-offer="keep"]').click();
  await until(() => !offerOf(page), "kept");
  assert.deepEqual(keptDraft(page), { text: "加一个深色模式", quote: null, files: [] });
  pick(page, 3, undefined, 2);
  await until(() => offerOf(page), "Follow up asks");
  assert.equal(offerOf(page).querySelector("span").textContent, "草稿是一条新请求。改为追问 R-3 吗？");
  assert.deepEqual(choices(page), ["move:改到 R-3", "keep:保留草稿"]);
  page.close();

  // R-3's follow-up with only an attachment: asked; used, the attachment stays with it.
  page = await talk(seeded({ text: "", quote: 3, files: [plan] }), { mode: "requests" });
  pick(page, 3, "Try it on a phone", 1);
  await until(() => offerOf(page), "asked");
  assert.equal(offerOf(page).dataset.held, "files");
  assert.match(offerOf(page).textContent, /^Your draft already has attachments\. Use the suggestion for R-3\?Suggested: “Try it on a phone”Its attachments stay with it\./);
  offerOf(page).querySelector('[data-offer="replace"]').click();
  await until(() => keptDraft(page)?.text === "Try it on a phone", "used");
  assert.deepEqual(keptDraft(page), { text: "Try it on a phone", quote: 3, files: ["plan.pdf"] });
  page.close();

  // Nothing held: an empty draft, or R-3's own with nothing to replace, takes it at once.
  page = await talk({}, { mode: "requests" });
  pick(page, 3, "Try it on a phone", 1);
  await until(() => keptDraft(page)?.text === "Try it on a phone", "at once");
  assert.equal(offerOf(page), null);
  assert.equal(keptDraft(page).quote, 3);
  pick(page, 2, undefined, 2);
  await until(() => offerOf(page), "R-3's words, then Follow up R-2: asked");
  page.close();
  page = await talk(seeded({ text: "", quote: 3 }), { mode: "requests" });
  pick(page, 3, "Try it on a phone", 1);
  await until(() => keptDraft(page)?.text === "Try it on a phone", "its own, empty: at once");
  assert.equal(offerOf(page), null);
  assert.deepEqual(page.posts(), [], "nothing sent");
  assert.deepEqual(page.errors, []);
});

// YN-269 (R-82 §2.6): a follow-up written while reading a report of R-3 names the version on the screen, as far as
// this Core says it takes one (`followUpAbout` on its page of requests).
const READING = { projectId: "p1", key: "yn-91", sectionId: 21, version: 3, title: "Settings layout", requests: [{ n: 3, title: "Settings page layout" }] };
const OUTBOX = "yuzuno.project-talk-outbox.v1";

/** ProjectTalk with `state` set on its stand-in Core before the first read; `read`: wait for the requests' read. */
async function aboutTalk({ state = {}, props = {}, lang = "en", read = true } = {}) {
  const page = mount({ lang });
  Object.assign(page.state, state);
  page.window.renderTalk({ reading: READING, ...props });
  if (read) await until(() => page.window.read?.length, "the requests are read");
  await tick();
  return page;
}

/** Follow up R-3 from the report's suggestion, write `text` and send it. */
async function followFromReport(page, text) {
  page.document.querySelector('.project-talk-suggest [data-suggest="3"]').click();
  await until(() => page.document.querySelector(".project-talk-quoting"), "quoted");
  setComposerText(page.field(), text);
  await until(() => !page.document.querySelector(".project-talk-send").disabled, "ready to send");
  page.document.querySelector(".project-talk-send").click();
}

const aboutHint = (page) => page.document.querySelector(".project-talk-hint [data-about-hint]");
const replies = (page) => page.posts().filter((post) => post.url.endsWith("/replies"));

test("R-82 a follow-up from a report names the version on the screen when this Core takes one; another request's does not", async (t) => {
  const page = await aboutTalk({ state: { takesAbout: true } });
  t.after(page.close);
  page.document.querySelector('.project-talk-suggest [data-suggest="3"]').click();
  await until(() => aboutHint(page), "the hint says the version goes");
  assert.equal(aboutHint(page).textContent.trim(), "It will say you were reading version 3.");
  assert.equal(aboutHint(page).dataset.aboutHint, "");
  setComposerText(page.field(), "And the phone");
  await until(() => !page.document.querySelector(".project-talk-send").disabled, "ready");
  page.document.querySelector(".project-talk-send").click();
  await until(() => replies(page).length === 1 && !page.document.querySelector(".project-talk-quoting"), "sent");
  assert.match(replies(page)[0].url, /\/requests\/3\/replies$/);
  assert.deepEqual(plain(replies(page)[0].body.about), { sectionId: 21, version: 3 });
  assert.equal(page.window.localStorage.getItem(OUTBOX), null, "Core keeps it");
  // R-1 is not one of the report's requests: no version, nothing said of one.
  page.window.renderTalk({ reading: READING, command: { kind: "follow", n: 1, seq: 1 } });
  await until(() => page.document.querySelector(".project-talk-quoting"), "R-1 quoted");
  assert.equal(aboutHint(page), null);
  setComposerText(page.field(), "Same for exports");
  await until(() => !page.document.querySelector(".project-talk-send").disabled, "ready");
  page.document.querySelector(".project-talk-send").click();
  await until(() => replies(page).length === 2, "sent");
  assert.equal("about" in replies(page)[1].body, false);
  assert.deepEqual(page.errors, []);
});

test("R-82 a Core whose page does not say it takes a version gets none, and the hint says so", async (t) => {
  for (const lang of ["en", "zh"]) {
    const page = await aboutTalk({ lang });
    t.after(page.close);
    page.document.querySelector('.project-talk-suggest [data-suggest="3"]').click();
    await until(() => aboutHint(page), "the hint");
    assert.equal(aboutHint(page).dataset.aboutHint, "older");
    assert.equal(aboutHint(page).textContent.trim(), lang === "en" ? "This Core can't note the report version yet." : "这个 Core 还不能注明报告版本。");
    setComposerText(page.field(), "And the phone");
    await until(() => !page.document.querySelector(".project-talk-send").disabled, "ready");
    page.document.querySelector(".project-talk-send").click();
    await until(() => replies(page).length === 1, "sent");
    assert.deepEqual(Object.keys(replies(page)[0].body).sort(), ["clientMessageId", "text", "workspaceId"], "as to any older Core");
    assert.equal(page.document.querySelector("[data-about-dropped]"), null);
    assert.deepEqual(page.errors, []);
  }
});

test("R-82 before the page is read the version goes; only an older Core's explicit refusal of it sends the same follow-up again without it, once", async (t) => {
  let release;
  const page = await aboutTalk({ state: { holdRead: new Promise((resolve) => (release = resolve)), replyAnswers: ["older"] }, read: false });
  t.after(() => {
    release();
    page.close();
  });
  await followFromReport(page, "And the phone");
  await until(() => replies(page).length === 2, "sent again without the version");
  const [first, again] = replies(page);
  assert.deepEqual(plain(first.body.about), { sectionId: 21, version: 3 });
  assert.equal("about" in again.body, false);
  assert.equal(again.body.clientMessageId, first.body.clientMessageId, "the same follow-up, never a second one");
  assert.equal(again.body.text, first.body.text);
  const note = await until(() => page.document.querySelector("[data-about-dropped]"), "it says so");
  assert.equal(note.textContent, "Follow-up to R-3 sent, without the report version: this Core can't note it yet.");
  assert.equal(page.document.querySelector('.project-talk-compose [role="alert"]'), null, "nothing failed");
  assert.equal(page.window.localStorage.getItem(OUTBOX), null, "Core keeps it");
  // That Core takes none: the next follow-up goes without one, and the hint says so.
  await followFromReport(page, "And the tablet");
  await until(() => replies(page).length === 3, "sent");
  assert.equal("about" in replies(page)[2].body, false);
  assert.equal(replies(page)[2].body.text, "And the tablet");
  assert.equal(page.document.querySelector("[data-about-dropped]"), null, "said only for the one it was dropped from");
  assert.deepEqual(page.errors, []);
});

test("R-82 no answer or a 5xx changes nothing: the slot keeps the version, and it goes again as it was, the report closed or not", async (t) => {
  const page = await aboutTalk({ state: { takesAbout: true, replyAnswers: ["network", "busy"] } });
  t.after(page.close);
  await followFromReport(page, "And the phone");
  await until(() => page.document.querySelector('.project-talk-compose [role="alert"]'), "the failure is shown");
  const kept = () => Object.values(JSON.parse(page.window.localStorage.getItem(OUTBOX) ?? "{}"))[0];
  assert.deepEqual(plain(kept()?.about), { sectionId: 21, version: 3 }, "kept with its version");
  // The report closed meanwhile: the same words still go as kept, with the version they first went with.
  page.window.renderTalk({ reading: null });
  await tick();
  page.document.querySelector(".project-talk-send").click();
  // The POST is counted as the click returns, while the first failure's alert may still be drawn: wait for the 503's
  // own words and the send over, or the next click lands while it still goes.
  await until(() => replies(page).length === 2 &&
    /Core is busy/.test(page.document.querySelector('.project-talk-compose [role="alert"]')?.textContent ?? "") &&
    !page.document.querySelector(".project-talk-send").disabled, "refused with a 503");
  assert.deepEqual(plain(kept()?.about), { sectionId: 21, version: 3 });
  page.document.querySelector(".project-talk-send").click();
  await until(() => replies(page).length === 3 && !page.document.querySelector(".project-talk-quoting"), "sent");
  const bodies = replies(page).map((post) => plain(post.body));
  assert.deepEqual(bodies[1], bodies[0], "after no answer: the same body");
  assert.deepEqual(bodies[2], bodies[0], "after a 503: the same body");
  assert.deepEqual(bodies[0].about, { sectionId: 21, version: 3 });
  assert.equal(page.window.localStorage.getItem(OUTBOX), null, "Core keeps it");
  assert.equal(page.document.querySelector("[data-about-dropped]"), null);
  assert.deepEqual(page.errors, []);
});

test("R-82 a follow-up written beside a report says which version under it, and that version opens", async (t) => {
  const page = mount();
  t.after(page.close);
  page.window.reportLinks = true;
  const about = { sectionId: 21, key: "yn-91", version: 3, title: "Settings layout" };
  page.state.requests = page.state.requests.map((r) => (r.n === 3 ? { ...r, replies: r.replies.map((reply) => ({ ...reply, about })) } : r));
  page.window.renderTalk({ mode: "chat" });
  await until(() => page.window.read?.length, "read");
  const link = await until(() => page.document.querySelector('.project-talk-mine[data-reply="3:1"] .project-talk-about'), "the version under it");
  assert.equal(link.textContent, "Written while reading “Settings layout” v3");
  assert.equal(link.getAttribute("aria-label"), "Open version 3 of the report “Settings layout”, read as this follow-up was written");
  link.click();
  // The version it was written beside, by its identity on Home, whatever version the report is at now.
  assert.deepEqual(plain(page.window.openedReports), [{ workspaceId: "ws", projectId: "p1", key: "yn-91", version: 3, sectionId: 21 }]);
  assert.equal(page.document.querySelectorAll(".project-talk-about").length, 1, "only the follow-up that named one");
  assert.deepEqual(page.errors, []);
});
