// R-92 (YN-278): the work list and the Turn index are reached from the docks
// on each side of a conversation, not from two pills beside its name; on a
// phone, Work and Turns buttons open readable touch lists.
//
// In Chromium, on a production build with every API answered here (no Core):
// phone-conversation-fixture.mjs's crowded conversation (1408 Turns, jobs, CI
// runs and a sub-agent), with Mori's inputs and two PR reviews added, all
// synthetic. For each screen shape it reads what a reader can do:
//
//  - every shape: the head of the conversation has neither the work pill nor
//    the "n/m" position pill;
//  - a desktop with a mouse: the work dock's first stop opens the work list
//    in the rail, a row there opens its detail and Back returns focus to the
//    stop; the Turn dock's position opens the Turn index, a row there jumps
//    to an earlier Turn and Back to latest returns; both by keyboard too;
//  - a touched screen wider than a phone (951x669, the side panel open): the
//    same two entries take a finger (hit-tested, 40px at least) while the
//    rest of the docks still take no presses; each lies wholly inside the
//    window, the Turn position inside the conversation and clear of the
//    composer, and a tap near its right edge opens the index;
//  - phones (390x844, 320x568, and 844x390 held sideways): Work and Turns
//    buttons named in words, clear of the composer, Send, Back to latest and
//    the last reply; Work opens Jobs, CI, reviews and the sub-agent as rows
//    whose press opens their detail; Turns opens a list by inputs or by
//    Turns with each one's words, earlier inputs on demand; each panel shows
//    two whole rows at least, above its button where there is room for that
//    and below it (beside it, held sideways) where the conversation is short
//    (320x568 and 844x390, with a notice and a draft); a finger swipes the
//    Turns list, reads two whole earlier rows and taps one, which jumps
//    there and closes the panel; Back to latest heads the list while away;
//    Escape and a tap beside a panel close it, the conversation where it
//    was, focus goes back to the button, the draft is kept; and a
//    conversation with no work shows no Work button while Turns stays;
//  - every kind of the work dock set to 0 in Appearance, with work still
//    there (desktop, 951x669 touch, 390x844): the dock keeps each kind's
//    heading, its stop opens the whole list, a phone keeps its Work button,
//    and a heading opens its kind's list.
//
// An emulated phone is not a real one: no on-screen keyboard, no iOS Safari.
//   YUZUNO_UI_DIST=<isolated build> node tools/r92-conversation-docks-check.mjs [--baseline]
// --baseline takes the same screenshots of a build from before, for the
// comparison, and asserts nothing. R92_LANG=en reads it in English
// (zh-Hans by default, the user's language).
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { launchBrowser } from "./browser-engine.mjs";
import { idleJobsBudget, noLiveJobs, unmanagedUpdates } from "./browser-fixtures.mjs";
import { childPath, conversationWorkspace, TURNS } from "./phone-conversation-fixture.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
const baseline = process.argv.includes("--baseline");
const language = process.env.R92_LANG === "en" ? "en" : "zh-Hans";
const zh = language === "zh-Hans";
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT || "../target/r92-conversation-docks");
await mkdir(output, { recursive: true });
const report = { mode: baseline ? "baseline" : "check", language, checks: [], failures: [], errors: [], unexpected: [], mutations: [], measures: {} };
const check = (ok, name, extra) => {
  if (baseline) return;
  (ok ? report.checks : report.failures).push({ name, ...(extra === undefined ? {} : { extra }) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
};
const words = zh
  ? { work: "工作", turns: "回合", inputs: "输入", byTurns: "Turn", latest: "回到最新", earlier: "载入更早的输入", workTitle: "工作活动", jobs: "Jobs", ci: "CI", subAgents: "子 Agent", reviews: "审查" }
  : { work: "Work", turns: "Turns", inputs: "Inputs", byTurns: "Turns", latest: "Back to latest", earlier: "Load earlier inputs", workTitle: "Work activity", jobs: "Jobs", ci: "CI", subAgents: "Sub-agents", reviews: "Reviews" };

const now = Date.now();
const { agents, detail, childDetail, reads } = conversationWorkspace(now);
const ago = (ms) => new Date(now - ms).toISOString();
// Two PR reviews of Mori's, one still running and one that asked for changes.
const review = (id, cursor, patch) => ({
  id, taskId: "task-278", taskRef: "YN-278", taskTitle: "Conversation docks", linkId: "l",
  repository: "o/r", number: 12, url: "https://github.com/o/r/pull/12", round: 1,
  status: "completed", phase: "completed", conclusion: "no_findings",
  requestedHarness: "codex", requestedModel: "gpt-6", actualHarness: "codex", actualModel: "gpt-6",
  baseSha: "b".repeat(40), headSha: "a".repeat(40), mergeBaseSha: "c".repeat(40),
  createdAt: ago(5_000_000), finishedAt: ago(4_400_000), error: null,
  requestedBy: { kind: "agent", id: "a", name: "Mori" }, findingsCount: 0, outdated: false, cursor, ...patch,
});
const reviews = { reviews: [
  review("rev-2", 2, { round: 2, status: "running", phase: "reviewing", conclusion: null, finishedAt: null, createdAt: ago(240_000) }),
  review("rev-1", 1, { conclusion: "changes_requested", findingsCount: 2 }),
], hasMore: false, nextBefore: null };
const empty = { jobs: [], liveJobs: [], hasMore: false, nextBefore: null };
const noRuns = { runs: [], subscriptions: [], hasMore: false, nextBefore: null };
const noReviews = { reviews: [], hasMore: false, nextBefore: null };
// Mori's inputs: one per Turn, as Core pages them, newest page first.
const moriInputs = Array.from({ length: TURNS }, (_, n) => ({
  turnId: `Mori-t${n}`, itemId: `Mori-u${n}`, position: [n, 0], by: n < 3 ? "unconfirmed" : "you", preview: `Mori step ${n + 1}: check the next part.`,
}));
function inputsPage(agentId, query) {
  if (agentId !== "a") return { inputs: [], hasBefore: false, total: 0 };
  const limit = Number(query.get("limit") || 100);
  const before = query.get("before");
  const end = before ? moriInputs.findIndex((i) => JSON.stringify([i.turnId, i.itemId]) === before) : moriInputs.length;
  const start = Math.max(0, end - limit);
  return { inputs: moriInputs.slice(start, end), hasBefore: start > 0, total: moriInputs.length };
}
// Hana (b) has no work at all: no Jobs, no CI, no reviews, no sub-agent.
const quiet = (url) => url.searchParams.get("agentId") === "b" || url.searchParams.get("involving") === "b";

const browser = await launchBrowser();
async function open(shape, dock) {
  const context = await browser.newContext({
    viewport: { width: shape.width, height: shape.height },
    hasTouch: shape.touch, isMobile: shape.touch, reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await page.addInitScript(({ lang, dock }) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "light", fontSize: 16, palette: "garden", ...(dock ? { dock } : {}) }));
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang }));
    localStorage.setItem("yuzuno.selected", JSON.stringify("a"));
  }, { lang: language, dock: dock ?? null });
  page.on("pageerror", (error) => report.errors.push(`${shape.name}: ${error.message}`));
  await page.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method();
    if (url.protocol !== "http:" && url.protocol !== "https:") return route.continue();
    if (url.hostname !== "yuzuno-r92.test") return route.fulfill({ status: 404, body: "" });
    const path = url.pathname;
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/agents\/[abc]\/review$/.test(path)) return route.fulfill({ json: {} });
    if (/^\/api\/agents\/[abc]\/reading$/.test(path)) return route.fulfill({ json: method === "GET" ? { handoff: null } : { accepted: true, sourceSeq: 0 } });
    if (method !== "GET") {
      report.mutations.push({ shape: shape.name, method, path });
      return route.fulfill({ status: 400, json: { error: `Unexpected ${method} ${path} in this check` } });
    }
    if (path === childPath) return route.fulfill({ json: childDetail });
    const inputs = path.match(/^\/api\/agents\/([abc])\/conversation\/inputs$/);
    if (inputs) return route.fulfill({ json: inputsPage(inputs[1], url.searchParams) });
    const agent = agents.find((a) => path === `/api/agents/${a.id}`);
    if (agent) return route.fulfill({ json: detail(agent, url.searchParams) });
    if (path === "/api/jobs" && quiet(url)) return route.fulfill({ json: empty });
    if ((path === "/api/ci" || path === "/api/ci/live") && quiet(url)) return route.fulfill({ json: noRuns });
    if (path === "/api/reviews") return route.fulfill({ json: quiet(url) ? noReviews : reviews });
    const json = {
      ...reads,
      "/api/machines": { machines: [{ id: "local", name: "Core host", kind: "local", defaultCwd: "/fixture", lastCheck: null }] },
      "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget, "/api/jobs/live": noLiveJobs,
    }[path];
    if (json) return route.fulfill({ json });
    if (path.startsWith("/api/")) {
      report.unexpected.push(path);
      return route.fulfill({ json: {} });
    }
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    assert.ok(file.startsWith(dist + "/"));
    await route.fulfill({ body: await readFile(file), contentType: { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
      ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" }[extname(file)] });
  });
  await page.goto("http://yuzuno-r92.test/");
  await page.locator(".app").waitFor();
  return { context, page };
}
const composer = (page, name) => page.locator(`.main-panel [data-composer-input][aria-label*="${name}"]`);
async function openAgent(page, name, phone) {
  if (!(await composer(page, name).isVisible().catch(() => false))) {
    if (phone && !(await page.locator(".app.phone-list").count())) await page.locator(".phone-back").click();
    await page.locator(`.agent-row .agent-select`).filter({ hasText: name }).first().click();
  }
  await composer(page, name).waitFor();
  await page.locator(".main-panel .conversation-scroll .turn").last().waitFor();
  await page.waitForTimeout(600);
}
const shot = (page, shape, what) => page.screenshot({ path: resolve(output, `${report.mode}-${shape.name}-${what}.png`) });
const press = async (page, locator, touch) => (touch ? locator.tap() : locator.click());

