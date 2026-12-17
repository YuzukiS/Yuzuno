// YN-283: a machine's Claude Code login in the real UI, in isolated
// Chromium: the Machines list's line for each way a machine signs in, a
// machine's Claude sign-in section with its details, and a Turn Claude Code
// couldn't sign in for; and the sign-in dialog for Claude Code and Codex.
// Every request is answered by synthetic fixtures; no Core, Claude Code,
// Codex, account or real storage. What the jsdom tests cannot see: that these
// lay out at 1440 and 390 px in English and Chinese without sideways
// overflow, and that nothing reaches Core but reads and the sign-ins the user
// started and cancelled here. As users run it (Core takes no code): from
// another device, Claude's sign-in says it can't be done there and starts
// nothing; served from the Core host's loopback, Claude's page that comes
// back to the CLI by itself, shown once this browser opened the check
// address Core gave for that sign-in and Core saw it there; when another
// service answers that address, or nothing does (a page through a tunnel),
// said so with no link. Where Core takes the code (the isolated preview):
// the one code given to the Claude sign-in this page started.
// Screenshots and a report go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/claude-sign-in-check.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST && process.env.YUZUNO_BROWSER_OUTPUT, "Explicit isolated assets/output required");
const dist = resolve(process.env.YUZUNO_UI_DIST), output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
assert.ok(!dist.endsWith("/web/dist"), "Use a separate build");
await mkdir(output, { recursive: true });
const origin = "http://claude-sign-in.test";
const report = { task: "YN-283 (R-100)", checks: [], writes: [], signIn: [], reach: [], elsewhere: [], errors: [] };
const KEY = "f".repeat(64);
// Claude Code's link and a code as Anthropic's page shows one: synthetic.
const LINK = "https://claude.ai/oauth/authorize?z-SyntheticChallenge0123456789abcdefghijklmnopq";
const CODE = "SyntheticCode0123#SyntheticState4567";
// The link Claude Code gives its BROWSER, returning to it at localhost: synthetic.
const RETURN = "https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code"
  + "&redirect_uri=http%3A%2F%2Flocalhost%3A43123%2Fcallback&code_challenge=SyntheticChallenge&state=SyntheticState";
// The Core host's own loopback: where a page that returns is offered.
const coreHost = "http://127.0.0.1:4796";
// Where Core answers a launch's check, on its own loopback: one path per launch, synthetic.
const checkOrigin = "http://localhost:43999";
const checkOf = (id) => `${checkOrigin}/yuzuno-reach/${createHash("sha256").update(`synthetic ${id}`).digest("hex")}`;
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
    notHere: "Claude Code on Lab mini can't be signed in from this device yet. After you sign in, Anthropic's page sends the browser back to Claude Code at localhost on the computer Yuzuno Core runs on, and only a browser on that computer gets there. Open Yuzuno in a browser on that computer and sign in there; this page shows the result once Lab mini is checked again.",
    unreachable: "Yuzuno Core couldn't confirm that this browser is on the computer it runs on (a page opened through a tunnel, say), so the sign-in can't come back to Claude Code on Lab mini by itself from here, and no link is given. Signing in this way isn't supported here yet. Cancel this sign-in and start it in a browser on the computer Yuzuno Core runs on.",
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
    notHere: "暂时无法在这台设备上为 Lab mini 的 Claude Code 登录。登录后，Anthropic 页面会把浏览器送回运行 Yuzuno Core 那台电脑上 localhost 的 Claude Code，只有那台电脑上的浏览器能到达。请在那台电脑的浏览器中打开 Yuzuno 登录；重新检查 Lab mini 后，这里会显示结果。",
    unreachable: "Yuzuno Core 无法确认这个浏览器在它所在的电脑上（例如经隧道打开的页面），登录无法从这里自动回到 Lab mini 上的 Claude Code，因此不给出链接。这种方式暂不支持在这里登录。请取消此次登录，并在运行 Yuzuno Core 的那台电脑的浏览器中重新开始。",
    signedIn: "Lab mini 的 Claude Code 报告已登录（claude.ai）。下一次手动发送成功后可确认实际可用。",
    create: "新建 Agent", codexPlan: "Plus", notApplicable: "不适用",
    codex: { local: ["signedIn", "ChatGPT 订阅 · Plus", "已用 ChatGPT 登录 · Plus · 本周剩余 37%"],
      mini: ["signedOut", "未登录", "Lab mini 的 Codex 未登录。"] } },
};

