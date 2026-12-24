// The top of a project card in the rail (R-123), in Chromium, light and dark,
// English and Chinese, with a mouse and on a touch screen:
// - On a narrow rail (two lines), the line under the name (the Agent count,
//   or a folded card's marks) shares its centre with the fold button and +.
//   The house sits between the name and that line. Touch keeps its 40 px
//   targets (44 px on a phone).
// - On a normal or wide rail (one line), the name, house, arrow and + share
//   one centre, as before; a folded card's arrow and + centre on the name and
//   its marks.
// - The name, arrow and + keep their own space and each takes the tap at its
//   centre; a long name is cut short before the arrow. Tab goes name, arrow,
//   +. The arrow folds by tap or click; the name opens the Project page.
// - The heading and colour-band styles are measured too: given the report of
//   a run before the change (YUZUNO_BASELINE_REPORT), they must not move.
// Screens of the rail's top at one size for every case, so runs compare.
// Production bundle in an isolated browser with an explicit API fixture; no
// Core, daily window or writes.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { emptyHome, idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT || "../acceptance/project-card-head");
await mkdir(resolve(output, "shots"), { recursive: true });
const HOST = "yuzuno-project-card-head.test";
const report = { checks: [], failures: [], errors: [], unexpected: [], posts: [], screenshots: [], measures: [], otherStyles: {} };
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};

const base = {
  harness: "codex", cwd: "/fixture", model: "test-model", settings: {}, color: "sage", createdAt: "", updatedAt: "",
  status: "idle", unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, closedAt: null,
};
// The user's case: a project LA with one Agent. A second project has a name
// too long for any rail and something to show while folded.
const LONG = "Field notes for the spring survey and its archive";
const projects = [
  { id: "p1", name: "LA", defaultDirs: {}, archivedAt: null, createdAt: "", updatedAt: "" },
  { id: "p2", name: LONG, defaultDirs: {}, archivedAt: null, createdAt: "", updatedAt: "" },
];
const agents = [
  { ...base, id: "la-lead", name: "LA lead", projectId: "p1", unreadCount: 1 },
  { ...base, id: "mori", name: "Mori", projectId: "p2" },
  { ...base, id: "kaze", name: "Kaze", projectId: "p2", status: "working" },
  { ...base, id: "sora", name: "Sora", projectId: "p2", status: "waiting", pendingCount: 1 },
];
const home = {
  ...emptyHome,
  order: ["p1", "p2"],
  projects: projects.map((project) => ({
    project: { id: project.id, name: project.name },
    agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
    contentEditors: { version: 1, editorAgentIds: [] },
    errors: [], pending: [], jobs: [], unseen: 0, missing: [],
    brief: { version: 0, history: [], sections: [] },
  })),
};
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });

/** A window: a mouse at 1280 × 800, a touch screen (tablet) at 1180 × 820, or a phone at 390 × 844. */
async function open({ pointer, language, theme, rail, groups = "cards", selected = "mori" }) {
  const touch = pointer !== "mouse";
  const viewport = pointer === "phone" ? { width: 390, height: 844 } : pointer === "touch" ? { width: 1180, height: 820 } : { width: 1280, height: 800 };
  const context = await browser.newContext({
    viewport, deviceScaleFactor: 2, hasTouch: touch, isMobile: touch,
    locale: language === "zh" ? "zh-CN" : "en-US", timezoneId: "UTC", reducedMotion: "reduce",
  });
  await context.addInitScript(({ language, theme, rail, groups, selected }) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme, palette: theme === "dark" ? "yuzu" : "garden", fontSize: 16, projectGroups: groups }));
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: language === "zh" ? "zh-Hans" : "en" }));
    if (rail) localStorage.setItem("yuzuno.panel-widths", JSON.stringify({ rail }));
    if (selected) localStorage.setItem("yuzuno.selected.ws", JSON.stringify(selected));
  }, { language, theme, rail, groups, selected });
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method !== "GET") {
      report.posts.push(`${method} ${path}`);
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const agent = agents.find((a) => path === `/api/agents/${a.id}`);
    if (agent) return route.fulfill({ json: { agent, pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const json = {
      "/api/workspace": { workspace: { id: "ws" }, projects, agents, runtime: { connected: true }, defaultCwd: "/fixture" },
      "/api/home": home,
      "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget, "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs,
      "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/backlog": { observedAt: new Date().toISOString(), agents: {} },
      "/api/machines": { machines: [{ id: "local", name: "Core host", kind: "local", defaultCwd: "/fixture" }] },
      "/api/models": { models: [] },
      "/api/catchup": { items: [], generatedAt: "", source: "records", coverage: { fromSeq: 0, toSeq: 0 } },
    }[path];
    if (json) return route.fulfill({ json });
    if (/^\/api\/projects\/[^/]+\/requests$/.test(path)) return route.fulfill({ json: { requests: [], hasMore: false } });
    if (path.startsWith("/api/")) return route.fulfill({ json: {} });
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    assert.ok(file.startsWith(dist + "/"));
    try {
      await route.fulfill({ body: await readFile(file), contentType: types[extname(file)] });
    } catch {
      await route.fulfill({ status: 404, body: "" });
    }
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${pointer} ${language} ${theme} ${rail}: ${error.message}`));
  await page.goto(`http://${HOST}/`);
  await page.locator(".agent-list .project-group").first().waitFor({ timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  return { page, close: () => context.close() };
}

/** Where a card's top parts are, in CSS px from the top of the window. */
const measureCard = (page, key) =>
  page.evaluate((key) => {
    const card = document.querySelector(`.agent-list > .project-group-cards[data-group="${key}"]`);
    const q = (selector) => card.querySelector(selector);
    const round = (n) => Math.round(n * 100) / 100;
    const rect = (r) => ({ top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right), width: round(r.width), height: round(r.height), mid: round((r.top + r.bottom) / 2) });
    const box = (el) => (el ? rect(el.getBoundingClientRect()) : null);
    // What a line shows, rather than its box: the union of its rendered text and marks.
    const ink = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const r = range.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? rect(r) : null;
    };
    const toggle = q(".project-group-toggle"), name = q(".project-group-name"), sub = q(".project-group-sub");
    const fold = q(".project-group-fold"), add = q(".project-group-add");
    const takesTap = (el, owner = el) => {
      const b = el.getBoundingClientRect();
      const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return !!at && owner.contains(at);
    };
    return {
      widthClass: document.querySelector(".rail")?.dataset.railWidth ?? null,
      // The rail as drawn: a wide choice is held to what the window leaves it.
      railWidth: Math.round(document.querySelector(".rail")?.getBoundingClientRect().width ?? 0),
      phone: document.querySelector(".app").classList.contains("phone"),
      folded: card.classList.contains("is-folded"),
      current: toggle.getAttribute("aria-current"),
      card: box(card), head: box(q(".project-group-head")), toggle: box(toggle),
      tile: box(q(".project-group-tile")),
      name: box(name), nameInk: ink(name), nameCut: name.scrollWidth > name.clientWidth + 1,
      sub: box(sub), subInk: ink(sub), subText: sub.innerText.replace(/\s+/g, " ").trim(),
      // Recorded, not judged here: the narrowest rail's 40 px touch targets leave the count no room.
      subClipped: sub.scrollWidth > sub.clientWidth + 1,
      fold: box(fold), foldIcon: box(fold.querySelector(".project-group-chevron")),
      add: box(add), addIcon: box(add.querySelector("svg")),
      taps: { name: takesTap(name, toggle), fold: takesTap(fold), add: takesTap(add) },
      labels: { fold: fold.getAttribute("aria-label"), add: add.getAttribute("aria-label"), expanded: fold.getAttribute("aria-expanded") },
    };
  }, key);

// Chromium places these boxes on half pixels at this scale; more is a visible step.
const TOLERANCE = 0.5;
const off = (a, b) => Math.round(Math.abs(a - b) * 100) / 100;
/** What is wrong with one card's top, as sentences; empty when nothing is. */
function problems(m, pointer) {
  const out = [];
  const twoLine = m.widthClass !== null;
  const text = m.nameInk && m.subInk ? { top: m.nameInk.top, bottom: m.subInk.bottom, mid: (m.nameInk.top + m.subInk.bottom) / 2 } : null;
  if (twoLine) {
    if (!m.subInk) out.push("no line under the name");
    else {
      const fold = off(m.subInk.mid, m.fold.mid), add = off(m.subInk.mid, m.add.mid);
      if (fold > TOLERANCE || add > TOLERANCE)
        out.push(`the line under the name is ${round(m.fold.mid - m.subInk.mid)} px above the arrow's centre and ${round(m.add.mid - m.subInk.mid)} px above +'s`);
      if (m.nameInk && m.nameInk.bottom > m.subInk.top + 0.5) out.push("the name and the line under it overlap");
      if (m.sub.left < m.tile.right) {
        // The narrowest rail's folded marks go under the house, which stays beside the name.
        if (off(m.tile.mid, m.name.mid) > 0.5) out.push(`the house is ${round(m.tile.mid - m.name.mid)} px off the name above the marks`);
      } else if (m.nameInk && !(m.tile.mid > m.nameInk.mid && m.tile.mid < m.subInk.mid))
        out.push(`the house (${m.tile.mid}) is not between the name (${m.nameInk.mid}) and the line under it (${m.subInk.mid})`);
    }
    if (m.name.bottom > Math.min(m.fold.top, m.add.top) + 0.5) out.push("the name's line reaches into the arrow and +");
  } else {
    if (m.subInk && text) {
      // Folded with marks: the arrow and + centre on the name and its marks.
      if (off(text.mid, m.fold.mid) > TOLERANCE || off(text.mid, m.add.mid) > TOLERANCE)
        out.push(`the arrow and + are ${round(m.fold.mid - text.mid)} / ${round(m.add.mid - text.mid)} px off the name and marks`);
    } else {
      if (off(m.name.mid, m.tile.mid) > 0.5) out.push(`the name is ${round(m.name.mid - m.tile.mid)} px off the house`);
      if (off(m.fold.mid, m.tile.mid) > TOLERANCE || off(m.add.mid, m.tile.mid) > TOLERANCE)
        out.push(`the arrow and + are ${round(m.fold.mid - m.tile.mid)} / ${round(m.add.mid - m.tile.mid)} px off the house`);
    }
    if (m.name.right > m.fold.left + 0.5) out.push("the name runs into the arrow");
  }
  for (const [part, icon] of [["fold", "foldIcon"], ["add", "addIcon"]])
    if (off(m[part].mid, m[icon].mid) > 1) out.push(`${part}'s icon is off its button's centre`);
  const least = pointer === "phone" ? 44 : pointer === "touch" ? 40 : null;
  if (least && (m.fold.width < least || m.fold.height < least || m.add.width < least || m.add.height < least))
    out.push(`touch targets under ${least} px: arrow ${m.fold.width}×${m.fold.height}, + ${m.add.width}×${m.add.height}`);
  if (!least && (m.add.width < 28 || m.add.height < 28 || m.fold.height < 26)) out.push(`mouse targets shrank: arrow ${m.fold.width}×${m.fold.height}, + ${m.add.width}×${m.add.height}`);
  if (m.add.left - m.fold.right < 3.5) out.push(`the arrow and + are ${round(m.add.left - m.fold.right)} px apart`);
  if (m.add.right > m.card.right || m.fold.top < m.card.top || m.add.bottom > m.card.bottom) out.push("the arrow or + leaves the card");
  for (const [part, ok] of Object.entries(m.taps)) if (!ok) out.push(`${part} does not take the tap at its centre`);
  return out;
}
const round = (n) => Math.round(n * 100) / 100;

async function shot(page, name) {
  // Nothing hovered or focused: a screen shows the card at rest.
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.mouse.move(0, 0).catch(() => {});
  const rail = await page.locator(".rail").boundingBox();
  // One size for every run: the rail's top 240 px at its width.
  await page.screenshot({ path: resolve(output, "shots", name), clip: { x: rail.x, y: rail.y, width: rail.width, height: 240 }, animations: "disabled" });
  report.screenshots.push(`shots/${name}`);
}
const fold = (page, pointer, key) => {
  const button = page.locator(`.agent-list > .project-group-cards[data-group="${key}"] .project-group-fold`);
  return pointer === "mouse" ? button.click() : button.tap();
};
const isFolded = (page, key, folded) =>
  page.waitForFunction(([key, folded]) => document.querySelector(`.agent-list > .project-group[data-group="${key}"]`)?.classList.contains("is-folded") === folded, [key, folded]);

function record(scenario, key, m, pointer) {
  const found = problems(m, pointer);
  report.measures.push({ ...scenario, group: key, ...m, problems: found });
  if (found.length) report.failures.push(`${Object.values(scenario).join(" ")} ${key}: ${found.join("; ")}`);
  return found;
}

const rails = [180, 244, 302, 480];
let current;
try {
  for (const pointer of ["mouse", "touch"])
    for (const language of ["zh", "en"])
      for (const theme of ["light", "dark"])
        for (const rail of rails) {
          current = await open({ pointer, language, theme, rail });
          const { page } = current;
          const scenario = { pointer, language, theme, rail };
          for (const key of ["p1", "p2"]) {
            const m = await measureCard(page, key);
            assert.equal(m.widthClass, rail < 220 ? "tight" : rail < 260 ? "narrow" : null);
            assert.equal(m.folded, false);
            if (key === "p1") assert.equal(m.subText, m.widthClass === "tight" ? "1" : m.widthClass ? (language === "zh" ? "1 个 Agent" : "1 agent") : "");
            if (key === "p2" && rail < 480) assert.ok(m.nameCut, `${rail}: the long name is cut short`);
            record({ ...scenario, state: "open" }, key, m, pointer);
          }
          await shot(page, `${pointer}-${language}-${theme}-${rail}-open.png`);
          for (const key of ["p1", "p2"]) {
            await fold(page, pointer, key);
            await isFolded(page, key, true);
          }
          for (const key of ["p1", "p2"]) {
            const m = await measureCard(page, key);
            assert.equal(m.labels.expanded, "false");
            record({ ...scenario, state: "folded" }, key, m, pointer);
          }
          await shot(page, `${pointer}-${language}-${theme}-${rail}-folded.png`);
          // Opened again, so the next load starts open.
          for (const key of ["p1", "p2"]) {
            await fold(page, pointer, key);
            await isFolded(page, key, false);
          }
          await current.close();
          current = null;
        }
  check(`cards measured at ${rails.join(", ")} px, mouse and touch, Chinese and English, light and dark, open and folded`, { cases: report.measures.length });

  // A phone: the list at full width, one line, 44 px targets.
  for (const theme of ["light", "dark"]) {
    current = await open({ pointer: "phone", language: "zh", theme, rail: null, selected: null });
    const { page } = current;
    for (const key of ["p1", "p2"]) {
      const m = await measureCard(page, key);
      assert.ok(m.phone && m.widthClass === null, "a phone's list");
      record({ pointer: "phone", language: "zh", theme, rail: "phone", state: "open" }, key, m, "phone");
    }
    await shot(page, `phone-zh-${theme}-open.png`);
    await current.close();
    current = null;
  }
  check("a phone's list at full width keeps one line and 44 px targets");

  // The name opens its Project page by tap; the card stays aligned while current.
  for (const rail of [244, 302]) {
    current = await open({ pointer: "touch", language: "zh", theme: "light", rail });
    const { page } = current;
    await page.locator('.agent-list > .project-group-cards[data-group="p1"] .project-group-name').tap();
    await page.locator('[data-project-home="p1"]').waitFor({ timeout: 10_000 });
    const m = await measureCard(page, "p1");
    assert.equal(m.current, "page", "the tapped card is the open Project page");
    record({ pointer: "touch", language: "zh", theme: "light", rail, state: "current" }, "p1", m, "touch");
    await shot(page, `touch-zh-light-${rail}-current.png`);
    await current.close();
    current = null;
  }
  check("a tap on the name opens the Project page, and the card keeps its alignment while it is current");

  // Tab goes name, arrow, +; + opens New agent in its project.
  current = await open({ pointer: "mouse", language: "en", theme: "light", rail: 244 });
  {
    const { page } = current;
    const card = page.locator('.agent-list > .project-group-cards[data-group="p1"]');
    await card.locator(".project-group-toggle").focus();
    const focused = () => page.evaluate(() => document.activeElement?.className.split(" ")[0] ?? null);
    assert.equal(await focused(), "project-group-toggle");
    await page.keyboard.press("Tab");
    assert.equal(await focused(), "project-group-fold", "Tab from the name reaches its arrow");
    await page.keyboard.press("Tab");
    assert.equal(await focused(), "project-group-add", "Tab from the arrow reaches its +");
    // What the New agent dialog asks of Core is its own business, not this check's.
    const posts = report.posts.length;
    await page.keyboard.press("Enter");
    await page.locator('[role="dialog"]').first().waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    report.dialogPosts = report.posts.splice(posts);
  }
  await current.close();
  current = null;
  check("Tab goes name, arrow, +; + opens New agent");

  // The other styles: where their heading's parts are, to compare with a run before the change.
  for (const groups of ["headers", "bands"])
    for (const rail of [180, 244, 302]) {
      current = await open({ pointer: "mouse", language: "en", theme: "light", rail, groups });
      report.otherStyles[`${groups}-${rail}`] = await current.page.evaluate(() => {
        const r = document.querySelector(".rail").getBoundingClientRect();
        const box = (el) => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return [b.left - r.left, b.top - r.top, b.width, b.height].map((n) => Math.round(n * 100) / 100);
        };
        return [...document.querySelectorAll(".agent-list > .project-group")].map((g) => ({
          group: g.dataset.group, style: [...g.classList].find((c) => /^project-group-(headers|cards|bands)$/.test(c)) ?? null,
          head: box(g.querySelector(".project-group-head")), name: box(g.querySelector(".project-group-name")),
          fold: box(g.querySelector(".project-group-fold")), add: box(g.querySelector(".project-group-add")),
        }));
      });
      await current.close();
      current = null;
    }
  if (process.env.YUZUNO_BASELINE_REPORT) {
    const before = JSON.parse(await readFile(process.env.YUZUNO_BASELINE_REPORT, "utf8")).otherStyles;
    assert.deepEqual(report.otherStyles, before, "headings and colour bands are where they were");
    check("headings and colour bands are where they were before the change");
  }

  // After the whole matrix is measured, so a failure lists every case.
  assert.deepEqual(report.failures, [], `${report.failures.length} card tops out of line:\n${report.failures.join("\n")}`);
  check("every card top is in line: the line under the name with the arrow and +, the house with the name");
  assert.deepEqual(report.errors, [], "no page errors");
  assert.deepEqual(report.unexpected, [], "nothing asked of another host");
  assert.deepEqual(report.posts, [], "no writes");
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.error = error.stack || String(error);
  process.exitCode = 1;
  if (current) await current.page.screenshot({ path: resolve(output, "failure.png") }).catch(() => {});
} finally {
  await browser.close().catch(() => {});
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`${report.status}: ${resolve(output, "report.json")}`);
  if (report.error) console.error(report.error);
}
