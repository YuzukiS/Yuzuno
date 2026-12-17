// YN-283: a machine's Claude Code login in the real UI, in isolated
// Chromium: the Machines list's line for each way a machine signs in, a
// machine's Claude sign-in section with its details, and a Turn Claude Code
// couldn't sign in for; and the sign-in dialog for Claude Code and Codex.
// Every request is answered by synthetic fixtures; no Core, Claude Code,
// Codex, account or real storage. What the jsdom tests cannot see: that these
// lay out at 1440 and 390 px in English and Chinese without sideways
// overflow, and that nothing reaches Core but reads, the sign-ins the user
// started and cancelled here, and the one code given to the Claude sign-in
// this page started; and, served from the Core host's loopback, Claude's
// page that comes back to the CLI by itself, with no code. Screenshots and a
// report go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/claude-sign-in-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST && process.env.YUZUNO_BROWSER_OUTPUT, "Explicit isolated assets/output required");
const dist = resolve(process.env.YUZUNO_UI_DIST), output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
assert.ok(!dist.endsWith("/web/dist"), "Use a separate build");
await mkdir(output, { recursive: true });
const origin = "http://claude-sign-in.test";
const report = { task: "YN-283 (R-100)", checks: [], writes: [], signIn: [], errors: [] };
const KEY = "f".repeat(64);
// Claude Code's link and a code as Anthropic's page shows one: synthetic.
const LINK = "https://claude.ai/oauth/authorize?z-SyntheticChallenge0123456789abcdefghijklmnopq";
const CODE = "SyntheticCode0123#SyntheticState4567";
// The link Claude Code gives its BROWSER, returning to it at localhost: synthetic.
const RETURN = "https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code"
  + "&redirect_uri=http%3A%2F%2Flocalhost%3A43123%2Fcallback&code_challenge=SyntheticChallenge&state=SyntheticState";
// The Core host's own loopback: where a page that returns is offered.
const coreHost = "http://127.0.0.1:4796";
// Set once the browser "came back" to the CLI: its sign-in then reads as signed in.
let cameBack = false;
const check = (name) => {
  report.checks.push({ name });
  console.log(`PASS ${name}`);
};

const now = Date.now();
const at = (msBefore) => new Date(now - msBefore).toISOString();
const claude = (signIn, extra = {}) => ({ harness: "claude", supported: true, found: signIn.state !== "signedOut",
  executable: "/usr/local/bin/claude", version: "2.1.337 (Claude Code)", signIn, ...extra });
// Each machine's Codex login as its check read it (machines.rs CodexAccount): a read, never a sign-in.
const codex = (account) => ({ harness: "codex", supported: true, found: true, version: "codex-cli 0.177.4", account });
const lastCheck = (id, harnesses, extra = {}) => ({ machineId: id, startedAt: at(4 * 60e3), checkedAt: at(4 * 60e3), durationMs: 900,
  reachable: true, host: { hostname: `${id}-host`, platform: "Linux", home: "/home/lab", user: "lab" }, harnesses, ...extra });
