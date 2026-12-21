// YN-289 A, design r3 §8, in Chromium against a Core of this checkout's own: a card's new issue on Home's main page.
// Opt-in lab acceptance. Its own Core (port, data folder, no YUZUNO_* setting of the caller's), the scripted Codex
// stand-in (acceptance/turn-cost/fake_codex.py: no model, no account), synthetic names and data. The lead's writes go
// through Core's own Agent MCP route with that lab Agent's credential, read from the lab's database and never printed,
// inside Turns the stand-in runs from a message sent as the user's. Of network requests the page may reach only the
// lab Core; anything else is refused and listed.
//  Desktop 1280×860, then phone 390×844 (touch), each in a context of its own:
//  - #1: a published issue written while Home is shown appears between Needs you and the projects, its cover from the
//    card's attachment, taking no focus; Needs you and the Home button's count stay as they were.
//  - #4, #7: Past issues opens the earlier issue Core keeps; no receipt, the strip stays.
//  - #5: a body that does not draw whole (the page's /api/home answer rewritten for that one card) sends no receipt;
//    the strip is still there after a reload.
//  - #11: Later folds it to one line, kept through a reload; a new issue starts unfolded.
//  - #3: with a draft (state "editing") in the live place, Read opens the issue Core keeps, no receipt, the strip stays.
//  - #1, #5, #12: a draft typed in the conversation, then Home, Read: the page drawn whole sends one receipt, Core reads
//    the issue, the strip leaves on Core's next answer, and back in the conversation the draft is as it was.
//  - Laid out, unfolded and folded, at 1280, 390 and 320 (in English and Chinese, the card's long name "AI / Agent 技术周报 ·
//    Yuzuno" from the phone on): no words under a button, the date and its unread or New mark whole, nothing out of the
//    strip; a name or headline that does not fit ends in an ellipsis, its whole text in the row's label.
//   YUZUNO_CORE_BIN=<yuzuno-workspace of this checkout> YUZUNO_UI_DIST=<isolated build> YUZUNO_LAB=<new short folder>
//   YUZUNO_BROWSER_OUTPUT=<evidence folder> [YUZUNO_LAB_PORT=4461] [YUZUNO_BROWSER_BIN=/usr/sbin/chromium]
//   [YUZUNO_BROWSER_TMPDIR=<short folder>]
//   node tools/home-issue-lab.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { openSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { crc32, deflateSync } from "node:zlib";
import { engine, launchBrowser } from "./browser-engine.mjs";
import { composerDraft } from "./browser-fixtures.mjs";

const need = (name) => {
  assert.ok(process.env[name], `Set ${name}`);
  return resolve(process.env[name]);
};
const coreBin = need("YUZUNO_CORE_BIN");
const dist = need("YUZUNO_UI_DIST");
assert.notEqual(dist, resolve("dist"), "Use an isolated build");
const lab = need("YUZUNO_LAB");
const output = need("YUZUNO_BROWSER_OUTPUT");
const port = Number(process.env.YUZUNO_LAB_PORT || 4461);
assert.notEqual(port, 4317, "4317 is the daily Core's port");
const fakeCodex = resolve(import.meta.dirname, "../../acceptance/turn-cost/fake_codex.py");

const report = { task: "YN-289", engine, startedAt: new Date().toISOString(), checks: [], facts: {}, opened: [], refused: [],
  otherSchemes: {}, pageErrors: [], screenshots: [],
  limits: [
    "Chromium only (headless), not Safari, not a real phone, not the native desktop window.",
    "A page in the background (#5) is the jsdom test's: headless Chromium keeps a page visible.",
    "System notifications and Web Push (#1, #9) are Core's and jsdom's tests: no browser shows one here.",
  ] };
