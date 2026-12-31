import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { CODE_TEXT, PLACES, PRICES, WEATHER, chainSpec, codeBytes, codeDigest, codeSpec, pageSpec, priceSpec, unknownSpec, usageSpec, weatherSpec, widgetCore } from "./widget-core-fake.mjs";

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
import {useAllowances} from ${JSON.stringify(path.join(root, "src/account-allowances.ts"))};
const root=createRoot(document.getElementById('root'));
const links={href:()=>null,open:()=>{},reportHref:()=>null,openReport:()=>{}};
// The status bar's read of the allowances, as the app has it beside Home (StatusBar useAllowances), for the tests that need it.
function StatusBarReads(){useAllowances(true);return null;}
window.renderHome=({revision=0,widgetsRevision=0,allowances=false}={})=>root.render(<MessageLinks.Provider value={links}><Home workspaceId="ws-1"
  revision={revision} refreshRevision={0} jobsRevision={0} widgetsRevision={widgetsRevision} agents={[]} projects={[]} readOnly={false}
  onNavigate={()=>{}} onChanged={()=>{}} onNeedsYou={()=>{}} visit={0} project={null} onOpenProject={()=>{}} onCloseProject={()=>{}}/>
  {allowances && <StatusBarReads/>}</MessageLinks.Provider>);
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

/** A page of the bundle over `core` (widgetCore), or over an old Core with no widget routes. With `previews` (an
 * array, kept with each body asked), Core keeps a widget's page for cards and this browser proves it reaches it, as
 * previews.rs and the Portal answer them; without, Home's previews are of no use here and a page isn't shown. */
function mount(core, { old = false, language, previews, phoneOff = false } = {}) {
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
    if (/^\/routing\/allowances\b/.test(api)) {
      const answer = old ? null : core.handle(method, api, body);
      return answer ? reply(answer.status, answer.body) : reply(404, "<!doctype html>");
    }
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
    // Through the phone entry while Phone access doesn't include previews: Core refuses every preview (previews.rs).
    if (phoneOff && where === "/api/previews" && method === "POST") {
      return reply(400, { error: "preview_unavailable_remote: phone access does not include previews; choose Phone access includes previews in Settings → Phone access, on the computer that runs Core, and Save and apply" });
    }
    if (previews && where === "/api/previews" && method === "POST") {
      previews.push(body);
      const token = `${body.widget}-${body.version}`;
      return reply(200, { name: "page.html", size: 2048, sha256: "a".repeat(64), takenAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(), version: body.version, port: 47390,
        url: `http://127.0.0.1:47390/v/tok-${token}`, place: "card", reused: false,
        proof: { challenge: `c-${token}`, answer: `a-${token}`, url: `http://127.0.0.1:47390/.well-known/yuzuno-preview/c-${token}` } });
    }
    const proof = previews && /^http:\/\/127\.0\.0\.1:47390\/\.well-known\/yuzuno-preview\/c-([\w-]+)$/.exec(where);
    if (proof) return reply(200, `a-${proof[1]}`);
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
async function openHome(core, options = {}) {
  const page = mount(core, options);
  page.window.renderHome({ allowances: !!options.allowances });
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
  // A chain's first step, on the same host (chainSpec): the city's coordinates.
  core.state.sources.set(`${WEATHER}/v1/geocode`, { json: { results: [{ latitude: 52.52, longitude: 13.41 }] } });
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
  // Started; the stand-in's run ends at once, and the card then says how it ended (R-114).
  await until(() => /Reading now…|Updated\./.test(words(page.card("weather"))), "started", page);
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
const PAGE_BEHIND = /This version's definition is in format 4, which this page doesn't know yet\. Refresh the page\./;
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
  // Since 2-1w this page reads spec 2, and since YN-310 spec 3: a later format is one past it, here a spec 4 a newer
  // Core would read.
  const core = widgetCore({ specs: [1, 2, 3, 4, 7] });
  sources(core);
  // Enabled from a newer page, as this Core asks of a later format.
  core.draft("city", chainSpec({ spec: 4 }));
  core.run(core.enabledByNewer("city", 1));
  // Two Core runs with snapshots of its own: a later definition without `display`, its credit where spec 1 has it;
  // and one of a format no Core has yet, without source or display, with parts this page never saw.
  const snapshot = (value) => ({ observedAt: new Date().toISOString(), runId: "run-x",
    body: { root: "r", elements: { r: { type: "Group", props: {}, children: ["m"] }, m: { type: "Metrics", props: { items: [{ label: "Now", value, unit: "°C" }] } } } } });
  core.draft("credit", chainSpec({ spec: 4, title: "Credited", display: undefined }));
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
  await until(() => /Read a few seconds ago: that read is shown\.|Reading now…|Updated\./.test(words(page.card("city"))), "the refresh said", page);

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
  core.draft("newer", chainSpec({ spec: 4, title: "更新的" }));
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
  // A newer Core: spec 2 this page reads (2-1w), spec 4 it doesn't.
  core.state.specs = [1, 2, 3, 4];
  page.window.renderHome({ widgetsRevision: 1 });
  await tick(80);
  page.button("审阅", page.card("city")).click();
  const chain = await until(() => page.dialog()?.querySelector(".home-bg-steps") && page.dialog(), "the chain on a newer Core", page);
  assert.equal(chain.querySelector(".home-bg-format"), null);
  assert.ok(page.button("试读一次（发出 2 个请求）", chain));
  page.button("关闭", chain.querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);
  page.button("审阅", page.card("newer")).click();
  const newer = await until(() => page.dialog()?.querySelector('.home-bg-format[data-side="page"]') && page.dialog(), "the review on a newer Core", page);
  assert.match(words(newer.querySelector(".home-bg-format")), /这个版本的定义是格式 4，这个页面还不认识。请刷新页面。/);
  assert.match(described(page, newer), /^这个页面还不能审阅这个版本，所以这里不能试读或启用它。$/);
  assert.doesNotMatch(words(newer), /先试读一次|升级 Core|Agent 生成/);
  assert.deepEqual(triesAndEnables(page), []);
  assert.deepEqual(page.errors, []);
});

// ---- 2-1w: reads in steps (design r2 §5.2–5.4, §6.4), against the Core PR 2-1 merged (5a189c17) as the stand-in has it.

/** A Core that reads chains, with every source answering. */
function chainCore(options = {}) {
  const core = widgetCore({ specs: [1, 2], ...options });
  sources(core);
  return core;
}
const offerOf = (core, id, version = 1) => core.handle("GET", `/widgets/${id}/versions/${version}`).body.offer;
const scopeOf = (offer) => ({ hash: offer.hash, targets: offer.targets, account: offer.account, flowDigest: offer.flowDigest });
/** As a user's earlier trial and enable of a chain left it, with nothing of them left to count. */
function enableChainNow(core, id, version = 1) {
  const offer = offerOf(core, id, version);
  const trial = core.handle("POST", `/widgets/${id}/versions/${version}/trial`, scopeOf(offer));
  assert.ok(trial.body.trialId, JSON.stringify(trial.body));
  const answer = core.handle("POST", `/widgets/${id}/enable`, { version, ...scopeOf(offer), trialId: trial.body.trialId });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  core.state.trials.clear();
  core.state.reads.length = 0;
  return core.state.widgets.get(id);
}
const TRY_CHAIN = "Try once (sends 2 requests)";
const ENABLE_CHAIN = "Enable timed updates (every 30 min, about 49 a day)";
const enabled = (page, label) => { const b = page.button(label, page.dialog()); return b && !b.disabled && b; };
/** A step's lines of what it sends and keeps, and the code in one of them. */
const stepLines = (step) => [...step.querySelectorAll(".home-bg-step-sends > li")];
const codes = (line) => [...line.querySelectorAll("code")].map(words);
const HAN = /[\u3000-\u9fff\uff00-\uffef]/;
async function openChain(page, id, label = "Review") {
  page.button(label, await until(() => page.card(id), `the card ${id}`, page)).click();
  return until(() => page.dialog()?.querySelector(".home-bg-steps") && page.dialog(), "the chain's review", page);
}
/** Every request the page made went to Core's own API: none to a source or anywhere else (W8). */
const onlyCore = (page) => assert.deepEqual(page.requests.filter((r) => !r.url.startsWith("/api/")).map((r) => r.url), []);

