// R-112 M9 on Home, the lead's review 15736 ②: an answered designation Ask said as the user's click meant it. Core keeps
// the reply's snapshot with the lead's own labels (home.rs `snapshot`: the options and the choice as labelled, the
// user's words apart) and writes its text as `label: words`; only the ids approve and decline carry Core's meaning.
// So the answer card's line, its record (the choice, the other option, the copied answer), a request block's line and
// the reply under the Ask each say Approve or Decline by the id chosen, the user's words as they wrote them, even where
// the lead labelled the two the other way round or alike. An ordinary Ask keeps its own labels. The record says the
// answer is to the version answered, and once the lead edits it after, that an approval of the earlier one can't be
// used. The real SectionCard, AnsweredAsk and AskReply, with Core's snapshot shape; synthetic data, nothing sent.
import "./jsdom-guard.mjs";
import test from "node:test";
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
const fixture = await mkdtemp(path.join(cache, "designation-answered-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {SectionCard} from ${JSON.stringify(path.join(root, "src/home/SectionCard.tsx"))};
import {AnsweredAsk} from ${JSON.stringify(path.join(root, "src/home/RequestBlocks.tsx"))};
import {AskReply} from ${JSON.stringify(path.join(root, "src/home/AskReply.tsx"))};
import {CardAgents} from ${JSON.stringify(path.join(root, "src/home/card-responsible.ts"))};
import {ReportOpen} from ${JSON.stringify(path.join(root, "src/home/report/report-open.ts"))};
const root=createRoot(document.getElementById('root'));
const wrap=(ui)=><CardAgents.Provider value={new Map(window.agents.map((a)=>[a.id,a]))}><ReportOpen.Provider value={()=>{}}>{ui}</ReportOpen.Provider></CardAgents.Provider>;
const common={projectId:'p1',workspaceId:'ws',readOnly:false,onSeen:async()=>{},onChanged:()=>{},onReport:()=>{},upFront:()=>false};
window.renderCard=(section,record)=>flushSync(()=>root.render(wrap(<SectionCard key={String(record)} section={section} answer record={record}
  projectId="p1" workspaceId="ws" agents={window.agents} readOnly={false} onSeen={async()=>{}} onChanged={()=>{}}/>)));
window.renderLine=(section)=>flushSync(()=>root.render(wrap(<AnsweredAsk section={section} common={{...common,agents:window.agents}}/>)));
window.renderReply=(section)=>flushSync(()=>root.render(wrap(<AskReply section={section} projectId="p1" workspaceId="ws" agents={window.agents} readOnly={false}/>)));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "DesignationAnswered", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const agents = [
  { id: "lead", name: "Dev Lead", harness: "claude", status: "idle", cwd: "/fixture", model: "", color: "sage",
    createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 0, reviewedSeq: 0, goal: "" },
];
const MINUTE = 60_000;
const QUESTION = "Give YN-9's executor opus, required? If it isn't available, nothing is dispatched.";
const designation = {
  taskId: "YN-9", candidateId: "c-opus", harness: "claude", model: "opus", policyVersion: 7, mode: "required",
  reason: "The export format is a design decision.", expiresAt: new Date(Date.now() + 10 * 60 * MINUTE).toISOString(),
};
/**
 * A replied designation Ask as Core reads it back: its options as the lead labelled them, the choice by its id with
 * that label, the user's words apart, and the reply's text as Core writes it (`label: words`).
 */
function answered({ labels = { approve: "Decline", decline: "Approve" }, chose = "approve", words = "Go with opus.", proposal = designation,
  edited = false } = {}) {
  const options = [{ id: "approve", label: labels.approve }, { id: "decline", label: labels.decline }];
  const choice = options.find((o) => o.id === chose);
  const repliedAt = new Date(Date.now() - 5 * MINUTE).toISOString();
  return {
    key: "yn-9/model", kind: "ask", title: "A model for YN-9", version: 3,
    owner: { agentId: "lead", name: "Dev Lead", state: "active" },
    updatedAt: new Date(Date.now() - (edited ? 1 : 9) * MINUTE).toISOString(), updatedTurnId: null, attachments: [], refs: {},
    seen: null, history: false,
    body: { root: "body", elements: { body: { type: "BriefBody", props: {}, children: [] } } },
    ask: {
      question: QUESTION, state: "replied", repliedAt,
      reply: { options },
      ...(proposal ? { designation: proposal } : {}),
      replyText: words ? `${choice.label}: ${words}` : choice.label,
      replySnapshot: {
        format: 1, projectName: "Synthetic project", sectionKind: "ask", title: "A model for YN-9", question: QUESTION,
        options, choice, text: words || null, form: null,
      },
    },
  };
}

function mount(language) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://designation.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  window.agents = agents;
  const posts = [];
  window.fetch = async (url, init = {}) => {
    posts.push({ url: String(url), method: init.method || "GET" });
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
  };
  const copied = [];
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
  window.eval(bundle);
  const document = window.document;
  const text = (selector) => document.querySelector(selector)?.textContent.trim() ?? null;
  const fields = () => Object.fromEntries([...document.querySelectorAll(".home-answer-fields > div")]
    .map((row) => [row.querySelector("dt").textContent.trim(), row.querySelector("dd").textContent.trim()]));
  const others = () => [...document.querySelectorAll(".home-answer-others li")].map((li) => li.lastElementChild.textContent.trim());
  const copy = async () => {
    document.querySelector(".home-answer-copy").click();
    await new Promise((resolve) => setTimeout(resolve, 25));
    return copied.at(-1);
  };
  return { window, document, errors, posts, text, fields, others, copy, close: () => window.close() };
}

test("approve, labelled “Decline” by the lead, is said as Approve wherever the answer shows, the user's words as written", async (t) => {
  const page = mount();
  t.after(page.close);
  const section = answered();
  // The answer card, closed: its one line.
  page.window.renderCard(section, false);
  assert.equal(page.text(".home-answer-line .home-answer-value > :first-child"), "Approve this designation");
  assert.doesNotMatch(page.text(".home-answer-line"), /Decline/);
  // Its record: the choice, the user's words, the other option, the copied answer.
  page.window.renderCard(section, true);
  const fields = page.fields();
  assert.equal(fields["Your choice"], "Approve this designation");
  assert.equal(fields["Your note"], "Go with opus.");
  assert.deepEqual(page.others(), ["Decline: no designation"]);
  assert.equal(await page.copy(), "Approve this designation\n\nGo with opus.");
  assert.doesNotMatch(page.text(".home-answer-record"), /\bDecline\b(?!: no designation)/, "the lead's label isn't the choice");
  // The proposal answered, and what an edit after it means.
  assert.equal(page.text('.home-designation [data-fact="mode"] dd'), "Required: if unavailable, stop the dispatch");
  assert.match(page.text(".home-designation-answered"),
    /^Your answer is to the proposal as it was when you answered\. If the lead edits it after that, an approval of the earlier version can't be used/);
  assert.equal(page.document.querySelector(".home-designation-edited"), null);
  // A request block's line, and the reply under the Ask.
  page.window.renderLine(section);
  assert.equal(page.text(".request-task-answered > span:last-child"), `Answered: ${QUESTION} → Approve this designation: Go with opus.`);
  page.window.renderReply(section);
  assert.equal(page.text(".home-ask-replied p"), "Approve this designation: Go with opus.");
  assert.deepEqual(page.posts.filter((p) => p.method === "POST"), []);
  assert.deepEqual(page.errors, []);
});

test("decline, under labels that say nothing apart, is said as Decline; approve is the other option", async (t) => {
  const page = mount();
  t.after(page.close);
  const section = answered({ labels: { approve: "OK", decline: "OK" }, chose: "decline", words: "" });
  page.window.renderCard(section, false);
  assert.equal(page.text(".home-answer-line .home-answer-value > :first-child"), "Decline: no designation");
  page.window.renderCard(section, true);
  assert.equal(page.fields()["Your choice"], "Decline: no designation");
  assert.equal(page.fields()["Your note"], undefined, "no words, none shown");
  assert.deepEqual(page.others(), ["Approve this designation"]);
  assert.equal(await page.copy(), "Decline: no designation");
  page.window.renderLine(section);
  assert.match(page.text(".request-task-answered > span:last-child"), / → Decline: no designation$/);
  page.window.renderReply(section);
  assert.equal(page.text(".home-ask-replied p"), "Decline: no designation");
  assert.deepEqual(page.errors, []);
});

test("edited by the lead after the answer: its record says an approval of the earlier version can't be used", (t) => {
  const page = mount();
  t.after(page.close);
  page.window.renderCard(answered({ edited: true }), true);
  assert.match(page.text(".home-designation-edited"), /^Edited after your answer: an approval of the earlier version can't be used\./);
  assert.equal(page.document.querySelector(".home-designation-answered"), null);
  assert.deepEqual(page.errors, []);
});

test("an ordinary Ask with the same ids and labels keeps the labels its author gave them", async (t) => {
  const page = mount();
  t.after(page.close);
  const section = answered({ proposal: null });
  page.window.renderCard(section, false);
  assert.equal(page.text(".home-answer-line .home-answer-value > :first-child"), "Decline");
  page.window.renderCard(section, true);
  assert.equal(page.fields()["Your choice"], "Decline");
  assert.deepEqual(page.others(), ["Approve"]);
  assert.equal(await page.copy(), "Decline\n\nGo with opus.");
  assert.equal(page.document.querySelector(".home-designation"), null);
  page.window.renderLine(section);
  assert.match(page.text(".request-task-answered > span:last-child"), / → Decline: Go with opus\.$/);
  assert.deepEqual(page.errors, []);
});

test("in Chinese", async (t) => {
  const page = mount("zh-Hans");
  t.after(page.close);
  const section = answered({ labels: { approve: "拒绝", decline: "批准" }, words: "用 opus。" });
  page.window.renderCard(section, true);
  assert.equal(page.fields()["你的选择"], "批准这次指定");
  assert.equal(page.fields()["你的补充"], "用 opus。");
  assert.deepEqual(page.others(), ["拒绝：不指定"]);
  assert.equal(await page.copy(), "批准这次指定\n\n用 opus。");
  assert.equal(page.text('.home-designation [data-fact="mode"] dd'), "必须：不可用时停止派发");
  assert.equal(page.text('.home-designation [data-fact="unavailable"] dt'), "模型不可用时");
  assert.match(page.text(".home-designation-answered"), /^你的答复只对应你答复时的这一版提议。负责人若在那之后修改了它，对旧版的批准就不能再用/);
  page.window.renderReply(section);
  assert.equal(page.text(".home-ask-replied p"), "批准这次指定：用 opus。");
  assert.deepEqual(page.errors, []);
});