const hint = "Claude Code is installed there but not logged in for SSH sessions: run over SSH, `claude auth status` reports not logged in (auth method: none). Sign in on that machine in a way its SSH sessions can use, then check the machine again.";
const words = "Failed to authenticate: OAuth session expired and could not be refreshed";
const failure = { at: at(2 * 60e3), agentId: "mori", agentName: "Mori", turnId: "t-failed", message: words };
const machines = [
  { id: "local", name: "Core host", kind: "local", defaultCwd: "/fixture/work",
    lastCheck: lastCheck("local", [codex({ state: "signedIn", method: "chatgpt", plan: "plus",
      week: { leftPct: 37, resetsAt: new Date(now + 3 * 86400e3).toISOString() } }), claude({ state: "signedIn", method: "claude.ai", provider: "firstParty", folder: "/home/lab/.claude" })]),
    claudeAuth: { scope: "login", failure: null, plan: { value: "max", at: at(30 * 60e3), agentId: "lead", agentName: "Dev Lead" },
      quota: { source: "cswap", observedAt: at(60e3), stale: false, account: { number: 2, fingerprint: "8b04d7aa" },
        week: { leftPct: 64, resetsAt: new Date(now + 2 * 86400e3).toISOString() } },
      others: [{ scope: "cswap:3f2a9c1e", failure: null, plan: { value: "max", at: at(3 * 3600e3), agentId: "e1", agentName: "YN-90 · Export" },
        quota: { source: "cswap", observedAt: at(60e3), stale: false, account: { number: 1, fingerprint: "3f2a9c1e" }, week: { leftPct: 41, resetsAt: null } } }] } },
  { id: "mini", name: "Lab mini", kind: "ssh", target: "lab-mini", codex: "codex", defaultCwd: "/Users/lab/work",
    lastCheck: lastCheck("mini", [codex({ state: "signedOut" }), claude({ state: "signedOut", method: "none", provider: "firstParty" }, { error: hint })], { checkedAt: at(10 * 60e3) }),
    claudeAuth: { scope: "login", failure, plan: null, quota: null, others: [] } },
  { id: "gpu", name: "GPU box", kind: "ssh", target: "gpu-box", codex: "codex", defaultCwd: "/srv/work",
    lastCheck: lastCheck("gpu", [codex({ state: "signedIn", method: "apiKey" }), claude({ state: "signedIn", method: "api_key", provider: "firstParty", keySource: "ANTHROPIC_API_KEY" })]),
    claudeAuth: { scope: "login", failure: null, plan: null, quota: null, others: [] } },
  { id: "render", name: "Render node", kind: "ssh", target: "render", codex: "codex", defaultCwd: "/srv/render",
    lastCheck: lastCheck("render", [], { reachable: false, error: "ssh: connect to host render port 22: Connection timed out", host: undefined }),
    claudeAuth: { scope: "login", failure: null, plan: null,
      quota: { source: "cswap", observedAt: at(3 * 3600e3), stale: true, week: { leftPct: 21, resetsAt: null } }, others: [] } },
];
const base = { model: "fixture-model", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 1, reviewedSeq: 1, goal: "", connectionState: "connected", cwd: "/Users/lab/work", status: "idle" };
const mori = { ...base, id: "mori", name: "Mori", harness: "claude", remote: { machine: machines[1] } };
const lead = { ...base, id: "lead", name: "Dev Lead", harness: "claude", cwd: "/fixture/work" };
const turns = [
  { id: "t-ok", status: "completed", items: [
    { id: "u1", type: "userMessage", _yuzunoInput: "you", content: [{ type: "text", text: "Summarise the build log." }] },
    { id: "r1", type: "agentMessage", phase: "final_answer", text: "The build passed; two warnings remain." }] },
  { id: "t-failed", status: "failed", _yuzunoCompletedAt: Date.parse(failure.at),
    error: { message: words, kind: "claudeSignIn", machineId: "mini" },
    items: [
      { id: "u2", type: "userMessage", _yuzunoInput: "you", content: [{ type: "text", text: "Now run the focused tests again." }] },
      { id: "e2", type: "agentMessage", text: words, _yuzunoApiError: "authentication_failed" }] },
];
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
const expect = {
  en: { local: "Claude subscription · Max · 64% of the week left", mini: "Claude · Needs sign-in", gpu: "Claude · API key",
    title: "Claude sign-in", more: "Subscription details", card: "Claude Code couldn’t sign in",
    authorize: "Authorize and start", closeKeeps: "Close (the sign-in goes on)", stop: "Cancel sign-in", close: "Close", cancel: "Cancel",
    view: "View", finish: "Finish sign-in", openPage: "Open Anthropic's sign-in pageclaude.ai", back: "Back to the page",
    openReturn: "Open Anthropic's sign-in pageclaude.com", useCode: "The page didn't come back? Use a code instead",
    notWhole: "That isn't the whole code: copy all of it, including the # in the middle.",
    signedIn: "Claude Code on Lab mini reports it is signed in (claude.ai). The next message you send yourself confirms it works.",
    create: "Create agent", codexPlan: "Plus", notApplicable: "Not applicable",
    codex: { local: ["signedIn", "ChatGPT subscription · Plus", "Signed in with ChatGPT · Plus · 37% of the week left"],
      mini: ["signedOut", "Not signed in", "Codex on Lab mini is not signed in."] } },
  "zh-Hans": { local: "Claude 订阅 · Max · 本周剩余 64%", mini: "Claude · 需登录", gpu: "Claude · API Key",
    title: "Claude 认证", more: "订阅明细", card: "Claude Code 登录失效",
    authorize: "授权并开始登录", closeKeeps: "关闭（登录继续）", stop: "取消登录", close: "关闭", cancel: "取消",
    view: "查看", finish: "完成登录", openPage: "打开 Anthropic 登录页claude.ai", back: "返回原页面",
    openReturn: "打开 Anthropic 登录页claude.com", useCode: "页面没有自动返回？改用代码",
    notWhole: "这不是完整的代码：请完整复制，包括中间的 #。",
    signedIn: "Lab mini 的 Claude Code 报告已登录（claude.ai）。下一次手动发送成功后可确认实际可用。",
    create: "新建 Agent", codexPlan: "Plus", notApplicable: "不适用",
    codex: { local: ["signedIn", "ChatGPT 订阅 · Plus", "已用 ChatGPT 登录 · Plus · 本周剩余 37%"],
      mini: ["signedOut", "未登录", "Lab mini 的 Codex 未登录。"] } },
};

