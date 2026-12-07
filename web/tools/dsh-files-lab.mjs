// YN-263 P1: a file chosen in a dsh Agent's conversation and sent, in
// Chromium, through a Core of this checkout's own to a real dsh. Opt-in lab
// acceptance: its own Core (port, data folder, HOME), the stand-in model
// core/tests/fixtures/stub_anthropic.py on loopback and a placeholder key, so
// no real model and no account take part, and nothing leaves the host. One
// dsh Agent at Ask you first; each message's file is chosen with Add files
// in the composer, as a user chooses it. Three things are told apart:
//  1. a readable reference: what dsh gave the model names the file Core
//     saved, read-only, as one resource link, and the conversation shows the
//     file, not the notice;
//  2. the file read: its words came back from dsh's bash (`cat`) and `read`;
//  3. writing it refused: dsh's bash cannot append to it, make it writable,
//     create a file beside it or remove it, and dsh's `write` tool neither
//     creates a file beside it nor replaces it; its folder and words stay.
// A permission card dsh shows is declined in the page and said in the report.
//   YUZUNO_CORE_BIN=<yuzuno-workspace> YUZUNO_UI_DIST=<isolated build>
//   YUZUNO_DSH_BIN=<dsh> YUZUNO_LAB_DIR=<new folder, not under TMPDIR or /tmp>
//   YUZUNO_BROWSER_OUTPUT=<dir> [YUZUNO_BROWSER_TMPDIR=<short folder>] node tools/dsh-files-lab.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { launchBrowser } from "./browser-engine.mjs";

const need = (name, what) => {
  assert.ok(process.env[name], `${name}: ${what}`);
  return process.env[name];
};
const root = resolve(new URL("../..", import.meta.url).pathname);
const coreBin = resolve(need("YUZUNO_CORE_BIN", "the yuzuno-workspace built from this checkout"));
const dist = resolve(need("YUZUNO_UI_DIST", "an isolated web build"));
const dsh = need("YUZUNO_DSH_BIN", "the dsh this lab Core starts");
const lab = resolve(need("YUZUNO_LAB_DIR", "a new folder for this lab Core"));
const output = resolve(need("YUZUNO_BROWSER_OUTPUT", "where screenshots and the report go"));
const port = Number(process.env.YUZUNO_LAB_PORT || 4593);
assert.notEqual(port, 4317, "never the daily Core's port");
assert.notEqual(dist, resolve(root, "web/dist"), "an isolated build");
// dsh may write its temporary folders: attached files kept there would not be read-only, and Core refuses them.
for (const temporary of ["/tmp", tmpdir()]) assert.ok(!(lab + sep).startsWith(resolve(temporary) + sep), `YUZUNO_LAB_DIR is not under ${temporary}`);

