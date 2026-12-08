// YN-271: mail that arrives mid-Turn, then the Agent's own tool call, in a
// real browser layout, in English and Chinese, at a desktop width and a
// phone's (393 px). Each mail is its own row naming who sent it, urgent mail
// says so, and the Agent's label, its tools (counted once) and its reply stay
// outside the mail: nothing folds a mail and a tool call into one row.
// Production bundle in an isolated browser with an explicit API fixture; no
// Core, daily window or writes. Screenshots are taken before the assertions,
// so a build from before the change still leaves its pictures.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { emptyHome, idleJobsBudget, noCiRuns, noConversationInputs, noJobs, noLiveCi, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Name where the screenshots go");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { checks: [], errors: [], unexpected: [], shots: [] };
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};

const agent = {
  id: "a", name: "Dev Lead", status: "working", harness: "codex", cwd: "/fixture", model: "test-model",
  settings: {}, color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1,
};
const user = (id, text, by, extra = {}) => ({ id, type: "userMessage", content: [{ type: "text", text }], _yuzunoInput: by, ...extra });
const reply = (id, text, phase = "final_answer") => ({ id, type: "agentMessage", phase, text });
const mail = (id, seq, name, priority) => user(id, `Mail ${seq}`, "peer", {
  _yuzunoSource: "peer",
  _yuzunoMailbox: { version: 1, recipientId: "a", afterSeq: seq - 1, throughSeq: seq, memberSeqs: [seq], messageCount: 1, priority,
    groups: [{ kind: "peer", name, count: 1, status: "" }] },
});
const peerRead = (id, status = "completed") => ({ id, type: "mcpToolCall", server: "yuzuno", tool: "peer_read", status,
  arguments: { priority: "urgent" }, ...(status === "completed" ? { result: { content: [{ type: "text", text: "1 message" }] } } : {}) });
// Earlier: two mails in a row, then the Agent's tools (one failed) and its reply.
const earlier = {
  id: "t1", status: "completed", items: [
    user("u1", "Check the lab host results.", "you"),
    reply("r1", "Both hosts reconnected and fetched the original round's tool results."),
    mail("m1", 11, "YN-263 · Claude (lab)", "normal"),
    mail("m2", 12, "YN-264 · OpenCode (lab)", "normal"),
    peerRead("c1"),
    { id: "c2", type: "commandExecution", command: "npm run typecheck", status: "failed", exitCode: 2, aggregatedOutput: "error" },
    reply("r2", "Typecheck failed on the lab branch; reported back."),
  ],
};
// Now, as in R-85's picture: a commentary reply, an urgent mail, then the
// Agent reads it while its Turn runs.
const current = {
  id: "t2", status: "inProgress", items: [
    user("u2", "Next, check a full Core restart.", "you"),
    reply("r3", "本机 Claude 和 dsh 都跑出了实际结果：控制端断开再连，两者都取回了原回合的工具结果。接下来核对完整 Core 重启时有没有同样的表现。", "commentary"),
    mail("m3", 13, "YN-266 · Codex (lab)", "urgent"),
    peerRead("c3", "inProgress"),
  ],
};
const turns = [earlier, current];
const detail = {
  agent, pending: [], messageReceipts: [], artifacts: [], turns,
  conversation: {
    index: turns.map((turn, i) => ({ id: turn.id, status: turn.status, number: i + 1, itemCount: turn.items.length })), questions: [], nativeClientIds: [],
    start: JSON.stringify([earlier.id, "u1"]), end: JSON.stringify([current.id, "c3"]), hasBefore: false, hasAfter: false,
    totalItems: turns.reduce((n, turn) => n + turn.items.length, 0),
  },
};

