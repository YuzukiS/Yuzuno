// A stand-in Core for Home's background widgets (YN-296), answering the
// routes of core/src/widgets/routes.rs as they answer: the same paths, codes,
// statuses and bodies, from synthetic state. A test sets what each source
// would answer; nothing here reads a network. Used by the jsdom test and the
// browser check alike.
import { createHash } from "node:crypto";

export const WEATHER = "weather.example.test";
export const PRICES = "prices.example.test";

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
export const usageSpec = (extra = {}) => ({
  spec: 1, title: "Usage left", intervalMinutes: 5, size: "wide",
  source: { type: "quota", show: ["claude", "codex"] }, display: { quota: "weekLeft" },
  ...extra,
});

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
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

/**
 * The Core's state: `widgets` (each with its versions), `keys`, `limits`,
 * `sources` (host → {json} | {fail: code, retryAfter?}) and `usage`
 * ({accounts: [{scope, label, account}], read: bool, left: {scope: percent}}).
 * `clock()` gives now in ms. `specs`: the definition formats this Core reads; one of another is refused as
 * spec.rs does (`spec_version`), and a run of it pauses as the 2-0 Core does (`spec_unsupported`). A format above 1
 * that it reads asks for a newer page than one that sends a trial or enable of spec 1's shape (`needs_newer_page`,
 * design r2 §5.2–5.3). `refuse` (trial | enable | resume → code) makes that route refuse with the code.
 */
export function widgetCore({ clock = () => Date.now(), specs = [1] } = {}) {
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
  };
  const now = () => clock();
  const reads = (spec) => state.specs.includes(spec?.spec);
  const later = (spec) => Number.isSafeInteger(spec?.spec) && spec.spec > 1;
  const specRefused = (spec) => refused(400, "spec_version", `this Core reads widget definitions of spec 1${later(spec) ? `, not spec ${spec.spec}` : ""}`);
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
    if (!reads(spec)) return { error: "spec_version", message: specRefused(spec).body.message };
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

  // routes.rs `view`: a usage widget's time is its readings' (stale after 600 s), an HTTPS one's after twice its interval.
  const stale = (spec, observedAt) => now() - Date.parse(observedAt) > (spec.source?.type === "quota" ? 600_000 : 2 * spec.intervalMinutes * 60_000);
  function list() {
    return [...state.widgets.values()].map((widget) => {
      const latest = widget.versions[widget.versions.length - 1];
      const running = widget.enabled ? widget.versions.find((v) => v.version === widget.enabled.version) : latest;
      const pending = !widget.enabled || latest.version > widget.enabled.version ? latest : null;
      const { versions: _versions, ...rest } = widget;
      return { ...rest, title: running.spec.title, size: running.spec.size, intervalMinutes: running.spec.intervalMinutes,
        latestVersion: latest.version, draft: pending && { version: pending.version, hash: pending.hash, author: pending.author, createdAt: pending.createdAt },
        snapshot: widget.snapshot && { ...widget.snapshot, stale: stale(running.spec, widget.snapshot.observedAt) } };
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
    const answer = read(spec);
    const observedAt = at(now());
    let body = answer.usage;
    let error = answer.fail ?? null;
    if (answer.json) {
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

  const routes = [
    ["GET", /^\/widgets$/, () => ({ body: { widgets: list() } })],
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
      if (later(stored.spec) && !body?.hash) return refused(409, "needs_newer_page", `version ${v} of widget ${id} is tried with the scope a newer page shows`);
      const forced = refusal("trial");
      if (forced) return forced;
      const key = `${id}#${v}`;
      const last = state.trials.get(key);
      const cooldown = state.limits.refreshCooldownSeconds * 1000;
      if (last != null && now() - last < cooldown) {
        return refused(429, "cooldown", `version ${v} of widget ${id} was just tried; try again in ${Math.max(1, Math.ceil((cooldown - (now() - last)) / 1000))} s`);
      }
      state.trials.set(key, now());
      const spec = stored.spec;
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
        const made = offer(widget, stored.version);
        if (made.error) return { body: { ok: false, error: made.error } };
        return { body: { ok: true, observedAt: at(now()), answer: { accounts: made.accounts }, snapshot: answer.usage } };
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
      if (Object.keys(body ?? {}).sort().join(",") !== "account,hash,targets,version") {
        return refused(400, "invalid_input", "the offer approved: {version, hash, targets, account}");
      }
      const widget = state.widgets.get(id);
      const stored = widget?.versions.find((x) => x.version === body.version);
      if (!stored) return refused(404, "not_found", `widget ${id} has no version ${body.version}`);
      if (!reads(stored.spec)) return specRefused(stored.spec);
      if (later(stored.spec)) return refused(409, "needs_newer_page", `version ${body.version} of widget ${id} is enabled with its trial, from a newer page`);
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
      const made = offer(widget, widget.enabled.version);
      if (made.error) return refused(409, made.error, made.message.split(": ").slice(1).join(": "));
      if (made.account !== widget.enabled.account) {
        const stored = widget.versions.find((v) => v.version === widget.enabled.version);
        if (stored.spec.source.type === "quota") return refused(409, "account_changed", `an account widget ${id} was enabled for is gone or another account now; the user enables it again`);
        return refused(409, "secret_changed", `the key in slot ${Object.values(stored.spec.source.secretHeaders).join(", ")} is not the one widget ${id} was enabled with; the user enables it again to use this key`);
      }
      Object.assign(widget, { state: "active", pausedReason: null, pausedBy: null });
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
      if (found) return { status: 200, ...answer(found.slice(1).map(decodeURIComponent), body) };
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

  return { state, draft, run, handle, list, digest, enabledByNewer };
}