// The page on screen, for a screenshot of where a step failed.
let shown = null;
const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/bin/chromium" });
/** A page of the real UI at `at`; `takesCode`: answered as a Core that takes
 * the code (the isolated preview); `reach`: what answers a launch's check
 * address in this browser: "core" (Core, which then gives the return link),
 * "another service" (an answer Core never sees) or "nothing" (a page through
 * a tunnel, say). As Core does, each Claude launch has a return link and a
 * check, wherever the page is: only the page decides whether to open it. */
async function open({ language, width, selected, at = origin, takesCode = false, reach = "core" }) {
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
  // A launch as Core shows it: to the page that holds its key, its check while it waits and isn't
  // reached, its return link only once it is; to any other, neither.
  const view = (launch, mine) => {
    const { check, reached, ...shown } = launch;
    if (!mine) return { ...shown, device: undefined, authorize: undefined, returnPage: undefined };
    const waits = shown.phase === "waiting" && !shown.endedAt;
    return { ...shown, reach: waits && check && !reached ? { url: check } : undefined, returnPage: reached ? shown.returnPage : undefined };
  };
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === checkOrigin) {
      // A launch's check, opened: Core marks that launch only if it answers here itself.
      const launch = [...signIns.values()].find((launch) => launch.check === url.href);
      report.reach.push({ call: `${request.method()} ${url.pathname}${request.postData() ? " with a body" : ""} from ${at}`,
        launch: launch?.id ?? null, answered: reach });
      if (reach === "nothing") return route.abort("connectionrefused");
      if (reach === "another service") return route.fulfill({ status: 200, contentType: "text/html", body: "<p>another service</p>" });
      const mine = launch && request.method() === "GET" && launch.phase === "waiting" && !launch.reached;
      if (mine) launch.reached = true;
      return route.fulfill({ status: mine ? 204 : 404, body: "" });
    }
    if (url.origin !== at) {
      // Nothing else: no real or third-party service, and never Claude Code's own address.
      report.elsewhere.push(`${request.method()} ${url.href}`);
      return route.abort("blockedbyclient");
    }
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
        return respond({ launch: view([...signIns.values()].find((launch) => launch.id === launchId), mine) });
      }
      if (request.method() === "POST") {
        report.signIn.push(`POST ${url.pathname} ${request.postData()}`);
        const { harness } = JSON.parse(request.postData());
        const launch = { id: `${harness}-${signIns.size + 1}`, machineId, harness, phase: "waiting", startedAt: new Date().toISOString(),
          deadline: new Date(Date.now() + (harness === "codex" ? 960e3 : 600e3)).toISOString(),
          ...(harness === "codex" ? { device: { verificationUrl: "https://auth.openai.com/codex/device", userCode: "WXYZ-2468" } }
            : { ...(takesCode ? { authorize: { url: LINK } } : {}), returnPage: { url: RETURN } }) };
        if (harness === "claude") Object.assign(launch, { check: checkOf(launch.id), reached: false });
        signIns.set(`${machineId}/${harness}`, launch);
        return respond({ launch: { ...view(launch, true), phase: "starting", device: undefined, authorize: undefined, reach: undefined }, key: KEY });
      }
      if (request.method() === "DELETE") {
        report.signIn.push(`DELETE ${url.pathname}`);
        for (const [slot, launch] of signIns)
          if (launch.id === launchId) signIns.set(slot, { ...launch, phase: "cancelled", reason: "cancelled", device: undefined, authorize: undefined,
            returnPage: undefined, endedAt: new Date().toISOString() });
        return respond({ launch: view([...signIns.values()].find((launch) => launch.id === launchId), mine) });
      }
      // A code given, or the browser came back to Claude Code (only by the link given once it reached
      // the check): signed in, and the machine was checked again.
      for (const [slot, launch] of signIns)
        if (launch.phase === "verifying" || (cameBack && launch.reached && launch.phase === "waiting"))
          signIns.set(slot, { ...launch, phase: "signedIn", endedAt: new Date().toISOString(), checked: true, authorize: undefined,
            returnPage: undefined, account: { signedIn: true, method: "claude.ai", provider: "firstParty" } });
      return respond({ launches: [...signIns.values()].filter((launch) => launch.machineId === machineId)
        .map((launch) => view(launch, mine)), takesCode });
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

