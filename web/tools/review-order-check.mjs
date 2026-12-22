// YN-291 screenshots: Settings → Routing's Reviews tab (an order, the picker with what can't review, the takeover
// conditions, the trial) and a PR's reviews with a takeover trail and a stopped round, at 1280 and 390 px, in English
// and Chinese. An isolated component fixture: every /api request is answered here with synthetic data; it never
// connects to a Core or calls a model. Writes PNGs and screens.json (sha256 of each) to REVIEW_ORDER_REPORT_DIR,
// by default ../results/yn-291/impl.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.resolve(process.env.REVIEW_ORDER_REPORT_DIR || path.join(root, "../results/yn-291/impl"));
await mkdir(output, { recursive: true });
await mkdir(path.join(root, "node_modules/.cache"), { recursive: true });
const fixture = await mkdtemp(path.join(root, "node_modules/.cache/review-order-browser-"));

// ---- Synthetic answers.
const usable = { state: "usable", code: "usable", message: "Can review", messageZh: "可用于审查" };
const CANDIDATES = [
  { id: "opus-main", enabled: true, harness: "claude", model: "opus", credential: { kind: "login" }, conditions: [{ kind: "quota", weekLeftPct: 20 }], unknown: "skip", review: usable },
  { id: "sol-home", label: "Codex spare", enabled: false, harness: "codex", model: "gpt-6.1-sol", credential: { kind: "codexHome", id: "spare" },
    conditions: [{ kind: "quota", weekLeftPct: 10 }], unknown: "skip", review: usable },
  { id: "sol-default", enabled: true, harness: "codex", model: "", credential: { kind: "login" }, conditions: [], unknown: "skip",
    review: { state: "usable", code: "codexSol", message: "Can review; reviews always use GPT-6.1 Sol", messageZh: "可用于审查；审查固定用 GPT-6.1 Sol" } },
  { id: "flash-key", enabled: true, harness: "opencode", model: "deepseek/deepseek-flash", credential: { kind: "apiKey", keyId: "deepseek-lab" }, conditions: [{ kind: "dailyApiCap", usd: 5 }], unknown: "skip",
    review: { state: "blocked", code: "apiKey", message: "Pay-as-you-go API keys are not used for reviews in this version", messageZh: "按量计费的 API 密钥，第一版不用于审查" } },
  { id: "pool-opus", label: "Opus pool", enabled: true, harness: "claude", model: "opus", credential: { kind: "pool", manager: "cswap", accounts: "all", pick: "mostRemaining" }, conditions: [], unknown: "skip",
    review: { state: "blocked", code: "pool", message: "This version can't confirm this account's identity: Claude Code doesn't name a claude-swap account before the prompt is sent, so it doesn't review", messageZh: "这一版无法确认该账号身份：发出提示前 Claude Code 给不出 claude-swap 账号是哪一个，所以不用于审查" } },
  { id: "remote-only", enabled: true, harness: "claude", model: "sonnet", credential: { kind: "login" }, conditions: [{ kind: "machine", machines: ["mx-1"] }], unknown: "skip",
    review: { state: "skipped", code: "notLocal", message: "Its machine condition leaves out this Core host", messageZh: "它的机器条件不含这台 Core 主机" } },
];
const ORDER = { version: 3, updatedAt: "2026-12-20T03:00:00Z", enabled: true, autoFallback: true,
  items: [{ id: "opus-main", enabled: true }, { id: "sol-home", enabled: true }, { id: "remote-only", enabled: false }] };
const VIEW = { scope: "workspace", order: ORDER, fixed: { harness: "claude", model: "opus", source: "workspace" }, effective: { mode: "order", source: "workspace" },
  policyVersion: 1, limits: { items: 8 }, candidates: CANDIDATES };
const POLICY = { version: 1, limits: { candidates: 8 }, policy: { enabled: true, whenNone: "wait", candidates: CANDIDATES.map(({ review: _, ...c }) => c) } };
const TRIAL = { mode: "order", source: "workspace", orderVersion: 3, policyVersion: 1, evaluatedAt: "2026-12-21T02:00:00Z", chosen: "sol-home",
  candidates: [
    { id: "opus-main", harness: "claude", model: "opus", state: "skipped", readings: [],
      reasons: [{ code: "quotaLow", message: "12% left this week, below 20%", messageZh: "本周只剩 12%，低于 20%" }] },
    { id: "sol-home", label: "Codex spare", harness: "codex", model: "gpt-6.1-sol", state: "chosen", readings: [],
      reasons: [{ code: "quotaOk", message: "61% left this week", messageZh: "本周还剩 61%" }] },
    { id: "remote-only", harness: "claude", model: "sonnet", state: "off", readings: [], reasons: [{ code: "off", message: "Off for reviews", messageZh: "审查里已关闭" }] },
  ] };
