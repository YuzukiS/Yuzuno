import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// A Project's scheduled tasks in its page's right column (YN-264, R-78), the
// production section in an isolated page: Core's list of refreshes read once
// when it opens and again when Core says one changed, never on a timer; only
// this Project's, by id; a click opens the report on Home, or the newest
// version Core keeps of one marked seen; another Project's page never shows
// this one's, not even for a moment. Synthetic data only.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "project-schedules-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  // As ProjectHome draws it: one per Project's page, its key the Project's id, first in the narrow page's fold and,
  // once the page has measured itself wide (a layout effect), beside the requests: mounted anew there.
  await writeFile(
    entry,
    `import React, {useLayoutEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ProjectSchedules} from ${JSON.stringify(path.join(root, "src/home/ProjectSchedules.tsx"))};
function Page() {
  const [state, setState] = useState(window.initial);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => setWide(true), []);
  window.setPage = (change) => setState((was) => ({...was, ...change}));
  const section = <ProjectSchedules key={state.projectId} projectId={state.projectId} workspaceId={state.workspaceId}
    revision={state.revision} live={state.live} readOnly={state.readOnly} onReport={(link) => window.opened.push(link)} />;
  return wide ? <aside>{section}</aside> : <details>{section}</details>;
}
createRoot(document.getElementById('root')).render(<Page />);`,
  );
  const result = await build({
    root,
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    plugins: [react()],
    build: { write: false, lib: { entry, name: "ProjectSchedulesUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
async function until(read, what, page) {
  for (let i = 0; i < 80; i++) {
    if (read()) return;
    await tick();
  }
  if (page) console.log("DEBUG", JSON.stringify({ html: page.doc.body.innerHTML.slice(0, 2000), requests: page.requests, errors: page.errors }));
  assert.fail(`Timed out waiting for ${what}`);
}

const reason = (code, message, messageZh) => ({ code, message, messageZh });
const refresh = (extra = {}) => ({
  projectId: "p1", projectName: "Research", identity: 7, key: "weekly", title: "Weekly round-up", live: true,
  version: 1, cadence: { every: "week", at: "09:00", days: [1] }, zone: "local", utcOffset: "-05:00",
  instruction: "Summarise the week.", enabled: true, pausedReason: null, weeklyRuns: 1,
  nextAt: "2026-12-14T14:00:00Z", lastSlot: null, run: null, recent: [], failures: 0, waiting: null, versions: 1,
  createdAt: "2026-12-07T06:00:00Z", createdBy: "lead", updatedAt: "2026-12-07T06:00:00Z", ...extra,
});
const list = (items) => ({ limits: { version: 1, minHours: 1, maxActive: 10, pauseAfterFailures: 3,
  ranges: { minHours: [1, 24], maxActive: [1, 50], pauseAfterFailures: [1, 10] } }, total: { cards: items.length, active: 0, weeklyRuns: 0 }, items });
// Two Projects with the same name: only their ids tell them apart.
const ours = [
  refresh({ identity: 7, title: "Weekly round-up" }),
  refresh({ identity: 8, key: "digest", title: "Seen digest", live: false, cadence: { every: "day", at: "08:00" }, nextAt: "2026-12-08T13:00:00Z" }),
  refresh({ identity: 9, key: "nightly", title: "Nightly briefing", enabled: false, nextAt: null,
    pausedReason: reason("failures", "Paused after 3 failures in a row", "连续失败 3 次，已自动暂停") }),
  refresh({ identity: 6, key: "yn-1", title: "Archived weekly", live: false, enabled: false, nextAt: null,
    pausedReason: reason("card_archived", "The card's task ended, so the card was archived", "卡片对应的任务已结束，卡片已归档") }),
];
const theirs = [refresh({ projectId: "p2", identity: 7, key: "papers", title: "Their papers", cadence: { every: "hours", at: "00:00", hours: 6 } })];
const liveSection = { id: 7, key: "weekly", kind: "report", title: "Weekly round-up", version: 4 };

/** The section in a page whose Core answers `answer(method, route)` with {status, body} (or a promise of one);
 * `language` is this device's choice, as the app keeps it. */
async function mount(initial, answer, language = "en") {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e.message));
  vc.on("error", (...args) => errors.push(args.map(String).join(" ")));
  vc.on("warn", (...args) => errors.push(`warn: ${args.map(String).join(" ")}`));
  const dom = new JSDOM('<div id="root"></div>', { url: "https://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: vc });
  const { window } = dom;
  const page = { dom, window, doc: window.document, errors, requests: [] };
  window.initial = { workspaceId: "w1", revision: 0, live: [], readOnly: false, ...initial };
  window.opened = [];
  window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const route = String(url).slice(String(url).indexOf("/api"));
    page.requests.push(`${method} ${route}`);
    const reply = (await answer(method, route)) ?? { status: 500, body: { error: `unexpected ${method} ${route}` } };
    const status = reply.status ?? 200;
    const text = JSON.stringify(reply.body);
    return { ok: status < 400, status, text: async () => text, json: async () => reply.body };
  };
  window.eval(bundle);
  return page;
}
const rows = (page) => [...page.doc.querySelectorAll(".home-schedule")].map((row) => ({
  title: row.querySelector("strong").textContent,
  paused: row.querySelector(".home-schedule-paused")?.textContent ?? null,
  meta: row.querySelector(".home-schedule-meta").textContent,
}));
const reads = (page) => page.requests.filter((r) => r === "GET /api/brief-refreshes").length;
// The links the page opened, as plain values (they are the page's own objects).
const opened = (page) => JSON.parse(JSON.stringify(page.window.opened));

test("the Project's own schedules, the ones on first, its archived one left out; one read, though the page moves its column as it first draws (YN-264)", async () => {
  const page = await mount({ projectId: "p1", live: [liveSection] },
    (method, route) => (route === "/api/brief-refreshes" ? { body: list([...theirs, ...ours]) } : undefined));
  await until(() => page.doc.querySelector(".home-schedule"), "the rows", page);
  const section = page.doc.querySelector("section.home-schedules");
  assert.equal(section.getAttribute("aria-label"), "Scheduled tasks");
  assert.equal(section.querySelector("h3").textContent.trim(), "Scheduled tasks");
  const shown = rows(page);
  assert.deepEqual(shown.map((row) => row.title), ["Seen digest", "Weekly round-up", "Nightly briefing"]);
  assert.match(shown[0].meta, /^Daily 08:00 · Next /);
  assert.match(shown[1].meta, /^Weekly Mon 09:00 · Next /);
  assert.deepEqual(shown[2], { title: "Nightly briefing", paused: "Paused", meta: "Weekly Mon 09:00 · Paused after 3 failures in a row" });
  assert.equal(shown.filter((row) => row.paused).length, 1);
  assert.doesNotMatch(section.textContent, /Their papers|Archived weekly/);
  await tick();
  assert.equal(reads(page), 1, "read once, never again on its own");
  assert.deepEqual(page.errors, []);
});

test("a click opens the report on Home at once, or the newest version Core keeps of one marked seen", async () => {
  const versions = { projectId: "p1", identity: 8, key: "digest",
    versions: [{ version: 5, at: "2026-12-07T13:00:00Z", title: "Seen digest", lead: null, live: false, historyReason: "seen" },
      { version: 4, at: "2026-12-06T13:00:00Z", title: "Seen digest", lead: null, live: false, historyReason: "refreshed" }] };
  const page = await mount({ projectId: "p1", live: [liveSection] }, (method, route) => {
    if (route === "/api/brief-refreshes") return { body: list(ours) };
    if (route === "/api/projects/p1/brief/refreshes/8/versions") return { body: versions };
    if (route === "/api/projects/p1/brief/refreshes/9/versions") return { status: 404, body: { error: "No card with this identity is kept now.", code: "section_not_found" } };
    return undefined;
  });
  await until(() => page.doc.querySelector(".home-schedule"), "the rows", page);
  const row = (identity) => page.doc.querySelector(`.home-schedule[data-schedule="${identity}"]`);
  row(7).click();
  // The report's own version (4), never the schedule's (1).
  assert.deepEqual(opened(page), [{ key: "weekly", version: 4, sectionId: 7 }], "the live version, read from Home");
  assert.ok(!page.requests.some((r) => r.includes("/refreshes/7/")), "nothing read for a report on Home");
  row(8).click();
  await until(() => page.window.opened.length === 2, "the seen report opened", page);
  assert.deepEqual(opened(page)[1], { key: "digest", version: 5, sectionId: 8 });
  row(9).click();
  await until(() => page.doc.querySelector(".home-schedules [role=alert]"), "why it didn't open", page);
  assert.match(page.doc.querySelector(".home-schedules [role=alert]").textContent, /No card with this identity is kept now/);
  assert.equal(page.window.opened.length, 2);
  assert.deepEqual(page.errors, []);
});

test("read again only when Core says a refresh changed; a paused one then says so", async () => {
  let items = [refresh()];
  const page = await mount({ projectId: "p1" }, (method, route) => (route === "/api/brief-refreshes" ? { body: list(items) } : undefined));
  await until(() => page.doc.querySelector(".home-schedule"), "the row", page);
  assert.equal(rows(page)[0].paused, null);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reads(page), 1);
  items = [refresh({ enabled: false, nextAt: null, pausedReason: reason("paused", "Paused by you", "你暂停了它") })];
  page.window.setPage({ revision: 1 });
  await until(() => rows(page)[0]?.paused === "Paused", "the pause shown", page);
  assert.equal(rows(page)[0].meta, "Weekly Mon 09:00 · Paused by you");
  assert.equal(reads(page), 2);
});

test("another Project's page shows its own at once from the last read, never this one's", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const page = await mount({ projectId: "p1" }, async (method, route) => {
    if (route !== "/api/brief-refreshes") return undefined;
    calls++;
    if (calls === 2) await held;
    return { body: list([...ours, ...theirs]) };
  });
  await until(() => page.doc.querySelector(".home-schedule"), "the first page's rows", page);
  const seen = [];
  const observer = new page.window.MutationObserver(() => seen.push(page.doc.querySelector(".home-schedules")?.textContent ?? ""));
  observer.observe(page.doc.getElementById("root"), { childList: true, subtree: true, characterData: true });
  page.window.setPage({ projectId: "p2" });
  await until(() => rows(page).length === 1, "the other page's own row before its read answers", page);
  assert.deepEqual(rows(page).map((row) => row.title), ["Their papers"]);
  assert.equal(rows(page)[0].meta.startsWith("Every 6 h · Next "), true);
  assert.equal(calls, 2, "its own read is under way");
  release();
  await until(() => page.requests.length === 2 && reads(page) === 2, "its read answered", page);
  await tick();
  observer.disconnect();
  assert.ok(seen.length > 0);
  assert.deepEqual(seen.filter((text) => /Weekly round-up|Seen digest|Nightly briefing/.test(text)), [], "never the first Project's");
});

test("none: one line; an older Core without the list, or a read-only page: no section and no read", async () => {
  const empty = await mount({ projectId: "p1" }, (method, route) => (route === "/api/brief-refreshes" ? { body: list(theirs) } : undefined));
  await until(() => empty.doc.querySelector(".home-schedules"), "the section", empty);
  assert.equal(empty.doc.querySelector(".home-schedules .home-note").textContent, "No scheduled tasks");
  assert.equal(empty.doc.querySelectorAll(".home-schedules li").length, 0);

  const older = await mount({ projectId: "p1" }, () => ({ status: 404, body: { error: "not found" } }));
  await until(() => older.requests.length === 1, "the read", older);
  await tick();
  assert.equal(older.doc.querySelector(".home-schedules"), null);

  const readOnly = await mount({ projectId: "p1", readOnly: true }, () => ({ body: list(ours) }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(readOnly.requests, []);
  assert.equal(readOnly.doc.querySelector(".home-schedules"), null);
});

test("in Chinese: the section's name and the card's own words", async () => {
  const page = await mount({ projectId: "p1" }, (method, route) => (route === "/api/brief-refreshes" ? { body: list(ours) } : undefined), "zh-Hans");
  await until(() => page.doc.querySelector(".home-schedule"), "the rows", page);
  assert.equal(page.doc.querySelector(".home-schedules h3").textContent.trim(), "定时任务");
  assert.equal(page.doc.querySelector(".home-schedules").getAttribute("aria-label"), "定时任务");
  const shown = rows(page);
  assert.match(shown.find((row) => row.title === "Weekly round-up").meta, /^每周 一 09:00 · 下次 /);
  assert.deepEqual(shown.find((row) => row.title === "Nightly briefing"), { title: "Nightly briefing", paused: "已暂停", meta: "每周 一 09:00 · 连续失败 3 次，已自动暂停" });
});
