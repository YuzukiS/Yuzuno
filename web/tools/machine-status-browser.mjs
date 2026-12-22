// YN-293 (R-111): New agent's machine status in a real browser. The
// production New agent form (RemoteCreateAgent with MachineStatus) and the
// app's own CSS and fonts, in isolated Chromium on a port of its own; every
// request is answered by synthetic fixtures in the page: no Core, SSH, CLI,
// account or sign-in. What the jsdom tests cannot see: that each state of
// the status area lays out at 390 and 1280 px, in English and Chinese,
// without sideways overflow and without covering Create, and that opening and
// choosing machines asks Core only for /auto-check, Check again only for
// /check. Screenshots and report.json go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_BROWSER_OUTPUT=<dir> [YUZUNO_BROWSER_BIN=<chromium>] node tools/machine-status-browser.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright-core";

assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "YUZUNO_BROWSER_OUTPUT is required");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
await mkdir(path.join(root, "node_modules/.cache"), { recursive: true });
const temp = await mkdtemp(path.join(root, "node_modules/.cache/machine-status-browser-"));
const report = {
  task: "YN-293 (R-111) web",
  provenance: "Production RemoteCreateAgent and MachineStatus with the app's CSS and fonts; fixture HTTP in the page; isolated Chromium and port.",
  checks: [],
  screenshots: [],
  requests: {},
  errors: [],
};
const check = (what) => {
  report.checks.push(what);
  console.log(`ok - ${what}`);
};

// ---- Fixtures: synthetic machines and checks, times relative to now ----
const iso = (msBefore) => new Date(Date.now() - msBefore).toISOString();
const host = (hostname, platform = "Linux", user = "lab") => ({ hostname, platform, home: `/home/${user}`, user });
const checkOf = (machineId, harnesses, { ago = 0, took = 1800, ...extra } = {}) => ({
  machineId, startedAt: iso(ago + took), checkedAt: iso(ago), durationMs: took, reachable: true, host: host(`${machineId}-host`), harnesses, ...extra });
const codex = (account, extra = {}) => ({ harness: "codex", supported: true, found: true, version: "codex-cli 0.177.4", ...(account ? { account } : {}), ...extra });
const claude = (signIn, extra = {}) => ({ harness: "claude", supported: true, found: true, version: "2.1.337 (Claude Code)", ...(signIn ? { signIn } : {}), ...extra });
const opencode = { harness: "opencode", supported: true, found: true, version: "opencode 1.4.2" };
const OUT = { state: "signedOut" };
const PLUS = { state: "signedIn", method: "chatgpt", plan: "plus", week: { leftPct: 64, resetsAt: iso(-3 * 864e5) } };
const SUB = { state: "signedIn", method: "claude.ai", provider: "firstParty", folder: "/home/lab/.claude" };
const LONG_SSH = "远程操作失败：ssh: connect to host studio-gpu-box.internal.example port 22: Connection timed out after 20 seconds (ProxyJump bastion.example)";
const machines = [
  { id: "local", name: "Core host", kind: "local", defaultCwd: "/workspace" },
  { id: "studio", name: "Studio mini", kind: "ssh", target: "studio-mini", codex: "codex", defaultCwd: "/Users/lab/work" },
  { id: "old", name: "Archive box", kind: "ssh", target: "archive-box", codex: "codex", defaultCwd: "/home/lab",
    lastCheck: checkOf("old", [codex(OUT)], { ago: 3 * 3600e3 }) },
  { id: "far", name: "GPU workstation with a long name", kind: "ssh", target: "studio-gpu-box.internal.example", codex: "codex", defaultCwd: "/srv/lab" },
  { id: "flaky", name: "Lab box", kind: "ssh", target: "lab-box", codex: "codex", defaultCwd: "/home/lab",
    lastCheck: checkOf("flaky", [codex(OUT)], { ago: 10 * 60e3 }) },
  { id: "gpu", name: "Render node", kind: "ssh", target: "render-node", codex: "codex", defaultCwd: "/home/lab",
    claudeAuth: { scope: "login", failure: null, plan: { value: "max", at: iso(600e3), agentId: "a1", agentName: "Mori" },
      quota: { source: "cswap", observedAt: iso(30e3), stale: false, week: { leftPct: 71, resetsAt: iso(-4 * 864e5) } }, others: [] } },
  { id: "bare", name: "Fresh VM", kind: "ssh", target: "fresh-vm", codex: "/opt/tools/codex", defaultCwd: "/home/lab/projects/a-very-long-folder-name-for-the-new-agent" },
];
const answers = {
  "local auto-check": { body: checkOf("local", [codex(PLUS), claude(SUB), opencode]) },
  "studio auto-check": { body: checkOf("studio", [codex(OUT), claude(SUB)], { host: host("studio-mini.local", "Darwin") }) },
  "studio check": { body: checkOf("studio", [codex(OUT), claude(SUB)], { host: host("studio-mini.local", "Darwin") }) },
  "old auto-check": { status: 404, body: { error: "Not Found" } },
  "far auto-check": { body: { ...checkOf("far", []), reachable: false, host: undefined, error: LONG_SSH, durationMs: 20000 } },
  "flaky auto-check": { status: 502, body: { error: "Core couldn’t start the check: the SSH session is still connecting" } },
  "gpu auto-check": { body: checkOf("gpu", [codex(PLUS), claude(SUB)]) },
  "bare check": { body: null },
  "bare auto-check": { body: checkOf("bare", [codex(null, { found: false, error: "找不到指定的远程 Codex：/opt/tools/codex: No such file or directory；请先安装官方 CLI" })],
    { defaultFolder: { path: "/home/lab/projects/a-very-long-folder-name-for-the-new-agent", error: "[Errno 2] No such file or directory" } }) },
};
answers["bare check"].body = answers["bare auto-check"].body;
const defaults = {
  saved: {},
  builtIn: { harness: "codex", codexPermissionPreset: null, claudePermissionMode: "default" },
  effective: {
    harness: { value: "codex", source: "builtin" },
    codexPermissionPreset: { value: null, source: "builtin" },
    claudePermissionMode: { value: "default", source: "builtin" },
  },
};

