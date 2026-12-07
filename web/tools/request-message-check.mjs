// R-73 (YN-260): a request's messages in the conversation, in the app against an explicit synthetic fixture (no
// Core, no Agent; nothing is sent). The front desk's conversation is opened the normal way, from its Agent, at
// 1280×860 and on a 390×844 phone, in English and Chinese:
//  - history: R-72's follow-up #3, as the conversation read it, is a request card: the Project, the number and kind,
//    the user's words with their line break; no UUID or routing instructions until Original message is opened,
//    which shows the message exactly as sent;
//  - live: R-73 arrives as Core streams it (agent.changed, the detail read again) and is a request card at once;
//    a streamed copy of it without Core's marks (agent.item) leaves it one; the running Turn's pin shows the
//    user's words, not Core's head (YN-260);
//  - baseline: the same detail with no `_yuzunoRequest` (what a Core before this change sends) shows each message
//    as its text, as before;
//  - nothing is wider than the window, and a phone's actions are 44 px targets.
// Screenshots of each, the cards alone and the conversation, go to YUZUNO_CHECK_OUTPUT. Chromium only.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_CHECK_OUTPUT=<dir> node tools/request-message-check.mjs
import { createServer } from "node:http";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";
import { emptyHome, idleJobsBudget, noCiRuns, noConversationInputs, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

if (!process.env.YUZUNO_UI_DIST) throw new Error("Use an isolated build (YUZUNO_UI_DIST)");
const dist = await realpath(process.env.YUZUNO_UI_DIST);
if (dist === (await realpath("dist").catch(() => null))) throw new Error("Use an isolated build, never web/dist.");
if (!process.env.YUZUNO_CHECK_OUTPUT) throw new Error("Say where the report and screenshots go (YUZUNO_CHECK_OUTPUT)");
const output = resolve(process.env.YUZUNO_CHECK_OUTPUT);

// Synthetic identities, shaped as Core writes them.
const WORKSPACE = "0f0e0d0c-1111-4222-8333-444455556666";
const PROJECT = "9a8b7c6d-5555-4666-8777-888899990000";
const where = `(Workspace ${WORKSPACE}, Project ${PROJECT})`;
const base = { cwd: "/fixture", model: "test", color: "green", status: "idle", createdAt: "2026-12-07", updatedAt: "2026-12-07",
  unreadCount: 0, pendingCount: 0, lastSeq: 30, reviewedSeq: 30, harness: "claude", settings: {}, rev: 10 };
const agents = [{ ...base, id: "desk", name: "Dev Lead", goal: "Front desk", projectId: PROJECT }];
const projects = [{ id: PROJECT, name: "atlas-notes", defaultDirs: {}, archivedAt: null, createdAt: "", updatedAt: "" }];
// R-72's follow-up #3 as Core composed it before YN-260 (a stored record), and R-73 as a new request in
// project_requests.rs request_head's words since.
const followHead = `Follow-up #3 to request R-72 from the user, in the project atlas-notes ${where}. You reply for the project, where the user reads it: project_route with request R-72, your note as the reply and replyTo [3] (no title or routes needed); a card, result or report is no reply. A follow-up after R-72's work ended takes back what it delivered: Core makes it the user's to accept again only once something new is delivered for it (a task of it set done or cancelled, or an answer route), never by your reply or by joining a task that ended before; with no card, your reply naming this follow-up is its answer. Only if the user asks for it as a request of its own: project_route with request R-72, your note and splitFollowUp 3 opens it, in their words, as the next request. Its tasks and who answers for each now: YN-259 (Dev Lead); ask them yourself for what you need (task_comment with notifyAgentId, or peer_send), never send the user to them. The user's words travel as they are:`;
const followWords = "所以你现在觉得 request 是不是算是 report/ask 的完全上位替代？是不是应该取消 report/ask 的形式，直接全部改用 request/followup/delivery？\n如果改用，这个 confirm done 的形态你觉得要不要允许 agent 直接提出几个 followup options 给用户？";
const requestHead = "Request R-73 from the user to project atlas-notes. Route or answer it with project_route. The user's words, verbatim:";
const requestWords = "这套内容也要和其他回复到会话的 yuzuno 信息一样做一个 ui。";
const sent = (head, words) => `${head}\n\n${words}`;
const mark = (head, words, fields) => ({ projectId: PROJECT, workspaceId: WORKSPACE, projectName: "atlas-notes", ...fields,
  wordsAt: head.length + 2, wordsLength: words.length });
const message = (id, head, words, fields, marked) => ({ id, type: "userMessage", clientId: `c-${id}`, content: [{ type: "text", text: sent(head, words) }],
  _yuzunoInput: "home", ...(marked ? { _yuzunoRequest: mark(head, words, fields) } : {}) });
const history = (marked) => ({ id: "t1", status: "completed", items: [
  message("i-follow", followHead, followWords, { request: 72, kind: "followUp", followUp: 3 }, marked),
  { id: "r1", type: "agentMessage", phase: "final_answer", text: "收到，我会在 R-72 下回复这次追问。" },
] });
const live = (marked) => ({ id: "t2", status: "inProgress", items: [message("i-request", requestHead, requestWords, { request: 73, kind: "request" }, marked)] });
// While R-73's Turn runs, its Agent is working: the app pins that Turn's request.
const listed = ({ withLive }) => agents.map((agent) => ({ ...agent, status: withLive ? "working" : "idle" }));
const detailOf = ({ marked, withLive }) => ({ agent: { ...listed({ withLive })[0], rev: withLive ? 11 : 10 }, turns: [history(marked), ...(withLive ? [live(marked)] : [])],
  pending: [], artifacts: [] });

const report = { task: "YN-260", request: "R-73", dist, checks: [], failures: [], errors: [], writes: [], shots: [] };
const ok = (name, cond, detail) => {
  (cond ? report.checks : report.failures).push({ name, detail });
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : ` ${JSON.stringify(detail).slice(0, 900)}`}`);
};
// What the fixture answers now, and the open event streams to push to.
const state = { marked: true, withLive: false };
const streams = new Set();
const push = (event) => { for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`); };
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      if (url.pathname === "/api/events") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(": fixture\n\n");
        streams.add(response);
        request.on("close", () => streams.delete(response));
        return;
      }
      for await (const _ of request);
      const repositories = request.method === "POST" && url.pathname === "/api/collaboration/github_repositories";
      if (request.method !== "GET" && !repositories && !(request.method === "PUT" && url.pathname === "/api/agents/desk/reading"))
        report.writes.push(`${request.method} ${url.pathname}`);
      const body = url.pathname === "/api/workspace"
        ? { workspace: { id: WORKSPACE }, projects, agents: listed(state), runtime: { connected: true }, defaultCwd: "/fixture" }
        : url.pathname === "/api/home" ? emptyHome
          : url.pathname === "/api/updates" ? unmanagedUpdates
          : url.pathname === "/api/jobs" ? noJobs
          : url.pathname === "/api/jobs/live" ? noLiveJobs
          : url.pathname === "/api/jobs/budget" ? idleJobsBudget
          : url.pathname === "/api/ci/runs" ? noCiRuns
          : url.pathname === "/api/reviews" ? noReviews
          : url.pathname === "/api/agents/desk/inputs" ? noConversationInputs
          : url.pathname === "/api/catchup" ? { items: [], generatedAt: "", source: "records", coverage: { fromSeq: 0, toSeq: 0 } }
          : url.pathname === "/api/agents/desk" ? detailOf(state)
          : url.pathname === "/api/collaboration/github_repositories" ? { repositories: [], links: [] }
            : request.method === "PUT" ? { accepted: true } : {};
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
      return;
    }
    const file = resolve(dist, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
    if (!file.startsWith(dist + sep)) throw new Error("outside");
    const content = await readFile(file);
    response.writeHead(200, { "Content-Type": { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" }[extname(file)] || "application/octet-stream" });
    response.end(content);
  } catch (error) {
    response.writeHead(404);
    response.end(String(error));
  }
});

const words = {
  en: { source: (title) => `From Home·${title}·atlas-notes`, follow: "R-72 · Follow-up #3", request: "R-73 · New request",
    actions: ["Copy words", "Original message", "Open R-72"], phoneActions: ["Copy words", "Open R-72", "Original message"], original: "Original message" },
  zh: { source: (title) => `来自 Home·${title}·atlas-notes`, follow: "R-72 · 追问 #3", request: "R-73 · 新请求",
    actions: ["复制原话", "原始消息", "打开 R-72"], phoneActions: ["复制原话", "打开 R-72", "原始消息"], original: "原始消息" },
};
const protocol = [WORKSPACE, PROJECT, "project_route", "replyTo", "splitFollowUp", "task_comment", "travel as they are", "verbatim"];
/** What a request card shows, read from the page. */
const cardOf = (page, id) => page.evaluate((id) => {
  const card = document.querySelector(`.user-message[data-item-id="${id}"] .request-message`);
  const text = document.querySelector(`.user-message[data-item-id="${id}"] .user-text`)?.textContent ?? null;
  if (!card) return { card: false, text };
  const actions = [...card.querySelectorAll(":scope > footer > button")];
  return { card: true, text: card.textContent, source: card.querySelector(".home-reply-source")?.textContent,
    words: card.querySelector(".request-message-words")?.textContent, whiteSpace: getComputedStyle(card.querySelector(".request-message-words")).whiteSpace,
    actions: actions.map((b) => b.textContent.trim()), heights: actions.map((b) => Math.round(b.getBoundingClientRect().height)),
    width: Math.round(card.getBoundingClientRect().width) };
}, id);
const overflow = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);