const ACCOUNTS = { cswap: { command: "cswap", pinned: "1.0.0", accounts: [] }, codexHomes: [{ id: "spare", label: "Spare", home: "/home/fixture/.codex-spare" }] };

const link = { id: "7:pull:1", kind: "pull", number: 1, repository: "fixture/repository", url: "https://github.com/fixture/repository/pull/1", stale: false, error: null,
  snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), title: "Route reviews by an order" } };
const run = (id, extra) => ({ id, linkId: link.id, repository: link.repository, number: 1, status: "completed", phase: "completed", requestedHarness: "codex", requestedModel: "gpt-6.1-sol",
  actualHarness: "codex", actualModel: "gpt-6.1-sol", baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "c".repeat(40), conclusion: "no_findings", error: null,
  createdAt: "2026-12-21T01:00:00Z", outdated: false, findings: [], round: 1, ...extra });
const attempt = (extra) => ({ n: 1, candidateId: "opus-main", label: null, harness: "claude", model: "opus", account: { kind: "login" }, startedAt: "2026-12-21T01:00:00Z",
  promptSentAt: "2026-12-21T01:00:01Z", endedAt: "2026-12-21T01:00:02Z", outcome: "failed", reads: 0, totalCostUsd: 0, shutDown: true, nativeUsage: null, ...extra });
const REVIEWS = [
  run("run-taken", { round: 2, cursor: 2, reviewRoute: { source: "workspace", orderVersion: 3, policyVersion: 1, autoFallback: true, items: ORDER.items }, attempts: [
    attempt({ failure: { class: "auth_rejected", stage: "after_prompt", code: "oauth_not_allowed_for_organization" }, takeover: { allowed: true, why: "taken", to: "sol-home" } }),
    attempt({ n: 2, candidateId: "sol-home", label: "Codex spare", harness: "codex", model: "gpt-6.1-sol", account: { kind: "codexHome", id: "spare" }, outcome: "completed", failure: null,
      reads: 18, totalCostUsd: null, takeover: null, startedAt: "2026-12-21T01:00:03Z", promptSentAt: "2026-12-21T01:00:05Z", endedAt: "2026-12-21T01:06:40Z" }),
  ] }),
  run("run-stopped", { round: 1, cursor: 1, status: "failed", conclusion: "unknown", error: "The reviewer stopped before a report", createdAt: "2026-12-20T22:00:00Z",
    requestedHarness: "claude", requestedModel: "opus", actualHarness: "claude", actualModel: "opus",
    reviewRoute: { source: "workspace" }, attempts: [
      attempt({ failure: { class: "quota_rejected", stage: "after_prompt", code: "seven_day" }, totalCostUsd: null, takeover: { allowed: false, why: "noNext" } }),
    ] }),
];
const LIST = { reviews: REVIEWS, settings: { mode: "order", source: "workspace", version: 3, autoFallback: true, items: ORDER.items }, hasMore: false, nextBefore: null };

function answer(url, method) {
  const p = new URL(url).pathname;
  if (p === "/api/routing/policy") return [200, POLICY];
  if (p === "/api/routing/keys") return [200, { keys: [], onePasswordToken: { set: false } }];
  if (p === "/api/routing/accounts") return [200, ACCOUNTS];
  if (p === "/api/routing/evaluate") return [200, { at: "preview", chosen: "opus-main", candidates: [] }];
  if (p === "/api/routing/review-order" && method === "GET") return [200, VIEW];
  if (p === "/api/routing/review-evaluate" && method === "POST") return [200, TRIAL];
  if (p === "/api/pr-reviews") return [200, LIST];
  if (url.includes("peers_list")) return [200, { peers: [] }];
  return [404, { error: `not answered by the fixture: ${method} ${p}` }];
}

