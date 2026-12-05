import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM } from "jsdom";

// The status bar's account allowances (YN-244): every account in Accounts &
// keys from Core's one route, the share LEFT said in every form, DeepSeek's
// balance per key in its own currency and never added up, unknown readings
// left out of the bar and said in the list. The same whatever Agent is open,
// one read shared by every user in a window, none while the page is hidden.
// Synthetic accounts, keys and homes only.
const root = fileURLToPath(new URL("../", import.meta.url));
await mkdir(path.join(root, "node_modules/.cache"), { recursive: true });
const temp = await mkdtemp(path.join(root, "node_modules/.cache/statusbar-allowances-"));
let bundle;
try {
  const entry = path.join(temp, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';import {createRoot} from 'react-dom/client';
import {StatusBar} from ${JSON.stringify(path.join(root, "src/StatusBar.tsx"))};
import {allowanceForms, allowancesView, useAllowances} from ${JSON.stringify(path.join(root, "src/account-allowances.ts"))};
window.allowanceForms=allowanceForms;window.allowancesView=allowancesView;window.accounts=0;
function Probe(){const a=useAllowances(true);window.probe=a&&a.view?a.view.at:null;return null}
const root=createRoot(document.getElementById('root'));
window.show=(agents=[],probe=false)=>root.render(<React.StrictMode>{probe&&<Probe/>}<StatusBar previewMode={false} eventConnection="open" live={true} agents={agents} revision="1" machinesRevision="1" coreLabel="Connected" coreHealthy={true} onMachines={()=>{}} onAccounts={()=>{window.accounts++}}/></React.StrictMode>);`,
  );
  const result = await build({
    root,
    configFile: false,
    mode: "development",
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": '"development"' },
    build: { write: false, minify: false, lib: { entry, name: "StatusBarAllowancesTests", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((v) => v.type === "chunk").code;
} finally {
  await rm(temp, { recursive: true, force: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(f, what) {
  for (let i = 0; i < 300; i++) {
    if (f()) return;
    await sleep(10);
  }
  assert.fail(`Expected: ${what}`);
}
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (ms) => new Date(NOW + ms).toISOString();
const reason = (code, message, messageZh) => ({ code, message, messageZh });
/** What Core answers, with fields it never sends (an email, a folder) to
 * check that they are dropped on arrival. */
function answer(over = {}) {
  return {
    at: iso(0),
    staleAfterSeconds: 600,
    reading: false,
    nextAt: iso(300_000),
    claude: {
      observedAt: iso(-120_000),
      stale: false,
      accounts: [
        { number: 1, fingerprint: "3f2a9c1e77d0aa11", active: true, week: { leftPct: 100, resetsAt: iso(6 * DAY) }, label: "a@example.invalid" },
        { number: 2, fingerprint: "8b04d7aa1c55bb22", active: false, week: { leftPct: 41, resetsAt: null } },
        { number: 3, fingerprint: "c91e5502b0e4cc33", active: false, week: { leftPct: 0, resetsAt: iso(DAY) } },
        { number: 4, fingerprint: "5d7713bf9a20dd44", active: false, unknown: reason("usage:expired", "The login has expired", "登录已过期") },
      ],
    },
    codex: [
      { id: "login", observedAt: iso(-120_000), stale: false, week: { leftPct: 64, resetsAt: iso(4 * DAY) } },
      { id: "work", label: "Work", observedAt: iso(-1_500_000), stale: true, week: { leftPct: 30, resetsAt: iso(3 * DAY) } },
      { id: "api", label: "API login", observedAt: iso(-120_000), stale: false, unknown: reason("notSubscription", "Not a subscription login", "不是订阅登录"), home: "/synthetic/codex-api" },
    ],
    deepseek: [
      { keyId: "deepseek", source: "local", observedAt: iso(-60_000), stale: false, available: true, balances: [{ currency: "CNY", total: "110.00", granted: "10.00", toppedUp: "100.00" }] },
      { keyId: "deepseek-op", source: "1password" },
    ],
    noAllowance: [{ keyId: "anthropic", provider: "anthropic" }],
    ...over,
  };
}

function lab({ language = "zh-Hans", handler } = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://isolated.test", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  w.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  let visible = true;
  Object.defineProperty(w.document, "visibilityState", { configurable: true, get: () => (visible ? "visible" : "hidden") });
  const calls = [];
  w.fetch = async (url) => {
    const shown = String(url);
    if (shown.includes("/api/routing/allowances")) calls.push(shown.replace(/^.*\/api/, ""));
    const [status, value] = shown.includes("/api/routing/allowances") ? await (handler ?? (() => [200, answer()]))(shown) : [200, {}];
    return { ok: status < 400, status, headers: new w.Headers({ "content-type": "application/json" }), json: async () => value, text: async () => JSON.stringify(value) };
  };
  w.eval(bundle);
  const item = () => w.document.querySelector('[data-item="allowances"]');
  return {
    dom,
    w,
    calls,
    item,
    details: () => w.document.querySelector(".allowance-details"),
    setVisible: (value) => {
      visible = value;
      w.document.dispatchEvent(new w.Event("visibilitychange"));
    },
  };
}

test("every form says what is left, per account wide and per provider narrower, and leaves out what is unknown", () => {
  const l = lab();
  try {
    const view = l.w.allowancesView(answer());
    assert.ok(view);
    const zh = l.w.allowanceForms(view, "zh-Hans", NOW);
    assert.equal(zh.plain, "7天剩余 Claude #1 100% #2 41% #3 0% · Codex 本机 64% Work 30% │ DeepSeek 余额 110.00 CNY");
    assert.equal(zh.compact.map((b) => b.text).join(""), "剩余 Claude 0–100% · Codex 30–64% · DeepSeek 110.00 CNY");
    assert.equal(zh.usedUp, 0, "one account used up is coloured, not news");
    assert.ok(zh.full.some((b) => b.text === "#3 0%" && b.low), "a used-up account in the attention colour");
    assert.ok(zh.full.some((b) => b.text === "Work 30%" && b.stale), "a stale reading dimmed");
    const en = l.w.allowanceForms(view, "en", NOW);
    assert.equal(en.plain, "7d left Claude #1 100% #2 41% #3 0% · Codex host 64% Work 30% │ DeepSeek balance 110.00 CNY");
    assert.equal(en.compact.map((b) => b.text).join(""), "Left Claude 0–100% · Codex 30–64% · DeepSeek 110.00 CNY");
    const text = JSON.stringify(view);
    for (const absent of ["a@example.invalid", "/synthetic", "staleAfterSeconds"]) assert.ok(!text.includes(absent), `${absent} is dropped: ${text}`);
  } finally {
    l.dom.window.close();
  }
});

test("a reset window, a share under 1%, several keys, a provider used up everywhere and a first read each say so", () => {
  const l = lab();
  try {
    const forms = (over) => l.w.allowanceForms(l.w.allowancesView(answer(over)), "zh-Hans", NOW);
    const claude = (accounts, stale = false) => ({ claude: { observedAt: iso(-60_000), stale, accounts } });
    const week = (leftPct, resetsAt = iso(DAY)) => ({ leftPct, resetsAt });
    let f = forms({ ...claude([{ number: 1, fingerprint: "aaaaaaaa11", active: true, week: week(12, iso(-60_000)) }, { number: 2, fingerprint: "bbbbbbbb22", active: false, week: week(0.4) }]), codex: [], deepseek: [] });
    assert.equal(f.plain, "7天剩余 Claude #1 已重置 #2 <1%", "past its reset, not the old share; under 1% is not 0%");
    assert.equal(f.usedUp, 0);

    f = forms({ ...claude([{ number: 1, fingerprint: "aaaaaaaa11", active: true, week: week(0) }, { number: 2, fingerprint: "bbbbbbbb22", active: false, week: week(0) }]) });
    assert.equal(f.usedUp, 1, "every fresh Claude account used up is news");
    f = forms(claude([{ number: 1, fingerprint: "aaaaaaaa11", active: true, week: week(0) }], true));
    assert.equal(f.usedUp, 0, "a stale reading never makes news");

    const two = [
      { keyId: "main", source: "local", observedAt: iso(-60_000), stale: false, available: true, balances: [{ currency: "CNY", total: "110.00", granted: "10.00", toppedUp: "100.00" }] },
      { keyId: "intl", source: "local", observedAt: iso(-60_000), stale: false, available: false, balances: [{ currency: "USD", total: "0.00", granted: "0.00", toppedUp: "0.00" }, { currency: "CNY", total: "1e5", granted: null, toppedUp: null }] },
    ];
    f = forms({ claude: null, codex: [{ id: "login" }], deepseek: two });
    assert.equal(f.plain, "DeepSeek 余额 main 110.00 CNY intl 0.00 USD", "each key by its id, its own currency, never added up; a malformed amount dropped");
    assert.equal(f.compact.map((b) => b.text).join(""), "DeepSeek 余额 110.00 CNY +1");
    assert.ok(f.full.some((b) => b.text === "intl 0.00 USD" && b.low), "a key too low for calls in the attention colour");
    assert.equal(f.usedUp, 0, "one key low is not news");

    f = forms({ claude: null, codex: [{ id: "login" }], deepseek: [], reading: true });
    assert.equal(f.plain, "额度读取中");
    f = forms({ claude: null, codex: [{ id: "login", observedAt: iso(0), stale: false, unknown: reason("notLoggedIn", "Not signed in", "未登录") }], deepseek: [] });
    assert.equal(f.plain, "未读到额度", "everything unknown says so rather than nothing");
  } finally {
    l.dom.window.close();
  }
});

test("the bar is the Workspace's: one read for every user, the same for every Agent, and the list shows every account", async () => {
  const l = lab();
  try {
    l.w.show([], true);
    await until(() => l.item()?.textContent.includes("110.00 CNY"), "the allowances item");
    const shown = l.item().textContent;
    assert.equal(shown, "7天剩余 Claude #1 100% #2 41% #3 0% · Codex 本机 64% Work 30% │ DeepSeek 余额 110.00 CNY");
    await until(() => l.w.probe, "the second user");
    const agent = (id, harness) => ({ id, name: id, harness, status: "idle", closedAt: null, connectionState: "connected" });
    l.w.show([agent("mori", "codex")], true);
    await sleep(30);
    l.w.show([agent("kumo", "claude")], true);
    await sleep(30);
    assert.equal(l.item().textContent, shown, "the same with any Agent open");
    assert.deepEqual(l.calls, ["/routing/allowances"], "one read for the bar and the other user");

    l.item().click();
    await until(() => l.details(), "the list");
    await until(() => l.calls.length === 2, "the read the list asks for");
    assert.equal(l.calls[1], "/routing/allowances?opened=true", "opening it lets Core read 1Password keys");
    assert.equal(l.item().getAttribute("aria-expanded"), "true");
    const list = l.details().textContent;
    for (const part of ["账户额度", "账号 #1", "3f2a9c1e", "本机登录", "账号 #4", "登录已过期", "本机 Codex 登录", "Work", "不是订阅登录", "deepseek", "110.00 CNY", "赠送 10.00 · 充值 100.00", "可用", "deepseek-op", "1Password", "打开此列表时读取", "anthropic", "Anthropic", "打开 账号与密钥"])
      assert.ok(list.includes(part), `${part} in the list: ${list}`);
    for (const absent of ["a@example.invalid", "/synthetic", "3f2a9c1e77"]) assert.ok(!l.w.document.body.textContent.includes(absent), `${absent} is never shown`);

    l.w.document.dispatchEvent(new l.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until(() => !l.details(), "closed by Escape");
    assert.equal(l.w.document.activeElement, l.item(), "focus back on the item");

    l.item().click();
    await until(() => l.details(), "the list again");
    [...l.details().querySelectorAll("button")].find((b) => b.textContent === "打开 账号与密钥").click();
    await until(() => !l.details(), "closed when Accounts & keys opens");
    assert.equal(l.w.accounts, 1);
  } finally {
    l.dom.window.close();
  }
});

test("while Core reads it asks again soon, never while the page is hidden, and again when a key changes", async () => {
  let reading = true;
  const l = lab({ handler: () => [200, answer({ reading })] });
  try {
    l.w.show();
    await until(() => l.calls.length === 1, "the first read");
    await sleep(5_300);
    assert.equal(l.calls.length, 2, "again 5 s later while Core reads");
    l.setVisible(false);
    await sleep(5_300);
    assert.equal(l.calls.length, 2, "nothing while hidden");
    reading = false;
    l.setVisible(true);
    await sleep(5_300);
    assert.equal(l.calls.length, 3, "shown again, it goes on");
    await sleep(300);
    assert.equal(l.calls.length, 3, "not reading: the next read waits for Core's next pass");
    l.w.dispatchEvent(new l.w.Event("yuzuno:routing-credentials-changed"));
    await until(() => l.calls.length === 4, "a read when a key changes");
  } finally {
    l.dom.window.close();
  }
});

test("a Core without the route is asked once and the bar shows nothing for it", async () => {
  const l = lab({ handler: () => [404, { error: "not found" }] });
  try {
    l.w.show();
    await until(() => l.calls.length === 1, "the one read");
    await sleep(100);
    l.w.dispatchEvent(new l.w.Event("yuzuno:routing-credentials-changed"));
    await sleep(100);
    assert.equal(l.calls.length, 1);
    assert.equal(l.item(), null);
  } finally {
    l.dom.window.close();
  }
});
