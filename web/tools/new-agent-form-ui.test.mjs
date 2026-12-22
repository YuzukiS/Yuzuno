// R-102 (YN-284): New agent opens on its form. A name is all it needs; the
// model, effort and permissions wait folded with their values said, and
// Continue a session is the fold's last row. Continuing moves focus to Back
// and starts on the form's harness, or the source chosen last; Back keeps
// the draft and the fold and gives focus back to the entry. An ordinary
// opening always starts on the form; /resume opens on the session's source.
// Fixture HTTP only; no Core.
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
const fixture = await mkdtemp(path.join(cache, "new-agent-form-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {RemoteCreateAgent} from ${JSON.stringify(path.join(root, "src/RemoteCreateAgent.tsx"))};
const root=createRoot(document.getElementById('root'));
window.renderCreate=(props)=>root.render(<RemoteCreateAgent {...props}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    plugins: [react()],
    build: { write: false, lib: { entry, name: "NewAgentFormUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
async function until(check, what, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const local = { id: "local", name: "Core host", kind: "local", defaultCwd: "/workspace" };
const defaults = {
  saved: {},
  builtIn: { harness: "codex", codexPermissionPreset: null, claudePermissionMode: "default" },
  effective: {
    harness: { value: "codex", source: "builtin" },
    codexPermissionPreset: { value: null, source: "builtin" },
    claudePermissionMode: { value: "default", source: "builtin" },
  },
};

function mount(machines = [local]) {
  const calls = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.fetch = async (url, init = {}) => {
    const body = init.body && JSON.parse(init.body);
    calls.push({ url, method: init.method || "GET", body });
    const answer = (status, value) => ({ ok: status < 400, status, json: async () => value, text: async () => JSON.stringify(value) });
    if (url.includes("/agent-defaults")) return answer(200, defaults);
    if (url.endsWith("/machines")) return answer(200, { machines });
    if (url.endsWith("/sign-in")) return answer(200, { launches: [], takesCode: true });
    // New agent's check of the machine by itself (YN-293): it finds what the stored one did.
    const checked = url.match(/\/machines\/([^/]+)\/auto-check$/)?.[1];
    if (checked) {
      const stored = machines.find((m) => m.id === checked)?.lastCheck;
      return stored ? answer(200, stored) : answer(502, { error: "no check in this fixture" });
    }
    if (url.includes("/claude/sessions?")) return answer(200, { sessions: [], next: null });
    if (url.endsWith("/models?harness=claude")) return answer(200, { models: [{ id: "sonnet", model: "sonnet", displayName: "Sonnet", supportsAutoMode: true }] });
    if (url.endsWith("/models")) return answer(200, { models: [{ id: "gpt", model: "gpt", displayName: "GPT" }] });
    if (url.endsWith("/agents") && init.method === "POST") return answer(200, { id: "new", ...body });
    return answer(200, {});
  };
  window.eval(bundle);
  const page = { window, document: window.document, calls, errors, created: [], closed: 0 };
  page.render = async (extra = {}) => {
    window.renderCreate({
      open: true, close() { page.closed += 1; }, defaultCwd: "/workspace", disabled: false,
      onCreated: (agent) => page.created.push(agent), ...extra,
    });
    await tick();
    await tick();
  };
  page.close = () => window.close();
  return page;
}
const q = (page, selector) => page.document.querySelector(selector);
const shown = (node) => !!node && !node.closest("[hidden]");
const group = (page, label) => page.document.querySelector(`[role="radiogroup"][aria-label="${label}"]`);
const picked = (page, label) => group(page, label)?.querySelector("input:checked")?.value;
async function pick(page, label, choice) {
  group(page, label).querySelector(`input[value="${choice}"]`).click();
  await tick();
}
const nameInput = (page) => [...page.document.querySelectorAll("label")].find((l) => l.textContent.trim().startsWith("Name"))?.querySelector("input");
async function typeName(page, text) {
  const node = nameInput(page);
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set.call(node, text);
  node.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  await tick();
}
const button = (page, text) => [...page.document.querySelectorAll("button")].find((b) => shown(b) && b.textContent.trim() === text);
const fold = (page) => q(page, ".create-advanced-toggle");
const entry = (page) => q(page, ".create-continue-entry");
const source = (page) => q(page, 'input[name="continue-source"]:checked')?.value;
async function click(node) {
  node.click();
  await tick();
}

test("New agent opens on its form: a name is all it needs, the rest folded with its values said and Continue a session last", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    assert.equal(q(page, '[role="tablist"]'), null, "no modes to choose between first");
    assert.equal(q(page, ".create-continue-head"), null);
    assert.ok(shown(nameInput(page)));
    assert.equal(fold(page).getAttribute("aria-expanded"), "false", "the fold starts closed");
    assert.equal(q(page, "#create-advanced-body").hidden, true);
    assert.match(q(page, ".create-advanced-values").textContent, /Harness default/, "its values are said while closed");
    const body = q(page, "#create-advanced-body");
    const rows = body.querySelectorAll("button, fieldset, label");
    assert.equal(rows[rows.length - 1], entry(page), "Continue a session is the fold's last row");
    assert.match(entry(page).textContent, /Continue a session.*From Claude Code or Codex/);
    assert.equal(button(page, "Create agent").disabled, true, "a name first");
    await typeName(page, "Mikan");
    assert.equal(button(page, "Create agent").disabled, false, "a name is all it needs");
    page.document.querySelector("form").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
    await until(() => page.created.length === 1, "the Agent is created");
    const sent = page.calls.find((c) => c.method === "POST" && c.url.endsWith("/agents")).body;
    assert.deepEqual([sent.name, sent.harness, sent.cwd], ["Mikan", "codex", "/workspace"]);
    for (const key of ["model", "effort", "permissionPreset", "permissionMode"]) assert.equal(key in sent, false, `${key} is the default's`);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("Continue a session moves focus to Back, starts on the form's harness, and Back keeps the draft and the fold", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    await click(fold(page));
    assert.equal(fold(page).getAttribute("aria-expanded"), "true");
    await click(entry(page));
    assert.ok(shown(q(page, ".create-continue-head")));
    assert.equal(source(page), "existing", "a Codex form continues a Codex session");
    assert.equal(page.document.activeElement, q(page, ".create-back"), "focus moves to Back");
    assert.equal(q(page, ".create-draft-kept"), null, "no draft to keep yet");
    assert.equal(shown(nameInput(page)), false, "the form waits hidden");

    // A source chosen is remembered over the form's harness.
    await click(q(page, 'input[name="continue-source"][value="claude"]'));
    assert.equal(source(page), "claude");
    await click(q(page, ".create-back"));
    assert.equal(q(page, ".create-continue-head"), null);
    assert.equal(page.document.activeElement, entry(page), "focus comes back to the entry");
    assert.equal(picked(page, "Harness"), "codex", "the form is as it was");
    await typeName(page, "Kaze");
    await click(entry(page));
    assert.equal(source(page), "claude", "the source chosen last");
    assert.equal(q(page, ".create-draft-kept").textContent, "Your draft “Kaze” is kept");
    assert.equal(page.document.activeElement, q(page, ".create-back"));

    await click(q(page, ".create-back"));
    assert.equal(nameInput(page).value, "Kaze", "the draft is kept");
    assert.equal(fold(page).getAttribute("aria-expanded"), "true", "the fold stays as it was");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a Claude Code form continues a Claude Code session when no source was chosen yet", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    await pick(page, "Harness", "claude");
    await click(fold(page));
    await click(entry(page));
    assert.equal(source(page), "claude");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("an ordinary opening starts on the form even after a session was continued; reopening closes the fold", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    await click(fold(page));
    await click(entry(page));
    assert.ok(q(page, ".create-continue-head"));
    await page.render({ open: false });
    await page.render();
    assert.equal(q(page, ".create-continue-head"), null, "the form, not the session's source");
    assert.ok(shown(nameInput(page)));
    assert.equal(fold(page).getAttribute("aria-expanded"), "false");
    await click(entry(page));
    assert.equal(source(page), "existing", "a new opening starts from the harness again");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("/resume opens on the session's source, and Back shows the form; /new names the Agent it was filled in from", async () => {
  const page = mount();
  try {
    await page.render({ initial: { nonce: 1, mode: "claude", harness: "claude" } });
    assert.ok(shown(q(page, ".create-continue-head")));
    assert.equal(source(page), "claude");
    await click(q(page, ".create-back"));
    assert.equal(q(page, ".create-continue-head"), null);
    assert.ok(shown(nameInput(page)));
    assert.equal(fold(page).getAttribute("aria-expanded"), "false");
    assert.equal(page.document.activeElement, nameInput(page), "the entry is folded away: focus goes to Name");
    assert.equal(picked(page, "Harness"), "claude", "the harness /resume asked for");
    await page.render({ open: false });

    await page.render({ initial: { nonce: 2, mode: "new", harness: "codex", cwd: "/srv/app", fromAgent: "Mori" } });
    assert.match(q(page, '[role="dialog"]').textContent, /Filled in from Mori: harness, machine, folder and project\./);
    assert.equal(q(page, ".create-continue-head"), null);
    assert.equal(q(page, ".create-folder-source").textContent, "Mori’s folder.", "the folder says where it came from");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

// YN-283 (Lead 15016): New agent on a contained machine before its first
// Claude start offers its sign-in at once, as the machine's page does, with
// no error under the check; a CLI kept from running there says why and
// offers none.
test("New agent offers a not-set-up contained machine's Claude sign-in at once; a CLI kept from running says why and offers none", async () => {
  const FOLDERS = "/home/lab/.yuzuno-lab 必须是当前用户独占的目录，且不能是符号链接";
  const lab = (id, claude) => ({ id, name: `Lab ${id}`, kind: "ssh", target: `lab-${id}`, codex: "codex", defaultCwd: "/home/lab", contained: true,
    lastCheck: { machineId: id, startedAt: new Date().toISOString(), checkedAt: new Date().toISOString(), durationMs: 40, reachable: true,
      host: { hostname: "lab-host", platform: "Linux", home: "/home/lab", user: "lab" },
      harnesses: [{ harness: "claude", supported: true, executable: "/home/lab/.local/bin/claude", ...claude }] } });
  const fresh = lab("fresh", { found: false, version: "2.1.337 (Claude Code)", signIn: { state: "notSetUp", folder: "/home/lab/.yuzuno-lab/claude-config" },
    error: "Claude Code is installed there, but Yuzuno's folders for its sessions on this machine are not set up yet. Signing in from this machine's page sets them up." });
  const folders = lab("folders", { found: false, error: FOLDERS });
  const page = mount([local, fresh, folders]);
  try {
    // The machine's status (YN-293): offered once this opening's own check confirmed it.
    const section = () => q(page, ".create-status");
    await page.render({ initial: { nonce: 1, mode: "new", harness: "claude", machineId: "fresh" } });
    await until(() => section()?.querySelector('[data-sign-in="open"]'), "the fresh machine's sign-in button");
    assert.equal(section().querySelector('[data-sign-in="open"]').textContent, "Sign in to Claude subscription");
    assert.match(section().textContent, /Yuzuno’s folders for it there aren’t set up yet\. Signing in sets them up\./);
    assert.equal(section().querySelector(".create-status-reason"), null, "no error under the check");
    await page.render({ initial: { nonce: 2, mode: "new", harness: "claude", machineId: "folders" } });
    await until(() => section()?.querySelector(".create-status-reason"), "the folders' reason");
    assert.equal(section().querySelector(".create-status-reason").textContent, FOLDERS);
    assert.match(section().textContent, /Claude Code isn’t usable on Lab folders:/);
    assert.equal(section().querySelector('[data-sign-in="open"]'), null);
    assert.deepEqual(page.calls.filter((c) => c.method !== "GET").map((c) => c.url),
      ["/api/machines/fresh/auto-check", "/api/machines/folders/auto-check"], "each machine checked once by itself, nothing else sent");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});
