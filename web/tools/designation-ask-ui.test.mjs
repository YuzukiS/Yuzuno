// R-112 M9 on Home: a lead's Ask proposing one routing candidate for one dispatch (`ask.designation`) shows the
// proposal whole (the task, the candidate with its tool and model, the mode and what it leads to, why, until when, the
// policy's version) and answers only with one of its two choices, said as Core takes them: `approve` approves it,
// once; `decline` doesn't. The user's words go with a choice and alone approve nothing; an approval whose time is up
// isn't offered. An answered one keeps its facts. The real AskReply and DesignationProposal, with Core answered here.
import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { setComposerText } from "./composer-driver.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "designation-ask-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {AskReply} from ${JSON.stringify(path.join(root, "src/home/AskReply.tsx"))};
import {DesignationProposal} from ${JSON.stringify(path.join(root, "src/home/DesignationProposal.tsx"))};
const root=createRoot(document.getElementById('root'));
window.renderAsk=(props)=>flushSync(()=>root.render(<><DesignationProposal section={props.section}/>
  {props.section.ask.state === 'open' && <AskReply {...props}/>}</>));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "DesignationAsk", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const agents = [
  { id: "lead", name: "Dev Lead", harness: "claude", status: "idle", cwd: "/fixture", model: "", color: "sage",
    createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 0, reviewedSeq: 0, goal: "" },
];
const HOUR = 3_600_000;
const proposal = (patch = {}) => ({
  taskId: "YN-9", candidateId: "c-opus", harness: "claude", model: "opus", policyVersion: 7, mode: "required",
  reason: "The export format is a design decision; it needs the strongest model.",
  expiresAt: new Date(Date.now() + 20 * HOUR).toISOString(), ...patch,
});
/** A lead's designation Ask as Core sends it: its two fixed ids, labelled however the lead labelled them. */
const section = (designation = proposal(), ask = {}) => ({
  key: "yn-9/model", kind: "ask", title: "A model for YN-9", version: 3,
  owner: { agentId: "lead", name: "Dev Lead", state: "active" },
  updatedAt: new Date().toISOString(), updatedTurnId: null, attachments: [], refs: {}, seen: null, history: false,
  body: { root: "body", elements: { body: { type: "BriefBody", props: {}, children: [] } } },
  ask: {
    // As Core requires it: naming the model and the mode.
    question: `Give ${designation?.taskId}'s next executor ${designation?.model ?? "Claude Code"}, ${designation?.mode}?`, state: "open",
    reply: { options: [{ id: "approve", label: "Sure" }, { id: "decline", label: "Nah" }] },
    designation, ...ask,
  },
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

function mount(language) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://designation.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  const posts = [];
  window.crypto.randomUUID ??= () => `id-${posts.length}-${Math.random().toString(16).slice(2)}`;
  window.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    posts.push({ url: String(url), method: init.method || "GET", body });
    return {
      ok: true, status: 200,
      json: async () => ({ input: { text: body?.text ?? "", clientMessageId: body?.clientMessageId ?? "" },
        status: "accepted", turnId: "lead-t2", error: null }),
      text: async () => "",
    };
  };
  window.eval(bundle);
  const document = window.document;
  const render = (value) => window.renderAsk({ section: value, projectId: "p1", workspaceId: "ws", agents, readOnly: false, onSent: () => {} });
  const facts = () => Object.fromEntries([...document.querySelectorAll(".home-designation-facts [data-fact]")]
    .map((row) => [row.dataset.fact, [row.querySelector("dt").textContent, row.querySelector("dd").textContent]]));
  const picks = () => [...document.querySelectorAll(".home-ask-decision input[type=radio]")];
  const pickText = () => picks().map((input) => [input.value, input.closest("label").textContent.trim(), input.disabled]);
  const decide = () => document.querySelector(".home-ask-decision .home-ask-actions .primary-button");
  const field = () => document.querySelector(".home-text-reply [data-composer-input], .home-ask-words [data-composer-input]");
  const type = async (text) => {
    setComposerText(field(), text);
    await tick();
  };
  const sent = () => posts.filter((post) => post.method === "POST");
  return { window, document, errors, posts, render, facts, picks, pickText, decide, type, sent, close: () => window.close() };
}