/** A tap on the scrim beside the open panel, not on its middle, which the
 * panel may cover: the first of its corners and its foot that the scrim
 * itself takes, hit-tested. */
const tapBeside = async (page) => {
  const scrim = page.locator(".phone-dock-scrim");
  const at = await scrim.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const points = [[r.width - 12, 12], [12, 12], [r.width / 2, r.height - 12], [r.width - 12, r.height - 12]];
    return points.find(([x, y]) => document.elementFromPoint(r.left + x, r.top + y) === el) ?? null;
  });
  if (!at) throw new Error("no part of the scrim beside the panel takes a tap");
  await scrim.tap({ position: { x: at[0], y: at[1] } });
};

/** A press lands on it: its middle, hit-tested, is the element or inside it. */
const hit = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return { ok: false, box: [0, 0, 0, 0] };
  const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { ok: !!at && (at === el || el.contains(at)), box: [r.left, r.top, r.width, r.height].map(Math.round), on: at ? String(at.className || at.tagName).slice(0, 50) : null };
});
const box = (page, selector) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const st = getComputedStyle(el);
  if (!r.width || !r.height || st.display === "none" || st.visibility === "hidden") return null;
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}, selector);
const meets = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
/** The rows of a panel wholly in its view: below its sticky head, if it has
 * one, and above its foot. */