const words = {
  en: { urgent: "Urgent", steps: (n) => `${n} tool step${n === 1 ? "" : "s"}`, failed: "1 failed", working: "Working" },
  "zh-Hans": { urgent: "紧急", steps: (n) => `${n} 个工具步骤`, failed: "1 个失败", working: "工作中" },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
let page;
try {
  for (const language of ["en", "zh-Hans"]) for (const [width, height] of [[1360, 900], [393, 852]]) {
    const name = `${language}-${width}`;
    page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    await page.addInitScript((language) => {
      window.EventSource = class { close() {} };
      localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "dark", fontSize: 18, palette: "garden" }));
      localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
      localStorage.setItem("yuzuno.selected", JSON.stringify("a"));
    }, language);
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      assert.equal(url.hostname, "yuzuno-mail-author.test");
      assert.equal(request.method(), "GET", `No writes: ${request.method()} ${url.pathname}`);
      const json = {
        "/api/agents/a": detail,
        "/api/agents/a/conversation/inputs": noConversationInputs,
        "/api/workspace": { workspace: { id: "ws-mail-author" }, agents: [agent], runtime: { connected: true }, defaultCwd: "/fixture" },
        "/api/updates": unmanagedUpdates,
        "/api/jobs/budget": idleJobsBudget,
        "/api/jobs": noJobs,
        "/api/jobs/live": noLiveJobs,
        "/api/ci": noCiRuns,
        "/api/ci/live": noLiveCi,
        "/api/reviews": noReviews,
        "/api/catchup": { items: [], generatedAt: "", source: "records", coverage: { fromSeq: 0, toSeq: 0 } },
        "/api/home": emptyHome,
        "/api/home/needs": { generatedAt: emptyHome.generatedAt, needsYou: [] },
        "/api/waits/live": { agents: {} },
      }[url.pathname];
      if (json) return route.fulfill({ json });
      // Account allowances: answered as an older Core does, which the app then asks no more.
      if (url.pathname === "/api/routing/allowances") return route.fulfill({ status: 404, json: { error: "not found" } });
      if (url.pathname.startsWith("/api/")) {
        report.unexpected.push(url.pathname);
        return route.fulfill({ json: {} });
      }
      const file = resolve(dist, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
      assert.ok(file.startsWith(dist + "/"));
      return route.fulfill({
        body: await readFile(file),
        contentType: { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".woff2": "font/woff2", ".svg": "image/svg+xml" }[extname(file)],
      });
    });
    page.on("pageerror", (error) => report.errors.push(`${name}: ${error.message}`));
    await page.goto("http://yuzuno-mail-author.test/");
    const turn = page.locator('[id="turn-t2"]');
    await turn.waitFor({ state: "attached" });
    // At a phone's width the list comes first; the reader opens the Agent.
    if (!(await turn.isVisible())) await page.locator('.agent-row[data-agent-id="a"] .agent-select').click();
    await turn.waitFor({ state: "visible" });
    await page.locator('[data-item-id="m3"]').waitFor({ state: "visible" });
    // Pictures first: of the running Turn as in R-85, and of the earlier one.
    await turn.scrollIntoViewIfNeeded();
    await turn.screenshot({ path: resolve(output, `${name}-current.png`) });
    await page.locator('[id="turn-t1"]').scrollIntoViewIfNeeded();
    await page.locator('[id="turn-t1"]').screenshot({ path: resolve(output, `${name}-earlier.png`) });

    const w = words[language];
    const facts = await page.evaluate(([one, two]) => {
      const text = (node) => node?.textContent.replace(/\s+/g, " ").trim() ?? null;
      const follows = (a, b) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      const turnFacts = (id, mails, tools) => {
        const turn = document.getElementById(`turn-${id}`);
        const notices = mails.map((m) => turn.querySelector(`[data-item-id="${m}"] .mailbox-notice`));
        const last = notices.at(-1);
        const label = [...turn.querySelectorAll(".agent-message .message-label")].find((node) => follows(last, node));
        const activity = turn.querySelector(".tool-activity");
        const box = (node) => { const r = node.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) }; };
        return {
          folds: turn.querySelectorAll(".collaboration-fold").length,
          mails: notices.map((notice) => notice && {
            summary: text(notice.querySelector("summary")),
            folded: !!notice.parentElement.closest("details"),
            urgent: text(notice.querySelector(".mailbox-priority")),
            name: notice.querySelector(".mailbox-name") && box(notice.querySelector(".mailbox-name")),
          }),
          label: label && { text: text(label), inside: !!label.closest("details, .user-message") },
          tools: activity && {
            folded: !!activity.parentElement.closest("details"),
            parts: [...activity.querySelectorAll(":scope > summary .tool-overview-part")].map(text),
          },
          order: follows(last, label) && follows(label, activity),
          stepCounts: (turn.textContent.match(new RegExp(tools, "g")) || []).length,
        };
      };
      const pane = document.querySelector(".conversation-scroll");
      return {
        overflow: { page: document.documentElement.scrollWidth - document.documentElement.clientWidth, pane: pane ? pane.scrollWidth - pane.clientWidth : null },
        width: window.innerWidth,
        current: turnFacts("t2", ["m3"], one),
        earlier: turnFacts("t1", ["m1", "m2"], two),
        // Space above the first of two mails (after a reply's actions), and between them.
        spacing: (() => {
          const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
          const [reply, first, second] = ['[data-item-id="r1"]', '[data-item-id="m1"] .mailbox-notice', '[data-item-id="m2"] .mailbox-notice'].map(rect);
          return reply && first && second ? { above: Math.round(first.top - reply.bottom), between: Math.round(second.top - first.bottom) } : null;
        })(),
      };
    }, [w.steps(1), w.steps(2)]);
    report.shots.push({ name, ...facts });

    for (const [key, turnFacts] of Object.entries({ current: facts.current, earlier: facts.earlier })) {
      assert.equal(turnFacts.folds, 0, `${name} ${key}: no row folds mail and tools together`);
      assert.ok(turnFacts.mails.every((m) => m && !m.folded), `${name} ${key}: each mail is in view, outside any fold`);
      assert.ok(turnFacts.label && !turnFacts.label.inside && turnFacts.label.text.includes("Dev Lead"), `${name} ${key}: the Agent's label follows the mail, outside it`);
      assert.ok(turnFacts.tools && !turnFacts.tools.folded, `${name} ${key}: the tools keep their own row, outside any fold`);
      assert.ok(turnFacts.order, `${name} ${key}: mail, then the Agent's label, then its tools`);
      assert.equal(turnFacts.stepCounts, 1, `${name} ${key}: the steps are counted once`);
    }
    check(`${name}: mail and the Agent's tools are separate rows, in order, each step counted once`);
    assert.match(facts.current.mails[0].summary, /YN-266 · Codex \(lab\)/);
    assert.equal(facts.current.mails[0].urgent, w.urgent);
    assert.ok(facts.current.label.text.includes(w.working), `${name}: the running Agent says it is working, outside the mail`);
    assert.equal(facts.current.tools.parts[0], w.steps(1));
    check(`${name}: R-85's case reads as "YN-266 sent urgent mail", then "Dev Lead is working and calls peer_read"`);
    assert.match(facts.earlier.mails[0].summary, /YN-263 · Claude \(lab\)/);
    assert.match(facts.earlier.mails[1].summary, /YN-264 · OpenCode \(lab\)/);
    assert.ok(facts.earlier.mails.every((m) => m.urgent === null), `${name}: normal mail says nothing of its priority`);
    assert.equal(facts.earlier.tools.parts[0], w.steps(2));
    assert.ok(facts.earlier.tools.parts.includes(w.failed), `${name}: the failed step is said on the tools' own row`);
    assert.ok(facts.spacing && facts.spacing.above >= 8 && facts.spacing.between <= 4, `${name}: adjacent mails sit close, with room above them ${JSON.stringify(facts.spacing)}`);
    check(`${name}: adjacent mails each keep their sender and sit close together; the failure is on the tools' row`, { spacing: facts.spacing });
    for (const m of [...facts.current.mails, ...facts.earlier.mails])
      assert.ok(m.name && m.name.width > 0 && m.name.right <= facts.width, `${name}: each sender's name is in view`);
    assert.ok(facts.overflow.page <= 0 && (facts.overflow.pane === null || facts.overflow.pane <= 0), `${name}: nothing scrolls sideways ${JSON.stringify(facts.overflow)}`);
    check(`${name}: senders stay in view and nothing scrolls sideways`);
    await page.close();
    page = undefined;
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.unexpected.filter((path) => !/^\/api\/agents\/a\//.test(path)), []);
  check("no page errors, and no API read outside the fixture but the Agent's own");
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = String(error?.stack || error);
  if (page) await page.screenshot({ path: resolve(output, "failed.png") }).catch(() => {});
  throw error;
} finally {
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