test("2-1w · a chain's review shows each step, where each value comes from, what it keeps, its requests; two presses try then enable it", async (t) => {
  const core = chainCore();
  core.draft("city", chainSpec());
  const page = await openHome(core);
  t.after(page.close);
  const dialog = await openChain(page, "city");
  assert.equal(dialog.querySelector(".home-bg-format"), null, "Core and this page read spec 2");
  assert.match(described(page, dialog), INTRO);
  const steps = [...dialog.querySelectorAll(".home-bg-steps > li")];
  assert.deepEqual(steps.map((step) => step.dataset.step), ["geo", "source"]);
  assert.equal(words(steps[0].querySelector(".home-bg-step-name")), "1. geo");
  assert.equal(words(steps[0].querySelector(".home-bg-url")), "GET https://weather.example.test/v1/geocode");
  assert.deepEqual(stepLines(steps[0]).map(words),
    ["name ← input city = Berlin", "count = 1 (as written)", "lat: number -90 to 90", "lon: number -180 to 180"]);
  // The names and values as code; the words between them in the text's own face.
  assert.deepEqual(stepLines(steps[0]).map(codes), [["name", "city", "Berlin"], ["count", "1"], ["lat"], ["lon"]]);
  assert.match(words(steps[0]), /Reused for 24 hours before it is read again/);
  assert.equal(words(steps[1].querySelector(".home-bg-step-name")), "2. source · what it shows");
  assert.equal(words(steps[1].querySelector(".home-bg-url")), "GET https://weather.example.test/v1/now");
  assert.deepEqual(stepLines(steps[1]).map(words), ["lat ← lat kept by geo", "lon ← lon kept by geo"]);
  assert.deepEqual(stepLines(steps[1]).map(codes), [["lat", "lat", "geo"], ["lon", "lon", "geo"]]);
  assert.doesNotMatch(words(steps[1]), /Reused|Read again/, "the source is read each time; no cache to speak of");
  assert.match(words(dialog), /Sends to\s*weather\.example\.test/);
  assert.match(words(dialog), /Requests\s*Every 30 min · about 49 a day while kept values are reused, at most 96 a day\s*A trial sends 2 requests; a refresh now, 2 requests/);
  assert.match(words(dialog), /Try it once first: Enable needs a trial of exactly what is shown, within 30 minutes, and enables it once\./);
  assert.doesNotMatch(words(dialog), /NaN|undefined|\[object/);
  // Two buttons, each pressed by the user: Enable waits for this version's trial.
  const enable = page.button(ENABLE_CHAIN, dialog);
  assert.ok(enable.disabled);
  await pressEveryWay(page, enable);
  assert.deepEqual(triesAndEnables(page), [], "opening and pressing a disabled Enable send nothing");
  page.button(TRY_CHAIN, dialog).click();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  // The trial named the offer shown, and nothing more: no runCode, no key.
  const offer = offerOf(core, "city");
  assert.deepEqual(page.sent("POST", "/api/widgets/city/versions/1/trial")[0].body, scopeOf(offer));
  assert.deepEqual(core.state.reads.map((r) => `${r.path}?${r.query}`), ["/v1/geocode?name=Berlin&count=1", "/v1/now?lat=52.52&lon=13.41"]);
  assert.deepEqual([...page.dialog().querySelectorAll(".home-bg-trial-steps li")].map(words), ["geo on weather.example.test kept lat = 52.52, lon = 13.41"]);
  assert.match(words(page.dialog().querySelector(".home-bg-trial-view")), /Now\s*6\.5\s*°C/);
  const ready = await until(() => enabled(page, ENABLE_CHAIN), "enable after the trial", page);
  // Moved there once it is drawn enabled (an effect after it is drawn).
  await until(() => page.document.activeElement === ready, "Enable is next", page);
  // Pressed twice at once: one enable, with the offer, its digest and the trial's ID.
  ready.click();
  ready.click();
  await until(() => !page.dialog(), "enabled", page);
  assert.equal(page.sent("POST", "/api/widgets/city/enable").length, 1);
  assert.deepEqual(page.sent("POST", "/api/widgets/city/enable")[0].body,
    { version: 1, ...scopeOf(offer), trialId: [...core.state.trialIds.keys()][0] });
  await until(() => page.card("city")?.getAttribute("data-state") === "active", "on", page);
  assert.equal(page.sent("POST", "/trial").length, 1);
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("2-1w · a spec 1 version on this Core is tried with {} and enabled with its offer only, as before", async (t) => {
  const core = chainCore();
  core.draft("weather", weatherSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("weather"), "the draft", page)).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-facts") && page.dialog(), "the review", page);
  assert.equal(dialog.querySelector(".home-bg-steps"), null, "one GET, shown as before");
  assert.match(words(dialog), /Reads\s*GET https:\/\/weather\.example\.test\/v1\/now\?lat=0&lon=0/);
  page.button("Try once", dialog).click();
  (await until(() => enabled(page, "Enable version 1"), "enable", page)).click();
  await until(() => !page.dialog(), "enabled", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/weather/versions/1/trial")[0].body, {});
  const offer = offerOf(core, "weather");
  assert.deepEqual(page.sent("POST", "/api/widgets/weather/enable")[0].body, { version: 1, hash: offer.hash, targets: offer.targets, account: offer.account });
  assert.deepEqual(page.errors, []);
});

test("2-1w · pressed every way, while another page tries it or within the cooldown, a trial is sent once and never again by itself", async (t) => {
  const core = chainCore();
  core.draft("city", chainSpec());
  const page = await openHome(core);
  t.after(page.close);
  await openChain(page, "city");
  const held = page.hold("POST", "/api/widgets/city/versions/1/trial");
  const tryOnce = page.button(TRY_CHAIN, page.dialog());
  await pressEveryWay(page, tryOnce);
  await until(() => held.taken, "the trial asked", page);
  await pressEveryWay(page, page.button(TRY_CHAIN, page.dialog()));
  await pressEveryWay(page, page.button(ENABLE_CHAIN, page.dialog()));
  assert.equal(page.sent("POST", "/trial").length, 1, "one trial however it was pressed");
  assert.equal(page.sent("POST", "/enable").length, 0);
  held.release();
  await until(() => enabled(page, ENABLE_CHAIN), "enable after the trial", page);
  assert.equal(core.state.reads.length, 2, "its two requests, once");
  // Another page has a trial of it under way: Core says so, this page sends nothing more, and its own trial stands.
  core.state.trials.clear();
  core.state.trying.add("city#1");
  page.button(TRY_CHAIN, page.dialog()).click();
  await until(() => /It is being tried now\. That trial's answer goes to the page that asked for it; this page sends nothing more\. Try once more when it ends\./
    .test(words(page.dialog())), "trial_running said", page);
  await tick(150);
  assert.equal(page.sent("POST", "/trial").length, 2);
  assert.equal(core.state.reads.length, 2, "nothing read for the refused trial");
  assert.ok(enabled(page, ENABLE_CHAIN), "the trial before it still enables it");
  // Within the cooldown: refused with when to try again, and nothing is sent again when the wait ends.
  core.state.trying.clear();
  core.state.trials.set("city#1", Date.now());
  page.button(TRY_CHAIN, page.dialog()).click();
  await until(() => /it was just tried\. Try again in \d+ s\./.test(words(page.dialog())), "the cooldown said", page);
  assert.ok(page.button(`${TRY_CHAIN} · 10 s`, page.dialog()) || page.button(`${TRY_CHAIN} · 9 s`, page.dialog()), "the button counts down");
  await tick(150);
  assert.equal(page.sent("POST", "/trial").length, 3);
  enabled(page, ENABLE_CHAIN).click();
  await until(() => !page.dialog(), "enabled with the first trial", page);
  assert.equal(page.sent("POST", "/enable").length, 1);
  assert.deepEqual(page.errors, []);
});

test("2-1w · a trial's ID enables once: used, expired or unknown to Core, the review reads it again and asks for another trial", async (t) => {
  let clock = Date.now();
  const core = chainCore({ clock: () => clock });
  core.draft("city", chainSpec());
  const page = await openHome(core);
  t.after(page.close);
  await openChain(page, "city");
  const tryAgain = async () => {
    core.state.trials.clear();
    // Once it is drawn enabled: a refusal reads the version again first, and a disabled Try sends nothing.
    (await until(() => enabled(page, TRY_CHAIN), "Try once again", page)).click();
    return until(() => enabled(page, ENABLE_CHAIN), "enable after a new trial", page);
  };
  // Used once already, by another page's enable.
  const used = await tryAgain();
  core.state.trialIds.forEach((tried) => (tried.used = true));
  used.click();
  await until(() => /Not enabled: this trial has enabled it once already: try it once more\. It was read again\./.test(words(page.dialog())), "trial_used said", page);
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled, "no trial enables it now");
  assert.match(words(page.dialog()), /Try it once first: Enable needs a trial/);
  // Expired on Core's clock, the page's still within it.
  const expired = await tryAgain();
  clock += 31 * 60_000;
  expired.click();
  await until(() => /Not enabled: this trial is more than 30 minutes old: try it once more\. It was read again\./.test(words(page.dialog())), "trial_expired said", page);
  clock = Date.now();
  // Unknown to Core: it restarted since.
  const forgotten = await tryAgain();
  core.state.trialIds.clear();
  forgotten.click();
  await until(() => /Not enabled: Core has no record of this trial \(it may have restarted since\): try it once more\. It was read again\./.test(words(page.dialog())), "trial_missing said", page);
  const enables = page.sent("POST", "/enable").length;
  assert.equal(enables, 3, "each refused once");
  // Expired on the page's own clock, as a page left in the background is pressed: nothing sent, and it says why.
  const late = await tryAgain();
  const realNow = page.window.Date.now;
  page.window.Date.now = () => realNow.call(page.window.Date) + 30 * 60_000;
  late.click();
  await until(() => /This trial is more than 30 minutes old and no longer enables it\. Try it once more\./.test(words(page.dialog())), "expired here", page);
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled);
  await pressEveryWay(page, page.button(ENABLE_CHAIN, page.dialog()));
  assert.equal(page.sent("POST", "/enable").length, enables, "nothing sent for an expired trial");
  page.window.Date.now = realNow;
  await tick(150);
  assert.equal(page.sent("POST", "/enable").length, enables, "and nothing sent again by itself");
  assert.deepEqual(page.errors, []);
});

test("2-1w · what a trial was of changes: a key set again before, during or after its reads, or Core's offer changed; it enables nothing", async (t) => {
  const core = chainCore();
  const keyed = chainSpec({ source: { type: "http", url: `https://${WEATHER}/v1/now?lat={geo.lat}&lon={geo.lon}`, headers: { accept: "application/json" },
    secretHeaders: { "x-api-key": "weather-key" } } });
  setKey(core, "weather-key", WEATHER, CANARY);
  core.draft("city", keyed);
  const page = await openHome(core);
  t.after(page.close);
  const dialog = await openChain(page, "city");
  assert.match(words(dialog.querySelector('.home-bg-steps > li[data-step="source"]')), /Key weather-key/);
  assert.match(words(dialog), /Headers\s*accept, x-api-key/);
  page.button(TRY_CHAIN, dialog).click();
  await until(() => enabled(page, ENABLE_CHAIN), "a good trial", page);
  // Set again in the review: the trial counts no more, and the next names the offer with the new key.
  page.button("Set key", page.dialog().querySelector('[data-slot="weather-key"]')).click();
  await typeKey(page, page.dialog().querySelector('[data-slot="weather-key"]'), CANARY2);
  await until(() => page.button(ENABLE_CHAIN, page.dialog())?.disabled && /Try it once first|What it reads changed/.test(words(page.dialog())), "the trial dropped", page);
  core.state.trials.clear();
  page.button(TRY_CHAIN, page.dialog()).click();
  await until(() => enabled(page, ENABLE_CHAIN), "a trial with the new key", page);
  const trials = page.sent("POST", "/api/widgets/city/versions/1/trial");
  assert.notEqual(trials[1].body.account, trials[0].body.account);
  assert.equal(trials[1].body.account, offerOf(core, "city").account);

  // Set again between its two reads: Core sends nothing more, and says so.
  core.state.trials.clear();
  core.state.reads.length = 0;
  core.state.duringTrial = (read, i) => i === 0 && setKey(core, "weather-key", WEATHER, CANARY);
  page.button(TRY_CHAIN, page.dialog()).click();
  await until(() => /What it reads changed while it was being tried: nothing more was sent, and this trial enables nothing\. Try it once more\./.test(words(page.dialog())), "stale said", page);
  assert.deepEqual(core.state.reads.map((r) => r.path), ["/v1/geocode"], "the source was never read");
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled);
  // Set again after its last read: what it showed is no trial of the offer now.
  core.state.trials.clear();
  core.state.duringTrial = (read, i) => i === 1 && setKey(core, "weather-key", WEATHER, CANARY2);
  page.button(TRY_CHAIN, page.dialog()).click();
  await until(() => page.sent("POST", "/trial").length === 4 && /What it reads changed (while it was being tried|after this trial)/.test(words(page.dialog())), "stale after its reads", page);
  await tick(80);
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled);
  core.state.duringTrial = null;
  // Core's offer changed after a good trial, the page not knowing: refused, read again, tried again.
  core.state.trials.clear();
  page.button(TRY_CHAIN, page.dialog()).click();
  const ready = await until(() => enabled(page, ENABLE_CHAIN), "a good trial again", page);
  setKey(core, "weather-key", WEATHER, CANARY);
  ready.click();
  await until(() => /What it would reach or send changed since you looked, so it was read again\. Check it and try it once more\./.test(words(page.dialog())), "offer_changed said", page);
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled);
  await tick(150);
  assert.equal(page.sent("POST", "/enable").length, 1, "refused once, never sent again by itself");
  assert.equal(core.state.widgets.get("city").state, "draft");
  keyStaysOut(page, CANARY, CANARY2);
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("2-1w · a later version beside a running chain: + and − per host, step, value and count; a late trial enables neither", async (t) => {
  const core = chainCore();
  core.draft("city", chainSpec());
  core.run(enableChainNow(core, "city"));
  core.draft("city", chainSpec({ intervalMinutes: 15, inputs: { city: { type: "text", value: "Hamburg", maxLength: 64 } } }), { author: "agent-2" });
  const page = await openHome(core);
  t.after(page.close);
  const dialog = await openChain(page, "city", "Review version 2");
  const changes = [...dialog.querySelectorAll(".home-bg-chain-diff li")].map((li) => `${li.className} ${words(li)}`);
  assert.deepEqual(changes, [
    "is-add + geo: name ← input city = Hamburg",
    "is-del − geo: name ← input city = Berlin",
    "is-change ± About 49 → 97 requests a day",
    "is-change ± At most 96 → 192 requests a day",
  ]);
  assert.ok(dialog.querySelector(".home-bg-diff pre .is-add"), "then the whole definition's lines");
  assert.ok(page.button("Try once (sends 2 requests)", dialog));
  assert.ok(page.button("Enable timed updates (every 15 min, about 97 a day)", dialog));
  // A trial of version 2 under way; the review moves to version 1 before its answer.
  const late = page.hold("POST", "/api/widgets/city/versions/2/trial");
  page.button(TRY_CHAIN, dialog).click();
  await until(() => late.taken, "the trial asked", page);
  await menu(page, page.card("city"), "View definition");
  await until(() => page.dialog()?.querySelector(".home-bg-steps") && /Version 1 ·/.test(words(page.dialog())), "version 1", page);
  late.release();
  await tick(150);
  assert.equal(page.dialog().querySelector(".home-bg-trial-view"), null, "version 2's answer is not version 1's");
  await pressEveryWay(page, page.button(ENABLE_CHAIN, page.dialog()));
  page.button("Review version 2", page.card("city")).click();
  await until(() => /Version 2 ·/.test(words(page.dialog())) && page.dialog().querySelector(".home-bg-steps"), "version 2 again", page);
  await tick(80);
  assert.equal(page.dialog().querySelector(".home-bg-trial-view"), null, "its late answer counts no more once the review moved on");
  await pressEveryWay(page, page.button("Enable timed updates (every 15 min, about 97 a day)", page.dialog()));
  assert.equal(page.sent("POST", "/enable").length, 0);
  assert.equal(page.sent("POST", "/trial").length, 1);
  assert.equal(core.state.widgets.get("city").enabled.version, 1);
  assert.deepEqual(page.errors, []);
});

test("2-1w · nothing is tried or enabled without capabilities, of an offer this page can't show whole, or of code to run", async (t) => {
  const core = chainCore();
  core.draft("bare", chainSpec({ title: "No capabilities" }));
  core.draft("odd", chainSpec({ title: "Odd offer" }));
  core.draft("code", chainSpec({ title: "With code", transform: { lang: "js", code: "export default (input) => input;" } }));
  const handle = core.handle;
  let named = true;
  core.handle = (method, where, body) => {
    const answer = handle(method, where, body);
    if (where === "/widgets" && answer && !named) delete answer.body.capabilities;
    // An offer naming a step of a kind this page never saw.
    if (method === "GET" && where === "/widgets/odd/versions/1" && answer?.body.offer) answer.body.offer.steps[0].method = "POST";
    return answer;
  };
  const page = await openHome(core);
  t.after(page.close);
  const check = async (id, side, text) => {
    page.button("Review", await until(() => page.card(id), id, page)).click();
    const dialog = await until(() => page.dialog()?.querySelector(".home-bg-format") && page.dialog(), `${id}'s review`, page);
    assert.equal(dialog.querySelector(".home-bg-format").dataset.side, side, id);
    assert.match(words(dialog.querySelector(".home-bg-format")), text);
    assert.equal(dialog.querySelector(".home-bg-steps"), null, "nothing read from it as a chain");
    for (const button of [...dialog.querySelectorAll(".modal-actions button")].slice(1)) await pressEveryWay(page, button);
    page.button("Close", page.dialog().querySelector(".modal-actions")).click();
    await until(() => !page.dialog(), "closed", page);
  };
  await check("odd", "page", /Core names more of what this version reads than this page can show\. Refresh the page\./);
  await check("code", "code", /It runs code on what it reads, and this Core runs none\. Update Core, or ask the Agent for a version without code\. Its code is shown below as text\./);
  // A Core that names no capabilities reads spec 1 only, as far as this page goes.
  named = false;
  page.window.renderHome({ widgetsRevision: 1 });
  await tick(80);
  await check("bare", "core", CORE_BEHIND);
  assert.deepEqual(triesAndEnables(page), []);
  assert.equal(core.state.reads.length, 0);
  assert.deepEqual(page.errors, []);
});

test("2-1w · paused for a format Core couldn't read, then a Core that reads it: the user resumes it, nothing resumes by itself", async (t) => {
  const core = widgetCore();
  sources(core);
  core.draft("later", weatherSpec({ title: "Later" }));
  core.run(enableNow(core, "later"));
  core.draft("later", chainSpec({ title: "Later" }));
  core.run(core.enabledByNewer("later", 2));
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("later"), "the paused card", page);
  assert.match(words(card), /Paused: this Core can't read the version it runs/);
  assert.equal(page.button("Resume", card), undefined);
  // Core updated: the list it reads names spec 2.
  core.state.specs = [1, 2];
  page.window.renderHome({ widgetsRevision: 1 });
  const resume = await until(() => page.button("Resume", page.card("later")), "Resume offered", page);
  assert.match(words(page.card("later")), /Paused when Core couldn't read the version it runs\. This Core reads it now: Resume reads it again\./);
  assert.match(words(page.card("later").querySelector(".home-bg-data")), /6\.5/, "its last data still there");
  await tick(150);
  assert.equal(page.sent("POST", "/api/widgets/later/resume").length, 0, "not resumed by itself");
  resume.click();
  await until(() => page.card("later")?.getAttribute("data-state") === "active", "resumed", page);
  assert.equal(page.sent("POST", "/api/widgets/later/resume").length, 1);
  assert.deepEqual(triesAndEnables(page), []);
  assert.deepEqual(page.errors, []);
});

test("2-1w · a usage widget of spec 2 keeps its group confirmation, and its trial names the offer", async (t) => {
  const core = chainCore();
  core.state.usage = { read: true, left: { claude: 62, codex: 48 }, accounts: [
    { scope: "claude", label: "Claude · account A", account: "claude:fp-a" },
    { scope: "codex", label: "Codex · work", account: "codex:home-1:fp-b" },
  ] };
  core.draft("usage", usageSpec({ spec: 2 }));
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("usage"), "the usage draft", page)).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-accounts") && page.dialog(), "the accounts", page);
  assert.equal(dialog.querySelector(".home-bg-format"), null);
  page.button("Try once", dialog).click();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  const offer = offerOf(core, "usage");
  assert.deepEqual(page.sent("POST", "/api/widgets/usage/versions/1/trial")[0].body, scopeOf(offer));
  await tick(60);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled, "not before the group is confirmed");
  page.dialog().querySelector(".home-bg-group input").click();
  (await until(() => enabled(page, "Enable version 1"), "enable", page)).click();
  await until(() => !page.dialog(), "enabled", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/usage/enable")[0].body, { version: 1, ...scopeOf(offer), trialId: [...core.state.trialIds.keys()][0] });
  assert.deepEqual(page.errors, []);
});

/** Claude and Codex accounts the quota reader hasn't read yet (`read: false`): Core offers no usage widget until it has. */
const unreadUsage = (core) => {
  core.state.usage = { read: false, left: { claude: 62, codex: 48 }, accounts: [
    { scope: "claude", label: "Claude · account A", account: "claude:fp-a" },
    { scope: "codex", label: "Codex · work", account: "codex:home-1:fp-b" },
  ] };
};
/** The quota reader has read: the status bar's next read of the allowances finds the accounts (a key changed is one
 * of the times it reads, account-allowances.ts). */
function readerReads(page, core, at = new Date().toISOString()) {
  core.state.usage.read = true;
  core.state.usage.observedAt = at;
  page.window.dispatchEvent(new page.window.Event("yuzuno:routing-credentials-changed"));
}
const usageReads = (page, version = 1) => page.sent("GET", `/api/widgets/usage/versions/${version}`).length;
/** Check again once it is drawn enabled and stays so. While a read of the version is out it is disabled and asks
 * nothing; a review opened while the status bar holds the accounts as read at a time it hasn't seen reads the version
 * once more by itself, just after the first read is drawn. A read the test holds is set up only after this, so it is
 * never that read of the review's own. */
async function checkReady(page) {
  const ready = () => { const b = page.button("Check again", page.dialog()); return b && !b.disabled && b; };
  await until(ready, "Check again enabled", page);
  await tick(150);
  return until(ready, "Check again still enabled", page);
}

