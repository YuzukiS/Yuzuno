import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM, VirtualConsole } from "jsdom";
import { uiTestBundle } from "./ui-test-bundle.mjs";
import { closeTip, hoverTip, readTip, shownTip, tipLines } from "./tip-dom.mjs";
import { slimRow } from "./slim-row.mjs";

// T-43 rail v11 (the user's answers to design/ask-rail-readability): an
// executor's row in the built app, against a fixture Core. Line one is its
// task's short name, else its title; line two, small, what it is doing and
// its clock. Its ring says one of five states (working, needs you, done,
// failed, idle); every other state is a pill beside it that stays while it
// holds ("Lead's turn", "Queued · 2 in line"). Needs you and failed are row
// islands. Only a lead shows updates unread, as a dot. No row has a "…":
// its actions open at a right-click, a long-press or the context-menu key.
// A click on the row opens the conversation; a click on the ring goes to
// its state's place. Presence is asserted as booleans: a failing assertion
// on an element would inspect the whole window.
const distUrl = process.env.YUZUNO_UI_DIST
  ? pathToFileURL(resolve(process.env.YUZUNO_UI_DIST) + "/")
  : new URL("../dist/", import.meta.url);
const index = await readFile(new URL("index.html", distUrl), "utf8");
const entry = index.match(/src="\/(assets\/[^" ]+\.js)"/)?.[1];
assert.ok(entry, "index.html must name the current JavaScript bundle");
const bundle = await uiTestBundle(new URL(entry, distUrl));
const pause = (ms = 40) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, message, seconds = 6) {
  const deadline = Date.now() + seconds * 1000;
  while (!predicate() && Date.now() < deadline) await pause(25);
  assert.ok(predicate(), message);
}

const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const project = { id: "p", name: "App", defaultDirs: {}, createdAt: "", updatedAt: "" };
const agent = (id, extra = {}) => ({
  id, name: `Agent ${id}`, goal: "", cwd: "/synthetic/work", model: "m", color: "sage", status: "idle", harness: "codex",
  createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, projectId: "p", ...extra,
});
const design = { id: "design-first", label: "Design first" };
// YN-57 S4b: what routing gave an executor, as its lifecycle says it; and a time, as the app writes it (the user's
// clock and zone; here the defaults).
const CANDIDATE_AT = "2026-11-09T04:00:00Z";
const hhmm = (iso) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(Date.parse(iso));
const executor = (id, name, state, extra = {}, lifecycle = {}) => agent(id, {
  name,
  kind: "executor",
  executor: { state, agentId: id, dispatcher: { kind: "user" }, task: { id: `YN-${id}`, title: `Work ${id}` }, template: design,
    dispatchedAt: at(65), since: at(5), ...lifecycle },
  ...extra,
});
const agents = () => [
  agent("l", { name: "Dev Lead", kind: "lead", unreadCount: 3 }),
  // Waiting for you: its request is its work summary.
  executor("w", "YN-w · Design first", "running", {
    status: "waiting", pendingCount: 1,
    workSummary: { kind: "pending", source: "runtime", text: "Approve the design note", requestId: "q1" },
  }, { task: { id: "YN-w", title: "Export and import device preferences", shortName: "Export settings" } }),
  // Its result in, its PR waiting for its review rounds: the lead's turn.
  executor("v", "Agent v", "delivering", {}, { route: { kind: "chosen", candidate: "c-cl", harness: "claude", model: "opus",
    credential: { kind: "pool", account: { fingerprint: "0f1e2d3c4b5a6978", number: 2 } }, tier: "strong", tierSource: "lead" } }),
  // At work, with a short name; done long ago; another Agent waiting for you; one with updates unread.
  executor("k", "YN-k · Design first", "running", { status: "working", workSummary: { kind: "progress", source: "agent", text: "Slice 2: evidence Job" } },
    { task: { id: "YN-k", title: "Keep the selection after a refresh", shortName: "Keep selection" },
      route: { kind: "chosen", candidate: "c-ds", label: "DeepSeek off-peak", harness: "opencode", model: "deepseek/deepseek-flash",
        credential: { kind: "apiKey", keyId: "deepseek-main" }, tier: "fast", tierSource: "template" } }),
  executor("a", "YN-a · Design first", "archived", { closedAt: at(30), releasedAt: at(30), releasedBy: "user" },
    { dispatchedAt: at(120), since: at(30) }),
  agent("s", { status: "waiting", pendingCount: 1, workSummary: { kind: "pending", source: "runtime", text: "Allow npm test", requestId: "q2" } }),
  agent("u", { unreadCount: 4 }),
  executor("q", "YN-q · Design first", "queued", {}, { position: 2 }),
  // Queued too, but for a routing candidate, not a slot (YN-57): its place in the slot queue doesn't apply.
  executor("c", "YN-c · Design first", "queued", {}, { position: 1, route: { kind: "waiting", earliest: CANDIDATE_AT } }),
  // Made from no template (an empty id).
  executor("g", "Agent g", "running", { status: "working" }, { template: { id: "", label: null }, route: { kind: "unrouted", why: "none" } }),
  // At work on its task, its Turn ended and nothing running (YN-92): at rest
  // between Turns; and one with a result in on its own dispatch.
  executor("b", "YN-b · Design first", "running"),
  executor("r", "YN-r · Design first", "running", {}, { resultAt: at(20) }),
];
const live = {
  executors: {
    v: { pr: { number: 688, url: "https://github.com/owner/repo/pull/688", state: "open", headSha: "b".repeat(40), ci: "success",
      reviews: { approved: 1, changesRequested: false, running: false } } },
    k: { pr: { number: 690, url: "https://github.com/owner/repo/pull/690", state: "draft", headSha: "c".repeat(40), ci: "pending",
      reviews: { approved: 0, changesRequested: false, running: false } } },
  },
};
const home = () => ({
  generatedAt: at(0),
  order: ["p"],
  needsYou: [
    // Half a minute over: the row's clock is read at most a moment before this.
    { kind: "approval", projectId: "p", agentId: "w", agentName: "YN-w · Design first", requestId: "q1", title: "Approve the design note", since: at(12.5) },
    { kind: "approval", projectId: "p", agentId: "s", agentName: "Agent s", requestId: "q2", title: "Allow npm test", since: at(3.5) },
  ],
  projects: [{ project: { id: "p", name: "App" }, agents: { working: 2, idle: 3, waiting: 2, error: 0, offline: 0, total: 9 },
    errors: [], pending: [], jobs: [], unseen: 0, missing: [], brief: { version: 1, history: [], sections: [] } }],
});