// Each state: the machine and harness chosen, what is done to reach it, and the status it shows.
const states = [
  { name: "1-first-check", machine: "local", hold: ["local auto-check"], status: "first" },
  { name: "2-signed-in-details", machine: "local", release: "local auto-check", status: "chatgpt", details: true },
  { name: "3-signed-out-sign-in", machine: "studio", status: "out", signIn: true },
  { name: "4-checking-again", machine: "studio", recheck: "studio check", status: "out", checking: true },
  { name: "5-old-core-stale", machine: "old", status: "outUnconfirmed", note: true },
  { name: "6-unreachable", machine: "far", status: "unreachable", details: true },
  { name: "7-request-failed", machine: "flaky", status: "outUnconfirmed", note: true },
  { name: "8-claude-subscription", machine: "gpu", harness: "claude", status: "subscription" },
  { name: "9-cli-missing-folder", machine: "bare", status: "toolMissing" },
];

let server;
let browser;
try {
  const entry = path.join(temp, "entry.tsx");
  const src = (file) => JSON.stringify(path.join(root, "src", file));
  await writeFile(entry, `import React from 'react';
import {createRoot} from 'react-dom/client';
import ${src("assets/fonts/fonts.css")};
import ${src("styles.css")};
import ${src("appearance.css")};
import ${src("palettes.css")};
import {RemoteCreateAgent} from ${src("RemoteCreateAgent.tsx")};
const root=createRoot(document.getElementById('root'));
window.show=(props)=>root.render(<RemoteCreateAgent open close={()=>{}} defaultCwd="/workspace" disabled={false} onCreated={()=>{}} {...props}/>);`);
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, assetsInlineLimit: 64 * 1024 * 1024, lib: { entry, name: "MachineStatusBrowser", formats: ["iife"] } },
  });
  const outputs = (Array.isArray(result) ? result[0] : result).output;
  const bundle = outputs.find((x) => x.type === "chunk").code;
  const css = outputs.filter((x) => x.type === "asset" && x.fileName.endsWith(".css")).map((x) => String(x.source)).join("\n");
  assert.ok(css.includes(".create-status"), "the status area's CSS is in the page");
  const boot = `window.fixture=${JSON.stringify({ machines, answers, defaults })};window.calls=[];window.held={};window.holdNext={};
const respond=(status,body)=>{const text=JSON.stringify(body);return{ok:status<400,status,headers:{get:()=>null},json:async()=>JSON.parse(text),text:async()=>text};};
window.fetch=async(url,init={})=>{const method=init.method||'GET';const route=String(url).replace(/^.*\\/api/,'');window.calls.push(method+' '+route);const f=window.fixture;
if(route.startsWith('/agent-defaults'))return respond(200,f.defaults);
if(route==='/machines')return respond(200,{machines:f.machines});
if(route.endsWith('/sign-in'))return respond(200,{launches:[],takesCode:true});
if(route.startsWith('/models'))return respond(200,{models:[{id:'gpt-5.5',model:'gpt-5.5',displayName:'GPT-5.5'}]});
const m=route.match(/^\\/machines\\/([^/]+)\\/(auto-check|check)$/);
if(m&&method==='POST'){const key=m[1]+' '+m[2];if(window.holdNext[key]){delete window.holdNext[key];await new Promise(r=>{window.held[key]=r;});}
const a=f.answers[key];return a?respond(a.status||200,a.body):respond(502,{error:'no fixture'});}
if(route==='/agents'&&method==='POST')return respond(200,{id:'new'});
return respond(200,{});};`;
  const html = `<!doctype html><html data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><body><div id="root"></div><script>${boot}${bundle.replaceAll("</script", "<\\/script")}</script></body></html>`;
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium", headless: true });

  for (const language of ["en", "zh-Hans"]) {
    for (const width of [390, 1280]) {
      const label = `${language} ${width}`;
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, deviceScaleFactor: 1 });
      await context.addInitScript((value) => localStorage.setItem("yuzuno.language", JSON.stringify({ language: value })), language);
      const page = await context.newPage();
      page.on("pageerror", (error) => report.errors.push(`${label}: ${error.message}`));
      page.on("console", (message) => message.type() === "error" && report.errors.push(`${label}: ${message.text()}`));
      await page.goto(url);
      const dialog = page.locator('[role="dialog"]');
      const status = page.locator(".create-status");
      let nonce = 0;
      for (const state of states) {
        const what = `${label} ${state.name}`;
        if (state.hold) await page.evaluate((keys) => keys.forEach((key) => (window.holdNext[key] = true)), state.hold);
        if (state.release) {
          await page.evaluate((key) => window.held[key](), state.release);
        } else {
          nonce += 1;
          await page.evaluate(() => window.show({ open: false }));
          // Closed: its leaving copy gone before the next opening.
          await page.waitForFunction(() => !document.querySelector('[role="dialog"]') && !document.querySelector(".create-status"), null, { timeout: 5_000 });
          await page.evaluate(({ machine, harness, nonce }) => window.show({ initial: { nonce, mode: "new", machineId: machine, harness: harness || "codex" } }),
            { machine: state.machine, harness: state.harness, nonce });
        }
        await page.locator(`.create-status[data-status="${state.status}"]`).waitFor({ timeout: 10_000 });
        if (state.recheck) {
          await page.evaluate((key) => (window.holdNext[key] = true), state.recheck);
          await status.locator(".create-status-recheck").click();
          await page.locator(".create-status[data-checking]").waitFor({ timeout: 5_000 });
        }
        if (state.details) {
          await status.locator(".create-status-more").click();
          await status.locator(".create-status-facts").waitFor();
        }
        await page.waitForTimeout(150);
        assert.equal(await status.locator('[data-sign-in="open"]').count(), state.signIn ? 1 : 0, `${what}: sign-in ${state.signIn ? "offered" : "not offered"}`);
        assert.equal(await status.locator(".create-status-error").count(), state.note ? 1 : 0, `${what}: request note`);
        assert.equal(await status.locator(".create-status-recheck").count(), 1, `${what}: Check again`);
        if (state.checking) assert.equal(await status.getAttribute("data-checking"), "true");

        // Laid out: nothing past the status area, the dialog or the page; Create shown and not covered.
        const layout = await page.evaluate(() => {
          const area = document.querySelector(".create-status");
          const box = document.querySelector('[role="dialog"]');
          const edge = area.getBoundingClientRect();
          const past = [...area.querySelectorAll("*")]
            .filter((node) => node.getClientRects().length && node.getBoundingClientRect().right > edge.right + 1)
            .map((node) => `${node.className || node.tagName}`);
          const clipped = [...area.querySelectorAll(".create-status-title, .create-status-line, .create-status-reason, .create-status-error, .create-status-facts dd, button")]
            .filter((node) => node.scrollWidth > node.clientWidth + 1)
            .map((node) => `${node.className || node.tagName}`);
          return {
            past, clipped,
            area: area.scrollWidth <= area.clientWidth + 1,
            dialog: box.scrollWidth <= box.clientWidth + 1,
            page: document.documentElement.scrollWidth <= window.innerWidth + 1,
            insideDialog: edge.left >= box.getBoundingClientRect().left - 1 && edge.right <= box.getBoundingClientRect().right + 1,
          };
        });
        assert.deepEqual(layout.past, [], `${what}: nothing ends past the status area`);
        assert.deepEqual(layout.clipped, [], `${what}: no text cut sideways`);
        assert.ok(layout.area && layout.dialog && layout.page && layout.insideDialog, `${what}: no sideways overflow ${JSON.stringify(layout)}`);
        const create = dialog.locator(".create-actions .primary-button");
        await create.scrollIntoViewIfNeeded();
        // The form scrolls under its action bar, so boxes may overlap there; what
        // counts is that Create itself is what a pointer reaches, at its middle
        // and each corner.
        const covered = await create.evaluate((button) => {
          const r = button.getBoundingClientRect();
          const points = [[0.5, 0.5], [0.1, 0.2], [0.9, 0.2], [0.1, 0.8], [0.9, 0.8]];
          return points.filter(([x, y]) => {
            const top = document.elementFromPoint(r.left + r.width * x, r.top + r.height * y);
            return !top || !button.contains(top);
          });
        });
        assert.deepEqual(covered, [], `${what}: Create is shown and not covered`);

        await status.scrollIntoViewIfNeeded();
        // Scrolled to, the status's head is seen, not under the action bar.
        const seen = await status.locator(".create-status-title").evaluate((title) => {
          const r = title.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + Math.min(r.width / 2, 24), r.top + r.height / 2);
          return !!top && title.closest(".create-status").contains(top);
        });
        assert.ok(seen, `${what}: the status is seen once scrolled to`);
        const shotName = `${language}-${width}-${state.name}.png`;
        await dialog.screenshot({ path: path.join(output, shotName) });
        report.screenshots.push(shotName);
        if (width === 390 && (state.name === "6-unreachable" || state.name === "3-signed-out-sign-in")) {
          await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
          const dark = `${language}-${width}-${state.name}-dark.png`;
          await dialog.screenshot({ path: path.join(output, dark) });
          report.screenshots.push(dark);
          await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
        }
        check(`${what}: ${state.status}${state.signIn ? " with its sign-in" : ", no sign-in"}${state.note ? ", the request's note" : ""}, Check again; no sideways overflow; Create shown and not covered`);
        if (state.recheck) await page.evaluate((key) => window.held[key](), state.recheck);
      }
      // Typing and Create while a check runs: the form never waits for it.
      await page.evaluate(() => (window.holdNext["bare check"] = true));
      await status.locator(".create-status-recheck").click();
      await page.locator(".create-status[data-checking]").waitFor();
      const name = dialog.locator("label", { hasText: language === "en" ? "Name" : "名称" }).locator("input").first();
      await name.fill("Mikan");
      assert.equal(await dialog.locator(".create-actions .primary-button").isEnabled(), true, `${label}: Create open while checking`);
      await name.press("Enter");
      await page.waitForFunction(() => window.calls.includes("POST /agents"));
      await page.evaluate(() => window.held["bare check"]());
      check(`${label}: typing and Enter create while a check runs`);

      const calls = await page.evaluate(() => window.calls.filter((call) => !call.startsWith("GET ")));
      report.requests[label] = calls;
      const autoChecks = calls.filter((call) => call.endsWith("/auto-check"));
      // Each machine once in each opening it was chosen in; none from Check again or a refresh.
      assert.deepEqual(autoChecks, [
        "POST /machines/local/auto-check", "POST /machines/studio/auto-check", "POST /machines/studio/auto-check",
        "POST /machines/old/auto-check", "POST /machines/far/auto-check", "POST /machines/flaky/auto-check",
        "POST /machines/gpu/auto-check", "POST /machines/bare/auto-check",
      ], `${label}: the checks made by themselves`);
      assert.deepEqual(calls.filter((call) => call.endsWith("/check") && !call.endsWith("/auto-check")),
        ["POST /machines/studio/check", "POST /machines/bare/check"], `${label}: /check only from Check again (a 404 is never answered with it)`);
      assert.deepEqual(calls.filter((call) => !call.endsWith("check")), ["POST /agents"], `${label}: nothing else written`);
      check(`${label}: requests: /auto-check once per machine and opening, /check only from Check again, one create`);
      await context.close();
    }
  }
  assert.deepEqual(report.errors, [], "no page errors");
} catch (error) {
  report.errors.push(String(error?.stack || error));
  process.exitCode = 1;
} finally {
  await browser?.close();
  server?.close();
  await rm(temp, { recursive: true, force: true });
  report.sha256 = {};
  for (const name of report.screenshots) {
    report.sha256[name] = createHash("sha256").update(await readFile(path.join(output, name))).digest("hex");
  }
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(`${report.checks.length} checks, ${report.screenshots.length} screenshots, ${report.errors.length} errors -> ${output}`);
  if (report.errors.length) console.error(report.errors.join("\n"));
}