let browser;
try {
  await mkdir(output, { recursive: true });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
  for (const lang of ["en", "zh"]) {
    for (const device of [{ name: "desktop", viewport: { width: 1280, height: 860 } }, { name: "phone", viewport: { width: 390, height: 844 }, phone: true }]) {
      const tag = `${lang}-${device.name}`;
      const t = words[lang];
      for (const run of ["baseline", "card"]) {
        Object.assign(state, { marked: run === "card", withLive: false });
        const context = await browser.newContext({ viewport: device.viewport, locale: lang === "zh" ? "zh-CN" : "en-US",
          hasTouch: !!device.phone, isMobile: !!device.phone, deviceScaleFactor: device.phone ? 2 : 1 });
        const page = await context.newPage();
        page.on("pageerror", (e) => report.errors.push(`${tag} ${run}: ${e.message}`));
        await page.addInitScript((language) => {
          localStorage.setItem("yuzuno.selected", JSON.stringify("desk"));
          localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
        }, lang === "zh" ? "zh-Hans" : "en");
        const shoot = async (name, locator) => {
          const file = `${tag}-${name}.png`;
          await (locator ?? page).screenshot({ path: resolve(output, file) });
          report.shots.push(file);
        };
        try {
          await page.goto(`http://127.0.0.1:${server.address().port}/`);
          // A phone may open on its Agent list: the front desk is opened from it, as a person would.
          await page.locator('.app.phone-list .agent-row, [data-item-id="r1"]').first().waitFor({ timeout: 15_000 });
          if (await page.locator(".app.phone-list").count()) await page.locator(".app.phone-list .agent-row").first().click();
          await page.locator('[data-item-id="r1"]').waitFor({ timeout: 15_000 });
          const follow = await cardOf(page, "i-follow");
          if (run === "baseline") {
            ok(`${tag}: without Core's mark the follow-up shows as its text, as before`, !follow.card && follow.text === sent(followHead, followWords), follow);
            await page.locator('.user-message[data-item-id="i-follow"]').scrollIntoViewIfNeeded();
            await shoot("baseline-history", page.locator('.user-message[data-item-id="i-follow"]'));
            continue;
          }
          ok(`${tag}: history: R-72's follow-up #3 is a request card`, follow.card && follow.source === t.source(t.follow), follow);
          ok(`${tag}: history: the user's words, their line break kept`, follow.words === followWords && follow.whiteSpace === "pre-wrap", follow);
          ok(`${tag}: history: no UUID or routing instructions by default`, follow.card && protocol.every((word) => !follow.text.includes(word)), follow);
          ok(`${tag}: actions in ${device.phone ? "the phone's" : "their"} order${device.phone ? ", each a 44 px target" : ""}`,
            JSON.stringify(follow.actions) === JSON.stringify(device.phone ? t.phoneActions : t.actions)
              && (!device.phone || follow.heights.every((h) => h >= 44)), follow);
          ok(`${tag}: nothing wider than the window`, (await overflow(page)) <= 0, await overflow(page));
          const card = page.locator('.user-message[data-item-id="i-follow"]');
          await card.scrollIntoViewIfNeeded();
          await shoot("history", card);
          await shoot("history-conversation");
          await card.getByRole("button", { name: t.original }).click();
          const original = await card.locator(".home-reply-original pre").textContent();
          ok(`${tag}: Original message shows the message exactly as sent`, original === sent(followHead, followWords), original?.slice(0, 120));
          ok(`${tag}: nothing wider than the window with Original message open`, (await overflow(page)) <= 0, await overflow(page));
          // Open, the card can be taller than a phone's screen: the screen, from the card's top.
          await card.evaluate((element) => element.scrollIntoView({ block: "start" }));
          await shoot("history-original");
          // Live: Core says the front desk changed; the detail read again holds R-73.
          Object.assign(state, { withLive: true });
          push({ type: "agent.changed", agentId: "desk" });
          await page.locator('.user-message[data-item-id="i-request"] .request-message').waitFor({ timeout: 10_000 });
          const arrived = await cardOf(page, "i-request");
          ok(`${tag}: live: R-73 arrives as a request card`, arrived.card && arrived.source === t.source(t.request) && arrived.words === requestWords, arrived);
          ok(`${tag}: live: R-73 shows no UUID or routing instructions by default`, protocol.every((word) => !arrived.text.includes(word)), arrived);
          await page.locator(".current-turn-prompt .current-turn-excerpt").waitFor({ state: "attached", timeout: 10_000 }).catch(() => {});
          const pin = await page.evaluate(() => document.querySelector(".current-turn-prompt .current-turn-excerpt")?.textContent ?? null);
          ok(`${tag}: live: the running Turn's pin has the user's words, not Core's head`, pin === requestWords, pin);
          // A streamed copy without Core's marks, as Codex's item/completed sends one: still the card.
          push({ type: "agent.item", agentId: "desk", rev: 12, turnId: "t2", item: { ...live(false).items[0], _yuzunoInput: undefined } });
          await page.waitForTimeout(400);
          const kept = await cardOf(page, "i-request");
          ok(`${tag}: live: a streamed copy without marks leaves it a card`, kept.card && kept.words === requestWords, kept);
          const latest = page.locator('.user-message[data-item-id="i-request"]');
          await latest.scrollIntoViewIfNeeded();
          await shoot("live", latest);
          await shoot("live-conversation");
        } catch (error) {
          ok(`${tag} ${run}: the sequence ran to its end`, false, String(error).slice(0, 400));
          await page.screenshot({ path: resolve(output, `${tag}-${run}-failed.png`) }).catch(() => {});
        }
        await context.close();
      }
    }
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
ok("no page errors", report.errors.length === 0, report.errors);
ok("writes: none but the app's own saves of where an Agent was read", report.writes.length === 0, report.writes);
await writeFile(resolve(output, "request-message-check.json"), JSON.stringify(report, null, 2));
console.log(`${report.checks.length} passed, ${report.failures.length} failed`);
if (report.failures.length) process.exit(1);