// The archived fold open, so the archived executor is listed.
const opened = { "yuzuno.archivedExecutorsOpen.ws-rail": JSON.stringify(["all"]) };

async function mount({ storage = {}, needsYou = (items) => items, extra = [] } = {}) {
  const errors = [];
  const calls = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:4317/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: vc,
  });
  const w = dom.window;
  for (const [key, value] of Object.entries({ ...opened, ...storage })) w.localStorage.setItem(key, value);
  w.matchMedia = (media) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.EventSource = class { addEventListener() {} close() {} };
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};
  const respond = (value, status = 200) => {
    const text = JSON.stringify(value);
    return { ok: status === 200, status, json: async () => JSON.parse(text), text: async () => text };
  };
  const listed = [...agents(), ...extra];
  w.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET" });
    if (url.endsWith("/api/workspace")) return respond({ workspace: { id: "ws-rail" }, projects: [project], agents: listed, runtime: { connected: true }, defaultCwd: "/w" });
    if (url.endsWith("/api/home")) { const h = home(); return respond({ ...h, needsYou: needsYou(h.needsYou) }); }
    if (url.endsWith("/api/executors/live")) return respond(live);
    if (url.endsWith("/task_list")) return respond({ tasks: [], counts: {}, hasMore: false });
    const detail = url.match(/\/api\/agents\/(\w)$/);
    if (detail) return respond({ agent: listed.find((a) => a.id === detail[1]), pending: [], artifacts: [], messageReceipts: [], turns: [] });
    if (url.endsWith("/api/machines")) return respond({ machines: [] });
    return respond({});
  };
  const doc = w.document;
  w.eval(bundle);
  await waitFor(() => doc.querySelector('.agent-list article[data-agent-id="s"]'), "the sidebar lists the Agents");
  const row = (id) => doc.querySelector(`.agent-list article[data-agent-id="${id}"]`);
  const part = (id, name) => row(id)?.querySelector(name)?.textContent ?? null;
  return {
    w, doc, calls, errors, row,
    // Its ring (T-43 v10.1): its state and form; line one and line two;
    // line one's task key (R-57) and the row's link's name.
    key: (id) => row(id)?.querySelector(":scope > .agent-row-top .agent-task-key")?.textContent ?? null,
    label: (id) => row(id)?.querySelector(":scope > .agent-row-top")?.getAttribute("aria-label") ?? null,
    island: (id) => row(id)?.querySelector(":scope > .agent-island") ?? null,
    form: (id) => row(id)?.dataset.form ?? null,
    state: (id) => {
      const island = row(id)?.querySelector(":scope > .agent-island");
      return island ? [island.dataset.state, part(id, ".agent-line-one")] : null;
    },
    meta: (id) => part(id, ":scope > .agent-row-meta"),
    clock: (id) => part(id, ":scope > .agent-row-meta .island-clock"),
    pill: (id) => row(id)?.querySelector(":scope > .agent-island .island-pill")?.textContent ?? null,
    bell: (id) => !!row(id)?.querySelector(".agent-row-bottom .needs-you"),
    close: () => w.close(),
  };
}