const dialogOf = (page) => {
  const box = page.locator(".sign-in-dialog");
  return { box, phase: (value) => box.locator(`[data-sign-in="dialog"][data-phase="${value}"]`) };
};
async function shot(box, label, name, what, fields = 0) {
  assert.equal(await box.locator("input, textarea, select, [contenteditable]").count(), fields, `${label} ${what}: ${fields} field(s)`);
  await noOverflow(box, `${label} ${what}`);
  await box.screenshot({ path: resolve(output, `${name}-${what}.png`) });
}

/** As users run it, from another device: Claude's sign-in says what this
 * version does from there and starts nothing. Then Codex's device code,
 * shown to this page, cancelled. */
async function elsewhereDialogs(page, settings, section, t, label, name) {
  const { box, phase } = dialogOf(page);
  await section.locator('[data-sign-in="open"]').click();
  await box.locator('[data-sign-in="not-here"]').waitFor();
  assert.equal((await box.locator('[data-sign-in="not-here"]').textContent()).trim(), t.notHere);
  assert.equal(await box.locator("button", { hasText: t.authorize }).count(), 0, `${label}: nothing to start`);
  await shot(box, label, name, "sign-in-claude-not-here");
  await box.locator(".sign-in-buttons button", { hasText: t.close }).click();
  await box.waitFor({ state: "detached" });
  const codex = settings.locator('article[data-machine-id="mini"] [data-sign-in="codex"]');
  await codex.locator('[data-sign-in="open"]').click();
  await phase("consent").waitFor();
  await box.locator("button", { hasText: t.authorize }).click();
  await box.locator('[data-sign-in="code"]').waitFor({ timeout: 10_000 });
  assert.equal((await box.locator('[data-sign-in="code"] strong').textContent()).trim(), "WXYZ-2468");
  assert.equal(await box.locator("a.sign-in-page").getAttribute("href"), "https://auth.openai.com/codex/device");
  await shot(box, label, name, "sign-in-codex-code");
  await box.locator("button", { hasText: t.stop }).click();
  await phase("cancelled").waitFor({ timeout: 10_000 });
  await box.locator(".sign-in-buttons button", { hasText: t.close }).click();
  await box.waitFor({ state: "detached" });
}

/** Where Core takes the code (the isolated preview), from another device:
 * Claude's consent, then its link to Anthropic's page and the one field for
 * the code that page shows (a part of a code is said here and not sent);
 * closing keeps it going; opened again, the code typed before isn't kept,
 * and the whole one finishes it: the machine is checked again. */
async function codeDialog(page, section, t, label, name) {
  const { box, phase } = dialogOf(page);
  const field = box.locator('[data-sign-in="claude-code"] input');
  await section.locator('[data-sign-in="open"]').click();
  await phase("consent").waitFor();
  await box.locator("details summary").click();
  assert.equal((await box.locator("code").textContent()).trim(), "claude auth login --claudeai");
  await shot(box, label, name, "sign-in-consent");
  await box.locator("button", { hasText: t.authorize }).click();
  const link = box.locator('[data-sign-in="claude-page"]');
  await link.waitFor({ timeout: 10_000 });
  assert.deepEqual([await link.getAttribute("href"), await link.getAttribute("target"), await link.getAttribute("rel"), (await link.textContent()).trim()],
    [LINK, "_blank", "noopener noreferrer", t.openPage], `${label}: Anthropic's page, opened apart from Yuzuno`);
  const linkBox = await link.boundingBox(), fieldBox = await field.boundingBox();
  assert.ok(linkBox.height >= 32 && fieldBox.height >= 32, `${label}: the link and the field are big enough to tap`);
  await shot(box, label, name, "sign-in-claude-link", 1);
  await field.fill("SyntheticCode0123");
  await box.locator("button", { hasText: t.finish }).click();
  assert.equal((await box.locator('[data-sign-in="code-hint"]').textContent()).trim(), t.notWhole);
  await shot(box, label, name, "sign-in-claude-not-whole", 1);
  await box.locator("button", { hasText: t.closeKeeps }).click();
  await section.locator('[data-sign-in="going"]').waitFor();
  await section.locator('[data-sign-in="going"] button', { hasText: t.view }).click();
  await field.waitFor({ timeout: 10_000 });
  assert.equal(await field.inputValue(), "");
  await field.fill(`  ${CODE} `);
  await box.locator("button", { hasText: t.finish }).click();
  await box.locator(".sign-in-result.ok").waitFor({ timeout: 10_000 });
  assert.equal((await box.locator(".sign-in-result.ok").textContent()).trim(), t.signedIn);
  assert.doesNotMatch(await page.content(), /SyntheticCode0123|SyntheticState4567/, `${label}: the code is nowhere on the page`);
  await shot(box, label, name, "sign-in-claude-done");
  await box.locator("button", { hasText: t.back }).click();
  await box.waitFor({ state: "detached" });
  await section.locator('[data-sign-in="open"]').waitFor({ timeout: 10_000 });
}

