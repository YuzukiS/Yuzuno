// The rail led by Project Home (R-58), in a browser: Yuzu dark, project cards.
// - The heading and the first project card share their left and right edges
//   at every rail width, with a classic scrollbar's gutter and without one.
// - The heading stays on one line. With or without an Agent waiting, the
//   card follows it directly, with no Next needs you button or empty row.
// - A card's name and the row around it open its Project Home; its arrow only
//   folds; its + stands apart from the arrow, in the heading's + column.
// - The closed Agents are an entry at the list's end, and the closed list's
//   heading goes back.
// - Screens of the three states: nothing waiting, a Project Home open, an
//   Agent open; at 302 px (normal) and 244 px (narrow).
// Production bundle in an isolated browser with an explicit API fixture; no
// Core, daily window or writes.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { tipText } from "./tip-browser.mjs";
import { emptyHome, idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT || "../acceptance/rail-navigation");
await mkdir(output, { recursive: true });
const HOST = "yuzuno-rail-navigation.test";
const report = { checks: [], errors: [], unexpected: [], posts: [], screenshots: [], measures: [] };
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};

const base = {
  harness: "codex", cwd: "/fixture", model: "test-model", settings: {}, color: "sage", createdAt: "", updatedAt: "",
  status: "idle", unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, closedAt: null,
};
const projects = [
  { id: "p1", name: "yuzuno-next", defaultDirs: {}, archivedAt: null, createdAt: "", updatedAt: "" },
  { id: "p2", name: "Field notes", defaultDirs: {}, archivedAt: null, createdAt: "", updatedAt: "" },
];
const agentsWith = (waiting) => [
  { ...base, id: "lead", name: "Dev Lead", projectId: "p1", status: waiting ? "waiting" : "idle", pendingCount: waiting ? 1 : 0 },
  { ...base, id: "kaze", name: "YN-201 · 设置导出", projectId: "p1", status: "working" },
  { ...base, id: "mori", name: "Mori", projectId: "p1" },
  { ...base, id: "hana", name: "Hana", projectId: "p2", unreadCount: 1 },
  { ...base, id: "old1", name: "Old one", projectId: "p1", status: "offline", closedAt: "2026-10-16T00:00:00Z" },
  { ...base, id: "old2", name: "Old two", projectId: "p2", status: "offline", closedAt: "2026-10-16T00:00:00Z" },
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

async function open(browser, { rail, waiting = true, agents = agentsWith(waiting), selected = "mori", floating = false, theme = "dark", palette = "yuzu" }) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce" });
  await context.addInitScript(({ rail, selected, floating, theme, palette }) => {
    if (window !== window.top) return;
    // A scrollbar that takes no room, as an overlay one doesn't: the app's own
    // 7 px scrollbar style keeps a gutter even where Chromium hides scrollbars.
    if (floating)
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = ".rail * { scrollbar-width: none !important; }";
        document.head.append(style);
      });
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme, palette, fontSize: 16, projectGroups: "cards" }));
    localStorage.setItem("yuzuno.panel-widths", JSON.stringify({ rail }));
    localStorage.setItem("yuzuno.selected.ws", JSON.stringify(selected));
  }, { rail, selected, floating, theme, palette });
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
  page.on("pageerror", (error) => report.errors.push(`${rail}: ${error.message}`));
  await page.goto(`http://${HOST}/`);
  await page.locator('.agent-row[data-agent-id="mori"]').waitFor({ timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  return { page, close: () => context.close() };
}

// Where the rail's parts are, relative to the rail.
const measure = (page) =>
  page.evaluate(() => {
    const rail = document.querySelector(".rail").getBoundingClientRect();
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: +(r.left - rail.left).toFixed(2), right: +(rail.right - r.right).toFixed(2), top: +(r.top - rail.top).toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) };
    };
    const card = document.querySelector(".agent-list > .project-group-cards");
    const list = document.querySelector(".agent-list");
    const heading = document.querySelector(".rail-heading");
    return {
      rail: Math.round(rail.width),
      widthClass: document.querySelector(".rail").dataset.railWidth ?? null,
      gutter: list.offsetWidth - list.clientWidth,
      heading: box(heading),
      headingWraps: heading.scrollWidth > heading.clientWidth + 1 || heading.getBoundingClientRect().height > 30,
      title: box(heading.querySelector(":scope > span")),
      headingAdd: box(heading.querySelector(".rail-actions .icon-button:last-child")),
      next: box(document.querySelector(".rail .next-needs-you")),
      scrollable: list.scrollHeight > list.clientHeight,
      leadState: list.querySelector('.agent-row[data-agent-id="lead"]').dataset.island,
      card: box(card),
      toggle: box(card.querySelector(".project-group-toggle")),
      name: box(card.querySelector(".project-group-name")),
      tile: box(card.querySelector(".project-group-tile")),
      subtitle: card.querySelector(".project-group-sub").innerText.trim(),
      fold: box(card.querySelector(".project-group-fold")),
      add: box(card.querySelector(".project-group-add")),
      row: box(card.querySelector(".agent-row")),
      closed: box(document.querySelector(".closed-entry")),
      // The line under the name shows all it holds: nothing cut off.
      subClipped: (() => {
        const sub = card.querySelector(".project-group-sub");
        return sub.scrollWidth > sub.clientWidth + 1;
      })(),
      lastInList: list.lastElementChild?.className ?? null,
      pill: !!document.querySelector(".agent-scope"),
    };
  });