const check = (name, fact) => {
  report.checks.push({ name, ...(fact === undefined ? {} : { fact }) });
  console.log(`PASS ${name}`);
};
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function free(port) {
  return new Promise((done) => {
    const server = createServer().once("error", () => done(false)).listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}
async function treeSha256(root) {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  };
  await walk(root);
  files.sort();
  const lines = await Promise.all(files.map(async (f) => `${f.slice(root.length + 1)} ${sha256(await readFile(f))}`));
  return { treeSha256: sha256(lines.join("\n")), files: files.length };
}
async function until(test, what, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const value = await test().catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A synthetic cover: three bands of colour, 640×360, as a PNG. */
function coverPng() {
  const [width, height] = [640, 360];
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    const band = y < 120 ? [46, 107, 94] : y < 240 ? [232, 190, 92] : [214, 108, 76];
    for (let x = 0; x < width; x++) row.set(band.map((c) => Math.min(255, c + Math.round((x / width) * 30))), 1 + x * 3);
    rows.push(row);
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

if (!(await free(port))) throw new Error(`Port ${port} is in use; nothing was started`);
if ((await readdir(lab).catch(() => [])).length) throw new Error(`${lab} is not empty: use a new lab folder; nothing was started`);
for (const sub of ["data", "task", "timeline"]) await mkdir(join(lab, sub), { recursive: true });
await mkdir(output, { recursive: true });
const cover = join(lab, "task", "cover.png");
await writeFile(cover, coverPng());
report.facts.sources = {
  core: { path: coreBin, sha256: sha256(await readFile(coreBin)), bytes: (await stat(coreBin)).size },
  web: { path: dist, ...(await treeSha256(dist)) },
  fakeCodex: { path: fakeCodex, sha256: sha256(await readFile(fakeCodex)) },
  sourceCommit: process.env.YUZUNO_SOURCE_COMMIT || null,
};

// ---- The lab Core: its own port and data folder; the caller's YUZUNO_* settings name the daily Core's helpers.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("YUZUNO_")));
env.T9_TIMELINE = join(lab, "timeline");
const log = openSync(join(lab, "core.log"), "a");
const coreProcess = spawn(coreBin, ["--port", String(port), "--data-dir", join(lab, "data"), "--web-dir", dist,
  "--cwd", join(lab, "task"), "--codex", fakeCodex], { env, stdio: ["ignore", log, log], detached: true });
const base = `http://127.0.0.1:${port}`;
async function core(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { "X-Yuzuno-Client": "desktop", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

let browser;
try {
  await until(async () => coreProcess.exitCode === null && (await core("GET", "/api/health")), "the lab Core to answer");
  const workspaceId = (await core("GET", "/api/workspace")).workspace?.id;
  assert.ok(workspaceId, "the lab Core says which Workspace it is");
  check("the lab Core runs on its own port and data folder, without the caller's YUZUNO_* settings", { port });

  // ---- A Project, its lead (the stand-in), the lead's MCP credential.
  const projectId = (await core("POST", "/api/projects", { name: "Northwind lab" })).id;
  const agentId = (await core("POST", "/api/agents", { name: "Mina", cwd: join(lab, "task"), harness: "codex", model: "bench-model", projectId })).id;
  await until(async () => (await core("GET", `/api/agents/${agentId}`)).agent.connectionState === "connected", "Mina to connect");
  const leads = await core("GET", `/api/projects/${projectId}/leads`);
  await core("PUT", `/api/projects/${projectId}/leads`, { expectedVersion: leads.version, leadAgentIds: [agentId] });
  // The credential Core gave the stand-in's thread: in this script's memory only.
  const credential = await until(async () => {
    const db = new DatabaseSync(join(lab, "data", "workspace.sqlite"), { readOnly: true });
    try {
      return db.prepare("SELECT value FROM workspace_meta WHERE key=?").get(`collaboration.mcp.agent.${agentId}`)?.value;
    } finally {
      db.close();
    }
  }, "Mina's MCP credential");
  let rpc = 0;
  /** One of Core's collaboration tools, called as Mina's harness calls it (no Origin, its bearer credential). */
  function tool(name, args) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } });
    return new Promise((done, fail) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: `/mcp/${agentId}`, method: "POST", headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${credential}`,
        "content-length": Buffer.byteLength(body) } }, (res) => {
        const parts = [];
        res.on("data", (part) => parts.push(part));
        res.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          if (res.statusCode !== 200) return fail(new Error(`${name}: HTTP ${res.statusCode} ${text.slice(0, 300)}`));
          const answer = JSON.parse(text);
          if (answer.error) return fail(new Error(`${name}: ${JSON.stringify(answer.error).slice(0, 600)}`));
          const value = JSON.parse(answer.result.content[0].text);
          if (answer.result.isError) return fail(new Error(`${name}: ${JSON.stringify(value).slice(0, 1200)}`));
          done(value);
        });
      });
      req.on("error", fail);
      req.end(body);
    });
  }
  const detail = () => core("GET", `/api/agents/${agentId}`);
  /** Mina's writes, inside a Turn the stand-in runs from a message sent as the user's (a refresh is made only in one). */
  async function inTurn(write) {
    const before = (await detail()).turns.length;
    await core("POST", `/api/agents/${agentId}/messages`, { clientMessageId: randomUUID(), text: "run:120:0:0:10" });
    await until(async () => { const d = await detail(); return d.turns.length > before && d.agent.status === "working"; }, "Mina's Turn to start", 30);
    const value = await write();
    await until(async () => (await detail()).agent.status === "idle", "Mina's Turn to end", 60);
    return value;
  }
  async function brief(changes) {
    const { version } = await tool("brief_get", { keys: [] });
    const answer = await tool("brief_update", { requestId: randomUUID(), expectedVersion: version, changes });
    assert.ok(!answer.problems?.length && answer.ok !== false, `brief_update: ${JSON.stringify(answer).slice(0, 1200)}`);
    return answer;
  }
  const KEY = "digest/weekly";
  const weeklyBody = (text, edition) => ({ root: "body", elements: {
    body: { type: "BriefBody", props: { summary: { lead: "lead", visual: "cover", ...(edition ? { edition } : {}) } }, children: ["lead", "cover", "items"] },
    lead: { type: "Markdown", props: { text } },
    cover: { type: "Figure", props: { image: "cover.png", alt: "A synthetic cover of three coloured bands", hotspots: [{ id: "h1", label: "Top story", x: 30, y: 30 }] } },
    items: { type: "Markdown", props: { text: "- A synthetic story about a tool release.\n- A synthetic note on a benchmark.\n- A synthetic paper summary." } },
  } });
  const put = (text, edition, extra = {}) => ({ op: "put", key: KEY, kind: "report", title: "Lab weekly", body: weeklyBody(text, edition),
    attachments: [{ name: "cover.png", path: cover }], ...extra });
  const issueOf = (id, title, state = "published") => ({ id, state, title });
  // A long card name, as a weekly's may be (from the phone on): the project's own name is not part of it.
  const LONG = "AI / Agent 技术周报 · Yuzuno";

  await inTurn(() => brief([
    { op: "put", key: "lab-choice", kind: "ask", title: "Which chart first?", markdown: "Pick the chart to build first for the synthetic dashboard.",
      ask: { question: "Which chart first: bars or lines?", reply: { options: [{ id: "bars", label: "Bars" }, { id: "lines", label: "Lines" }] } } },
    put("The weekly is being set up; its first issue comes out on Thursday.", null,
      { refresh: { every: "week", days: [4], at: "09:00", instruction: "Write this week's synthetic lab issue." } }),
  ]));
  const refreshes = () => core("GET", "/api/brief-refreshes");
  const weekly = async () => (await refreshes()).items.find((item) => item.key === KEY);
  assert.equal((await weekly()).issue ?? null, null, "no edition, no issue");
  check("a synthetic Workspace: Northwind lab, its lead Mina (the Codex stand-in), an open Ask, and the weekly refreshing every week with no issue yet",
    { projectId, agentId, identity: (await weekly()).identity });

  // Chromium's singleton socket goes under TMPDIR, whose path must stay short (a Unix socket's limit); Core keeps its own.
  if (process.env.YUZUNO_BROWSER_TMPDIR) process.env.TMPDIR = process.env.YUZUNO_BROWSER_TMPDIR;
  browser = await launchBrowser();
  report.facts.browser = { engine, version: browser.version() };

  async function session(name, options) {
    const context = await browser.newContext({ reducedMotion: "reduce", locale: "en-US", ...options });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        report.otherSchemes[url.protocol] = (report.otherSchemes[url.protocol] ?? 0) + 1;
        return route.continue();
      }
      if (url.origin === base) return route.continue();
      report.refused.push(route.request().url());
      return route.abort();
    });
    await context.addInitScript(() => {
      if (!localStorage.getItem("yuzuno.appearance"))
        localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "light", fontSize: 16, palette: "garden" }));
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => report.pageErrors.push(`${name}: ${error}`));
    const opened = [];
    page.on("response", async (response) => {
      const request = response.request();
      if (request.method() !== "POST" || !request.url().endsWith("/brief/opened")) return;
      const entry = { session: name, at: Date.now(), body: request.postDataJSON(), status: response.status(), answer: await response.json().catch(() => null) };
      opened.push(entry);
      report.opened.push(entry);
    });
    let shots = 0;
    const shot = async (label) => {
      const file = `${name}-${String(++shots).padStart(2, "0")}-${label}.png`;
      const bytes = await page.screenshot({ path: join(output, file) });
      report.screenshots.push({ file, sha256: sha256(bytes) });
    };
    const home = page.locator(".toolbar-nav .catchup-nav").first();
    const strip = page.locator(".home-issues .home-issue");
    const reportPage = page.locator(".home-report");
    const composer = page.locator('[data-composer-input][aria-label="Message Mina"]');
    const phone = !!options.isMobile;
    const tap = (locator) => (phone ? locator.tap() : locator.click());
    async function openMina() {
      await page.locator(".agent-row").first().waitFor({ state: "attached" });
      if (await composer.isVisible()) return;
      if (await page.locator(".phone-back").isVisible()) await tap(page.locator(".phone-back"));
      await tap(page.locator('.agent-row .agent-select[aria-label="Open Mina"]'));
      await composer.waitFor();
    }
    async function goHome() {
      await tap(home);
      await page.locator(".home-layout [data-project-row]").first().waitFor();
    }
    /** A reload, then Home's main page (the app may reopen the conversation it had open). */
    async function reloadHome() {
      await page.reload();
      await home.waitFor();
      if ((await home.getAttribute("aria-current")) !== "page" || !(await page.locator(".home-layout").isVisible())) await goHome();
      await page.locator(".home-layout [data-project-row]").first().waitFor();
    }
    async function readBack() {
      await tap(reportPage.locator(".report-back"));
      await reportPage.waitFor({ state: "detached" });
    }
    const facts = () => page.evaluate(() => {
      const box = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top + scrollY), bottom: Math.round(r.bottom + scrollY), left: Math.round(r.left), width: Math.round(r.width) };
      };
      const active = document.activeElement;
      return {
        title: document.title,
        count: document.querySelector(".toolbar-nav .catchup-nav .nav-count")?.textContent ?? null,
        needs: box(".home-needs-area"), issues: box(".home-issues"), projects: box(".home-projects"),
        order: [...(document.querySelector(".home-layout")?.children ?? [])].map((el) => el.className.split(" ")[0]),
        focusInStrip: !!active?.closest?.(".home-issues"),
        focus: active ? `${active.tagName.toLowerCase()}${active.className ? "." + String(active.className).split(" ")[0] : ""}` : null,
        overflow: document.documentElement.scrollWidth - innerWidth,
        width: innerWidth,
      };
    });
    const stripFacts = () => strip.evaluate((el) => ({
      label: el.getAttribute("aria-label"), issue: el.dataset.issue, slim: el.classList.contains("is-slim"),
      kicker: el.querySelector(".home-issue-kicker")?.textContent.replace(/\s+/g, " ").trim() ?? null,
      headline: el.querySelector(".home-issue-headline")?.textContent ?? null,
      line: el.querySelector(".home-issue-line")?.textContent.replace(/\s+/g, " ").trim() ?? null,
      buttons: [...el.querySelectorAll("button")].map((b) => ({ text: b.textContent.trim(), height: Math.round(b.getBoundingClientRect().height) })),
      cover: (() => { const img = el.querySelector("img.home-issue-cover"); return img ? { src: img.getAttribute("src"), loaded: img.complete && img.naturalWidth > 0 } : null; })(),
      width: Math.round(el.getBoundingClientRect().width),
    }));
    /** The strip as laid out: words under a button, a date or its mark cut, anything out of the strip; on which rows. */
    const geometry = () => strip.evaluate((root) => {
      const box = (el) => el.getBoundingClientRect();
      const hit = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
      const name = (el) => `${el.tagName.toLowerCase()}.${String(el.className.baseVal ?? el.className).split(" ")[0]}`;
      const buttons = [...root.querySelectorAll("button")];
      const words = [...root.querySelectorAll(".home-issue-kicker, .home-issue-kicker > *, .home-issue-headline, .home-issue-lead, .home-issue-line, .home-issue-line > *")]
        .filter((el) => box(el).width > 0);
      const under = words.flatMap((el) => buttons.filter((b) => hit(box(el), box(b))).map((b) => `${name(el)} under "${b.textContent.trim()}"`));
      const whole = [...root.querySelectorAll(".home-issue-line .home-issue-when, .home-issue-kicker b")].map((el) => {
        const own = box(el), clip = box(el.parentElement);
        return { text: el.textContent.trim(), whole: own.left >= clip.left - 0.5 && own.right <= clip.right + 0.5 && el.scrollWidth <= el.clientWidth + 1 };
      });
      const edge = box(root);
      const out = [...root.querySelectorAll("*")].filter((el) => { const b = box(el); return b.width > 0 && (b.left < edge.left - 0.5 || b.right > edge.right + 0.5); }).map(name);
      const cut = [...root.querySelectorAll(".home-issue-name, .home-issue-line .home-issue-headline")].filter((el) => box(el).width > 0 && el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.textContent.trim());
      // One row when the words and the buttons share a band (centred, their tops differ); two when the buttons went below.
      const [body, actions] = [box(root.querySelector(".home-issue-body")), box(root.querySelector(".home-issue-actions"))];
      const rows = actions.top < body.bottom - 0.5 && body.top < actions.bottom - 0.5 ? 1 : 2;
      const cover = root.querySelector(".home-issue-cover");
      return { width: Math.round(edge.width), under, whole, out, cut, rows, cover: !!cover && box(cover).width > 0 };
    });
    /** No words under a button, the date and its mark whole, nothing out of the strip. */
    const laidOut = async (what) => {
      const g = await geometry();
      assert.deepEqual(g.under, [], `${what}: words under a button ${JSON.stringify(g)}`);
      assert.ok(g.whole.length && g.whole.every((w) => w.whole), `${what}: the date and its mark whole ${JSON.stringify(g)}`);
      assert.deepEqual(g.out, [], `${what}: nothing out of the strip ${JSON.stringify(g)}`);
      return g;
    };
    return { context, page, opened, shot, home, strip, reportPage, composer, tap, openMina, goHome, reloadHome, readBack, facts, stripFacts, geometry, laidOut, phone };
  }

  // ================================ Desktop 1280×860 ================================
  {
    const s = await session("desktop", { viewport: { width: 1280, height: 860 } });
    const { page, strip, reportPage, composer } = s;
    await page.goto(base + "/");
    await s.openMina();
    const draft = "Draft kept while the weekly is read: check the chart colours before Friday.";
    await composer.click();
    await page.keyboard.type(draft);
    assert.equal(await composerDraft(composer, workspaceId), draft);
    await s.goHome();
    await page.locator(".home-needs-area").waitFor();
    await page.waitForTimeout(800);
    const before = await s.facts();
    assert.equal(await strip.count(), 0, "no issue yet: no strip");
    assert.equal(before.count, "1", "the open Ask is the one thing that needs the user");
    await s.shot("home-before");

    // #1: the lead publishes 12-21, then 12-28, while Home is shown: Core's change reaches Home.
    await inTurn(async () => {
      await brief([put("The Dec 21 issue: two synthetic stories.", issueOf("2026-12-21", "A synthetic tool reaches 1.0"))]);
      await brief([put("The Dec 28 issue: what changed this week.", issueOf("2026-12-28", "Agents that listen while they work"))]);
    });
    const w = await weekly();
    report.facts.identity = w.identity;
    assert.deepEqual({ id: w.issue.id, live: w.issue.live, read: w.issue.read }, { id: "2026-12-28", live: true, read: false });
    await strip.waitFor({ timeout: 20_000 });
    await page.waitForTimeout(600);
    const shown = await s.stripFacts();
    const after = await s.facts();
    assert.equal(shown.label, "New issue: Lab weekly Dec 28 issue");
    assert.equal(shown.kicker, "Lab weekly · Dec 28 issue · New");
    assert.equal(shown.headline, "Agents that listen while they work");
    assert.deepEqual(shown.buttons.map((b) => b.text), ["Read this issue", "Later", "Past issues"]);
    assert.ok(shown.cover?.loaded, `the cover loads from the card's attachment: ${JSON.stringify(shown.cover)}`);
    assert.match(shown.cover.src, new RegExp(`^/api/projects/${projectId}/brief/attachments/digest%2Fweekly/cover\\.png\\?version=\\d+$`));
    assert.deepEqual(after.order.slice(0, 3), ["home-needs-area", "home-issues", "home-projects"]);
    assert.ok(after.needs.bottom <= after.issues.top && after.issues.bottom <= after.projects.top, JSON.stringify(after));
    assert.equal(after.focusInStrip, false, "the strip takes no focus");
    assert.equal(after.count, before.count, "the Home button's count is as before");
    assert.equal(after.title, before.title, "the page title's count is as before");
    assert.equal(s.opened.length, 0, "showing it sends nothing");
    const laid = await s.laidOut("desktop, unfolded");
    await s.shot("strip-shown");
    check("desktop #1: a published issue written while Home is shown appears between Needs you and the projects, its cover from the card, no focus taken, the counts unchanged",
      { strip: shown, laid, before: { count: before.count, title: before.title }, after: { count: after.count, title: after.title, order: after.order.slice(0, 3), focus: after.focus } });

    // #4, #7: Past issues opens the Dec 21 issue Core keeps: no receipt, the strip stays.
    await s.tap(strip.getByRole("button", { name: "Past issues" }));
    await reportPage.locator(".report-head h1").waitFor();
    await page.waitForTimeout(1500);
    const pastText = await reportPage.innerText();
    assert.match(pastText, /The Dec 21 issue: two synthetic stories\./);
    await s.shot("past-issue");
    assert.equal(s.opened.length, 0, "a past issue sends no receipt");
    await s.readBack();
    await s.reloadHome();
    await strip.waitFor({ timeout: 20_000 });
    assert.equal((await s.stripFacts()).issue.endsWith("/2026-12-28"), true);
    assert.equal((await weekly()).issue.read, false);
    check("desktop #4, #7: Past issues opens the Dec 21 issue Core keeps; no receipt, Dec 28 still unread and shown", { opened: s.opened.length });

    // #5: the page's answer for this card rewritten so a block cannot draw: no receipt, the strip stays.
    const homeRead = (url) => url.pathname === "/api/home";
    await page.route(homeRead, async (route) => {
      const response = await route.fetch();
      const home = await response.json();
      for (const panel of home.projects ?? []) for (const section of panel.brief?.sections ?? []) {
        if (section.key === KEY) section.body = { root: "body", elements: {
          body: { type: "BriefBody", props: {}, children: ["links"] },
          links: { type: "Sources", props: { items: [{ id: "s1", label: "Spec", href: "https://example.test/spec" }], note: "older" } } } };
      }
      await route.fulfill({ response, json: home });
    });
    await s.reloadHome();
    await strip.waitFor({ timeout: 20_000 });
    await s.tap(strip.getByRole("button", { name: "Read this issue" }));
    await reportPage.locator(".report-head h1").waitFor();
    await page.waitForTimeout(2000);
    await s.shot("read-failed");
    assert.equal(s.opened.length, 0, "a body that does not draw whole sends no receipt");
    await s.readBack();
    await page.unroute(homeRead);
    await s.reloadHome();
    await strip.waitFor({ timeout: 20_000 });
    assert.equal((await weekly()).issue.read, false);
    check("desktop #5: a body that does not draw whole sends no receipt; after a reload the strip is still there and Core still has it unread");

    // #11: Later folds it to one line, kept through a reload.
    await s.tap(strip.getByRole("button", { name: "Later" }));
    await page.locator(".home-issues .home-issue.is-slim").waitFor();
    await s.reloadHome();
    await page.locator(".home-issues .home-issue.is-slim").waitFor({ timeout: 20_000 });
    const slim = await s.stripFacts();
    assert.equal(slim.slim, true);
    assert.deepEqual(slim.buttons.map((b) => b.text), ["Read this issue"]);
    assert.match(slim.line, /Lab weekly · Dec 28 issue unread/);
    const slimLaid = await s.laidOut("desktop, folded");
    assert.equal(slimLaid.rows, 1, "one line");
    assert.deepEqual(slimLaid.cut, [], "everything fits at 1280");
    await s.shot("later-slim");
    // Whole at 1280, the line needs no tip: resting the pointer on it shows none (Tip's `cut`).
    await page.locator(".home-issue-line").hover();
    await page.waitForTimeout(700);
    const tips = await page.locator(".tip").count();
    assert.equal(tips, 0, "a whole line shows no tip");
    await page.mouse.move(1, 1);
    check("desktop #11: Later folds it to one line, kept on this device through a reload; nothing under its button; no tip while whole",
      { line: slim.line, laid: slimLaid, tips });

    // #1, #5, #12: back to the conversation, then Home, Read (drawn whole), back, and the conversation again.
    await s.openMina();
    assert.equal(await composerDraft(composer, workspaceId), draft);
    await s.goHome();
    await strip.waitFor();
    await s.tap(strip.getByRole("button", { name: "Read this issue" }));
    await reportPage.locator(".report-head h1").waitFor();
    await until(async () => s.opened.length === 1, "the receipt once the issue is drawn whole", 20);
    const receipt = s.opened[0];
    assert.equal(receipt.status, 200);
    assert.equal(receipt.answer.issueRead, true, JSON.stringify(receipt.answer));
    assert.equal(receipt.body.version, (await weekly()).issue.version);
    assert.equal((await weekly()).issue.read, true);
    await s.shot("issue-read");
    await s.readBack();
    await until(async () => (await strip.count()) === 0, "the strip to leave on Core's next answer", 20);
    const read = await s.facts();
    await s.shot("home-after-read");
    await s.openMina();
    const kept = await composerDraft(composer, workspaceId);
    const focusAfter = await page.evaluate(() => !!document.activeElement?.closest?.(".home-issues"));
    await s.shot("conversation-draft-kept");
    assert.equal(kept, draft, "the conversation's draft is as it was");
    assert.equal(read.count, before.count, "the Home button's count is as before");
    await s.reloadHome();
    await s.goHome();
    await page.waitForTimeout(1200);
    assert.equal(await strip.count(), 0, "read on Core: gone after a reload too");
    check("desktop #1, #5, #12: Read, drawn whole, sends one receipt and Core reads the issue; the strip leaves on Core's next answer; the conversation's draft is as it was",
      { receipt: { body: receipt.body, answer: receipt.answer }, countAfter: read.count, draftKept: kept === draft, focusInStrip: focusAfter });
    await s.context.close();
  }

  // ================================ Phone 390×844 ================================
  {
    const s = await session("phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const { page, strip, reportPage, composer } = s;
    await inTurn(() => brief([put("The Jan 4 issue: three synthetic stories.", issueOf("2027-01-04", "A synthetic chip rule takes effect"), { title: LONG })]));
    await page.goto(base + "/");
    await s.openMina();
    const draft = "Phone draft: ask about the export before the weekly.";
    await s.tap(composer);
    await page.keyboard.type(draft);
    assert.equal(await composerDraft(composer, workspaceId), draft);
    await s.goHome();
    await strip.waitFor({ timeout: 20_000 });
    await page.waitForTimeout(600);
    const shown = await s.stripFacts();
    const f = await s.facts();
    assert.equal(shown.kicker, `${LONG} · Jan 4 issue · New`);
    assert.equal(shown.label, `New issue: ${LONG} Jan 4 issue`, "the whole name in the row's label");
    const laid = await s.laidOut("390, unfolded");
    assert.ok(shown.buttons.every((b) => b.height >= 38), JSON.stringify(shown.buttons));
    assert.ok(f.overflow <= 0, `nothing wider than the window: ${f.overflow}`);
    assert.deepEqual(f.order.slice(0, 3), ["home-needs-area", "home-issues", "home-projects"]);
    assert.ok(f.needs.bottom <= f.issues.top && f.issues.bottom <= f.projects.top, JSON.stringify(f));
    assert.ok(shown.width >= f.width - 48, `full width: ${shown.width} of ${f.width}`);
    assert.equal(f.count, "1");
    await strip.scrollIntoViewIfNeeded(); // below the open Ask on a phone: in view for the screenshot only
    await s.shot("strip-shown");
    check("phone #1: the Jan 4 issue between Needs you and the projects, full width, buttons at least 38 px, nothing wider than the window, the count unchanged",
      { strip: shown, laid, width: f.width, overflow: f.overflow, count: f.count });

    // #3: a draft takes the live place; Read opens the issue Core keeps, no receipt, the strip stays.
    await inTurn(() => brief([put("Draft of the Jan 11 issue, not out yet.", issueOf("2027-01-11", "Draft headline", "editing"), { title: LONG })]));
    await until(async () => (await weekly()).issue?.live === false, "Core to give the kept Jan 4 issue");
    await page.waitForTimeout(800);
    assert.ok((await s.stripFacts()).issue.endsWith("/2027-01-04"));
    await s.tap(strip.getByRole("button", { name: "Read this issue" }));
    await reportPage.locator(".report-head h1").waitFor();
    await page.waitForTimeout(1800);
    const text = await reportPage.innerText();
    assert.match(text, /The Jan 4 issue: three synthetic stories\./);
    assert.doesNotMatch(text, /Draft of the Jan 11 issue/);
    await s.shot("draft-in-live-opens-kept-issue");
    assert.equal(s.opened.length, 0, "the kept issue sends no receipt");
    await s.readBack();
    await s.reloadHome();
    await strip.waitFor({ timeout: 20_000 });
    assert.equal((await weekly()).issue.read, false);
    check("phone #3: with a draft in the live place, Read opens the Jan 4 issue Core keeps (never the draft); no receipt, the strip stays");

    // #11: Later on the phone, then the next issue comes out unfolded.
    await s.tap(strip.getByRole("button", { name: "Later" }));
    await page.locator(".home-issues .home-issue.is-slim").waitFor();
    const slim = await s.stripFacts();
    assert.ok(slim.buttons.every((b) => b.height >= 38), JSON.stringify(slim.buttons));
    assert.match(slim.line, /· Jan 4 issue unread ·/);
    const slimLaid = await s.laidOut("390, folded");
    assert.equal(slimLaid.rows, 1, "one line at 390");
    assert.equal(slimLaid.cover, false, "a phone's folded row leaves its cover out");
    await s.shot("later-slim");
    await inTurn(() => brief([put("The Jan 11 issue: what changed this week.", issueOf("2027-01-11", "A synthetic dataset doubles"), { title: LONG })]));
    await until(async () => (await s.stripFacts()).issue.endsWith("/2027-01-11"), "the Jan 11 issue on Home", 20);
    const next = await s.stripFacts();
    assert.equal(next.slim, false, "a new issue starts unfolded");
    assert.deepEqual(next.buttons.map((b) => b.text), ["Read this issue", "Later", "Past issues"]);
    const nextLaid = await s.laidOut("390, the next issue unfolded");
    await s.shot("next-issue-unfolded");
    check("phone #11: Later folds it to one line (390: the date and unread whole, the long name to an ellipsis, no cover, nothing under the button); the next issue (Jan 11) comes out unfolded with Past issues",
      { slim: slim.line, slimLaid, next: next.kicker, nextLaid });

    // #1, #5, #12 on the phone: Read, drawn whole, then back to the conversation, its draft as it was.
    await s.tap(strip.getByRole("button", { name: "Read this issue" }));
    await reportPage.locator(".report-head h1").waitFor();
    await until(async () => s.opened.length === 1, "the receipt once the issue is drawn whole", 20);
    assert.equal(s.opened[0].answer.issueRead, true, JSON.stringify(s.opened[0].answer));
    await s.shot("issue-read");
    await s.readBack();
    await until(async () => (await strip.count()) === 0, "the strip to leave on Core's next answer", 20);
    await s.shot("home-after-read");
    await s.openMina();
    const kept = await composerDraft(composer, workspaceId);
    await s.shot("conversation-draft-kept");
    assert.equal(kept, draft, "the conversation's draft is as it was");
    const w = await weekly();
    assert.deepEqual({ id: w.issue.id, read: w.issue.read }, { id: "2027-01-11", read: true });
    check("phone #1, #5, #12: Read sends one receipt, Core reads the Jan 11 issue, the strip leaves, and the conversation's draft is as it was",
      { receipt: { body: s.opened[0].body, answer: s.opened[0].answer }, draftKept: kept === draft });
    await s.context.close();
  }

  // ================================ The narrowest phone, 320×568, in Chinese and English ================================
  await inTurn(() => brief([put("1 月 18 日刊：本周合成数据的三条新闻。", issueOf("2027-01-18", "开源模型在长上下文评测中领先十二分，并公开全部权重与训练数据"), { title: LONG })]));
  for (const [name, locale, words] of [
    ["narrow-zh", "zh-CN", { date: "1 月 18 日刊", fresh: "新刊", unread: "未读", read: "阅读本期", later: "稍后", past: "往期" }],
    ["narrow-en", "en-US", { date: "Jan 18 issue", fresh: "New", unread: "unread", read: "Read this issue", later: "Later", past: "Past issues" }],
  ]) {
    const s = await session(name, { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale });
    const { page, strip } = s;
    await page.goto(base + "/");
    await s.goHome();
    await strip.waitFor({ timeout: 20_000 });
    await page.waitForTimeout(600);
    const shown = await s.stripFacts();
    const f = await s.facts();
    assert.equal(shown.kicker, `${LONG} · ${words.date} · ${words.fresh}`);
    assert.deepEqual(shown.buttons.map((b) => b.text), [words.read, words.later, words.past]);
    assert.ok(shown.buttons.every((b) => b.height >= 38), JSON.stringify(shown.buttons));
    assert.ok(f.overflow <= 0, `nothing wider than the window: ${f.overflow}`);
    const laid = await s.laidOut(`${name}, unfolded`);
    await strip.scrollIntoViewIfNeeded();
    await s.shot("strip-shown");
    await s.tap(strip.getByRole("button", { name: words.later }));
    await page.locator(".home-issues .home-issue.is-slim").waitFor();
    await page.waitForTimeout(300);
    const slim = await s.stripFacts();
    assert.equal(slim.line, `${LONG} · ${words.date} ${words.unread} · 开源模型在长上下文评测中领先十二分，并公开全部权重与训练数据`);
    assert.ok(slim.buttons.every((b) => b.height >= 38), JSON.stringify(slim.buttons));
    const slimLaid = await s.laidOut(`${name}, folded`);
    assert.equal(slimLaid.cover, false, "the folded row leaves its cover out");
    assert.ok((await s.facts()).overflow <= 0);
    await strip.scrollIntoViewIfNeeded();
    await s.shot("later-slim");
    // Cut, the line is whole in the app's tip while a pointer rests on it, never in a native title.
    assert.equal(await page.locator(".home-issue-line").getAttribute("title"), null);
    await page.locator(".home-issue-line").hover();
    const tip = page.locator(".tip").first();
    await tip.waitFor({ state: "visible", timeout: 5_000 });
    const tipText = (await tip.innerText()).replace(/\s+/g, " ").trim();
    for (const part of [LONG, `${words.date} ${words.unread}`, "开源模型在长上下文评测中领先十二分，并公开全部权重与训练数据"])
      assert.ok(tipText.includes(part), `the tip has "${part}": ${tipText}`);
    await s.shot("later-slim-tip");
    await page.mouse.move(1, 1);
    check(`${name} 320: unfolded and folded, the long name and headline end in an ellipsis; the date, its mark and every button whole, nothing under a button or out of the strip; the cut line whole in its tip`,
      { unfolded: { kicker: shown.kicker, laid }, folded: { line: slim.line, laid: slimLaid, tip: tipText } });
    await s.context.close();
  }

  assert.deepEqual(report.refused, [], "the page asked the network for nothing outside the lab Core");
  assert.deepEqual(report.pageErrors, [], "no page errors");
  report.passed = true;
} catch (error) {
  report.error = String(error?.stack ?? error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (coreProcess.exitCode === null) {
    try { process.kill(-coreProcess.pid, "SIGTERM"); } catch {}
    await until(async () => coreProcess.exitCode !== null || coreProcess.signalCode !== null, "Core to stop", 20).catch(() => {
      try { process.kill(-coreProcess.pid, "SIGKILL"); } catch {}
    });
  }
  report.facts.coreStopped = coreProcess.exitCode !== null || coreProcess.signalCode !== null;
  report.passed ??= false;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 1));
  console.log(`${report.passed ? "PASSED" : "FAILED"}: ${report.checks.length} checks, ${report.screenshots.length} screenshots`);
}