test("2-1w · a spec 2 usage version Core can't offer before the quota reader has read: checked again in place, then tried by the user", async (t) => {
  const core = chainCore();
  unreadUsage(core);
  core.draft("usage", usageSpec({ spec: 2 }));
  const page = await openHome(core, { allowances: true });
  t.after(page.close);
  await until(() => core.state.usage.woken >= 1, "the status bar's read", page);
  page.button("Review", await until(() => page.card("usage"), "the usage draft", page)).click();
  const block = await until(() => page.dialog()?.querySelector(".home-bg-unread"), "why it can't be offered yet", page);
  assert.match(words(block), /Core can't name what this version would read yet: the quota reader hasn't read these accounts\. Once it has, this checks again by itself, or press Check again\. Nothing is tried or enabled before that, and you still confirm the accounts\./);
  assert.match(words(block), /The quota reader is reading them now\./);
  assert.equal(usageReads(page), 1);
  assert.equal(page.dialog().querySelector(".home-bg-accounts"), null, "no accounts listed before Core names them");
  for (const label of ["Try once", "Enable version 1"]) {
    const button = page.button(label, page.dialog());
    assert.ok(button.disabled, `${label} waits`);
    await pressEveryWay(page, button);
  }
  // Checked again by hand: one read, pressed twice.
  const again = page.button("Check again", page.dialog());
  again.click();
  again.click();
  await until(() => page.button("Check again", page.dialog()) && !page.button("Check again", page.dialog()).disabled, "checked", page);
  assert.equal(usageReads(page), 2);
  assert.ok(page.dialog().querySelector(".home-bg-unread"), "still not offered");
  // The reader has read: the status bar's next read finds the accounts, and the review reads this version once more.
  readerReads(page, core);
  await until(() => page.dialog()?.querySelector(".home-bg-accounts"), "the accounts, once Core names them", page);
  assert.equal(page.dialog().querySelector(".home-bg-unread"), null);
  assert.equal(usageReads(page), 3, "read once more, by itself");
  // Nothing tried, confirmed or enabled for the user: they try it, confirm the group and enable it.
  assert.deepEqual(triesAndEnables(page), []);
  assert.equal(page.dialog().querySelector(".home-bg-group input").checked, false);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled);
  page.button("Try once", page.dialog()).click();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  const offer = offerOf(core, "usage");
  assert.deepEqual(page.sent("POST", "/api/widgets/usage/versions/1/trial")[0].body, scopeOf(offer));
  await tick(60);
  assert.ok(page.button("Enable version 1", page.dialog()).disabled, "not before the group is confirmed");
  page.dialog().querySelector(".home-bg-group input").click();
  (await until(() => enabled(page, "Enable version 1"), "enable", page)).click();
  await until(() => !page.dialog(), "enabled", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/usage/enable")[0].body, { version: 1, ...scopeOf(offer), trialId: [...core.state.trialIds.keys()][0] });
  assert.equal(triesAndEnables(page).length, 2);
  // Only the status bar's plain reads of the allowances: none for the list of accounts, none that reads 1Password.
  const reads = page.requests.filter((r) => r.url.includes("/api/routing/allowances"));
  assert.ok(reads.length >= 2 && reads.every((r) => r.method === "GET" && !r.url.includes("?")), JSON.stringify(reads.map((r) => r.url)));
  assert.deepEqual(page.errors, []);
});

test("2-1w · a check again still out as the review closes or moves to another version counts for neither, and sends nothing", async (t) => {
  const core = chainCore();
  core.state.usage = { read: true, left: { claude: 62 }, accounts: [{ scope: "claude", label: "Claude · account A", account: "claude:fp-a" }] };
  core.draft("usage", usageSpec({ source: { type: "quota", show: ["claude"] } }));
  core.run(enableNow(core, "usage"));
  core.draft("usage", usageSpec({ spec: 2, source: { type: "quota", show: ["claude"] } }), { author: "agent-2" });
  // Core restarted: its reader hasn't read the accounts again yet.
  core.state.usage.read = false;
  const page = await openHome(core, { allowances: true });
  t.after(page.close);
  page.button("Review version 2", await until(() => page.card("usage"), "the card", page)).click();
  await until(() => page.dialog()?.querySelector(".home-bg-unread"), "version 2 not offered yet", page);
  // Asked again, and closed before Core answers; the reader reads meanwhile.
  const check = await checkReady(page);
  const late = page.hold("GET", "/api/widgets/usage/versions/2");
  check.click();
  await until(() => late.taken, "asked again", page);
  page.button("Keep version 1", page.dialog().querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);
  readerReads(page, core);
  late.release();
  await tick(150);
  const afterClose = usageReads(page, 2);
  readerReads(page, core, new Date(Date.now() + 60_000).toISOString());
  await tick(150);
  assert.equal(page.dialog(), null, "nothing opened by itself");
  assert.equal(usageReads(page, 2), afterClose, "nothing read again for a closed review");
  // Opened again, then on to version 1 while version 2's check is out: what comes back is version 2's only.
  core.state.usage.read = false;
  page.button("Review version 2", page.card("usage")).click();
  await until(() => page.dialog()?.querySelector(".home-bg-unread"), "version 2 not offered", page);
  const check2 = await checkReady(page);
  const late2 = page.hold("GET", "/api/widgets/usage/versions/2");
  check2.click();
  await until(() => late2.taken, "asked again", page);
  await menu(page, page.card("usage"), "View definition");
  await until(() => /Version 1/.test(words(page.dialog()?.querySelector("h2, .modal-title"))), "version 1", page);
  core.state.usage.read = true;
  late2.release();
  await tick(150);
  assert.match(words(page.dialog().querySelector("h2, .modal-title")), /Version 1/, "still version 1");
  assert.equal(page.dialog().querySelector(".home-bg-unread"), null, "version 2's wait is not version 1's");
  assert.equal(page.dialog().querySelector(".home-bg-accounts"), null, "nor version 2's accounts");
  assert.deepEqual(triesAndEnables(page), [], "nothing tried or enabled for either version by itself");
  assert.deepEqual(page.errors, []);
});

test("2-1w · Core still can't offer it after the reader has read: read again by itself a few times at most, then it says to check later", async (t) => {
  const core = chainCore();
  unreadUsage(core);
  core.state.usage.read = true;
  core.state.usage.observedAt = new Date(Date.now() - 60_000).toISOString();
  core.draft("usage", usageSpec({ spec: 2 }));
  // As a Core that keeps saying its reader hasn't read them, whatever the allowances say.
  const handle = core.handle;
  core.handle = (method, route, body) => {
    const answer = handle(method, route, body);
    if (method !== "GET" || !/^\/widgets\/usage\/versions\/1$/.test(route) || !answer?.body?.offer) return answer;
    const { offer: _offer, ...rest } = answer.body;
    return { ...answer, body: { ...rest, offerError: { error: "quota_unread", message: "quota_unread: claude-swap's accounts have not been read yet; try the widget first" } } };
  };
  const page = await openHome(core, { allowances: true });
  t.after(page.close);
  page.button("Review", await until(() => page.card("usage"), "the usage draft", page)).click();
  await until(() => page.dialog()?.querySelector(".home-bg-unread"), "not offered", page);
  // Read at a time the review hadn't seen: read again at once, and once for each new reading after, three in all.
  await until(() => usageReads(page) === 2, "read again for the reading already there", page);
  for (let i = 1; i <= 5; i++) {
    readerReads(page, core, new Date(Date.now() + i * 300_000).toISOString());
    await tick(120);
  }
  assert.equal(usageReads(page), 4, "three reads again by itself, no more");
  assert.match(words(page.dialog().querySelector(".home-bg-unread")), /Still not read\. The quota reader reads every 5 minutes: check again in a while\./);
  assert.equal(page.button("Check again", page.dialog()).disabled, false, "the user can still check");
  assert.deepEqual(triesAndEnables(page), []);
  assert.deepEqual(page.errors, []);
});

test("2-1w · in Chinese: a usage version the quota reader hasn't read yet, checked again in place", async (t) => {
  const core = chainCore();
  unreadUsage(core);
  core.draft("usage", usageSpec({ spec: 2 }));
  const page = await openHome(core, { allowances: true, language: "zh-Hans" });
  t.after(page.close);
  page.button("审阅", await until(() => page.card("usage"), "the usage draft", page)).click();
  const block = await until(() => page.dialog()?.querySelector(".home-bg-unread"), "unread in Chinese", page);
  assert.match(words(block), /额度读取器还没读到这些账号，所以 Core 还说不出这一版会读什么。读到后这里会自动再检查一次，也可以点「重新检查」。在那之前不会试读或启用，之后仍要你确认账号。/);
  assert.match(words(block), /之后仍要你确认账号。额度读取器正在读取这些账号。/, "one Chinese sentence after another, no space between");
  assert.ok(page.button("试读一次", page.dialog()).disabled);
  page.button("重新检查", page.dialog()).click();
  await until(() => !page.button("重新检查", page.dialog()).disabled, "checked", page);
  readerReads(page, core);
  await until(() => page.dialog()?.querySelector(".home-bg-accounts"), "the accounts", page);
  assert.ok(!page.button("试读一次", page.dialog()).disabled, "tried by the user now");
  assert.deepEqual(triesAndEnables(page), []);
  assert.deepEqual(page.errors, []);
});

test("2-1w · in Chinese: each step, the requests, both buttons, a step's failure and a trial run elsewhere", async (t) => {
  const core = chainCore();
  core.draft("city", chainSpec({ title: "按城市查天气" }));
  const page = await openHome(core, { language: "zh-Hans" });
  t.after(page.close);
  const dialog = await openChain(page, "city", "审阅");
  const steps = [...dialog.querySelectorAll(".home-bg-steps > li")];
  assert.deepEqual(stepLines(steps[0]).map(words),
    ["name ← 输入 city = Berlin", "count = 1（固定值）", "lat: 数字 -90 到 90", "lon: 数字 -180 到 180"]);
  assert.match(words(steps[0]), /复用 24 小时后再读/);
  assert.equal(words(steps[1].querySelector(".home-bg-step-name")), "2. source · 显示的数据");
  assert.deepEqual(stepLines(steps[1]).map(words), ["lat ← geo 保留的 lat", "lon ← geo 保留的 lon"]);
  // The Chinese words of each line are never in code: a fixed-width face may have no Han at all (the Chromium check
  // looks at the faces drawn); only the names and values are.
  assert.deepEqual([...steps[0].querySelectorAll(".home-bg-step-sends > li")].map(codes), [["name", "city", "Berlin"], ["count", "1"], ["lat"], ["lon"]]);
  assert.deepEqual(stepLines(steps[1]).map(codes), [["lat", "geo", "lat"], ["lon", "geo", "lon"]]);
  assert.deepEqual([...dialog.querySelectorAll("code")].map(words).filter((text) => HAN.test(text)), []);
  assert.match(words(dialog), /请求次数\s*每 30 分钟 · 复用保留值时约 49 次\/天，最多 96 次\/天\s*试读一次发 2 个请求；立即刷新一次发 2 个请求/);
  assert.match(words(dialog), /请先试读一次：启用要用这次显示范围的试读，30 分钟内有效，只能用一次。/);
  assert.ok(page.button("启用定时更新（每 30 分钟，约 49 次/天）", dialog).disabled);
  // A step that kept nothing: said by step, and nothing more was sent.
  core.state.sources.set(`${WEATHER}/v1/geocode`, { json: { results: [] } });
  page.button("试读一次（发出 2 个请求）", dialog).click();
  await until(() => /试读没有读到：步骤 geo：某一步要保留的值不在它的回答里。/.test(words(page.dialog())), "the step's failure", page);
  assert.deepEqual([...page.dialog().querySelectorAll(".home-bg-trial-steps li")].map(words), ["geo（weather.example.test）：某一步要保留的值不在它的回答里"]);
  assert.deepEqual(core.state.reads.map((r) => r.path), ["/v1/geocode"]);
  // Tried by another page now.
  core.state.trials.clear();
  core.state.trying.add("city#1");
  page.button("试读一次（发出 2 个请求）", page.dialog()).click();
  await until(() => /它正在试读，那次的结果只回到发起试读的页面；这个页面不会再发请求。等那次结束后再试读。/.test(words(page.dialog())), "trial_running in Chinese", page);
  // A good trial, then its ID used elsewhere.
  core.state.trying.clear();
  core.state.trials.clear();
  sources(core);
  page.button("试读一次（发出 2 个请求）", page.dialog()).click();
  const enable = await until(() => enabled(page, "启用定时更新（每 30 分钟，约 49 次/天）"), "enable", page);
  core.state.trialIds.forEach((tried) => (tried.used = true));
  enable.click();
  await until(() => /没有启用：这次试读已经用来启用过一次：请重新试读。已重新读取。/.test(words(page.dialog())), "trial_used in Chinese", page);
  assert.equal(page.sent("POST", "/enable").length, 1);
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

test("2-1w · Settings: a chain's run limits are their own group, saved against their own version; a conflict keeps yours", async (t) => {
  const core = widgetCore({ specs: [1, 2] });
  const page = await openSettings(core);
  t.after(page.close);
  const group = await until(() => page.document.querySelector(".widget-run-limits"), "the run limits", page);
  assert.match(words(group), /Limits for reads in steps/);
  assert.match(words(group), /Steps in a run/);
  assert.match(words(group), /Run timeout/);
  assert.match(words(group), /Answers in a run/);
  setRange(page, "widget-run-maxSteps", 4);
  page.button("Save step limits").click();
  await until(() => /Saved\./.test(words(page.document.querySelector(".widget-run-limits"))), "saved", page);
  assert.deepEqual(page.sent("PUT", "/api/widgets/run-limits")[0].body, { version: 0, maxSteps: 4, runTimeoutSeconds: 45, maxRunKiB: 2048 });
  assert.equal(page.sent("PUT", "/api/widgets/limits").length, 0, "the widget limits are not written with them");
  assert.equal(core.state.limits.version, 1);
  // Saved elsewhere meanwhile: Core's values read again, the user's own change kept to save again.
  const scrolled = [];
  page.window.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.className); };
  core.handle("PUT", "/widgets/run-limits", { version: 1, maxSteps: 4, runTimeoutSeconds: 60, maxRunKiB: 2048 });
  setRange(page, "widget-run-maxRunKiB", 4096);
  page.button("Save step limits").click();
  await until(() => /The step limits changed meanwhile and were read again\. Save again to apply yours\./.test(words(page.document.body)), "the conflict", page);
  // Said as an alert under the group's name, above its sliders (not at its foot, where a page's save bar sits), and
  // brought into view.
  const said = page.document.querySelector(".widget-run-limits .widget-run-error");
  assert.equal(said.getAttribute("role"), "alert");
  assert.equal(said.previousElementSibling, page.document.querySelector(".widget-run-limits > .settings-row"), "right under the group's name");
  assert.ok(said.nextElementSibling.querySelector('input[name="widget-run-maxSteps"]'), "before the sliders");
  assert.deepEqual(scrolled, ["inline-error widget-run-error"]);
  assert.equal(page.document.querySelector('input[name="widget-run-maxRunKiB"]').value, "4096", "the user's change kept, not saved by itself");
  assert.equal(page.sent("PUT", "/api/widgets/run-limits").length, 2);
  // Refused again for the same reason: said anew (a new alert, read out again) and brought into view again.
  core.handle("PUT", "/widgets/run-limits", { version: 2, maxSteps: 4, runTimeoutSeconds: 75, maxRunKiB: 2048 });
  page.button("Save step limits").click();
  await until(() => { const now = page.document.querySelector(".widget-run-error"); return now && now !== said; }, "said again", page);
  assert.equal(scrolled.length, 2);
  page.button("Save step limits").click();
  await until(() => core.state.runLimitsStored?.maxRunKiB === 4096, "saved again", page);
  assert.equal(core.state.runLimitsStored.runTimeoutSeconds, 75, "the other change stays");
  assert.equal(page.sent("PUT", "/api/widgets/run-limits").length, 4);
  assert.equal(page.document.querySelector(".widget-run-error"), null, "saved: nothing left to say");
  assert.deepEqual(page.errors, []);
});

