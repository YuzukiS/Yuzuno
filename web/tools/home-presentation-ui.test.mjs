import "./jsdom-guard.mjs";
// T-175: Settings → Home. The user's presentation preference for this
// Workspace: what Core keeps is shown with exactly what Agents receive; a
// change is sent only when saved; Restore default clears it. R-134: beside
// it, the user's brief chat replies switch. Core is a fetch stub here.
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
const fixture = await mkdtemp(path.join(cache, "home-presentation-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {HomePresentationSettings} from ${JSON.stringify(path.join(root, "src/HomePresentationSettings.tsx"))};
const root = createRoot(document.getElementById('root'));
window.renderSettings = props => root.render(<HomePresentationSettings {...props}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    plugins: [react()],
    build: { write: false, lib: { entry, name: "HomePresentationUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

function mount(handler, lang = "en") {
  const calls = [];
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e.message));
  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://isolated.test/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  dom.window.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method || "GET", body });
    const result = await handler(url, body);
    return { ok: true, status: 200, json: async () => structuredClone(result), text: async () => JSON.stringify(result) };
  };
  dom.window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  dom.window.eval(bundle);
  return { window: dom.window, doc: dom.window.document, calls, errors, close: () => dom.window.close() };
}
const button = (p, text) => [...p.doc.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
async function waitFor(f) {
  for (let i = 0; i < 100; i++) {
    if (f()) return;
    await tick();
  }
  assert.fail("Expected UI state did not appear");
}
function type(p, element, value) {
  const proto = element.tagName === "TEXTAREA" ? p.window.HTMLTextAreaElement.prototype : p.window.HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
  element.dispatchEvent(new p.window.Event(element.tagName === "TEXTAREA" ? "input" : "change", { bubbles: true }));
}

/** Core's answer for what it keeps, with the text it gives Agents. */
function core(style, note) {
  if (style === "default" && !note) return { style, note: "", updatedAt: null, scope: "workspace", agentText: null };
  const visual = style === "visual" ? " lead with a visual summary." : "";
  return {
    style, note, updatedAt: "2026-10-22T17:00:00Z", scope: "workspace",
    agentText: `The user's Home presentation preference:${visual}${note ? ` In the user's words: "${note}"` : ""} It shapes presentation only.`,
  };
}

test("the saved preference shows with what Agents receive, and only a saved change is sent", async () => {
  let kept = core("default", "");
  const p = mount((url, body) => {
    assert.equal(url, "/api/home/presentation");
    if (body) kept = core(body.style, body.note.trim().split(/\s+/).join(" "));
    return kept;
  });
  try {
    p.window.renderSettings({ active: true });
    await waitFor(() => p.doc.querySelector('[aria-label="Home presentation"]'));
    const text = () => p.doc.body.textContent;
    assert.ok(text().includes("Saved in this Workspace, so every device that opens it uses the same choice."));
    assert.ok(text().includes("Nothing: Agents follow the general rule."));
    assert.equal(button(p, "Restore default"), undefined, "nothing to restore");
    assert.equal(button(p, "Save Home preference"), undefined, "nothing changed");

    type(p, p.doc.querySelector('[aria-label="Home presentation"]'), "visual");
    type(p, p.doc.querySelector('[aria-label="Your note for Agents"]'), "  Charts   first ");
    await waitFor(() => button(p, "Save Home preference"));
    assert.ok(text().includes("Nothing: Agents follow the general rule."), "not sent yet");
    assert.equal(p.calls.filter((c) => c.method === "PUT").length, 0);
    button(p, "Save Home preference").click();
    await waitFor(() => text().includes('In the user\'s words: "Charts first"'));
    assert.deepEqual(p.calls.filter((c) => c.method === "PUT").map((c) => c.body), [{ style: "visual", note: "  Charts   first " }]);
    assert.ok(p.doc.querySelector(".settings-current").textContent.includes("Visual first · with your note"));
    assert.equal(button(p, "Save Home preference"), undefined, "saved: nothing left to save");

    button(p, "Restore default").click();
    await waitFor(() => text().includes("Nothing: Agents follow the general rule."));
    assert.deepEqual(p.calls.filter((c) => c.method === "PUT").at(-1).body, { style: "default", note: "" });
    assert.equal(p.doc.querySelector('[aria-label="Home presentation"]').value, "default");
    assert.equal(p.doc.querySelector('[aria-label="Your note for Agents"]').value, "");
    assert.equal(button(p, "Restore default"), undefined);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("a refused save keeps the draft and says why", async () => {
  const p = mount(() => core("default", ""));
  const refusal = JSON.stringify({ error: "invalid_input: the note has 301 characters; the limit is 300" });
  p.window.fetch = ((orig) => async (url, init = {}) =>
    init.method === "PUT" ? { ok: false, status: 400, text: async () => refusal } : orig(url, init))(p.window.fetch);
  try {
    p.window.renderSettings({ active: true });
    await waitFor(() => p.doc.querySelector('[aria-label="Home presentation"]'));
    type(p, p.doc.querySelector('[aria-label="Home presentation"]'), "visual");
    await waitFor(() => button(p, "Save Home preference"));
    button(p, "Save Home preference").click();
    await waitFor(() => p.doc.querySelector('[role="alert"]'));
    assert.match(p.doc.querySelector('[role="alert"]').textContent, /the limit is 300/);
    assert.equal(p.doc.querySelector('[aria-label="Home presentation"]').value, "visual", "the draft stays");
    assert.ok(p.doc.body.textContent.includes("Nothing: Agents follow the general rule."), "nothing changed for Agents");
  } finally {
    p.close();
  }
});

test("Restore default with unsaved changes asks first; Keep editing keeps them, and a restore leaves focus on the presentation (T-19 ST:SX-65)", async () => {
  let kept = core("visual", "Charts first");
  const p = mount((url, body) => {
    if (body) kept = core(body.style, body.note.trim().split(/\s+/).join(" "));
    return kept;
  });
  try {
    p.window.renderSettings({ active: true });
    await waitFor(() => button(p, "Restore default"));
    const note = p.doc.querySelector('[aria-label="Your note for Agents"]');
    const select = p.doc.querySelector('[aria-label="Home presentation"]');
    type(p, note, "Charts first, please");
    await waitFor(() => button(p, "Save Home preference"));
    const puts = () => p.calls.filter((c) => c.method === "PUT");
    button(p, "Restore default").click();
    await waitFor(() => p.doc.querySelector(".settings-confirm"));
    const confirm = p.doc.querySelector('.settings-confirm[role="group"][aria-label="Restore the Home default"]');
    assert.equal(!!confirm, true, "it asks below the actions");
    assert.match(confirm.textContent, /What you changed here and haven't saved is discarded\./);
    assert.equal(p.doc.activeElement === confirm, true, "the question has focus");
    assert.equal(puts().length, 0, "nothing is saved before it is confirmed");
    [...confirm.querySelectorAll("button")].find((b) => b.textContent.trim() === "Keep editing").click();
    await waitFor(() => !p.doc.querySelector(".settings-confirm"));
    assert.equal(note.value, "Charts first, please", "the unsaved note is kept");
    assert.equal(p.doc.activeElement === button(p, "Restore default"), true, "focus is back on Restore default");
    assert.equal(puts().length, 0);
    button(p, "Restore default").click();
    await waitFor(() => p.doc.querySelector(".settings-confirm"));
    [...p.doc.querySelector(".settings-confirm").querySelectorAll("button")].find((b) => b.textContent.trim() === "Restore default").click();
    await waitFor(() => p.doc.body.textContent.includes("Nothing: Agents follow the general rule."));
    assert.deepEqual(puts().map((c) => c.body), [{ style: "default", note: "" }]);
    await waitFor(() => p.doc.activeElement === select);
    assert.equal(p.doc.activeElement === select, true, "focus is on the presentation, as the actions go");
    // Saved again, with nothing unsaved: Restore default restores at once.
    type(p, select, "visual");
    await waitFor(() => button(p, "Save Home preference"));
    button(p, "Save Home preference").click();
    await waitFor(() => button(p, "Restore default") && !button(p, "Save Home preference"));
    button(p, "Restore default").click();
    await waitFor(() => puts().length === 3);
    assert.equal(!!p.doc.querySelector(".settings-confirm"), false, "nothing unsaved: it does not ask");
    assert.deepEqual(puts().at(-1).body, { style: "default", note: "" });
    await waitFor(() => p.doc.activeElement === select);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

/** A Core with brief chat replies (R-134): the preference, the switch and the reminder it gives while on. */
const REMINDER = "The user turned on brief chat replies for requests: keep your reply in the conversation to a short receipt.";
function coreBrief(style, note, briefChat) {
  const kept = core(style, note);
  return { ...kept, updatedAt: briefChat && !kept.updatedAt ? "2026-12-30T08:00:00Z" : kept.updatedAt, briefChat,
    briefChatText: briefChat ? REMINDER : null };
}
const brief = (p) => p.doc.querySelector('[role="switch"]');

test("R-134 brief chat replies: off unless turned on, saved with Save, kept by Restore default, shown as Agents read it", async () => {
  let kept = coreBrief("default", "", false);
  const handler = (url, body) => {
    assert.equal(url, "/api/home/presentation");
    if (body) kept = coreBrief(body.style, body.note.trim().split(/\s+/).filter(Boolean).join(" "), body.briefChat ?? kept.briefChat);
    return kept;
  };
  const p = mount(handler);
  const puts = () => p.calls.filter((c) => c.method === "PUT").map((c) => c.body);
  try {
    p.window.renderSettings({ active: true });
    await waitFor(() => brief(p));
    const text = () => p.doc.body.textContent;
    assert.equal(brief(p).getAttribute("aria-label"), "Brief chat replies for requests");
    assert.equal(brief(p).checked, false, "off");
    assert.ok(text().includes("Off unless you turn it on.") && text().includes("A reminder only: nothing is cut or hidden"));
    assert.ok(text().includes("Covers the front desk's replies and direct answers to requests, and a request's task when it delivers or ends."));
    assert.ok(!text().includes("While handling a request, Agents receive") && !text().includes(REMINDER));
    assert.deepEqual(puts(), [], "reading the page sets nothing");

    brief(p).click();
    await waitFor(() => button(p, "Save Home preference"));
    assert.deepEqual(puts(), [], "not sent before Save");
    button(p, "Save Home preference").click();
    await waitFor(() => text().includes(REMINDER));
    assert.deepEqual(puts(), [{ style: "default", note: "", briefChat: true }]);
    assert.ok(text().includes("While handling a request, Agents receive"));
    assert.equal(p.doc.querySelector(".settings-current").textContent, "Default · brief chat replies");
    assert.ok(text().includes("Nothing: Agents follow the general rule."), "the presentation preference is as it was");
    assert.equal(button(p, "Restore default"), undefined, "the switch is no presentation to restore");

    // Kept by Core: another device reads it on.
    const other = mount(handler);
    try {
      other.window.renderSettings({ active: true });
      await waitFor(() => brief(other));
      assert.equal(brief(other).checked, true);
    } finally {
      other.close();
    }

    type(p, p.doc.querySelector('[aria-label="Home presentation"]'), "visual");
    await waitFor(() => button(p, "Save Home preference"));
    button(p, "Save Home preference").click();
    await waitFor(() => button(p, "Restore default") && !button(p, "Save Home preference"));
    assert.deepEqual(puts().at(-1), { style: "visual", note: "", briefChat: true });
    button(p, "Restore default").click();
    await waitFor(() => puts().length === 3);
    assert.deepEqual(puts().at(-1), { style: "default", note: "" }, "Restore default sends the presentation only");
    await waitFor(() => p.doc.querySelector('[aria-label="Home presentation"]').value === "default");
    assert.equal(brief(p).checked, true, "and the switch stays as saved");
    assert.ok(text().includes(REMINDER));

    brief(p).click();
    await waitFor(() => button(p, "Save Home preference"));
    button(p, "Save Home preference").click();
    await waitFor(() => !text().includes(REMINDER));
    assert.deepEqual(puts().at(-1), { style: "default", note: "", briefChat: false });
    assert.equal(brief(p).checked, false);
    assert.equal(p.doc.querySelector(".settings-current").textContent, "Default");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("R-134 brief chat replies in Chinese, and not offered by a Core without them", async () => {
  const zh = mount(() => coreBrief("visual", "图表在前", true), "zh");
  try {
    zh.window.renderSettings({ active: true });
    await waitFor(() => brief(zh));
    const text = zh.doc.body.textContent;
    assert.equal(brief(zh).getAttribute("aria-label"), "精简请求会话回复");
    assert.equal(brief(zh).checked, true);
    assert.ok(text.includes("默认关闭，只有你能开启。") && text.includes("这只是提醒：不截断或隐藏任何内容"), text);
    assert.ok(text.includes("覆盖：前台对请求的回复和直接回答，以及请求的任务交付结果或结束时。"));
    assert.ok(text.includes("处理请求时 Agent 收到的内容（按原文显示）") && text.includes(REMINDER), "the reminder as Agents read it");
    assert.equal(zh.doc.querySelector(".settings-current").textContent, "视觉优先 · 附你的备注 · 精简请求会话回复");
    assert.deepEqual(zh.errors, []);
  } finally {
    zh.close();
  }
  const older = mount(() => core("visual", "Charts first"));
  try {
    older.window.renderSettings({ active: true });
    await waitFor(() => older.doc.querySelector('[aria-label="Home presentation"]'));
    assert.equal(brief(older), null, "no switch a Core can't keep");
    type(older, older.doc.querySelector('[aria-label="Home presentation"]'), "default");
    await waitFor(() => button(older, "Save Home preference"));
    button(older, "Save Home preference").click();
    await waitFor(() => older.calls.some((c) => c.method === "PUT"));
    assert.deepEqual(older.calls.find((c) => c.method === "PUT").body, { style: "default", note: "Charts first" }, "nothing new sent");
  } finally {
    older.close();
  }
});
