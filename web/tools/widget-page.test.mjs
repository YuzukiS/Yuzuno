// YN-310: what passes between a Home widget's page of its own (spec 3) in its sandboxed frame and its card
// (src/home/widgets/widget-page.ts). Pure: no DOM, no model, no network.
//   node --experimental-strip-types --test tools/widget-page.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  keptState,
  placeName,
  readPageState,
  readWidgetFrameMessage,
  sentValues,
  STATE_BYTES,
  widgetPageMessage,
  writePageState,
} from "../src/home/widgets/widget-page.ts";

// A synthetic two-place widget, as GET /api/widgets lists it (routes.rs): its snapshot already the items its list holds.
const widget = (over = {}) => ({
  snapshot: {
    observedAt: "2026-12-30T08:00:00Z",
    stale: false,
    runId: "r-1",
    body: { view: { temperature: [3.5, 21.0], code: [61, 0] }, chosen: { places: ["c-a", "c-b"] } },
  },
  running: false,
  lastError: null,
  lastErrorAt: null,
  nextDue: "2026-12-30T08:30:00Z",
  intervalMinutes: 30,
  choices: {
    name: "places",
    revision: 3,
    items: [
      { id: "c-a", show: { name: "Exampletown", country: "Exampleland" } },
      { id: "c-b", show: { name: "Sampleville", country: null } },
    ],
    default: "c-b",
    max: 8,
    confirmed: true,
  },
  ...over,
});

test("a page's messages: ready, a height kept within 120-1600 px, a small state, and asking for its list by name", () => {
  assert.deepEqual(readWidgetFrameMessage({ type: "yuzuno:ready" }), { kind: "ready" });
  const px = (value) => readWidgetFrameMessage({ type: "yuzuno:height", px: value });
  assert.deepEqual([px(300), px(300.4), px(10), px(9000)].map((m) => m.px), [300, 300, 120, 1600]);
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, "300", null]) assert.equal(px(value), null, String(value));
  assert.deepEqual(readWidgetFrameMessage({ type: "yuzuno:state", value: { place: "c-b" } }), { kind: "state", value: { place: "c-b" } });
  assert.equal(readWidgetFrameMessage({ type: "yuzuno:state" }), null, "a state names its value");
  assert.deepEqual(readWidgetFrameMessage({ type: "yuzuno:manage", choice: "places" }), { kind: "manage", choice: "places" });
  for (const choice of ["", 3, null, undefined]) assert.equal(readWidgetFrameMessage({ type: "yuzuno:manage", choice }), null);
  // Nothing else: a page never sends a choice, a confirmation, a list or a request.
  for (const data of [null, "yuzuno:ready", [], { type: "yuzuno:add", choice: "places" }, { type: "yuzuno:confirm" },
    { type: "yuzuno:send", text: "x" }, { type: "yuzuno:open", url: "https://example.test" }]) {
    assert.equal(readWidgetFrameMessage(data), null, JSON.stringify(data));
  }
});

test("a page's state is a JSON value of at most 2 KiB of UTF-8; a larger one, or none, is not kept", () => {
  assert.equal(STATE_BYTES, 2048);
  const fits = "x".repeat(STATE_BYTES - 2);
  assert.equal(keptState(fits), fits);
  assert.equal(keptState("x".repeat(STATE_BYTES - 1)), undefined, "2049 bytes as JSON");
  assert.equal(keptState("界".repeat(700)), undefined, "counted in bytes, not characters");
  assert.equal(keptState(undefined), undefined);
  assert.equal(keptState(() => 1), undefined);
  const loop = {};
  loop.self = loop;
  assert.equal(keptState(loop), undefined);
  assert.deepEqual(keptState({ a: [1, "b", null] }), { a: [1, "b", null] });
});