// The page on screen, for a screenshot of where a step failed.
let shown = null;
const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/bin/chromium" });
async function open({ language, width, selected, at = origin }) {
  const phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone,
    deviceScaleFactor: 1, locale: language === "zh-Hans" ? "zh-CN" : "en-US", reducedMotion: "reduce" });
  await context.addInitScript(([language, selected]) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "dark", fontSize: 16, palette: "garden" }));
    // The open Agent is kept per Workspace (App.tsx selectedStorageKey, T-195).
    localStorage.setItem("yuzuno.selected.claude-sign-in", JSON.stringify(selected));
  }, [language, selected]);
  // The sign-ins started here, as Core's sign-in routes would answer them.
  const signIns = new Map();
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url());
    assert.equal(url.origin, at, "No real or third-party services");
    if (!url.pathname.startsWith("/api/")) {
      const path = resolve(dist, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
      assert.ok(path.startsWith(dist + "/"));
      try { return await route.fulfill({ body: await readFile(path), contentType: mime[extname(path)] || "application/octet-stream" }); }
      catch { return route.fulfill({ status: 404, body: "" }); }
    }
    const respond = (value) => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    const signIn = url.pathname.match(/^\/api\/machines\/([^/]+)\/sign-in(?:\/([^/]+))?(\/code)?$/);
    if (signIn) {
      const [, machineId, launchId, code] = signIn;
      const mine = request.headers()["x-yuzuno-sign-in-key"] === KEY;
      if (code) {
        // Only from the page that started it, only whole: then Claude Code finishes, and the machine is checked again.
        assert.ok(mine && request.method() === "POST", "a code comes with its sign-in's key");
        assert.deepEqual(JSON.parse(request.postData()), { code: CODE }, "the whole code, trimmed, and nothing else");
        report.signIn.push(`POST ${url.pathname} (the synthetic code, with its key)`);
        for (const [slot, launch] of signIns)
          if (launch.id === launchId) signIns.set(slot, { ...launch, phase: "verifying", authorize: undefined });
        return respond({ launch: [...signIns.values()].find((launch) => launch.id === launchId) });
      }
      if (request.method() === "POST") {
        report.signIn.push(`POST ${url.pathname} ${request.postData()}`);
        const { harness } = JSON.parse(request.postData());
        const launch = { id: `${harness}-${signIns.size + 1}`, machineId, harness, phase: "waiting", startedAt: new Date().toISOString(),
          deadline: new Date(Date.now() + (harness === "codex" ? 960e3 : 600e3)).toISOString(),
          ...(harness === "codex" ? { device: { verificationUrl: "https://auth.openai.com/codex/device", userCode: "WXYZ-2468" } }
            : { authorize: { url: LINK }, ...(at === coreHost ? { returnPage: { url: RETURN } } : {}) }) };
        signIns.set(`${machineId}/${harness}`, launch);
        return respond({ launch: { ...launch, phase: "starting", device: undefined, authorize: undefined, returnPage: undefined }, key: KEY });
      }
      if (request.method() === "DELETE") {
        report.signIn.push(`DELETE ${url.pathname}`);
        for (const [slot, launch] of signIns)
          if (launch.id === launchId) signIns.set(slot, { ...launch, phase: "cancelled", reason: "cancelled", device: undefined, authorize: undefined, endedAt: new Date().toISOString() });
        return respond({ launch: [...signIns.values()].find((launch) => launch.id === launchId) });
      }
      // A code given, or the browser came back to Claude Code: signed in, and the machine was checked again.
      for (const [slot, launch] of signIns)
        if (launch.phase === "verifying" || (cameBack && launch.returnPage && launch.phase === "waiting"))
          signIns.set(slot, { ...launch, phase: "signedIn", endedAt: new Date().toISOString(), checked: true, authorize: undefined,
            returnPage: undefined, account: { signedIn: true, method: "claude.ai", provider: "firstParty" } });
      return respond({ launches: [...signIns.values()].filter((launch) => launch.machineId === machineId)
        .map((launch) => (mine ? launch : { ...launch, device: undefined, authorize: undefined, returnPage: undefined })) });
    }
    // Only display here: anything else but a read is recorded, and must not happen.
    if (request.method() !== "GET" && !url.pathname.includes("/reading") && !url.pathname.includes("/collaboration/"))
      report.writes.push(`${request.method()} ${url.pathname}`);
    switch (url.pathname) {
      case "/api/health": return respond({ product: "yuzuno", application: "yuzuno-next", workspaceId: "claude-sign-in", releaseId: "fixture" });
      case "/api/workspace": return respond({ agents: [lead, mori], projects: [], projectUsage: {}, runtime: { connected: true },
        defaultCwd: "/fixture/work", workspace: { id: "claude-sign-in" } });
      case "/api/agents/lead": return respond({ agent: lead, turns: [], pending: [], artifacts: [], messages: [] });
      case "/api/agents/mori": return respond({ agent: mori, turns, pending: [], artifacts: [], messages: [] });
      case "/api/updates": case "/api/updates/check": return respond(unmanagedUpdates);
      case "/api/models": return respond({ models: [] });
      case "/api/machines": return respond({ machines });
      case "/api/jobs": return respond(noJobs);
      case "/api/jobs/budget": return respond(idleJobsBudget);
      case "/api/jobs/live": return respond(noLiveJobs);
      case "/api/ci": case "/api/ci/live": return respond(noCiRuns);
      case "/api/reviews": return respond(noReviews);
      case "/api/catchup": return respond({ items: [], agents: [] });
      default: return respond(url.pathname.includes("/collaboration/") ? { tasks: [], messages: [], agents: [] } : {});
    }
  });
  const page = await context.newPage();
  shown = page;
  page.on("pageerror", (error) => report.errors.push(`${language} ${width}: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error" && /TypeError|ReferenceError|Minified React error/.test(message.text())) report.errors.push(message.text()); });
  await page.goto(at);
  await page.locator(".workspace-settings").first().waitFor({ timeout: 15_000 });
  return { page, context };
}

async function noOverflow(locator, label) {
  const parts = await locator.evaluate((el) => [el, ...el.querySelectorAll(".claude-sign-in, .claude-sign-in-row, .settings-pane")]
    .map((part) => ({ name: part.className, scroll: part.scrollWidth, client: part.clientWidth, right: part.getBoundingClientRect().right })));
  const edge = await locator.evaluate((el) => el.getBoundingClientRect().right + 1);
  for (const part of parts) {
    assert.ok(part.scroll <= part.client + 1, `${label}: ${part.name} overflows sideways (${part.scroll} > ${part.client})`);
    assert.ok(part.right <= edge, `${label}: ${part.name} ends past its container`);
  }
}

// A Codex section as its machine's check read it: the account, its label and its line.
async function codexShown(codexSection, [state, label, line], what, after = "") {
  await codexSection.waitFor({ timeout: 10_000 });
  assert.equal(await codexSection.getAttribute("data-codex-account"), state, `${what}: Codex account`);
  assert.equal((await codexSection.locator(".claude-sign-in-label").textContent()).trim(), label, `${what}: Codex label`);
  assert.equal((await codexSection.locator(":scope > p").textContent()).trim(), line + after, `${what}: Codex line`);
}

/** The sign-in dialog from a machine's page: Claude's consent, then its link
 * to Anthropic's page and the one field for the code that page shows (a part
 * of a code is said here and not sent); closing keeps it going. Then Codex's
 * device code shown to this page, cancelled. Then Claude's again, given the
 * whole code: it finishes, and the machine is checked again. Only the Claude
 * code step has a field. */
async function signInDialogs(page, settings, section, t, label, name) {
  const box = page.locator(".sign-in-dialog");
  const phase = (value) => box.locator(`[data-sign-in="dialog"][data-phase="${value}"]`);
  const field = box.locator('[data-sign-in="claude-code"] input');
  const shot = async (what, fields = 0) => {
    assert.equal(await box.locator("input, textarea, select, [contenteditable]").count(), fields, `${label} ${what}: ${fields} field(s)`);
    await noOverflow(box, `${label} ${what}`);
    await box.screenshot({ path: resolve(output, `${name}-${what}.png`) });
  };
  await section.locator('[data-sign-in="open"]').click();
  await phase("consent").waitFor();
  await box.locator("details summary").click();
  assert.equal((await box.locator("code").textContent()).trim(), "claude auth login --claudeai");
  await shot("sign-in-consent");
  await box.locator("button", { hasText: t.authorize }).click();
  const link = box.locator('[data-sign-in="claude-page"]');
  await link.waitFor({ timeout: 10_000 });
  assert.deepEqual([await link.getAttribute("href"), await link.getAttribute("target"), await link.getAttribute("rel"), (await link.textContent()).trim()],
    [LINK, "_blank", "noopener noreferrer", t.openPage], `${label}: Anthropic's page, opened apart from Yuzuno`);
  const linkBox = await link.boundingBox(), fieldBox = await field.boundingBox();
  assert.ok(linkBox.height >= 32 && fieldBox.height >= 32, `${label}: the link and the field are big enough to tap`);
  await shot("sign-in-claude-link", 1);
  await field.fill("SyntheticCode0123");
  await box.locator("button", { hasText: t.finish }).click();
  assert.equal((await box.locator('[data-sign-in="code-hint"]').textContent()).trim(), t.notWhole);
  await shot("sign-in-claude-not-whole", 1);
  await box.locator("button", { hasText: t.closeKeeps }).click();
  await section.locator('[data-sign-in="going"]').waitFor();
  const codex = settings.locator('article[data-machine-id="mini"] [data-sign-in="codex"]');
  await codex.locator('[data-sign-in="open"]').click();
  await phase("consent").waitFor();
  await box.locator("button", { hasText: t.authorize }).click();
  await box.locator('[data-sign-in="code"]').waitFor({ timeout: 10_000 });
  assert.equal((await box.locator('[data-sign-in="code"] strong').textContent()).trim(), "WXYZ-2468");
  assert.equal(await box.locator("a.sign-in-page").getAttribute("href"), "https://auth.openai.com/codex/device");
  await shot("sign-in-codex-code");
  await box.locator("button", { hasText: t.stop }).click();
  await phase("cancelled").waitFor({ timeout: 10_000 });
  await box.locator(".sign-in-buttons button", { hasText: t.close }).click();
  await box.waitFor({ state: "detached" });
  // Back to Claude's: the code typed before isn't kept; the whole one, pasted with spaces, finishes it.
  await section.locator('[data-sign-in="going"] button', { hasText: t.view }).click();
  await field.waitFor({ timeout: 10_000 });
  assert.equal(await field.inputValue(), "");
  await field.fill(`  ${CODE} `);
  await box.locator("button", { hasText: t.finish }).click();
  await box.locator(".sign-in-result.ok").waitFor({ timeout: 10_000 });
  assert.equal((await box.locator(".sign-in-result.ok").textContent()).trim(), t.signedIn);
  assert.doesNotMatch(await page.content(), /SyntheticCode0123|SyntheticState4567/, `${label}: the code is nowhere on the page`);
  await shot("sign-in-claude-done");
  await box.locator("button", { hasText: t.back }).click();
  await box.waitFor({ state: "detached" });
  await section.locator('[data-sign-in="open"]').waitFor({ timeout: 10_000 });
}

/** On the Core host's own screen (its loopback): Claude's page that comes
 * back to the CLI by itself leads, the link with a code folded under it;
 * once it came back, signed in, with no code given. */
async function returnDialog(page, section, t, label, name) {
  const box = page.locator(".sign-in-dialog");
  await section.locator('[data-sign-in="open"]').click();
  await box.locator('[data-sign-in="dialog"][data-phase="consent"]').waitFor();
  await box.locator("button", { hasText: t.authorize }).click();
  const back = box.locator('[data-sign-in="claude-return"]');
  await back.waitFor({ timeout: 10_000 });
  assert.deepEqual([await back.getAttribute("href"), await back.getAttribute("target"), await back.getAttribute("rel"), (await back.textContent()).trim()],
    [RETURN, "_blank", "noopener noreferrer", t.openReturn], `${label}: Anthropic's page that comes back, opened apart from Yuzuno`);
  const instead = box.locator('[data-sign-in="claude-instead"]');
  assert.equal(await instead.getAttribute("open"), null, `${label}: the code folded`);
  assert.equal((await instead.locator("summary").textContent()).trim(), t.useCode);
  assert.ok(!(await box.locator('[data-sign-in="claude-code"] input').isVisible()), `${label}: no field shown`);
  await noOverflow(box, `${label} return`);
  await box.screenshot({ path: resolve(output, `${name}-sign-in-claude-return.png`) });
  await instead.locator("summary").click();
  await box.locator('[data-sign-in="claude-code"] input').waitFor({ state: "visible" });
  await noOverflow(box, `${label} return, code unfolded`);
  await box.screenshot({ path: resolve(output, `${name}-sign-in-claude-return-code.png`) });
  cameBack = true;
  await box.locator(".sign-in-result.ok").waitFor({ timeout: 10_000 });
  assert.equal((await box.locator(".sign-in-result.ok").textContent()).trim(), t.signedIn);
  await box.screenshot({ path: resolve(output, `${name}-sign-in-claude-returned.png`) });
  cameBack = false;
  await box.locator("button", { hasText: t.back }).click();
  await box.waitFor({ state: "detached" });
}

try {
  for (const language of ["en", "zh-Hans"]) {
    for (const width of [1440, 390]) {
      const label = `${width} ${language}`;
      const t = expect[language];
      // Settings › Machines: each machine's line, then a page with its details.
      let { page, context } = await open({ language, width, selected: "lead" });
      await page.locator(".workspace-settings").first().click();
      const dialog = page.locator(".modal.settings-modal");
      await dialog.locator(".settings-center").waitFor();
      await dialog.locator("#settings-tab-machines").click();
      await dialog.locator('[data-machine-row="local"]').waitFor({ timeout: 10_000 });
      for (const id of ["local", "mini", "gpu"])
        assert.equal((await dialog.locator(`[data-machine-row="${id}"] .claude-sign-in-row`).textContent()).trim(), t[id], `${label}: ${id}'s line`);
      assert.equal(await dialog.locator('[data-machine-row="render"] .claude-sign-in-row').count(), 0, `${label}: unreachable says no sign-in`);
      const list = dialog.locator(".settings-list").first();
      await noOverflow(list, `${label} list`);
      await list.screenshot({ path: resolve(output, `${language}-${width}-list.png`) });
      for (const id of ["local", "mini"]) {
        await dialog.locator(`[data-machine-row="${id}"]`).click();
        const section = dialog.locator(`article[data-machine-id="${id}"] [data-claude-sign-in="detail"]`);
        await section.waitFor({ timeout: 10_000 });
        assert.match(await section.textContent(), new RegExp(t.title));
        await section.locator("button", { hasText: t.more }).click();
        await section.locator("dl").waitFor();
        // Its Codex login, as this machine's check read it, with its details.
        const codexSection = dialog.locator(`article[data-machine-id="${id}"] [data-sign-in="codex"]`);
        await codexShown(codexSection, t.codex[id], `${label} ${id}`);
        await codexSection.locator("button.claude-sign-in-more").click();
        const facts = await codexSection.locator("dl").textContent();
        if (id === "local") assert.match(facts, new RegExp(`${t.codexPlan}.*37%`), `${label}: local's plan and week`);
        else assert.match(facts, new RegExp(t.notApplicable), `${label}: mini has no plan or week`);
        await section.scrollIntoViewIfNeeded();
        await noOverflow(dialog.locator(`article[data-machine-id="${id}"]`), `${label} ${id}`);
        await dialog.locator(`article[data-machine-id="${id}"]`).screenshot({ path: resolve(output, `${language}-${width}-${id}.png`) });
        if (id === "mini") await signInDialogs(page, dialog, section, t, label, `${language}-${width}`);
        await dialog.locator(".settings-crumb").click();
        await dialog.locator('[data-machine-row="local"]').waitFor();
      }
      await context.close();
      // The conversation whose latest Turn couldn't sign in.
      ({ page, context } = await open({ language, width, selected: "mori" }));
      // A phone opens on the Agent list: its conversation is a tap away.
      if (width < 600) await page.locator('.agent-row[data-agent-id="mori"] .agent-select').tap();
      const card = page.locator('[data-claude-sign-in="chat"]');
      await card.waitFor({ timeout: 15_000 });
      await card.locator(".claude-sign-in-label").waitFor({ timeout: 10_000 });
      assert.match(await card.textContent(), new RegExp(t.card));
      const said = await page.locator(".conversation-scroll").evaluate((el, words) => el.textContent.split(words).length - 1, words);
      assert.equal(said, 1, `${label}: Claude Code's words once`);
      await card.scrollIntoViewIfNeeded();
      await noOverflow(card, `${label} card`);
      await card.screenshot({ path: resolve(output, `${language}-${width}-card.png`) });
      await page.screenshot({ path: resolve(output, `${language}-${width}-conversation.png`) });
      await context.close();
      // New agent on Codex: the chosen machine's own Codex login, and another's once it is chosen.
      ({ page, context } = await open({ language, width, selected: "lead" }));
      await page.locator(`.rail-actions button[aria-label="${t.create}"]`).first().click();
      const form = page.locator('[role="dialog"] form.remote-create');
      const created = form.locator('[data-sign-in="codex"]');
      await codexShown(created, t.codex.local, `${label} New agent on local`, " · Core host");
      await form.locator('label.choice-chip[data-value="mini"]').click();
      await form.locator('[data-sign-in="codex"][data-codex-account="signedOut"]').waitFor({ timeout: 10_000 });
      // Its line already names the machine: not named twice.
      await codexShown(created, t.codex.mini, `${label} New agent on mini`);
      await created.scrollIntoViewIfNeeded();
      await noOverflow(created, `${label} New agent`);
      await page.locator('[role="dialog"]').first().screenshot({ path: resolve(output, `${language}-${width}-new-agent.png`) });
      await context.close();
      check(`${label}: each machine's line, a machine's sign-in and Codex login with their details, New agent's machine's Codex login, and a failed Turn's card lay out; the words show once`);
    }
  }
  for (const language of ["en", "zh-Hans"]) {
    const label = `1440 ${language} on the Core host`;
    const { page, context } = await open({ language, width: 1440, selected: "lead", at: coreHost });
    await page.locator(".workspace-settings").first().click();
    const dialog = page.locator(".modal.settings-modal");
    await dialog.locator("#settings-tab-machines").click();
    await dialog.locator('[data-machine-row="mini"]').click();
    const section = dialog.locator('article[data-machine-id="mini"] [data-claude-sign-in="detail"]');
    await section.waitFor({ timeout: 10_000 });
    await returnDialog(page, section, expect[language], label, `${language}-1440-core-host`);
    await context.close();
    check(`${label}: Claude's page that comes back by itself leads, the code folded under it; signed in once it came back, no code given`);
  }
  assert.deepEqual(report.writes, [], "nothing written to Core but the sign-ins started here");
  // Each run: Claude and Codex started on consent; Codex cancelled, Claude given its code once; on the Core host, Claude once more, with no code.
  assert.equal(report.signIn.length, 18, report.signIn.join("\n"));
  for (const call of report.signIn)
    assert.match(call, /^(POST \/api\/machines\/mini\/sign-in \{"harness":"(claude|codex)"\}|DELETE \/api\/machines\/mini\/sign-in\/codex-\d+|POST \/api\/machines\/mini\/sign-in\/claude-\d+\/code \(the synthetic code, with its key\))$/);
  assert.equal(report.signIn.filter((call) => call.endsWith("/code (the synthetic code, with its key)")).length, 4, "one code each run");
  assert.deepEqual(report.errors, [], "no page errors");
  await writeFile(resolve(output, "claude-sign-in-check.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`PASS ${report.checks.length} checks; screenshots in ${output}`);
} catch (error) {
  await shown?.screenshot({ path: resolve(output, "failed-step.png") }).catch(() => {});
  throw error;
} finally {
  await browser.close();
}