/** On the Core host's own screen (its loopback), once this browser opened
 * the launch's check and Core saw it: Claude's page that comes back to the CLI by itself;
 * as users run it there is nothing else, where Core takes the code it is
 * folded under it. Once it came back, signed in, with no code given. */
async function returnDialog(page, section, t, label, name, takesCode) {
  const { box, phase } = dialogOf(page);
  await section.locator('[data-sign-in="open"]').click();
  await phase("consent").waitFor();
  if (!takesCode) await shot(box, label, name, "sign-in-claude-consent");
  await box.locator("button", { hasText: t.authorize }).click();
  const back = box.locator('[data-sign-in="claude-return"]');
  await back.waitFor({ timeout: 10_000 });
  assert.deepEqual([await back.getAttribute("href"), await back.getAttribute("target"), await back.getAttribute("rel"), (await back.textContent()).trim()],
    [RETURN, "_blank", "noopener noreferrer", t.openReturn], `${label}: Anthropic's page that comes back, opened apart from Yuzuno`);
  const instead = box.locator('[data-sign-in="claude-instead"]');
  if (takesCode) {
    assert.equal(await instead.getAttribute("open"), null, `${label}: the code folded`);
    assert.equal((await instead.locator("summary").textContent()).trim(), t.useCode);
    assert.ok(!(await box.locator('[data-sign-in="claude-code"] input').isVisible()), `${label}: no field shown`);
    await instead.locator("summary").click();
    await box.locator('[data-sign-in="claude-code"] input').waitFor({ state: "visible" });
    await shot(box, label, name, "sign-in-claude-return-code", 1);
  } else {
    assert.equal(await instead.count(), 0, `${label}: no code to give`);
    assert.equal(await box.locator('[data-sign-in="claude-page"]').count(), 0, `${label}: no link that ends in a code`);
    await shot(box, label, name, "sign-in-claude-return");
  }
  cameBack = true;
  await box.locator(".sign-in-result.ok").waitFor({ timeout: 10_000 });
  assert.equal((await box.locator(".sign-in-result.ok").textContent()).trim(), t.signedIn);
  if (!takesCode) await shot(box, label, name, "sign-in-claude-returned");
  cameBack = false;
  await box.locator("button", { hasText: t.back }).click();
  await box.waitFor({ state: "detached" });
}

/** On a page served from the Core host's loopback, as users run it, a check
 * Core didn't see (another service answered, or nothing did: a page through
 * a tunnel, say): said it isn't supported here, no link; cancelling ends the
 * sign-in. */
async function unreachableDialog(page, section, t, label, name) {
  const { box, phase } = dialogOf(page);
  await section.locator('[data-sign-in="open"]').click();
  await phase("consent").waitFor();
  await box.locator("button", { hasText: t.authorize }).click();
  const said = box.locator('[data-sign-in="unreachable"]');
  await said.waitFor({ timeout: 10_000 });
  assert.equal((await said.textContent()).trim(), t.unreachable);
  assert.equal(await box.locator('[data-sign-in="claude-return"]').count(), 0, `${label}: no link that can't come back`);
  await shot(box, label, name, "sign-in-claude-unreachable");
  await box.locator("button.primary-button", { hasText: t.stop }).click();
  await phase("cancelled").waitFor({ timeout: 10_000 });
  await box.locator(".sign-in-buttons button", { hasText: t.close }).click();
  await box.waitFor({ state: "detached" });
}