const wholeRows = (panel, selector) => panel.evaluate((nav, sel) => {
  const view = nav.getBoundingClientRect();
  const top = Math.max(view.top + nav.clientTop, nav.querySelector(".touch-list-head")?.getBoundingClientRect().bottom ?? -Infinity);
  const bottom = view.top + nav.clientTop + nav.clientHeight;
  return [...nav.querySelectorAll(sel)].map((row, index) => {
    const r = row.getBoundingClientRect();
    return { index, top: r.top, bottom: r.bottom, h: Math.round(r.height), current: row.getAttribute("aria-current") === "location",
      number: Number(row.querySelector(".touch-list-number")?.textContent) || null,
      text: (row.getAttribute("aria-label") || row.textContent).replace(/\s+/g, " ").trim().slice(0, 60) };
  }).filter((r) => r.h > 0 && r.top >= top - 1 && r.bottom <= bottom + 1).map(({ top: _t, bottom: _b, ...r }) => r);
}, selector);
/** A finger's swipe up a panel by `dy` px, toward its foot: touch moves
 * through Chromium's input pipeline, which pan it as a finger would (a
 * synthesized touch gesture sends the page no moves; reader-row-check). It
 * rests before it lifts, so no fling carries on. How far the panel moved. */
async function swipe(page, panel, dy) {
  const cdp = await page.context().newCDPSession(page);
  const b = await panel.boundingBox();
  const x = Math.round(b.x + b.width / 2), y = Math.round(b.y + b.height - 30);
  const before = await panel.evaluate((el) => el.scrollTop);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let i = 1; i <= 8; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - Math.round((i * dy) / 8) }] });
    await page.waitForTimeout(16);
  }
  for (let i = 0; i < 3; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - dy }] });
    await page.waitForTimeout(50);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
  await page.waitForTimeout(300);
  return (await panel.evaluate((el) => el.scrollTop)) - before;
}
/** Where the conversation is: its scroll and the Turn at its top. */
const place = async (page) => ({
  top: await page.locator(".main-panel .conversation-scroll").evaluate((el) => Math.round(el.scrollTop)),
  turn: await topTurn(page),
});
/** The head of the conversation: no work pill, no position pill. */
const head = (page) => page.evaluate(() => {
  const header = document.querySelector(".main-panel .conversation-header");
  return {
    workPill: !!header?.querySelector(".work-activity-entry"),
    indexPill: !!header?.querySelector(".conversation-index-entry"),
    fraction: /\b\d+\s*\/\s*\d+\b/.test(header?.querySelector(".conversation-heading")?.textContent ?? ""),
    height: Math.round(header?.getBoundingClientRect().height ?? 0),
  };
});
/** The Turn at the top of the conversation's view. */
const topTurn = (page) => page.evaluate(() => {
  const view = document.querySelector(".main-panel .conversation-scroll").getBoundingClientRect();
  return [...document.querySelectorAll(".main-panel .conversation-scroll .turn[data-turn-id]")]
    .find((el) => el.getBoundingClientRect().bottom > view.top + 40)?.dataset.turnId ?? null;
});
const atEnd = (page) => page.locator(".main-panel .conversation-scroll").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4);
async function settle(page) { await page.waitForTimeout(700); }
async function backToLatest(page, touch) {
  const pill = page.locator(".jump-latest");
  if (await pill.isVisible().catch(() => false)) await press(page, pill, touch);
  await page.waitForFunction(() => {
    const el = document.querySelector(".main-panel .conversation-scroll");
    return el && el.scrollHeight - el.scrollTop - el.clientHeight < 4;
  }, null, { timeout: 8000 }).catch(() => {});
  await settle(page);
}
async function closeDialog(page) {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
}