const near = (a, b, tolerance = 0.5) => Math.abs(a - b) <= tolerance;
function checkRailStart(m, waiting) {
  const { rail, heading, card, toggle, name, fold, row } = m;
  assert.equal(m.leadState, waiting ? "waiting" : "idle", "the Agent row still shows its own state");
  assert.equal(m.next, null, `${rail} px: no Next needs you button in the rail`);
  assert.ok(near(heading.left, card.left) && near(heading.right, card.right),
    `${rail} px: the heading and first card share both edges: ${JSON.stringify({ heading, card })}`);
  // Only the list's normal 8 px top padding comes between them.
  assert.ok(near(card.top - heading.top - heading.height, 8) && card.top <= 56,
    `${rail} px: no space reserved for a waiting row: ${JSON.stringify({ heading, card })}`);
  assert.ok(name.width > 0 && (name.left + name.width <= fold.left || name.top + name.height <= fold.top) &&
    toggle.top + toggle.height <= row.top, `${rail} px: project name, fold button and first Agent have separate space`);
}
const shot = async (page, name) => {
  await page.locator(".rail").screenshot({ path: resolve(output, name), animations: "disabled" });
  report.screenshots.push(name);
};

// R-105: the working count under a folded project's name shares the row's
// background. The total on the arrow is a separate count.
async function checkFoldedMarks(browser, rail, theme, multi) {
  const agents = [
    ...agentsWith(multi),
    { ...base, id: "pine", projectId: "p1", name: "Pine", status: "working" },
    { ...base, id: "echo", projectId: "p1", name: "Echo", unreadCount: multi ? 2 : 0 },
    { ...base, id: "kai", projectId: "p1", name: "Kai" },
  ];
  const { page, close } = await open(browser, { rail, theme, agents, palette: theme === "light" ? "garden" : "yuzu" });
  try {
    const group = page.locator('.project-group-cards[data-group="p1"]');
    const toggle = group.locator(".project-group-toggle");
    const summary = group.locator(".project-group-summary");
    await group.locator(".project-group-fold").click();
    await summary.waitFor({ timeout: 5000 });
    const words = multi ? "1 needs you, 2 working, 1 unread" : "2 working";
    for (const selected of [false, true]) {
      if (selected) {
        await group.locator(".project-group-name").click();
        await page.locator('[data-project-home="p1"]').waitFor({ timeout: 5000 });
      }
      assert.equal(await toggle.getAttribute("aria-current"), selected ? "page" : null);
      assert.equal(await toggle.getAttribute("aria-label"), `Open yuzuno-next's project page · 6 agents · ${words}`);
      assert.equal(await group.locator(".project-group-count").textContent(), "6");
      assert.equal(await summary.getAttribute("aria-label"), words);
      const dot = await summary.locator(".status-dot.working").evaluate((el) => {
        const style = getComputedStyle(el);
        return { color: style.backgroundColor, shadow: style.boxShadow };
      });
      assert.notEqual(dot.color, "rgba(0, 0, 0, 0)", "the working dot keeps its palette colour");
      assert.equal(dot.shadow, "none", "no clipped halo around the dot");
      const marks = await summary.evaluate((el) => {
        const area = el.parentElement.getBoundingClientRect();
        return [...el.children].map((mark) => {
          const box = mark.getBoundingClientRect();
          const symbol = mark.firstElementChild.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(mark.lastChild);
          const middle = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return {
            count: mark.textContent, background: getComputedStyle(mark).backgroundColor,
            visible: box.left >= area.left && box.right <= area.right + 0.5 && box.top >= area.top &&
              box.bottom <= area.bottom + 0.5 && mark.contains(middle),
            gap: range.getBoundingClientRect().left - symbol.right,
            centered: Math.abs(symbol.top + symbol.height / 2 - box.top - box.height / 2) < 1,
          };
        });
      });
      report.measures.push({ rail, theme, selected, dot, marks });
      assert.deepEqual(marks.map((m) => m.count), multi ? ["1", "2", "1"] : ["2"]);
      for (const mark of marks) {
        assert.equal(mark.background, "rgba(0, 0, 0, 0)", "the card shows through the status mark");
        assert.ok(mark.visible && mark.centered && mark.gap >= 3, JSON.stringify({ rail, theme, selected, mark }));
      }
    }
    const tip = await tipText(page, summary);
    for (const word of words.split(", ")) assert.ok(tip?.includes(word), `missing ${word} in ${tip}`);
  } finally {
    await close();
  }
}

