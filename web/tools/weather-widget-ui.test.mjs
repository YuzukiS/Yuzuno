import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { WEATHER, forecastSpec, weatherShown, weatherSpec, widgetCore } from "./widget-core-fake.mjs";
import { EASTVALE, H, NORTHPORT, SOUTHBAY, enabledWeather as enabledOf, forecast, forecastSource, midnight, place } from "./weather-fixtures.mjs";

// Home's weather widget (R-130, YN-309 design v2): what its sentences say of precipitation (lead comment 17057), its
// hours and days in each place's own zone, and its card on the real Home over a stand-in Core that reads spec 3 as
// core/src/widgets (weather.rs, routes.rs) does. The places are added, removed and made default from the card; a new
// list is tried once and enabled as offered, exactly; an offer other than the one shown stops before anything is sent;
// the last data stays when a read fails; and a widget of an earlier format is shown as before. Every place, coordinate
// and name here is synthetic.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "weather-widget-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  const src = (file) => JSON.stringify(path.join(root, "src", file));
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {Home} from ${src("home/Home.tsx")};
import {MessageLinks} from ${src("deep-link.ts")};
import * as weather from ${src("home/widgets/weather.ts")};
import {weatherText} from ${src("home/widgets/weather-text.ts")};
import {namerFor} from ${src("home/widgets/WeatherWidget.tsx")};
import {offerAsShown, placeFrom} from ${src("home/widgets/WeatherPlaces.tsx")};
window.weatherLib={...weather,weatherText,namerFor,offerAsShown,placeFrom};
const root=createRoot(document.getElementById('root'));
const links={href:()=>null,open:()=>{},reportHref:()=>null,openReport:()=>{}};
window.renderHome=({widgetsRevision=0}={})=>root.render(<MessageLinks.Provider value={links}><Home workspaceId="ws-1"
  revision={0} refreshRevision={0} jobsRevision={0} widgetsRevision={widgetsRevision} agents={[]} projects={[]} readOnly={false}
  onNavigate={()=>{}} onChanged={()=>{}} onNeedsYou={()=>{}} visit={0} project={null} onOpenProject={()=>{}} onCloseProject={()=>{}}/>
  </MessageLinks.Provider>);`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "WeatherWidgetUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, description, page, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(15);
  }
  if (page) console.log("DEBUG", JSON.stringify({ html: page.document.body.innerHTML.slice(0, 4000), requests: page.requests.slice(-12), errors: page.errors }));
  assert.fail(`Timed out waiting for ${description}`);
}
const words = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

// ---------- The pure parts, as the page runs them ----------

const lib = (() => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://weather.test/", runScripts: "outside-only" });
  dom.window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  dom.window.eval(bundle);
  return dom.window.weatherLib;
})();
const zh = lib.weatherText("zh-Hans");
const en = lib.weatherText("en");
/** One place's weather as the page reads it from Core's snapshot (weather.rs `map`, then weather.ts `weatherBody`). */
function shown(p, answer) {
  const out = weatherShown([p], answer);
  assert.ok(out.body, JSON.stringify(out));
  return lib.weatherBody(JSON.parse(JSON.stringify(out.body))).get(p.id);
}
/** What the now view and the precipitation view say of `answer`'s next 24 hours, at `now`. */
function said(p, answer, now, language = "zh-Hans") {
  const t = lib.weatherText(language);
  const weather = shown(p, answer);
  const hours = lib.hoursFrom(weather, now);
  const namer = lib.namerFor(t, p.timezone, hours, language, false);
  const outlook = lib.precipOutlook(hours);
  return { outlook, short: lib.precipShort(t, outlook, namer.name), sentence: lib.precipSentence(t, outlook, namer), hours, namer, weather };
}
// 02:10 UTC on Wednesday 30 December 2026: 10:10 in Shanghai, 11:10 in Tokyo.
const AT = Date.UTC(2026, 11, 30, 2, 10);
const SHANGHAI = place("shanghai", "上海", 31.23, 121.47, "Asia/Shanghai");
const TOKYO = place("tokyo", "東京", 35.69, 139.69, "Asia/Tokyo");

test("the now view says the first wet hour and its own chance; the peak and its hours only on the precipitation view", () => {
  // Drizzle likely from 13:00 at 54%; the day's highest, 83%, holds from 05:00 to 08:00 on Thursday.
  const hours = { 3: { chance: 54, mm: 0.2, code: 51 }, 4: { chance: 48, mm: 0.1, code: 51 } };
  for (const i of [19, 20, 21, 22]) hours[i] = { chance: 83, mm: 1.5, code: 61 };
  const { short, sentence, outlook } = said(SHANGHAI, forecast(AT, "Asia/Shanghai", { hours }), AT);
  assert.equal(outlook.kind, "wet");
  assert.equal(short, "13时可能有毛毛雨，概率 54%");
  assert.doesNotMatch(short, /83/, "the now view never says the day's highest");
  assert.equal(sentence, "13时起可能有毛毛雨；概率最高 83%（周四5—8时），24 小时共约 6.3 mm。");
  const english = said(SHANGHAI, forecast(AT, "Asia/Shanghai", { hours }), AT, "en");
  assert.equal(english.short, "Drizzle likely at 13:00, 54% chance");
  assert.equal(english.sentence, "Drizzle likely from 13:00; up to 83% (Thu 05:00–08:00), about 6.3 mm in 24 hours.");
});

test("an hour not known is never 0%: its chance is said to be missing, and the peak is of the hours known", () => {
  const hours = { 0: { chance: null, mm: null }, 1: { chance: null, mm: null }, 2: { chance: null, mm: 0.4, code: 61 },
    5: { chance: 70, mm: 0.8, code: 61 }, 6: { chance: null, mm: null } };
  const { short, sentence, outlook } = said(SHANGHAI, forecast(AT, "Asia/Shanghai", { hours }), AT);
  assert.equal(outlook.missing, 3);
  assert.equal(short, "12时可能有雨，概率缺测");
  assert.doesNotMatch(short, /0%/);
  assert.equal(sentence, "12时起可能有雨；概率最高 70%（15时），24 小时共约 1.2 mm。3 小时缺测。");
  assert.equal(said(SHANGHAI, forecast(AT, "Asia/Shanghai", { hours }), AT, "en").short, "Rain likely at 12:00, chance not known");
});

test("an hour only over 10%, with none likely, is possible precipitation, not likely", () => {
  // As a real Tokyo forecast had it: 13% at 05:00 Thursday, no amount, nothing at 40% or more.
  const hours = { 18: { chance: 13, mm: 0, code: 3 }, 19: { chance: 11, mm: 0, code: 3 } };
  const english = said(TOKYO, forecast(AT, "Asia/Tokyo", { hours }), AT, "en");
  assert.equal(english.outlook.likely, false);
  assert.equal(english.short, "Rain possible at Thu 05:00, 13% chance");
  assert.match(english.sentence, /^Rain possible from Thu 05:00; up to 13% \(Thu 05:00\)/);
  assert.equal(said(TOKYO, forecast(AT, "Asia/Tokyo", { hours }), AT).short, "周四5时可能有雨，概率 13%");
});

test("nothing known says so; the hours known dry with some missing say both; none at all is no precipitation", () => {
  const unknown = {};
  for (let i = 0; i < 36; i++) unknown[i] = { chance: null, mm: null };
  const none = said(SHANGHAI, forecast(AT, "Asia/Shanghai", { hours: unknown }), AT);
  assert.equal(none.outlook.kind, "unknown");
  assert.equal(none.short, "未来 24 小时降水数据缺测");
  assert.equal(none.sentence, "未来 24 小时降水数据缺测。");
  const dry = said(SHANGHAI, forecast(AT, "Asia/Shanghai", { hours: { 0: { chance: null, mm: null }, 1: { chance: null, mm: null },
    7: { chance: null, mm: null }, 9: { chance: 5, mm: 0 } } }), AT);
  assert.equal(dry.short, "已知时段无降水，3 小时缺测");
  assert.equal(dry.sentence, "已知时段无降水，3 小时缺测。");
  // Tokyo, dry all day: under 10% is no precipitation, and nothing says 0 mm.
  const tokyo = said(TOKYO, forecast(AT, "Asia/Tokyo", { hours: { 4: { chance: 9, mm: 0 } } }), AT);
  assert.equal(tokyo.outlook.kind, "none");
  assert.equal(tokyo.short, "未来 24 小时预计无降水");
  assert.equal(tokyo.sentence, "未来 24 小时预计无降水，逐时概率都低于 10%。");
  // A chance with no amount: the sentence names no millimetres.
  const chance = said(TOKYO, forecast(AT, "Asia/Tokyo", { hours: { 4: { chance: 50, mm: 0, code: 61 } } }), AT);
  assert.equal(chance.sentence, "15时起可能有雨；概率最高 50%（15时）。");
});

test("precipitation going on now says until when, with the chance of now", () => {
  const { short, sentence } = said(SHANGHAI, forecast(AT, "Asia/Shanghai", { hours: { 0: { chance: 90, mm: 2, code: 63 },
    1: { chance: 80, mm: 1, code: 63 }, 2: { chance: 30, mm: 0, code: 63 } } }), AT);
  assert.equal(short, "现在有雨，概率 90%，约到 13时");
  assert.equal(sentence, "现在有雨，约到 13时；概率最高 90%（现在），24 小时共约 3.0 mm。");
});

test("24 hours on the place's own clocks: summer time starting and ending is one hour more or less, said where it is", () => {
  // Europe/Berlin: 02:00 becomes 03:00 at 01:00 UTC on 28 March 2027; 03:00 becomes 02:00 at 01:00 UTC on 31 October.
  for (const [now, change, names] of [[Date.UTC(2027, 2, 27, 20, 30), 60, ["Sun 01:00", "Sun 03:00"]],
    [Date.UTC(2027, 9, 30, 20, 30), -60, ["Sun 02:00", "Sun 02:00"]]]) {
    const weather = shown(NORTHPORT, forecast(now, "Europe/Berlin"));
    const hours = lib.hoursFrom(weather, now);
    assert.equal(hours.length, 25);
    assert.ok(hours.every((hour, i) => i === 0 || hour.time - hours[i - 1].time === H), "every hour, none left out or doubled");
    const changes = hours.map((_, i) => lib.clockChange(hours, i, "Europe/Berlin"));
    assert.deepEqual(changes.filter(Boolean), [change]);
    assert.equal(changes.indexOf(change), 5);
    const namer = lib.namerFor(en, "Europe/Berlin", hours, "en", false);
    assert.deepEqual([namer.name(4), namer.name(5)], names);
    // Each of the days is its own date, today first, whatever its length.
    const days = lib.daysFrom(weather, now);
    const keys = days.map((day) => lib.dayOf(day, "Europe/Berlin"));
    assert.equal(keys[0], lib.dayKey(now, "Europe/Berlin"));
    assert.equal(new Set(keys).size, days.length);
    assert.equal(days.length, 7);
  }
});

test("midnight in half-hour zones and either side of UTC: hours past it are named with their day, today moves with the clock", () => {
  // 23:30 on Wednesday in Kolkata (+05:30); 23:30 on Tuesday in St. John's (−03:30).
  for (const [zone, now, today, next] of [["Asia/Kolkata", Date.UTC(2026, 11, 30, 18, 0), "周三", "周四"],
    ["America/St_Johns", Date.UTC(2026, 11, 30, 3, 0), "周二", "周三"]]) {
    const p = place("p", "P", 1, 1, zone);
    const weather = shown(p, forecast(now, zone));
    const hours = lib.hoursFrom(weather, now);
    const namer = lib.namerFor(zh, zone, hours, "zh-Hans", false);
    assert.equal(namer.name(0), "现在");
    assert.equal(namer.name(1), `${next}0时`, zone);
    assert.equal(namer.short(1), "0时");
    assert.equal(namer.weekday(lib.todayOf(weather, now).time), today);
    assert.equal(lib.todayOf(weather, now).time, midnight(now, zone, 0));
    const later = now + 31 * 60_000;
    assert.equal(lib.todayOf(weather, later).time, midnight(now, zone, 1), "after midnight, today is the next row");
    assert.equal(lib.daysFrom(weather, later)[0].time, midnight(now, zone, 1));
  }
  // The days share one scale, the temperature now included.
  const weather = shown(TOKYO, forecast(AT, "Asia/Tokyo"));
  assert.deepEqual({ ...lib.dayScale(lib.daysFrom(weather, AT), 30) }, { low: 4, high: 30 });
});

test("a snapshot's places are read by id; another body, or a zone this browser doesn't know, is not shown as weather", () => {
  assert.equal(lib.weatherBody({ root: "r", elements: {} }), null);
  const out = weatherShown([NORTHPORT, SOUTHBAY], [forecast(AT, "Europe/Berlin"), forecast(AT, "Australia/Sydney")]).body;
  out.weather.places[1].timezone = "Mars/Olympus_Mons";
  const read = lib.weatherBody(out);
  assert.deepEqual([...read.keys()], ["northport"]);
  // Core's map: a missing value is null, never 0; one out of range too.
  const odd = forecast(AT, "Europe/Berlin", { hours: { 2: { chance: null, mm: 2000 } } });
  const weather = shown(NORTHPORT, odd);
  assert.equal(weather.hourly[2].precipitationProbability, null);
  assert.equal(weather.hourly[2].precipitation, null);
  assert.equal(weatherShown([NORTHPORT], { ...odd, current_units: { temperature_2m: "°F", wind_speed_10m: "km/h" } }).error, "mapping_type");
});

test("a place's id and coordinates as the definition holds them", () => {
  assert.equal(lib.placeId("Northport", []), "northport");
  assert.equal(lib.placeId("Northport", ["northport"]), "northport-2");
  assert.equal(lib.placeId("上海", []), "place");
  assert.equal(lib.placeId("上海", ["place", "place-2"]), "place-3");
  assert.equal(lib.placeId("São Tomé", []), "sao-tome");
  assert.equal(lib.placeId("Llanfairpwllgwyngyll", []), "llanfairpwll");
  assert.match(lib.placeId("123 Town", []), /^[a-z][a-z0-9-]{0,15}$/);
  assert.equal(lib.coordinate(-0.001), "0.00");
  assert.equal(lib.coordinate(52.5244), "52.52");
  const found = { name: "Northport", admin1: "Coast", admin2: "", country: "Exampleland", countryCode: "EX", population: 1, timezone: "Europe/Berlin",
    latitude: 52.52, longitude: 13.41 };
  assert.deepEqual({ ...lib.placeFrom(found, [NORTHPORT]) }, { id: "northport-2", name: "Northport", region: "Coast · Exampleland", latitude: 52.52,
    longitude: 13.41, timezone: "Europe/Berlin" });
});

// ---------- The card on Home ----------

const panel = () => ({
  project: { id: "p1", name: "Code" },
  agents: { working: 0, idle: 0, waiting: 0, error: 0, offline: 0, total: 0 },
  errors: [], pending: [], jobs: [], missing: [], unseen: 0,
  brief: { version: 1, history: [], sections: [] },
});

/** A page of the bundle over `core` (widgetCore), on a 24-hour clock. */
function mount(core, { language, edit } = {}) {
  const errors = [];
  const requests = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  virtualConsole.on("error", (...args) => errors.push(args.map(String).join(" ")));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://widgets.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  window.localStorage.setItem("yuzuno.time", JSON.stringify({ clock: "h24", timeZone: null }));
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.HTMLElement.prototype.scrollTo = function () {};
  window.HTMLElement.prototype.setPointerCapture = function () {};
  const reply = (status, body) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return { ok: status < 400, status, text: async () => text, json: async () => JSON.parse(text) };
  };
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const where = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url: where, method, body });
    const api = where.slice(where.indexOf("/api") + 4);
    if (/^\/(widget(s|-keys)|routing\/allowances)\b/.test(api)) {
      let answer = core.handle(method, api, body);
      // A test may change what Core answered, as a Core that differs from what the page showed would.
      if (answer && edit) answer = edit(method, api, answer) ?? answer;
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
  let revision = 0;
  return {
    window, document, errors, requests,
    card: (id) => document.querySelector(`[data-bg-widget="${id}"]`),
    dialog: () => document.querySelector(".home-bg-review"),
    button: (label, within = document) => [...within.querySelectorAll("button")].find((b) => words(b) === label || b.getAttribute("aria-label") === label),
    sent: (method, tail) => requests.filter((r) => r.method === method && r.url.split("?")[0].endsWith(tail)),
    widgetRequests: () => requests.filter((r) => /\/api\/widget/.test(r.url)).map((r) => `${r.method} ${r.url}`),
    /** Core told the page its widgets changed (the live event Home listens for). */
    changed: () => window.renderHome({ widgetsRevision: ++revision }),
    close: () => window.close(),
  };
}
async function openHome(core, options = {}) {
  const page = mount(core, options);
  page.window.renderHome();
  await until(() => page.document.querySelector(".home-layout [data-project-row]"), "Home read", page);
  await tick(60);
  return page;
}
/** Types into a field React controls, as a user would. */
function type(page, input, value) {
  const setter = Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set;
  setter.call(input, value);
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
}
const key = (page, el, name, extra = {}) => el.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...extra }));

/** A Core that reads spec 3, whose forecast answers for the coordinates asked, each place's own way (`ways`, by id). */
const weatherCore = (ways = {}) => forecastSource(widgetCore({ specs: [1, 2, 3] }), ways);
const offerOf = (core, id, version) => core.handle("GET", `/widgets/${id}/versions/${version}`).body.offer;
/** As a user's earlier trial and enable left a weather widget of `places`, read once since. */
const enabledWeather = (core, id, places) => enabledOf(core, id, places, forecastSpec(places));
/** Every request the page made went to Core's own API: none to Open-Meteo or anywhere else. */
const onlyCore = (page) => assert.deepEqual(page.requests.filter((r) => !r.url.startsWith("/api/")).map((r) => r.url), []);
const tabs = (card) => [...card.querySelectorAll(".wx-tab")];
const viewTabs = (card) => [...card.querySelectorAll(".wx-view-tab")];
const panes = (card) => [...card.querySelectorAll(".wx-pane")];
const open = (card) => panes(card).filter((pane) => !pane.hasAttribute("inert"));

test("a weather card: its places as tabs, the default first; five views on one carousel; always °C", async (t) => {
  const core = weatherCore({ southbay: { hours: { 3: { chance: 54, mm: 0.2, code: 51 } } } });
  enabledWeather(core, "wx", [NORTHPORT, SOUTHBAY]);
  assert.equal(core.handle("PUT", "/widgets/wx/weather/default", { place: "southbay" }).status, 200);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("wx")?.querySelector(".wx") && page.card("wx"), "the weather card", page);
  assert.ok(card.classList.contains("home-bg-weather"));
  assert.deepEqual(tabs(card).map((tab) => tab.dataset.place), ["southbay", "northport"], "the default first");
  assert.deepEqual(tabs(card).map((tab) => tab.getAttribute("aria-selected")), ["true", "false"]);
  assert.ok(tabs(card)[0].querySelector(".wx-tab-default"), "the default is marked");
  assert.deepEqual(tabs(card).map((tab) => words(tab.querySelector(".wx-tab-temp"))), ["12°", "12°"]);
  // The big number says °C, and reads as degrees Celsius.
  const temp = card.querySelector(".wx-pane.is-now .wx-temp");
  assert.equal(words(temp), "12°C");
  assert.equal(words(temp.querySelector(".wx-temp-unit")), "°C");
  assert.equal(temp.getAttribute("aria-label"), "12 degrees Celsius");
  assert.match(words(card.querySelector(".wx-pane.is-now")), /Southbay\s*Harbour · Sampleia\s*Local \d\d:\d\d/);
  assert.match(words(card.querySelector(".wx-pane.is-now")), /Feels like 11°/);
  // The now view says the hour it starts and that hour's chance.
  assert.match(words(card.querySelector(".wx-summary")), /^Drizzle likely at \d\d:00, 54% chance$/);
  // Five views; only the one shown can be reached.
  assert.deepEqual(viewTabs(card).map(words), ["Now", "24 h", "7 days", "Precip", "Details"]);
  assert.equal(panes(card).length, 5);
  assert.deepEqual(open(card).map((pane) => pane.className), ["wx-pane is-now"]);
  page.button("7 days", card).click();
  await until(() => open(card)[0]?.classList.contains("is-days"), "the 7 days", page);
  assert.equal(viewTabs(card)[2].getAttribute("aria-selected"), "true");
  assert.equal(card.querySelectorAll(".wx-pane.is-days .wx-day").length, 7);
  assert.match(card.querySelector(".wx-pane.is-days .wx-day").getAttribute("aria-label"), /^Today, Overcast, chance 0%, amount 0 mm, low 4 degrees Celsius, high 14 degrees Celsius$/);
  // Another place keeps the view, and shows its own weather, never the one before.
  tabs(card)[1].click();
  await until(() => card.querySelector(".wx")?.dataset.weatherPlace === "northport", "Northport", page);
  assert.ok(open(card)[0].classList.contains("is-days"), "the view stays");
  page.button("Now", card).click();
  await until(() => open(card)[0]?.classList.contains("is-now"), "now", page);
  assert.match(words(card.querySelector(".wx-pane.is-now .wx-place")), /^Northport/);
  assert.match(words(card.querySelector(".wx-summary")), /^No precipitation expected in 24 h$/);
  // Arrow keys move along the places and along the views.
  key(page, tabs(card)[1], "ArrowRight");
  await until(() => card.querySelector(".wx")?.dataset.weatherPlace === "southbay", "back to Southbay", page);
  assert.equal(page.document.activeElement, tabs(card)[0]);
  key(page, viewTabs(card)[0], "End");
  await until(() => open(card)[0]?.classList.contains("is-more"), "the details", page);
  assert.equal(page.document.activeElement, viewTabs(card)[4]);
  assert.match(words(card.querySelector(".wx-pane.is-more")), /Wind\s*14\s*km\/h.*SW · force 3 · gusts 31 km\/h/);
  assert.match(words(card.querySelector(".wx-pane.is-more")), /Humidity\s*66\s*%/);
  assert.match(words(card.querySelector(".wx-pane.is-more")), /UV index\s*2\s*Low/);
  assert.match(card.querySelector(".wx-pane.is-more .wx-t-sun").getAttribute("aria-label"), /^Sunrise \d\d:\d\d · Sunset \d\d:\d\d$/);
  assert.match(words(card.querySelector(".wx-pane.is-more")), /11 h 45 min of daylight/);
  // Credited as Open-Meteo asks; nothing went anywhere but Core.
  const credit = [...card.querySelectorAll(".home-bg-attribution a")].map((a) => a.getAttribute("href"));
  assert.deepEqual(credit, ["https://open-meteo.com/", "https://creativecommons.org/licenses/by/4.0/"]);
  onlyCore(page);
  assert.equal(core.forecasts, 0, "switching places and views reads nothing");
  assert.deepEqual(page.errors, []);
});

test("the 24-hour and precipitation charts: an hour by arrow keys, Escape back to the summary; chance and amount apart", async (t) => {
  const core = weatherCore({ northport: { hours: { 2: { chance: null, mm: null }, 3: { chance: 60, mm: 1.2, code: 61 } } } });
  enabledWeather(core, "wx", [NORTHPORT]);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("wx")?.querySelector(".wx") && page.card("wx"), "the weather card", page);
  page.button("24 h", card).click();
  const slider = await until(() => card.querySelector('.wx-pane.is-hours [role="slider"]'), "the hours", page);
  const readout = () => words(card.querySelector('.wx-pane.is-hours [data-readout]'));
  assert.match(readout(), /^Next 24 hours: high \d+° \(.+\), low \d+° \(.+\)\./);
  key(page, slider, "ArrowRight");
  await until(() => slider.getAttribute("aria-valuenow") === "1", "the next hour", page);
  assert.match(readout(), /^\d\d:00 · Overcast · \d+°/);
  assert.equal(slider.getAttribute("aria-valuetext"), readout());
  key(page, slider, "End");
  await until(() => slider.getAttribute("aria-valuenow") === "24", "the last hour", page);
  key(page, slider, "Escape");
  await until(() => /^Next 24 hours/.test(readout()), "the summary again", page);
  // The precipitation view: the chance above, the amount below, a missing hour drawn as missing, and its sentence.
  page.button("Precip", card).click();
  const pane = await until(() => open(card)[0]?.classList.contains("is-precip") && open(card)[0], "the precipitation", page);
  assert.equal(pane.querySelectorAll(".wx-p-up > i.is-missing").length, 1);
  assert.equal(pane.querySelectorAll(".wx-p-down > i.is-missing").length, 1);
  assert.match(words(pane.querySelector("[data-readout]")), /^Rain likely from \d\d:00; up to 60% \(\d\d:00\), about 1\.2 mm in 24 hours\. 1 h not known\.$/);
  assert.equal(pane.querySelectorAll(".wx-p-days li").length, 7);
  assert.ok(pane.querySelector("table"), "every hour as a table, for a screen reader");
  assert.deepEqual(page.errors, []);
});

test("no place yet: the card asks for one; a search only when asked; the place confirmed is tried once and enabled as shown", async (t) => {
  const core = weatherCore();
  core.draft("wx", forecastSpec([]));
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("wx")?.querySelector(".wx-empty") && page.card("wx"), "the empty card", page);
  assert.match(words(card.querySelector(".wx-empty")), /No cities yet\s*Add the cities you want to see; each shows its own local time\. Your location is never detected\./);
  assert.equal(card.querySelector(".home-bg-draft-actions"), null, "nothing to try before a place");
  const input = card.querySelector('.wx-empty input[type="search"]');
  type(page, input, "N");
  type(page, input, "No");
  await tick(80);
  assert.deepEqual(page.sent("POST", "/api/widgets/weather/search"), [], "typing sends nothing");
  type(page, input, "N");
  page.button("Search", card).click();
  await until(() => /Type at least 2 characters/.test(words(card)), "too short", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/weather/search"), []);
  type(page, input, "North");
  page.button("Search", card).click();
  const results = await until(() => card.querySelectorAll(".wx-result").length === 2 && [...card.querySelectorAll(".wx-result")], "two results", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/weather/search").map((r) => r.body), [{ name: "North", language: "en" }]);
  assert.deepEqual(core.state.searches, [{ name: "North", language: "en" }]);
  assert.match(words(results[0]), /^Northport\s*Coast · Exampleland\s*pop\. 120,000 · local \d\d:\d\d · 52\.52, 13\.41$/);
  results[0].click();
  const confirm = await until(() => card.querySelector(".wx-confirm"), "the confirmation", page);
  assert.match(words(confirm), /^Add Northport · Coast · Exampleland/);
  assert.match(words(confirm), /Coordinates\s*52\.52, 13\.41\s*Time zone\s*Europe\/Berlin/);
  assert.match(words(confirm), /Sends\s*this city's latitude and longitude, two decimals each\s*latitude=52\.52&longitude=13\.41/);
  assert.match(words(confirm), /To\s*api\.open-meteo\.com\s*How often\s*every 30 min, about 48 requests a day/);
  assert.equal(page.document.activeElement, page.button("Add", confirm), "Add is next");
  assert.equal(core.forecasts, 0, "nothing read before Add");
  page.button("Add", confirm).click();
  // A new version of the list, its offer read, one trial of it, and its enable with that trial's ID.
  await until(() => page.sent("POST", "/api/widgets/wx/enable").length === 1, "the enable", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/wx/versions").map((r) => r.body.spec.source), [{ type: "weather", places: [
    { id: "northport", name: "Northport", region: "Coast · Exampleland", latitude: 52.52, longitude: 13.41, timezone: "Europe/Berlin" }] }]);
  const offer = offerOf(core, "wx", 2);
  const scope = { hash: offer.hash, targets: ["api.open-meteo.com"], account: "", flowDigest: offer.flowDigest };
  assert.deepEqual(page.sent("POST", "/api/widgets/wx/versions/2/trial").map((r) => r.body), [scope]);
  assert.deepEqual(page.sent("POST", "/api/widgets/wx/enable")[0].body, { version: 2, ...scope, trialId: [...core.state.trialIds.keys()][0] });
  assert.equal(core.forecasts, 1, "one read: the trial");
  assert.match(core.state.reads[0].query, /^latitude=52\.52&longitude=13\.41&current=/);
  // The trial's weather is shown until Core's first read, and says so.
  await until(() => page.card("wx")?.querySelector(".wx-tab") && /Shown from the trial read at/.test(words(page.card("wx"))), "the trial's weather", page);
  assert.match(words(page.card("wx")), /Northport is added\./);
  core.run(core.state.widgets.get("wx"));
  page.changed();
  await until(() => !/Shown from the trial read/.test(words(page.card("wx"))) && page.card("wx").querySelector(".home-bg-data .wx-tab"), "Core's own read", page);
  assert.equal(page.card("wx").getAttribute("data-state"), "active");
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("the places panel: add a second, make it the default, remove one; the last is paused or removed, never emptied", async (t) => {
  const core = weatherCore();
  enabledWeather(core, "wx", [NORTHPORT]);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("wx")?.querySelector(".wx") && page.card("wx"), "the weather card", page);
  page.button("Manage the cities of Weather", card).click();
  const sheet = await until(() => card.querySelector('.wx-sheet[role="dialog"]'), "the places panel", page);
  assert.equal(page.document.activeElement, sheet.querySelector('input[type="search"]'), "the search is first");
  assert.ok(card.querySelector(".home-summary-body").hasAttribute("inert"), "the card under it is out of reach");
  assert.match(words(sheet.querySelector(".wx-count")), /^1 of 8 cities$/);
  type(page, sheet.querySelector('input[type="search"]'), "South");
  page.button("Search", sheet).click();
  (await until(() => sheet.querySelector(".wx-result"), "Southbay found", page)).click();
  const confirm = await until(() => sheet.querySelector(".wx-confirm"), "the confirmation", page);
  assert.match(words(confirm), /2 cities' latitude and longitude, two decimals each\s*latitude=52\.52,-33\.87&longitude=13\.41,151\.21/);
  page.button("Add", confirm).click();
  await until(() => page.sent("POST", "/api/widgets/wx/enable").length === 1, "the enable", page);
  await until(() => sheet.isConnected && /2 of 8 cities/.test(words(sheet.querySelector(".wx-count"))), "two places", page);
  assert.deepEqual([...sheet.querySelectorAll("[data-place-row]")].map((row) => row.dataset.placeRow), ["northport", "southbay"]);
  // The default: a setting, sent alone; no version, no read.
  const reads = core.forecasts;
  const versions = page.sent("POST", "/api/widgets/wx/versions").length;
  page.button("Make Southbay the default city", sheet).focus();
  page.button("Make Southbay the default city", sheet).click();
  await until(() => sheet.querySelector('[data-place-row="southbay"] .wx-badge'), "Southbay the default", page);
  // Its button went with it; focus stays in the panel, where Escape and Tab work.
  await until(() => sheet.contains(page.document.activeElement), "focus kept in the panel", page);
  assert.deepEqual(page.sent("PUT", "/api/widgets/wx/weather/default").map((r) => r.body), [{ place: "southbay" }]);
  assert.deepEqual([...sheet.querySelectorAll("[data-place-row]")].map((row) => row.dataset.placeRow), ["southbay", "northport"]);
  assert.equal(core.forecasts, reads);
  assert.equal(page.sent("POST", "/api/widgets/wx/versions").length, versions);
  // Removing one says what the list then sends, and asks first.
  page.button("Remove Southbay", sheet).click();
  const asking = await until(() => sheet.querySelector(".wx-m-confirm"), "the removal asked", page);
  await until(() => page.document.activeElement === page.button("Remove", asking), "focus on the question", page);
  assert.match(words(asking), /Remove Southbay\? Each read then sends the coordinates of 1 city\./);
  assert.match(words(asking), /latitude=52\.52&longitude=13\.41/);
  page.button("Remove", asking).click();
  await until(() => page.sent("POST", "/api/widgets/wx/enable").length === 2, "the second enable", page);
  await until(() => /1 of 8 cities/.test(words(card.querySelector(".wx-count"))), "one place", page);
  assert.deepEqual(page.sent("POST", "/api/widgets/wx/versions").at(-1).body.spec.source.places.map((p) => p.id), ["northport"]);
  assert.equal(core.handle("GET", "/widgets").body.widgets[0].weather.default, null, "the default gone with its place");
  // The last place: no removal to send; pause or remove the widget instead.
  const writes = () => page.requests.filter((r) => r.method !== "GET").length;
  const sent = writes();
  page.button("Remove Northport", card.querySelector(".wx-sheet")).click();
  const last = await until(() => card.querySelector(".wx-sheet .wx-m-confirm"), "the last place", page);
  assert.match(words(last), /Northport is the only city\. A weather widget needs one; to stop reading, pause or remove the widget instead\./);
  assert.ok(page.button("Pause widget", last));
  assert.ok(page.button("Remove widget", last));
  assert.equal(page.button("Remove", last), undefined);
  page.button("Cancel", last).click();
  await until(() => !card.querySelector(".wx-sheet .wx-m-confirm"), "the question gone", page);
  await until(() => page.document.activeElement === page.button("Remove Northport", card.querySelector(".wx-sheet")), "focus back on Remove", page);
  assert.equal(writes(), sent, "nothing sent");
  // Escape, where focus is, closes the panel, and focus goes back to what opened it.
  key(page, page.document.activeElement, "Escape");
  await until(() => !card.querySelector(".wx-sheet"), "closed", page);
  await until(() => page.document.activeElement === page.button("Manage the cities of Weather", card), "focus back", page);
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("an offer other than the one shown stops before anything is read; the version waits as a draft the review shows", async (t) => {
  const core = weatherCore();
  enabledWeather(core, "wx", [NORTHPORT]);
  // Core's offer of the new version sends other coordinates than the panel showed.
  const edit = (method, api, answer) => {
    if (method !== "GET" || !/\/versions\/2$/.test(api) || !answer.body.offer) return null;
    const offer = structuredClone(answer.body.offer);
    offer.steps[0].sends = offer.steps[0].sends.map((send) => (send.param === "latitude" ? { ...send, value: "52.52,10.00" } : send));
    return { ...answer, body: { ...answer.body, offer } };
  };
  const page = await openHome(core, { edit });
  t.after(page.close);
  const card = await until(() => page.card("wx")?.querySelector(".wx") && page.card("wx"), "the weather card", page);
  page.button("Manage the cities of Weather", card).click();
  const sheet = await until(() => card.querySelector(".wx-sheet"), "the places panel", page);
  type(page, sheet.querySelector('input[type="search"]'), "South");
  page.button("Search", sheet).click();
  (await until(() => sheet.querySelector(".wx-result"), "Southbay found", page)).click();
  page.button("Add", await until(() => sheet.querySelector(".wx-confirm"), "the confirmation", page)).click();
  const failed = await until(() => sheet.querySelector(".wx-change.is-failed"), "stopped", page);
  assert.match(words(failed), /What Core would read differs from what is shown here, so nothing was tried\. Open the review to see all of it\./);
  assert.match(words(failed), /The new list is saved as version 2, not enabled; the cities shown still read\./);
  assert.equal(page.button("Try again", failed), undefined, "no retry of an offer that differs");
  assert.deepEqual(page.sent("POST", "/trial"), []);
  assert.deepEqual(page.sent("POST", "/api/widgets/wx/enable"), []);
  assert.equal(core.forecasts, 0);
  page.button("Open review", failed).click();
  await until(() => page.dialog(), "the review", page);
  assert.deepEqual(page.errors, []);
});

test("a read that fails keeps the last weather and its time; a trial in the review shows each place, in °C", async (t) => {
  const core = weatherCore();
  enabledWeather(core, "wx", [NORTHPORT, EASTVALE]);
  const page = await openHome(core);
  t.after(page.close);
  const card = await until(() => page.card("wx")?.querySelector(".wx") && page.card("wx"), "the weather card", page);
  const asOf = card.querySelector(".home-summary-byline time").getAttribute("datetime");
  assert.equal(asOf, core.state.widgets.get("wx").snapshot.observedAt);
  core.failNext = "connect";
  core.run(core.state.widgets.get("wx"));
  page.changed();
  const state = await until(() => page.card("wx")?.querySelector(".home-bg-state.is-error"), "the failure said", page);
  assert.match(words(state), /^1 failed read in a row: the source couldn't be reached\..* Showing the last data\.$/);
  assert.ok(page.card("wx").querySelector(".home-bg-data .wx-tab"), "the last weather stays");
  assert.equal(tabs(page.card("wx")).length, 2);
  assert.equal(page.card("wx").querySelector(".home-summary-byline time").getAttribute("datetime"), asOf, "and its time");
  // A new version an Agent drafted: its review tries it, and shows the weather of each place it names.
  core.failNext = null;
  core.draft("wx", forecastSpec([NORTHPORT, EASTVALE, SOUTHBAY]));
  page.changed();
  page.button("Review version 2", await until(() => page.button("Review version 2", page.card("wx")) && page.card("wx"), "the draft waiting", page)).click();
  const dialog = await until(() => page.dialog(), "the review", page);
  page.button("Try once (sends 1 request)", await until(() => page.button("Try once (sends 1 request)", dialog) && dialog, "Try once", page)).click();
  const trial = await until(() => page.dialog()?.querySelector(".home-bg-trial-view .wx-trial"), "the trial", page);
  assert.deepEqual([...trial.querySelectorAll("li")].map((li) => li.dataset.place), ["northport", "eastvale", "southbay"]);
  assert.match(words(trial.querySelector('[data-place="southbay"]')), /^Southbay Overcast · 12°C H 14° · L 4°$/);
  onlyCore(page);
  assert.deepEqual(page.errors, []);
});

test("Chinese: °C, the views, the precipitation line and the places panel", async (t) => {
  const core = weatherCore({ northport: { hours: { 3: { chance: 54, mm: 0.2, code: 51 } } } });
  enabledWeather(core, "wx", [NORTHPORT]);
  const page = await openHome(core, { language: "zh-Hans" });
  t.after(page.close);
  const card = await until(() => page.card("wx")?.querySelector(".wx") && page.card("wx"), "the weather card", page);
  assert.equal(card.querySelector(".wx-temp").getAttribute("aria-label"), "12 摄氏度");
  assert.deepEqual(viewTabs(card).map(words), ["现在", "24 小时", "7 天", "降水", "详情"]);
  assert.match(words(card.querySelector(".wx-summary")), /^\d+时可能有毛毛雨，概率 54%$/);
  page.button("管理「Weather」的城市", card).click();
  const sheet = await until(() => card.querySelector(".wx-sheet"), "the places panel", page);
  assert.match(words(sheet), /管理城市/);
  page.button("搜索", sheet).click();
  await until(() => /至少/.test(words(sheet)), "too short, in Chinese", page);
  assert.deepEqual(page.errors, []);
});

test("a widget of an earlier format is shown as before, beside a weather one, on this Core and on one before it", async (t) => {
  for (const specs of [[1, 2, 3], [1, 2], [1]]) {
    const core = widgetCore({ specs });
    core.state.sources.set(WEATHER, { json: { current: { temp: 6.5 } } });
    core.draft("old", weatherSpec());
    const offer = offerOf(core, "old", 1);
    assert.equal(core.handle("POST", "/widgets/old/enable", { version: 1, hash: offer.hash, targets: offer.targets, account: offer.account,
      ...(specs.includes(2) ? { flowDigest: offer.flowDigest } : {}) }).status, 200);
    core.run(core.state.widgets.get("old"));
    const listed = core.handle("GET", "/widgets").body.widgets[0];
    assert.equal("weather" in listed, specs.includes(3), "a Core before spec 3 names no weather");
    if (specs.includes(3)) assert.equal(listed.weather, null);
    const page = await openHome(core);
    const card = await until(() => page.card("old")?.querySelector(".home-bg-data") && page.card("old"), "the old card", page);
    assert.match(words(card.querySelector(".home-bg-data")), /Now\s*6\.5\s*°C/);
    assert.equal(card.querySelector(".wx"), null);
    assert.ok(!card.classList.contains("home-bg-weather"));
    assert.match(words(card.querySelector(".home-summary-foot")), /Weather data: Example Weather \(synthetic\)/);
    assert.equal(page.button("Manage the cities of Weather", card), undefined);
    assert.deepEqual(page.errors, []);
    page.close();
  }
  // A Core that reads no spec 3 refuses a weather version, and the fake says so as Core does.
  const before = widgetCore({ specs: [1, 2] });
  before.draft("wx", forecastSpec([NORTHPORT]));
  assert.equal(before.handle("GET", "/widgets/wx/versions/1").body.offerError.error, "spec_version");
  assert.equal(before.handle("POST", "/widgets/weather/search", { name: "North", language: "en" }), null, "no such route before");
});
