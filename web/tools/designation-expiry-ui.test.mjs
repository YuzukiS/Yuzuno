// R-112 M9 on Home, the lead's review 15736 ①: a designation Ask left open on the page past its time. The approve is
// then no longer offered: one already picked doesn't go, the send itself reads the clock again (a timer may come late,
// a tab may sleep), and the user is told their approval wasn't sent. Decline and a note still go. A reply that already
// went and isn't confirmed is sent again exactly as it was (its own client id), whatever the clock says: that is Core's
// to judge, and it refuses to use an expired approval. The real AskReply and DesignationProposal; Core answered here.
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
const fixture = await mkdtemp(path.join(cache, "designation-expiry-"));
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
window.renderAsk=(props)=>flushSync(()=>root.render(<><DesignationProposal section={props.section}/><AskReply {...props}/></>));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "DesignationExpiry", formats: ["iife"] } },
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
const proposal = (expiresAt) => ({
  taskId: "YN-9", candidateId: "c-opus", harness: "claude", model: "opus", policyVersion: 7, mode: "required",
  reason: "The export format is a design decision.", expiresAt: new Date(expiresAt).toISOString(),
});
/** As Core sends it: its question names the model and the mode (Core refuses one that doesn't). */
const section = (designation) => ({
  key: "yn-9/model", kind: "ask", title: "A model for YN-9", version: 3,
  owner: { agentId: "lead", name: "Dev Lead", state: "active" },
  updatedAt: new Date().toISOString(), updatedTurnId: null, attachments: [], refs: {}, seen: null, history: false,
  body: { root: "body", elements: { body: { type: "BriefBody", props: {}, children: [] } } },
  ask: {
    question: "Give YN-9's executor opus, required? If it isn't available, nothing is dispatched.", state: "open",
    reply: { options: [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }] },
    designation,
  },
});
const wait = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function mount() {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://designation.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  const posts = [];
  const net = { lost: false };
  window.crypto.randomUUID ??= () => `id-${posts.length}-${Math.random().toString(16).slice(2)}`;
  window.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    posts.push({ url: String(url), method: init.method || "GET", body });
    // A reply lost on its way back: Core may have it; the page can't tell.
    if (net.lost) throw new window.TypeError("Failed to fetch");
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
  const radios = () => Object.fromEntries([...document.querySelectorAll(".home-ask-decision input[type=radio]")].map((input) => [input.value, input]));
  const decide = () => document.querySelector(".home-ask-decision .home-ask-actions .primary-button");
  const button = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
  const sent = () => posts.filter((post) => post.method === "POST");
  // The page's own clock, moved on as a tab left open would find it; timers are as they were.
  const realNow = window.Date.now;
  const later = (ms) => { window.Date.now = () => realNow.call(window.Date) + ms; };
  return { window, document, errors, posts, net, render, radios, decide, button, sent, later, close: () => window.close() };
}

test("an approve picked while the page stays open past its time isn't sent: it is taken back and said so", async (t) => {
  const page = mount();
  t.after(page.close);
  page.render(section(proposal(Date.now() + 400)));
  assert.equal(page.radios().approve.disabled, false, "in time, approve can be chosen");
  page.radios().approve.click();
  await wait();
  assert.equal(page.decide().disabled, false, "and sent");
  assert.equal(page.document.querySelector(".home-designation-lapsed"), null);
  // Nothing re-renders the page from outside: only the time running out does.
  await wait(700);
  assert.equal(page.document.querySelector(".home-designation").dataset.expired, "true", "the proposal says its time is up");
  assert.match(page.document.querySelector('[data-fact="until"] dd').textContent, /\(expired\)$/);
  const { approve, decline } = page.radios();
  assert.equal(approve.disabled, true, "approve can't be chosen any more");
  assert.equal(approve.checked, false, "the approve picked is no longer the choice");
  assert.equal(page.decide().disabled, true, "nothing to send");
  assert.match(page.document.querySelector(".home-designation-lapsed").textContent,
    /^Its time ran out while it was open here: your approval wasn't sent, and can't be now\./);
  page.decide().click();
  await wait();
  assert.deepEqual(page.sent(), [], "no approve goes");
  // Decline still goes, with the user's words.
  assert.equal(decline.disabled, false);
  decline.click();
  await wait();
  setComposerText(page.document.querySelector(".home-ask-words [data-composer-input]"), "Not after all.");
  await wait();
  assert.equal(page.decide().disabled, false);
  page.decide().click();
  await wait();
  assert.equal(page.sent().length, 1, JSON.stringify(page.posts));
  assert.equal(page.sent()[0].body.choice, "decline");
  assert.equal(page.sent()[0].body.text, "Not after all.");
  assert.deepEqual(page.errors, []);
});

test("the send reads the clock itself: a page whose timer hasn't fired sends no expired approve", async (t) => {
  const page = mount();
  t.after(page.close);
  page.render(section(proposal(Date.now() + 20 * HOUR)));
  page.radios().approve.click();
  await wait();
  assert.equal(page.decide().disabled, false);
  // Past its time, as a sleeping tab wakes: the page still shows approve chosen and its button on.
  page.later(21 * HOUR);
  page.decide().click();
  await wait();
  assert.deepEqual(page.sent(), [], "the approve isn't sent");
  assert.equal(page.radios().approve.disabled, true, "and the page says why at once");
  assert.equal(page.decide().disabled, true);
  assert.match(page.document.querySelector(".home-designation-lapsed").textContent, /your approval wasn't sent/);
  // A note (“Wait, what?”) still goes: only its words, never the pick.
  page.button("Wait, what?").click();
  await wait();
  setComposerText(page.document.querySelector(".home-ask-note [data-composer-input]"), "Can you propose it again?");
  await wait();
  const send = page.document.querySelector(".home-ask-note .home-ask-actions .primary-button");
  assert.equal(send.textContent.trim(), "Send to Agent");
  assert.equal(send.disabled, false, "the note can be sent");
  send.click();
  await wait();
  assert.equal(page.sent().length, 1, JSON.stringify(page.posts));
  assert.equal(page.sent()[0].body.intent, "note");
  assert.equal(page.sent()[0].body.choice, undefined);
  assert.deepEqual(page.errors, []);
});

test("a reply that already went, unconfirmed, is sent again as it was, its own client id, after the time too", async (t) => {
  const page = mount();
  t.after(page.close);
  page.render(section(proposal(Date.now() + 20 * HOUR)));
  page.radios().approve.click();
  await wait();
  page.net.lost = true;
  page.decide().click();
  await wait(60);
  assert.equal(page.sent().length, 1);
  const first = page.sent()[0].body;
  assert.equal(first.choice, "approve");
  const retry = page.button("Retry previous reply");
  assert.ok(retry, "the reply that may have gone can be retried");
  // Its time is up meanwhile: the retry is the same reply, never a new approval, so it isn't held back here.
  page.later(21 * HOUR);
  page.net.lost = false;
  retry.click();
  await wait(60);
  assert.equal(page.sent().length, 2, JSON.stringify(page.posts));
  const again = page.sent()[1].body;
  assert.equal(again.clientMessageId, first.clientMessageId, "the same client id: Core answers once");
  assert.equal(again.choice, "approve");
  assert.equal(again.askVersion, first.askVersion);
  assert.deepEqual(page.errors, []);
});