/** Settings › Machines › Lab mini's Claude section, in a page opened with `options`. */
async function miniSection(options) {
  const { page, context } = await open({ width: 1440, selected: "lead", ...options });
  await page.locator(".workspace-settings").first().click();
  const dialog = page.locator(".modal.settings-modal");
  await dialog.locator("#settings-tab-machines").click();
  await dialog.locator('[data-machine-row="mini"]').click();
  const section = dialog.locator('article[data-machine-id="mini"] [data-claude-sign-in="detail"]');
  await section.waitFor({ timeout: 10_000 });
  await section.scrollIntoViewIfNeeded();
  return { page, context, section };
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
        if (id === "mini") await elsewhereDialogs(page, dialog, section, t, label, `${language}-${width}`);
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
      // New agent (the form of R-102) on Codex: the chosen machine's own Codex login, and another's once
      // it is chosen; on Claude Code, that machine's Claude login with its sign-in; one login row each
      // time, and the name typed first kept throughout.
      ({ page, context } = await open({ language, width, selected: "lead" }));
      await page.locator(`.rail-actions button[aria-label="${t.create}"]`).first().click();
      const form = page.locator('[role="dialog"] form.remote-create');
      const draft = form.locator("input").first();
      await draft.fill("Draft kept");
      const created = form.locator('[data-sign-in="codex"]');
      const rows = form.locator('.create-machine-state :is(.create-auth, [data-sign-in="codex"], [data-claude-sign-in="create"])');
      await codexShown(created, t.codex.local, `${label} New agent on local`, " · Core host");
      assert.equal(await rows.count(), 1, `${label} New agent on local: one login row`);
      await form.locator('label.choice-chip[data-value="mini"]').click();
      await form.locator('[data-sign-in="codex"][data-codex-account="signedOut"]').waitFor({ timeout: 10_000 });
      // Its line already names the machine: not named twice.
      await codexShown(created, t.codex.mini, `${label} New agent on mini`);
      assert.equal(await rows.count(), 1, `${label} New agent on mini: one login row`);
      await created.scrollIntoViewIfNeeded();
      await noOverflow(created, `${label} New agent`);
      await page.locator('[role="dialog"]').first().screenshot({ path: resolve(output, `${language}-${width}-new-agent.png`) });
      await form.locator('label.choice-chip[data-value="claude"]').click();
      const claudeRow = form.locator('[data-claude-sign-in="create"]');
      await claudeRow.waitFor({ timeout: 10_000 });
      assert.match((await claudeRow.locator("p").first().textContent()).trim(), / · Lab mini$/, `${label} New agent, Claude Code on mini: its machine`);
      assert.equal(await claudeRow.locator('[data-sign-in="open"]').count(), 1, `${label} New agent, Claude Code on mini: its sign-in`);
      assert.equal(await rows.count(), 1, `${label} New agent, Claude Code on mini: one login row`);
      await claudeRow.scrollIntoViewIfNeeded();
      await noOverflow(claudeRow, `${label} New agent, Claude Code`);
      await page.locator('[role="dialog"]').first().screenshot({ path: resolve(output, `${language}-${width}-new-agent-claude.png`) });
      await form.locator('label.choice-chip[data-value="codex"]').click();
      await form.locator('label.choice-chip[data-value="local"]').click();
      await codexShown(created, t.codex.local, `${label} New agent back on local`, " · Core host");
      assert.equal(await claudeRow.count(), 0, `${label} New agent back on Codex: no Claude row`);
      assert.equal(await draft.inputValue(), "Draft kept", `${label} New agent: the name typed is kept through each change`);
      await context.close();
      check(`${label}: each machine's line, a machine's sign-in and Codex login with their details, New agent's machine's Codex or Claude login (one row, following the machine and runner chosen, the draft kept), and a failed Turn's card lay out; the words show once; from this device Claude's sign-in says it can't be done here and starts nothing`);
      // The isolated preview's Core, which takes the code: the link and the code, from this device.
      ({ page, context } = await open({ language, width, selected: "lead", takesCode: true }));
      await page.locator(".workspace-settings").first().click();
      const preview = page.locator(".modal.settings-modal");
      await preview.locator("#settings-tab-machines").click();
      await preview.locator('[data-machine-row="mini"]').click();
      const section = preview.locator('article[data-machine-id="mini"] [data-claude-sign-in="detail"]');
      await section.waitFor({ timeout: 10_000 });
      await section.scrollIntoViewIfNeeded();
      await codeDialog(page, section, t, `${label} preview`, `${language}-${width}-preview`);
      await context.close();
      check(`${label} preview (a Core that takes the code): Claude's link and the one code field; a part of a code is not sent, the whole one is, once`);
    }
  }
  for (const language of ["en", "zh-Hans"]) {
    const t = expect[language];
    let label = `1440 ${language} on the Core host`;
    let { page, context, section } = await miniSection({ language, at: coreHost });
    await returnDialog(page, section, t, label, `${language}-1440-core-host`, false);
    await context.close();
    check(`${label}: once Core saw this browser open the launch's check, Claude's page that comes back by itself, and nothing else; signed in once it came back, no code given`);
    label = `1440 ${language} on the Core host's loopback, another service at the check's address`;
    ({ page, context, section } = await miniSection({ language, at: coreHost, reach: "another service" }));
    await unreachableDialog(page, section, t, label, `${language}-1440-core-host-another-service`);
    await context.close();
    check(`${label}: an answer Core didn't give opens nothing: not supported here, no link; cancelled`);
    label = `1440 ${language} on a loopback page through a tunnel, nothing at the check's address`;
    ({ page, context, section } = await miniSection({ language, at: coreHost, reach: "nothing" }));
    await unreachableDialog(page, section, t, label, `${language}-1440-core-host`);
    await context.close();
    check(`${label}: not supported here, no link; cancelled`);
    label = `1440 ${language} preview on the Core host`;
    ({ page, context, section } = await miniSection({ language, at: coreHost, takesCode: true }));
    await returnDialog(page, section, t, label, `${language}-1440-preview-core-host`, true);
    await context.close();
    check(`${label}: Claude's page that comes back by itself leads, the code folded under it; signed in once it came back, no code given`);
  }
  assert.deepEqual(report.writes, [], "nothing written to Core but the sign-ins started here");
  // Each of 4 runs: Codex started and cancelled; Claude not started from another device, as users run it;
  // in the preview, Claude started and given its code once. On the Core host, for each language: Claude started
  // and came back; started, its check answered by another service, and cancelled; the same with nothing there;
  // in the preview, started and came back.
  assert.equal(report.signIn.length, 4 * 4 + 2 * 6, report.signIn.join("\n"));
  for (const call of report.signIn)
    assert.match(call, /^(POST \/api\/machines\/mini\/sign-in \{"harness":"(claude|codex)"\}|DELETE \/api\/machines\/mini\/sign-in\/(codex|claude)-\d+|POST \/api\/machines\/mini\/sign-in\/claude-\d+\/code \(the synthetic code, with its key\))$/);
  assert.equal(report.signIn.filter((call) => call.endsWith("/code (the synthetic code, with its key)")).length, 4, "one code each preview run");
  // Each Claude launch's own check, opened once, from the Core host's loopback page only, with nothing
  // sent: 4 for each language. Never from another device, never Claude Code's address or anything else.
  const reached = report.reach.map((call) => call.launch);
  assert.equal(report.reach.length, 2 * 4, JSON.stringify(report.reach));
  assert.ok(reached.every((id) => id !== null), "only checks Core gave");
  for (const { call, launch } of report.reach) assert.equal(call, `GET ${new URL(checkOf(launch)).pathname} from ${coreHost}`);
  assert.deepEqual(report.reach.map((call) => call.answered).sort(), ["another service", "another service", "core", "core", "core", "core", "nothing", "nothing"]);
  assert.deepEqual(report.elsewhere, [], "nothing asked but the page's own origin and Core's checks");
  assert.deepEqual(report.errors, [], "no page errors");
  await writeFile(resolve(output, "claude-sign-in-check.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`PASS ${report.checks.length} checks; screenshots in ${output}`);
} catch (error) {
  await shown?.screenshot({ path: resolve(output, "failed-step.png") }).catch(() => {});
  throw error;
} finally {
  await browser.close();
}