let browser, server;
const errors = [], unanswered = [], screens = [];
try {
  const entry = path.join(fixture, "entry.tsx");
  const src = (file) => JSON.stringify(path.join(root, "src", file));
  await writeFile(entry, `import React from 'react';
import {createRoot} from 'react-dom/client';
import ${src("styles.css")};
import ${src("appearance.css")};
import ${src("palettes.css")};
import ${src("updates.css")};
import ${src("settings-center.css")};
import ${src("github-links.css")};
import {ExecutorRouting} from ${src("ExecutorRouting.tsx")};
import {PrReviews} from ${src("PrReviews.tsx")};
import {SaveBarScope} from ${src("SettingsSaveBar.tsx")};
const q = new URLSearchParams(location.search);
const phone = q.get('phone') === '1';
const lang = q.get('lang') === 'zh' ? 'zh-Hans' : 'en';
const view = q.get('view');
const links = ${JSON.stringify([link])};
createRoot(document.getElementById('root')).render(view === 'routing'
  ? <div className={'workspace-updates settings-center' + (phone ? ' is-phone' : '')} lang={lang}><div className="settings-pane fixture-pane">
      <SaveBarScope><div className="settings-editor"><ExecutorRouting active onOpenReview={() => {}}/></div></SaveBarScope>
    </div></div>
  : <div className="fixture-task" lang={lang}><section className="github-panel"><PrReviews taskId="T-1" links={links} disabled={false}/></section></div>);`);
  const result = await build({
    root, configFile: false, plugins: [react()], logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "ReviewOrderFixture", formats: ["iife"] } },
  });
  const built = (Array.isArray(result) ? result[0] : result).output;
  const js = built.find((x) => x.type === "chunk").code;
  const css = built.filter((x) => x.type === "asset" && x.fileName.endsWith(".css")).map((x) => x.source).join("\n");
  const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/bundle.css">
<style>body{margin:0;padding:16px;background:var(--paper);color:var(--ink)} .fixture-pane{max-width:820px;margin:0 auto} .fixture-task{max-width:720px;margin:0 auto}</style>
<div id="root"></div><script src="/bundle.js"></script>`;
  server = createServer((req, res) => {
    const file = req.url.split("?")[0];
    res.setHeader("Content-Type", file === "/bundle.js" ? "text/javascript" : file === "/bundle.css" ? "text/css" : "text/html; charset=utf-8");
    res.end(file === "/bundle.js" ? js : file === "/bundle.css" ? css : page);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
  for (const lang of ["en", "zh"])
    for (const width of [1280, 390])
      for (const view of ["routing", "reviews"]) {
        const phone = width < 520;
        const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, locale: lang === "zh" ? "zh-CN" : "en-US",
          timezoneId: "UTC" });
        await context.addInitScript((language) => localStorage.setItem("yuzuno.language", JSON.stringify({ language })), lang === "zh" ? "zh-Hans" : "en");
        const tab = await context.newPage();
        tab.on("pageerror", (e) => errors.push(`${lang}-${width}-${view}: ${e.message}`));
        await tab.route("**/api/**", (route) => {
          const request = route.request();
          const [status, json] = answer(request.url(), request.method());
          if (status === 404) unanswered.push(`${request.method()} ${new URL(request.url()).pathname}`);
          return route.fulfill({ status, json });
        });
        await tab.goto(`${origin}/?view=${view}&lang=${lang}${phone ? "&phone=1" : ""}`);
        const zh = lang === "zh";
        if (view === "routing") {
          await tab.getByRole("button", { name: zh ? "审查" : "Reviews", exact: true }).click();
          await tab.locator(".review-order-item").nth(2).waitFor();
          await tab.locator(".review-trial-rows li").nth(2).waitFor();
          await tab.locator(".review-order-when summary").click();
          await tab.getByRole("button", { name: zh ? "添加候选" : "Add a candidate", exact: true }).click();
          await tab.locator(".review-order-picker li").first().waitFor();
          assert.equal(await tab.locator(".routing-tabs button[aria-pressed='true']").textContent(), zh ? "审查" : "Reviews");
          assert.ok(await tab.locator(".review-order-picker button:disabled").count() >= 2, "what can't review can't be added");
        } else {
          await tab.locator(".pr-review-attempts").nth(1).waitFor();
          await tab.locator(".pr-review-recovery").waitFor();
          assert.equal(await tab.locator(".pr-review-takeover.is-taken").count(), 1);
        }
        await tab.evaluate(() => document.fonts.ready);
        const overflow = await tab.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
        assert.ok(overflow.scroll <= overflow.client + 1, `${lang}-${width}-${view} overflows: ${JSON.stringify(overflow)}`);
        const name = `${view === "routing" ? "review-tab" : "pr-trail"}-${lang}-${width}.png`;
        const file = path.join(output, name);
        await tab.screenshot({ path: file, fullPage: true });
        screens.push({ name, lang, width, view, sha256: createHash("sha256").update(await readFile(file)).digest("hex") });
        await context.close();
      }
  assert.deepEqual(errors, []);
  await writeFile(path.join(output, "screens.json"), JSON.stringify({ success: true, isolated: true, screens, unanswered: [...new Set(unanswered)], errors }, null, 2) + "\n");
  for (const s of screens) console.log(`${s.sha256}  ${s.name}`);
  console.log(`Captured ${screens.length} isolated screenshots; requests the fixture didn't answer: ${[...new Set(unanswered)].join(", ") || "none"}.`);
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(fixture, { recursive: true, force: true });
}