test("2-1w · Settings: a later Core's run-limit fields are sent back as read; one this Core keeps aside stays", async (t) => {
  const core = widgetCore({ specs: [1, 2] });
  // Saved by a later Core: one field this Core keeps aside unread, one a later Core reads.
  core.state.runLimitsStored = { version: 3, maxSteps: 3, runTimeoutSeconds: 45, maxRunKiB: 2048, transformMemoryMiB: 99 };
  const page = await openSettings(core);
  t.after(page.close);
  await until(() => page.document.querySelector(".widget-run-limits"), "the run limits", page);
  setRange(page, "widget-run-runTimeoutSeconds", 90);
  page.button("Save step limits").click();
  await until(() => core.state.runLimitsStored.version === 4, "saved", page);
  assert.deepEqual(page.sent("PUT", "/api/widgets/run-limits")[0].body, { version: 3, maxSteps: 3, runTimeoutSeconds: 90, maxRunKiB: 2048 },
    "only the fields this Core reads: it refuses any other");
  assert.equal(core.state.runLimitsStored.transformMemoryMiB, 99, "Core keeps the later Core's field");
  page.close();
  // A later Core that reads one more field: the page sends it back as it read it.
  core.state.laterRunLimits = ["transforms"];
  core.state.runLimitsStored = { ...core.state.runLimitsStored, transforms: "off" };
  const later = await openSettings(core);
  t.after(later.close);
  await until(() => later.document.querySelector(".widget-run-limits"), "the run limits", later);
  setRange(later, "widget-run-maxSteps", 2);
  later.button("Save step limits").click();
  await until(() => core.state.runLimitsStored.version === 5, "saved", later);
  assert.deepEqual(later.sent("PUT", "/api/widgets/run-limits")[0].body, { version: 4, maxSteps: 2, runTimeoutSeconds: 90, maxRunKiB: 2048, transforms: "off" });
  assert.equal(core.state.runLimitsStored.transforms, "off");
  assert.deepEqual(later.errors, []);
});

test("2-1w · Settings on a Core before run limits shows the widget limits only", async (t) => {
  const core = widgetCore();
  const page = await openSettings(core);
  t.after(page.close);
  await until(() => page.sent("GET", "/api/widgets/run-limits").length === 1, "asked once", page);
  await tick(80);
  assert.equal(page.document.querySelector(".widget-run-limits"), null);
  assert.ok(page.document.querySelector(".widget-limits"));
  assert.equal(page.document.querySelector(".inline-error"), null, "an older Core is no error");
  assert.deepEqual(page.errors, []);
});

// R-114 (design r2 §5.4 3, §6.4, W0–W8; PR 2-4 a61309c5 ≡ 54d02d95): a version that runs code on what it reads. Its code
// is shown whole, as text; it is tried and enabled only while Core says code runs here, which no platform does yet:
// `ready` is this stand-in's alone (`platform: "open"`), never the page's to open.
const codeCore = (options = {}) => chainCore({ code: true, ...options });
const openCode = (core) => { core.state.platform = "open"; return core; };
const TRY_CODE = "Try and run this code once (sends 2 requests, starts 1 process)";
const OUT = { output: { metrics: [{ label: "Now", value: 6.5, unit: "°C", decimals: 1 }, { label: "Now (°F)", value: 43.7, unit: "°F", decimals: 0 }], point: 6.5 } };
const sha8 = (code = CODE_TEXT) => codeDigest(code).slice(0, 8);
/** The trial's body for a version that runs code: the offer shown, and the digest of the code shown. */
const codeScope = (offer) => ({ ...scopeOf(offer), runCode: { sha256: offer.transform.sha256 } });
function enableCodeNow(core, id, version = 1) {
  const offer = offerOf(core, id, version);
  const trial = core.handle("POST", `/widgets/${id}/versions/${version}/trial`, codeScope(offer));
  assert.ok(trial.body.trialId, JSON.stringify(trial.body));
  const answer = core.handle("POST", `/widgets/${id}/enable`, { version, ...scopeOf(offer), trialId: trial.body.trialId });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  core.state.trials.clear();
  core.state.reads.length = 0;
  return core.state.widgets.get(id);
}
const codeOf = (dialog) => dialog.querySelector(".home-bg-code");
const gateOf = (dialog) => dialog.querySelector(".home-bg-gate")?.dataset.gate ?? null;

