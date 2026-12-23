import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { PRICES, WEATHER, chainSpec, priceSpec, unknownSpec, usageSpec, weatherSpec, widgetCore } from "./widget-core-fake.mjs";

// Home's background widgets (YN-296, design §9, 10, 12–15): the real Home and
// Settings → Home widgets, with a stand-in Core answering the widget routes as
// core/src/widgets/routes.rs does. A draft is tried once and enabled as
// offered, exactly; a key set again resumes nothing; a usage widget is enabled
// as one group of accounts; refresh, pause, resume and delete say what
// happened; an old Core leaves Home as it was; no key reaches the page, its
// storage or another request; the page reads no source and writes no Brief.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "home-widgets-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {Home} from ${JSON.stringify(path.join(root, "src/home/Home.tsx"))};
import {WidgetSettings} from ${JSON.stringify(path.join(root, "src/WidgetSettings.tsx"))};
import {MessageLinks} from ${JSON.stringify(path.join(root, "src/deep-link.ts"))};
const root=createRoot(document.getElementById('root'));
const links={href:()=>null,open:()=>{},reportHref:()=>null,openReport:()=>{}};
window.renderHome=({revision=0,widgetsRevision=0}={})=>root.render(<MessageLinks.Provider value={links}><Home workspaceId="ws-1"
  revision={revision} refreshRevision={0} jobsRevision={0} widgetsRevision={widgetsRevision} agents={[]} projects={[]} readOnly={false}
  onNavigate={()=>{}} onChanged={()=>{}} onNeedsYou={()=>{}} visit={0} project={null} onOpenProject={()=>{}} onCloseProject={()=>{}}/></MessageLinks.Provider>);
