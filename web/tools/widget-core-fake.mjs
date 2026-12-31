// A stand-in Core for Home's background widgets (YN-296), answering the
// routes of core/src/widgets/routes.rs as they answer: the same paths, codes,
// statuses and bodies, from synthetic state. A test sets what each source
// would answer; nothing here reads a network. Used by the jsdom test and the
// browser check alike.
import { createHash } from "node:crypto";

export const WEATHER = "weather.example.test";
export const PRICES = "prices.example.test";
/** The search a list the user chooses names (YN-310 PR B), on a host of its own. */
export const PLACES = "places.example.test";
/** A spec 3 page's HTML (spec.rs `View`): a stand-in page, never loaded here. */
export const PAGE_HTML = '<!doctype html><html><head><meta charset="utf-8"></head><body><script>parent.postMessage({type:"yuzuno:ready"},"*")</script></body></html>';
/** A spec 3 definition (YN-310): the places the user chooses, searched on PLACES, every place's forecast read at once on
 * WEATHER, its page given one value of each. */
export const pageSpec = (extra = {}) => ({
  spec: 3, title: "Weather by place", intervalMinutes: 30, size: "large",
  choices: { places: { search: { url: `https://${PLACES}/v1/search?name={query}&language={locale}&count=8`, each: "/results" },
    send: { lat: { path: "/latitude", min: -90, max: 90, decimals: 2 }, lon: { path: "/longitude", min: -180, max: 180, decimals: 2 } },
    show: { name: "/name", country: "/country" }, max: 8 } },
  source: { type: "http", url: `https://${WEATHER}/v1/forecast?latitude={places.lat}&longitude={places.lon}&current=temperature_2m` },
  view: { fields: { now: { each: "", take: { temp: "/current/temperature_2m" } } }, html: PAGE_HTML },
  display: {},
  ...extra,
});

export const weatherSpec = (extra = {}) => ({
  spec: 1, title: "Weather", intervalMinutes: 30, size: "small",
  source: { type: "http", url: `https://${WEATHER}/v1/now?lat=0&lon=0`, headers: { accept: "application/json" }, secretHeaders: {} },
  display: { metrics: [{ label: "Now", path: "/current/temp", unit: "°C", decimals: 1 }], history: { path: "/current/temp", label: "Now" } },
  attribution: { text: "Weather data: Example Weather (synthetic)", url: `https://${WEATHER}/` },
  ...extra,
});
export const priceSpec = (extra = {}) => ({
  spec: 1, title: "Coin price", intervalMinutes: 15, size: "wide",
  source: { type: "http", url: `https://${PRICES}/v3/simple?ids=coin`, headers: { accept: "application/json" }, secretHeaders: { "x-api-key": "prices-demo" } },
  display: { metrics: [{ label: "Coin", path: "/coin/usd", unit: "USD" }], history: { path: "/coin/usd", label: "Coin" } },
  ...extra,
});
/** A definition of a later format (design r2 §2.1, synthetic hosts): two reads on one host, the city's coordinates
 * first. Its `source` and `display` are where spec 1 has them. */
export const chainSpec = (extra = {}) => ({
  spec: 2, title: "Weather by city", intervalMinutes: 30, size: "small",
  inputs: { city: { type: "text", value: "Berlin", maxLength: 64 } },
  before: [{ id: "geo", source: { type: "http", url: `https://${WEATHER}/v1/geocode?name={city}&count=1`, headers: { accept: "application/json" } },
    keep: { lat: { path: "/results/0/latitude", type: "number", min: -90, max: 90 }, lon: { path: "/results/0/longitude", type: "number", min: -180, max: 180 } },
    cacheMinutes: 1440 }],
  source: { type: "http", url: `https://${WEATHER}/v1/now?lat={geo.lat}&lon={geo.lon}`, headers: { accept: "application/json" } },
  display: { metrics: [{ label: "Now", path: "/current/temp", unit: "°C", decimals: 1 }], history: { path: "/current/temp", label: "Now" } },
  attribution: { text: "Weather data: Example Weather (synthetic)", url: `https://${WEATHER}/` },
  ...extra,
});
/** A definition of a format no Core has yet: no `source`, no `display`, parts this page has never seen. */
export const unknownSpec = (extra = {}) => ({
  spec: 7, title: { en: "Coin range" }, intervalMinutes: "15", size: "huge",
  steps: [{ get: `https://${PRICES}/v9/chart?days=7`, keep: ["/prices"] }],
  transform: { lang: "js", code: "function transform(input) { return { metrics: [] }; }" },
  ...extra,
});
/** A spec 2 definition that runs code on what it reads (PR 2-4, spec.rs `Transform`, synthetic hosts): its source's
 * answer at a path and a value its first step kept, its `display` `{}`. Nothing here runs the code. */
export const CODE_TEXT = [
  "// Synthetic: the temperature now, and in Fahrenheit.",
  "function transform(input) {",
  "  const c = input.now;",
  "  return { metrics: [{ label: \"Now\", value: c, unit: \"°C\", decimals: 1 }, { label: \"Now (°F)\", value: c * 9 / 5 + 32, unit: \"°F\", decimals: 0 }], point: c };",
  "}",
].join("\n");
export const codeSpec = (extra = {}) => ({
  ...chainSpec(),
  title: "Weather with code",
  display: {},
  transform: { lang: "js", fields: { now: { path: "/current/temp" }, lat: { keep: "geo.lat" }, past: { history: true } }, code: CODE_TEXT },
  ...extra,
});
export const usageSpec = (extra = {}) => ({
  spec: 1, title: "Usage left", intervalMinutes: 5, size: "wide",
  source: { type: "quota", show: ["claude", "codex"] }, display: { quota: "weekLeft" },
  ...extra,
});

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The SHA-256 of a code's UTF-8 bytes, and how many: what Core offers of it (authorize.rs `offered_code`). */
export const codeDigest = (code) => createHash("sha256").update(code, "utf8").digest("hex");
export const codeBytes = (code) => Buffer.byteLength(code, "utf8");
const at = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const pointer = (value, path) => path.split("/").slice(1).reduce((node, part) => (node == null ? undefined : node[part]), value);
const refused = (status, code, rest) => ({ status, body: { error: code, message: `${code}: ${rest}` } });

/** A snapshot from an answer, as map.rs maps it: Metrics of finite numbers, each rounded to its decimals and with
 * its value in the snapshot before as `previous`; a LineChart "c" of `display.line` as [x, y] pairs; and the
 * history's value apart, as `point` (Core keeps it in the widget's history, never in the snapshot).
 * `mapping_missing` when a path finds nothing, `mapping_type` when it finds no number. */
function mapped(spec, answer, previous = null) {
  const number = (path) => {
    const value = pointer(answer, path);
    if (value === undefined) return { error: "mapping_missing" };
    return typeof value === "number" && Number.isFinite(value) ? { value } : { error: "mapping_type" };
  };
  const before = previous?.elements?.m?.props?.items ?? [];
  const items = [];
  for (const [i, metric] of (spec.display.metrics ?? []).entries()) {
    const found = number(metric.path);
    if (found.error) return found;
    const scale = 10 ** (metric.decimals ?? 0);
    const value = metric.decimals == null ? found.value : Math.round(found.value * scale) / scale;
    const item = { label: metric.label, value, ...(metric.unit ? { unit: metric.unit } : {}) };
    if (before[i]?.label === metric.label && typeof before[i]?.value === "number") item.previous = before[i].value;
    items.push(item);
  }
  const elements = { r: { type: "Group", props: {}, children: ["m"] }, m: { type: "Metrics", props: { items } } };
  const line = spec.display.line;
  if (line) {
    const xs = pointer(answer, line.x);
    const ys = pointer(answer, line.y);
    if (xs === undefined || ys === undefined) return { error: "mapping_missing" };
    if (!Array.isArray(xs) || !Array.isArray(ys) || xs.length !== ys.length || !xs.length || xs.length > 500
      || !ys.every((y) => typeof y === "number" && Number.isFinite(y))) return { error: "mapping_type" };
    const axis = (path) => path.split("/").pop() || line.label;
    elements.r.children.push("c");
    elements.c = { type: "LineChart", props: { id: "c", title: line.label, x: { label: axis(line.x) },
      y: { label: axis(line.y), ...(line.unit ? { unit: line.unit } : {}) },
      series: [{ name: line.label, points: xs.map((x, i) => [x, ys[i]]) }] } };
  }
  let point;
  if (spec.display.history) {
    const found = number(spec.display.history.path);
    if (found.error) return found;
    point = found.value;
  }
  return { body: { root: "r", elements }, point };
}

/** A query's parts as chain.rs `Template` reads a URL: a value as written, or, in a spec 2 definition, a whole
 * query value from an input (`{city}`) or a step's kept field (`{geo.lat}`). */