/** A screen with a rail beside the conversation: a mouse, or a finger. */
async function wide(shape) {
  const { context, page } = await open(shape);
  try {
    await openAgent(page, "Mori", false);
    const h = await head(page);
    report.measures[`${shape.name}-head`] = h;
    check(!h.workPill && !h.indexPill && !h.fraction, `${shape.name}: the head has no work pill and no position pill`, h);
    await shot(page, shape, "conversation");
    const workOpen = page.locator(".conversation-body > .work-dock > .work-dock-open");
    const position = page.locator(".conversation-body > .turn-dock button.turn-dock-position");
    if (baseline) {
      // The baseline's own way in, for the comparison: the head's pills.
      if (await page.locator(".work-activity-entry").count()) {
        await press(page, page.locator(".work-activity-entry"), shape.touch);
        await settle(page);
        await shot(page, shape, "work-list");
      }
      return;
    }
    // The work list, from the dock's first stop.
    check(await workOpen.isVisible(), `${shape.name}: the work dock opens with a way into the whole list`);
    if (shape.touch) {
      const reach = await hit(workOpen);
      check(reach.ok && reach.box[2] >= 40 && reach.box[3] >= 40, `${shape.name}: a finger reaches it, 40px at least`, reach);
      const item = await hit(page.locator(".conversation-body > .work-dock .work-dock-item").first());
      check(!item.ok, `${shape.name}: the dock's own stops still take no press by touch`, item);
    } else {
      await workOpen.hover();
      await page.waitForTimeout(300);
      check(await page.locator(".tip-card, [role=tooltip]").filter({ hasText: words.workTitle }).count() > 0
        || await workOpen.locator(".work-dock-label").isVisible(), `${shape.name}: pointing at it names it`);
    }
    await press(page, workOpen, shape.touch);
    await page.locator(".rail .work-activity-column").waitFor({ timeout: 4000 }).catch(() => {});
    const groups = await page.locator(".rail .work-activity-column-list section h3").allTextContents();
    check(await page.locator(".rail .work-activity-column").isVisible() && await workOpen.getAttribute("aria-expanded") === "true",
      `${shape.name}: it opens the work list in the rail and says so`, groups);
    check([words.jobs, words.ci, words.subAgents, words.reviews].every((g) => groups.includes(g)),
      `${shape.name}: the list holds Jobs, CI, sub-agents and reviews`, groups);
    await shot(page, shape, "work-list");
    // A row opens its detail.
    await press(page, page.locator(".rail .work-activity-column-list section").first().locator(".work-activity-row").first(), shape.touch);
    await page.waitForTimeout(800);
    const dialog = await page.locator("[role=dialog]").first().isVisible().catch(() => false);
    check(dialog, `${shape.name}: a Job's row opens its detail`);
    await shot(page, shape, "work-detail");
    if (dialog) await closeDialog(page);
    // Back to the Agents, focus on the stop that opened it.
    await press(page, page.locator(".rail .work-activity-column-back"), shape.touch);
    await page.waitForTimeout(300);
    const focusedStop = await workOpen.evaluate((el) => document.activeElement === el);
    check(!(await page.locator(".rail .work-activity-column").count()) && focusedStop,
      `${shape.name}: Back closes it and focus returns to the dock's stop`, { focusedStop });

    // The Turn index, from the Turn dock's position.
    check(await position.isVisible(), `${shape.name}: the Turn dock's position is a button`, await position.textContent().catch(() => null));
    if (shape.touch) {
      const reach = await hit(position);
      check(reach.ok && reach.box[2] >= 40 && reach.box[3] >= 40, `${shape.name}: a finger reaches the position, 40px at least`, reach);
      // Wholly inside the window, the switch above it too, and inside the
      // conversation, clear of the composer and its Expand corner (R-92: it
      // ran past the right edge, and below the conversation).
      const fit = await page.evaluate(() => {
        const r = (el) => { const b = el?.getBoundingClientRect(); return b && b.width ? { left: b.left, top: b.top, right: b.right, bottom: b.bottom } : null; };
        const dock = document.querySelector(".conversation-body > .turn-dock");
        return { position: r(dock?.querySelector("button.turn-dock-position")), by: r(dock?.querySelector(".turn-dock-by")), workOpen: r(document.querySelector(".conversation-body > .work-dock > .work-dock-open")),
          body: r(dock?.parentElement), composer: r(document.querySelector(".main-panel .composer")), width: innerWidth, height: innerHeight };
      });
      report.measures[`${shape.name}-entries`] = fit;
      const inside = (b) => !!b && b.left >= 0 && b.top >= 0 && b.right <= fit.width && b.bottom <= fit.height;
      check(inside(fit.position) && inside(fit.by) && inside(fit.workOpen), `${shape.name}: the position, the switch and the work stop lie wholly inside the window`, fit);
      check(!!fit.position && fit.position.bottom <= fit.body.bottom + 1 && !meets(fit.position, fit.composer),
        `${shape.name}: the position ends inside the conversation, clear of the composer`, fit);
    }
    // By touch, pressed near its right edge, not only at its middle.
    const edge = shape.touch ? await position.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.right - 4, y = r.top + r.height / 2;
      const at = document.elementFromPoint(x, y);
      return { x: x - r.left, y: y - r.top, ok: !!at && (at === el || el.contains(at)) };
    }) : null;
    if (edge) check(edge.ok, `${shape.name}: a finger near the position's right edge lands on it`, edge);
    if (edge) await position.tap({ position: { x: edge.x, y: edge.y } });
    else await press(page, position, shape.touch);
    await page.locator(".rail .rail-turn-index").waitFor({ timeout: 4000 }).catch(() => {});
    check(await page.locator(".rail .rail-turn-index").isVisible() && await position.getAttribute("aria-expanded") === "true",
      `${shape.name}: it opens the Turn index in the rail and says so`);
    await shot(page, shape, "turn-index");
    // An earlier Turn, and back to the latest.
    const rows = page.locator(".rail .rail-turn-index-row");
    const count = await rows.count();
    const target = rows.nth(Math.max(0, count - 40));
    await target.scrollIntoViewIfNeeded();
    await press(page, target, shape.touch);
    await page.waitForTimeout(1500);
    const reading = await topTurn(page);
    const wanted = `Mori-t${count - 40}`;
    check(reading === wanted || (await page.locator(`.main-panel .turn[data-turn-id="${wanted}"]`).isVisible().catch(() => false)),
      `${shape.name}: a row jumps to that earlier Turn`, { wanted, reading });
    check(!(await atEnd(page)), `${shape.name}: away from the latest after the jump`);
    await shot(page, shape, "turn-jumped");
    await backToLatest(page, shape.touch);
    check(await atEnd(page), `${shape.name}: Back to latest returns to the end`);
    // Closing the index from the position again, and by keyboard.
    await press(page, position, shape.touch);
    await page.waitForTimeout(300);
    check(!(await page.locator(".rail .rail-turn-index").count()), `${shape.name}: the position closes the index it opened`);
    if (!shape.touch) {
      await position.focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      check(await page.locator(".rail .rail-turn-index").isVisible(), `${shape.name}: Enter on the position opens the index`);
      await page.locator(".rail .rail-turn-index-back").focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      check(await position.evaluate((el) => document.activeElement === el), `${shape.name}: its Back returns focus to the position`);
      await workOpen.focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      check(await page.locator(".rail .work-activity-column").isVisible(), `${shape.name}: Enter on the work stop opens the list`);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      check(!(await page.locator(".rail .work-activity-column").count()), `${shape.name}: and again closes it`);
    }
    // No work: no work dock, so no stop either; the position stays.
    await openAgent(page, "Hana", false);
    await page.waitForTimeout(800);
    check(!(await page.locator(".conversation-body > .work-dock > .work-dock-open").isVisible().catch(() => false))
      && await page.locator(".conversation-body > .turn-dock button.turn-dock-position").isVisible(),
      `${shape.name}: a conversation with no work has no work dock; its Turn position stays`);
    await shot(page, shape, "no-work");
  } finally {
    await context.close();
  }
}