window.renderSettings=()=>root.render(<WidgetSettings />);`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "HomeWidgetsUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const CANARY = "sk-test-CANARY-5f1c0d9e7b2a4c8e";
const CANARY2 = "sk-test-CANARY-second-7a1b2c3d";
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, description, page, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(15);
  }
  if (page) console.log("DEBUG", JSON.stringify({ html: page.document.body.innerHTML.slice(0, 3000), requests: page.requests.slice(-12), errors: page.errors }));
  assert.fail(`Timed out waiting for ${description}`);
}
const words = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

const panel = () => ({
  project: { id: "p1", name: "Code" },
  agents: { working: 0, idle: 0, waiting: 0, error: 0, offline: 0, total: 0 },
  errors: [], pending: [], jobs: [], missing: [], unseen: 0,
  brief: { version: 1, history: [], sections: [] },
});

/** A page of the bundle over `core` (widgetCore), or over an old Core with no widget routes. */
function mount(core, { old = false, language } = {}) {
  const errors = [];
  const requests = [];
  const holds = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  virtualConsole.on("error", (...args) => errors.push(args.map(String).join(" ")));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://widgets.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.HTMLElement.prototype.scrollTo = function () {};
  const reply = (status, body) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return { ok: status < 400, status, text: async () => text, json: async () => JSON.parse(text) };
  };
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const where = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url: where, method, body, raw: init.body ?? "" });
    const api = where.slice(where.indexOf("/api") + 4);
    if (/^\/widget(s|-keys)\b/.test(api)) {
      // An older Core: the page's own HTML, as 404, for a path it has no route for.
      if (old) return reply(404, "<!doctype html><title>Yuzuno</title>");
      const answer = core.handle(method, api, body);
      // A held answer: Core answered as things stood then, and the page hears it only once the test releases it.
      const held = holds.find((h) => !h.taken && h.method === method && where.split("?")[0].endsWith(h.tail));
      if (held) {
        held.taken = true;
        await held.gate;
      }
      return answer ? reply(answer.status, answer.body) : reply(404, "<!doctype html>");
    }
    if (where === "/api/home") return reply(200, { generatedAt: new Date().toISOString(), order: ["p1"], needsYou: [], projects: [panel()] });
    if (where === "/api/brief-refreshes") return reply(200, { limits: { version: 1, minHours: 1, maxActive: 10, pauseAfterFailures: 3, ranges: {} },
      total: { cards: 0, active: 0, weeklyRuns: 0 }, items: [] });
    if (where === "/api/machine-load") return reply(404, { error: "not_found", message: "not_found: none" });
    return reply(200, { repositories: [], links: [] });
  };
  window.eval(bundle);
  const document = window.document;
  const page = {
    window, document, errors, requests,
    card: (id) => document.querySelector(`[data-bg-widget="${id}"]`),
    cards: () => [...document.querySelectorAll("[data-bg-widget]")],
    dialog: () => document.querySelector(".home-bg-review"),
    button: (label, within = document) => [...within.querySelectorAll("button")].find((b) => words(b) === label || b.getAttribute("aria-label") === label),
    widgetRequests: () => requests.filter((r) => /\/api\/widget(s|-keys)\b/.test(r.url)),
    sent: (method, tail) => requests.filter((r) => r.method === method && r.url.endsWith(tail)),
    /** Holds the next answer to `method …tail` until `release()`; `taken` once the page has asked. */
    hold: (method, tail) => {
      const h = { method, tail, taken: false };
      h.gate = new Promise((resolve) => (h.release = resolve));
      holds.push(h);
      return h;
    },
    close: () => {
      for (const h of holds) h.release?.();
      window.close();
    },
  };
  return page;
}
async function openHome(core, options) {
  const page = mount(core, options);
  page.window.renderHome();
  await until(() => page.document.querySelector(".home-layout [data-project-row]"), "Home read", page);
  await tick(60);
  return page;
}
/** Types `value` into the uncontrolled key field inside `within` and saves it. */
async function typeKey(page, within, value) {
  const input = await until(() => within.querySelector('input[type="password"]'), "the key field", page);
  input.value = value;
  input.closest("form").querySelector('button[type="submit"]').click();
}
async function menu(page, card, label) {
  card.querySelector(".home-summary-more button[aria-expanded]").click();
  const item = await until(() => [...card.querySelectorAll(".home-summary-more-list button")].find((b) => words(b) === label), `${label} in More`, page);
  item.click();
}
/** As a user's earlier enable left it: the offer read, enabled as offered. */
function enableNow(core, id, version = 1) {
  const offer = core.handle("GET", `/widgets/${id}/versions/${version}`).body.offer;
  const answer = core.handle("POST", `/widgets/${id}/enable`, { version, hash: offer.hash, targets: offer.targets, account: offer.account });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return core.state.widgets.get(id);
}
const setKey = (core, slot, host, value) => core.handle("PUT", `/widget-keys/${slot}`, { value, host }).body;
const sources = (core) => {
  core.state.sources.set(WEATHER, { json: { current: { temp: 6.5 } } });
  core.state.sources.set(PRICES, { json: { coin: { usd: 101.5 } } });
};
/** Nothing the page sent or kept holds a key, except the one write of it. */
function keyStaysOut(page, ...keys) {
  for (const key of keys) {
    assert.ok(!page.document.documentElement.outerHTML.includes(key), "no key in the page");
    for (let i = 0; i < page.window.localStorage.length; i++) {
      const name = page.window.localStorage.key(i);
      assert.ok(!String(page.window.localStorage.getItem(name)).includes(key), `no key in localStorage ${name}`);
    }
    for (const request of page.requests.filter((r) => r.raw.includes(key))) {
      assert.equal(request.method, "PUT");
      assert.match(request.url, /\/api\/widget-keys\/[a-z0-9-]+$/);
    }
  }
}

test("My widgets shows each background widget as its own Home card, sized by its definition (§12)", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  enableNow(core, "weather");
  core.run(core.state.widgets.get("weather"));
  core.draft("price", priceSpec());
  const page = await openHome(core);
  t.after(page.close);
  const weather = await until(() => page.card("weather"), "the weather card", page);
  const price = page.card("price");
  assert.ok(price, "a draft has its card too");
  assert.equal(weather.closest("[data-widget]").getAttribute("data-widget"), "bg:weather");
  assert.equal(weather.closest("[data-widget]").getAttribute("data-widget-size"), "small");
  assert.equal(price.closest("[data-widget]").getAttribute("data-widget-size"), "small", "a draft is small whatever its definition says");
  assert.match(words(weather), /Widget\s*Every 30 min/);
  assert.match(words(weather.querySelector(".home-bg-data")), /Now\s*6\.5\s*°C/);
  assert.match(words(weather.querySelector(".home-summary-foot")), /Next .*weather\.example\.test/);
  assert.ok(weather.querySelector(".home-bg-refresh"), "an active widget has Refresh now");
  assert.equal(weather.getAttribute("data-state"), "active");
  assert.ok(price.classList.contains("is-draft"));
  assert.match(words(price), /Draft/);
  assert.match(words(price), /Drafted by an Agent, not enabled\. Core sends nothing until you try it once and enable it\./);
  assert.equal(price.querySelector(".home-bg-refresh"), null, "a draft can't be refreshed");
  assert.equal(price.querySelector(".home-bg-data"), null, "a draft shows no data");
  assert.ok(page.button("Review", price));
  // The source's attribution, from the version it runs, read once.
  await until(() => /Weather data: Example Weather \(synthetic\)/.test(words(page.card("weather")?.querySelector(".home-summary-foot"))), "the attribution", page);
  const credit = page.card("weather").querySelector(".home-bg-attribution a");
  assert.equal(credit.getAttribute("href"), "https://weather.example.test/");
  assert.equal(credit.getAttribute("rel"), "noopener noreferrer");
  assert.equal(page.card("price").querySelector(".home-bg-attribution"), null, "a draft credits nothing yet");
  // Home reads the widgets, the key slots and each running version once, and nothing else of them.
  assert.deepEqual([...new Set(page.widgetRequests().map((r) => `${r.method} ${r.url}`))].sort(),
    ["GET /api/widget-keys", "GET /api/widgets", "GET /api/widgets/weather/versions/1"]);
  assert.equal(page.sent("GET", "/api/widgets/weather/versions/1").length, 1);
  assert.deepEqual(page.errors, []);
});

test("a widget's history is drawn as a line under its numbers, from Core's history, not its snapshot (map.rs)", async (t) => {
  // Its reads half an hour apart, as its schedule makes them.
  let clock = Date.now() - 3600_000;
  const core = widgetCore({ clock: () => clock });
  sources(core);
  core.draft("weather", weatherSpec());
  const weather = enableNow(core, "weather");
  core.run(weather);
  clock += 30 * 60_000;
  core.state.sources.set(WEATHER, { json: { current: { temp: 7.04 } } });
  core.run(weather);
  // Core's own snapshot: numbers, the value before as `previous`, and no chart of the history.
  assert.deepEqual(weather.snapshot.body.elements.m.props.items, [{ label: "Now", value: 7, unit: "°C", previous: 6.5 }]);
  assert.equal(weather.snapshot.body.elements.c, undefined);
  assert.deepEqual(weather.history.map((point) => point.value), [6.5, 7.04]);
  setKey(core, "prices-demo", PRICES, CANARY);
  core.draft("price", priceSpec());
  enableNow(core, "price");
  core.run(core.state.widgets.get("price"));
  const page = await openHome(core);
  t.after(page.close);
  // Drawn as a Home card's chart is: in a card frame, named for a screen reader, with no title of its own.
  const chart = await until(() => page.card("weather")?.querySelector("figure.home-bg-line"), "the history's line", page);
  assert.equal(words(chart.querySelector("figcaption")), "Now, as Core read it over time");
  assert.ok(chart.querySelector(".home-card-chart"), "the card chart");
  assert.equal(chart.querySelector(".home-card-chart-title"), null);
  assert.match(words(page.card("weather").querySelector(".home-bg-data .brief-metrics, .home-bg-data")), /Now\s*7\s*°C/);
  await tick(60);
  assert.equal(page.card("price").querySelector("figure.home-bg-line"), null, "one value is no line");
  assert.deepEqual(page.errors, []);
});

test("an older Core without widget routes leaves Home as it was", async (t) => {
  const page = await openHome(widgetCore(), { old: true });
  t.after(page.close);
  await tick(120);
  assert.equal(page.cards().length, 0);
  assert.ok(page.document.querySelector(".home-layout [data-project-row]"), "the projects are there");
  assert.equal(page.document.querySelector(".home-error, .home-read-error"), null);
  assert.ok(!/widget/i.test(words(page.document.querySelector(".home-needs-area"))), "nothing about widgets needs the user");
  assert.deepEqual(page.errors, []);
});

test("a draft is tried once, then enabled with exactly the offer shown; its key is written only (§13)", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("price", priceSpec());
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("price"), "the price draft", page);
  page.button("Review", card).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-facts") && page.dialog(), "the review", page);
  const facts = [...dialog.querySelector(".home-bg-facts").children].map(words).join(" ");
  assert.match(facts, /Reads GET https:\/\/prices\.example\.test\/v3\/simple\?ids=coin/);
  assert.match(facts, /Sends to prices\.example\.test/);
  assert.match(facts, /Headers accept, x-api-key/);
  assert.match(facts, /How often Every 15 min · about 96 reads a day, 2,880 a month/);
  assert.match(facts, /prices-demo → prices\.example\.test · not set/);
  assert.match(words(dialog), /Can't be enabled now: a key it sends isn't set\./);
  assert.ok(page.button("Try once", dialog).disabled, "no trial without an offer");
  assert.ok(page.button("Enable version 1", dialog).disabled);

  await typeKey(page, dialog.querySelector('[data-slot="prices-demo"]'), CANARY);
  await until(() => /Key saved in prices-demo\. Nothing resumed or enabled with it\./.test(words(page.dialog())), "the key saved", page);
  const put = page.sent("PUT", "/api/widget-keys/prices-demo");
  assert.equal(put.length, 1);
  assert.deepEqual(put[0].body, { value: CANARY, host: PRICES });
  await until(() => /prices-demo → prices\.example\.test · set .* · key [0-9a-f]{8}/.test(words(page.dialog())), "the offer read again", page);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled, "still no enable before a trial");
  assert.match(words(page.dialog()), /Try it once first; enable it once you've seen what it shows\./);

  page.button("Try once", page.dialog()).click();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  assert.match(words(page.dialog().querySelector(".home-bg-trial-view")), /Coin\s*101\.5\s*USD/);
  assert.match(words(page.dialog()), /A trial goes to this page only: not stored, never shown to an Agent\./);
  const enable = page.button("Enable version 1", page.dialog());
  await until(() => !enable.disabled, "enable after a good trial", page);
  await until(() => page.document.activeElement === enable, "focus on Enable after a good trial", page);
  const offer = core.handle("GET", "/widgets/price/versions/1").body.offer;
  enable.click();
  await until(() => !page.dialog(), "the review closed", page);
  const sent = page.sent("POST", "/api/widgets/price/enable");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { version: 1, hash: offer.hash, targets: [PRICES], account: offer.account });
  assert.match(offer.account, /^prices-demo@[0-9a-f]+$/);
  await until(() => page.card("price")?.getAttribute("data-state") === "active", "the card on", page);
  assert.match(words(page.card("price")), /“Coin price” is on\. Core reads it in the background on its schedule\./);
  assert.equal(page.sent("POST", "/trial").length, 1, "one trial, asked for by the user");
  keyStaysOut(page, CANARY);
  assert.deepEqual(page.errors, []);
});

test("enable refused because the offer changed after the trial: the review reads it again and asks for a new trial", async (t) => {
  const core = widgetCore();
  sources(core);
  setKey(core, "prices-demo", PRICES, CANARY);
  core.draft("price", priceSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("price"), "the draft", page)).click();
  await until(() => page.button("Try once", page.dialog() ?? page.document) && !page.button("Try once", page.dialog()).disabled, "try once", page);
  page.button("Try once", page.dialog()).click();
  const enable = await until(() => { const b = page.button("Enable version 1", page.dialog()); return b && !b.disabled && b; }, "enable", page);
  // Settings, another window: the key is set again meanwhile.
  setKey(core, "prices-demo", PRICES, CANARY2);
  const reads = page.sent("GET", "/api/widgets/price/versions/1").length;
  enable.click();
  await until(() => /What it would reach or send changed since you looked, so it was read again\./.test(words(page.dialog())), "the re-read notice", page);
  await until(() => page.sent("GET", "/api/widgets/price/versions/1").length > reads, "the version read again", page);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled, "a new trial first");
  assert.equal(page.dialog().querySelector(".home-bg-trial-view"), null, "the old trial is gone");
  assert.equal(core.state.widgets.get("price").state, "draft");
  assert.deepEqual(page.errors, []);
});

test("a key set again resumes nothing: the card says so, and only a new trial and enable read with it (§14)", async (t) => {
  const core = widgetCore();
  sources(core);
  setKey(core, "prices-demo", PRICES, CANARY);
  core.draft("price", priceSpec());
  const widget = enableNow(core, "price");
  core.run(widget);
  const before = widget.enabled.account;
  setKey(core, "prices-demo", PRICES, CANARY2);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("price"), "the card", page);
  assert.match(words(card), /The key in prices-demo changed after you enabled this widget\. It doesn't read with the new key until you enable it again\./);
  assert.equal(widget.enabled.account, before, "Core keeps the grant as it was");
  assert.equal(page.requests.filter((r) => r.method !== "GET").length, 0, "the page resumed and enabled nothing");

  // Paused, it can't be resumed past the key: Core refuses and the card offers to enable it again.
  core.handle("POST", "/widgets/price/pause");
  page.window.renderHome({ widgetsRevision: 1 });
  await until(() => page.card("price")?.getAttribute("data-state") === "paused", "paused", page);
  page.button("Resume", page.card("price")).click();
  await until(() => /Not done: a key it sends changed since you enabled it/.test(words(page.card("price"))), "the refusal", page);
  assert.equal(core.state.widgets.get("price").state, "paused");
  page.button("Review and enable again", page.card("price").querySelector(".home-bg-note")).click();
  await until(() => page.dialog()?.querySelector(".home-bg-facts"), "the review", page);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled, "a trial first, under the new key");
  page.button("Try once", page.dialog()).click();
  const enable = await until(() => { const b = page.button("Enable version 1", page.dialog()); return b && !b.disabled && b; }, "enable", page);
  enable.click();
  await until(() => !page.dialog(), "closed", page);
  const sent = page.sent("POST", "/api/widgets/price/enable").at(-1).body;
  assert.notEqual(sent.account, before);
  assert.equal(sent.account, `prices-demo@${core.state.keys.get("prices-demo").keyVersion}`);
  await until(() => page.card("price")?.getAttribute("data-state") === "active", "on again", page);
  keyStaysOut(page, CANARY, CANARY2);
  assert.deepEqual(page.errors, []);
});

test("a usage widget is enabled for its whole group of accounts, confirmed as one", async (t) => {
  const core = widgetCore();
  core.state.usage = { read: true, left: { claude: 62, codex: 48 }, accounts: [
    { scope: "claude", label: "Claude · account A", account: "claude:fp-a" },
    { scope: "codex", label: "Codex · work", account: "codex:home-1:fp-b" },
  ] };
  core.draft("usage", usageSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("usage"), "the usage draft", page)).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-accounts") && page.dialog(), "the accounts", page);
  assert.match(words(dialog), /The quota reader on this computer: claude, codex\. Nothing is sent over the network\./);
  assert.match(words(dialog), /It shows all 2 accounts below, as one group\. An account added later shows only once you enable it again\./);
  assert.deepEqual([...dialog.querySelectorAll(".home-bg-accounts li")].map(words), ["claude Claude · account A", "codex Codex · work"]);
  page.button("Try once", dialog).click();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  assert.match(words(page.dialog().querySelector(".home-bg-trial-view")), /Claude week left\s*62\s*%/);
  // Core's "Resets 2026-12-30 00:00 UTC", in this reader's clock and zone; never Core's UTC form.
  assert.match(words(page.dialog().querySelector(".home-bg-trial-view")), /Resets Dec (29|30), \d\d:\d\d/);
  assert.doesNotMatch(words(page.dialog()), /UTC/);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled, "not before the group is confirmed");
  page.dialog().querySelector(".home-bg-group input").click();
  const enable = await until(() => { const b = page.button("Enable version 1", page.dialog()); return b && !b.disabled && b; }, "enable", page);
  enable.click();
  await until(() => !page.dialog(), "closed", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/usage/enable")[0].body,
    { version: 1, hash: core.state.widgets.get("usage").versions[0].hash, targets: ["quota:claude", "quota:codex"], account: "claude:fp-a,codex:home-1:fp-b" });
  await until(() => page.card("usage")?.getAttribute("data-state") === "active", "on", page);
  assert.match(words(page.card("usage")), /This computer's quota reader · no network request/);
  assert.deepEqual(page.errors, []);
});

test("a usage trial the reader hasn't read yet says so and waits before another", async (t) => {
  const core = widgetCore();
  core.draft("usage", usageSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("usage"), "the usage draft", page)).click();
  await until(() => page.dialog()?.querySelector(".home-bg-facts"), "the review", page);
  assert.match(words(page.dialog()), /Can't be enabled now: the quota reader hasn't read these accounts yet\./);
  page.button("Try once", page.dialog()).click();
  await until(() => /The quota reader is reading these accounts now\. Try again in a moment\./.test(words(page.dialog())), "reading", page);
  const again = [...page.dialog().querySelectorAll("button")].find((b) => /^Try once · \d+ s$/.test(words(b)));
  assert.ok(again?.disabled, "Try once counts down");
  assert.ok(page.button("Enable version 1", page.dialog()).disabled);
  assert.deepEqual(page.errors, []);
});

// A usage group's confirmation is for the accounts the user saw, exactly (lead comment 15790): two accounts as the
// reader names them, and two others under the same scopes, labels and count.
const ACCOUNTS_A = [
  { scope: "claude", label: "Claude · account A", account: "claude:fp-a" },
  { scope: "codex", label: "Codex · work", account: "codex:home-1:fp-b" },
];
const ACCOUNTS_B = [
  { scope: "claude", label: "Claude · account A", account: "claude:fp-c" },
  { scope: "codex", label: "Codex · work", account: "codex:home-1:fp-d" },
];
const joined = (accounts) => accounts.map((a) => a.account).sort().join(",");
const RECHECK = /The accounts changed after you confirmed them\. Check them again to enable this widget\./;
/** A usage draft's review over a Core whose clock the test moves on (`later`, past a trial's 10 s cooldown). */
async function usageReview(t, accounts) {
  const clock = { now: Date.now() };
  const core = widgetCore({ clock: () => clock.now });
  core.state.usage = { read: true, left: { claude: 62, codex: 48 }, accounts };
  core.draft("usage", usageSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("usage"), "the usage draft", page)).click();
  await until(() => page.dialog()?.querySelector(".home-bg-accounts"), "the accounts", page);
  return { core, page, later: () => (clock.now += 11_000) };
}
const groupBox = (page) => page.dialog()?.querySelector(".home-bg-group input") ?? null;
const enableIn = (page) => page.button("Enable version 1", page.dialog());
const enables = (page) => page.sent("POST", "/api/widgets/usage/enable");
const ready = (page) => { const b = enableIn(page); return b && !b.disabled && b; };
/** Try once, and wait for the trial's answer and the read of the version after it. */
async function tryAndRead(page, id = "usage") {
  const trials = page.sent("POST", "/trial").length;
  const reads = page.sent("GET", `/api/widgets/${id}/versions/1`).length;
  (await until(() => { const b = page.button("Try once", page.dialog()); return b && !b.disabled && b; }, "Try once", page)).click();
  await until(() => page.sent("POST", "/trial").length > trials && page.sent("GET", `/api/widgets/${id}/versions/1`).length > reads
    && !page.dialog().querySelector(".home-bg-trial .spin"), "the trial and the read after it", page);
  await tick(80);
}

test("a group confirmed before its trial stands for those accounts only: others under the same names and count are confirmed again", async (t) => {
  const { core, page } = await usageReview(t, ACCOUNTS_A);
  groupBox(page).click();
  assert.ok(groupBox(page).checked);
  // The reader has other accounts now, under the same scopes and labels (signed in again elsewhere).
  core.state.usage.accounts = ACCOUNTS_B;
  await tryAndRead(page);
  assert.match(words(page.dialog().querySelector(".home-bg-trial-view")), /Claude week left\s*62\s*%/);
  enableIn(page).click();
  await tick(60);
  assert.deepEqual(enables(page).map((r) => r.body.account), [], "no enable before the group shown now is confirmed");
  assert.ok(enableIn(page).disabled);
  assert.equal(groupBox(page).checked, false, "the confirmation of the accounts before is gone");
  assert.match(words(page.dialog()), RECHECK);
  assert.doesNotMatch(words(page.dialog()), /fp-|home-1/, "no account's own name is shown");
  groupBox(page).click();
  assert.doesNotMatch(words(page.dialog()), RECHECK);
  const enable = await until(() => ready(page), "enable once confirmed", page);
  enable.click();
  enable.click();
  await until(() => !page.dialog(), "closed", page);
  assert.deepEqual(enables(page).map((r) => r.body), [{ version: 1, hash: core.state.widgets.get("usage").versions[0].hash,
    targets: ["quota:claude", "quota:codex"], account: joined(ACCOUNTS_B) }], "one enable, of the group confirmed");
  assert.deepEqual(page.errors, []);
});

for (const [change, next] of [
  ["added", [...ACCOUNTS_A, { scope: "claude", label: "Claude · account C", account: "claude:fp-e" }]],
  ["removed", ACCOUNTS_A.slice(0, 1)],
]) {
  test(`an account ${change} after the group was confirmed and tried: confirmed again, then enabled as it is now`, async (t) => {
    const { core, page, later } = await usageReview(t, ACCOUNTS_A);
    await tryAndRead(page);
    groupBox(page).click();
    await until(() => ready(page), "enable", page);
    core.state.usage.accounts = next;
    later();
    await tryAndRead(page);
    enableIn(page).click();
    await tick(60);
    assert.equal(enables(page).length, 0, "no enable before the changed group is confirmed");
    assert.equal(groupBox(page).checked, false);
    assert.deepEqual([...page.dialog().querySelectorAll(".home-bg-accounts li")].map(words), next.map((a) => `${a.scope} ${a.label}`));
    assert.match(words(page.dialog()), RECHECK);
    groupBox(page).click();
    (await until(() => ready(page), "enable once confirmed", page)).click();
    await until(() => !page.dialog(), "closed", page);
    assert.deepEqual(enables(page).map((r) => r.body.account), [joined(next)]);
    assert.deepEqual(page.errors, []);
  });
}

test("accounts gone a while and back: the confirmation made before they were gone counts no more", async (t) => {
  const { core, page, later } = await usageReview(t, ACCOUNTS_A);
  groupBox(page).click();
  await tryAndRead(page);
  await until(() => ready(page), "enable", page);
  core.state.usage.accounts = [];
  later();
  await tryAndRead(page);
  assert.match(words(page.dialog()), /Can't be enabled now: /);
  assert.equal(groupBox(page), null, "no group to confirm");
  assert.ok(enableIn(page).disabled);
  core.state.usage.accounts = ACCOUNTS_A;
  later();
  await tryAndRead(page);
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  enableIn(page).click();
  await tick(60);
  assert.equal(enables(page).length, 0, "no enable on a confirmation made before the accounts were gone");
  assert.equal(groupBox(page).checked, false);
  assert.match(words(page.dialog()), RECHECK);
  groupBox(page).click();
  (await until(() => ready(page), "enable once confirmed", page)).click();
  await until(() => !page.dialog(), "closed", page);
  assert.deepEqual(enables(page).map((r) => r.body.account), [joined(ACCOUNTS_A)]);
  assert.deepEqual(page.errors, []);
});

test("the same accounts read again keep the group confirmed, a trial in the cooldown keeps the one before, and Enable sends once", async (t) => {
  const { core, page, later } = await usageReview(t, ACCOUNTS_A);
  groupBox(page).click();
  await tryAndRead(page);
  await until(() => ready(page), "enable without confirming again", page);
  assert.ok(groupBox(page).checked);
  // Within the cooldown: refused, and the trial before stands for the same group.
  page.button("Try once", page.dialog()).click();
  await until(() => /it was just tried\. Try again in \d+ s\./.test(words(page.dialog())), "the cooldown", page);
  assert.ok(page.dialog().querySelector(".home-bg-trial-view"));
  assert.ok(ready(page), "still enables the same group");
  later();
  await until(() => page.button("Try once", page.dialog()) && !page.button("Try once", page.dialog()).disabled, "the wait over", page, 15_000);
  await tryAndRead(page);
  assert.ok(groupBox(page).checked, "a later trial of the same accounts keeps it");
  assert.doesNotMatch(words(page.dialog()), RECHECK);
  const enable = await until(() => ready(page), "enable", page);
  enable.click();
  enable.click();
  enable.click();
  await until(() => !page.dialog(), "closed", page);
  assert.deepEqual(enables(page).map((r) => r.body.account), [joined(ACCOUNTS_A)]);
  assert.equal(core.state.widgets.get("usage").state, "active");
  assert.deepEqual(page.errors, []);
});

test("while a trial or the read after it is under way Enable sends nothing, a late trial counts for what it read, and enabling holds the trial", async (t) => {
  const { core, page, later } = await usageReview(t, ACCOUNTS_A);
  groupBox(page).click();
  await tryAndRead(page);
  await until(() => ready(page), "enable after a good trial", page);
  // A second trial, answered under A but heard late, the accounts changing meanwhile.
  later();
  const trial = page.hold("POST", "/api/widgets/usage/versions/1/trial");
  const enable = enableIn(page);
  page.button("Try once", page.dialog()).click();
  // Clicked at once, before the page has drawn the trial under way.
  for (let i = 0; i < 3; i++) enable.click();
  await until(() => trial.taken, "the trial asked", page);
  await tick(40);
  assert.equal(enables(page).length, 0, "no enable as the trial starts");
  for (let i = 0; i < 3; i++) enable.click();
  await tick(40);
  assert.equal(enables(page).length, 0, "no enable while a trial is under way");
  assert.equal(page.sent("POST", "/trial").length, 2);
  core.state.usage.accounts = ACCOUNTS_B;
  const read = page.hold("GET", "/api/widgets/usage/versions/1");
  trial.release();
  await until(() => read.taken, "the read after the trial", page);
  await tick(40);
  for (let i = 0; i < 3; i++) enableIn(page).click();
  await tick(40);
  assert.equal(enables(page).length, 0, "no enable while the version is read again");
  read.release();
  await until(() => RECHECK.test(words(page.dialog())), "the group to confirm again", page);
  assert.equal(page.dialog().querySelector(".home-bg-trial-view"), null, "the trial of the accounts before is not shown as this group's");
  assert.match(words(page.dialog()), /What it reads changed after this trial\. Try it once more to see what it shows now\./);
  groupBox(page).click();
  await tick(40);
  assert.ok(enableIn(page).disabled, "a trial of the group shown now first");
  later();
  await tryAndRead(page);
  const confirmed = await until(() => ready(page), "enable", page);
  const enabling = page.hold("POST", "/api/widgets/usage/enable");
  const trials = page.sent("POST", "/trial").length;
  confirmed.click();
  page.button("Try once", page.dialog()).click();
  confirmed.click();
  await until(() => enabling.taken, "the enable asked", page);
  await tick(40);
  page.button("Try once", page.dialog()).click();
  await tick(40);
  assert.equal(page.sent("POST", "/trial").length, trials, "no trial while enabling");
  assert.ok(page.button("Try once", page.dialog()).disabled);
  enabling.release();
  await until(() => !page.dialog(), "closed", page);
  assert.deepEqual(enables(page).map((r) => r.body.account), [joined(ACCOUNTS_B)], "one enable, of the group confirmed");
  assert.deepEqual(page.errors, []);
});

test("a key set again while its trial is under way: once the version reads again the trial counts no more, and Enable waits for a new one", async (t) => {
  const clock = { now: Date.now() };
  const core = widgetCore({ clock: () => clock.now });
  sources(core);
  setKey(core, "prices-demo", PRICES, CANARY);
  core.draft("price", priceSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("price"), "the draft", page)).click();
  await until(() => page.button("Try once", page.dialog() ?? page.document) && !page.button("Try once", page.dialog()).disabled, "try once", page);
  const trial = page.hold("POST", "/api/widgets/price/versions/1/trial");
  page.button("Try once", page.dialog()).click();
  page.button("Enable version 1", page.dialog()).click();
  await until(() => trial.taken, "the trial asked", page);
  // Settings, another window: the key is set again before the trial is heard.
  setKey(core, "prices-demo", PRICES, CANARY2);
  trial.release();
  await until(() => /What it reads changed after this trial\. Try it once more to see what it shows now\./.test(words(page.dialog())), "the trial set aside", page);
  page.button("Enable version 1", page.dialog()).click();
  await tick(60);
  assert.equal(page.sent("POST", "/api/widgets/price/enable").length, 0, "no enable on a trial made with the key before");
  clock.now += 11_000;
  await tryAndRead(page, "price");
  (await until(() => { const b = page.button("Enable version 1", page.dialog()); return b && !b.disabled && b; }, "enable", page)).click();
  await until(() => !page.dialog(), "closed", page);
  const sent = page.sent("POST", "/api/widgets/price/enable");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.account, `prices-demo@${core.state.keys.get("prices-demo").keyVersion}`);
  keyStaysOut(page, CANARY, CANARY2);
  assert.deepEqual(page.errors, []);
});

test("a source's wait holds the next trial back until then, and says when", async (t) => {
  const core = widgetCore();
  core.state.sources.set(WEATHER, { fail: "rate_limited_429", retryAfter: 90 });
  core.draft("weather", weatherSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("weather"), "the draft", page)).click();
  await until(() => page.button("Try once", page.dialog() ?? page.document) && !page.button("Try once", page.dialog()).disabled, "try once", page);
  page.button("Try once", page.dialog()).click();
  await until(() => /The trial didn't read: the source is limiting reads \(HTTP 429\)\. Its source asked to wait until /.test(words(page.dialog())), "the failure", page);
  const held = await until(() => [...page.dialog().querySelectorAll("button")].find((b) => /^Try once · \d+ s$/.test(words(b))), "the countdown", page);
  assert.ok(held.disabled, "no trial before the source's wait");
  assert.ok(Number(words(held).match(/(\d+) s/)[1]) > 60, "until the time the source asked for");
  assert.ok(page.button("Enable version 1", page.dialog()).disabled);
  assert.equal(page.sent("POST", "/trial").length, 1);
  assert.deepEqual(page.errors, []);
});

test("a second trial within the cooldown is refused with when to try again, and the good trial before it stands", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("weather"), "the draft", page)).click();
  await until(() => page.button("Try once", page.dialog() ?? page.document) && !page.button("Try once", page.dialog()).disabled, "try once", page);
  page.button("Try once", page.dialog()).click();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  await until(() => !page.button("Enable version 1", page.dialog()).disabled, "enable", page);
  page.button("Try once", page.dialog()).click();
  await until(() => /it was just tried\. Try again in \d+ s\./.test(words(page.dialog())), "the cooldown", page);
  const held = [...page.dialog().querySelectorAll("button")].find((b) => /^Try once · \d+ s$/.test(words(b)));
  assert.ok(held?.disabled, "Try once counts down");
  assert.ok(page.dialog().querySelector(".home-bg-trial-view"), "the trial before it is still shown");
  assert.ok(!page.button("Enable version 1", page.dialog()).disabled, "and still enables the same offer");
  assert.equal(page.sent("POST", "/trial").length, 2);
  assert.deepEqual(page.errors, []);
});

test("Refresh now asks Core: a read just made is shown, a new one starts, and a source's wait holds", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  const widget = enableNow(core, "weather");
  core.run(widget);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("weather"), "the card", page);
  card.querySelector(".home-bg-refresh").click();
  await until(() => /Read a few seconds ago: that read is shown\./.test(words(page.card("weather"))), "coalesced", page);
  widget.snapshot.observedAt = new Date(Date.now() - 120_000).toISOString();
  const reads = core.state.reads.length;
  page.card("weather").querySelector(".home-bg-refresh").click();
  await until(() => /Reading now…/.test(words(page.card("weather"))), "started", page);
  assert.equal(core.state.reads.length, reads + 1, "Core read it, once");
  widget.retryAt = new Date(Date.now() + 15 * 60_000).toISOString();
  widget.lastError = "rate_limited_429";
  widget.failures = 1;
  widget.snapshot.observedAt = new Date(Date.now() - 120_000).toISOString();
  page.window.renderHome({ widgetsRevision: 1 });
  await until(() => /Its source asked to wait: Core reads it again at .*\. Showing the last data\./.test(words(page.card("weather"))), "the wait", page);
  page.card("weather").querySelector(".home-bg-refresh").click();
  await until(() => /Not done: its source asked to wait/.test(words(page.card("weather"))), "refused", page);
  assert.equal(core.state.reads.length, reads + 1, "nothing read before the wait");
  widget.running = true;
  page.window.renderHome({ widgetsRevision: 2 });
  await until(() => page.card("weather").querySelector(".home-bg-refresh")?.disabled, "running", page);
  assert.deepEqual(page.errors, []);
});

test("Pause, Resume and Delete are the user's, and the card says what happened", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  core.run(enableNow(core, "weather"));
  const page = await openHome(core);
  t.after(page.close);
  await menu(page, await until(() => page.card("weather"), "the card", page), "Pause");
  await until(() => page.card("weather")?.getAttribute("data-state") === "paused", "paused", page);
  const card = page.card("weather");
  assert.match(words(card), /Paused/);
  assert.match(words(card), /You paused this widget\. Core doesn't read it\./);
  assert.equal(card.querySelector(".home-bg-refresh"), null);
  assert.match(words(card.querySelector(".home-bg-data")), /6\.5/, "its last data stays");
  page.button("Resume", card).click();
  await until(() => page.card("weather")?.getAttribute("data-state") === "active", "resumed", page);
  await menu(page, page.card("weather"), "Delete");
  const confirm = await until(() => [...page.document.querySelectorAll('[role="dialog"]')].find((d) => /Delete “Weather”\?/.test(words(d))), "the confirm", page);
  assert.match(words(confirm), /Its keys stay in Settings → Home widgets\./);
  page.button("Delete", confirm).click();
  await until(() => !page.card("weather"), "deleted", page);
  assert.deepEqual(page.sent("DELETE", "/api/widgets/weather").length, 1);
  assert.deepEqual(page.errors, []);
});

test("old data reads as expired in words, a refused key pauses the widget, and a newer draft waits beside the running one", async (t) => {
  const core = widgetCore();
  sources(core);
  setKey(core, "prices-demo", PRICES, CANARY);
  core.draft("weather", weatherSpec());
  const weather = enableNow(core, "weather");
  core.run(weather);
  weather.snapshot.observedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
  core.draft("price", priceSpec());
  const price = enableNow(core, "price");
  core.state.sources.set(PRICES, { fail: "auth_401" });
  core.run(price);
  core.draft("weather", weatherSpec({ intervalMinutes: 10 }), { author: "agent-2" });
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("weather"), "the card", page);
  assert.ok(card.classList.contains("is-stale"));
  assert.match(words(card.querySelector(".home-summary-foot")), /Data as of .* \(expired\)/);
  assert.match(words(card), /Version 2 by an Agent is waiting\. Version 1 keeps running until you enable the new one\./);
  page.button("Review version 2", card).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-diff") && page.dialog(), "the diff", page);
  assert.match(words(dialog), /Changes from version 1, which runs now/);
  assert.match(words(dialog), /About 48 → 144 reads a day\./);
  assert.ok(dialog.querySelector(".home-bg-diff .is-add") && dialog.querySelector(".home-bg-diff .is-del"));
  assert.ok(page.button("Keep version 1", dialog), "the running version stays unless the new one is enabled");
  page.button("Keep version 1", dialog).click();
  await until(() => !page.dialog(), "closed", page);
  const paused = page.card("price");
  assert.equal(paused.getAttribute("data-state"), "paused");
  assert.match(words(paused), /Paused: the source refused the key \(HTTP 401\)\. Core doesn't read it again by itself\. Set a new key, then enable it again with that key\./);
  assert.ok(page.button("Set key", paused));
  paused.querySelector(".home-summary-more button[aria-expanded]").click();
  assert.ok(![...paused.querySelectorAll(".home-summary-more-list button")].some((b) => words(b) === "Resume"), "no resume past a refused key");
  assert.deepEqual(page.errors, []);
});

test("Home reads the widgets again only when Core says they changed; it reads no source and writes no Brief", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  core.run(enableNow(core, "weather"));
  const page = await openHome(core);
  t.after(page.close);
  await until(() => page.card("weather"), "the card", page);
  await tick(300);
  const first = page.sent("GET", "/api/widgets").length;
  assert.equal(first, 1);
  await tick(300);
  assert.equal(page.sent("GET", "/api/widgets").length, first, "no polling");
  page.window.renderHome({ widgetsRevision: 1 });
  await until(() => page.sent("GET", "/api/widgets").length === first + 1, "a read on Core's word", page);
  assert.ok(page.requests.every((r) => r.url.startsWith("/api/")), "only Core is asked");
  assert.ok(!page.requests.some((r) => /example\.test/.test(r.url)), "never a source");
  assert.ok(!page.requests.some((r) => r.method !== "GET"), "no write without the user");
  assert.deepEqual(page.errors, []);
});

test("in Chinese, the card and its review say the same", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  core.run(enableNow(core, "weather"));
  core.draft("price", priceSpec());
  core.state.usage = { read: true, left: { claude: 62 }, accounts: [{ scope: "claude", label: "Claude · 账号 A", account: "claude:fp-0a1b" }] };
  core.draft("usage", usageSpec({ source: { type: "quota", show: ["claude"] } }));
  core.run(enableNow(core, "usage"));
  const page = await openHome(core, { language: "zh-Hans" });
  t.after(page.close);
  const weather = await until(() => page.card("weather"), "the card", page);
  assert.match(words(weather), /组件\s*每 30 分钟/);
  // Core's English "Resets … UTC", said in Chinese; its date in this device's clock format and zone, as Home's are.
  const usage = await until(() => page.card("usage")?.querySelector(".home-bg-data") && page.card("usage"), "the usage card", page);
  assert.match(words(usage), /(Dec (29|30)|12月(29|30)日),? \d\d:\d\d( [AP]M)? 重置/);
  assert.doesNotMatch(words(usage), /UTC|Resets/);
  const price = page.card("price");
  assert.match(words(price), /草稿/);
  page.button("审阅", price).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-facts") && page.dialog(), "the review", page);
  assert.match(words(dialog), /试读一次/);
  assert.match(words(dialog), /启用版本 1/);
  assert.deepEqual(page.errors, []);
});

// ---- Definitions of a later format (design r2 §6.5–6.6, 2-0w): tried and enabled from a page that reads them.

/** The trials and enables the page asked Core for. */
const triesAndEnables = (page) => page.requests.filter((r) => r.method === "POST" && /\/api\/widgets\/[^/]+\/(versions\/\d+\/trial|enable)$/.test(r.url));
/** A button pressed every way a page can: clicked, Enter and Space on it, and clicked again with `disabled` taken off
 * in the DOM, then put back (React sets it again only when its own value changes). */
async function pressEveryWay(page, button) {
  const disabled = button.disabled;
  button.click();
  for (const key of ["Enter", " "]) {
    button.dispatchEvent(new page.window.KeyboardEvent("keydown", { key, bubbles: true }));
    button.dispatchEvent(new page.window.KeyboardEvent("keyup", { key, bubbles: true }));
  }
  button.removeAttribute("disabled");
  button.click();
  if (disabled) button.setAttribute("disabled", "");
  await tick(40);
}
const CORE_BEHIND = /This Core can't read this version's definition \(format 2\)\. Update Core, or ask the Agent for a version this Core reads\./;
const PAGE_BEHIND = /This version's definition is in format 2, which this page doesn't know yet\. Refresh the page\./;
// The line under the review's title: what can be done with the version here.
const INTRO = /^Check what it reads, where it sends it and how often\. Try it once; then enable this exact version\.$/;
const INTRO_CORE = /^This version can't be tried or enabled with this Core; only its definition can be read here\.$/;
const INTRO_PAGE = /^This page can't review this version yet, so it can't be tried or enabled here\.$/;
/** The review's own description, as assistive technology reads it (`aria-describedby`). */
const described = (page, dialog) => words(page.document.getElementById(dialog.getAttribute("aria-describedby")));

test("W0 · a later format on this Core: the review says Core can't read it, and no press of Try once or Enable sends anything", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("city", chainSpec());
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("city"), "the draft", page);
  assert.match(words(card), /Drafted by an Agent, not enabled\./);
  page.button("Review", card).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-format") && page.dialog(), "the review", page);
  const notice = dialog.querySelector(".home-bg-format");
  assert.equal(notice.dataset.side, "core");
  assert.equal(notice.getAttribute("role"), "status");
  assert.match(words(notice), CORE_BEHIND);
  assert.match(words(notice), /Its definition is shown below as Core keeps it, without reading what it reaches or sends\./);
  assert.doesNotMatch(words(dialog), /Refresh the page/, "Core is behind here, not the page");
  assert.match(described(page, dialog), INTRO_CORE);
  assert.doesNotMatch(words(dialog), /Try it once|enable a version this Core reads|choose a version/, "no step this review can't take");
  // Nothing read from it as if this page knew its format: no hosts, headers, keys or trial.
  assert.equal(dialog.querySelector(".home-bg-facts"), null);
  assert.equal(dialog.querySelector(".home-bg-trial"), null);
  assert.equal(dialog.querySelector('input[type="password"]'), null);
  assert.doesNotMatch(words(dialog), /Can't be enabled now/);
  // Its whole definition as Core keeps it, open, unknown parts too.
  const definition = dialog.querySelector(".home-bg-definition");
  assert.ok(definition.open);
  assert.match(definition.querySelector("pre").textContent, /"before": \[/);
  assert.match(definition.querySelector("pre").textContent, /\{geo\.lat\}/);
  const tryOnce = page.button("Try once", dialog);
  const enable = page.button("Enable version 1", dialog);
  assert.ok(tryOnce.disabled && enable.disabled);
  assert.equal(tryOnce.getAttribute("aria-describedby"), notice.id);
  assert.equal(enable.getAttribute("aria-describedby"), notice.id);
  await pressEveryWay(page, tryOnce);
  await pressEveryWay(page, page.button("Enable version 1", page.dialog()));
  assert.deepEqual(triesAndEnables(page), [], "no trial or enable asked");
  assert.equal(core.state.reads.length, 0, "no source read");
  assert.equal(core.state.widgets.get("city").state, "draft");
  page.button("Close", page.dialog().querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);
  assert.deepEqual(page.errors, []);
});

test("W0 · a later format a newer Core reads: the review asks to refresh the page, its card keeps working as Core runs it", async (t) => {
  const core = widgetCore({ specs: [1, 2, 7] });
  sources(core);
  // Enabled from a newer page, as this Core asks of a later format.
  core.draft("city", chainSpec());
  core.run(core.enabledByNewer("city", 1));
  // Two Core runs with snapshots of its own: a later definition without `display`, its credit where spec 1 has it;
  // and one of a format no Core has yet, without source or display, with parts this page never saw.
  const snapshot = (value) => ({ observedAt: new Date().toISOString(), runId: "run-x",
    body: { root: "r", elements: { r: { type: "Group", props: {}, children: ["m"] }, m: { type: "Metrics", props: { items: [{ label: "Now", value, unit: "°C" }] } } } } });
  core.draft("credit", chainSpec({ title: "Credited", display: undefined }));
  core.enabledByNewer("credit", 1).snapshot = snapshot(3.2);
  core.draft("odd", unknownSpec());
  core.enabledByNewer("odd", 1).snapshot = snapshot(4.4);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("city")?.querySelector(".home-bg-data") && page.card("city"), "the running card", page);
  assert.match(words(card.querySelector(".home-bg-data")), /6\.5/, "its snapshot, as Core made it");
  await until(() => /Weather data: Example Weather \(synthetic\)/.test(words(page.card("credit"))), "the credit of a definition without display", page);
  assert.match(words(page.card("credit").querySelector(".home-bg-data")), /3\.2/);
  // Normal actions are Core's to do: a refresh asks it, and it reads.
  page.button("Refresh Weather by city now", card).click();
  await until(() => page.sent("POST", "/api/widgets/city/refresh").length === 1, "the refresh asked", page);
  await until(() => /Read a few seconds ago: that read is shown\.|Reading now…/.test(words(page.card("city"))), "the refresh said", page);

  await menu(page, page.card("city"), "View definition");
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-format") && page.dialog(), "the review", page);
  const notice = dialog.querySelector(".home-bg-format");
  assert.equal(notice.dataset.side, "page");
  assert.match(words(notice), PAGE_BEHIND);
  assert.doesNotMatch(words(notice), /Update Core|Agent/, "the page is behind here, not Core: refreshing is all there is to do");
  assert.match(described(page, dialog), INTRO_PAGE);
  assert.doesNotMatch(words(dialog), /Try it once|Update Core/);
  await pressEveryWay(page, page.button("Try once", dialog));
  await pressEveryWay(page, page.button("Enable version 1", page.dialog()));
  page.button("Close", page.dialog().querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);

  // Its title, size and interval aren't of the kinds this page knows: not shown as if they were.
  const odd = page.card("odd");
  assert.match(words(odd.querySelector(".home-summary-title")), /^odd$/, "a title that isn't text is not shown as one");
  assert.equal(page.document.querySelector('[data-widget="bg:odd"]')?.dataset.widgetSize, "small");
  assert.equal(odd.querySelector(".home-bg-tag"), null, "no interval read from text");
  assert.match(words(odd.querySelector(".home-bg-data")), /4\.4/, "its snapshot, as Core made it");
  await menu(page, odd, "View definition");
  const strange = await until(() => page.dialog()?.querySelector(".home-bg-format") && page.dialog(), "its review", page);
  assert.match(words(strange.querySelector(".home-bg-format")), /This version's definition is in format 7, which this page doesn't know yet\. Refresh the page\./);
  assert.match(described(page, strange), INTRO_PAGE);
  assert.match(strange.querySelector(".home-bg-definition pre").textContent, /"transform": \{/);
  assert.match(words(strange), /Version 1 · odd/);
  await pressEveryWay(page, page.button("Try once", strange));
  await pressEveryWay(page, page.button("Enable version 1", page.dialog()));
  assert.deepEqual(triesAndEnables(page), [], "no trial or enable asked");
  assert.deepEqual(page.errors, []);
});

test("W0 · a later version beside a running one: compared as text, while the running one is tried and enabled as before", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  core.run(enableNow(core, "weather"));
  core.draft("weather", chainSpec({ title: "Weather", intervalMinutes: 10 }), { author: "agent-2" });
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("weather"), "the card", page);
  assert.match(words(card.querySelector(".home-bg-data")), /6\.5/);
  assert.match(words(card), /Version 2 by an Agent is waiting\. Version 1 keeps running until you enable the new one\./);
  page.button("Review version 2", card).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-diff") && page.dialog(), "the comparison", page);
  assert.match(words(dialog.querySelector(".home-bg-format")), CORE_BEHIND);
  assert.match(described(page, dialog), INTRO_CORE);
  assert.match(words(dialog), /Changes from version 1, which runs now/);
  const added = [...dialog.querySelectorAll(".home-bg-diff .is-add")].map(words).join("\n");
  assert.match(added, /"before": \[/);
  assert.match(added, /"spec": 2/);
  assert.ok(dialog.querySelector(".home-bg-diff .is-del"));
  assert.doesNotMatch(words(dialog), /reads a day|NaN|undefined/, "nothing counted from a format this page doesn't read");
  assert.ok(page.button("Try once", dialog).disabled && page.button("Enable version 2", dialog).disabled);
  page.button("Keep version 1", dialog).click();
  await until(() => !page.dialog(), "closed", page);

  // The version running, as before: tried once and enabled again.
  await menu(page, page.card("weather"), "View definition");
  const running = await until(() => page.dialog()?.querySelector(".home-bg-facts") && page.dialog(), "the running version", page);
  assert.equal(running.querySelector(".home-bg-format"), null);
  assert.match(described(page, running), INTRO, "a version this page and Core read: the usual steps");
  page.button("Try once", running).click();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  const enable = await until(() => { const b = page.button("Enable version 1", page.dialog()); return b && !b.disabled && b; }, "enable", page);
  enable.click();
  await until(() => !page.dialog(), "enabled", page);
  assert.deepEqual(triesAndEnables(page).map((r) => r.url.replace(/^.*\/api/, "")), ["/widgets/weather/versions/1/trial", "/widgets/weather/enable"]);
  assert.equal(page.sent("POST", "/api/widgets/weather/enable")[0].body.version, 1);
  assert.deepEqual(page.errors, []);
});

test("W0 · a trial of another version counts nothing for a later one: moved on while under way or after, Enable sends nothing", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  core.run(enableNow(core, "weather"));
  core.draft("weather", chainSpec({ title: "Weather" }), { author: "agent-2" });
  const page = await openHome(core);
  t.after(page.close);
  await menu(page, await until(() => page.card("weather"), "the card", page), "View definition");
  await until(() => page.dialog()?.querySelector(".home-bg-facts"), "version 1", page);
  // A good trial of version 1, then on to version 2 at once (the card's own button, the review still open).
  page.button("Try once", page.dialog()).click();
  await until(() => { const b = page.button("Enable version 1", page.dialog()); return b && !b.disabled; }, "enable 1 after its trial", page);
  const read2 = page.hold("GET", "/api/widgets/weather/versions/2");
  page.button("Review version 2", page.card("weather")).click();
  // Before version 2 is read: Enable is of no version yet.
  await until(() => read2.taken, "version 2 asked", page);
  for (const label of ["Enable version 1", "Enable version 2", "Try once"]) {
    const button = page.button(label, page.dialog());
    if (button) await pressEveryWay(page, button);
  }
  read2.release();
  await until(() => page.dialog().querySelector(".home-bg-format"), "version 2 said", page);
  assert.equal(page.dialog().querySelector(".home-bg-trial-view"), null, "version 1's trial is not shown as version 2's");
  await pressEveryWay(page, page.button("Enable version 2", page.dialog()));
  await pressEveryWay(page, page.button("Try once", page.dialog()));
  assert.equal(page.sent("POST", "/enable").length, 0, "nothing enabled");
  assert.equal(page.sent("POST", "/trial").length, 1, "only the trial of version 1");

  // Back on version 1 with a trial under way, then on to version 2 before its answer: that late answer enables nothing.
  await menu(page, page.card("weather"), "View definition");
  await until(() => page.dialog()?.querySelector(".home-bg-facts"), "version 1 again", page);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled, "its trial before counts no more once the review moved on");
  assert.match(words(page.dialog()), /Try it once first; enable it once you've seen what it shows\./);
  assert.doesNotMatch(words(page.dialog()), /What it reads changed after this trial/);
  // Past the cooldown of the first trial.
  core.state.trials.clear();
  const late = page.hold("POST", "/api/widgets/weather/versions/1/trial");
  page.button("Try once", page.dialog()).click();
  await until(() => late.taken, "the trial asked", page);
  page.button("Review version 2", page.card("weather")).click();
  await until(() => page.dialog().querySelector(".home-bg-format"), "version 2 again", page);
  late.release();
  await tick(120);
  assert.equal(page.dialog().querySelector(".home-bg-trial-view"), null);
  assert.doesNotMatch(words(page.dialog()), /What it reads changed after this trial|The trial didn't read/);
  await pressEveryWay(page, page.button("Enable version 2", page.dialog()));
  assert.equal(page.sent("POST", "/enable").length, 0, "nothing enabled");
  assert.equal(page.sent("POST", "/trial").length, 2);
  assert.deepEqual(page.errors, []);
});

test("W0 · Core paused a widget of a later format: its last data stays, no Resume is offered, and other failures say what they are", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("later", weatherSpec({ title: "Later" }));
  core.run(enableNow(core, "later"));
  core.draft("later", chainSpec({ title: "Later" }));
  // A newer Core enabled version 2, then Core was rolled back: its first run pauses it, reading nothing.
  core.run(core.enabledByNewer("later", 2));
  core.draft("odd", weatherSpec({ title: "Odd" }));
  core.run(enableNow(core, "odd"));
  core.draft("odd", weatherSpec({ title: "Odd", spec: "2" }));
  core.run(core.enabledByNewer("odd", 2));
  core.draft("held", weatherSpec({ title: "Held" }));
  core.run(enableNow(core, "held"));
  core.draft("held", chainSpec({ title: "Held" }));
  core.enabledByNewer("held", 2);
  core.handle("POST", "/widgets/held/pause", {});
  core.draft("bare", chainSpec({ title: "Bare" }));
  core.run(core.enabledByNewer("bare", 1));
  const reads = core.state.reads.length;
  const page = await openHome(core);
  t.after(page.close);

  const later = await until(() => page.card("later"), "the paused card", page);
  assert.equal(later.getAttribute("data-state"), "paused");
  assert.match(words(later), /Paused: this Core can't read the version it runs, so it has stopped updating; its last data stays below\. Update Core, or ask the Agent for a version this Core reads\./);
  assert.doesNotMatch(words(later), /Refresh the page|failed read/);
  assert.match(words(later.querySelector(".home-bg-data")), /6\.5/, "its last data stays");
  assert.equal(page.button("Resume", later), undefined, "Core refuses to resume it");
  later.querySelector(".home-summary-more button[aria-expanded]").click();
  const items = [...later.querySelectorAll(".home-summary-more-list button")].map(words);
  assert.deepEqual(items, ["View definition", "Delete"]);
  later.querySelector(".home-summary-more-list button").click();
  await until(() => page.dialog()?.querySelector(".home-bg-format"), "its review", page);
  assert.match(words(page.dialog().querySelector(".home-bg-format")), CORE_BEHIND);
  page.button("Close", page.dialog().querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);

  // A definition this Core refuses for another reason: an ordinary failure, tried again, not a later format.
  const odd = page.card("odd");
  assert.equal(odd.getAttribute("data-state"), "active");
  assert.match(words(odd), /1 failed read in a row: Core had a problem of its own before reading\. Next try [^.]+\. Showing the last data\./);
  assert.doesNotMatch(words(odd), /format|Update Core|Refresh the page/);

  // Paused by the user under a version Core doesn't read: Resume is Core's to refuse, and the card says why.
  const held = page.card("held");
  page.button("Resume", held).click();
  await until(() => /Not done: this Core doesn't read this version's definition format \(update Core, or ask the Agent for a version this Core reads\)/.test(words(page.card("held"))), "the refusal said", page);

  // Paused at its first run, before it read anything: no last data to speak of.
  const bare = page.card("bare");
  assert.equal(bare.getAttribute("data-state"), "paused");
  assert.equal(bare.querySelector(".home-bg-data"), null);
  assert.match(words(bare), /Paused: this Core can't read the version it runs, so it has stopped updating\. Update Core, or ask the Agent for a version this Core reads\./);
  assert.doesNotMatch(words(bare), /last data/);
  assert.equal(page.sent("POST", "/api/widgets/held/resume").length, 1);
  assert.equal(core.state.reads.length, reads, "no source read");
  assert.deepEqual(triesAndEnables(page), []);
  assert.deepEqual(page.errors, []);
});

test("W0 · Core says of a trial or an enable that the page or Core is behind: the review says which, and sends nothing more", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("weather", weatherSpec());
  core.draft("second", weatherSpec({ title: "Second" }));
  core.state.refuse.set("trial", "needs_newer_page");
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("weather"), "the draft", page)).click();
  await until(() => page.dialog()?.querySelector(".home-bg-facts"), "the review", page);
  assert.match(described(page, page.dialog()), INTRO);
  page.button("Try once", page.dialog()).click();
  const notice = await until(() => page.dialog().querySelector(".home-bg-format"), "the page said to be behind", page);
  assert.equal(notice.dataset.side, "page");
  assert.match(words(notice), /Core says this page is older than it\. Refresh the page\./);
  assert.doesNotMatch(words(notice), /Update Core|Agent/);
  assert.match(described(page, page.dialog()), INTRO_PAGE);
  assert.equal(page.dialog().querySelector(".inline-error"), null, "said once, not as a failed trial too");
  await pressEveryWay(page, page.button("Try once", page.dialog()));
  await pressEveryWay(page, page.button("Enable version 1", page.dialog()));
  assert.equal(page.sent("POST", "/trial").length, 1, "the one trial Core refused");
  page.button("Close", page.dialog().querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);

  // Another widget, another refusal: of an enable, Core not reading it.
  core.state.refuse.delete("trial");
  core.state.refuse.set("enable", "spec_version");
  page.button("Review", page.card("second")).click();
  await until(() => page.dialog()?.querySelector(".home-bg-facts"), "its review", page);
  assert.equal(page.dialog().querySelector(".home-bg-format"), null, "what was said of the other widget is not said of this one");
  page.button("Try once", page.dialog()).click();
  const enable = await until(() => { const b = page.button("Enable version 1", page.dialog()); return b && !b.disabled && b; }, "enable", page);
  enable.click();
  const said = await until(() => page.dialog().querySelector(".home-bg-format"), "Core said to be behind", page);
  assert.equal(said.dataset.side, "core");
  assert.match(words(said), /This Core can't read this version's definition \(format 1\)\. Update Core, or ask the Agent for a version this Core reads\./);
  assert.match(described(page, page.dialog()), INTRO_CORE);
  await pressEveryWay(page, page.button("Enable version 1", page.dialog()));
  await pressEveryWay(page, page.button("Try once", page.dialog()));
  assert.equal(page.sent("POST", "/api/widgets/second/enable").length, 1, "the one enable Core refused");
  assert.equal(page.sent("POST", "/api/widgets/second/versions/1/trial").length, 1);
  assert.deepEqual(page.errors, []);
});

test("W0 · in Chinese, which side is behind is said the same", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("city", chainSpec({ title: "按城市查天气" }));
  core.draft("plain", weatherSpec({ title: "普通" }));
  core.draft("later", weatherSpec({ title: "稍后" }));
  core.run(enableNow(core, "later"));
  core.draft("later", chainSpec({ title: "稍后" }));
  core.run(core.enabledByNewer("later", 2));
  const page = await openHome(core, { language: "zh-Hans" });
  t.after(page.close);
  const later = await until(() => page.card("later"), "the paused card", page);
  assert.match(words(later), /已暂停：这个 Core 读不了它运行的版本，已停止更新，下面保留上次的数据。请升级 Core，或让 Agent 生成兼容当前 Core 的版本。/);
  page.button("审阅", page.card("plain")).click();
  const plain = await until(() => page.dialog()?.querySelector(".home-bg-facts") && page.dialog(), "a version both read", page);
  assert.match(described(page, plain), /^看清它读什么、发往哪里、多久一次。先试读一次，再启用这个确切的版本。$/);
  page.button("关闭", plain.querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);
  page.button("审阅", page.card("city")).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-format") && page.dialog(), "the review", page);
  assert.match(words(dialog.querySelector(".home-bg-format")), /这个 Core 读不了这个版本的定义（格式 2）。请升级 Core，或让 Agent 生成兼容当前 Core 的版本。/);
  assert.match(described(page, dialog), /^这个版本在当前 Core 上不能试读或启用，这里只能查看它的定义原文。$/);
  assert.doesNotMatch(words(dialog), /先试读一次|刷新页面/);
  assert.match(words(dialog.querySelector(".home-bg-format")), /下面是 Core 保存的定义原文/);
  assert.ok(page.button("试读一次", dialog).disabled && page.button("启用版本 1", dialog).disabled);
  page.button("关闭", dialog.querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);
  core.state.specs = [1, 2];
  page.window.renderHome({ widgetsRevision: 1 });
  await tick(80);
  page.button("审阅", page.card("city")).click();
  const newer = await until(() => page.dialog()?.querySelector('.home-bg-format[data-side="page"]') && page.dialog(), "the review on a newer Core", page);
  assert.match(words(newer.querySelector(".home-bg-format")), /这个版本的定义是格式 2，这个页面还不认识。请刷新页面。/);
  assert.match(described(page, newer), /^这个页面还不能审阅这个版本，所以这里不能试读或启用它。$/);
  assert.doesNotMatch(words(newer), /先试读一次|升级 Core|Agent 生成/);
  assert.deepEqual(triesAndEnables(page), []);
  assert.deepEqual(page.errors, []);
});

// ---- Settings → Home widgets.

async function openSettings(core, options) {
  const page = mount(core, options);
  page.window.renderSettings();
  await until(() => page.document.querySelector(".widget-limits") || /no Home widgets/.test(words(page.document.body)), "the settings", page);
  return page;
}
const row = (page, slot) => page.document.querySelector(`.widget-key-row[data-slot="${slot}"]`);
function setRange(page, name, value) {
  const input = page.document.querySelector(`input[name="${name}"]`);
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set.call(input, String(value));
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
}

test("Settings → Home widgets lists each key by slot, host and key version, never a key, with what is enabled with it", async (t) => {
  const core = widgetCore();
  sources(core);
  setKey(core, "prices-demo", PRICES, CANARY);
  setKey(core, "spare", "api.spare.example.test", CANARY2);
  core.draft("price", priceSpec());
  enableNow(core, "price");
  const page = await openSettings(core);
  t.after(page.close);
  const prices = await until(() => row(page, "prices-demo"), "the row", page);
  assert.match(words(prices), /→ prices\.example\.test · set .* · key [0-9a-f]{8}/);
  assert.match(words(prices), /Enabled with this key: Coin price/);
  assert.match(words(row(page, "spare")), /No enabled widget uses it\./);
  page.button("Replace", row(page, "prices-demo")).click();
  await typeKey(page, row(page, "prices-demo"), CANARY2);
  await until(() => /Enabled with an earlier key, so not reading with this one: Coin price/.test(words(row(page, "prices-demo"))), "the earlier key", page);
  assert.match(words(page.document.body), /Key saved in prices-demo\. Nothing resumed or enabled with it\./);
  assert.equal(core.state.widgets.get("price").state, "active");
  assert.ok(!page.requests.some((r) => r.method === "POST"), "no resume, no enable");
  keyStaysOut(page, CANARY, CANARY2);
  assert.deepEqual(page.errors, []);
});

test("a key is added slot and host first, then written once; Remove asks first", async (t) => {
  const core = widgetCore();
  setKey(core, "spare", "api.spare.example.test", CANARY);
  const page = await openSettings(core);
  t.after(page.close);
  page.button("Add a key").click();
  const form = await until(() => page.document.querySelector(".widget-key-new"), "the new key form", page);
  const [slot, host] = form.querySelectorAll("input");
  const set = (input, value) => {
    Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  };
  set(slot, "weather-demo");
  set(host, "api.weather.example.test");
  page.button("Next", form).click();
  await until(() => /Key for weather-demo, sent only to api\.weather\.example\.test/.test(words(page.document.querySelector(".widget-key-add"))), "the key field", page);
  await typeKey(page, page.document.querySelector(".widget-key-add"), CANARY);
  await until(() => row(page, "weather-demo"), "the new row", page);
  assert.deepEqual(page.sent("PUT", "/api/widget-keys/weather-demo")[0].body, { value: CANARY, host: "api.weather.example.test" });
  page.button("Remove", row(page, "spare")).click();
  await until(() => /Remove the key in spare\? Widgets that send it stop reading until you set one and enable them again\./.test(words(row(page, "spare"))), "the confirm", page);
  assert.equal(page.sent("DELETE", "/api/widget-keys/spare").length, 0, "not before the confirm");
  page.button("Remove key", row(page, "spare")).click();
  await until(() => !row(page, "spare"), "removed", page);
  assert.match(words(page.document.body), /Removed the key in spare\./);
  keyStaysOut(page, CANARY);
  assert.deepEqual(page.errors, []);
});

test("the limits save whole against the version read; a conflict reads Core's again", async (t) => {
  const core = widgetCore();
  const page = await openSettings(core);
  t.after(page.close);
  setRange(page, "widget-minIntervalMinutes", 10);
  page.button("Save limits").click();
  await until(() => /Saved\./.test(words(page.document.querySelector(".widget-limits"))), "saved", page);
  const { version, ...rest } = page.sent("PUT", "/api/widgets/limits")[0].body;
  assert.equal(version, 1);
  assert.deepEqual(rest, { minIntervalMinutes: 10, maxActive: 10, concurrency: 4, perHostConcurrency: 1, requestTimeoutSeconds: 15,
    maxResponseKiB: 1024, refreshCooldownSeconds: 10, maxBackoffMinutes: 60, pauseAfterFailures: 3, historyPoints: 288 });
  core.state.limits = { ...core.state.limits, maxActive: 20, version: core.state.limits.version + 1 };
  setRange(page, "widget-pauseAfterFailures", 5);
  page.button("Save limits").click();
  await until(() => /The limits changed meanwhile and were read again\. Save again to apply yours\./.test(words(page.document.body)), "the conflict", page);
  assert.equal(page.sent("GET", "/api/widgets/limits").length, 2);
  page.button("Save limits").click();
  await until(() => core.state.limits.pauseAfterFailures === 5, "saved again", page);
  assert.equal(core.state.limits.maxActive, 20, "the other change stays: only the user's own are saved over it");
  assert.equal(core.state.limits.minIntervalMinutes, 10);
  assert.deepEqual(page.errors, []);
});

test("Settings on an older Core says it has no Home widgets yet", async (t) => {
  const page = await openSettings(widgetCore(), { old: true });
  t.after(page.close);
  assert.match(words(page.document.body), /This Core has no Home widgets yet: they come with a newer Core release\./);
  assert.deepEqual(page.errors, []);
});