function template(url, placeholders) {
  const cut = url.indexOf("?");
  const [base, query] = cut < 0 ? [url, null] : [url.slice(0, cut), url.slice(cut + 1)];
  const parsed = new URL(base);
  const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const parts = query === null ? [] : query.split("&").map((part) => {
    const found = placeholders ? /^([^=]*)=\{([^{}]+)\}$/.exec(part) : null;
    if (found) {
      const [, param, inner] = found;
      return inner.includes(".") ? { param, step: inner.split(".")[0], field: inner.split(".")[1] } : { param, input: inner };
    }
    const eq = part.indexOf("=");
    return eq < 0 ? { param: part, raw: part } : { param: part.slice(0, eq), value: part.slice(eq + 1), raw: part };
  });
  return { base, host, path: parsed.pathname, parts };
}
/** A definition's reads, in order, the source last (`source`), as chain.rs plans them. */
function readsOf(spec) {
  const chained = spec.spec >= 2;
  return [...(chained && Array.isArray(spec.before) ? spec.before : []).map((step) => ({ id: step.id, source: step.source, keep: step.keep ?? {},
    cacheMinutes: step.cacheMinutes })), { id: "source", source: spec.source, keep: {} }]
    .map((read) => ({ ...read, template: template(read.source.url, chained), slots: [...new Set(Object.values(read.source.secretHeaders ?? {}))].sort() }));
}
/** chain.rs `view`: a read as an offer shows it. */
function stepView(read, inputs) {
  const sends = read.template.parts.map((part) => (part.raw !== undefined ? (part.value === undefined ? { param: part.param } : { param: part.param, value: part.value })
    : part.input !== undefined ? { param: part.param, from: `inputs.${part.input}`, ...(inputs?.[part.input] ? { value: inputs[part.input].value } : {}) }
      : { param: part.param, from: `${part.step}.${part.field}` }));
  const keeps = Object.entries(read.keep).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, keep]) => ({ name, type: keep.type,
    ...(keep.min !== undefined ? { min: keep.min } : {}), ...(keep.max !== undefined ? { max: keep.max } : {}),
    ...(keep.type === "text" ? { maxLength: keep.maxLength ?? 64 } : {}) }));
  return { id: read.id, host: read.template.host, path: read.template.path, slots: read.slots, sends, ...(keeps.length ? { keeps } : {}),
    ...(read.cacheMinutes ? { cacheMinutes: read.cacheMinutes } : {}) };
}
/** chain.rs `requests`. */
function requestsOf(intervalMinutes, reads) {
  const perDay = Math.ceil(1440 / Math.max(1, intervalMinutes));
  const expected = reads.reduce((sum, read) => sum + (read.cacheMinutes ? Math.ceil(1440 / Math.max(read.cacheMinutes, intervalMinutes)) : perDay), 0);
  return { scheduledExpected: expected, scheduledMax: reads.length * perDay, perTrial: reads.length, perRefresh: reads.length };
}
/** A value a step keeps of its answer, as chain.rs `keep_from` checks it: there, of its type and range. */
function keptValue(keep, answer) {
  const value = pointer(answer, keep.path);
  if (value === undefined || value === null) return { fault: "keep_missing" };
  if (keep.type === "text") return typeof value === "string" && value.length <= (keep.maxLength ?? 64) ? { value } : { fault: "keep_type" };
  if (typeof value !== "number" || !Number.isFinite(value) || (keep.type === "integer" && !Number.isInteger(value))) return { fault: "keep_type" };
  if ((keep.min !== undefined && value < keep.min) || (keep.max !== undefined && value > keep.max)) return { fault: "keep_type" };
  return { value };
}
/** How long a trial's ID enables its version (guard.rs `TRIAL_FOR`). */
export const TRIAL_FOR = 30 * 60_000;
const RUN_LIMIT_FIELDS = ["version", "maxSteps", "runTimeoutSeconds", "maxRunKiB"];
const RUN_LIMIT_RANGES = { maxSteps: [1, 5], runTimeoutSeconds: [10, 180], maxRunKiB: [256, 16384] };
/** PR 2-4's (limits.rs `RunLimits`): whether code runs, and what a transform may use. */
const CODE_LIMIT_RANGES = { transformMemoryMiB: [16, 256], transformDeadlineMs: [50, 2000], transformInputKiB: [64, 4096], transformOutputKiB: [16, 1024] };
const CODE_LIMIT_DEFAULTS = { transforms: "on", transformMemoryMiB: 64, transformDeadlineMs: 500, transformInputKiB: 1024, transformOutputKiB: 256 };
/** What a transform's failure does to a run (runner.rs `Class`, transform.rs `Failed::class`): pause at once, pause
 * after the limits' failures in a row, or try again later. */
const CLOSED = new Set(["transforms_off", "runner_missing", "runner_untrusted", "runner_launch"]);
const PERMANENT = new Set(["transform_script", "transform_deadline", "transform_memory", "transform_stack", "transform_output", "transform_input", "runner_crashed"]);

/** A snapshot of a transform's output, as transform.rs `shown` builds it (map.rs `body`): its metrics, each rounded
 * to its decimals and with the snapshot before's value as `previous`, its line as a LineChart, and its point apart. */
function fromOutput(output, previous = null) {
  const before = previous?.elements?.m?.props?.items ?? [];
  const items = (output.metrics ?? []).map((metric, i) => {
    // A value is a finite number, rounded to its decimals, or a short text, kept as it is (transform.rs `shown`).
    const scale = 10 ** (metric.decimals ?? 0);
    const value = metric.decimals == null || typeof metric.value !== "number" ? metric.value : Math.round(metric.value * scale) / scale;
    const item = { label: metric.label, value, ...(metric.unit ? { unit: metric.unit } : {}) };
    if (before[i]?.label === metric.label && typeof before[i]?.value === "number") item.previous = before[i].value;
    return item;
  });
  const elements = { r: { type: "Group", props: {}, children: ["m"] }, m: { type: "Metrics", props: { items } } };
  if (output.line) {
    elements.r.children.push("c");
    elements.c = { type: "LineChart", props: { id: "c", title: output.line.label, x: { label: "x" },
      y: { label: output.line.label, ...(output.line.unit ? { unit: output.line.unit } : {}) },
      series: [{ name: output.line.label, points: output.line.points }] } };
  }
  return { body: { root: "r", elements }, point: output.point };
}

/**
 * The Core's state: `widgets` (each with its versions), `keys`, `limits`,
 * `sources` (host → {json} | {fail: code, retryAfter?}) and `usage`
 * ({accounts: [{scope, label, account}], read: bool, left: {scope: percent}}).
 * `clock()` gives now in ms. `specs`: the definition formats this Core reads; one of another is refused as
 * spec.rs does (`spec_version`), and a run of it pauses as the 2-0 Core does (`spec_unsupported`). A format above 1
 * that it reads asks for a newer page than one that sends a trial or enable of spec 1's shape (`needs_newer_page`,
 * design r2 §5.2–5.3). `refuse` (trial | enable | resume → code) makes that route refuse with the code.
 *
 * A Core that reads spec 2 is the one PR 2-1 merged (5a189c17, routes.rs, authorize.rs, schedule.rs, limits.rs): its
 * list names its `capabilities`; each HTTPS offer names its steps, requests, `transform: null` and `flowDigest`; a
 * spec 2 trial names the offer it shows and one that read it all gives a `trialId`, which enables that offer once
 * within 30 minutes; and it has its own run limits (`/widgets/run-limits`). `trying` holds the versions another page
 * is trying (`trial_running`); `duringTrial(step, index)` runs after each step a trial reads (a test changes what
 * the offer is there); `runLimitsStored` is what is saved, a later Core's fields included, and `laterRunLimits`
 * names the fields a later Core reads and writes beside this one's.
 *
 * `code: true` is the Core of PR 2-4 (a61309c5 ≡ 54d02d95: transform.rs, runner.rs, authorize.rs, schedule.rs,
 * limits.rs): a spec 2 version may run code, offered whole (`transform: {sha256, bytes, fields, code}`) and digested
 * with its reads; the list names whether code runs here (`capabilities.transforms`: the platform first, which is
 * `unsupported` unless a test opens this stand-in's own (`platform: "open"`), then the user's switch, then the runner,
 * `runner`: ok | missing | untrusted | launch); a trial checks its body, then the capability, then the code confirmed
 * (`runCode.sha256`), in Core's order; enable and resume refuse a version that runs code while none can run, before a
 * trial's ID is taken; a run of one pauses as failing, sending nothing and keeping its snapshot; and the run limits
 * take a partial update, the switch and code's limits included, turning it off pausing every widget that runs code.
 * `runLimitsUnreadable` (null, or the version saved where it reads) stands for saved run limits Core can't read
 * (limits.rs `read_run_limits`, YN-296 2-5): the defaults with the switch off and `unreadable: true`, until a valid
 * save; a save lets `unreadable` be. Nothing here runs the code: `outputs` (widget id → output | {fail, detail?} |
 * (answer) => either) is what its runner would have returned.
 */
