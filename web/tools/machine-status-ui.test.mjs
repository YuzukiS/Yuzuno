// YN-293 (R-111): New agent's machine status. Opening the form and choosing
// a machine check it by itself (POST /auto-check), once per opening and
// machine as listed, never holding up the form or Create; Check again is the
// user's own check (POST /check). Late answers reach only the machine they
// are of, a machine changed or removed meanwhile drops them, and an older
// Core without /auto-check is never answered with /check. Sign-in is offered
// only on reliable evidence. An in-memory bundle with fixture HTTP: no Core,
// SSH, CLI or sign-in runs, and every machine here is made up.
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
const fixture = await mkdtemp(path.join(cache, "machine-status-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {RemoteCreateAgent} from ${JSON.stringify(path.join(root, "src/RemoteCreateAgent.tsx"))};
import {machineStatus, mergeCheck, mergeMachines, checkKey} from ${JSON.stringify(path.join(root, "src/machine-status.ts"))};
const root=createRoot(document.getElementById('root'));
Object.assign(window, {machineStatus, mergeCheck, mergeMachines, checkKey});
window.renderCreate=(props)=>root.render(<RemoteCreateAgent {...props}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    plugins: [react()],
    build: { write: false, lib: { entry, name: "MachineStatusUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await tick(10);
  }
}

const iso = (msBefore = 0) => new Date(Date.now() - msBefore).toISOString();
const codex = (account, extra = {}) => ({ harness: "codex", supported: true, found: true, version: "codex-cli 0.177.4",
  ...(account ? { account } : {}), ...extra });
const claude = (signIn, extra = {}) => ({ harness: "claude", supported: true, found: signIn?.state !== "signedOut",
  version: "2.1.337 (Claude Code)", ...(signIn ? { signIn } : {}), ...extra });
const checkOf = (machineId, harnesses, { ago = 60e3, host = `${machineId}-host`, ...extra } = {}) => ({
  machineId, startedAt: iso(ago + 1500), checkedAt: iso(ago), durationMs: 1500, reachable: true,
  host: { hostname: host, platform: "Linux", home: "/home/lab", user: "lab" }, harnesses, ...extra });
const OUT = { state: "signedOut" };
const PLUS = { state: "signedIn", method: "chatgpt", plan: "plus", week: { leftPct: 64, resetsAt: iso(-3 * 864e5) } };

const local = { id: "local", name: "Core host", kind: "local", defaultCwd: "/workspace" };
const lab = (id, extra = {}) => ({ id, name: `Lab ${id}`, kind: "ssh", target: `lab-${id}`, codex: "codex", defaultCwd: "/home/lab", ...extra });
const defaults = {
  saved: {},
  builtIn: { harness: "codex", codexPermissionPreset: null, claudePermissionMode: "default" },
  effective: {
    harness: { value: "codex", source: "builtin" },
    codexPermissionPreset: { value: null, source: "builtin" },
    claudePermissionMode: { value: "default", source: "builtin" },
  },
};

/**
 * New agent in jsdom. `page.machines` is what GET /machines answers now;
 * `handle(url, method, body)` answers a request first (a value, a promise,
 * or `{__status, ...}` for an HTTP error), else the fixture's defaults.
 * `page.hold(name)` gives a promise the handler returns, let go later with
 * `page.let(name, value)`.
 */
function mount({ machines = [local], handle, language } = {}) {
  const calls = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  const held = new Map();
  const page = { window, document: window.document, calls, errors, machines, created: [] };
  page.hold = (name) => new Promise((resolve) => held.set(name, resolve));
  page.held = (name) => held.has(name);
  page.let = async (name, value) => {
    const resolve = held.get(name);
    assert.ok(resolve, `${name} is held`);
    held.delete(name);
    resolve(value);
    await tick();
    await tick();
  };
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body && JSON.parse(init.body);
    const route = url.replace(/^.*\/api/, "");
    calls.push({ url: route, method, body });
    let value = await handle?.(route, method, body);
    if (value === undefined) {
      if (route.startsWith("/agent-defaults")) value = defaults;
      else if (route === "/machines") value = { machines: page.machines };
      else if (route.endsWith("/sign-in")) value = { launches: [], takesCode: true };
      else if (route.startsWith("/models")) value = { models: [{ id: "gpt", model: "gpt", displayName: "GPT" }] };
      else if (route === "/agents" && method === "POST") value = { id: "new", ...body };
      else value = {};
    }
    const status = value?.__status ?? 200;
    const text = JSON.stringify({ ...value, __status: undefined });
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => JSON.parse(text), text: async () => text };
  };
  window.eval(bundle);
  page.render = async (extra = {}) => {
    window.renderCreate({
      open: true, close() {}, defaultCwd: "/workspace", disabled: false,
      onCreated: (agent) => page.created.push(agent), ...extra,
    });
    await tick();
    await tick();
  };
  page.close = () => window.close();
  return page;
}

const q = (page, selector) => page.document.querySelector(selector);
const status = (page) => q(page, ".create-status");
const lines = (page) => status(page)?.querySelector(".create-status-lines")?.textContent ?? "";
const signIn = (page) => status(page)?.querySelector('[data-sign-in="open"]') ?? null;
const recheck = (page) => status(page)?.querySelector(".create-status-recheck");
const posts = (page, kind) => page.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${kind}`)).map((c) => c.url);
const group = (page, label) => page.document.querySelector(`[role="radiogroup"][aria-label="${label}"]`);
async function pick(page, label, choice) {
  group(page, label).querySelector(`input[value="${choice}"]`).click();
  await tick();
  await tick();
}
const nameInput = (page) => [...page.document.querySelectorAll("label")].find((l) => l.textContent.trim().startsWith("Name"))?.querySelector("input");
async function typeName(page, text) {
  const node = nameInput(page);
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set.call(node, text);
  node.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  await tick();
}
const createButton = (page) => [...page.document.querySelectorAll("button")].find((b) => b.type === "submit");
async function details(page) {
  const toggle = status(page).querySelector(".create-status-more");
  if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  await tick();
  return Object.fromEntries([...status(page).querySelectorAll(".create-status-facts > div")]
    .map((row) => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]));
}

test("opening New agent checks the chosen machine once by itself; typing, Enter and Create don't wait for it", async () => {
  const page = mount({ handle: (url) => (url === "/machines/local/auto-check" ? page.hold("auto") : undefined) });
  try {
    await page.render();
    await until(() => page.held("auto"), "the check asked");
    assert.deepEqual(posts(page, "auto-check"), ["/machines/local/auto-check"]);
    assert.deepEqual(posts(page, "check"), [], "opening never makes the user's own check");
    assert.equal(status(page).dataset.status, "first");
    assert.match(lines(page), /Reaching Core host and reading Codex’s sign-in\. Keep filling in the form; Create doesn’t wait for it\./);
    // One spinner, beside "Checking…"; the mark before the title is its still dot.
    assert.equal(status(page).querySelectorAll(".spin").length, 1, "one spinner for the first check");
    assert.ok(status(page).querySelector(".create-status-time.checking .spin"), "it turns beside Checking");
    assert.ok(status(page).querySelector(".create-status-mark .create-status-dot"));
    assert.equal(recheck(page).disabled, true, "nothing to start beside the running check");
    assert.equal(signIn(page), null);

    // Another render of the same machine (as an event's refresh would make) asks nothing.
    await page.render();
    await typeName(page, "Mikan");
    assert.equal(createButton(page).disabled, false, "Create is open while the check runs");
    // Enter in the form: its implicit submission.
    q(page, "form").requestSubmit();
    await until(() => page.created.length === 1, "created with Enter");
    await page.render({ open: false });
    await page.render();
    await typeName(page, "Yuzu");
    createButton(page).click();
    await until(() => page.created.length === 2, "created with a click");
    assert.equal(posts(page, "agents").length, 2);
    // The first check still runs: the opening after it waits for it, and asks for none of its own.
    assert.deepEqual(posts(page, "auto-check"), ["/machines/local/auto-check"]);
    await page.let("auto", checkOf("local", [codex(PLUS)]));
    await until(() => status(page).dataset.status === "chatgpt", "the answer");
    assert.equal(status(page).dataset.tone, "ok");
    assert.match(lines(page), /Signed in with ChatGPT · Plus · 64% of the week left/);
    assert.match(status(page).querySelector(".create-status-time").textContent, /Checked (just now|1 min ago)/);
    await page.render();
    await tick(60);
    assert.deepEqual(posts(page, "auto-check"), ["/machines/local/auto-check"], "its own answer starts no other check");
    assert.deepEqual(posts(page, "check"), []);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("A, B, then A again checks twice; A's late answer changes only A", async () => {
  const A = lab("ma");
  const B = lab("mb");
  const page = mount({
    machines: [local, A, B],
    handle: (url) => {
      const id = url.match(/^\/machines\/(m[ab])\/auto-check$/)?.[1];
      return id ? page.hold(id) : url === "/machines/local/auto-check" ? checkOf("local", [codex(PLUS)]) : undefined;
    },
  });
  try {
    await page.render({ initial: { nonce: 1, mode: "new", machineId: "ma" } });
    await until(() => page.held("ma"), "A's check asked");
    await pick(page, "Where to work", "mb");
    await until(() => page.held("mb"), "B's check asked");
    assert.equal(status(page).dataset.status, "first");
    assert.match(lines(page), /Reaching Lab mb/);
    await page.let("ma", checkOf("ma", [codex(OUT)], { ago: 0, host: "host-of-a" }));
    assert.equal(status(page).dataset.status, "first", "B still waits for its own check");
    assert.doesNotMatch(status(page).textContent, /host-of-a|isn’t signed in/);
    await pick(page, "Where to work", "ma");
    assert.equal(status(page).dataset.status, "out", "A shows its own answer");
    assert.ok(signIn(page), "A's fresh, confirmed signed-out check offers its sign-in");
    assert.match(lines(page), /Codex isn’t signed in \(Lab ma, at this check\)\./);
    assert.deepEqual(posts(page, "auto-check"), ["/machines/ma/auto-check", "/machines/mb/auto-check"]);
    await page.let("mb", checkOf("mb", [codex(PLUS)], { ago: 0 }));
    assert.equal(status(page).dataset.status, "out", "B's answer is B's");
    await pick(page, "Where to work", "mb");
    assert.equal(status(page).dataset.status, "chatgpt");
    assert.deepEqual(posts(page, "auto-check"), ["/machines/ma/auto-check", "/machines/mb/auto-check"], "each machine once this opening");
    assert.deepEqual(posts(page, "check"), []);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a machine changed while its check ran drops the old answer and checks the new one once; changed or removed is no error", async () => {
  const before = lab("mc");
  let round = 0;
  const page = mount({
    machines: [local, before],
    handle: (url) => (url === "/machines/mc/auto-check" ? page.hold(`mc${++round}`) : url === "/machines/local/auto-check" ? checkOf("local", [codex(PLUS)]) : undefined),
  });
  try {
    await page.render({ initial: { nonce: 1, mode: "new", machineId: "mc" } });
    await until(() => page.held("mc1"), "the first check asked");
    // Closed and opened again after the machine's SSH destination was changed elsewhere.
    await page.render({ open: false });
    page.machines = [local, { ...before, target: "lab-mc-new" }];
    await page.render({ initial: { nonce: 2, mode: "new", machineId: "mc" } });
    await until(() => page.held("mc2"), "the new destination checked");
    await page.let("mc1", checkOf("mc", [codex(OUT)], { ago: 0, host: "old-destination" }));
    assert.equal(status(page).dataset.status, "first", "the old destination's answer is dropped");
    assert.doesNotMatch(status(page).textContent, /old-destination/);
    await page.let("mc2", checkOf("mc", [codex(PLUS)], { ago: 0, host: "new-destination" }));
    assert.equal(status(page).dataset.status, "chatgpt");
    assert.deepEqual(posts(page, "auto-check"), ["/machines/mc/auto-check", "/machines/mc/auto-check"]);

    // Core refuses an answer for a machine changed meanwhile: nothing said, the list read again, the new one checked once.
    const reads = () => page.calls.filter((c) => c.method === "GET" && c.url === "/machines").length;
    await page.render({ open: false });
    await page.render({ initial: { nonce: 3, mode: "new", machineId: "mc" } });
    await until(() => page.held("mc3"), "checked in this opening");
    const read = reads();
    page.machines = [local, { ...before, target: "lab-mc-third" }];
    await page.let("mc3", { __status: 400, error: "The machine changed while it was checked", code: "machine_changed" });
    await until(() => reads() === read + 1, "the list read again");
    await until(() => page.held("mc4"), "the changed machine checked");
    assert.equal(status(page).querySelector(".create-status-error"), null, "a refusal for a changed machine is no error");
    assert.doesNotMatch(status(page).textContent, /changed while/);
    await page.let("mc4", { __status: 400, error: "The machine was removed", code: "machine_removed" });
    assert.doesNotMatch(page.document.body.textContent, /was removed/, "nor for a removed one");
    await tick(60);
    assert.equal(posts(page, "auto-check").filter((u) => u.includes("/mc/")).length, 4, "no check made again for the same machine");
    assert.deepEqual(posts(page, "check"), []);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("an older Core without /auto-check: no /check by itself, the stored result shown without a sign-in; Check again checks", async () => {
  for (const code of [404, 405]) {
    const stored = checkOf("ml", [codex(OUT)], { ago: 5 * 60e3 });
    const page = mount({
      machines: [local, lab("ml", { lastCheck: stored })],
      handle: (url) => url.endsWith("/auto-check") ? { __status: code, error: "Not Found" }
        : url === "/machines/ml/check" ? checkOf("ml", [codex(OUT)], { ago: 0 }) : undefined,
    });
    try {
      await page.render({ initial: { nonce: 1, mode: "new", machineId: "ml" } });
      await until(() => status(page)?.querySelector(".create-status-error"), `${code}: said`);
      assert.match(status(page).querySelector(".create-status-error").textContent, /This Core doesn’t check machines by itself; above is the last check\. Check again to check now\./);
      assert.match(lines(page), /The last check \(5 min ago\) found Codex signed out; this one couldn’t confirm it: check again first\./);
      assert.equal(signIn(page), null, "no sign-in on a check this opening couldn't confirm");
      await tick(60);
      assert.deepEqual(posts(page, "check"), [], `${code} is never answered with /check`);
      assert.equal(recheck(page).disabled, false);
      recheck(page).click();
      await until(() => status(page).dataset.status === "out", "the user's own check answered");
      assert.deepEqual(posts(page, "check"), ["/machines/ml/check"]);
      assert.ok(signIn(page), "now confirmed: signed out, under an hour old");
      assert.match((await details(page)).Check, /checked by you$/);
      assert.equal(status(page).querySelector(".create-status-error"), null);
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  }
});

test("Check again on the Core host and an SSH machine is the user's own /check; a request that fails says why and offers no sign-in", async () => {
  const page = mount({
    machines: [{ ...local, lastCheck: checkOf("local", [codex(OUT)], { ago: 2 * 60e3 }) }, lab("ms")],
    handle: (url) => url === "/machines/local/auto-check" ? checkOf("local", [codex(OUT)], { ago: 0 })
      : url === "/machines/ms/auto-check" ? checkOf("ms", [codex(PLUS)], { ago: 0 })
        : url === "/machines/local/check" ? { __status: 502, error: "Core couldn’t start the check" }
          : url === "/machines/ms/check" ? page.hold("ms") : undefined,
  });
  try {
    await page.render();
    await until(() => status(page).dataset.status === "out", "the Core host checked");
    assert.ok(signIn(page));
    assert.match((await details(page)).Check, /checked on opening or switching$/);
    recheck(page).click();
    await until(() => status(page).querySelector(".create-status-error"), "the failed request said");
    assert.match(status(page).querySelector(".create-status-error").textContent, /This check couldn’t run: Core couldn’t start the check\. Above is the last result\./);
    assert.equal(status(page).dataset.status, "outUnconfirmed");
    assert.equal(signIn(page), null, "a failed request offers no sign-in, even after a fresh signed-out check");
    await pick(page, "Where to work", "ms");
    await until(() => status(page).dataset.status === "chatgpt", "the SSH machine checked");
    recheck(page).click();
    await until(() => page.held("ms"), "its own check asked");
    assert.equal(status(page).dataset.checking, "true", "the result before it stays, dimmed");
    assert.match(status(page).querySelector(".create-status-side").textContent, /Checking…/);
    assert.equal(recheck(page).disabled, true);
    recheck(page).click();
    await page.let("ms", checkOf("ms", [codex(PLUS)], { ago: 0 }));
    assert.deepEqual(posts(page, "check"), ["/machines/local/check", "/machines/ms/check"], "one click, one check");
    assert.equal(status(page).dataset.checking, undefined);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a sign-in already running shows its controls whatever the check says", async () => {
  const launch = { id: "c1", machineId: "mg", harness: "codex", phase: "waiting", startedAt: iso(), deadline: iso(-900e3) };
  const page = mount({
    machines: [local, lab("mg", { lastCheck: checkOf("mg", [codex(OUT)], { ago: 3 * 3600e3 }) })],
    handle: (url, method) => url === "/machines/mg/sign-in" && method === "GET" ? { launches: [launch], takesCode: true }
      : url === "/machines/mg/auto-check" ? page.hold("mg") : undefined,
  });
  try {
    await page.render({ initial: { nonce: 1, mode: "new", machineId: "mg" } });
    await until(() => status(page)?.querySelector('[data-sign-in="going"]'), "the running sign-in");
    assert.equal(signIn(page), null);
    assert.ok([...status(page).querySelectorAll('[data-sign-in="going"] button')].some((b) => b.textContent === "View"));
    await page.let("mg", { __status: 502, error: "ssh: timed out" });
    assert.ok(status(page).querySelector('[data-sign-in="going"]'), "a failed check hides no running sign-in");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a stale, unknown, unread or unreachable check says what it is, with Check again and no sign-in, in English and Chinese", async () => {
  const cases = {
    stale: { harnesses: [codex(OUT)], ago: 3 * 3600e3 },
    unknown: { harnesses: [codex({ state: "unknown", detail: "machineUnreachable" })] },
    unread: { harnesses: [codex()] },
    unreachable: { harnesses: [], reachable: false, error: "ssh: connect to host lab-mu port 22: Connection timed out" },
    missing: { harnesses: [codex(null, { found: false, error: "codex: command not found" })] },
  };
  const expected = {
    en: {
      stale: [/A check from 3 h ago found Codex signed out; that may be out of date: check again first\./, "May be out of date"],
      unknown: [/Couldn’t tell whether Codex is signed in: .*That doesn’t mean it isn’t/],
      unread: [/This check didn’t read Codex’s sign-in; check again to read it\./],
      unreachable: [/Couldn’t reach Lab mu; its tools and sign-in are known once it is reached\.ssh: connect to host lab-mu/],
      missing: [/Codex isn’t usable on Lab mu:codex: command not found/],
    },
    "zh-Hans": {
      stale: [/3 小时前的检查显示 Codex 未登录，可能已过时；先重新检查。/, "可能已过时"],
      unknown: [/读不到 Codex 是否已登录：.*这不代表未登录/],
      unread: [/这次检查没有读取 Codex 的登录；重新检查即可读取。/],
      unreachable: [/连不上 Lab mu，连上后才知道工具和登录。ssh: connect to host lab-mu/],
      missing: [/Lab mu 上的 Codex 不可用：codex: command not found/],
    },
  };
  for (const language of ["en", "zh-Hans"]) {
    for (const [name, { harnesses, ago, ...extra }] of Object.entries(cases)) {
      const stored = checkOf("mu", harnesses, { ago: ago ?? 60e3, ...extra });
      // The check this opening makes finds what the one before it did.
      const page = mount({
        language,
        machines: [local, lab("mu", { lastCheck: stored })],
        handle: (url) => (url === "/machines/mu/auto-check" ? { ...stored } : undefined),
      });
      try {
        await page.render({ initial: { nonce: 1, mode: "new", machineId: "mu" } });
        await until(() => posts(page, "auto-check").length === 1 && status(page)?.dataset.checking === undefined, `${name} checked`);
        await tick();
        const [line, chip] = expected[language][name];
        assert.match(lines(page), line, `${language} ${name}`);
        if (chip) assert.equal(status(page).querySelector(".create-status-stale").textContent, chip);
        assert.equal(signIn(page), null, `${language} ${name}: no sign-in`);
        assert.equal(recheck(page).textContent, language === "en" ? "Check again" : "重新检查");
        assert.equal(recheck(page).disabled, false);
        assert.equal(status(page).dataset.tone, name === "unreachable" || name === "missing" ? "fail" : name === "stale" || name === "unread" || name === "unknown" ? "muted" : "warn");
        assert.deepEqual(page.errors, []);
      } finally {
        page.close();
      }
    }
  }
});

test("New agent's status in Chinese: the first check, a signed-out Codex with its sign-in, and the details", async () => {
  const page = mount({
    language: "zh-Hans",
    machines: [local, lab("mz")],
    handle: (url) => (url === "/machines/mz/auto-check" ? page.hold("mz") : undefined),
  });
  try {
    await page.render({ initial: { nonce: 1, mode: "new", machineId: "mz" } });
    await until(() => page.held("mz"), "checked");
    assert.match(lines(page), /^正在连接 Lab mz 并读取 Codex 的登录。可以继续填写，创建不用等它。$/);
    assert.match(status(page).querySelector(".create-status-side").textContent, /正在检查…/);
    await page.let("mz", checkOf("mz", [codex(OUT), claude({ state: "signedIn", method: "claude.ai" })], { ago: 0 }));
    assert.equal(status(page).dataset.status, "out");
    assert.match(lines(page), /^Codex 未登录（Lab mz，本次检查）。$/);
    assert.equal(signIn(page).textContent, "用 ChatGPT 登录 Codex");
    assert.equal(status(page).querySelector(".create-status-time").textContent, "刚刚检查");
    const shown = await details(page);
    assert.deepEqual(Object.keys(shown), ["连接", "检查", "工具", "账号", "额度"]);
    assert.match(shown["连接"], /^mz-host · Linux · 经 lab-mz$/);
    assert.match(shown["检查"], /用时 1\.5 秒 · 打开或切换时自动检查$/);
    assert.match(shown["工具"], /^codex-cli 0\.177\.4这台机器上还有已找到 Claude Code · 2\.1\.337/);
    assert.equal(shown["账号"], "未登录");
    assert.equal(status(page).querySelector(".create-status-more").textContent, "收起详情");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("Claude Code: signed out or a Turn's failed sign-in since offers it once confirmed; a failed request offers none", async () => {
  const mk = (claudeAuth) => lab("mk", { lastCheck: checkOf("mk", [claude({ state: "signedOut", folder: "/home/lab/.claude" })]), claudeAuth });
  const turnFailed = { scope: "login", plan: null, quota: null, others: [],
    failure: { at: iso(30e3), agentId: "a1", agentName: "Mori", turnId: "t1", message: "Not logged in · Please run /login" } };
  for (const [name, machine, answer, offered] of [
    ["signed out", mk(null), (m) => ({ ...m.lastCheck }), true],
    ["a Turn failed since", lab("mk", { lastCheck: checkOf("mk", [claude({ state: "signedIn", method: "claude.ai" })], { ago: 120e3 }),
      claudeAuth: turnFailed }), (m) => ({ ...m.lastCheck }), true],
    ["a failed request", mk(null), () => ({ __status: 502, error: "ssh: timed out" }), false],
  ]) {
    const page = mount({
      machines: [local, machine],
      handle: (url) => (url === "/machines/mk/auto-check" ? answer(machine) : undefined),
    });
    try {
      await page.render({ initial: { nonce: 1, mode: "new", machineId: "mk", harness: "claude" } });
      await until(() => posts(page, "auto-check").length === 1 && status(page)?.dataset.checking === undefined, `${name}: checked`);
      await tick();
      assert.equal(!!signIn(page), offered, name);
      if (offered) assert.equal(signIn(page).textContent, "Sign in to Claude subscription");
      assert.equal(status(page).querySelector(".create-status-title").textContent, "Claude Code · Lab mk");
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  }
});

test("an older list of machines keeps a newer check; a check found for the machine as listed before is its own", () => {
  const w = mount();
  try {
    const m = lab("mm");
    const older = checkOf("mm", [codex(OUT)], { ago: 600e3 });
    const newer = checkOf("mm", [codex(PLUS)], { ago: 0 });
    const [kept] = w.window.mergeMachines([{ ...m, lastCheck: newer }], [{ ...m, lastCheck: older }]);
    assert.equal(kept.lastCheck.startedAt, newer.startedAt, "the list read before the answer doesn't take it back");
    const [read] = w.window.mergeMachines([{ ...m, lastCheck: older }], [{ ...m, lastCheck: newer }]);
    assert.equal(read.lastCheck.startedAt, newer.startedAt);
    const [moved] = w.window.mergeMachines([{ ...m, lastCheck: newer }], [{ ...m, target: "elsewhere", lastCheck: older }]);
    assert.equal(moved.lastCheck.startedAt, older.startedAt, "a machine changed since is not the one checked");
    // At the same start, the answer that came later.
    const same = { ...newer, checkedAt: iso(-1) };
    assert.equal(w.window.mergeCheck(newer, same), same);
    assert.equal(w.window.mergeCheck(newer, older), newer);
    assert.equal(w.window.mergeCheck(null, older), older);
    assert.notEqual(w.window.checkKey(m), w.window.checkKey({ ...m, contained: true }));
    assert.notEqual(w.window.checkKey(m), w.window.checkKey({ ...m, defaultCwd: "/srv" }));
    assert.notEqual(w.window.checkKey(m), w.window.checkKey({ ...m, codex: "/opt/codex" }));
    assert.equal(w.window.checkKey(m), w.window.checkKey({ ...m, name: "Renamed", lastCheck: newer }));
  } finally {
    w.close();
  }
});

test("sign-in is offered only on reliable evidence: a check this opening confirmed, under an hour old, signed out", () => {
  const w = mount();
  try {
    const view = (harnesses, { ago = 60e3, running = false, outcome = { kind: "ok" }, harness = "codex", extra = {}, machine = {} } = {}) =>
      w.window.machineStatus({ machine: lab("mx", { lastCheck: checkOf("mx", harnesses, { ago, ...extra }), ...machine }), name: "Lab mx",
        harness, running, outcome, language: "en", now: Date.now() });
    const offered = (v) => [v.state, v.offerSignIn];
    assert.deepEqual(offered(view([codex(OUT)])), ["out", true]);
    assert.deepEqual(offered(view([codex(OUT)], { running: true })), ["out", false], "while a check runs");
    assert.deepEqual(offered(view([codex(OUT)], { outcome: null })), ["out", false], "before this opening's check answered");
    assert.deepEqual(offered(view([codex(OUT)], { outcome: { kind: "failed", error: "x" } })), ["outUnconfirmed", false]);
    assert.deepEqual(offered(view([codex(OUT)], { outcome: { kind: "unsupported" } })), ["outUnconfirmed", false]);
    assert.deepEqual(offered(view([codex(OUT)], { ago: 61 * 60e3 })), ["outStale", false]);
    assert.deepEqual(offered(view([codex({ state: "unknown" })])), ["unknown", false]);
    assert.deepEqual(offered(view([codex()])), ["notRead", false]);
    assert.deepEqual(offered(view([], { extra: { reachable: false, error: "ssh: refused" } })), ["unreachable", false]);
    assert.deepEqual(offered(view([codex(OUT)], { machine: { contained: true } })), ["contained", false]);
    assert.equal(view([codex(OUT)], { machine: { contained: true } }).signIn, null, "no Codex runs on a contained machine");
    assert.deepEqual(offered(view([codex(PLUS)])), ["chatgpt", false]);
    const claudeOut = claude({ state: "signedOut" });
    assert.deepEqual(offered(view([claudeOut], { harness: "claude" })), ["out", true]);
    assert.deepEqual(offered(view([claudeOut], { harness: "claude", ago: 2 * 3600e3 })), ["outStale", false]);
    assert.deepEqual(offered(view([claude({ state: "notSetUp" })], { harness: "claude" })), ["out", true]);
    assert.deepEqual(offered(view([{ ...claudeOut, version: undefined }], { harness: "claude" })), ["out", false], "no CLI there to sign in");
    const failedSince = { machine: { claudeAuth: { scope: "login", plan: null, quota: null, others: [],
      failure: { at: iso(10e3), message: "Not logged in" } } } };
    assert.deepEqual(offered(view([claude({ state: "signedIn", method: "claude.ai" })], { harness: "claude", ago: 2 * 3600e3, ...failedSince })), ["failedTurn", true]);
    assert.deepEqual(offered(view([claude({ state: "signedIn", method: "claude.ai" })], { harness: "claude", outcome: { kind: "failed", error: "x" }, ...failedSince })), ["failedTurn", false]);
    // OpenCode and DeepSeek Harness have no sign-in here, and never a sign-in button.
    assert.equal(view([codex(OUT)], { harness: "opencode" }).signIn, null);
    assert.equal(view([codex(OUT)], { harness: "dsh" }).signIn, null);
  } finally {
    w.close();
  }
});