test("needs you is a row island by itself, with how long; line one is still its task", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.clock("w") === "12m", "how long it has waited, from Home's Needs you");
    assert.deepEqual(p.state("w"), ["waiting", "Export settings"], "line one: its task's short name");
    assert.equal(p.meta("w"), "Approve the design note · 12m", "line two: what it asks, then its wait");
    assert.equal(p.form("w"), "row");
    assert.equal(p.pill("w"), null, "a row island has no pill");
    assert.equal(p.island("w").getAttribute("aria-label"), "YN-w · Design first · Answer its question on Home");
    assert.equal(p.bell("w"), false, "no second \"needs you\" under it");
    // The row's card (YN-44), one for the row and its ring, opened from its
    // link by the keyboard: what the row shortens, in full, and its task,
    // template, machine and dispatcher; never where a click goes. No native
    // title on the ring or the link.
    assert.equal(p.island("w").hasAttribute("title") || p.row("w").querySelector(".agent-select").hasAttribute("title"), false);
    assert.deepEqual(await readTip(p.w, p.row("w").querySelector(".agent-select")), [
      "Export settings",
      "Needs you waiting 12m",
      "Approve the design note",
      "Waits for your answer in Home's Needs you",
      "YN-w · Export and import device preferences",
      "YN-w · Design first · Core host",
      "Template: Design first",
      "Dispatched by you",
    ]);
    // A standing Agent that needs you: its name, then the word and what it asks.
    assert.equal(p.row("s").querySelector(".agent-line-one").textContent, "Agent s");
    assert.equal(p.row("s").querySelector(":scope > .agent-row-state.is-alert .island-word").textContent, "Needs you");
    assert.equal(p.form("s"), "row");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("line one is the task's short name, else its title; the ring is one of five; any other state is a pill that stays", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.pill("v") === "Lead's turn", "v's PR, from /api/executors/live: its rounds not under way");
    assert.deepEqual(p.state("v"), ["idle", "Work v"], "no short name: its title; handed in is no ring of its own");
    assert.equal(p.form("v"), "pill");
    assert.deepEqual(p.state("k"), ["working", "Keep selection"]);
    assert.equal(p.meta("k"), "Slice 2: evidence Job · 1h5m", "line two: what it is doing, then its time on the task");
    assert.equal(p.pill("k"), null, "working says itself in the ring");
    assert.deepEqual(p.state("q"), ["idle", "Work q"]);
    assert.equal(p.pill("q"), "Queued · 2 in line");
    assert.deepEqual(p.state("a"), ["done", "Work a"], "archived: ✓");
    assert.equal(p.meta("a"), "1h30m in all", "its whole time, frozen");
    // Five rings only: no review rounds, no marching dots, no box.
    for (const id of ["w", "v", "k", "a", "q", "g", "s", "u", "l", "b", "r"])
      assert.ok(["idle", "working", "waiting", "done", "failed"].includes(p.island(id).dataset.state), `${id}: ${p.island(id).dataset.state}`);
    assert.equal(p.doc.querySelectorAll(".agent-list .r-rounds, .agent-list .r-march, .agent-list .r-dots, .agent-list .r-box, .agent-list .r-dashed").length, 0);
    assert.equal(p.island("a").querySelectorAll("svg path.r-mark").length, 1, "done: its ✓");
    assert.equal(p.island("k").querySelectorAll("svg .r-spin .r-arc").length, 1, "working: its turning arc");
    // No PR number on the row; its task key only as line one's key (R-57), never in its name.
    for (const id of ["v", "k", "q", "a", "g"]) {
      assert.doesNotMatch(p.row(id).textContent, /#\d/, `${id}: no PR on the row`);
      assert.doesNotMatch(p.state(id)[1], /YN-/, `${id}: no key in its name`);
      assert.equal(p.key(id), `YN-${id}`, `${id}: its task key`);
    }
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("an executor at work whose Turn has ended rests: the grey ring, still, and a pill that says why (YN-92)", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.pill("b") === "Between turns" && p.pill("r") === "Result in", "the pills of the two at rest");
    for (const [id, stay] of [["b", "between"], ["r", "resultIn"]]) {
      assert.deepEqual([p.island(id).dataset.state, p.island(id).dataset.stay, p.form(id)], ["idle", stay, "pill"], id);
      assert.equal(p.island(id).querySelectorAll(".r-spin").length, 0, `${id}: nothing turns`);
      assert.equal(p.island(id).querySelectorAll(".island-wait").length, 0, `${id}: no icon`);
      assert.equal(p.island(id).getAttribute("aria-label"), `YN-${id} · Design first · Open task YN-${id}`, `${id}: its ring still opens its task`);
    }
    // Line two as before: its clock, its time on the task.
    assert.equal(p.meta("b"), "1h5m");
    const said = (id) => p.row(id).querySelector(".agent-select").getAttribute("aria-description") ?? "";
    assert.equal(said("b"), "Executor · Between turns, on Core host", "the pill's words, never \"Working\"");
    assert.equal(said("r"), "Executor · Result in, on Core host");
    const b = await readTip(p.w, p.row("b").querySelector(".agent-select"));
    assert.equal(b[1], "Between turns on its task for 1h5m", b.join(" | "));
    assert.ok(b.includes("Its Turn has ended and nothing runs; it starts again at its next message"), b.join(" | "));
    const r = await readTip(p.w, p.row("r").querySelector(".agent-select"));
    assert.ok(r.includes("Its Turn has ended; it handed in a result for the lead to look at"), r.join(" | "));
    // A Turn running still turns its ring.
    assert.deepEqual(p.state("k"), ["working", "Keep selection"]);
    assert.equal(p.island("k").querySelectorAll(".r-spin").length, 1);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("an executor waiting for a routing candidate says so, from when; one waiting for a slot says its place (YN-57)", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.pill("c") !== null, "c's pill");
    assert.equal(p.pill("c"), `From ${hhmm(CANDIDATE_AT)}`, "not its place in the slot queue");
    assert.deepEqual(p.state("c"), ["idle", "Work c"]);
    const c = await readTip(p.w, p.row("c").querySelector(".agent-select"));
    assert.match(c[1], new RegExp(`^From ${hhmm(CANDIDATE_AT)} for \\S+$`), "the pill and since when");
    assert.equal(c[2], "Waits for a routing candidate; starts once one's conditions hold");
    assert.ok(c.includes(`Route: waiting for a candidate · from ${hhmm(CANDIDATE_AT)}`), c.join(" | "));
    // Waiting for a slot: its place, as before.
    assert.equal(p.pill("q"), "Queued · 2 in line");
    const q = await readTip(p.w, p.row("q").querySelector(".agent-select"));
    assert.equal(q[2], "Waits for an executor slot; starts in turn");
    assert.ok(!q.some((line) => line.startsWith("Route:")), "no route said where Core gave none");
    // Its description says the same as its pill: not a place in the slot queue.
    assert.match(p.row("c").querySelector(".agent-select").getAttribute("aria-description") ?? "", /Queued · waiting for a routing candidate/);
    assert.match(p.row("q").querySelector(".agent-select").getAttribute("aria-description") ?? "", /Queued · 2 in line/);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("the row's card says the template and what routing gave it, a key by its id and an account by number and fingerprint (YN-57)", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.pill("v") === "Lead's turn", "the rows");
    const card = (id) => readTip(p.w, p.row(id).querySelector(".agent-select"));
    const k = await card("k");
    assert.ok(k.includes("Template: Design first"), k.join(" | "));
    // YN-70: the kind of work it was dispatched for, and whose, after the route.
    const kRoute = "Route: OpenCode · deepseek-flash · API key deepseek-main · fast work (template)";
    assert.ok(k.includes(kRoute), k.join(" | "));
    assert.ok(k.indexOf("YN-k · Design first · Core host") < k.indexOf("Template: Design first")
      && k.indexOf("Template: Design first") < k.indexOf(kRoute), "under its name and machine");
    const v = await card("v");
    assert.ok(v.includes("Route: Claude Code · opus · claude-swap #2 · 0f1e2d3c · strong work (lead)"), v.join(" | "));
    const g = await card("g");
    assert.ok(g.includes("Template: none") && g.includes("Not routed at its dispatch"), g.join(" | "));
    assert.ok(g.includes("Agent g · Core host"), g.join(" | "));
    for (const lines of [k, v, g]) assert.doesNotMatch(lines.join("\n"), /@|sk-/, "never an email or a key");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

// YN-300: an archived executor's row as Core's slim list gives it (slim-row.mjs): its route chosen, its credential left
// out. Its full row says the account; the slim one only what it runs, and never the host's login in its place.
const ROUTED = { kind: "chosen", candidate: "c-cx", harness: "codex", model: "openai/gpt-demo", effort: "high", tier: "fast", tierSource: "template" };
const archivedRouted = (id, route) => executor(id, `YN-${id} · Design first`, "archived", { closedAt: at(30), releasedAt: at(30), releasedBy: "user" },
  { dispatchedAt: at(120), since: at(30), route, tempDir: { path: "/synthetic/tmp/x" } });
const archivedFull = archivedRouted("h", { ...ROUTED, credential: { kind: "codexHome", id: "home-2" } });
const archivedSlim = slimRow(archivedRouted("i", { ...ROUTED, credential: { kind: "codexHome", id: "home-2" } }));
const SLIM_ROUTE = "Route: Codex · gpt-demo · high · fast work (template)";
const recovered = (p) => !!p.doc.querySelector(".app-recovery");
const accountSaid = /this host's login|主机的登录|claude-swap|API key|Codex account|Codex 账号|@/;
/**
 * A row's card opened as `how` opens it (focus: the keyboard; hover: a mouse
 * resting on the row), its lines read and the card closed again. First, that
 * the page is still drawn: a card that can't be drawn takes the whole page to
 * its recovery screen.
 */
async function cardBy(p, id, how = "focus") {
  const link = p.row(id)?.querySelector(".agent-select");
  assert.ok(link, `${id}: its row is listed`);
  if (how === "focus") {
    p.doc.dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    link.focus();
  } else link.dispatchEvent(new p.w.PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
  await waitFor(() => shownTip(p.w) || recovered(p), `${id}: its card opens at a ${how}, or the page fails`, 3);
  assert.equal(recovered(p), false, `${id}: the page stays at a ${how} on its row, not its recovery screen`);
  if (how === "hover") return hoverTip(p.w, link);
  const lines = tipLines(shownTip(p.w));
  await closeTip(p.w, link);
  return lines;
}
const routeOf = (lines) => lines.filter((line) => line.startsWith("Route:") || line.startsWith("路由：") || /^Not routed|^未经路由|^派发时没有经过路由/.test(line));

test("an archived executor's full row: its card says its route with its account (YN-300, the control)", async () => {
  const p = await mount({ extra: [archivedFull] });
  try {
    await waitFor(() => p.row("h"), "the archived executor, in the open fold");
    const lines = await cardBy(p, "h");
    assert.deepEqual(routeOf(lines), ["Route: Codex · gpt-demo · high · Codex account home-2 · fast work (template)"], lines.join(" | "));
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("an archived executor's slim row, its account left out, opens its card at a keyboard focus and at a hover: what it runs, no account, the page kept (YN-300)", async () => {
  const p = await mount({ extra: [archivedSlim] });
  try {
    await waitFor(() => p.row("i"), "the archived executor's slim row, in the open fold");
    const reads = () => p.calls.filter((c) => c.url.includes("/api/agents/i")).length;
    for (const how of ["focus", "hover"]) {
      const lines = await cardBy(p, "i", how);
      assert.deepEqual(routeOf(lines), [SLIM_ROUTE], `${how}: ${lines.join(" | ")}`);
      assert.doesNotMatch(lines.join("\n"), accountSaid, `${how}: no account it doesn't have, and never the host's login`);
      assert.ok(lines.includes("Template: Design first") && lines.includes("Dispatched by you"), `${how}: the rest as before: ${lines.join(" | ")}`);
    }
    assert.equal(reads(), 0, "its card reads nothing: no full row, no account");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

// What Core's route says, whole or not (YN-300): each row's card, and the route line it says (none: no line).
const routes = [
  // The four credentials as Core gives them, a claude-swap account's number unknown too.
  ["d1", { ...ROUTED, credential: { kind: "login" } }, "Route: Codex · gpt-demo · high · this host's login · fast work (template)"],
  ["d2", { ...ROUTED, harness: "claude", model: "opus", credential: { kind: "pool", account: { fingerprint: "0f1e2d3c4b5a6978", number: null } } },
    "Route: Claude Code · opus · high · claude-swap · 0f1e2d3c · fast work (template)"],
  ["d3", { ...ROUTED, credential: { kind: "codexHome", id: "home-2" } }, "Route: Codex · gpt-demo · high · Codex account home-2 · fast work (template)"],
  ["d4", { ...ROUTED, harness: "opencode", credential: { kind: "apiKey", keyId: "deepseek-main" } }, "Route: OpenCode · gpt-demo · high · API key deepseek-main · fast work (template)"],
  // Its credential missing, null, of a kind this page doesn't know, or without what names it: what it runs, no account.
  ...[null, {}, "login", { kind: "oauth", id: "acct-9" }, { kind: "apiKey" }, { kind: "apiKey", keyId: 7 }, { kind: "codexHome", id: "" }, { kind: "pool" },
    { kind: "pool", account: null }, { kind: "pool", account: { number: 2 } }, { kind: "pool", account: { fingerprint: 42, number: 1 } },
    { kind: "pool", account: { fingerprint: "someone@example.com", number: 3 } }]
    .map((credential, n) => [`c${n}`, { ...ROUTED, credential }, SLIM_ROUTE]),
  // A claude-swap account whose number isn't one: by its fingerprint alone.
  ["p1", { ...ROUTED, harness: "claude", model: "opus", credential: { kind: "pool", account: { fingerprint: "0f1e2d3c4b5a6978", number: "2" } } },
    "Route: Claude Code · opus · high · claude-swap · 0f1e2d3c · fast work (template)"],
  // What it runs, as far as Core knew it: no harness (its Agent's record gone), a model that isn't a name.
  ["m1", { kind: "chosen", candidate: "c-x", harness: null, model: "", credential: { kind: "login" } }, "Route: this host's login"],
  ["m2", { kind: "chosen", candidate: "c-x", harness: "claude", model: 7, credential: null }, "Route: Claude Code"],
  // Not routed without why; waiting with a time that isn't one; a kind this page doesn't know; a route that isn't one.
  ["u1", { kind: "unrouted", tier: "fast", tierSource: "lead" }, "Not routed · fast work (lead)"],
  // A reason or a harness named as what every object has, without a tier: said as any other value it doesn't know.
  ["u2", { kind: "unrouted", why: "__proto__" }, "Not routed: __proto__"],
  ["u3", { kind: "unrouted", why: "constructor" }, "Not routed: constructor"],
  ["h1", { kind: "chosen", candidate: "c-x", harness: "constructor", model: "gpt-demo", credential: { kind: "login" } }, "Route: constructor · gpt-demo · this host's login"],
  ["h2", { kind: "chosen", candidate: "c-x", harness: "__proto__", model: "gpt-demo" }, "Route: __proto__ · gpt-demo"],
  ["w1", { kind: "waiting", earliest: 12345 }, "Route: waiting for a candidate"],
  ["k1", { kind: "split", harness: "codex", model: "gpt-demo", credential: { kind: "login" } }, null],
  ["k2", "chosen", null],
];

test("a route Core could not describe whole, or of a kind this page doesn't know, never breaks the card nor says an account it doesn't have (YN-300)", async () => {
  const rows = routes.map(([id, route]) => executor(id, `Agent ${id}`, "running", {}, { route }));
  const p = await mount({ extra: rows });
  try {
    await waitFor(() => routes.every(([id]) => p.row(id)), "every row");
    for (const [id, , said] of routes) {
      const lines = await cardBy(p, id);
      assert.deepEqual(routeOf(lines), said ? [said] : [], `${id}: ${lines.join(" | ")}`);
      if (!said?.includes("this host's login")) assert.doesNotMatch(lines.join("\n"), /this host's login/, `${id}: never the host's login in an account's place`);
      assert.doesNotMatch(lines.join("\n"), /@/, `${id}: never an email`);
    }
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("in Chinese the slim row's card says what it runs, without an account (YN-300)", async () => {
  const p = await mount({ extra: [archivedSlim, executor("u1", "Agent u1", "running", {}, { route: { kind: "unrouted" } }),
    executor("u2", "Agent u2", "running", {}, { route: { kind: "unrouted", why: "__proto__" } }),
    executor("h1", "Agent h1", "running", {}, { route: { kind: "chosen", candidate: "c-x", harness: "constructor", model: "gpt-demo", credential: { kind: "login" } } })],
    storage: { "yuzuno.language": JSON.stringify({ language: "zh-Hans" }) } });
  try {
    await waitFor(() => p.row("i") && p.row("u1") && p.row("u2") && p.row("h1"), "the rows");
    const lines = await cardBy(p, "i");
    assert.deepEqual(routeOf(lines), ["路由：Codex · gpt-demo · high · 快活（模板）"], lines.join(" | "));
    assert.doesNotMatch(lines.join("\n"), accountSaid);
    assert.deepEqual(routeOf(await cardBy(p, "u1")), ["未经路由"]);
    assert.deepEqual(routeOf(await cardBy(p, "u2")), ["未经路由：__proto__"]);
    assert.deepEqual(routeOf(await cardBy(p, "h1")), ["路由：constructor · gpt-demo · 主机的登录"]);
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("only a lead shows updates unread, as a dot without a count", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.island("l")?.dataset.dot === "true", "the lead's dot");
    assert.equal(!!p.island("l").querySelector(".island-dot"), true);
    assert.equal(p.island("u").dataset.dot, undefined, "another Agent with updates unread: no dot");
    assert.equal(p.doc.querySelectorAll(".agent-list .island-notch").length, 0, "no count anywhere");
    assert.doesNotMatch(p.row("u").textContent, /\d+ unread|未读/);
    assert.equal(p.island("u").tagName, "SPAN", "nowhere of its own: no button");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("a click on the row opens the conversation; a click on the ring goes to its state's place; no row has a \"…\"", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.form("w") === "row" && p.pill("v") === "Lead's turn", "the rows");
    const reads = (id) => p.calls.filter((c) => c.url.endsWith(`/api/agents/${id}`)).length;
    const tasks = [];
    p.w.addEventListener("yuzuno:open-task-review", (event) => tasks.push(event.detail.taskId));
    const before = reads("w");
    p.row("w").querySelector(".agent-select").click();
    await waitFor(() => reads("w") > before, "w's conversation opens");
    assert.equal(p.form("w"), "row");
    // The open row has no "…", nor does any other.
    assert.equal(p.doc.querySelectorAll(".agent-list .agent-row-menu, .agent-list .agent-actions-button").length, 0);
    assert.equal(p.doc.querySelector('.agent-list [aria-label^="Actions for"]'), null);
    // Needs you: Home, at its item in Needs you.
    for (const [id, key] of [["w", "approval:q1"], ["s", "approval:q2"]]) {
      p.island(id).click();
      await waitFor(() => p.doc.activeElement?.dataset?.needsYou === key, `${id}'s ring goes to its item in Home's Needs you`);
    }
    // Each executor's ring: its task, never the conversation.
    const opened = Object.fromEntries(["v", "k", "a", "q", "g"].map((id) => [id, reads(id)]));
    for (const [id, label] of [["v", "Agent v · See its result"], ["k", "YN-k · Design first · Open task YN-k"], ["a", "YN-a · Design first · Open task YN-a"],
      ["q", "YN-q · Design first · See its place in the queue"], ["g", "Agent g · Open task YN-g"]]) {
      assert.equal(p.island(id).getAttribute("aria-label"), label);
      p.island(id).click();
      await waitFor(() => tasks.at(-1) === `YN-${id}`, `${id}'s ring opens its task`);
      assert.equal(reads(id), opened[id], `${id}'s ring never opened the conversation`);
    }
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("in Chinese the row reads in Chinese", async () => {
  const p = await mount({ storage: { "yuzuno.language": JSON.stringify({ language: "zh-Hans" }) } });
  try {
    await waitFor(() => p.pill("v") === "等负责人" && p.clock("w") === "12分", "the pill and the wait");
    assert.deepEqual(p.state("w"), ["waiting", "Export settings"]);
    assert.equal(p.meta("w"), "Approve the design note · 12分");
    assert.equal(p.pill("q"), "排队 · 第 2 位");
    // At rest, its Turn ended (YN-92).
    assert.deepEqual([p.pill("b"), p.pill("r")], ["等下一轮", "已交结果"]);
    assert.equal(p.meta("k"), "Slice 2: evidence Job · 1时5分");
    assert.equal(p.meta("a"), "共 1时30分");
    assert.equal(p.island("w").getAttribute("aria-label"), "YN-w · Design first · 去 Home 回答提问");
    assert.equal(p.island("v").getAttribute("aria-label"), "Agent v · 看结果");
    // The card in Chinese (YN-44): the pill, what it means, the PR and who dispatched it.
    const v = await readTip(p.w, p.row("v").querySelector(".agent-select"));
    assert.equal(v[0], "Work v");
    assert.match(v[1], /^等负责人 已用 /);
    assert.ok(v.includes("已交付，接下来由负责人审查"), v.join(" | "));
    assert.ok(v.some((line) => /^PR #688 · .+ · 由你派发$/.test(line)), v.join(" | "));
    const q = await readTip(p.w, p.row("q").querySelector(".agent-select"));
    assert.match(q[1], /^排队 · 第 2 位 已用 \S+$/, "the pill and since when");
    assert.equal(q[2], "在等执行者槽位，按顺序启动");
    // Waiting for a routing candidate (YN-57), and what routing gave one.
    assert.equal(p.pill("c"), `等候选 · ${hhmm(CANDIDATE_AT)} 起`);
    const k = await readTip(p.w, p.row("k").querySelector(".agent-select"));
    assert.ok(k.includes("模板：Design first") && k.includes("路由：OpenCode · deepseek-flash · API key deepseek-main · 快活（模板）"), k.join(" | "));
    const g = await readTip(p.w, p.row("g").querySelector(".agent-select"));
    assert.ok(g.includes("模板：无") && g.includes("派发时没有经过路由"), g.join(" | "));
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("the row's card says in full what the row shortens: a lead's updates unread, a state that stays and what it means, the PR, the time on the task", async () => {
  const p = await mount();
  try {
    await waitFor(() => p.pill("v") === "Lead's turn" && p.clock("w") === "12m", "the pill and the wait");
    const card = (id) => readTip(p.w, p.row(id).querySelector(".agent-select"));
    assert.deepEqual(await card("l"), ["Dev Lead Lead", "Idle", "Updates unread", "Lead of this Project · Core host"],
      "a lead: its badge, updates unread without a count");
    const v = await card("v");
    assert.equal(v[0], "Work v");
    assert.match(v[1], /^Lead's turn for \d+m$/, "the pill in place of an idle ring's word, and since when");
    assert.ok(v.includes("Handed in; the lead reviews it next"), v.join(" | "));
    assert.ok(v.some((line) => /^PR #688 · .+ · Dispatched by you$/.test(line)), v.join(" | "));
    const k = await card("k");
    assert.deepEqual(k.slice(0, 3), ["Keep selection", "Working on its task for 1h5m", "Slice 2: evidence Job"]);
    assert.ok(k.includes("YN-k · Keep the selection after a refresh"), k.join(" | "));
    assert.ok(k.includes("YN-k · Design first · Core host"), k.join(" | "));
    for (const lines of [v, k]) assert.doesNotMatch(lines.join("\n"), /Open |See |Click|Ring:|Row:/, "nothing about where a click goes");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

// R-57 (YN-242, design v2, option A): an executor's task key, small, at its
// name's right; from its lifecycle's task, never from its own name.
const keyed = [
  // Named for another key than its task's now.
  executor("m", "YN-999 · Design first", "running", {}, { task: { id: "YN-240", title: "Request card body and talk", shortName: "请求卡正文与对话" } }),
  executor("t", "Agent t", "running", {}, { task: { id: "T-87", title: "Tidy up without a project" } }),
  executor("n", "Agent n", "running", {}, { task: { id: "NEXTGEN-10234", title: "Migrate old data and check counts", shortName: "迁移旧数据并核对计数" } }),
  // Its name begins with its key; names it elsewhere; a longer number; nothing but the key.
  executor("x", "Agent x", "running", {}, { task: { id: "YN-88", title: "Fix the login return", shortName: "[YN-88] Fix login" } }),
  executor("y", "Agent y", "running", {}, { task: { id: "YN-88", title: "Follow up YN-88 regression" } }),
  executor("z", "Agent z", "running", {}, { task: { id: "YN-88", title: "YN-880 cleanup" } }),
  executor("o", "Agent o", "running", {}, { task: { id: "YN-88", title: "Only the key", shortName: "YN-88" } }),
  // Its task not read: its own name, no key.
  executor("e", "YN-198 · Design", "running", {}, { task: null }),
];

test("an executor's task key is small at its name's right, from its task, said once; a standing Agent has none (R-57)", async () => {
  const p = await mount({ extra: keyed });
  try {
    await waitFor(() => p.row("e") && p.row("m"), "the keyed rows");
    const line = (id) => p.row(id).querySelector(":scope > .agent-row-top > .agent-task-line");
    // The key is the name's next sibling in line one, inside the row's link.
    for (const id of ["k", "w", "m"]) {
      const name = line(id).querySelector(":scope > .agent-line-one.agent-task-name");
      assert.equal(name.nextElementSibling?.className, "agent-task-key", `${id}: the key right after its name`);
      assert.equal(line(id).children.length, 2, `${id}: its name and key only`);
      assert.equal(p.row(id).querySelector(".agent-task-key").closest("button")?.classList.contains("agent-select"), true, `${id}: in the row's link`);
    }
    assert.deepEqual([p.state("k")[1], p.key("k"), p.label("k")], ["Keep selection", "YN-k", "Open Keep selection, YN-k"]);
    // Its key is its task's now, not the one in its own name.
    assert.deepEqual([p.state("m")[1], p.key("m"), p.label("m")], ["请求卡正文与对话", "YN-240", "Open 请求卡正文与对话, YN-240"]);
    assert.doesNotMatch(p.row("m").textContent, /YN-999/);
    // T-<n> and a long key, whole.
    assert.deepEqual([p.state("t")[1], p.key("t")], ["Tidy up without a project", "T-87"]);
    assert.deepEqual([p.state("n")[1], p.key("n")], ["迁移旧数据并核对计数", "NEXTGEN-10234"]);
    // Its name begins with its key: shown without it, the key at its right.
    assert.deepEqual([p.state("x")[1], p.key("x"), p.label("x")], ["Fix login", "YN-88", "Open Fix login, YN-88"]);
    // Named elsewhere: its name as it is, the key not said again.
    assert.deepEqual([p.state("y")[1], p.key("y"), p.label("y")], ["Follow up YN-88 regression", null, "Open Follow up YN-88 regression"]);
    assert.deepEqual([p.state("z")[1], p.key("z")], ["YN-880 cleanup", "YN-88"], "YN-880 is another key");
    assert.deepEqual([p.state("o")[1], p.key("o"), p.label("o")], ["YN-88", null, "Open YN-88"]);
    // Its task not read: its own name, no key and no room kept for one.
    assert.deepEqual([p.state("e")[1], p.key("e"), p.label("e")], ["YN-198 · Design", null, "Open YN-198 · Design"]);
    assert.equal(line("e").children.length, 1);
    // A standing Agent: its name, no key, its link as before.
    for (const [id, name] of [["l", "Dev Lead"], ["s", "Agent s"], ["u", "Agent u"]]) {
      assert.equal(p.row(id).querySelector(".agent-task-key, .agent-task-line"), null, `${id}: no key`);
      assert.equal(p.label(id), `Open ${name}`);
    }
    // No stop of its own: the key is no link and takes no focus.
    assert.equal(p.doc.querySelectorAll(".agent-list .agent-task-key[tabindex], .agent-list a .agent-task-key, .agent-list .agent-task-key a").length, 0);
    assert.equal(p.doc.querySelectorAll(".agent-list .agent-task-key[aria-label], .agent-list .agent-task-key[role]").length, 0);
    // The row's card keeps its key and title as before.
    const m = await readTip(p.w, p.row("m").querySelector(".agent-select"));
    assert.ok(m.includes("YN-240 · Request card body and talk"), m.join(" | "));
    // A click on the key opens the conversation, as the row does.
    const reads = () => p.calls.filter((c) => c.url.endsWith("/api/agents/m")).length;
    const before = reads();
    p.row("m").querySelector(".agent-task-key").click();
    await waitFor(() => reads() > before, "m's conversation opens");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});

test("in Chinese the row's link names its task and key in Chinese (R-57)", async () => {
  const p = await mount({ extra: keyed, storage: { "yuzuno.language": JSON.stringify({ language: "zh-Hans" }) } });
  try {
    await waitFor(() => p.label("m") === "打开 请求卡正文与对话，YN-240", "m's link in Chinese");
    assert.equal(p.label("x"), "打开 Fix login，YN-88");
    assert.equal(p.label("e"), "打开 YN-198 · Design");
    assert.equal(p.label("l"), "打开 Dev Lead");
    assert.deepEqual(p.errors, []);
  } finally {
    p.close();
  }
});