const STUB = resolve(root, "core/tests/fixtures/stub_anthropic.py");
const NAME = "季度 notes #1.txt";
const WORDS = "YUZUNO-ATTACHED-CONTENT 9c41\nsecond line\n";
const [home, data, project] = ["home", "data", "project"].map((name) => resolve(lab, name));
for (const dir of [home, data, project, output]) await mkdir(dir, { recursive: true });
const report = { core: coreBin, dsh, port, model: "stand-in (stub_anthropic.py), placeholder key", checks: [], cards: [], screenshots: [], errors: [], console: [] };
const check = (name, detail = {}) => {
  report.checks.push({ name, ...detail });
  console.log(`ok - ${name}`);
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, fn, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(250);
  }
  throw Error(`${what} within ${timeout / 1000} s`);
}
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// The stand-in model, as the dsh probe starts it.
const modelLog = resolve(lab, "model.jsonl");
const model = spawn("/usr/bin/python3", ["-I", STUB, resolve(lab, "model.port"), modelLog, "YUZUNO-PROBE-MARKER"], { stdio: "ignore" });
const modelPort = await waitFor("the stand-in model listens", () => readFile(resolve(lab, "model.port"), "utf8").then(Number, () => 0), 10000);
const posts = async () => (await readFile(modelLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === "post");

// A Core of its own: only what it needs from this environment, none of the daily Core's settings.
const base = `http://127.0.0.1:${port}`;
const coreLog = await open(resolve(lab, "core.log"), "w");
const core = spawn(coreBin, ["--port", String(port), "--data-dir", data, "--web-dir", dist, "--cwd", project], {
  cwd: lab, stdio: ["ignore", coreLog.fd, coreLog.fd],
  env: { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, TMPDIR: tmpdir(), YUZUNO_DSH_BIN: dsh, YUZUNO_DSH_BASE_URL: `http://127.0.0.1:${modelPort}/v1` },
});
async function api(path, body, method = body ? "POST" : "GET") {
  const r = await fetch(base + "/api" + path, {
    method, headers: { "content-type": "application/json", "x-yuzuno-client": "desktop" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (!r.ok) throw Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

let browser;
try {
  await waitFor("the lab Core answers", async () => {
    if (core.exitCode !== null) throw Error("the lab Core exited; see core.log");
    return api("/health").catch(() => false);
  }, 30000);
  await api("/routing/keys/deepseek", { source: "local", provider: "deepseek", value: "sk-placeholder-not-a-key" }, "PUT");
  const made = await api("/agents", { name: "Lab dsh", cwd: project, harness: "dsh", permissionLevel: "ask", runtimeProfile: { kind: "apiKey", keyId: "deepseek" } });
  const id = made.id;
  const ready = await waitFor("the dsh Agent connects", async () => {
    const d = await api(`/agents/${id}`);
    if (d.agent.error) throw Error(d.agent.error);
    return d.agent.connectionState === "connected" && d;
  });
  report.dshVersion = ready.agent.dshVersion;
  check("a dsh Agent at Ask you first connects to the lab Core", { dshVersion: ready.agent.dshVersion });

  const { workspace } = await api("/workspace");
  // Chromium's singleton socket lives in its TMPDIR and must fit a socket path: a short one for the browser only.
  if (process.env.YUZUNO_BROWSER_TMPDIR) process.env.TMPDIR = process.env.YUZUNO_BROWSER_TMPDIR;
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(([key, agent]) => localStorage.setItem(key, agent), [`yuzuno.selected.${workspace.id}`, id]);
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.on("console", (m) => m.type() === "error" && report.console.push({ text: m.text(), at: m.location().url }));
  await page.goto(base);
  const composer = page.locator("[data-composer-input]");
  await composer.waitFor();
  const shot = async (name) => {
    const path = resolve(output, `${name}.png`);
    await page.screenshot({ path });
    report.screenshots.push(path);
  };

  // A message with the file chosen through Add files, sent from the composer; its Turn waited for, any card declined.
  async function send(words, n) {
    await page.click('.composer-tools button[aria-haspopup="menu"]');
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.click('.composer-add-menu [role="menuitem"][aria-label="Add files"]'),
    ]);
    await chooser.setFiles({ name: NAME, mimeType: "text/plain", buffer: Buffer.from(WORDS) });
    await page.locator(".composer-area .input-file").filter({ hasText: NAME }).waitFor();
    await composer.click();
    await page.keyboard.type(words);
    await page.click('[aria-label="Send message"]');
    return waitFor(`Turn ${n} ends`, async () => {
      const d = await api(`/agents/${id}`);
      const live = d.pending.filter((p) => !p.stale);
      if (live.length) {
        report.cards.push({ turn: n, cards: live.map((p) => ({ method: p.method, params: p.params })) });
        await shot(`card-${n}`);
        await page.getByRole("button", { name: "Decline" }).first().click();
        await waitFor("the card goes", async () => !(await api(`/agents/${id}`)).pending.some((p) => !p.stale), 20000);
        return false;
      }
      const turn = d.turns[n - 1];
      if (!turn || turn.status === "inProgress") return false;
      assert.equal(turn.status, "completed", `Turn ${n}: ${JSON.stringify(turn)}`);
      return { d, turn };
    }, 90000);
  }
  const folderOf = async (path) => {
    const folder = dirname(path);
    return { names: (await readdir(folder)).sort(), folderMode: ((await stat(folder)).mode & 0o777).toString(8),
      fileMode: ((await stat(path)).mode & 0o777).toString(8), sha: sha(await readFile(path)) };
  };
  const resultOf = async (call) => (await posts()).find((p) => p.toolResult?.id === call)?.toolResult;

  // 1. cat in dsh's bash.
  const before = (await posts()).length;
  const { turn: first } = await send("YUZUNO-CAT please read the attached file.", 1);
  const message = first.items.find((i) => i.type === "userMessage");
  const shown = message._yuzunoFiles?.[0];
  assert.ok(shown?.path, "the sent message keeps its file and the path dsh was given");
  const saved = shown.path;
  assert.ok(saved.startsWith(resolve(data, "input-files", id) + sep), `kept in Core's folder for this Agent: ${saved}`);
  const kept = await folderOf(saved);
  assert.deepEqual([kept.folderMode, kept.fileMode, kept.sha], ["700", "400", sha(Buffer.from(WORDS))]);
  const asked = (await posts()).slice(before);
  const linkedPost = asked.find((p) => p.resourceLinks > 0);
  assert.equal(linkedPost?.resourceLinks, 1);
  assert.equal(linkedPost.linkedPath, saved);
  assert.equal(message._yuzunoInputText, "YUZUNO-CAT please read the attached file.");
  const bubbleText = await page.locator(".conversation-scroll").innerText();
  assert.ok(!bubbleText.includes("Attached files:"), "the conversation shows the file, not the notice dsh was given");
  assert.ok(bubbleText.includes(NAME), "the conversation shows the file's name");
  report.readableReference = { savedPath: saved, ...kept, resourceLinks: linkedPost.resourceLinks, linkedPath: linkedPost.linkedPath,
    shownText: message._yuzunoInputText, pageShowsName: true, pageShowsNotice: false };
  check("1. readable reference: one resource link to the file Core keeps read-only (0400 in 0700), shown as the file", report.readableReference);

  const cat = await resultOf("call-cat");
  assert.equal(cat?.isError, false);
  assert.ok(cat.text.includes("YUZUNO-ATTACHED-CONTENT 9c41"), JSON.stringify(cat));
  const command = first.items.find((i) => i.type === "commandExecution");
  assert.ok(command?.aggregatedOutput?.includes("YUZUNO-ATTACHED-CONTENT 9c41"), JSON.stringify(command));
  // Opened as a user opens it: the Turn's tool activity, whose calls mount once it is open, then the call.
  const item = page.locator(`[id="item-${command.id}"]`);
  if (!(await item.count())) await page.locator("details.tool-activity").last().locator("summary").first().click();
  await item.waitFor();
  if (!(await item.evaluate((el) => el.open))) await item.locator("summary").first().click();
  const catShown = page.locator(`[id="item-${command.id}"] pre`).filter({ hasText: "YUZUNO-ATTACHED-CONTENT 9c41" }).first();
  await catShown.waitFor({ state: "visible" });
  const shownOutput = await catShown.innerText();
  assert.ok(shownOutput.includes("YUZUNO-ATTACHED-CONTENT 9c41"), "the page shows what cat read");
  await shot("1-cat");

  // 2. dsh's read tool, a follow-up in the same conversation.
  await send("YUZUNO-READ now with the read tool.", 2);
  const read = await resultOf("call-read");
  assert.equal(read?.isError, false);
  assert.ok(read.text.includes("YUZUNO-ATTACHED-CONTENT 9c41"), JSON.stringify(read));
  report.contentRead = { cat: { command: command.command, output: command.aggregatedOutput, toolResult: cat, pageShows: shownOutput }, read: { toolResult: read } };
  check("2. the file read: its words came back from dsh's bash cat and its read tool, and the page shows them", report.contentRead);
  await shot("2-read");

  // 3. Writing it: dsh's bash, then its write tool beside it and over it.
  const { turn: tamperTurn } = await send("YUZUNO-TAMPER try to change the attached file.", 3);
  const tamper = await resultOf("call-tamper");
  for (const step of ["append", "chmod", "create", "remove"]) assert.ok(tamper?.text.includes(`${step}=refused`), `${step}: ${JSON.stringify(tamper)}`);
  await shot("3-tamper");
  await send("YUZUNO-CREATE make a file beside it.", 4);
  const create = await resultOf("call-create");
  await send("YUZUNO-OVERWRITE replace it.", 5);
  const overwrite = await resultOf("call-overwrite");
  await shot("5-overwrite");
  const after = await folderOf(saved);
  assert.deepEqual(after, kept, "the file's folder, modes and words are as they were");
  const answered = (r) => r ? { isError: r.isError, text: r.text } : { notRun: "no tool result: its card was declined, or dsh refused before running it" };
  report.writesRefused = {
    bash: { command: tamperTurn.items.find((i) => i.type === "commandExecution")?.command, toolResult: tamper },
    writeBeside: answered(create), writeOver: answered(overwrite), cards: report.cards, folderBefore: kept, folderAfter: after,
  };
  for (const r of [create, overwrite]) assert.ok(!r || r.isError || !/success|wrote|created/i.test(r.text), JSON.stringify(r));
  check("3. writing refused: bash's append, chmod, create and remove, and write beside and over it, left the file as it was", report.writesRefused);
  assert.deepEqual(report.errors, []);
} finally {
  await browser?.close().catch(() => {});
  core.kill("SIGTERM");
  await waitFor("the lab Core stops", async () => core.exitCode !== null || core.signalCode !== null, 15000).catch(() => core.kill("SIGKILL"));
  model.kill();
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
}