test("the card gives its page the values its definition takes, its places' texts and its state, and nothing else", () => {
  const message = widgetPageMessage(widget(), "zh-Hans", false, { place: "c-b" });
  assert.deepEqual(Object.keys(message).sort(), ["choices", "data", "locale", "state", "status", "type", "v"]);
  assert.equal(message.type, "yuzuno:widget");
  assert.equal(message.v, 1);
  assert.equal(message.locale, "zh");
  assert.deepEqual(message.data, {
    observedAt: "2026-12-30T08:00:00Z",
    stale: false,
    fields: { temperature: [3.5, 21.0], code: [61, 0] },
    choiceIds: ["c-a", "c-b"],
  });
  assert.deepEqual(message.choices, {
    places: {
      items: [{ id: "c-a", show: { name: "Exampletown", country: "Exampleland" } }, { id: "c-b", show: { name: "Sampleville", country: null } }],
      default: "c-b",
      max: 8,
    },
  });
  assert.deepEqual(message.status, { reading: false, error: null, nextDue: "2026-12-30T08:30:00Z", intervalMinutes: 30 });
  assert.deepEqual(message.state, { place: "c-b" });
  // No run ID, revision, numbers sent, host or URL reaches the page.
  const text = JSON.stringify(message);
  for (const word of ["r-1", "revision", "send", "latitude", "https:", "confirmed"]) assert.ok(!text.includes(word), word);
  assert.equal(widgetPageMessage(widget(), "en", true, null).locale, "en");
  assert.equal(widgetPageMessage(widget(), "en", true, null).data.stale, true);
});

test("a snapshot the definition doesn't take (none, or no view) gives the page no data; a failed read says its code", () => {
  assert.equal(widgetPageMessage(widget({ snapshot: null }), "en", false, null).data, null);
  const noView = widget({ snapshot: { observedAt: "2026-12-30T08:00:00Z", stale: false, runId: "r", body: { metrics: [1] } } });
  assert.equal(widgetPageMessage(noView, "en", false, null).data, null);
  const failed = widgetPageMessage(widget({ lastError: "rate_limited_429", lastErrorAt: "2026-12-30T08:05:00Z", running: true }), "en", false, null);
  assert.deepEqual(failed.status.error, { code: "rate_limited_429", at: "2026-12-30T08:05:00Z" });
  assert.equal(failed.status.reading, true);
  // Without a list, no items and no IDs.
  const single = widgetPageMessage(widget({ choices: null }), "en", false, null);
  assert.deepEqual(single.choices, {});
  assert.deepEqual(single.data.choiceIds, []);
});

test("a page's state is kept on this device by widget, read back only as a kept state, and a broken storage is no state", () => {
  const kept = new Map();
  const storage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, String(value)) };
  writePageState("w-1", { place: "c-a" }, storage);
  assert.deepEqual([...kept.keys()], ["yuzuno.widget-page-state.w-1"]);
  assert.deepEqual(readPageState("w-1", storage), { place: "c-a" });
  assert.equal(readPageState("w-2", storage), null);
  kept.set("yuzuno.widget-page-state.w-3", "{not json");
  assert.equal(readPageState("w-3", storage), null);
  kept.set("yuzuno.widget-page-state.w-4", JSON.stringify("x".repeat(STATE_BYTES)));
  assert.equal(readPageState("w-4", storage), null, "one past the bound, written by another page, is not given back");
  const broken = { getItem: () => { throw new Error("closed"); }, setItem: () => { throw new Error("full"); } };
  assert.equal(readPageState("w-1", broken), null);
  assert.doesNotThrow(() => writePageState("w-1", 1, broken));
  assert.equal(readPageState("w-1", null), null);
});

test("a place is shown by its name, else its first text; what it sends is each parameter's number, in the URL's order", () => {
  assert.deepEqual(placeName({ admin1: "Region", country: "Exampleland", name: "Exampletown" }, "#1"),
    { name: "Exampletown", more: "Region · Exampleland" });
  assert.deepEqual(placeName({ city: null, label: "Sampleville" }, "#2"), { name: "Sampleville", more: "" });
  assert.deepEqual(placeName({ name: null }, "#3"), { name: "#3", more: "" });
  const target = { params: [["latitude", "lat"], ["longitude", "lon"]] };
  assert.deepEqual(sentValues(target, { lon: 13.41, lat: 52.52 }), [["latitude", "52.52"], ["longitude", "13.41"]]);
  assert.deepEqual(sentValues(target, { lat: 1.5, lon: null }), [["latitude", "1.5"], ["longitude", "—"]]);
});