test("a designation Ask shows the proposal whole, and its two choices as Core takes them, whatever the lead labelled them", (t) => {
  const page = mount();
  t.after(page.close);
  page.render(section());
  assert.equal(page.document.querySelector(".home-designation-head").textContent, "A lead proposes a model for one dispatch");
  const facts = page.facts();
  assert.deepEqual(Object.keys(facts), ["task", "candidate", "mode", "unavailable", "why", "until", "policy"]);
  assert.deepEqual(facts.task, ["Task", "YN-9"]);
  assert.deepEqual(facts.candidate, ["Model", "Claude Code · opus · candidate c-opus"]);
  assert.deepEqual(facts.mode, ["Mode", "Required: if unavailable, stop the dispatch"]);
  assert.equal(facts.unavailable[0], "If this model is unavailable");
  assert.match(facts.unavailable[1], /^The dispatch is stopped and the approval isn't used\..*Core rebuilds it once, then blocks the task\.$/);
  assert.deepEqual(facts.why, ["Why", "The export format is a design decision; it needs the strongest model."]);
  assert.equal(facts.until[0], "Valid until");
  assert.match(facts.until[1], /\(in 20 h\)$/);
  assert.doesNotMatch(facts.until[1], /expired/);
  assert.deepEqual(facts.policy, ["Routing policy", "version 7"]);
  assert.match(page.document.querySelector(".home-designation-once").textContent,
    /^Only choosing Approve approves it, for one executor of the lead's next dispatch of this task\. Your words, a note or a message approve nothing\./);
  const choices = page.pickText();
  assert.deepEqual(choices.map(([id]) => id), ["approve", "decline"]);
  assert.match(choices[0][1], /^Approve this designation/);
  assert.match(choices[0][1], /The lead's next dispatch of this task may use it, once\./);
  assert.match(choices[1][1], /^Decline: no designation/);
  assert.match(choices[1][1], /The lead dispatches as routing chooses, or proposes another\./);
  assert.ok(!choices.some(([, text]) => /Sure|Nah/.test(text)), "the lead's own labels don't stand for Core's meaning");
  assert.match(page.document.querySelector(".home-designation-words").textContent, /Words go with your choice; alone they approve nothing\./);
  assert.equal(page.document.querySelector(".home-designation-expired"), null);
  // A preferred one says what preferred leads to.
  page.render(section(proposal({ mode: "preferred", model: undefined })));
  assert.deepEqual(page.facts().mode, ["Mode", "Preferred: if unavailable, choose automatically"]);
  assert.deepEqual(page.facts().candidate, ["Model", "Claude Code · its default model · candidate c-opus"]);
  // Where the executor went is on the task only through routing: one made without it keeps this only in its materials.
  assert.match(page.facts().unavailable[1],
    /^Routing chooses as it would without one\. Where it chooses another, the task names it and why; an executor made without routing in the end keeps the designation only in its dispatch materials\.$/);
  assert.deepEqual(page.posts, [], "showing it sends nothing");
  assert.deepEqual(page.errors, []);
});

test("words alone approve nothing; approve and decline each send their own id, with the words beside them", async (t) => {
  const page = mount();
  t.after(page.close);
  page.render(section());
  assert.equal(page.decide().disabled, true, "nothing to send before a choice");
  await page.type("Yes, go ahead with opus");
  assert.equal(page.decide().disabled, true, "words alone are no approval");
  assert.ok([...page.document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Wait, what?"), "they can go as a note");
  page.decide().click();
  await tick();
  assert.deepEqual(page.sent(), []);
  page.picks()[0].click();
  await tick();
  assert.equal(page.decide().disabled, false);
  page.decide().click();
  await tick();
  assert.equal(page.sent().length, 1, JSON.stringify(page.posts));
  const approve = page.sent()[0];
  assert.match(approve.url, /\/api\/projects\/p1\/brief\/reply$/);
  assert.equal(approve.body.key, "yn-9/model");
  assert.equal(approve.body.choice, "approve");
  assert.equal(approve.body.askVersion, 3, "it approves the version on screen");
  assert.equal(approve.body.text, "Yes, go ahead with opus");

  const other = mount();
  t.after(other.close);
  other.render(section());
  other.picks()[1].click();
  await tick();
  other.decide().click();
  await tick();
  assert.equal(other.sent().length, 1);
  assert.equal(other.sent()[0].body.choice, "decline");
  assert.deepEqual([...page.errors, ...other.errors], []);
});

test("an approval whose time is up isn't offered; declining still is, and an answered Ask keeps its facts", async (t) => {
  const page = mount();
  t.after(page.close);
  page.render(section(proposal({ expiresAt: new Date(Date.now() - HOUR).toISOString() })));
  assert.match(page.facts().until[1], /\(expired\)$/);
  assert.equal(page.document.querySelector(".home-designation").dataset.expired, "true");
  assert.match(page.document.querySelector(".home-designation-expired").textContent, /Its time is up: an approval now couldn't be used\. The lead can propose it again\./);
  const [approve, decline] = page.picks();
  assert.equal(approve.disabled, true, "approve can't be chosen");
  assert.equal(decline.disabled, false);
  approve.click();
  await tick();
  assert.equal(page.decide().disabled, true, "nor sent");
  decline.click();
  await tick();
  assert.equal(page.decide().disabled, false);

  // Replied: the facts stay readable under the answer; no expired warning for an Ask no longer open.
  page.render(section(proposal({ expiresAt: new Date(Date.now() - HOUR).toISOString() }),
    { state: "replied", repliedAt: new Date().toISOString(), replyText: "Approve this designation" }));
  assert.equal(page.facts().task[1], "YN-9");
  assert.equal(page.document.querySelector(".home-designation-expired"), null);
  assert.deepEqual(page.errors, []);
});

test("an Ask that proposes no designation, or a malformed one, is shown as before", (t) => {
  const page = mount();
  t.after(page.close);
  const plain = section(undefined);
  delete plain.ask.designation;
  page.render(plain);
  assert.equal(page.document.querySelector(".home-designation"), null);
  assert.equal(page.document.querySelector(".home-designation-words"), null);
  assert.deepEqual(page.pickText().map(([, text]) => text), ["Sure", "Nah"], "an ordinary ask keeps its own labels");
  // Missing a field Core always writes: not shown as a proposal, nor its choices relabelled.
  page.render(section(proposal({ policyVersion: undefined })));
  assert.equal(page.document.querySelector(".home-designation"), null);
  assert.deepEqual(page.pickText().map(([, text]) => text), ["Sure", "Nah"]);
  assert.deepEqual(page.errors, []);
});

test("in Chinese", async (t) => {
  const page = mount("zh-Hans");
  t.after(page.close);
  page.render(section());
  assert.equal(page.document.querySelector(".home-designation-head").textContent, "负责人提议：为一次派发指定模型");
  const facts = page.facts();
  assert.deepEqual(facts.task, ["任务", "YN-9"]);
  assert.deepEqual(facts.candidate, ["模型", "Claude Code · opus · 候选 c-opus"]);
  assert.deepEqual(facts.mode, ["模式", "必须：不可用时停止派发"]);
  assert.deepEqual(facts.policy, ["路由策略", "第 7 版"]);
  assert.equal(facts.unavailable[0], "模型不可用时");
  assert.match(facts.unavailable[1], /^停止派发，批准也不消耗。已排队的执行者之后不可用，就不启动/);
  assert.doesNotMatch(page.document.body.textContent, /给不了/);
  page.render(section(proposal({ mode: "preferred" })));
  assert.deepEqual(page.facts().mode, ["模式", "优先：不可用时自动选择"]);
  assert.match(page.facts().unavailable[1], /^按没有指定时的路由自动选择。.*最终未经路由创建的执行者，这条指定只记在它的派发材料里。$/);
  page.render(section());
  const choices = page.pickText();
  assert.match(choices[0][1], /^批准这次指定/);
  assert.match(choices[1][1], /^拒绝：不指定/);
  assert.match(page.document.querySelector(".home-designation-once").textContent, /^只有选「批准」才算批准/);
  assert.match(page.document.querySelector(".home-designation-words").textContent, /文字只随选项一起发送，单独发送不算批准/);
  page.render(section(proposal({ expiresAt: new Date(Date.now() - HOUR).toISOString() })));
  assert.match(page.facts().until[1], /（已过期）$/);
  assert.match(page.document.querySelector(".home-designation-expired").textContent, /已过有效期：现在批准也用不了。/);
  assert.deepEqual(page.errors, []);
});