/** A phone: Work and Turns buttons, panels over the conversation. */
async function phone(shape) {
  const { context, page } = await open(shape);
  try {
    await openAgent(page, "Mori", true);
    const h = await head(page);
    report.measures[`${shape.name}-head`] = h;
    check(!h.workPill && !h.indexPill && !h.fraction, `${shape.name}: the head has no work pill and no position pill`, h);
    // A draft, to see it kept through every panel and jump.
    const draft = "草稿：面板打开和跳转后应保留";
    await press(page, composer(page, "Mori"), shape.touch);
    await page.keyboard.type(draft);
    await page.locator(".main-panel .conversation-scroll").click({ position: { x: 20, y: 20 } }).catch(() => {});
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.waitForTimeout(300);
    await backToLatest(page, shape.touch);
    await shot(page, shape, "conversation");
    const workButton = page.locator(".phone-dock-work");
    const turnsButton = page.locator(".phone-dock-turns");
    if (baseline) {
      if (await workButton.isVisible().catch(() => false)) { await press(page, workButton, true); await settle(page); await shot(page, shape, "work-panel"); await tapBeside(page); await settle(page); }
      if (await turnsButton.isVisible().catch(() => false)) { await press(page, turnsButton, true); await settle(page); await shot(page, shape, "turns-panel"); }
      return;
    }
    // The two buttons, named in words, clear of everything else.
    const geometry = await page.evaluate(() => {
      const r = (s) => { const el = document.querySelector(s); if (!el) return null; const b = el.getBoundingClientRect(); return b.width && b.height ? { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height } : null; };
      const scroll = document.querySelector(".main-panel .conversation-scroll").getBoundingClientRect();
      const last = [...document.querySelectorAll(".main-panel .conversation-scroll .turn")].at(-1)?.getBoundingClientRect();
      return {
        work: r(".phone-dock-work"), turns: r(".phone-dock-turns"), latest: r(".jump-latest"),
        send: r(".main-panel .send-button"), composer: r(".main-panel .composer"), input: r(".main-panel [data-composer-input]"),
        inner: r(".main-panel .conversation-inner"), scrollBottom: scroll.bottom, lastBottom: last ? Math.min(last.bottom, scroll.bottom) : null,
        texts: [...document.querySelectorAll(".phone-dock-button")].map((b) => b.textContent.trim()),
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    report.measures[`${shape.name}-buttons`] = geometry;
    check(geometry.texts[0] === words.work && geometry.texts[1] === words.turns, `${shape.name}: the buttons say ${words.work} and ${words.turns}`, geometry.texts);
    check(geometry.work?.height >= 44 && geometry.turns?.height >= 44 && geometry.work.left < geometry.turns.left,
      `${shape.name}: Work on the left, Turns on the right, each 44px tall at least`, { work: geometry.work, turns: geometry.turns });
    const sideways = shape.height <= 500;
    check(!meets(geometry.work, geometry.composer) && !meets(geometry.turns, geometry.composer) && !meets(geometry.work, geometry.send) && !meets(geometry.turns, geometry.send),
      `${shape.name}: neither covers the composer or Send`);
    check(sideways
      ? geometry.work.right <= geometry.inner.left + 1 && geometry.turns.left >= geometry.inner.right - 1
      : geometry.work.top >= geometry.scrollBottom - 1 && geometry.turns.top >= geometry.scrollBottom - 1,
      sideways ? `${shape.name}: both sit in margins beside the text` : `${shape.name}: both sit below the conversation, over none of its text`,
      { inner: geometry.inner, scrollBottom: geometry.scrollBottom });
    check(geometry.overflow <= 0, `${shape.name}: nothing runs off the side`, geometry.overflow);
    // Back to latest, away from the end, sits between them.
    await page.locator(".main-panel .conversation-scroll").evaluate((el) => { el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 900); el.dispatchEvent(new Event("scroll")); });
    await page.waitForTimeout(800);
    const latest = await box(page, ".jump-latest");
    if (latest) check(!meets(latest, await box(page, ".phone-dock-work")) && !meets(latest, await box(page, ".phone-dock-turns")),
      `${shape.name}: Back to latest overlaps neither button`, latest);
    await backToLatest(page, shape.touch);

    // Work: a list of rows, each a finger's height, opening its detail.
    await press(page, workButton, true);
    await settle(page);
    // Where a panel opens: above its button where that leaves room for two
    // rows, without covering the composer or Send; in a short conversation
    // below it (beside it, held sideways), over them but inside the pane.
    const short = await page.locator(".conversation-body[data-phone-dock-short]").count() > 0;
    const pane = await box(page, ".main-panel");
    const composerBox = await box(page, ".main-panel .composer"), sendBox = await box(page, ".main-panel .send-button");
    const opensWell = (b) => !!b && (!short
      ? !meets(b, composerBox) && !meets(b, sendBox)
      : b.top >= pane.top - 1 && b.bottom <= pane.bottom + 1 && (sideways
        ? !meets(b, geometry.work) && !meets(b, geometry.turns)
        : b.top >= Math.max(geometry.work.bottom, geometry.turns.bottom) - 1));
    const where = (panel) => short
      ? (sideways ? `${shape.name}: the conversation is short, so the ${panel} panel takes the pane's height beside its button`
        : `${shape.name}: the conversation is short, so the ${panel} panel opens below its button, inside the pane`)
      : `${shape.name}: the ${panel} panel covers neither the composer nor Send`;
    check(short === !!shape.short, `${shape.name}: a panel ${shape.short ? "opens below or beside" : "keeps above"} its button`, { short, pane });
    const work = await page.evaluate(() => {
      const panel = document.querySelector(".conversation-body[data-phone-dock='work'] > .work-dock");
      if (!panel) return null;
      const b = panel.getBoundingClientRect();
      const rows = [...panel.querySelectorAll(".work-dock-item")].map((el) => { const r = el.getBoundingClientRect(); return { h: Math.round(r.height), label: el.getAttribute("aria-label"), kind: el.classList.contains("conversation-review") ? "review" : el.classList.contains("conversation-subagent") ? "subAgent" : el.closest(".ci-dock, [aria-label*='CI']") ? "run" : "job" }; });
      return { box: { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width },
        groups: [...panel.querySelectorAll(".work-dock-heading")].map((el) => el.getAttribute("aria-label")),
        reviews: panel.querySelectorAll(".conversation-review").length, subAgents: panel.querySelectorAll(".conversation-subagent").length,
        runs: [...panel.querySelectorAll(".work-dock-item")].filter((el) => /CI \d/.test(el.getAttribute("aria-label") ?? "")).length, rows };
    });
    report.measures[`${shape.name}-work`] = work;
    check(!!work && work.rows.length >= 5 && work.rows.every((r) => r.h >= 44), `${shape.name}: Work opens rows a finger can press`, work?.rows);
    check(!!work && work.groups.length >= 4 && work.reviews >= 2 && work.subAgents >= 1 && work.runs >= 2,
      `${shape.name}: Jobs, CI, reviews and the sub-agent are there`, work && { groups: work.groups, reviews: work.reviews, subAgents: work.subAgents, runs: work.runs });
    check(opensWell(work?.box), where("Work"), work?.box);
    const workWhole = await wholeRows(page.locator(".conversation-body[data-phone-dock='work'] > .work-dock"), ".work-dock-item");
    report.measures[`${shape.name}-work-whole`] = workWhole;
    check(workWhole.length >= 2, `${shape.name}: the Work panel shows two whole rows at least`, workWhole);
    await shot(page, shape, "work-panel");
    await press(page, page.locator(".conversation-body[data-phone-dock='work'] > .work-dock .work-dock-item").first(), true);
    await page.waitForTimeout(900);
    const detailOpen = await page.locator("[role=dialog]").first().isVisible().catch(() => false);
    check(detailOpen, `${shape.name}: a Job's row opens its detail`);
    await shot(page, shape, "work-detail");
    if (detailOpen) await closeDialog(page);
    // The scrim closes it.
    if (await page.locator(".phone-dock-scrim").isVisible().catch(() => false)) await tapBeside(page);
    await settle(page);
    check(!(await page.locator(".conversation-body[data-phone-dock]").count()), `${shape.name}: tapping beside the panel closes it`);

    // Turns: by inputs first, each with its words.
    const atLatest = await place(page);
    await press(page, turnsButton, true);
    await settle(page);
    const list = page.locator(".conversation-body[data-phone-dock='turns'] > .turn-dock.touch-list");
    const inputs = await list.evaluate((nav) => ({
      by: [...nav.querySelectorAll(".turn-dock-by button")].map((b) => ({ text: b.textContent.trim(), pressed: b.getAttribute("aria-pressed") })),
      rows: [...nav.querySelectorAll(".touch-list-row")].slice(0, 3).map((r) => r.textContent.replace(/\s+/g, " ").trim()),
      count: nav.querySelectorAll(".touch-list-row").length,
      reading: nav.querySelector(".touch-list-row[aria-current='location']")?.textContent.replace(/\s+/g, " ").trim() ?? null,
      // In view whole, under the head.
      readingShown: (() => {
        const row = nav.querySelector(".touch-list-row[aria-current='location']");
        const head = nav.querySelector(".touch-list-head")?.getBoundingClientRect();
        if (!row || !head) return false;
        const a = row.getBoundingClientRect(), b = nav.getBoundingClientRect();
        return a.top >= head.bottom - 1 && a.bottom <= b.bottom + 1;
      })(),
      height: Math.round(nav.getBoundingClientRect().height),
      box: (() => { const b = nav.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width }; })(),
    })).catch(() => null);
    report.measures[`${shape.name}-inputs`] = inputs;
    check(!!inputs && inputs.by.map((b) => b.text).join("/") === `${words.inputs}/${words.byTurns}` && inputs.by[0].pressed === "true",
      `${shape.name}: Turns opens a list by inputs, with the switch to Turns`, inputs?.by);
    check(!!inputs && inputs.count >= 100 && /Mori step 1408/.test(inputs.rows[0] ?? ""), `${shape.name}: each input reads its words, newest first`, inputs?.rows);
    check(!!inputs && inputs.readingShown, `${shape.name}: it opens at the input being read`, inputs?.reading);
    check(opensWell(inputs?.box), where("Turns"), inputs?.box);
    const inputsWhole = await wholeRows(list, ".touch-list-row");
    report.measures[`${shape.name}-inputs-whole`] = inputsWhole;
    check(inputsWhole.length >= 2, `${shape.name}: by inputs it shows two whole rows at least`, inputsWhole);
    await shot(page, shape, "turns-panel-inputs");
    // Earlier inputs on demand.
    const earlier = list.locator(".turn-dock-earlier");
    await earlier.scrollIntoViewIfNeeded();
    check(((await earlier.textContent()) ?? "").includes(words.earlier), `${shape.name}: earlier inputs are offered at the foot`);
    await press(page, earlier, true);
    await page.waitForTimeout(900);
    check(await list.locator(".touch-list-row").count() >= 200, `${shape.name}: and load`, await list.locator(".touch-list-row").count());
    // By Turns: the same list, of Turns.
    await press(page, list.locator(".turn-dock-by button").nth(1), true);
    await page.waitForTimeout(600);
    const turns = await list.evaluate((nav) => ({
      pressed: nav.querySelector(".turn-dock-by [aria-pressed='true']")?.textContent.trim(),
      count: nav.querySelectorAll(".touch-list-row").length,
      first: nav.querySelector(".touch-list-row")?.textContent.replace(/\s+/g, " ").trim(),
    })).catch(() => null);
    check(!!turns && turns.pressed === words.byTurns && turns.count === TURNS && /^1408\s*Mori step 1408/.test(turns.first ?? ""),
      `${shape.name}: by Turns it lists every Turn with its words and status`, turns);
    const turnsWhole = await wholeRows(list, ".touch-list-row");
    report.measures[`${shape.name}-turns-whole`] = turnsWhole;
    check(turnsWhole.length >= 2, `${shape.name}: by Turns it shows two whole rows at least`, turnsWhole);
    await shot(page, shape, "turns-panel-turns");
    // Closed from beside it, the conversation is where it was.
    await tapBeside(page);
    await settle(page);
    const closedAt = await place(page);
    check(!(await page.locator(".conversation-body[data-phone-dock]").count()) && Math.abs(closedAt.top - atLatest.top) <= 2 && closedAt.turn === atLatest.turn,
      `${shape.name}: the Turns panel closed beside it leaves the conversation where it was`, { atLatest, closedAt });
    // Opened again by a finger, at the Turn being read: a swipe up the list
    // shows two whole earlier rows, and a tap on the earlier of them jumps
    // there and closes the panel.
    await press(page, turnsButton, true);
    await settle(page);
    const moved = await swipe(page, list, 140);
    const earlierRows = (await wholeRows(list, ".touch-list-row")).filter((r) => !r.current && r.number);
    report.measures[`${shape.name}-swiped`] = { moved, rows: earlierRows };
    check(moved > 0 && earlierRows.length >= 2, `${shape.name}: a finger swipes the list and reads two whole earlier rows`, { moved, rows: earlierRows });
    await shot(page, shape, "turns-swiped");
    const pick = earlierRows.at(-1);
    if (pick) await list.locator(".touch-list-row").nth(pick.index).tap();
    await page.waitForTimeout(1500);
    const wanted = pick ? `Mori-t${pick.number - 1}` : null;
    const reading = await topTurn(page);
    check(!(await page.locator(".conversation-body[data-phone-dock]").count()), `${shape.name}: a row closes the panel`);
    check(!!wanted && (reading === wanted || await page.locator(`.main-panel .turn[data-turn-id="${wanted}"]`).isVisible().catch(() => false)),
      `${shape.name}: and jumps to that Turn`, { wanted, reading });
    await shot(page, shape, "turns-jumped");
    // Away from the end, each panel opened and closed beside it leaves the
    // conversation where it was.
    const away = await place(page);
    for (const [name, button] of [["Work", workButton], ["Turns", turnsButton]]) {
      await press(page, button, true);
      await settle(page);
      await tapBeside(page);
      await settle(page);
      const after = await place(page);
      check(!(await page.locator(".conversation-body[data-phone-dock]").count()) && Math.abs(after.top - away.top) <= 2 && after.turn === away.turn,
        `${shape.name}: away from the end, ${name} opened and closed leaves the conversation where it was`, { away, after });
    }
    // Back to latest heads the list while away.
    await press(page, turnsButton, true);
    await settle(page);
    const back = list.locator(".touch-list-latest");
    check(await back.isVisible().catch(() => false) && ((await back.textContent()) ?? "").includes(words.latest), `${shape.name}: Back to latest heads the list while away`);
    if (await back.isVisible().catch(() => false)) await press(page, back, true);
    await page.waitForTimeout(1500);
    check(await atEnd(page), `${shape.name}: and returns to the end`);
    check(!(await page.locator(".conversation-body[data-phone-dock]").count()), `${shape.name}: closing the panel on the way`);
    // By keyboard: Enter opens, Tab reaches a row, Escape closes and focus
    // goes back to the button.
    // Where focus is, and the row being read: as the panel opens, and once
    // it has settled.
    const focusAt = () => page.evaluate(() => {
      const say = (el) => el ? `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]} ${el.textContent.replace(/\s+/g, " ").trim().slice(0, 40)}` : null;
      const at = document.activeElement;
      return { onReading: at?.matches(".touch-list-row[aria-current='location']") ?? false, active: say(at),
        reading: say(document.querySelector(".turn-dock.touch-list .touch-list-row[aria-current='location']")),
        scroll: Math.round(document.querySelector(".main-panel .conversation-scroll")?.scrollTop ?? -1) };
    });
    // After Back to latest the reading place catches up a moment later: it
    // still named the Turn left behind some 2s on (job 9d9479bb), and a panel
    // opened then has that row as the one being read. It is the conversation's
    // own reading place, which R-92 does not change; wait for it to name the
    // last Turn, as it does at the end.
    const caughtUp = await page.waitForFunction(() => {
      const n = (document.querySelector(".phone-dock-turns")?.getAttribute("aria-label") ?? "").match(/\d+/g);
      return !!n && n.length >= 2 && n.at(-2) === n.at(-1);
    }, null, { timeout: 6000 }).then(() => true, () => false);
    report.measures[`${shape.name}-reading-caught-up`] = caughtUp;
    await turnsButton.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
    const opened = await focusAt();
    await settle(page);
    const settled = await focusAt();
    check(await page.locator(".conversation-body[data-phone-dock='turns']").count() === 1, `${shape.name}: Enter on Turns opens it`);
    check(opened.onReading && settled.onReading, `${shape.name}: with focus on the row being read`, { opened, settled });
    for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
    const focusedRow = await page.evaluate(() => !!document.activeElement?.closest(".turn-dock.touch-list"));
    check(focusedRow, `${shape.name}: Tab moves into the list`);
    await page.keyboard.press("Escape");
    await settle(page);
    check(!(await page.locator(".conversation-body[data-phone-dock]").count()) && await turnsButton.evaluate((el) => document.activeElement === el),
      `${shape.name}: Escape closes it and focus is back on Turns`);
    // Opened again by a finger, it closes from beside it: the scrim lies
    // over its button too.
    await press(page, workButton, true);
    await settle(page);
    check(await page.locator(".conversation-body[data-phone-dock='work']").count() === 1, `${shape.name}: Work opens again`);
    await tapBeside(page);
    await settle(page);
    check(!(await page.locator(".conversation-body[data-phone-dock]").count()), `${shape.name}: the Work panel closes again`);
    // The draft is still there.
    const kept = await composer(page, "Mori").innerText();
    check(kept.includes(draft), `${shape.name}: the draft is kept through panels and jumps`, kept);
    // No work: no Work button; Turns stays.
    await openAgent(page, "Hana", true);
    await page.waitForTimeout(900);
    check(!(await workButton.isVisible().catch(() => false)) && await turnsButton.isVisible(),
      `${shape.name}: a conversation with no work shows no Work button; Turns stays`);
    await shot(page, shape, "no-work");
  } finally {
    await context.close();
  }
}

/** Every kind of the work dock set to 0 in Appearance while there is still
 * work: the dock keeps each kind's heading, so its way into the whole list
 * and a phone's Work button stay (#1203 review, P2). */
const NO_KINDS = { jobs: 0, actions: 0, reviews: 0, subAgents: 0 };
async function kindsAtZero(shape) {
  const { context, page } = await open(shape, NO_KINDS);
  try {
    await openAgent(page, "Mori", shape.phone);
    const stop = page.locator(".conversation-body > .work-dock > .work-dock-open");
    const headings = page.locator(".conversation-body > .work-dock .work-dock-rest .work-dock-heading");
    if (baseline) {
      await shot(page, shape, "conversation");
      return;
    }
    if (shape.phone) {
      const workButton = page.locator(".phone-dock-work");
      check(await workButton.isVisible(), `${shape.name}: the Work button stays`);
      await press(page, workButton, true);
      await settle(page);
    } else {
      check(await stop.isVisible(), `${shape.name}: the dock keeps its way into the whole list`);
    }
    const names = await headings.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
    const items = await page.locator(".conversation-body > .work-dock .work-dock-item").count();
    check(names.length >= 4 && names[0].startsWith(words.jobs) && items === 0 && await headings.first().isVisible(),
      `${shape.name}: the dock shows each kind's heading and none of its work`, { names, items });
    await shot(page, shape, shape.phone ? "work-panel" : "conversation");
    if (!shape.phone) {
      await press(page, stop, shape.touch);
      await page.locator(".rail .work-activity-column").waitFor({ timeout: 4000 }).catch(() => {});
      const groups = await page.locator(".rail .work-activity-column-list section h3").allTextContents();
      check([words.jobs, words.ci, words.subAgents, words.reviews].every((g) => groups.includes(g)),
        `${shape.name}: its stop opens the whole work list`, groups);
    }
    // A kind's heading opens its own list; by touch, wider than a phone, the
    // dock takes no presses but its stop (T-15 V8).
    if (!shape.touch || shape.phone) {
      await press(page, headings.first(), shape.touch);
      await page.waitForTimeout(800);
      check(await page.locator("[role=dialog]").first().isVisible().catch(() => false), `${shape.name}: the Jobs heading opens the Jobs list`);
      await shot(page, shape, "jobs-list");
    }
  } finally {
    await context.close();
  }
}

const shapes = [
  { name: "desktop-1440", width: 1440, height: 900, touch: false, run: wide },
  { name: "touch-951", width: 951, height: 669, touch: true, run: wide },
  { name: "phone-390", width: 390, height: 844, touch: true, run: phone },
  // With the notice and the draft, these leave a panel less than two rows'
  // room above its button.
  { name: "phone-320", width: 320, height: 568, touch: true, short: true, run: phone },
  { name: "sideways-844", width: 844, height: 390, touch: true, short: true, run: phone },
  { name: "desktop-1440-kinds-0", width: 1440, height: 900, touch: false, run: kindsAtZero },
  { name: "touch-951-kinds-0", width: 951, height: 669, touch: true, run: kindsAtZero },
  { name: "phone-390-kinds-0", width: 390, height: 844, touch: true, phone: true, run: kindsAtZero },
];
const only = process.env.R92_SHAPES?.split(",");
for (const shape of shapes.filter((s) => !only || only.includes(s.name))) {
  try {
    await shape.run(shape);
  } catch (error) {
    report.failures.push({ name: `${shape.name}: threw`, extra: String(error?.stack || error) });
    console.log(`FAIL ${shape.name}: threw ${error?.stack || error}`);
  }
}
await browser.close();
await writeFile(resolve(output, `${report.mode}-${language}-report.json`), JSON.stringify(report, null, 2));
console.log(`\n${report.checks.length} passed, ${report.failures.length} failed; errors ${report.errors.length}, unexpected ${report.unexpected.length}, mutations ${report.mutations.length}`);
if (!baseline && (report.failures.length || report.errors.length || report.mutations.length)) process.exit(1);