export function widgetCore({ clock = () => Date.now(), specs = [1], code = false } = {}) {
  const state = {
    specs,
    refuse: new Map(),
    widgets: new Map(),
    keys: new Map(),
    limits: { version: 1, minIntervalMinutes: 5, maxActive: 10, concurrency: 4, perHostConcurrency: 1, requestTimeoutSeconds: 15,
      maxResponseKiB: 1024, refreshCooldownSeconds: 10, maxBackoffMinutes: 60, pauseAfterFailures: 3, historyPoints: 288 },
    sources: new Map(),
    usage: { accounts: [], read: false, left: {} },
    trials: new Map(),
    gates: new Map(),
    announced: 0,
    reads: [],
    runs: 0,
    // 5a189c17's: the trials given IDs, the versions being tried, and the run limits.
    trialIds: new Map(),
    trying: new Set(),
    duringTrial: null,
    issued: 0,
    runLimitsStored: null,
    laterRunLimits: [],
    kept: new Map(),
    // PR 2-4's.
    code,
    platform: "unsupported",
    runner: "ok",
    outputs: new Map(),
    runLimitsUnreadable: null,
    // YN-310 PR B's: each widget's lists (choices.rs `List`) by `widget/name`, its searches, and what an add's read of the new
    // list gives. `asideAdds` false: a Core before lead comment 17230, which adds a place only for the version enabled.
    lists: new Map(),
    asideAdds: true,
    searches: new Map(),
    searched: 0,
    addRead: null,
  };
  const now = () => clock();
  const reads = (spec) => state.specs.includes(spec?.spec) && !(spec?.spec === 2 && spec && "transform" in spec && !state.code);
  const runsCode = (spec) => !!spec && typeof spec === "object" && "transform" in spec;
  /** transform.rs `Capability`: the platform, then the switch, then the runner, the first that fails. */
  function capability() {
    if (state.platform !== "open") return "unsupported";
    if (runLimits().transforms === "off") return "off";
    if (state.runner === "untrusted") return "untrusted";
    if (state.runner !== "ok") return "missing";
    return "ready";
  }
  /** transform.rs `Closed::code`: why no code runs now, as a refusal or a run names it; null while it may. */
  function closedCode() {
    const now_ = capability();
    if (now_ === "ready") return null;
    if (now_ === "unsupported" || now_ === "off") return "transforms_off";
    return state.runner === "untrusted" ? "runner_untrusted" : state.runner === "launch" ? "runner_launch" : "runner_missing";
  }
  const closedRefusal = (code, what) => refused(409, code, `${code === "transforms_off" ? "no transform runs on this Core now" : "the runner cannot be used"}; ${what} runs a transform, so it is drafted and shown but not tried, enabled or resumed`);
  /** What the runner would have returned for this widget's code, given the source's answer. */
  function transformed(widgetId, answer) {
    const configured = state.outputs.get(widgetId);
    const out = typeof configured === "function" ? configured(answer) : configured;
    return out ?? { fail: "transform_script", detail: "ReferenceError: no output was set for this stand-in" };
  }
  // Whether this is the Core that reads chains (5a189c17), with all it added for them.
  const chains = () => state.specs.includes(2);
  // A version read as a chain is: spec 2, and spec 3 on a Core that reads it (YN-310).
  const chained = (spec) => spec?.spec === 2 || (spec?.spec === 3 && state.specs.includes(3));
  const later = (spec) => Number.isSafeInteger(spec?.spec) && spec.spec > 1;
  const specRefused = (spec) => (spec?.spec === 2 && spec && "transform" in spec && state.specs.includes(2)
    ? refused(400, "transform", "this Core runs no code on what a widget reads; this definition's transform is a later Core's")
    : refused(400, "spec_version", `this Core reads widget definitions of spec ${state.specs.filter((n) => n <= 2).join(" and ")}${later(spec) ? `, not spec ${spec.spec}` : ""}`));
  const refusal = (route) => {
    const code = state.refuse.get(route);
    return code ? refused(code === "spec_version" ? 400 : 409, code, `refused by this stand-in for ${route}`) : null;
  };

  function draft(id, spec, { author = "agent-1", createdAt = now() } = {}) {
    let widget = state.widgets.get(id);
    if (!widget) {
      widget = { id, versions: [], state: "draft", pausedReason: null, pausedBy: null, enabled: null, nextDue: null, retryAt: null,
        failures: 0, lastError: null, lastErrorAt: null, running: false, createdBy: author, createdAt: at(createdAt), snapshot: null,
        history: [], runs: [] };
      state.widgets.set(id, widget);
    }
    const version = widget.versions.length + 1;
    widget.versions.push({ version, spec, hash: digest(spec), author, createdAt: at(createdAt) });
    widget.updatedAt = at(createdAt);
    state.announced++;
    return widget;
  }

  function offer(widget, version) {
    const stored = widget.versions.find((v) => v.version === version);
    const spec = stored.spec;
    if (!reads(spec)) return { error: specRefused(spec).body.error, message: specRefused(spec).body.message };
    if (chains() && (spec.spec === 1 || chained(spec))) return chainOffer(stored, widget.id);
    // A later format this Core reads without a source of spec 1's shape: what it reaches, as it would say.
    if (typeof spec.source?.url !== "string" && spec.source?.type !== "quota") {
      return { version, hash: stored.hash, targets: [PRICES], account: "", slots: [], requestsPerDay: 0 };
    }
    if (spec.source.type === "quota") {
      if (!state.usage.read) return { error: "quota_unread", message: "quota_unread: claude-swap's accounts have not been read yet; try the widget first" };
      const accounts = state.usage.accounts.filter((a) => spec.source.show.includes(a.scope));
      if (!accounts.length) return { error: "quota_accounts", message: "quota_accounts: no account to show for this widget" };
      return { version, hash: stored.hash, targets: spec.source.show.map((s) => `quota:${s}`),
        account: accounts.map((a) => a.account).sort().join(","), slots: [], accounts, requestsPerDay: 288 };
    }
    const host = new URL(spec.source.url).hostname;
    const slots = [...new Set(Object.values(spec.source.secretHeaders ?? {}))].sort();
    const views = [];
    for (const slot of slots) {
      const key = state.keys.get(slot);
      if (!key) return { error: "secret_missing", message: `secret_missing: slot ${slot} has no key; the user sets it in Settings` };
      if (key.host !== host) return { error: "secret_host_mismatch", message: `secret_host_mismatch: slot ${slot} is bound to ${key.host}, not ${host}` };
      views.push(view(key));
    }
    return { version, hash: stored.hash, targets: [host], account: views.map((k) => `${k.slot}@${k.keyVersion}`).join(","), slots: views,
      requestsPerDay: Math.ceil(1440 / spec.intervalMinutes) };
  }
  const view = ({ slot, host, keyVersion, setAt }) => ({ slot, host, keyVersion, setAt });

  /** authorize.rs `offered`, as 5a189c17 has it. */
  function chainOffer(stored, widgetId) {
    const spec = stored.spec;
    // YN-310: a page (spec.rs `View::offered`) and the list the user chooses (authorize.rs `offered_choices`), in its digest.
    const page = spec.view ? { sha256: codeDigest(spec.view.html), bytes: codeBytes(spec.view.html), fields: spec.view.fields } : null;
    const listed = spec.choices ? offeredChoices(spec, widgetId) : null;
    // PR 2-4: the code's language, digest, bytes and fields, digested with the reads, so a byte of code is another offer.
    const code = state.code && runsCode(spec) ? spec.transform : null;
    const transform = code ? { sha256: codeDigest(code.code), bytes: codeBytes(code.code), fields: Object.keys(code.fields).sort(), code: code.code } : null;
    const flowDigest = (targets, account, steps) => digest({ targets, account, steps,
      transform: code ? { lang: code.lang, sha256: transform.sha256, bytes: transform.bytes, fields: code.fields } : null,
      ...(page ? { view: page } : {}), ...(listed ? { choices: listed } : {}) });
    if (spec.source.type === "quota") {
      if (!state.usage.read) return { error: "quota_unread", message: "quota_unread: claude-swap's accounts have not been read yet; try the widget first" };
      const accounts = state.usage.accounts.filter((a) => spec.source.show.includes(a.scope));
      if (!accounts.length) return { error: "quota_accounts", message: "quota_accounts: no account to show for this widget" };
      const targets = spec.source.show.map((s) => `quota:${s}`);
      const account = accounts.map((a) => a.account).sort().join(",");
      return { version: stored.version, hash: stored.hash, targets, account, slots: [], accounts, requestsPerDay: 288, transform: null,
        flowDigest: flowDigest(targets, account, []) };
    }
    const planned = readsOf(spec);
    const views = [];
    for (const read of planned) {
      for (const slot of read.slots) {
        const key = state.keys.get(slot);
        if (!key) return { error: "secret_missing", message: `secret_missing: slot ${slot} has no key; the user sets it in Settings` };
        if (key.host !== read.template.host) {
          return { error: "secret_host_mismatch", message: `secret_host_mismatch: slot ${slot} is bound to ${key.host}, not ${read.template.host}` };
        }
        if (!views.some((v) => v.slot === slot)) views.push(view(key));
      }
    }
    views.sort((a, b) => (a.slot < b.slot ? -1 : 1));
    const targets = [...new Set(planned.map((read) => read.template.host))];
    const account = views.map((k) => `${k.slot}@${k.keyVersion}`).join(",");
    const steps = planned.map((read) => stepView(read, spec.inputs));
    const requests = requestsOf(spec.intervalMinutes, planned);
    return { version: stored.version, hash: stored.hash, targets, account, slots: views, requestsPerDay: requests.scheduledMax, steps, requests,
      transform, ...(page ? { view: page } : {}), ...(listed ? { choices: listed } : {}), flowDigest: flowDigest(targets, account, steps) };
  }
  /** choices.rs `target`: where the list's numbers go, each query parameter with the number it takes. */
  function targetOf(spec, name) {
    const source = readsOf(spec).at(-1).template;
    return { host: source.host, path: source.path, params: source.parts.filter((part) => part.step === name).map((part) => [part.param, part.field]) };
  }
  /** choices.rs `use_of`. */
  const useOf = (spec, name) => digest({ target: targetOf(spec, name), send: spec.choices[name].send });
  const listKey = (widgetId, name) => `${widgetId}/${name}`;
  const listOf = (widgetId, name) => state.lists.get(listKey(widgetId, name)) ?? { revision: 0, usedFor: "", items: [], default: null };
  /** choices.rs `reads`: whether a version reads list `name`. */
  const readsList = (widget, version, name) => !!widget.versions.find((x) => x.version === version)?.spec.choices?.[name];
  const listView = (list, max) => ({ revision: list.revision, items: list.items.map(({ id, show }) => ({ id, show })), default: list.default, max });
  const round = (value, decimals) => Math.round(value * 10 ** decimals) / 10 ** decimals;
  /** authorize.rs `offered_choices`. */
  function offeredChoices(spec, widgetId) {
    const [name, choice] = Object.entries(spec.choices)[0];
    const list = listOf(widgetId, name);
    const search = template(choice.search.url, true);
    const use = useOf(spec, name);
    return { [name]: {
      search: { host: search.host, path: search.path, sends: stepView({ template: search, keep: {}, slots: [] }, {}).sends },
      target: targetOf(spec, name), send: choice.send, max: choice.max,
      items: list.items.map((item) => ({ id: item.id, show: item.show,
        send: Object.fromEntries(Object.entries(choice.send).map(([field, sent]) => [field, field in item.send ? round(item.send[field], sent.decimals) : null])) })),
      use, confirmed: list.items.length === 0 || list.usedFor === use,
      complete: list.items.every((item) => Object.keys(choice.send).every((field) => field in item.send)) } };
  }
  /** chain.rs `Origin::Choice`: each item's number, in order, joined by commas, with its decimals. */
  function chosenValues(spec, widgetId) {
    if (!spec.choices) return {};
    const [name, choice] = Object.entries(spec.choices)[0];
    const items = listOf(widgetId, name).items;
    return Object.fromEntries(Object.entries(choice.send).map(([field, sent]) =>
      [`${name}.${field}`, items.map((item) => round(item.send[field], sent.decimals).toFixed(sent.decimals)).join(",")]));
  }
  /** view.rs `snapshot`: each field's values, one item of each for each place read, and the places it read. */
  function viewOf(spec, answer, widgetId) {
    const name = spec.choices ? Object.keys(spec.choices)[0] : null;
    const ids = name ? listOf(widgetId, name).items.map((item) => item.id) : null;
    const data = {};
    for (const [field, shown] of Object.entries(spec.view.fields)) {
      if (shown.path !== undefined) {
        const value = pointer(answer, shown.path);
        if (value === undefined) return { error: "view_missing" };
        data[field] = value;
        continue;
      }
      const at = shown.each === "" ? answer : pointer(answer, shown.each);
      if (at === undefined) return { error: "view_missing" };
      const list = Array.isArray(at) ? at : [at];
      data[field] = list.map((item) => Object.fromEntries(Object.entries(shown.take).map(([key, path]) => [key, pointer(item, path) ?? null])));
      if (ids && data[field].length !== ids.length) return { error: "view_items" };
    }
    return { body: { view: data, ...(name ? { chosen: { [name]: ids } } : {}) } };
  }
  /** choices.rs `shown`: `body`'s values of the places `list` still holds, in the list's order, or null for none. */
  function shownOf(body, name, list) {
    const read = body?.chosen?.[name];
    if (!Array.isArray(read)) return null;
    const at = list.items.map((item) => read.indexOf(item.id)).filter((i) => i >= 0);
    if (!at.length) return null;
    const view = Object.fromEntries(Object.entries(body.view ?? {}).map(([field, values]) => [field, at.map((i) => values[i]).filter((v) => v !== undefined)]));
    return { view, chosen: { [name]: at.map((i) => read[i]) } };
  }
  const scopeOf = (made) => JSON.stringify([made.hash, made.targets, made.account, made.flowDigest]);
  const offerChanged = (made, id, v, what) => ({ status: 409, body: { error: "offer_changed",
    message: `offer_changed: version ${v} of widget ${id} would now reach other hosts, keys or steps than ${what}; read its offer again and try it again`,
    ...(made && !made.error ? { offer: made } : {}) } });

  /** One request of a read, as fetch.rs sends it: the URL with what the steps before it kept, the keys in headers. */
  function sendRead(read, kept, inputs) {
    const query = read.template.parts.map((part) => (part.raw !== undefined ? part.raw
      : `${part.param}=${encodeURIComponent(String(part.input !== undefined ? inputs?.[part.input]?.value ?? "" : kept[`${part.step}.${part.field}`]))}`));
    const sent = {};
    for (const [name, slot] of Object.entries(read.source.secretHeaders ?? {})) sent[name] = state.keys.get(slot)?.value;
    state.reads.push({ host: read.template.host, path: read.template.path, query: query.join("&"), headers: Object.keys(sent) });
    return state.sources.get(`${read.template.host}${read.template.path}`) ?? state.sources.get(read.template.host) ?? { fail: "connect" };
  }
  /** What a step kept of its answer, by `step.field`, or the fault. */
  function keepOf(read, answer, kept) {
    const values = {};
    for (const [name, keep] of Object.entries(read.keep)) {
      const found = keptValue(keep, answer);
      if (found.fault) return { fault: found.fault };
      kept[`${read.id}.${name}`] = found.value;
      values[name] = found.value;
    }
    return { values };
  }
  const reason = (code, read, last) => (read.id === "source" || read === last ? code : `${code}@${read.id}`);

  /** schedule.rs `trial` of a spec 2 version on 5a189c17, once the trial's body has been checked against `made`. */
  function chainTrial(widget, stored, made, cooldown) {
    const spec = stored.spec;
    const planned = readsOf(spec);
    const last = planned[planned.length - 1];
    const limits = runLimits();
    if (planned.length > limits.maxSteps) return { ok: false, error: "steps" };
    const kept = chosenValues(spec, widget.id);
    const steps = [];
    const asked = scopeOf(made);
    for (const [i, read] of planned.entries()) {
      const ended = (code, answer) => {
        if (read !== last) steps.push({ id: read.id, host: read.template.host, ok: false, ...(answer !== undefined ? { answer } : {}), error: code });
        return { ok: false, error: reason(code, read, last), ...(steps.length ? { steps } : {}) };
      };
      // guard.rs `trial`: each step checked right before it is sent; the version or a key changed, nothing more is.
      if (i > 0) {
        const now_ = offer(widget, stored.version);
        if (now_.error || scopeOf(now_) !== asked) return { ...ended("offer_changed"), stale: true };
      }
      const gate = state.gates.get(read.template.host);
      if (gate && gate > now()) {
        if (i === 0) return { refusal: refused(429, "rate_limited", `its source asked not to be read again before ${at(gate)}`) };
        return { ...ended("rate_limited"), retryAt: at(gate) };
      }
      const answer = sendRead(read, kept, spec.inputs);
      state.duringTrial?.(read, i);
      if (answer.fail) {
        const out = ended(answer.fail);
        if (answer.retryAfter) {
          const until = now() + Math.max(answer.retryAfter * 1000, cooldown);
          state.gates.set(read.template.host, until);
          out.retryAt = at(until);
        }
        return out;
      }
      if (read === last && state.code && runsCode(spec)) {
        // schedule.rs `read_trial`: its code, once, with no history; the switch turned off meanwhile starts nothing.
        const base = { ok: true, observedAt: at(now()), answer: answer.json, ...(steps.length ? { steps } : {}), stale: false };
        const closed = closedCode();
        if (closed) return { ...base, error: closed };
        const out = transformed(widget.id, answer.json);
        if (out.fail) return { ...base, error: out.fail, ...(out.detail && !["transform_input", "transform_deadline"].includes(out.fail) ? { detail: out.detail.slice(0, 200) } : {}) };
        return { ...base, snapshot: fromOutput(out.output ?? out).body, output: out.output ?? out };
      }
      if (read === last) {
        const out = spec.view ? viewOf(spec, answer.json, widget.id) : mapped(spec, answer.json);
        return { ok: true, observedAt: at(now()), answer: answer.json, ...(out.body ? { snapshot: out.body } : { error: out.error }),
          ...(steps.length ? { steps } : {}) };
      }
      const found = keepOf(read, answer.json, kept);
      if (found.fault) return ended(found.fault, answer.json);
      steps.push({ id: read.id, host: read.template.host, ok: true, answer: answer.json, kept: found.values });
    }
    return { ok: false, error: "steps", steps };
  }

  /** A run's reads of a spec 2 version (schedule.rs `read_chain`): a step's kept values are reused while cached. */
  function chainRun(widget, spec) {
    const planned = readsOf(spec);
    const last = planned[planned.length - 1];
    if (planned.length > runLimits().maxSteps) return { fail: "steps" };
    const kept = chosenValues(spec, widget.id);
    for (const read of planned) {
      const cacheKey = `${widget.id}#${widget.enabled.version}#${read.id}`;
      const cached = state.kept.get(cacheKey);
      if (read !== last && cached && read.cacheMinutes && now() - cached.at < read.cacheMinutes * 60_000) {
        Object.assign(kept, cached.values);
        continue;
      }
      const answer = sendRead(read, kept, spec.inputs);
      if (answer.fail) return { fail: reason(answer.fail, read, last), retryAfter: answer.retryAfter };
      if (read === last) return answer;
      const values = {};
      const found = keepOf(read, answer.json, values);
      if (found.fault) return { fail: reason(found.fault, read, last) };
      Object.assign(kept, values);
      state.kept.set(cacheKey, { at: now(), values });
    }
    return { fail: "steps" };
  }

  /** limits.rs `run_limits`: the fields this Core knows of what is saved, or the defaults. */
  function runLimits() {
    if (state.code) {
      // Saved ones it can't read: the defaults, the switch off, and said (limits.rs `read_run_limits`).
      if (state.runLimitsUnreadable !== null) {
        return { version: state.runLimitsUnreadable, maxSteps: 3, runTimeoutSeconds: 45, maxRunKiB: 2048, ...CODE_LIMIT_DEFAULTS, transforms: "off",
          unreadable: true };
      }
      // limits.rs `run_limits` of PR 2-4: every field, each saved one over its default.
      return { version: 0, maxSteps: 3, runTimeoutSeconds: 45, maxRunKiB: 2048, ...CODE_LIMIT_DEFAULTS, ...(state.runLimitsStored ?? {}) };
    }
    const stored = state.runLimitsStored ?? {};
    const known = Object.fromEntries(Object.entries(stored).filter(([name]) => RUN_LIMIT_FIELDS.includes(name) || state.laterRunLimits.includes(name)));
    const fine = RUN_LIMIT_FIELDS.every((name) => Number.isSafeInteger(known[name]))
      && Object.entries(RUN_LIMIT_RANGES).every(([name, [low, high]]) => known[name] >= low && known[name] <= high);
    return fine ? known : { version: 0, maxSteps: 3, runTimeoutSeconds: 45, maxRunKiB: 2048,
      ...Object.fromEntries(state.laterRunLimits.filter((name) => name in stored).map((name) => [name, stored[name]])) };
  }

  // routes.rs `view`: a usage widget's time is its readings' (stale after 600 s), an HTTPS one's after twice its interval.
  const stale = (spec, observedAt) => now() - Date.parse(observedAt) > (spec.source?.type === "quota" ? 600_000 : 2 * spec.intervalMinutes * 60_000);
  function list() {
    return [...state.widgets.values()].map((widget) => {
      const latest = widget.versions[widget.versions.length - 1];
      const running = widget.enabled ? widget.versions.find((v) => v.version === widget.enabled.version) : latest;
      const pending = !widget.enabled || latest.version > widget.enabled.version ? latest : null;
      const { versions: _versions, ...rest } = widget;
      // routes.rs `view` (YN-310): the version shown's page, and its list, never what an item sends.
      const page = running.spec.view && state.specs.includes(3)
        ? { version: running.version, sha256: codeDigest(running.spec.view.html), bytes: codeBytes(running.spec.view.html) } : null;
      const entry = running.spec.choices && state.specs.includes(3) ? Object.entries(running.spec.choices)[0] : null;
      const chosen = entry ? listOf(widget.id, entry[0]) : null;
      const choices = entry ? { ...listView(chosen, entry[1].max), name: entry[0],
        confirmed: chosen.items.length === 0 || chosen.usedFor === useOf(running.spec, entry[0]) } : null;
      // choices.rs `shown`: only the data of places the list still holds, in its order; none of them, no snapshot.
      const body = widget.snapshot && entry ? shownOf(widget.snapshot.body, entry[0], chosen) : widget.snapshot?.body;
      return { ...rest, page, choices, title: running.spec.title, size: running.spec.size, intervalMinutes: running.spec.intervalMinutes,
        latestVersion: latest.version, draft: pending && { version: pending.version, hash: pending.hash, author: pending.author, createdAt: pending.createdAt },
        snapshot: widget.snapshot && body ? { ...widget.snapshot, body, stale: stale(running.spec, widget.snapshot.observedAt) } : null };
    });
  }

  /** The source's answer to one read of `spec`, as fetch.rs would give it. */
  function read(spec) {
    if (spec.source.type === "quota") {
      if (!state.usage.read) return { fail: "quota_unread", reading: true };
      // As quota_source.rs `week` writes them: the share left, rounded, and when it resets in Core's fixed form.
      const items = spec.source.show.map((scope) => ({ label: scope === "claude" ? "Claude week left" : "Codex week left",
        value: Math.round(state.usage.left[scope] ?? 0), unit: "%", detail: "Resets 2026-12-30 00:00 UTC" }));
      return { usage: { root: "r", elements: { r: { type: "Group", props: {}, children: ["m"] }, m: { type: "Metrics", props: { items } } } } };
    }
    const host = new URL(spec.source.url).hostname;
    const sent = {};
    for (const [name, slot] of Object.entries(spec.source.secretHeaders ?? {})) sent[name] = state.keys.get(slot)?.value;
    state.reads.push({ host, headers: Object.keys(sent) });
    return state.sources.get(host) ?? { fail: "connect" };
  }

  /** One scheduled or manual read of an active widget, finished at once. */
  function run(widget, trigger = "schedule") {
    const stored = widget.versions.find((v) => v.version === widget.enabled.version);
    const spec = stored.spec;
    const runId = `run-${++state.runs}`;
    if (!reads(spec)) {
      // schedule.rs `execute`: a later spec pauses at once, sending nothing, keeping the last snapshot; any other
      // definition it can't read is core_error, tried again after a minute.
      const observedAt = at(now());
      const reason = later(spec) ? "spec_unsupported" : "core_error";
      Object.assign(widget, { failures: widget.failures + 1, lastError: reason, lastErrorAt: observedAt });
      if (reason === "spec_unsupported") Object.assign(widget, { state: "paused", pausedReason: "failing", pausedBy: null, nextDue: null, retryAt: null });
      else widget.retryAt = at(now() + 60_000);
      widget.runs = [{ id: runId, slot: runId, trigger, missed: 0, status: "failed", reason, startedAt: observedAt, finishedAt: observedAt },
        ...widget.runs].slice(0, 5);
      state.announced++;
      return runId;
    }
    if (state.code && runsCode(spec) && closedCode()) {
      // schedule.rs `execute`: no code can run, so it sends nothing, starts nothing, and pauses as failing, keeping its
      // last good snapshot.
      const observedAt = at(now());
      const reason = closedCode();
      Object.assign(widget, { state: "paused", pausedReason: "failing", pausedBy: null, nextDue: null, retryAt: null,
        failures: widget.failures + 1, lastError: reason, lastErrorAt: observedAt });
      widget.runs = [{ id: runId, slot: runId, trigger, missed: 0, status: "failed", reason, startedAt: observedAt, finishedAt: observedAt },
        ...widget.runs].slice(0, 5);
      state.announced++;
      return runId;
    }
    if (spec.choices && listOf(widget.id, Object.keys(spec.choices)[0]).items.length === 0) {
      // schedule.rs `tick`: an empty list is read no more until a place is added; nothing was sent.
      widget.nextDue = at(now() + spec.intervalMinutes * 60_000);
      return null;
    }
    const answer = chains() && chained(spec) && spec.source.type !== "quota" ? chainRun(widget, spec) : read(spec);
    const observedAt = at(now());
    let body = answer.usage;
    let error = answer.fail ?? null;
    if (answer.json && state.code && runsCode(spec)) {
      const out = transformed(widget.id, answer.json);
      if (out.fail) {
        error = out.fail;
        // runner.rs `Class`: a closed runner pauses at once, a permanent failure after the limits' failures, a busy
        // runner is tried again later; the snapshot stays.
        if (CLOSED.has(error)) Object.assign(widget, { state: "paused", pausedReason: "failing", pausedBy: null, nextDue: null });
        else if (!PERMANENT.has(error)) widget.retryAt = at(now() + 60_000);
      } else {
        const shown = fromOutput(out.output ?? out, widget.snapshot?.body);
        body = shown.body;
        if (typeof shown.point === "number") {
          widget.history = [...widget.history, { slot: runId, observedAt, value: shown.point }].slice(-state.limits.historyPoints);
        }
      }
    } else if (answer.json && spec.view) {
      const out = viewOf(spec, answer.json, widget.id);
      body = out.body;
      error = out.error ?? null;
    } else if (answer.json) {
      const out = mapped(spec, answer.json, widget.snapshot?.body);
      body = out.body;
      error = out.error ?? null;
      if (typeof out.point === "number") {
        widget.history = [...widget.history, { slot: runId, observedAt, value: out.point }].slice(-state.limits.historyPoints);
      }
    }
    if (body) {
      widget.snapshot = { observedAt, body, runId };
      widget.failures = 0;
      widget.lastError = null;
    } else {
      widget.failures++;
      widget.lastError = error;
      widget.lastErrorAt = observedAt;
      if (answer.retryAfter) widget.retryAt = at(now() + answer.retryAfter * 1000);
      if (/^auth_/.test(error ?? "")) Object.assign(widget, { state: "paused", pausedReason: "auth", pausedBy: null });
      else if (widget.failures >= state.limits.pauseAfterFailures) Object.assign(widget, { state: "paused", pausedReason: "failing", pausedBy: null });
    }
    widget.runs = [{ id: runId, slot: runId, trigger, missed: 0, status: body ? "ok" : "failed", reason: error, startedAt: observedAt,
      finishedAt: observedAt }, ...widget.runs].slice(0, 5);
    widget.nextDue = at(now() + spec.intervalMinutes * 60_000);
    state.announced++;
    return runId;
  }

  /** `GET /api/routing/allowances` as far as a usage widget meets it: a read wakes the quota reader when it hasn't read
   * the accounts (as Core's does), and says "reading" until it has; then Claude's accounts, as read at `observedAt`. */
  function allowances() {
    if (!state.usage.read) state.usage.woken = (state.usage.woken ?? 0) + 1;
    const claude = state.usage.read ? {
      observedAt: state.usage.observedAt ?? at(now()), stale: false,
      accounts: state.usage.accounts.filter((a) => a.scope === "claude").map((a, i) => ({ number: i + 1, fingerprint: a.account.split(":").pop(), active: i === 0 })),
    } : null;
    return { at: at(now()), reading: !state.usage.read, nextAt: null, claude, codex: [], deepseek: [], noAllowance: [] };
  }

  const routes = [
    ["GET", /^\/routing\/allowances$/, () => ({ body: allowances() })],
    ["GET", /^\/widgets$/, () => ({ body: { widgets: list(), ...(chains() ? { capabilities: { specs: state.specs, transforms: state.code ? capability() : "unsupported" } } : {}) } })],
    ["GET", /^\/widgets\/run-limits$/, () => (chains() ? { body: runLimits() } : { status: 404, body: { error: "", message: "no route" }, missing: true })],
    ["PUT", /^\/widgets\/run-limits$/, (_m, body) => {
      if (!chains()) return { status: 404, body: { error: "", message: "no route" }, missing: true };
      if (state.code) {
        // PR 2-4's `put_run_limits`: the version read, and only the fields given change; none unknown. `unreadable`, as
        // a page read it, is let be.
        body = Object.fromEntries(Object.entries(body ?? {}).filter(([name]) => name !== "unreadable"));
        const known = ["version", ...Object.keys(RUN_LIMIT_RANGES), "transforms", ...Object.keys(CODE_LIMIT_RANGES)];
        const names = Object.keys(body ?? {});
        if (!names.includes("version") || !names.every((name) => known.includes(name))) {
          return refused(400, "invalid_input", "the body is the version read and the run limits to change (a field is missing, unknown or of the wrong kind at line 1, column 1)");
        }
        const current = runLimits();
        if (body.version !== current.version) {
          return refused(409, "version_conflict", `the run limits changed since the page read them (version ${current.version} now, not ${body.version})`);
        }
        for (const [name, [low, high]] of Object.entries({ ...RUN_LIMIT_RANGES, ...CODE_LIMIT_RANGES })) {
          if (name in body && (!Number.isSafeInteger(body[name]) || body[name] < low || body[name] > high)) {
            return refused(400, "invalid_input", `${name} is a whole number from ${low} to ${high}`);
          }
        }
        if ("transforms" in body && body.transforms !== "on" && body.transforms !== "off") return refused(400, "invalid_input", "transforms is on or off");
        const wasOn = current.transforms === "on";
        const { unreadable: _unreadable, ...holding } = current;
        state.runLimitsStored = { ...(state.runLimitsUnreadable !== null ? holding : state.runLimitsStored ?? {}), ...body, version: current.version + 1 };
        state.runLimitsUnreadable = null;
        state.runLimitsPuts = [...(state.runLimitsPuts ?? []), body];
        if (wasOn && runLimits().transforms === "off") {
          // Turned off: every enabled widget that runs code pauses at once as failing, keeping its snapshot; chains go on.
          for (const widget of state.widgets.values()) {
            const running = widget.enabled && widget.versions.find((v) => v.version === widget.enabled.version);
            if (widget.state === "active" && running && runsCode(running.spec)) {
              Object.assign(widget, { state: "paused", pausedReason: "failing", pausedBy: null, nextDue: null, retryAt: null,
                lastError: "transforms_off", lastErrorAt: at(now()) });
            }
          }
        }
        state.announced++;
        return { body: runLimits() };
      }
      // routes.rs `put_run_limits`: every field, none unknown (deny_unknown_fields).
      const fields = [...RUN_LIMIT_FIELDS, ...state.laterRunLimits];
      const names = Object.keys(body ?? {});
      if (!RUN_LIMIT_FIELDS.every((name) => names.includes(name)) || !names.every((name) => fields.includes(name))) {
        return refused(400, "invalid_input", "the body is not the widget run limits, every field with the version read (a field is missing, unknown or of the wrong kind at line 1, column 1)");
      }
      const current = runLimits();
      if (body.version !== current.version) {
        return refused(409, "version_conflict", `the run limits changed since the page read them (version ${current.version} now, not ${body.version})`);
      }
      for (const [name, [low, high]] of Object.entries(RUN_LIMIT_RANGES)) {
        if (!Number.isSafeInteger(body[name]) || body[name] < low || body[name] > high) return refused(400, "invalid_input", `${name} is a whole number from ${low} to ${high}`);
      }
      const saved = { ...body, version: current.version + 1 };
      // limits.rs `save_run_limits`: a later Core's fields saved beside them are kept.
      state.runLimitsStored = { ...(state.runLimitsStored ?? {}), ...saved };
      state.announced++;
      return { body: runLimits() };
    }],
    ["GET", /^\/widgets\/limits$/, () => ({ body: state.limits })],
    ["PUT", /^\/widgets\/limits$/, (_m, body) => {
      if (body.version !== state.limits.version) return refused(409, "version_conflict", `the limits are at version ${state.limits.version}`);
      state.limits = { ...body, version: state.limits.version + 1 };
      state.announced++;
      return { body: state.limits };
    }],
    ["GET", /^\/widget-keys$/, () => ({ body: { keys: [...state.keys.values()].map(view) } })],
    ["PUT", /^\/widget-keys\/([^/]+)$/, ([slot], body) => {
      const keys = Object.keys(body ?? {}).sort().join(",");
      if (keys !== "host,value") return refused(400, "invalid_input", "a widget key: {value, host}");
      const old = state.keys.get(slot);
      const key = { slot, host: body.host, value: body.value, keyVersion: digest({ slot, n: (old?.n ?? 0) + 1 }).slice(0, 16),
        n: (old?.n ?? 0) + 1, setAt: at(now()) };
      state.keys.set(slot, key);
      state.announced++;
      return { body: view(key) };
    }],
    ["DELETE", /^\/widget-keys\/([^/]+)$/, ([slot]) => {
      const removed = state.keys.delete(slot);
      state.announced++;
      return { body: { removed } };
    }],
    ["GET", /^\/widgets\/([^/]+)\/versions\/(\d+)$/, ([id, v]) => {
      const widget = state.widgets.get(id);
      const stored = widget?.versions.find((x) => x.version === Number(v));
      if (!stored) return refused(404, "not_found", `widget ${id} has no version ${v}`);
      const made = offer(widget, stored.version);
      return { body: { ...stored, ...(made.error ? { offerError: made } : { offer: made }) } };
    }],
    ["POST", /^\/widgets\/([^/]+)\/versions\/(\d+)\/trial$/, ([id, v], body) => {
      const widget = state.widgets.get(id);
      const stored = widget?.versions.find((x) => x.version === Number(v));
      if (!stored) return refused(404, "not_found", `widget ${id} has no version ${v}`);
      // schedule.rs `trial`: the definition is read before the cooldown; a later one asks for its scope (§5.2).
      if (!reads(stored.spec)) return specRefused(stored.spec);
      let made = null;
      if (chains() && chained(stored.spec)) {
        // authorize.rs `asked`: the offer the page shows, every field but `runCode`, none unknown; the offer now.
        const fields = ["hash", "targets", "account", "flowDigest", "runCode", ...(stored.spec.spec === 3 ? ["sendChoices"] : [])];
        const badCode = state.code && body?.runCode != null
          && (typeof body.runCode !== "object" || Object.keys(body.runCode).join(",") !== "sha256" || typeof body.runCode.sha256 !== "string");
        if (body && typeof body === "object" && (!Object.keys(body).every((name) => fields.includes(name)) || badCode)) {
          return refused(400, "invalid_input", "a trial names the offer it shows: {hash, targets, account, flowDigest, runCode}");
        }
        if (!body?.hash || !Array.isArray(body?.targets) || typeof body?.account !== "string" || !body?.flowDigest) {
          return refused(409, "needs_newer_page", `version ${v} of widget ${id} is spec 2; this page cannot show all it reads, so it cannot try it. Reload Home`);
        }
        made = offer(widget, stored.version);
        if (made.error) return refused(409, made.error, made.message.split(": ").slice(1).join(": "));
        if (!state.code && (scopeOf(made) !== scopeOf(body) || body.runCode !== undefined)) return offerChanged(made, id, v, "the page showed");
        // YN-310: the list the user chooses, one item at least, sent only for the use it was, or is now, confirmed for.
        const list = made.choices ? Object.values(made.choices)[0] : null;
        if (!list && body.sendChoices !== undefined) return offerChanged(made, id, v, "the page showed");
        if (list && body.sendChoices !== undefined && body.sendChoices?.use !== list.use) return offerChanged(made, id, v, "the page showed");
        if (list && !list.items.length) return refused(409, "choices_empty", `version ${v} of widget ${id} reads the list the user chooses, which is empty: pick a first place in its trial; nothing was sent`);
        if (list && !list.complete) return refused(409, "choices_incomplete", `version ${v} of widget ${id} sends a number of each place that its places were not picked with`);
        if (list && !list.confirmed && body.sendChoices === undefined) return refused(409, "choices_not_confirmed", `version ${v} of widget ${id} sends the list's places otherwise than they were confirmed for`);
        if (state.code) {
          // authorize.rs `asked`, then schedule.rs `trial` steps 4–5: the offer, the capability, the code confirmed.
          if (scopeOf(made) !== scopeOf(body) || (!runsCode(stored.spec) && body.runCode != null)) return offerChanged(made, id, v, "the page showed");
          if (runsCode(stored.spec)) {
            const closed = closedCode();
            if (closed) return closedRefusal(closed, `version ${v} of widget ${id}`);
            if (body.runCode == null) return refused(409, "code_not_confirmed", `version ${v} of widget ${id} runs code; its trial runs it once only when the user confirms that very code (runCode.sha256)`);
            if (body.runCode.sha256 !== made.transform.sha256) return offerChanged(made, id, v, "the code the page confirmed");
          }
        }
      } else if (later(stored.spec) && !body?.hash) return refused(409, "needs_newer_page", `version ${v} of widget ${id} is tried with the scope a newer page shows`);
      const forced = refusal("trial");
      if (forced) return forced;
      const key = `${id}#${v}`;
      if (chains() && state.trying.has(key)) {
        return refused(409, "trial_running", `version ${v} of widget ${id} is being tried now; its answer goes to the page that tried it`);
      }
      const last = state.trials.get(key);
      const cooldown = state.limits.refreshCooldownSeconds * 1000;
      if (last != null && now() - last < cooldown) {
        return refused(429, "cooldown", `version ${v} of widget ${id} was just tried; try again in ${Math.max(1, Math.ceil((cooldown - (now() - last)) / 1000))} s`);
      }
      state.trials.set(key, now());
      const spec = stored.spec;
      if (made && spec.source.type !== "quota") {
        const out = chainTrial(widget, stored, made, cooldown);
        if (out.refusal) return out.refusal;
        // The offer checked again once it read: one that changed meanwhile is stale and gives no ID.
        const after = offer(widget, stored.version);
        if (after.error || scopeOf(after) !== scopeOf(made)) out.stale = true;
        if (out.ok && !out.error && !out.stale) {
          const trialId = `t-${digest({ n: ++state.issued, key }).slice(0, 32)}`;
          state.trialIds.set(trialId, { scope: JSON.stringify([id, scopeOf(made)]), at: now(), used: false,
            use: made.choices ? Object.values(made.choices)[0].use : null });
          out.trialId = trialId;
        }
        return { body: out };
      }
      if (spec.source.type !== "quota") {
        const made = offer(widget, stored.version);
        if (made.error) return refused(409, made.error, made.message.split(": ").slice(1).join(": "));
        const host = new URL(spec.source.url).hostname;
        const gate = state.gates.get(host);
        if (gate && gate > now()) return refused(429, "rate_limited", `its source asked not to be read again before ${at(gate)}`);
      }
      const answer = read(spec);
      if (answer.usage) {
        // quota_source.rs `trial`: the offer it would be granted now, or the code of why there is none.
        const shown = offer(widget, stored.version);
        if (shown.error) return { body: { ok: false, error: shown.error } };
        const out = { ok: true, observedAt: at(now()), answer: { accounts: shown.accounts }, snapshot: answer.usage };
        if (made) {
          if (scopeOf(shown) !== scopeOf(made)) out.stale = true;
          else {
            const trialId = `t-${digest({ n: ++state.issued, key }).slice(0, 32)}`;
            state.trialIds.set(trialId, { scope: JSON.stringify([id, scopeOf(made)]), at: now(), used: false });
            out.trialId = trialId;
          }
        }
        return { body: out };
      }
      if (answer.fail) {
        const out = { ok: false, error: answer.fail };
        if (answer.reading) out.reading = true;
        if (answer.retryAfter) {
          const until = now() + Math.max(answer.retryAfter * 1000, cooldown);
          state.gates.set(new URL(spec.source.url).hostname, until);
          out.retryAt = at(until);
        }
        return { body: out };
      }
      const out = mapped(spec, answer.json);
      return { body: { ok: true, observedAt: at(now()), answer: answer.json, ...(out.body ? { snapshot: out.body } : { error: out.error }) } };
    }],
    ["POST", /^\/widgets\/([^/]+)\/enable$/, ([id], body) => {
      const names = Object.keys(body ?? {});
      const fine = chains()
        ? ["account", "hash", "targets", "version"].every((name) => names.includes(name)) && names.every((name) => ["account", "hash", "targets", "version", "flowDigest", "trialId"].includes(name))
        : names.sort().join(",") === "account,hash,targets,version";
      if (!fine) {
        return refused(400, "invalid_input", chains() ? "the body is not the offer approved: {version, hash, targets, account, flowDigest, trialId} (a field is missing, unknown or of the wrong kind at line 1, column 1)"
          : "the offer approved: {version, hash, targets, account}");
      }
      const widget = state.widgets.get(id);
      const stored = widget?.versions.find((x) => x.version === body.version);
      if (!stored) return refused(404, "not_found", `widget ${id} has no version ${body.version}`);
      if (!reads(stored.spec)) return specRefused(stored.spec);
      if (later(stored.spec) && !(chains() && chained(stored.spec))) return refused(409, "needs_newer_page", `version ${body.version} of widget ${id} is enabled with its trial, from a newer page`);
      const forced = refusal("enable");
      if (forced) return forced;
      if (stored.spec.intervalMinutes < state.limits.minIntervalMinutes) {
        return refused(400, "interval", `version ${body.version} reads every ${stored.spec.intervalMinutes} minutes; the shortest the limits allow is ${state.limits.minIntervalMinutes}`);
      }
      const active = [...state.widgets.values()].filter((w) => w.id !== id && w.state === "active").length;
      if (active >= state.limits.maxActive) return refused(409, "limit", `${state.limits.maxActive} widgets are on already`);
      if (body.hash !== stored.hash) return refused(409, "hash_mismatch", `version ${body.version} of widget ${id} is not the one approved`);
      const made = offer(widget, stored.version);
      if (made.error) return refused(409, made.error, made.message.split(": ").slice(1).join(": "));
      if (made.account !== body.account || JSON.stringify(made.targets) !== JSON.stringify(body.targets)) {
        return refused(409, "offer_changed", `what version ${body.version} of widget ${id} would read with changed; read its offer again`);
      }
      let claimed = null;
      if (chains() && !chained(stored.spec) && body.flowDigest !== undefined && body.flowDigest !== made.flowDigest) {
        return offerChanged(made, id, body.version, "the page showed");
      }
      if (chains() && chained(stored.spec)) {
        // authorize.rs `enable`: the digest drawn, and the ID of a trial of this very offer, taken once.
        if (!body.flowDigest || !body.trialId) {
          return refused(409, "needs_newer_page", `version ${body.version} of widget ${id} is spec 2; this page cannot show all it reads, so it cannot enable it. Reload Home`);
        }
        if (body.flowDigest !== made.flowDigest) return offerChanged(made, id, body.version, "the page showed");
        // PR 2-4: a version that runs code is enabled only while code can run, checked before its trial's ID is taken.
        if (state.code && runsCode(stored.spec) && closedCode()) return closedRefusal(closedCode(), `version ${body.version} of widget ${id}`);
        const tried = state.trialIds.get(body.trialId);
        const once = (code) => refused(409, code, `version ${body.version} of widget ${id} is enabled with the ID of a trial of it that read every step, within 30 minutes, once; try it again`);
        if (!tried) return once("trial_missing");
        if (now() - tried.at >= TRIAL_FOR) return once("trial_expired");
        if (tried.used) return once("trial_used");
        if (tried.scope !== JSON.stringify([id, scopeOf(made)])) return offerChanged(made, id, body.version, "the trial read");
        claimed = tried;
      }
      if (claimed) claimed.used = true;
      const named = stored.spec.choices ? listKey(id, Object.keys(stored.spec.choices)[0]) : null;
      if (claimed?.use && named && state.lists.has(named)) state.lists.get(named).usedFor = claimed.use;
      widget.enabled = { version: body.version, hash: body.hash, targets: body.targets, account: body.account, grantedAt: at(now()) };
      Object.assign(widget, { state: "active", pausedReason: null, pausedBy: null, failures: 0, lastError: null, retryAt: null,
        nextDue: at(now() + stored.spec.intervalMinutes * 60_000) });
      state.announced++;
      return { body: { state: "active", grant: widget.enabled } };
    }],
    ["POST", /^\/widgets\/([^/]+)\/pause$/, ([id]) => {
      const widget = state.widgets.get(id);
      if (!widget) return refused(404, "not_found", `no widget ${id}`);
      if (widget.state !== "active") return { body: { paused: false } };
      Object.assign(widget, { state: "paused", pausedReason: "user", pausedBy: "user", nextDue: null });
      state.announced++;
      return { body: { paused: true } };
    }],
    ["POST", /^\/widgets\/([^/]+)\/resume$/, ([id]) => {
      const widget = state.widgets.get(id);
      if (!widget) return refused(404, "not_found", `no widget ${id}`);
      if (!widget.enabled) return refused(409, "not_enabled", `widget ${id} was never enabled; only the user enables a version`);
      if (widget.state === "active") return { body: { resumed: false } };
      const forced = refusal("resume");
      if (forced) return forced;
      // authorize.rs `resume`: the version it runs is read first.
      const running = widget.versions.find((v) => v.version === widget.enabled.version);
      if (!reads(running.spec)) return specRefused(running.spec);
      if (state.code && runsCode(running.spec) && closedCode()) return closedRefusal(closedCode(), `widget ${id}`);
      const made = offer(widget, widget.enabled.version);
      if (made.error) return refused(409, made.error, made.message.split(": ").slice(1).join(": "));
      if (made.account !== widget.enabled.account) {
        const stored = widget.versions.find((v) => v.version === widget.enabled.version);
        if (stored.spec.source.type === "quota") return refused(409, "account_changed", `an account widget ${id} was enabled for is gone or another account now; the user enables it again`);
        return refused(409, "secret_changed", `the key in slot ${Object.values(stored.spec.source.secretHeaders).join(", ")} is not the one widget ${id} was enabled with; the user enables it again to use this key`);
      }
      // store.rs `resume`: active again, its failures counted from none, read when due now.
      Object.assign(widget, { state: "active", pausedReason: null, pausedBy: null, failures: 0, retryAt: null, nextDue: at(now()) });
      state.announced++;
      return { body: { resumed: true } };
    }],
    ["POST", /^\/widgets\/([^/]+)\/refresh$/, ([id]) => {
      const widget = state.widgets.get(id);
      if (!widget) return refused(404, "not_found", `no widget ${id}`);
      if (widget.state !== "active") return refused(409, "not_active", `widget ${id} is not running; the user resumes or enables it first`);
      if (widget.running) return { body: { runId: widget.runs[0]?.id ?? "run-going", how: "joined" } };
      const last = widget.snapshot;
      if (last && now() - Date.parse(last.observedAt) < state.limits.refreshCooldownSeconds * 1000) return { body: { runId: last.runId, how: "coalesced" } };
      if (widget.retryAt && Date.parse(widget.retryAt) > now()) {
        return refused(429, "rate_limited", `widget ${id} is not read again before ${widget.retryAt}; a refresh does not go before it`);
      }
      return { body: { runId: run(widget, "manual"), how: "started" } };
    }],
    // choices.rs (YN-310 PR B): the user's search, an add as confirmed, and removing, ordering and the default.
    ["POST", /^\/widgets\/([^/]+)\/choices\/([^/]+)\/search$/, ([id, name], body) => {
      const widget = state.widgets.get(id);
      const stored = widget?.versions.find((x) => x.version === body?.version);
      if (!stored) return refused(404, "not_found", `widget ${id} has no version ${body?.version}`);
      const choice = stored.spec.choices?.[name];
      if (!choice) return refused(404, "not_found", `version ${body.version} of widget ${id} has no list ${name}`);
      const query = String(body.query ?? "").trim();
      if (!query || query.length > 64) return refused(400, "invalid_input", "a search is 1 to 64 characters, with no control characters");
      const search = template(choice.search.url, true);
      state.reads.push({ host: search.host, path: search.path, query: `name=${encodeURIComponent(query)}&language=${body.locale ?? "en"}`, headers: [] });
      const answer = state.sources.get(`${search.host}${search.path}`) ?? { fail: "connect" };
      if (answer.fail) return refused(502, answer.fail, "the search could not be read");
      const found = pointer(answer.json, choice.search.each) ?? [];
      const candidates = [];
      for (const item of Array.isArray(found) ? found : []) {
        const send = {};
        let fits = true;
        for (const [field, sent] of Object.entries(choice.send)) {
          const value = pointer(item, sent.path);
          if (typeof value !== "number" || value < sent.min || value > sent.max) fits = false;
          else send[field] = round(value, sent.decimals);
        }
        if (!fits) continue;
        candidates.push({ send, show: Object.fromEntries(Object.entries(choice.show).map(([field, path]) => [field, typeof pointer(item, path) === "string" ? pointer(item, path) : null])) });
      }
      const searchId = `s-${++state.searched}`;
      const target = targetOf(stored.spec, name);
      state.searches.set(searchId, { widget: id, version: stored.version, name, candidates, target, used: false, busy: false });
      return { body: { search: searchId, expiresAt: at(now() + 600_000), candidates, target, intervalMinutes: stored.spec.intervalMinutes } };
    }],
    ["POST", /^\/widgets\/([^/]+)\/choices\/([^/]+)\/items$/, ([id, name], body) => {
      const widget = state.widgets.get(id);
      const stored = widget?.versions.find((x) => x.version === body?.version);
      if (!stored?.spec.choices?.[name]) return refused(404, "not_found", `version ${body?.version} of widget ${id} has no list ${name}`);
      const choice = stored.spec.choices[name];
      // Lead comment 17230: beside an enabled version that reads no list of this name, kept for this version's trial alone.
      const aside = !!widget.enabled && widget.enabled.version !== stored.version && state.asideAdds
        && !readsList(widget, widget.enabled.version, name);
      if (widget.enabled && widget.enabled.version !== stored.version && !aside) {
        return refused(409, "version_conflict", `widget ${id} reads version ${widget.enabled.version}`);
      }
      if (widget.enabled && widget.state !== "active") return refused(409, "not_active", `widget ${id} is paused`);
      const kept = listOf(id, name);
      const use = useOf(stored.spec, name);
      if (kept.items.length && kept.usedFor !== use) return refused(409, "choices_unconfirmed", `widget ${id}'s list was confirmed for another version's use`);
      if (kept.items.length >= choice.max) return refused(409, "limit", `list ${name} holds ${choice.max} places at most`);
      const found = state.searches.get(body.search);
      if (!found) return refused(409, "search_missing", `no search ${body.search}`);
      if (found.widget !== id || found.version !== stored.version || found.name !== name) return refused(409, "search_other", "another widget, version or list");
      if (found.used) return refused(409, "search_used", "added already");
      if (found.busy) return refused(409, "search_busy", "being added now");
      const candidate = found.candidates[body.candidate];
      if (!candidate) return refused(409, "candidate_missing", `search ${body.search} found ${found.candidates.length} places`);
      if (JSON.stringify(candidate.send) !== JSON.stringify(body.send) || JSON.stringify(candidate.show) !== JSON.stringify(body.show)) {
        return refused(409, "candidate_changed", "not what the search found: nothing was added or read");
      }
      if (JSON.stringify(found.target) !== JSON.stringify(body.target)) return refused(409, "target_changed", "not as the page showed");
      const item = { id: `c-${digest({ n: state.searched, s: body.search, c: body.candidate }).slice(0, 12)}`, send: candidate.send, show: candidate.show };
      const next = { ...kept, revision: kept.revision + 1, usedFor: use, items: [...kept.items, item] };
      const unchanged = (error, retryAt) => ({ body: { added: false, error, ...(retryAt ? { retryAt } : {}), list: listView(kept, choice.max) } });
      if (!widget.enabled || aside) {
        state.lists.set(listKey(id, name), next);
        found.used = true;
        state.announced++;
        return { body: { added: true, item: item.id, list: listView(next, choice.max) } };
      }
      // Once enabled: the new list read once, kept only with that read (choices.rs `add`); a failure changes nothing.
      const outcome = typeof state.addRead === "function" ? state.addRead(next) : state.addRead;
      if (outcome?.error) return unchanged(outcome.error, outcome.retryAt);
      state.lists.set(listKey(id, name), next);
      found.used = true;
      const observedAt = at(now());
      const forecast = outcome?.answer ?? next.items.map((_, i) => ({ current: { temperature_2m: 10 + i } }));
      const view = viewOf(stored.spec, forecast.length === 1 ? forecast[0] : forecast, id);
      // Kept with its read, it ends the widget's failures as a run that answered does; the schedule stays (keep_read).
      if (view.body) {
        widget.snapshot = { observedAt, body: view.body, runId: `add-${state.searched}` };
        Object.assign(widget, { failures: 0, lastError: null, lastErrorAt: null, retryAt: null });
      }
      state.announced++;
      return { body: { added: true, item: item.id, list: listView(next, choice.max) } };
    }],
    ["POST", /^\/widgets\/([^/]+)\/choices\/([^/]+)\/(remove|order|default)$/, ([id, name, what], body) => {
      const widget = state.widgets.get(id);
      const kept = state.lists.get(listKey(id, name));
      if (!widget || !kept) return refused(404, "not_found", `widget ${id} has no list ${name} kept`);
      // The enabled version's, when it reads this list; else the newest's (choices.rs `change`).
      const read = widget.enabled ? widget.versions.find((x) => x.version === widget.enabled.version)?.spec.choices?.[name] : null;
      const max = (read ?? widget.versions[widget.versions.length - 1]?.spec.choices?.[name])?.max ?? 8;
      let next;
      if (what === "remove") {
        if (!kept.items.some((item) => item.id === body.item)) return refused(404, "not_found", `the list has no item ${body.item}`);
        next = { ...kept, items: kept.items.filter((item) => item.id !== body.item), default: kept.default === body.item ? null : kept.default };
      } else if (what === "order") {
        const items = body.items.map((itemId) => kept.items.find((item) => item.id === itemId));
        if (items.some((item) => !item) || new Set(body.items).size !== kept.items.length || items.length !== kept.items.length) {
          return refused(409, "choices_changed", "an order names each item of the list once");
        }
        next = { ...kept, items };
      } else {
        if (body.item !== null && !kept.items.some((item) => item.id === body.item)) return refused(404, "not_found", `the list has no item ${body.item}`);
        next = { ...kept, default: body.item };
      }
      next.revision = kept.revision + 1;
      state.lists.set(listKey(id, name), next);
      // Only the list the enabled version reads, emptied, clears its card (lead comment 17230).
      if (!next.items.length && read) widget.snapshot = null;
      state.announced++;
      return { body: { list: listView(next, max) } };
    }],
    ["DELETE", /^\/widgets\/([^/]+)$/, ([id]) => {
      const deleted = state.widgets.delete(id);
      state.announced++;
      return { body: { deleted } };
    }],
  ];

  /** Core's answer to `method path` (the part after /api), or null for a route it doesn't have. */
  function handle(method, path, body) {
    const bare = path.split("?")[0];
    for (const [verb, pattern, answer] of routes) {
      if (verb !== method) continue;
      const found = pattern.exec(bare);
      if (found) {
        const out = { status: 200, ...answer(found.slice(1).map(decodeURIComponent), body) };
        // A route an older Core doesn't have (the run limits before 5a189c17): as if it weren't here at all.
        return out.missing ? null : out;
      }
    }
    return null;
  }

  /** What a newer Core left before a rollback: `version` enabled as it offered it then, whatever this Core reads. */
  function enabledByNewer(id, version) {
    const widget = state.widgets.get(id);
    const stored = widget.versions.find((v) => v.version === version);
    widget.enabled = { version, hash: stored.hash, targets: [WEATHER], account: "", grantedAt: at(now()) };
    Object.assign(widget, { state: "active", pausedReason: null, pausedBy: null, failures: 0, lastError: null, retryAt: null,
      nextDue: at(now() + 30 * 60_000) });
    state.announced++;
    return widget;
  }

  return { state, draft, run, handle, list, digest, enabledByNewer, capability };
}