test("R-114 · W1/W2 · code is shown all of it, as text: its bytes, digest, what it takes and returns, and why it can't run here", async (t) => {
  const core = codeCore();
  core.draft("code", codeSpec());
  const page = await openHome(core);
  t.after(page.close);
  const dialog = await openChain(page, "code");
  assert.equal(dialog.querySelector(".home-bg-format"), null, "this page reviews it");
  assert.match(described(page, dialog), /^This version runs code on what it reads\. Read all of it here: while this Core can't run code, it can't be tried, enabled or resumed\.$/);
  const section = codeOf(dialog);
  assert.ok(section, "its code");
  // After the steps and the requests, before the changes (§5.4: steps, requests, code, diff).
  assert.ok(dialog.querySelector(".home-bg-facts").compareDocumentPosition(section) & page.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(words(section.querySelector(".home-bg-code-facts")), `JavaScript · ${codeBytes(CODE_TEXT)} bytes · sha256 ${sha8()}`);
  assert.equal(section.dataset.sha256, sha8());
  assert.deepEqual([...section.querySelectorAll("[data-field]")].map(words).sort(), [
    "lat ← lat kept by geo", "now ← the source's answer at /current/temp", "past ← this widget's own history, oldest first (empty in a trial)"]);
  assert.match(words(section), /Nothing else: no address, header, key, account, other widget or Brief, and no network or files\./);
  // As Core checks what code returns (transform.rs `shown`): 1 to 6 metrics, each value a finite number or 1 to 40
  // characters, its line and its history point each optional.
  assert.match(words(section), /It returns\s*1 to 6 metrics, each a label, a value \(a finite number, or a short text of up to 40 characters\) and an optional unit; optionally, one line of up to 500 points and one number for its history\. Nothing else, at most 256 KiB\./);
  assert.match(words(section), /Each run\s*One process, started and stopped by Core: up to 500 ms and 64 MiB, its input at most 1,024 KiB\./);
  // All of it, unfolded, as the text it is.
  const pre = section.querySelector("pre.home-bg-code-text");
  assert.equal(pre.textContent, `${CODE_TEXT}\n`);
  assert.equal(pre.closest("details"), null, "not folded");
  assert.equal(pre.tabIndex, 0, "scrolled by keyboard too");
  assert.match(words(section), /Shown as text only: this page never runs it\./);
  // Why it can't run here, and both buttons say what they would do but stay off.
  assert.equal(gateOf(dialog), "unsupported");
  assert.match(words(dialog.querySelector(".home-bg-gate")), /^Code doesn't run on this platform yet\. Read it here; it can't be tried, enabled or resumed until a Core release opens it\.$/);
  const tryCode = page.button(TRY_CODE, dialog);
  const enable = page.button(ENABLE_CHAIN, dialog);
  assert.ok(tryCode?.disabled && enable?.disabled);
  assert.equal(tryCode.getAttribute("aria-describedby"), dialog.querySelector(".home-bg-gate").id);
  // Scrolling, selecting or copying the code confirms nothing; pressing the buttons every way sends nothing.
  pre.scrollTop = 40;
  pre.dispatchEvent(new page.window.Event("copy", { bubbles: true }));
  await pressEveryWay(page, tryCode);
  await pressEveryWay(page, enable);
  assert.deepEqual(triesAndEnables(page), []);
  assert.equal(core.state.reads.length, 0);
  assert.match(words(dialog), /Try it once first: that runs this code once, on what it reads now\./);
  assert.doesNotMatch(words(dialog), /NaN|undefined|\[object/);
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("R-114 · code that looks like markup stays text: nothing in it is drawn or run", async (t) => {
  const core = codeCore();
  const hostile = 'function transform(input) { return { metrics: [] }; }\n// </pre><img src="x" onerror="window.__ran=1"><script>window.__ran=2</script>\n';
  core.draft("odd", codeSpec({ transform: { lang: "js", fields: { now: { path: "/current/temp" } }, code: hostile } }));
  const page = await openHome(core);
  t.after(page.close);
  const dialog = await openChain(page, "odd");
  const pre = codeOf(dialog).querySelector("pre");
  assert.equal(pre.textContent, `${hostile}\n`, "every character, the empty last line included");
  assert.equal(dialog.querySelector("img, script, iframe, object"), null);
  await tick(60);
  assert.equal(page.window.__ran, undefined);
  assert.deepEqual(page.errors, []);
});

test("R-114 · W4/W5 · each reason no code runs is said apart, and none of them tries, enables or reads anything", async (t) => {
  const core = codeCore();
  core.draft("code", codeSpec());
  const handle = core.handle;
  let named = true;
  let word = null;
  core.handle = (method, where, body) => {
    const answer = handle(method, where, body);
    if (where === "/widgets" && answer) {
      if (!named) delete answer.body.capabilities;
      else if (word) answer.body.capabilities.transforms = word;
    }
    return answer;
  };
  const page = await openHome(core);
  t.after(page.close);
  let revision = 0;
  const look = async (gate, text) => {
    page.window.renderHome({ widgetsRevision: ++revision });
    await tick(60);
    const dialog = await openChain(page, "code");
    assert.equal(gateOf(dialog), gate, gate);
    assert.match(words(dialog.querySelector(".home-bg-gate")), text);
    assert.ok(codeOf(dialog), "its code is still shown");
    for (const button of [...dialog.querySelectorAll(".modal-actions button")].slice(1)) {
      assert.ok(button.disabled, `${gate}: ${words(button)}`);
      await pressEveryWay(page, button);
    }
    page.button("Close", page.dialog().querySelector(".modal-actions")).click();
    await until(() => !page.dialog(), "closed", page);
  };
  await look("unsupported", /Code doesn't run on this platform yet/);
  openCode(core);
  core.state.runLimitsStored = { transforms: "off" };
  await look("off", /^Code is turned off in Settings → Home widgets\. Turn it on there to try this version; a widget it paused stays paused until you resume it\.$/);
  core.state.runLimitsStored = null;
  core.state.runner = "missing";
  await look("missing", /^This Core's code runner isn't there or can't be read, so no code runs\. Reinstall or update Core\.$/);
  core.state.runner = "untrusted";
  await look("untrusted", /^This Core's code runner isn't the one its release trusts, so no code runs\. Reinstall Core\.$/);
  core.state.runner = "ok";
  word = "paused-for-maintenance";
  await look("unknown", /^This Core says code can't run now \(paused-for-maintenance\)\.$/);
  // A Core that names no capabilities reads spec 1 only: Core's side is behind, and the code is still shown as text.
  word = null;
  named = false;
  page.window.renderHome({ widgetsRevision: ++revision });
  await tick(60);
  page.button("Review", await until(() => page.card("code"), "the card", page)).click();
  const old = await until(() => page.dialog()?.querySelector(".home-bg-format") && page.dialog(), "the old Core's review", page);
  assert.equal(old.querySelector(".home-bg-format").dataset.side, "core");
  assert.equal(codeOf(old).querySelector("pre").textContent, `${CODE_TEXT}\n`);
  assert.equal(gateOf(old), null, "the side behind says it once");
  for (const button of [...old.querySelectorAll(".modal-actions button")].slice(1)) await pressEveryWay(page, button);
  assert.deepEqual(triesAndEnables(page), []);
  assert.equal(core.state.reads.length, 0);
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("R-114 · W4 · on the Core before code (2-1) a version with code is read only, its code shown as text", async (t) => {
  const core = chainCore();
  core.draft("code", codeSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("code"), "the card", page)).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-format") && page.dialog(), "the review", page);
  assert.equal(dialog.querySelector(".home-bg-format").dataset.side, "code");
  assert.match(described(page, dialog), /its code is shown below as text\.$/);
  assert.equal(codeOf(dialog).querySelector("pre").textContent, `${CODE_TEXT}\n`);
  assert.equal(words(codeOf(dialog).querySelector(".home-bg-code-facts")), `JavaScript · ${codeBytes(CODE_TEXT)} bytes · sha256 ${sha8()}`, "counted and digested here");
  for (const button of [...dialog.querySelectorAll(".modal-actions button")].slice(1)) await pressEveryWay(page, button);
  assert.deepEqual(triesAndEnables(page), []);
  assert.deepEqual(page.errors, []);
});

test("R-114 · W3 · ready (stand-in only): one trial sends the offer shown and the code's digest; Enable sends once with its trialId", async (t) => {
  const core = openCode(codeCore());
  core.draft("code", codeSpec());
  // A metric's value may be a short text too (transform.rs `shown`): shown as it is.
  core.state.outputs.set("code", { output: { ...OUT.output, metrics: [...OUT.output.metrics, { label: "Sky", value: "light rain" }] } });
  const page = await openHome(core);
  t.after(page.close);
  const dialog = await openChain(page, "code");
  assert.equal(gateOf(dialog), null);
  assert.match(described(page, dialog), /^Check what it reads and the code it runs on that\. Trying runs the code once; enabling runs it on every update\.$/);
  const offer = offerOf(core, "code");
  // While the trial is out, no press sends another.
  const held = page.hold("POST", "/api/widgets/code/versions/1/trial");
  const tryCode = page.button(TRY_CODE, dialog);
  tryCode.click();
  await until(() => held.taken, "the trial asked", page);
  await pressEveryWay(page, page.button(TRY_CODE, page.dialog()));
  await pressEveryWay(page, page.button(ENABLE_CHAIN, page.dialog()));
  assert.equal(page.sent("POST", "/trial").length, 1, "one trial");
  assert.ok(page.button(TRY_CODE, page.dialog()).disabled);
  held.release();
  await until(() => page.dialog().querySelector(".home-bg-trial-view"), "the trial", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/code/versions/1/trial")[0].body, codeScope(offer), "the scope shown and the code's digest");
  assert.equal(offer.transform.sha256, codeDigest(CODE_TEXT));
  assert.match(words(page.dialog().querySelector(".home-bg-trial-view")), /Now\s*6\.5\s*°C/);
  assert.match(words(page.dialog().querySelector(".home-bg-trial-view")), /Sky\s*light rain/);
  assert.match(words(page.dialog().querySelector(".home-bg-output pre")), /"label": "Now \(°F\)"/);
  const ready = await until(() => enabled(page, ENABLE_CHAIN), "Enable after the trial", page);
  ready.click();
  ready.click();
  await until(() => !page.dialog(), "enabled", page);
  assert.equal(page.sent("POST", "/api/widgets/code/enable").length, 1);
  assert.deepEqual(page.sent("POST", "/api/widgets/code/enable")[0].body, { version: 1, ...scopeOf(offer), trialId: [...core.state.trialIds.keys()][0] });
  await until(() => page.card("code")?.getAttribute("data-state") === "active", "on", page);
  await tick(120);
  assert.equal(page.sent("POST", "/trial").length, 1, "nothing sent again by itself");
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("R-114 · W3 · a trial whose code failed says why and what the runner said, as text, and enables nothing", async (t) => {
  const core = openCode(codeCore());
  core.draft("code", codeSpec());
  core.state.outputs.set("code", { fail: "transform_script", detail: "TypeError: c is <b>undefined</b> at transform (line 3)" });
  const page = await openHome(core);
  t.after(page.close);
  const dialog = await openChain(page, "code");
  page.button(TRY_CODE, dialog).click();
  const failed = await until(() => page.dialog().querySelector("[data-code-failed]"), "the failure", page);
  assert.equal(failed.dataset.codeFailed, "transform_script");
  assert.equal(words(failed), "It read, but its code failed: its code threw an error. Home would keep showing the last data.");
  const detail = page.dialog().querySelector(".home-bg-code-detail");
  assert.match(words(detail), /^What the runner said \(keys redacted\)/);
  assert.equal(detail.querySelector("pre").textContent, "TypeError: c is <b>undefined</b> at transform (line 3)");
  assert.equal(detail.querySelector("b"), null, "text, never markup");
  assert.deepEqual([...page.dialog().querySelectorAll(".home-bg-trial-steps li")].map(words), ["geo on weather.example.test kept lat = 52.52, lon = 13.41"]);
  assert.equal(page.dialog().querySelector(".home-bg-trial-view"), null, "nothing to show");
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled);
  await pressEveryWay(page, page.button(ENABLE_CHAIN, page.dialog()));
  assert.equal(page.sent("POST", "/enable").length, 0);
  // Past its time limit: no detail, as Core gives none.
  core.state.outputs.set("code", { fail: "transform_deadline" });
  core.state.trials.clear();
  (await until(() => enabled(page, TRY_CODE), "Try again", page)).click();
  await until(() => page.dialog().querySelector('[data-code-failed="transform_deadline"]'), "the deadline", page);
  assert.match(words(page.dialog()), /It read, but its code failed: its code ran past its time limit\./);
  assert.equal(page.dialog().querySelector(".home-bg-code-detail"), null);
  assert.deepEqual(page.errors, []);
});

test("R-114 · W6 · refusals: code can't run as tried or enabled (the trial kept), its code changed as it read, its trial used", async (t) => {
  const core = openCode(codeCore());
  core.draft("code", codeSpec());
  core.state.outputs.set("code", OUT);
  const page = await openHome(core);
  t.after(page.close);
  await openChain(page, "code");
  // The runner went missing after the list was read: Core refuses before reading; the list is read again.
  core.state.runner = "missing";
  const lists = page.sent("GET", "/api/widgets").length;
  page.button(TRY_CODE, page.dialog()).click();
  await until(() => /The trial didn't read: this Core's code runner isn't there or can't be read\./.test(words(page.dialog())), "runner_missing said", page);
  await until(() => page.sent("GET", "/api/widgets").length > lists, "the list read again", page);
  await until(() => gateOf(page.dialog()) === "missing", "the gate", page);
  assert.ok(page.button(TRY_CODE, page.dialog()).disabled);
  assert.equal(core.state.reads.length, 0, "nothing read");
  // Back: tried; then untrusted as it is enabled. Core says so before it takes the trial's ID, which still enables it.
  core.state.runner = "ok";
  page.window.renderHome({ widgetsRevision: 1 });
  core.state.trials.clear();
  (await until(() => enabled(page, TRY_CODE), "Try again", page)).click();
  const enable = await until(() => enabled(page, ENABLE_CHAIN), "Enable", page);
  core.state.runner = "untrusted";
  enable.click();
  await until(() => /Not done: this Core's code runner isn't the one its release trusts/.test(words(page.dialog())), "runner_untrusted said", page);
  await until(() => gateOf(page.dialog()) === "untrusted", "the gate", page);
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled, "not while it can't run");
  assert.ok(page.dialog().querySelector(".home-bg-trial-view"), "the trial stands");
  core.state.runner = "ok";
  page.window.renderHome({ widgetsRevision: 2 });
  (await until(() => enabled(page, ENABLE_CHAIN), "Enable with the same trial", page)).click();
  await until(() => !page.dialog(), "enabled", page);
  const sent = page.sent("POST", "/api/widgets/code/enable");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.trialId, sent[1].body.trialId, "the same trial, taken once");
  assert.equal(page.sent("POST", "/trial").length, 2);
  assert.deepEqual(page.errors, []);
});

test("R-114 · W6 · code changed as it was tried: the trial enables nothing, and the review shows the code now and asks again", async (t) => {
  const core = openCode(codeCore());
  core.draft("code", codeSpec());
  core.state.outputs.set("code", OUT);
  const page = await openHome(core);
  t.after(page.close);
  await openChain(page, "code");
  const changed = `${CODE_TEXT}\n// changed`;
  // As the last step reads, Core's offer names other code (a stand-in for any change of what the trial confirmed).
  core.state.duringTrial = (read, index) => {
    if (index === 1) core.state.widgets.get("code").versions[0].spec.transform.code = changed;
  };
  page.button(TRY_CODE, page.dialog()).click();
  await until(() => /Its code changed since you saw it \(sha256 [0-9a-f]{8} → [0-9a-f]{8}\)\. Read it again: a trial confirms the code shown now\./.test(words(page.dialog())), "changed said", page);
  assert.match(words(page.dialog()), new RegExp(`sha256 ${sha8()} → ${sha8(changed)}`));
  assert.equal(codeOf(page.dialog()).querySelector("pre").textContent, `${changed}\n`, "the code now");
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled);
  core.state.duringTrial = null;
  core.state.trials.clear();
  (await until(() => enabled(page, TRY_CODE), "Try again", page)).click();
  await until(() => enabled(page, ENABLE_CHAIN), "Enable after the new trial", page);
  assert.deepEqual(page.sent("POST", "/trial").map((r) => r.body.runCode.sha256), [codeDigest(CODE_TEXT), codeDigest(changed)]);
  // Used already, by another page: tried again.
  core.state.trialIds.forEach((tried) => (tried.used = true));
  page.button(ENABLE_CHAIN, page.dialog()).click();
  await until(() => /Not enabled: this trial has enabled it once already: try it once more\. It was read again\./.test(words(page.dialog())), "trial_used", page);
  assert.ok(page.button(ENABLE_CHAIN, page.dialog()).disabled);
  // A late answer for a review closed meanwhile enables nothing.
  core.state.trials.clear();
  const held = page.hold("POST", "/api/widgets/code/versions/1/trial");
  (await until(() => enabled(page, TRY_CODE), "Try again", page)).click();
  await until(() => held.taken, "asked", page);
  page.button("Close", page.dialog().querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);
  held.release();
  await tick(120);
  assert.equal(page.sent("POST", "/enable").length, 1);
  assert.deepEqual(page.errors, []);
});

test("R-114 · W2 · beside the version running: + and − for its code and fields, and its lines against the running code", async (t) => {
  const core = openCode(codeCore());
  core.state.outputs.set("code", OUT);
  core.state.outputs.set("plain", OUT);
  core.draft("code", codeSpec());
  enableCodeNow(core, "code");
  const next = CODE_TEXT.replace("  const c = input.now;", "  const c = input.now ?? input.lat;");
  core.draft("code", codeSpec({ transform: { lang: "js", fields: { now: { path: "/current/temp" }, lat: { keep: "geo.lat" }, when: { path: "/current/time" } }, code: next } }));
  // A chain running no code, and a version of it that runs some.
  core.draft("plain", chainSpec({ title: "Plain" }));
  enableChainNow(core, "plain");
  core.draft("plain", codeSpec({ title: "Plain" }));
  const page = await openHome(core);
  t.after(page.close);
  await openChain(page, "code", "Review version 2");
  const marks = () => [...page.dialog().querySelectorAll(".home-bg-chain-diff li")].map(words);
  assert.deepEqual(marks().filter((line) => /code/i.test(line)), [
    `± Its code: sha256 ${sha8()} → ${sha8(next)}`, "+ Its code takes when", "− Its code no longer takes past"]);
  const section = codeOf(page.dialog());
  assert.equal(words(section.querySelector("h5")), "Its code, all of it, against version 1's");
  const diff = section.querySelector("pre.is-diff");
  assert.deepEqual([...diff.querySelectorAll(".is-add")].map((line) => line.textContent.trim()), ["+  const c = input.now ?? input.lat;"]);
  assert.deepEqual([...diff.querySelectorAll(".is-del")].map((line) => line.textContent.trim()), ["−  const c = input.now;"]);
  assert.equal(diff.querySelectorAll(":scope > span").length, CODE_TEXT.split("\n").length + 1, "every line of it, and the one it replaces");
  page.button("Keep version 1", page.dialog()).click();
  await until(() => !page.dialog(), "closed", page);
  await openChain(page, "plain", "Review version 2");
  assert.ok(marks().includes(`+ Runs code (sha256 ${sha8()}, ${codeBytes(CODE_TEXT)} bytes)`), marks().join(" | "));
  assert.equal(words(codeOf(page.dialog()).querySelector("h5")), "Its code, all of it: version 1 runs none");
  assert.equal(codeOf(page.dialog()).querySelector("pre").textContent, `${CODE_TEXT}\n`);
  assert.deepEqual(page.errors, []);
});

test("R-114 · the card: paused because code couldn't run, its data kept and no Resume until it can; a started refresh says how it ended", async (t) => {
  const core = openCode(codeCore());
  core.state.outputs.set("code", OUT);
  core.draft("code", codeSpec());
  core.run(enableCodeNow(core, "code"));
  core.draft("city", chainSpec());
  core.run(enableChainNow(core, "city"));
  // Turned off in the run limits (partial: the switch alone): code widgets pause, chains go on.
  assert.equal(core.handle("PUT", "/widgets/run-limits", { version: 0, transforms: "off" }).status, 200);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("code")?.querySelector(".home-bg-state") && page.card("code"), "the paused card", page);
  assert.equal(card.getAttribute("data-state"), "paused");
  assert.equal(page.card("city").getAttribute("data-state"), "active", "a chain goes on");
  assert.match(words(card.querySelector(".home-bg-state")), /^Paused: code can't run on this Core now; its last data stays below\.$/);
  assert.equal(card.querySelector(".home-bg-state").dataset.code, "off");
  assert.match(words(card.querySelector(".home-bg-data")), /Now\s*6\.5\s*°C/);
  assert.equal(page.button("Resume", card), undefined, "no Resume on the card");
  card.querySelector(".home-summary-more button[aria-expanded]").click();
  assert.deepEqual([...card.querySelectorAll(".home-summary-more-list button")].map(words), ["View definition", "Delete"], "nor in More");
  card.querySelector(".home-summary-more button[aria-expanded]").click();
  // On again: nothing resumes by itself; the user resumes it.
  assert.equal(core.handle("PUT", "/widgets/run-limits", { version: 1, transforms: "on" }).status, 200);
  page.window.renderHome({ widgetsRevision: 1 });
  const resume = await until(() => page.button("Resume", page.card("code")), "Resume offered", page);
  assert.match(words(page.card("code").querySelector(".home-bg-state")), /^Paused when its code couldn't run\. Code runs here now: Resume reads it again\.\s*Resume$/);
  await tick(150);
  assert.equal(page.sent("POST", "/api/widgets/code/resume").length, 0, "not resumed by itself");
  resume.click();
  await until(() => page.card("code")?.getAttribute("data-state") === "active", "resumed", page);
  // A refresh Core started whose code failed: said, the last data kept, never as updated.
  core.state.outputs.set("code", { fail: "transform_script", detail: "boom" });
  core.state.widgets.get("code").snapshot.observedAt = new Date(Date.now() - 120_000).toISOString();
  page.window.renderHome({ widgetsRevision: 2 });
  await tick(60);
  page.card("code").querySelector(".home-bg-refresh").click();
  await until(() => /This refresh didn't update it: its code threw an error\. Showing the last data\./.test(words(page.card("code"))), "the failure", page);
  assert.doesNotMatch(words(page.card("code")), /Updated\./);
  assert.match(words(page.card("code").querySelector(".home-bg-data")), /Now\s*6\.5\s*°C/);
  // And one that worked.
  core.state.outputs.set("code", { output: { metrics: [{ label: "Now", value: 7.25, unit: "°C", decimals: 1 }], point: 7.25 } });
  core.state.widgets.get("code").retryAt = null;
  page.card("code").querySelector(".home-bg-refresh").click();
  await until(() => /Updated\./.test(words(page.card("code"))), "updated", page);
  // The runner gone while it runs: no refresh, no Resume, and the card says why.
  core.state.runner = "missing";
  page.window.renderHome({ widgetsRevision: 3 });
  await until(() => /It runs code, which this Core can't run now\./.test(words(page.card("code"))), "can't run", page);
  assert.ok(page.card("code").querySelector(".home-bg-refresh").disabled);
  assert.ok(!page.card("city").querySelector(".home-bg-refresh").disabled, "a chain's refresh as before");
  assert.deepEqual(page.errors, []);
});

test("R-114 · Settings: the code switch and limits where Core names them; saved as read with yours, a conflict wipes nothing", async (t) => {
  const core = codeCore();
  const page = await openSettings(core);
  t.after(page.close);
  const group = await until(() => page.document.querySelector(".widget-code-switch") && page.document.querySelector(".widget-run-limits"), "the code switch", page);
  const toggle = group.querySelector('button[role="switch"]');
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  assert.equal(words(page.document.getElementById(toggle.getAttribute("aria-labelledby"))), "Run widgets' code");
  assert.match(words(group), /Turning it off pauses each widget that runs code at once, keeping its last data; widgets that only read go on\. Turning it on resumes none: resume each on Home\./);
  assert.match(words(group), /Code doesn't run on this platform yet: this switch changes nothing until a Core release opens it\./);
  for (const name of ["transformMemoryMiB", "transformDeadlineMs", "transformInputKiB", "transformOutputKiB"]) {
    assert.ok(page.document.querySelector(`input[name="widget-run-${name}"]`), name);
  }
  assert.match(words(group), /Code memory/);
  assert.match(words(group), /Code time limit/);
  toggle.click();
  setRange(page, "widget-run-transformDeadlineMs", 800);
  // Saved elsewhere meanwhile, one field alone: a conflict, read again, yours kept; the other change stays.
  core.handle("PUT", "/widgets/run-limits", { version: 0, maxSteps: 4 });
  page.button("Save step limits").click();
  await until(() => /The step limits changed meanwhile and were read again\. Save again to apply yours\./.test(words(page.document.body)), "the conflict", page);
  assert.equal(page.document.querySelector('.widget-code-switch button[role="switch"]').getAttribute("aria-checked"), "false", "yours kept");
  page.button("Save step limits").click();
  await until(() => core.state.runLimitsStored?.version === 2, "saved", page);
  const puts = page.sent("PUT", "/api/widgets/run-limits");
  assert.deepEqual(puts[puts.length - 1].body, { version: 1, maxSteps: 4, runTimeoutSeconds: 45, maxRunKiB: 2048, transforms: "off",
    transformMemoryMiB: 64, transformDeadlineMs: 800, transformInputKiB: 1024, transformOutputKiB: 256 });
  const now = core.handle("GET", "/widgets/run-limits").body;
  assert.equal(now.maxSteps, 4, "the change made elsewhere stays");
  assert.equal(now.transforms, "off");
  page.close();
  // The Core before code: no switch, nothing of code sent.
  const before = widgetCore({ specs: [1, 2] });
  const older = await openSettings(before);
  t.after(older.close);
  await until(() => older.document.querySelector(".widget-run-limits"), "the run limits", older);
  assert.equal(older.document.querySelector(".widget-code-switch"), null);
  assert.equal(older.document.querySelector('input[name="widget-run-transformMemoryMiB"]'), null);
  assert.deepEqual(page.errors, []);
  assert.deepEqual(older.errors, []);
});

test("R-114 · Settings: step limits Core can't read say so, show code off, and are kept as shown by one save", async (t) => {
  const core = openCode(codeCore());
  core.state.runLimitsUnreadable = 6;
  const page = await openSettings(core);
  t.after(page.close);
  const group = await until(() => page.document.querySelector(".widget-code-switch") && page.document.querySelector(".widget-run-limits"), "the run limits", page);
  const said = group.querySelector(".widget-run-unreadable");
  assert.equal(said.getAttribute("role"), "status");
  assert.equal(words(said), "The saved step limits couldn't be read, so widgets' code is off and the defaults are shown. Check them and save to keep them. Widgets paused meanwhile stay paused: resume each on Home.");
  assert.equal(said.previousElementSibling, page.document.querySelector(".widget-run-limits > .settings-row"), "right under the group's name");
  assert.equal(group.querySelector('.widget-code-switch button[role="switch"]').getAttribute("aria-checked"), "false");
  assert.equal(page.sent("PUT", "/api/widgets/run-limits").length, 0, "nothing saved by opening them");
  // Saved as shown, nothing changed: what Core read, valid again; nothing left to say.
  const save = page.button("Save step limits");
  assert.ok(save && !save.disabled, "a save to keep them");
  save.click();
  await until(() => core.state.runLimitsStored?.version === 7, "saved", page);
  assert.deepEqual(page.sent("PUT", "/api/widgets/run-limits")[0].body, { version: 6, maxSteps: 3, runTimeoutSeconds: 45, maxRunKiB: 2048,
    transforms: "off", transformMemoryMiB: 64, transformDeadlineMs: 500, transformInputKiB: 1024, transformOutputKiB: 256 }, "not whether Core could read them");
  await until(() => !page.document.querySelector(".widget-run-unreadable"), "nothing left to say", page);
  assert.match(words(page.document.querySelector(".widget-run-limits")), /Saved\./);
  assert.ok(page.button("Save step limits").disabled, "nothing more to save");
  page.close();
  // In Chinese, and turned on by the user: saved with the switch on.
  core.state.runLimitsUnreadable = 8;
  const zh = await openSettings(core, { language: "zh-Hans" });
  t.after(zh.close);
  const shown = await until(() => zh.document.querySelector(".widget-run-unreadable"), "said", zh);
  assert.equal(words(shown), "保存的多步上限无法读取，所以组件代码已关闭，这里显示的是默认值。检查后保存即可保留。期间暂停的组件仍保持暂停：请在 Home 上逐个恢复。");
  const zhSwitch = zh.document.querySelector('.widget-code-switch button[role="switch"]');
  zhSwitch.click();
  // Drawn on before Save is pressed, as a person sees it.
  await until(() => zhSwitch.getAttribute("aria-checked") === "true", "turned on", zh);
  zh.button("保存多步上限").click();
  await until(() => core.state.runLimitsStored?.version === 9, "saved", zh);
  assert.equal(core.state.runLimitsStored.transforms, "on");
  assert.deepEqual(page.errors, []);
  assert.deepEqual(zh.errors, []);
});

test("R-114 · W7 · in Chinese: the code, why it can't run, both buttons, a failure and the card", async (t) => {
  const core = openCode(codeCore());
  core.draft("code", codeSpec());
  core.state.outputs.set("code", { fail: "transform_memory" });
  const page = await openHome(core, { language: "zh-Hans" });
  t.after(page.close);
  page.button("审阅", await until(() => page.card("code"), "the card", page)).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-code") && page.dialog(), "the review", page);
  const section = codeOf(dialog);
  assert.equal(words(section.querySelector("h4")), "对读到的数据运行的代码");
  assert.equal(words(section.querySelector(".home-bg-code-facts")), `JavaScript · ${codeBytes(CODE_TEXT)} 字节 · sha256 ${sha8()}`);
  assert.match(words(section), /除此之外什么也读不到：没有地址、请求头、密钥、账号、其他组件或 Brief，也不能访问网络或文件。/);
  assert.match(words(section), /能输出\s*1 到 6 项指标，每项有名称、值（有限数字，或不超过 40 个字的短文本），单位可有可无；另可选一条不超过 500 个点的折线、一个记入历史的数值。不能输出别的，最多 256 KiB。/);
  assert.match(words(section), /仅以文本显示：页面从不运行它。/);
  const tryCode = page.button("试读并运行这段代码一次（发出 2 个请求，启动 1 个进程）", dialog);
  assert.ok(tryCode && !tryCode.disabled);
  assert.ok(page.button("启用定时更新（每 30 分钟，约 49 次/天）", dialog)?.disabled);
  tryCode.click();
  await until(() => /读到了，但代码运行失败：代码用的内存超过了上限。Home 会继续显示上次的数据。/.test(words(page.dialog())), "the failure", page);
  page.button("关闭", page.dialog().querySelector(".modal-actions")).click();
  await until(() => !page.dialog(), "closed", page);
  // Unsupported, as every platform is today.
  core.state.platform = "unsupported";
  page.window.renderHome({ widgetsRevision: 1 });
  await tick(60);
  page.button("审阅", page.card("code")).click();
  const shut = await until(() => page.dialog()?.querySelector(".home-bg-gate") && page.dialog(), "the gate", page);
  assert.match(words(shut.querySelector(".home-bg-gate")), /^这个平台还不能运行代码。可以在这里查看；在 Core 版本开放之前，不能试读、启用或恢复。$/);
  assert.match(described(page, shut), /^这个版本要对读到的数据运行代码。/);
  assert.deepEqual(page.errors, []);
});

// YN-310: a widget with a page of its own and the places the user chooses (spec 3). The user alone searches, confirms
// what a place sends, where and how often, and adds it; a draft's first place is picked in its review before its trial;
// a version that sends the places otherwise is tried only as its trial confirms that use; a place added to an enabled
// widget is read first, and a failure keeps the list and says when to retry. The page's frame is never loaded here.
const placeSources = (core) => {
  core.state.sources.set(`${PLACES}/v1/search`, { json: { results: [
    { name: "Exampletown", country: "Exampleland", latitude: 52.5213, longitude: 13.4089 },
    { name: "Sampleville", country: null, latitude: 48.857, longitude: 2.352 },
    { name: "Nowhere", country: "Out of range", latitude: 123, longitude: 0 },
  ] } });
  core.state.sources.set(`${WEATHER}/v1/forecast`, { json: { latitude: 52.52, longitude: 13.41, current: { temperature_2m: 6.5 } } });
};
function typeInto(page, input, value) {
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set.call(input, value);
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
}
/** Searches `query` in the list's panel inside `within`, and opens the confirmation of the candidate named `name`. */
async function pickPlace(page, within, query, name) {
  const input = await until(() => within.querySelector(".home-bg-choice-search input"), "the search field", page);
  typeInto(page, input, query);
  await tick(20);
  // Search is on once the panel has read where the version searches.
  const search = await until(() => { const b = page.button("Search", within); return b && !b.disabled && b; }, "Search", page);
  search.click();
  const pick = await until(() => page.button(`Choose ${name}`, within), `the candidate ${name}`, page);
  pick.click();
  return until(() => within.querySelector(".home-bg-choice-confirm"), "the confirmation", page);
}
/** A widget of `pageSpec()` enabled with one place, through Core's routes as the user's page would. */
function enabledPlaces(core, id = "multi") {
  core.draft(id, pageSpec());
  const found = core.handle("POST", `/widgets/${id}/choices/places/search`, { version: 1, query: "Example", locale: "en" }).body;
  const added = core.handle("POST", `/widgets/${id}/choices/places/items`, { search: found.search, candidate: 0, version: 1,
    send: found.candidates[0].send, show: found.candidates[0].show, target: found.target });
  assert.equal(added.body.added, true, JSON.stringify(added.body));
  const offer = core.handle("GET", `/widgets/${id}/versions/1`).body.offer;
  const trial = core.handle("POST", `/widgets/${id}/versions/1/trial`, { hash: offer.hash, targets: offer.targets, account: offer.account,
    flowDigest: offer.flowDigest }).body;
  assert.ok(trial.trialId, JSON.stringify(trial));
  const enabled = core.handle("POST", `/widgets/${id}/enable`, { version: 1, hash: offer.hash, targets: offer.targets, account: offer.account,
    flowDigest: offer.flowDigest, trialId: trial.trialId });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  core.state.trials.clear();
  return core.state.widgets.get(id);
}

test("YN-310 · a draft's first place is searched, confirmed as sent and added in its review; only then is it tried and enabled", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.draft("multi", pageSpec());
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("multi"), "the draft", page)).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-page-offer") && page.dialog(), "the review", page);
  const offered = dialog.querySelector(".home-bg-page-offer");
  assert.match(words(offered), /Its own page · \d[\d,]* bytes · sha256 [0-9a-f]{8}/);
  assert.match(words(offered), /Its page of its own sees the public names of the places you choose and the values it shows\. Home keeps it in a sandbox, but can't promise it has no network at all\./);
  assert.match(words(offered), /Places it reads \(places\)/);
  assert.match(words(offered), /Each read sends your places' numbers to weather\.example\.test\/v1\/forecast only:/);
  assert.match(words(offered), /Pick a first place before trying it: only places you confirm here are sent\./);
  assert.match(words(offered), /What you type goes to places\.example\.test only, with no key\./);
  // An empty list is not tried, however Try is pressed.
  const tryButton = () => dialog.querySelector(".modal-actions .secondary-button");
  assert.ok(tryButton().disabled);
  await pressEveryWay(page, tryButton());
  assert.deepEqual(triesAndEnables(page), []);

  const confirm = await pickPlace(page, offered, "Example", "Exampletown");
  const searched = page.sent("POST", "/api/widgets/multi/choices/places/search");
  assert.deepEqual(searched.map((r) => r.body), [{ version: 1, query: "Example", locale: "en" }]);
  assert.equal(page.button("Choose Nowhere", offered), undefined, "a candidate out of range is not offered");
  // What adding it sends, and how often, before anything is added; the page sees its name, never these numbers.
  const lines = [...confirm.querySelectorAll(":scope > p")].map(words);
  assert.deepEqual(lines, [
    "Add Exampletown?",
    "Exampleland",
    "Core sends these numbers of it to weather.example.test/v1/forecast, and nothing else of it:",
    "Every 30 min, once enabled. It goes into the draft's list now; nothing is read until you try it.",
    "Its page sees the place's public name and the data it shows, never the numbers above. Home keeps it in a sandbox, but can't promise it has no network at all.",
  ]);
  assert.deepEqual([...confirm.querySelectorAll("code")].map(words), ["latitude=52.52", "longitude=13.41"]);
  assert.deepEqual(core.state.reads.filter((r) => r.host === WEATHER), [], "nothing read from the source yet");
  // Two presses before the page draws the first: one add.
  const add = page.button("Confirm and add", confirm);
  add.click();
  add.click();
  await until(() => /Added Exampletown\./.test(words(page.dialog())), "added", page);
  const adds = page.sent("POST", "/api/widgets/multi/choices/places/items");
  assert.equal(adds.length, 1);
  assert.deepEqual(Object.keys(adds[0].body).sort(), ["candidate", "search", "send", "show", "target", "version"]);
  assert.deepEqual(adds[0].body.send, { lat: 52.52, lon: 13.41 });
  assert.deepEqual(adds[0].body.target, { host: WEATHER, path: "/v1/forecast", params: [["latitude", "lat"], ["longitude", "lon"]] });
  assert.deepEqual(core.state.reads.filter((r) => r.host === WEATHER), [], "a draft's place is kept for its trial and reads nothing");

  // Read again with its place: what each read sends, and Try.
  const ready = await until(() => page.dialog()?.querySelector(".home-bg-choice-sends li") && !tryButton()?.disabled && page.dialog(), "the version with its place", page);
  assert.match(words(ready.querySelector(".home-bg-page-offer .home-bg-choice-sends")), /^Exampletown: latitude=52\.52, longitude=13\.41$/);
  assert.doesNotMatch(words(ready), /otherwise than you confirmed/);
  tryButton().click();
  await until(() => page.dialog()?.querySelector(".home-bg-trial-view .home-bg-page"), "the trial in its page", page);
  const trials = triesAndEnables(page);
  assert.equal(trials.length, 1);
  assert.equal(trials[0].body.sendChoices, undefined, "a list confirmed for this use is tried as it is");
  assert.deepEqual(core.state.reads.filter((r) => r.host === WEATHER).map((r) => r.query), ["latitude=52.52&longitude=13.41&current=temperature_2m"]);
  // The trial's page, where it can't be shown here, names its places.
  await until(() => /Places: Exampletown/.test(words(page.dialog().querySelector(".home-bg-trial-view"))), "the trial's places", page);
  const enable = await until(() => { const b = page.dialog().querySelector(".modal-actions .primary-button"); return b && !b.disabled && b; }, "Enable", page);
  enable.click();
  await until(() => !page.dialog(), "enabled and closed", page);
  const enabled = triesAndEnables(page).at(-1);
  assert.deepEqual(Object.keys(enabled.body).sort(), ["account", "flowDigest", "hash", "targets", "trialId", "version"]);
  assert.equal(core.state.widgets.get("multi").state, "active");
  // On the card: its page, here shown as its places' names, and Places in More.
  await until(() => /Places: Exampletown/.test(words(page.card("multi"))), "the card's places", page);
  assert.equal(page.card("multi").querySelector(".home-bg-data .brief-chart, .home-bg-data [data-metrics]"), null);
  assert.deepEqual(page.errors, []);
});

test("YN-310 · places confirmed for another use are tried only as the trial confirms this one, and enabling keeps them for it", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.draft("multi", pageSpec());
  core.state.lists.set("multi/places", { revision: 1, usedFor: "an-older-use", default: null,
    items: [{ id: "c-a", send: { lat: 52.52, lon: 13.41 }, show: { name: "Exampletown", country: "Exampleland" } }] });
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review", await until(() => page.card("multi"), "the draft", page)).click();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-page-offer .home-bg-choice-sends li") && page.dialog(), "the review", page);
  assert.match(words(dialog.querySelector(".home-bg-page-offer")), /This version sends your places otherwise than you confirmed them for \(where to, or which numbers\)\./);
  const use = core.handle("GET", "/widgets/multi/versions/1").body.offer.choices.places.use;
  dialog.querySelector(".modal-actions .secondary-button").click();
  await until(() => triesAndEnables(page).length === 1, "the trial", page);
  assert.deepEqual(triesAndEnables(page)[0].body.sendChoices, { use }, "the use drawn, confirmed by this trial");
  const enable = await until(() => { const b = page.dialog()?.querySelector(".modal-actions .primary-button"); return b && !b.disabled && b; }, "Enable", page);
  enable.click();
  await until(() => !page.dialog(), "enabled", page);
  assert.equal(core.state.lists.get("multi/places").usedFor, use, "kept for the use its trial confirmed");
  assert.deepEqual(page.errors, []);
});

test("YN-310 · a place added to an enabled card is read first; a failure changes nothing and says when to retry; removing reads nothing", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.run(enabledPlaces(core));
  const before = core.state.widgets.get("multi").snapshot;
  assert.ok(before?.body?.view, "a snapshot of one place");
  core.state.addRead = { error: "rate_limited_429", retryAt: new Date(Date.now() + 1500).toISOString() };
  const page = await openHome(core);
  t.after(page.close);
  await menu(page, await until(() => page.card("multi"), "the card", page), "Places");
  const panel = await until(() => page.document.querySelector(".home-bg-choice-panel"), "its places", page);
  assert.match(words(panel), /Places for “Weather by place”/);
  assert.match(words(panel), /Only you choose its places, here\. Its page can't choose, confirm or change them\./);
  assert.match(words(panel.querySelector(".home-bg-choice-list")), /Exampletown/);
  const confirm = await pickPlace(page, panel, "Sample", "Sampleville");
  assert.ok([...confirm.querySelectorAll("p")].map(words).includes("Every 30 min. Core reads it once now with this place; it is added only if that read works."));
  page.button("Confirm and add", confirm).click();
  const failed = await until(() => panel.querySelector(".home-bg-note.is-error"), "not added", page);
  assert.equal(words(failed.querySelector("span")), "Not added: the source is limiting reads (HTTP 429). The list and its data stay as they were.");
  const retry = () => [...failed.querySelectorAll("button")][0];
  assert.match(words(retry()), /^Retry after /);
  assert.ok(retry().disabled, "not before the time its source asked for");
  assert.equal(core.state.lists.get("multi/places").items.length, 1);
  assert.deepEqual(core.state.widgets.get("multi").snapshot, before, "its data and time kept");
  assert.equal(core.state.widgets.get("multi").state, "active", "not paused for it");
  core.state.addRead = null;
  await until(() => !retry()?.disabled, "Retry once the time has come", page, 3000);
  assert.equal(words(retry()), "Retry");
  retry().click();
  await until(() => /Added Sampleville\./.test(words(panel)), "added on retry", page);
  assert.equal(page.sent("POST", "/api/widgets/multi/choices/places/items").length, 2);
  assert.deepEqual(core.state.lists.get("multi/places").items.map((item) => item.show.name), ["Exampletown", "Sampleville"]);
  await until(() => panel.querySelectorAll(".home-bg-choice").length === 2, "both listed", page);
  // Order, the default and removing read nothing.
  const reads = core.state.reads.length;
  page.button("Move Sampleville up", panel).click();
  await until(() => words(panel.querySelector(".home-bg-choice-name")) === "Sampleville", "moved up", page);
  page.button("Show Exampletown first", panel).click();
  await until(() => /Shown first/.test(words(panel.querySelector('[data-choice-item]:last-child'))), "shown first", page);
  page.button("Remove Sampleville", panel).click();
  await until(() => /Removed Sampleville\. Nothing was read\./.test(words(panel)), "removed", page);
  assert.equal(core.state.reads.length, reads, "nothing was read");
  assert.deepEqual(page.sent("POST", "/api/widgets/multi/choices/places/order").map((r) => r.body.items.length), [2]);
  assert.equal(core.state.lists.get("multi/places").default, core.state.lists.get("multi/places").items[0].id);
  assert.deepEqual(page.errors, []);
});

// Found in the isolated lab (lead comment 17203): after a refresh failed, a place added with a read that answered ended
// the failure in Core, but the card went on saying "This refresh didn't update it … Showing the last data".
test("YN-310 · after a failed refresh, a place added with its read ends what the card said of the failure; one not added keeps it", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.run(enabledPlaces(core));
  // Read two minutes ago, past the refresh cooldown: the refresh below reads again rather than joining that read.
  core.state.widgets.get("multi").snapshot.observedAt = new Date(Date.now() - 120_000).toISOString();
  const answers = core.state.sources.get(`${WEATHER}/v1/forecast`);
  core.state.sources.set(`${WEATHER}/v1/forecast`, { fail: "connect" });
  const page = await openHome(core);
  t.after(page.close);
  const card = () => page.card("multi");
  (await until(() => card()?.querySelector(".home-bg-refresh"), "its refresh", page)).click();
  await until(() => /This refresh didn't update it: the source couldn't be reached\. Showing the last data\./.test(words(card())), "the failed refresh", page);
  assert.match(words(card()), /1 failed read in a row: the source couldn't be reached\. Showing the last data\./);
  assert.equal(core.state.widgets.get("multi").failures, 1);
  // Not added while its source can't be reached: the card says what it said.
  core.state.addRead = { error: "connect" };
  await menu(page, card(), "Places");
  const panel = await until(() => page.document.querySelector(".home-bg-choice-panel"), "its places", page);
  page.button("Confirm and add", await pickPlace(page, panel, "Sample", "Sampleville")).click();
  const failed = await until(() => panel.querySelector(".home-bg-note.is-error"), "not added", page);
  assert.equal(words(failed.querySelector("span")), "Not added: the source couldn't be reached. The list and its data stay as they were.");
  await tick(60);
  assert.match(words(card()), /This refresh didn't update it: the source couldn't be reached\. Showing the last data\./);
  // Added with its read once it answers: Core ends the failure, and the card no longer says it shows the last data.
  core.state.addRead = null;
  core.state.sources.set(`${WEATHER}/v1/forecast`, answers);
  const retry = await until(() => { const b = [...failed.querySelectorAll("button")][0]; return b && !b.disabled && b; }, "Retry", page);
  retry.click();
  await until(() => /Added Sampleville\./.test(words(panel)), "added on retry", page);
  assert.deepEqual([core.state.widgets.get("multi").failures, core.state.widgets.get("multi").lastError], [0, null]);
  await until(() => !/Showing the last data/.test(words(card())), "the card no longer says it shows the last data", page);
  assert.doesNotMatch(words(card()), /didn't update|failed read/);
  assert.deepEqual(page.errors, []);
});

// Lead comment 17196 §4: the panel says where it searches as the very version it searches with offers it, and searches
// nothing before it has read that, after a failed read, or across a version switched to.
const ELSEWHERE = "elsewhere.example.test";
const elsewhereSpec = () => {
  const spec = pageSpec();
  spec.choices.places.search.url = `https://${ELSEWHERE}/v1/search?name={query}&language={locale}&count=8`;
  return spec;
};
const searchesOf = (page) => page.sent("POST", "/api/widgets/multi/choices/places/search");

test("YN-310 · reviewing a newer draft of an enabled card searches as the version it reads, says where that searches, and searches nothing before it has read it", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.run(enabledPlaces(core));
  core.draft("multi", elsewhereSpec());
  core.state.sources.set(`${ELSEWHERE}/v1/search`, { json: { results: [{ name: "Faraway", country: "Elsewhere", latitude: 10, longitude: 10 }] } });
  const page = await openHome(core);
  t.after(page.close);
  // The review reads version 1 to compare with; its places read version 1 again for where it searches: that, held.
  const compared = page.hold("GET", "/api/widgets/multi/versions/1");
  const where = page.hold("GET", "/api/widgets/multi/versions/1");
  page.button("Review version 2", await until(() => page.card("multi"), "the card", page)).click();
  await until(() => compared.taken, "the review's read of version 1", page);
  compared.release();
  const dialog = await until(() => page.dialog()?.querySelector(".home-bg-page-offer .home-bg-choice-search") && page.dialog(), "the review's places", page);
  const offered = dialog.querySelector(".home-bg-page-offer");
  await until(() => where.taken, "where version 1 searches, asked", page);
  const form = offered.querySelector(".home-bg-choice-search");
  assert.match(words(form), /Reading where this version searches\. Search waits for it\./);
  assert.doesNotMatch(words(form), /elsewhere\.example\.test|places\.example\.test/);
  typeInto(page, form.querySelector("input"), "Far");
  await tick(20);
  assert.ok(page.button("Search", form).disabled, "Search is off until then");
  form.dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
  await tick(40);
  assert.deepEqual(searchesOf(page), [], "Enter sends nothing either");
  where.release();
  await until(() => /What you type goes to places\.example\.test only, with no key\./.test(words(form)), "where version 1 searches", page);
  assert.doesNotMatch(words(form), /elsewhere/);
  const search = await until(() => { const b = page.button("Search", form); return b && !b.disabled && b; }, "Search", page);
  search.click();
  await until(() => searchesOf(page).length === 1, "searched", page);
  assert.deepEqual(searchesOf(page)[0].body, { version: 1, query: "Far", locale: "en" });
  assert.deepEqual(core.state.reads.filter((r) => r.host === ELSEWHERE), [], "nothing sent where version 2 would search");
  assert.equal(core.state.reads.filter((r) => r.host === PLACES).at(-1).query, "name=Far&language=en");
  assert.equal(core.state.widgets.get("multi").enabled.version, 1, "the card goes on reading version 1");
  assert.deepEqual(page.errors, []);
});

test("YN-310 · the card's places search nothing after a failed read of where they search until Retry reads it, and a version switched to is read anew", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.run(enabledPlaces(core));
  core.state.sources.set(`${ELSEWHERE}/v1/search`, { json: { results: [{ name: "Faraway", country: "Elsewhere", latitude: 10, longitude: 10 }] } });
  const handle = core.handle;
  let failing = true;
  core.handle = (method, api, body) => (failing && method === "GET" && api === "/widgets/multi/versions/1"
    ? { status: 500, body: { error: "core_error", message: "core_error: synthetic" } } : handle(method, api, body));
  const page = await openHome(core);
  t.after(page.close);
  await menu(page, await until(() => page.card("multi"), "the card", page), "Places");
  const panel = await until(() => page.document.querySelector(".home-bg-choice-panel"), "its places", page);
  const failed = await until(() => panel.querySelector(".home-bg-choice-search .inline-error"), "the failed read", page);
  assert.match(words(failed), /^Couldn't read where this version searches, so Search is off\. Retry$/);
  typeInto(page, panel.querySelector(".home-bg-choice-search input"), "Sample");
  await tick(20);
  assert.ok(page.button("Search", panel).disabled);
  panel.querySelector(".home-bg-choice-search").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
  await tick(40);
  assert.deepEqual(searchesOf(page), []);
  failing = false;
  page.button("Retry", failed).click();
  await until(() => /What you type goes to places\.example\.test only/.test(words(panel)), "read on Retry", page);
  const search = await until(() => { const b = page.button("Search", panel); return b && !b.disabled && b; }, "Search", page);
  search.click();
  await until(() => page.button("Choose Sampleville", panel), "its candidates", page);

  // Another device enables version 2, which searches elsewhere: what was found for version 1 goes, and Search waits.
  core.draft("multi", elsewhereSpec());
  const offer = core.handle("GET", "/widgets/multi/versions/2").body.offer;
  const trial = core.handle("POST", "/widgets/multi/versions/2/trial", { hash: offer.hash, targets: offer.targets, account: offer.account,
    flowDigest: offer.flowDigest }).body;
  assert.ok(trial.trialId, JSON.stringify(trial));
  assert.equal(core.handle("POST", "/widgets/multi/enable", { version: 2, hash: offer.hash, targets: offer.targets, account: offer.account,
    flowDigest: offer.flowDigest, trialId: trial.trialId }).status, 200);
  const late = page.hold("GET", "/api/widgets/multi/versions/2");
  page.window.renderHome({ widgetsRevision: 1 });
  await until(() => late.taken, "version 2 read", page);
  const form = page.document.querySelector(".home-bg-choice-panel .home-bg-choice-search");
  assert.equal(page.button("Choose Sampleville", form), undefined, "version 1's candidates are not offered for version 2");
  assert.match(words(form), /Reading where this version searches/);
  assert.ok(page.button("Search", form).disabled);
  late.release();
  await until(() => /What you type goes to elsewhere\.example\.test only/.test(words(form)), "where version 2 searches", page);
  const again = await until(() => { const b = page.button("Search", form); return b && !b.disabled && b; }, "Search", page);
  again.click();
  await until(() => searchesOf(page).length === 2, "searched", page);
  assert.equal(searchesOf(page)[1].body.version, 2);
  assert.equal(core.state.reads.at(-1).host, ELSEWHERE);
  assert.deepEqual(page.errors, []);
});

// The card's page once Core keeps it for cards and this browser reaches it: a message event as the browser delivers
// one, from the frame's own window with an opaque origin; what Home posts to the frame, kept instead of delivered.
const fromFrame = (page, data, source, origin = "null") => page.window.dispatchEvent(new page.window.MessageEvent("message", { data, source, origin }));
function postedTo(frame) {
  const given = [];
  Object.defineProperty(frame.contentWindow, "postMessage", { configurable: true, value: (message, origin) => given.push([message, origin]) });
  return given;
}
// Made in the page's own realm: compared as the JSON a frame receives.
const widgetMessages = (given) => given.map(([message]) => JSON.parse(JSON.stringify(message))).filter((message) => message.type === "yuzuno:widget");

// Review ee7cc20e (PR #1247), lead comment 17230: beside an enabled version whose list is none of it (none, or one named
// otherwise), a new version's places are searched and added as that version sends them, for its trial alone, as a draft's;
// the card goes on as it is until it is enabled, and is the same card after (choices.rs `add`, `keep_aside`). Beside one
// whose list is named alike, places stay the running version's, read first ("reviewing a newer draft of an enabled card").
/** What the card reads with now: its grant, state, failures, schedule and data. */
const cardAsIs = (core, id = "multi") => {
  const { enabled, state, failures, lastError, nextDue, retryAt, snapshot } = core.state.widgets.get(id);
  return JSON.stringify({ enabled, state, failures, lastError, nextDue, retryAt, snapshot });
};
const reviewSearch = (page) => until(() => page.dialog()?.querySelector(".home-bg-page-offer .home-bg-choice-search") && page.dialog(), "the review's places", page);

test("YN-310 · a version with places beside a running one without a list takes them for its own trial, reads nothing until tried, and is enabled on the same card", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  sources(core);
  placeSources(core);
  core.draft("multi", chainSpec());
  core.run(enableChainNow(core, "multi"));
  core.draft("multi", pageSpec(), { author: "agent-2" });
  const before = cardAsIs(core);
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review version 2", await until(() => page.card("multi"), "the card", page)).click();
  const dialog = await reviewSearch(page);
  const offered = dialog.querySelector(".home-bg-page-offer");
  assert.match(words(offered), /Version 1, which runs now, reads no list of these places\. Places you add here are for version 2's trial alone: nothing is read until you try it, and the card goes on as it is until you enable version 2\./);
  assert.match(words(offered), /Pick a first place before trying it/);
  assert.match(words(offered), /What you type goes to places\.example\.test only, with no key\./);
  const tryButton = () => page.dialog().querySelector(".modal-actions .secondary-button");
  assert.ok(tryButton().disabled, "not tried with no place");

  const confirm = await pickPlace(page, offered, "Example", "Exampletown");
  assert.deepEqual(searchesOf(page).map((r) => r.body), [{ version: 2, query: "Example", locale: "en" }], "searched as version 2");
  assert.match(words(confirm), /It goes into the draft's list now; nothing is read until you try it\./);
  page.button("Confirm and add", confirm).click();
  await until(() => /Added Exampletown\./.test(words(page.dialog())), "added", page);
  const adds = page.sent("POST", "/api/widgets/multi/choices/places/items");
  assert.deepEqual(adds.map((r) => r.body.version), [2], "added as version 2");
  assert.deepEqual(core.state.reads.filter((r) => r.path === "/v1/forecast"), [], "nothing read when it was added");
  assert.equal(cardAsIs(core), before, "the card as it was: version 1, its data, failures and schedule");
  assert.equal(core.state.lists.get("multi/places").items.length, 1);

  // Tried with its place, then enabled: the same card reads version 2 and its place.
  await until(() => !tryButton()?.disabled && page.dialog().querySelector(".home-bg-choice-sends li"), "the version with its place", page);
  tryButton().click();
  await until(() => page.dialog()?.querySelector(".home-bg-trial-view .home-bg-page"), "the trial in its page", page);
  assert.deepEqual(core.state.reads.filter((r) => r.path === "/v1/forecast").map((r) => r.query), ["latitude=52.52&longitude=13.41&current=temperature_2m"]);
  assert.equal(cardAsIs(core), before, "a trial changes nothing of the card");
  const enable = await until(() => { const b = page.dialog().querySelector(".modal-actions .primary-button"); return b && !b.disabled && b; }, "Enable", page);
  enable.click();
  await until(() => !page.dialog(), "enabled and closed", page);
  const widget = core.state.widgets.get("multi");
  assert.deepEqual([widget.enabled.version, widget.state, [...core.state.widgets.keys()]], [2, "active", ["multi"]], "one card, now version 2");
  await until(() => /Places: Exampletown/.test(words(page.card("multi"))), "the card's places", page);
  assert.deepEqual(page.errors, []);
});

test("YN-310 · beside a running version whose list is named otherwise, places are the new version's alone, and emptied leave the card as it was", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  // Version 1 reads its own list, `cities`, with one place; version 2 reads `places`.
  const cities = pageSpec({ title: "Weather by city" });
  cities.choices = { cities: cities.choices.places };
  cities.source = { ...cities.source, url: cities.source.url.replaceAll("{places.", "{cities.") };
  core.draft("multi", cities);
  const found = core.handle("POST", "/widgets/multi/choices/cities/search", { version: 1, query: "Sample", locale: "en" }).body;
  assert.equal(core.handle("POST", "/widgets/multi/choices/cities/items", { search: found.search, candidate: 1, version: 1,
    send: found.candidates[1].send, show: found.candidates[1].show, target: found.target }).body.added, true);
  const offer = offerOf(core, "multi");
  const trial = core.handle("POST", "/widgets/multi/versions/1/trial", scopeOf(offer)).body;
  assert.equal(core.handle("POST", "/widgets/multi/enable", { version: 1, ...scopeOf(offer), trialId: trial.trialId }).status, 200);
  core.state.trials.clear();
  core.run(core.state.widgets.get("multi"));
  core.draft("multi", pageSpec(), { author: "agent-2" });
  const [before, kept] = [cardAsIs(core), JSON.stringify(core.state.lists.get("multi/cities"))];
  const forecasts = () => core.state.reads.filter((r) => r.path === "/v1/forecast").length;
  const read = forecasts();
  assert.ok(core.state.widgets.get("multi").snapshot, "version 1 shows its data");
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review version 2", await until(() => page.card("multi"), "the card", page)).click();
  const dialog = await reviewSearch(page);
  const offered = dialog.querySelector(".home-bg-page-offer");
  assert.match(words(offered), /Version 1, which runs now, reads no list of these places\./);
  page.button("Confirm and add", await pickPlace(page, offered, "Example", "Exampletown")).click();
  await until(() => page.dialog().querySelector(".home-bg-choice-list"), "its place listed", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/multi/choices/places/items").map((r) => r.body.version), [2]);
  assert.deepEqual([cardAsIs(core), JSON.stringify(core.state.lists.get("multi/cities"))], [before, kept], "version 1's list and card stay");
  // Emptied: version 2's list alone; version 1's card keeps its data.
  page.button("Remove Exampletown", page.dialog().querySelector(".home-bg-choice-list")).click();
  await until(() => core.state.lists.get("multi/places").items.length === 0 && !page.dialog().querySelector(".home-bg-choice-list"), "removed", page);
  assert.deepEqual([cardAsIs(core), JSON.stringify(core.state.lists.get("multi/cities"))], [before, kept], "emptied, the card stays");
  assert.equal(forecasts(), read, "nothing read for version 2's places");
  assert.deepEqual(page.errors, []);

  // In Chinese, the same.
  const zh = await openHome(core, { language: "zh-Hans" });
  t.after(zh.close);
  zh.button("审阅版本 2", await until(() => zh.card("multi"), "the card", zh)).click();
  const shown = await reviewSearch(zh);
  assert.match(words(shown.querySelector(".home-bg-page-offer")), /正在运行的版本 1 不读取这份地点列表。在这里添加的地点只供版本 2 试读：试读之前不读取，启用版本 2 之前卡片照常运行。/);
  assert.deepEqual(zh.errors, []);
});

test("YN-310 · beside a running version without the list, a Core older than this page says why with no Retry, and a running version not read searches nothing until read", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  sources(core);
  placeSources(core);
  core.draft("multi", chainSpec());
  core.run(enableChainNow(core, "multi"));
  core.draft("multi", pageSpec(), { author: "agent-2" });
  core.state.asideAdds = false;
  const before = cardAsIs(core);
  const handle = core.handle;
  let failing = true;
  core.handle = (method, api, body) => (failing && method === "GET" && api === "/widgets/multi/versions/1"
    ? { status: 500, body: { error: "core_error", message: "core_error: synthetic" } } : handle(method, api, body));
  const page = await openHome(core);
  t.after(page.close);
  page.button("Review version 2", await until(() => page.card("multi"), "the card", page)).click();
  const unread = await until(() => page.dialog()?.querySelector(".home-bg-page-offer .inline-error"), "the running version unread", page);
  assert.match(words(unread), /^Couldn't read version 1, which runs now, so it isn't known which version places are added for\. Search waits for it\. Retry$/);
  assert.equal(page.dialog().querySelector(".home-bg-choice-search"), null, "no search before it is read");
  await tick(40);
  assert.deepEqual(searchesOf(page), []);
  failing = false;
  page.button("Retry", unread).click();
  const dialog = await reviewSearch(page);
  const offered = dialog.querySelector(".home-bg-page-offer");
  page.button("Confirm and add", await pickPlace(page, offered, "Example", "Exampletown")).click();
  const said = await until(() => page.dialog().querySelector(".home-bg-note.is-error"), "the refusal", page);
  assert.match(words(said), /^Not added: this Core adds places only for version 1, which runs now, not for version 2's trial\. It may be older than this page, or another version was enabled meanwhile: open this review again\. Nothing was kept\.$/);
  assert.equal(page.button("Retry", said), undefined, "no Retry that could only fail again");
  assert.deepEqual(searchesOf(page).map((r) => r.body.version), [2], "searched where version 2 searches, once");
  assert.equal(page.sent("POST", "/api/widgets/multi/choices/places/items").length, 1);
  assert.equal(core.state.lists.has("multi/places"), false);
  assert.equal(cardAsIs(core), before);
  assert.ok(page.dialog().querySelector(".modal-actions .secondary-button").disabled, "nothing to try");
  assert.deepEqual(page.errors, []);
});

test("YN-310 · a card's page is given its data once it says it is ready and again in place as its places change; it keeps its state here and opens Home's panel, nothing more", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.run(enabledPlaces(core));
  const found = core.handle("POST", "/widgets/multi/choices/places/search", { version: 1, query: "Sample", locale: "en" }).body;
  const second = core.handle("POST", "/widgets/multi/choices/places/items", { search: found.search, candidate: 1, version: 1,
    send: found.candidates[1].send, show: found.candidates[1].show, target: found.target });
  assert.equal(second.body.added, true, JSON.stringify(second.body));
  const [first, next] = core.state.lists.get("multi/places").items.map((item) => item.id);
  const previews = [];
  const page = await openHome(core, { previews });
  t.after(page.close);
  const frame = await until(() => page.card("multi")?.querySelector("iframe.home-card-page-frame"), "the card's page", page);
  assert.deepEqual(previews, [{ kind: "widgetView", widget: "multi", version: 1 }], "one card preview of the version it runs");
  assert.deepEqual([frame.getAttribute("src"), frame.getAttribute("sandbox"), frame.getAttribute("referrerpolicy"), frame.getAttribute("allow")],
    ["http://127.0.0.1:47390/v/tok-multi-1", "allow-scripts", "no-referrer", ""]);
  const given = postedTo(frame);
  const own = frame.contentWindow;
  await tick(40);
  // Not from its frame, or not with an opaque origin: nothing is given or kept.
  fromFrame(page, { type: "yuzuno:ready" }, page.window);
  fromFrame(page, { type: "yuzuno:ready" }, own, "http://127.0.0.1:47390");
  fromFrame(page, { type: "yuzuno:state", value: { tab: "elsewhere" } }, page.window);
  fromFrame(page, { type: "yuzuno:manage", choice: "places" }, own, "https://widgets.test");
  await tick(40);
  assert.deepEqual(given, []);
  assert.equal(page.window.localStorage.getItem("yuzuno.widget-page-state.multi"), null);
  assert.equal(page.document.querySelector(".home-bg-choice-panel"), null);

  fromFrame(page, { type: "yuzuno:ready" }, own);
  await until(() => widgetMessages(given).length === 1, "its data, once ready", page);
  assert.equal(given[0][0].type, "yuzuno:theme", "the theme first");
  assert.ok(given.every(([, origin]) => origin === "*"), "an opaque origin is named *");
  const [data] = widgetMessages(given);
  assert.deepEqual(Object.keys(data).sort(), ["choices", "data", "locale", "state", "status", "type", "v"]);
  assert.deepEqual([data.v, data.locale, data.state], [1, "en", null]);
  assert.deepEqual(data.data.fields, { now: [{ temp: 10 }, { temp: 11 }] });
  assert.deepEqual(data.data.choiceIds, [first, next]);
  assert.deepEqual(data.choices, { places: { items: [
    { id: first, show: { name: "Exampletown", country: "Exampleland" } },
    { id: next, show: { name: "Sampleville", country: null } },
  ], default: null, max: 8 } });
  // What a place sends, where to, Core's run or any address: none of it.
  assert.doesNotMatch(JSON.stringify(data), /52\.52|13\.41|48\.857|2\.352|"send"|"lat"|"lon"|runId|https?:|example\.test/);

  // Its height, the newest once per frame, within 120–1600 px.
  fromFrame(page, { type: "yuzuno:height", px: 5000 }, own);
  await until(() => frame.style.height === "1600px", "at most 1600 px", page);
  fromFrame(page, { type: "yuzuno:height", px: 40 }, own);
  fromFrame(page, { type: "yuzuno:height", px: 420.4 }, own);
  await until(() => frame.style.height === "420px", "the newest", page);
  // Its state: a small JSON value kept on this device only; a larger one is not kept.
  fromFrame(page, { type: "yuzuno:state", value: { tab: "week", place: next } }, own);
  await until(() => page.window.localStorage.getItem("yuzuno.widget-page-state.multi"), "kept here", page);
  fromFrame(page, { type: "yuzuno:state", value: { tab: "x".repeat(3000) } }, own);
  await tick(40);
  assert.deepEqual(JSON.parse(page.window.localStorage.getItem("yuzuno.widget-page-state.multi")), { tab: "week", place: next });
  assert.ok(!page.requests.some((r) => r.raw.includes("week")), "never sent anywhere");

  // Manage opens Home's own panel for its list, and only for that list.
  fromFrame(page, { type: "yuzuno:manage", choice: "elsewhere" }, own);
  await tick(40);
  assert.equal(page.document.querySelector(".home-bg-choice-panel"), null);
  fromFrame(page, { type: "yuzuno:manage", choice: "places" }, own);
  const panel = await until(() => page.document.querySelector(".home-bg-choice-panel"), "Home's panel", page);
  const reads = core.state.reads.length;
  // A place removed: the page is given the place left and its data in place, its state as kept; nothing is read.
  page.button("Remove Sampleville", panel).click();
  await until(() => widgetMessages(given).at(-1).choices.places.items.length === 1, "the list as it is now", page);
  const left = widgetMessages(given).at(-1);
  assert.deepEqual(left.choices.places.items.map((item) => item.id), [first]);
  assert.deepEqual(left.data.choiceIds, [first]);
  assert.deepEqual(left.data.fields, { now: [{ temp: 10 }] }, "only the data of the place it still has");
  assert.deepEqual(left.state, { tab: "week", place: next }, "its own state, as it kept it");
  // The last removed: no data at all, and the card says why and offers the panel.
  page.button("Remove Exampletown", panel).click();
  await until(() => widgetMessages(given).at(-1).choices.places.items.length === 0, "an empty list", page);
  assert.equal(widgetMessages(given).at(-1).data, null, "nothing shown of places it no longer has");
  assert.equal(core.state.reads.length, reads, "removing read nothing");
  const note = await until(() => page.card("multi").querySelector(".home-bg-data .home-bg-state"), "the empty list's note", page);
  assert.equal(words(note.querySelector("span")), "No places: Core reads nothing until you add one.");
  assert.ok(page.button("Places", note));
  // The page was never loaded again: the same frame, one preview, one load counted by none.
  assert.equal(page.card("multi").querySelector("iframe.home-card-page-frame"), frame);
  assert.equal(previews.length, 1);
  assert.deepEqual(page.errors, []);
});

// Lead comment 17211: a page that loaded and never said it is ready (its script failed, say) is not left blank.
test("YN-310 · a card's page that loads and never says it is ready is replaced by why, its places and a way to load it again; one that says it is ready stays", async (t) => {
  const core = widgetCore({ specs: [1, 2, 3] });
  placeSources(core);
  core.run(enabledPlaces(core));
  const previews = [];
  const page = await openHome(core, { previews });
  t.after(page.close);
  const card = () => page.card("multi");
  const frame = await until(() => card()?.querySelector("iframe.home-card-page-frame"), "the card's page", page);
  const given = postedTo(frame);
  frame.dispatchEvent(new page.window.Event("load"));
  // Within the time a page has to say it is ready, the frame stays as it is.
  await tick(1500);
  assert.equal(card().querySelector("iframe.home-card-page-frame"), frame);
  const state = await until(() => card().querySelector('[data-page-state="silent"]'), "why the page shows nothing", page, 8000);
  assert.equal(words(state.querySelector(".home-note")), "The page didn't start: it never asked for its data, so the card shows none of it.");
  assert.equal(words(state.querySelector(".home-bg-page-places")), "Places: Exampletown");
  assert.equal(card().querySelector("iframe.home-card-page-frame"), null, "no blank frame");
  assert.deepEqual(widgetMessages(given), [], "nothing was given to a page that never asked");
  // Its card works on: the data's time, a refresh and its places stay.
  assert.match(words(card()), /Data as of/);
  assert.ok(card().querySelector(".home-bg-refresh"));
  // Loaded again, as kept for cards (no new preview); one that says it is ready, even before its load event, stays.
  page.button("Load the page again", state).click();
  const again = await until(() => card().querySelector("iframe.home-card-page-frame"), "the page again", page);
  assert.notEqual(again, frame);
  const givenAgain = postedTo(again);
  fromFrame(page, { type: "yuzuno:ready" }, again.contentWindow);
  again.dispatchEvent(new page.window.Event("load"));
  await until(() => widgetMessages(givenAgain).length === 1, "its data, once ready", page);
  await tick(5600);
  assert.equal(card().querySelector("iframe.home-card-page-frame"), again);
  assert.equal(card().querySelector('[data-page-state="silent"]'), null);
  assert.equal(previews.length, 1);
  assert.deepEqual(page.errors, []);
});

// Lead comment 17211: where a page can't be shown (the phone entry without previews, or a browser that can't reach
// them), the card says why and how, names its places, and the card's own actions go on.
test("YN-310 · where a card's page can't be shown, the card says why (and on the phone entry, how to turn pages on), names its places and keeps its actions", async (t) => {
  for (const [options, why] of [
    [{ phoneOff: true }, "Phone access doesn't include pages: turn on Phone access includes previews in Settings → Phone access, on the computer that runs Core."],
    [{}, "This browser can't show its page on the card."],
  ]) {
    const core = widgetCore({ specs: [1, 2, 3] });
    placeSources(core);
    core.run(enabledPlaces(core));
    const page = await openHome(core, options);
    t.after(page.close);
    const card = () => page.card("multi");
    const state = await until(() => card()?.querySelector('[data-page-state="static"]'), "why the page isn't shown", page);
    assert.equal(words(state.querySelector(".home-note")), why);
    assert.equal(words(state.querySelector(".home-bg-page-places")), "Places: Exampletown");
    assert.equal(card().querySelector("iframe"), null);
    assert.match(words(card()), /Data as of/);
    // Its places are managed here as anywhere: Home's own panel.
    await menu(page, card(), "Places");
    const panel = await until(() => page.document.querySelector(".home-bg-choice-panel"), "its places", page);
    assert.match(words(panel), /Exampletown/);
    assert.deepEqual(page.errors, []);
  }
});
