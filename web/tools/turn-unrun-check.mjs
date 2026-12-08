// Claude calls that did not run (YN-267) in a real browser: below an ended
// Turn's reply, "Replied · N actions not run", a link to the reply and one to
// each call, who decided and why as text; each call's capsule "not run". A
// Turn that failed for another reason keeps its error beside the list. The
// session's warning above the composer, linking only to Claude Code's docs;
// the approval card's "why" and path; the switch to Ask before actions,
// which sends only Agent settings' own request. Desktop (light, dark) and a
// 393 px touch phone, English and Chinese; keyboard focus rings; nothing
// scrolls sideways. Production bundle, no Core: synthetic data only.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_CHECK_OUTPUT=<dir> node tools/turn-unrun-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { launchBrowser } from "./browser-engine.mjs";
import { unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
const output = resolve(process.env.YUZUNO_CHECK_OUTPUT || "../acceptance/turn-unrun");
await mkdir(output, { recursive: true });
const report = { task: "YN-267", checks: [], shots: [], errors: [], requests: [], writes: [] };
const record = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};
const shoot = async (target, name) => {
  await target.screenshot({ path: `${output}/${name}.png` });
  report.shots.push(name);
};

const agent = {
  id: "a", name: "Mori", status: "waiting", harness: "claude", cwd: "/work/fixture", model: "claude-fixture",
  color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 1, lastSeq: 1, reviewedSeq: 1,
  connectionState: "connected", goal: "", projectId: null, settings: { model: "claude-fixture", permissionMode: "auto" },
  workSummary: { kind: "result", source: "agent", text: "The marker file was not written.", turnId: "unchecked", unrun: 1 },
};
const user = (id, text) => ({ id, type: "userMessage", content: [{ type: "text", text }] });
const final = (id, text) => ({ id, type: "agentMessage", phase: "final_answer", text });
const bash = (id, command, permission, output) => ({ id, type: "claudeToolUse", name: "Bash", status: "failed", input: { command }, output, permission });
const unrunOf = (items) => items.filter((i) => i.permission).map(({ id, name, permission: { outcome, ...rest } }) => ({ toolUseId: id, name, ...rest }));
const uncheckedItems = [
  user("u1", "Write the marker file in the fixture folder."),
  bash("toolu_fixture_unchecked_1", "touch /work/fixture/marker.txt",
    { outcome: "denied", by: "classifier", code: "auto_mode_no_check_in_session", unchecked: "no_check_in_session", reason: "Classifier unavailable" },
    "Auto mode is unavailable for this action (synthetic)."),
  final("r1", "The marker file was not written: auto mode couldn't check the command."),
];
const mixedItems = [
  user("u2", "Tidy the fixture folder."),
  bash("toolu_fixture_rule_2", "rm -r /work/fixture/out", { outcome: "denied", by: "rule" }, "Permission to use Bash has been denied."),
  bash("toolu_fixture_user_3", "touch /work/fixture/a-very-long-file-name-that-wraps-on-a-narrow-phone-screen-for-the-check.txt",
    { outcome: "denied", by: "user", reason: "keep the folder unchanged (synthetic)" }, "The user declined this action: keep the folder unchanged (synthetic)"),
  final("r2", "Nothing was changed in the fixture folder."),
];
const notice = "Auto mode could not reach its check server at http://127.0.0.1:40000 (synthetic); actions that need a check will not run. See https://code.claude.com/docs/en/permission-modes.";
const detail = {
  agent, messageReceipts: [], artifacts: [],
  claudeRuntime: { permissionMode: "auto", notices: [{ tag: "auto_mode_no_server_check", text: notice }] },
  pending: [{ id: "p1", agentId: "a", method: "claude/canUseTool", createdAt: "", params: {
    toolName: "Bash", input: { command: "touch /work/fixture/ask.txt" }, toolUseId: "toolu_fixture_ask_4", turnId: "live", requestId: "native-1",
    title: "Claude wants to create a file", decisionReason: "A shell command changes files here (synthetic)", blockedPath: "/work/fixture/ask.txt",
  } }],
  turns: [
    { id: "unchecked", status: "completed", items: uncheckedItems, unrun: unrunOf(uncheckedItems) },
    { id: "mixed", status: "failed", error: { message: "API Error: 500 (synthetic)" }, items: mixedItems, unrun: unrunOf(mixedItems) },
    { id: "live", status: "inProgress", items: [user("u4", "Write ask.txt.")] },
  ],
};

const browser = await launchBrowser();
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };

async function open({ width, height, touch, theme, language }) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.addInitScript(([theme, language]) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme, fontSize: 16, palette: "garden" }));
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, [theme, language]);
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) report.requests.push(`${request.method()} ${url.pathname}`);
    if (request.method() !== "GET") {
      // The one write this page may make: Agent settings' own request.
      assert.equal(url.pathname, "/api/agents/a/settings", `no other writes: ${request.method()} ${url.pathname}`);
      report.writes.push({ path: url.pathname, body: request.postDataJSON() });
      return route.fulfill({ json: {} });
    }
    if (url.pathname === "/api/workspace")
      return route.fulfill({ json: { workspace: { id: "11111111-0000-4000-8000-000000000001", name: "Fixture" }, agents: [agent], runtime: { connected: true }, defaultCwd: "/work/fixture" } });
    if (url.pathname === "/api/agents/a") return route.fulfill({ json: detail });
    if (url.pathname === "/api/updates") return route.fulfill({ json: unmanagedUpdates });
    if (url.pathname === "/api/catchup")
      return route.fulfill({ json: { items: [], generatedAt: "", source: "records", coverage: { fromSeq: 0, toSeq: 0 } } });
    if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
    const file = resolve(dist, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
    assert.ok(file.startsWith(dist + "/"));
    try {
      return route.fulfill({ body: await readFile(file), contentType: types[extname(file)] });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  page.on("pageerror", (error) => report.errors.push(`${width} ${theme} ${language}: ${error.message}`));
  await page.goto("http://turn-unrun.test/");
  if (touch) await page.locator('.agent-row .agent-select[aria-label="Open Mori"], .agent-row .agent-select[aria-label="打开 Mori"]').first().click();
  else await page.locator('.agent-row[data-agent-id="a"]').click();
  await page.locator("#turn-mixed .turn-unrun").waitFor({ timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.addStyleTag({ content: ".jump-latest { visibility: hidden }" });
  return { context, page };
}

const sideways = (page) => page.evaluate(() => {
  const pane = document.querySelector(".conversation-scroll");
  return { page: document.documentElement.scrollWidth - document.documentElement.clientWidth, pane: pane ? pane.scrollWidth - pane.clientWidth : null };
});
const listed = (page, turn) => page.locator(`#turn-${turn} .turn-unrun`).evaluate((section) => ({
  heading: section.querySelector("h3").textContent,
  reply: section.querySelector(".turn-unrun-reply a")?.getAttribute("aria-label") ?? null,
  calls: [...section.querySelectorAll(".turn-unrun-list li")].map((li) => [li.querySelector("strong").textContent, li.querySelector(".turn-unrun-why").textContent]),
  ask: !!section.querySelector(".turn-unrun-ask button"),
  inside: (() => {
    const box = section.getBoundingClientRect();
    return [...section.querySelectorAll("*")].every((el) => el.getBoundingClientRect().right <= box.right + 1);
  })(),
}));
const words = {
  en: {
    unchecked: { heading: "Replied · 1 action not run", reply: "This Turn's reply",
      calls: [["Bash", "Auto mode couldn't check it (not a judgment that it is unsafe): Classifier unavailable"]], ask: true },
    mixed: { heading: "Replied · 2 actions not run", reply: "This Turn's reply",
      calls: [["Bash", "Denied by a permission rule"], ["Bash", "You declined it: keep the folder unchanged (synthetic)"]], ask: false },
    why: "Why Claude Code asks", switch: "Switch to Ask before actions", rail: /^Replied · 1 not run · /,
  },
  "zh-Hans": {
    unchecked: { heading: "已回复 · 1 项操作未执行", reply: "本轮的回复",
      calls: [["Bash", "自动模式未能检查（不是判定为不安全）：Classifier unavailable"]], ask: true },
    mixed: { heading: "已回复 · 2 项操作未执行", reply: "本轮的回复",
      calls: [["Bash", "权限规则拒绝"], ["Bash", "你已拒绝：keep the folder unchanged (synthetic)"]], ask: false },
    why: "为什么要你确认", switch: "切换到操作前询问", rail: /^已回复 · 1 项操作未执行 · /,
  },
};

try {
  for (const view of [
    { name: "desktop-light-en", width: 1440, height: 900, touch: false, theme: "light", language: "en" },
    { name: "desktop-dark-zh", width: 1440, height: 900, touch: false, theme: "dark", language: "zh-Hans" },
    { name: "phone-393-en", width: 393, height: 852, touch: true, theme: "light", language: "en" },
    { name: "phone-393-zh", width: 393, height: 852, touch: true, theme: "dark", language: "zh-Hans" },
  ]) {
    const w = words[view.language];
    const { context, page } = await open(view);
    try {
      for (const turn of ["unchecked", "mixed"]) {
        const shown = await listed(page, turn);
        const { inside, ...said } = shown;
        assert.deepEqual(said, w[turn], `${view.name} ${turn}: ${JSON.stringify(shown)}`);
        assert.ok(inside, `${view.name} ${turn}: nothing reaches past the list`);
      }
      // The failure is kept beside the list.
      assert.match(await page.locator("#turn-mixed [role=alert].inline-error").textContent(), /API Error: 500 \(synthetic\)/);
      // Each call's capsule: not run.
      const group = page.locator("#turn-unchecked .tool-activity").first();
      for (let tries = 0; tries < 5 && !(await group.evaluate((el) => el.open)); tries++) {
        await group.locator(":scope > summary").click();
        await page.waitForTimeout(300);
      }
      assert.equal(await page.locator("#item-toolu_fixture_unchecked_1 > summary").getAttribute("data-tone"), "notRun");
      // Each list whole, centred in the conversation pane, and the view around it.
      for (const turn of ["unchecked", "mixed"]) {
        const list = page.locator(`#turn-${turn} .turn-unrun`);
        await list.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await page.waitForTimeout(200);
        await shoot(list, `${view.name}-${turn}-list`);
        await shoot(page, `${view.name}-${turn}-view`);
      }
      const scroll = await sideways(page);
      assert.ok(scroll.page <= 0 && (scroll.pane ?? 0) <= 0, `${view.name}: nothing scrolls sideways: ${JSON.stringify(scroll)}`);
      record(`${view.name}: Replied · N not run, each call with who decided and why; the failed Turn keeps its error; no sideways scroll`, { scroll });

      // The session's warning and the approval card's why.
      const warning = page.locator(".claude-session-notice");
      await warning.waitFor({ timeout: 5_000 });
      assert.deepEqual(await warning.locator("a").evaluateAll((as) => as.map((a) => a.getAttribute("href"))), ["https://code.claude.com/docs/en/permission-modes"]);
      const why = page.locator(".claude-permission-why");
      await why.waitFor({ timeout: 5_000 });
      assert.match(await why.textContent(), new RegExp(w.why));
      assert.match(await why.textContent(), /\/work\/fixture\/ask\.txt/);
      await why.scrollIntoViewIfNeeded();
      await shoot(page.locator(".claude-permission").first(), `${view.name}-approval-why`);
      await shoot(warning, `${view.name}-session-notice`);
      record(`${view.name}: the session warning links only to Claude Code's docs; the approval card says why and the path`);

      if (!view.touch) {
        // Keyboard: Tab from the reply link reaches the call's link, each with a focus ring.
        const links = page.locator("#turn-unchecked .turn-unrun a.turn-unrun-link");
        await links.first().focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        const ring = async () => page.evaluate(() => {
          const el = document.activeElement;
          return { cls: el?.className, width: parseFloat(getComputedStyle(el).outlineWidth), style: getComputedStyle(el).outlineStyle };
        });
        const first = await ring();
        assert.equal(first.cls, "turn-unrun-link");
        assert.ok(first.width >= 2 && first.style !== "none", JSON.stringify(first));
        await page.keyboard.press("Tab");
        const second = await ring();
        assert.equal(second.cls, "turn-unrun-link");
        assert.ok(second.width >= 2 && second.style !== "none", JSON.stringify(second));
        await shoot(page.locator("#turn-unchecked .turn-unrun"), `${view.name}-keyboard-focus`);
        // Enter opens the call in the app, not as a new page.
        const before = page.url();
        await page.keyboard.press("Enter");
        await page.waitForTimeout(300);
        assert.equal(new URL(page.url()).origin, new URL(before).origin);
        record(`${view.name}: the reply's and each call's links take keyboard focus with a ring and open in the app`, { first, second });
      }
      // The rail's line.
      assert.match(await page.locator('.agent-row[data-agent-id="a"] .agent-work-summary').first().textContent(), w.rail);
      record(`${view.name}: the rail says the result's unrun call`);
    } catch (error) {
      await page.screenshot({ path: `${output}/${view.name}-failed.png` }).catch(() => {});
      throw error;
    } finally {
      await context.close();
    }
  }

  // The switch: one Agent settings request, mode only; nothing is answered,
  // retried or approved.
  {
    const { context, page } = await open({ width: 1440, height: 900, touch: false, theme: "light", language: "en" });
    try {
      const button = page.locator("#turn-unchecked .turn-unrun-ask button");
      await button.focus();
      await page.keyboard.press("Enter");
      await page.locator("#turn-unchecked .turn-unrun [role=status]").waitFor({ timeout: 5_000 });
      assert.deepEqual(report.writes, [{ path: "/api/agents/a/settings", body: { model: "claude-fixture", permissionMode: "default" } }]);
      assert.equal(report.requests.filter((r) => /respond|interrupt|turns/.test(r) && !r.startsWith("GET")).length, 0);
      await shoot(page.locator("#turn-unchecked .turn-unrun"), "desktop-light-en-switched");
      record("the switch sends only Agent settings' request with the mode; no request is answered or retried");
    } finally {
      await context.close();
    }
  }
  assert.deepEqual(report.errors, [], JSON.stringify(report.errors));
  record("no page errors");
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = String(error?.stack || error);
  throw error;
} finally {
  await browser.close();
  await writeFile(`${output}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
}
console.log(`\n${report.checks.length} checks, ${report.shots.length} screenshots in ${output}`);