const widths = [180, 244, 302, 480];
let current;
try {
  // A classic scrollbar reserves its gutter; an overlay one (or none) doesn't.
  for (const label of ["classic", "overlay"]) {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium", ignoreDefaultArgs: ["--hide-scrollbars"] });
    try {
      for (const rail of widths) {
        current = await open(browser, { rail, floating: label === "overlay" });
        const page = current.page;
        const m = await measure(page);
        report.measures.push({ scrollbars: label, ...m });
        assert.equal(m.rail, rail, `the rail is ${rail} px`);
        assert.equal(m.widthClass, rail < 220 ? "tight" : rail < 260 ? "narrow" : null);
        assert.ok(!m.pill && !m.headingWraps, `${label} ${rail}: the heading is one line, no pill: ${JSON.stringify(m.heading)}`);
        checkRailStart(m, true);
        assert.ok(near(m.headingAdd.right, m.add.right, 1), `${label} ${rail}: the card's + is in the heading's + column: ${m.headingAdd.right} vs ${m.add.right}`);
        // + stands apart from the arrow, and is a full target.
        assert.ok(m.add.width >= 28 && m.add.height >= 28, `+ is 28 px: ${JSON.stringify(m.add)}`);
        const gap = m.add.left - (m.fold.left + m.fold.width);
        assert.ok(gap >= 4, `${label} ${rail}: the arrow is before +, ${gap} px apart`);
        assert.equal(m.lastInList, "closed-entry", "Closed is the list's last entry");
        if (rail < 220) assert.ok(m.title.width < 2, "the narrowest rail hides the title rather than break it");
        if (!m.widthClass) {
          assert.equal(m.subtitle, "", "no subtitle below the project name");
          assert.ok(near(m.name.top + m.name.height / 2, m.tile.top + m.tile.height / 2), "the name is centred on the house");
        } else {
          assert.equal(m.subtitle, m.widthClass === "tight" ? "3" : "3 agents", "a narrow rail keeps the agent count");
        }
        assert.equal(m.subClipped, false, `${label} ${rail}: the line under the card's name is not cut off`);
        if (label === "classic") {
          assert.ok(m.gutter > 0, "a classic scrollbar has a gutter");
          if (rail === 302 || rail === 244) await shot(page, `agent-open-${rail}.png`);
        } else {
          assert.equal(m.gutter, 0, "no gutter without a classic scrollbar");
        }
        await current.close();
        current = null;
      }
      check(`${label} scrollbars at ${widths.join(", ")} px: the first card follows the one-line heading directly while an Agent waits, with both edges and + aligned`);
    } finally {
      await browser.close();
    }
  }

  const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium", ignoreDefaultArgs: ["--hide-scrollbars"] });
  try {
    for (const rail of [302, 244]) {
      // The name opens the Project Home; the arrow only folds.
      current = await open(browser, { rail });
      let page = current.page;
      const waiting = await measure(page);
      const card = page.locator('.agent-list > .project-group[data-group="p1"]');
      const fold = card.locator(".project-group-fold");
      await fold.click();
      await page.waitForFunction(() => document.querySelector('.project-group[data-group="p1"]').classList.contains("is-folded"));
      assert.equal(await page.locator("[data-project-home]").count(), 0, "folding opens no Project Home");
      const name = await card.locator(".project-group-name").boundingBox();
      const marks = await card.locator(".project-group-summary").boundingBox();
      assert.ok(marks && marks.y >= name.y + name.height, "folded status marks remain below the project name");
      await fold.click();
      await page.waitForFunction(() => !document.querySelector('.project-group[data-group="p1"]').classList.contains("is-folded"));
      // Anywhere on the row opens it: here its house tile, not the name.
      const tile = await card.locator(".project-group-tile").boundingBox();
      await page.mouse.click(tile.x + tile.width / 2, tile.y + tile.height / 2);
      await page.locator('[data-project-home="p1"]').waitFor({ timeout: 10_000 });
      assert.equal(await card.locator(".project-group-toggle").getAttribute("aria-current"), "page");
      await page.mouse.move(0, 0);
      await shot(page, `home-open-${rail}.png`);
      // The closed Agents: the entry at the list's end, the heading goes back.
      await page.locator(".closed-entry").click();
      await page.locator('.agent-row[data-agent-id="old1"]').waitFor();
      assert.equal(await page.locator(".rail-back").textContent(), "Closed 2");
      await shot(page, `closed-${rail}.png`);
      await page.locator(".rail-back").click();
      await page.locator('.agent-row[data-agent-id="mori"]').waitFor();
      await current.close();
      // The same rail without a pending item keeps the first card in place.
      current = await open(browser, { rail, waiting: false });
      page = current.page;
      const m = await measure(page);
      checkRailStart(m, false);
      assert.ok(near(m.card.top, waiting.card.top), `${rail} px: waiting does not move the first card`);
      report.measures.push({ scrollbars: "classic", state: "nothing waiting", ...m });
      await shot(page, `nothing-waiting-${rail}.png`);
      await current.close();
      current = null;
    }
    check("the card opens its Project Home, its arrow only folds and Closed has a way back. The first card stays put with or without a pending item");
    // The default light Garden theme keeps the same edges, its Project Home open.
    current = await open(browser, { rail: 302, theme: "light", palette: "garden" });
    const light = await measure(current.page);
    checkRailStart(light, true);
    await current.page.locator('.agent-list > .project-group[data-group="p1"] .project-group-name').click();
    await current.page.locator('[data-project-home="p1"]').waitFor({ timeout: 10_000 });
    await current.page.mouse.move(0, 0);
    await shot(current.page, "home-open-302-light.png");
    // With a long list the heading used to shrink and clip its last control.
    await current.page.setViewportSize({ width: 1440, height: 420 });
    const short = await measure(current.page);
    assert.ok(short.scrollable, "the short window forces the Agent list to scroll");
    checkRailStart(short, true);
    assert.ok(near(short.card.top, light.card.top), "the list starts below the full heading even when it scrolls");
    report.measures.push({ state: "short window", ...short });
    await shot(current.page, "home-open-302-light-short.png");
    await current.close();
    current = null;
    check("the light Garden theme keeps the heading and first card aligned even in a short window");
    // The narrowest rail's closed list: its way back keeps the arrow and the
    // count, clear of the heading's buttons (PR 1150 R1).
    current = await open(browser, { rail: 180 });
    await current.page.locator(".closed-entry").click();
    await current.page.locator('.agent-row[data-agent-id="old1"]').waitFor();
    const back = await current.page.evaluate(() => {
      const heading = document.querySelector(".rail-heading");
      const button = heading.querySelector(".rail-back").getBoundingClientRect();
      const actions = heading.querySelector(".rail-actions").getBoundingClientRect();
      const count = heading.querySelector(".rail-back-count").getBoundingClientRect();
      return {
        backRight: button.right, actionsLeft: actions.left, countWidth: count.width, countRight: count.right,
        label: heading.querySelector(".rail-back-label").getBoundingClientRect().width,
        overflow: heading.scrollWidth > heading.clientWidth + 1,
        name: heading.querySelector(".rail-back").getAttribute("aria-label"),
      };
    });
    report.measures.push({ state: "closed list, 180 px", ...back });
    assert.ok(back.backRight <= back.actionsLeft && back.countRight <= back.backRight && back.countWidth > 0 && !back.overflow,
      `180 px: the way back is clear of the buttons: ${JSON.stringify(back)}`);
    assert.ok(back.label < 2, "the word Closed gives way, the count stays");
    assert.equal(back.name, "Back to active agents");
    await shot(current.page, "closed-180.png");
    await current.close();
    current = null;
    check("the narrowest rail's closed list: the way back keeps its arrow and count, clear of the buttons");
    for (const theme of ["light", "dark"]) {
      await checkFoldedMarks(browser, 302, theme, false);
      await checkFoldedMarks(browser, 180, theme, true);
      check(`${theme}: folded status counts are legible and unboxed before and after opening the project`);
    }
  } finally {
    await browser.close();
  }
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
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`${report.status}: ${resolve(output, "report.json")}`);
  if (report.error) console.error(report.error);
}
