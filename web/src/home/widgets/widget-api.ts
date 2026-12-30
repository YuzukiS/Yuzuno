/**
 * Home widgets Core refreshes in the background (YN-296, design §10.1, lead
 * comments 15581 and 15781): the user's routes, as core/src/widgets/routes.rs
 * answers them. Every one is the user's alone; Core refuses an Agent's
 * credential on all of them.
 *
 * The page only reads what Core kept: a widget's snapshot and history, its
 * state and its newest draft. It never reads a source itself, never calls a
 * model and writes nothing to the Brief: a read Core makes on its own
 * schedule reaches the page as `workspace.changed` with scope `widgets`, and
 * the page reads `/api/widgets` again. No key goes anywhere but its own write
 * (`PUT /api/widget-keys/{slot}`), and none is kept in the page or on the
 * device.
 */
import { API_BASE, NetworkError } from "../../api";
import { sha256Hex, utf8 } from "./sha256";

export type WidgetState = "draft" | "active" | "paused";
export type PausedReason = "user" | "agent" | "auth" | "failing" | "restored";
export type WidgetSize = "small" | "wide" | "large";

/** What the user enabled: the exact version and digest, the hosts it reaches and the key versions (or accounts) it reads as. */
export type WidgetGrant = { version: number; hash: string; targets: string[]; account: string; grantedAt: string };
export type WidgetSnapshot = { observedAt: string; stale: boolean; body: unknown; runId: string };
export type WidgetRun = {
  id: string;
  slot: string;
  trigger: "schedule" | "catchup" | "manual";
  missed: number;
  status: "running" | "ok" | "failed" | "cancelled" | "discarded" | "interrupted";
  reason: string | null;
  startedAt: string;
  finishedAt: string | null;
};
/** A version newer than the enabled one, or a draft never enabled: who wrote it, its digest. */
export type WidgetDraftRef = { version: number; hash: string; author: string; createdAt: string };

/** A widget as `GET /api/widgets` lists it. Its title, size and interval are its enabled version's, else its newest's. */
export type BackgroundWidget = {
  id: string;
  title: string | null;
  size: WidgetSize | null;
  intervalMinutes: number | null;
  state: WidgetState;
  pausedReason: PausedReason | null;
  pausedBy: string | null;
  enabled: WidgetGrant | null;
  latestVersion: number;
  draft: WidgetDraftRef | null;
  nextDue: string | null;
  retryAt: string | null;
  failures: number;
  lastError: string | null;
  lastErrorAt: string | null;
  running: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  snapshot: WidgetSnapshot | null;
  history: { slot: string; observedAt: string; value: number }[];
  runs: WidgetRun[];
  /** A weather widget's places, as the version shown names them, and the one it shows first on every device while that
   * version names it (routes.rs `weather_view`, R-130); null or missing for any other widget, and from a Core before it. */
  weather?: WeatherList | null;
};

/** A place a weather widget shows (spec.rs `Place`): its own id, the name and region the user picked it by, its
 * coordinates to two decimals, and the IANA time zone its hours are shown in. */
export type WeatherPlace = { id: string; name: string; region?: string | null; latitude: number; longitude: number; timezone: string };
export type WeatherList = { places: WeatherPlace[]; default: string | null };
/** A place a search found (weather.rs `candidates`): what the user picks it by. */
export type PlaceFound = {
  name: string;
  admin1: string;
  admin2: string;
  country: string;
  countryCode: string;
  population: number | null;
  timezone: string;
  latitude: number;
  longitude: number;
};

/** A key slot as Core lists it: never its key. */
export type KeySlot = { slot: string; host: string; keyVersion: string; setAt: string };
/** A usage widget's account, as the user grants the whole group of them. */
export type WidgetAccount = { scope: string; label: string; account: string };
/** A query parameter a read sends: a value as written, or where it comes from (`inputs.city`, with its value; `geo.lat`). */
export type ChainSend = { param: string; from?: string; value?: unknown };
/** A typed value a step keeps of its answer, and its range. */
export type ChainKeep = { name: string; type: "number" | "integer" | "text"; min?: number; max?: number; maxLength?: number };
/** One read of a version, in order, the source last (chain.rs `StepView`): where it goes, what it sends and from where,
 * what it keeps and for how long, the key slots it sends. */
export type ChainStep = { id: string; host: string; path: string; slots: string[]; sends: ChainSend[]; keeps?: ChainKeep[]; cacheMinutes?: number };
/** Requests a version makes (chain.rs `Requests`, design r2 §3.7): a day on schedule while a step's kept values are
 * cached (about) and while none is (at most), and each trial and refresh, which read every step anew. */
export type ChainRequests = { scheduledExpected: number; scheduledMax: number; perTrial: number; perRefresh: number };
/** The code a version runs on what it reads, as Core offers it (authorize.rs `offered_code`, design r2 §5.1): all of
 * it, the SHA-256 of its UTF-8 bytes, how many bytes, and the names of the fields its input takes. */
export type OfferCode = { sha256: string; bytes: number; fields: string[]; code: string };
/** What enabling one version authorizes now; the user enables it back exactly as shown. A Core that chains reads
 * (design r2 §5.1) also names each read (`steps`), its requests, the code it runs on them (`transform`: null, or all of
 * it, PR 2-4) and the digest of all that (`flowDigest`), which a trial and an enable of a spec 2 version name. */
export type WidgetOffer = {
  version: number;
  hash: string;
  targets: string[];
  account: string;
  slots: KeySlot[];
  accounts?: WidgetAccount[];
  requestsPerDay: number;
  steps?: ChainStep[];
  requests?: ChainRequests;
  transform?: unknown;
  flowDigest?: string;
};
/** Whether this Core runs a version's code now (transform.rs `Capability`, design r2 §4.10), the first of these that
 * holds: its platform isn't open to it (every platform but Linux x86_64), the user turned code off in the run limits, the
 * runner isn't there or can't be read, or its bytes aren't the ones this Core trusts; else `ready`. */
export type TransformsState = "unsupported" | "off" | "missing" | "untrusted" | "ready";
/** What a Core reads of a definition (routes.rs `capabilities`, design r2 §5.5): the definition formats, and whether
 * it runs a version's code (`TransformsState`, or a later Core's word for a reason it runs none). A Core without them
 * reads spec 1 only (§6.6). */
export type WidgetCapabilities = { specs: number[]; transforms: string };
/**
 * The spec of a version, as Core keeps it (spec.rs). Only what the page shows is typed. A version of a format this
 * page doesn't read (`spec` other than `PAGE_SPEC`, design r2 §6.6) may lack any part of it or hold others: it is
 * only shown as text (`specText`), never read for what it reaches or sends.
 */
export type WidgetSpec = {
  spec: number;
  title: string;
  intervalMinutes: number;
  size: WidgetSize;
  source?: { type: "http" | "quota" | "weather"; url?: string; headers?: Record<string, string>; secretHeaders?: Record<string, string>; show?: string[];
    /** Spec 3: the places a weather widget shows, which Core writes its one read from (R-130). */
    places?: WeatherPlace[] };
  display?: Record<string, unknown>;
  attribution?: { text: string; url?: string };
  /** Spec 2: values the definition holds, and the reads before its source. Shown as Core's offer names them. */
  inputs?: Record<string, unknown>;
  before?: unknown[];
  /** Spec 2, PR 2-4: the code that makes what Home shows of the reads (spec.rs `Transform`). */
  transform?: unknown;
};
/** A field a transform's input takes (spec.rs `Field`): the subtree of the source's answer at `path`, a value a step
 * kept (`keep`, as `step.field`), or the widget's own history. */
export type CodeField = { path: string } | { keep: string } | { history: true };
/** A transform as a definition writes it (spec.rs `Transform`): its language, the fields its input takes, its code. */
export type SpecCode = { lang: string; fields: Record<string, CodeField>; code: string };
export type WidgetVersion = {
  version: number;
  spec: WidgetSpec;
  hash: string;
  author: string;
  createdAt: string;
  offer?: WidgetOffer;
  offerError?: { error: string; message: string };
};
/** The user's one read of a version, kept nowhere. */
export type WidgetTrial = {
  ok: boolean;
  observedAt?: string;
  answer?: unknown;
  snapshot?: unknown;
  error?: string;
  retryAt?: string;
  /** A usage widget's trial woke the quota reader: try again once it has read. */
  reading?: boolean;
  /** Each step read before the source, in order, as far as the trial went (schedule.rs `TrialStep`). */
  steps?: { id: string; host: string; ok: boolean; answer?: unknown; kept?: Record<string, unknown>; error?: string }[];
  /** A spec 2 trial that read every step under the offer it named, from its start to its end: the ID that enables this
   * version once, within 30 minutes. */
  trialId?: string;
  /** Its version or a key changed while it read: nothing more was sent, and it enables nothing. */
  stale?: boolean;
  /** A version that runs code (PR 2-4): what the code returned, as Core checked it (`{metrics, line?, point?}`). */
  output?: unknown;
  /** Why its code failed, as the runner said it: redacted with every key of the chain, at most 200 characters. Text
   * only, never markup. */
  detail?: string;
};
/** How long Core keeps a trial's ID (guard.rs `TRIAL_FOR`). */
export const TRIAL_FOR_MS = 30 * 60_000;
export type WidgetLimits = {
  version: number;
  minIntervalMinutes: number;
  maxActive: number;
  concurrency: number;
  perHostConcurrency: number;
  requestTimeoutSeconds: number;
  maxResponseKiB: number;
  refreshCooldownSeconds: number;
  maxBackoffMinutes: number;
  pauseAfterFailures: number;
  historyPoints: number;
};
export type LimitName = Exclude<keyof WidgetLimits, "version">;
/** Each limit's range, as limits.rs checks it. */
export const LIMIT_RANGES: Record<LimitName, [number, number]> = {
  minIntervalMinutes: [1, 1440],
  maxActive: [1, 50],
  concurrency: [1, 16],
  perHostConcurrency: [1, 4],
  requestTimeoutSeconds: [5, 60],
  maxResponseKiB: [64, 8192],
  refreshCooldownSeconds: [0, 300],
  maxBackoffMinutes: [5, 1440],
  pauseAfterFailures: [1, 10],
  historyPoints: [0, 500],
};
export const LIMIT_NAMES = Object.keys(LIMIT_RANGES) as LimitName[];

/**
 * A chain's limits for each run (limits.rs `RunLimits`, design r2 §6.4), kept by Core apart from `WidgetLimits` with a
 * version of their own. The fields this page knows; any other a later Core keeps beside them is sent back as read.
 * `unreadable: true` while the saved ones couldn't be read (limits.rs `read_run_limits`): the defaults, code off.
 */
export type RunLimits = { version: number; maxSteps: number; runTimeoutSeconds: number; maxRunKiB: number; unreadable?: boolean }
  & Record<string, unknown>;
export type RunLimitName = "maxSteps" | "runTimeoutSeconds" | "maxRunKiB";
/** Each run limit's range, as limits.rs checks it (`maxSteps` to chain.rs `MAX_STEPS`). */
export const RUN_LIMIT_RANGES: Record<RunLimitName, [number, number]> = {
  maxSteps: [1, 5],
  runTimeoutSeconds: [10, 180],
  maxRunKiB: [256, 16384],
};
export const RUN_LIMIT_NAMES = Object.keys(RUN_LIMIT_RANGES) as RunLimitName[];
/** What a Core that runs code (PR 2-4, design r2 §6.4) adds to the run limits: whether code runs at all, and what a
 * transform may use. A Core before it names none of them, and the page shows none. */
export type CodeLimitName = "transformMemoryMiB" | "transformDeadlineMs" | "transformInputKiB" | "transformOutputKiB";
export const CODE_LIMIT_RANGES: Record<CodeLimitName, [number, number]> = {
  transformMemoryMiB: [16, 256],
  transformDeadlineMs: [50, 2000],
  transformInputKiB: [64, 4096],
  transformOutputKiB: [16, 1024],
};
export const CODE_LIMIT_NAMES = Object.keys(CODE_LIMIT_RANGES) as CodeLimitName[];
/** Their defaults (limits.rs `RunLimits::default`), for a review read before the run limits are. */
export const CODE_LIMIT_DEFAULTS: Record<CodeLimitName, number> = {
  transformMemoryMiB: 64, transformDeadlineMs: 500, transformInputKiB: 1024, transformOutputKiB: 256,
};
/** Whether a Core's run limits name code's (PR 2-4): its switch and every limit, each a whole number in its range. */
export function codeLimits(limits: RunLimits | null | undefined): (Record<CodeLimitName, number> & { transforms: "on" | "off" }) | null {
  if (!limits || (limits.transforms !== "on" && limits.transforms !== "off")) return null;
  for (const name of CODE_LIMIT_NAMES) {
    const value = limits[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  }
  return limits as unknown as Record<CodeLimitName, number> & { transforms: "on" | "off" };
}

/** Core refused: its code (`hash_mismatch`, `offer_changed`, `cooldown`…) and its message, which names a widget, a slot
 * or a host, never a key. */
export class WidgetRefused extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message);
    this.name = "WidgetRefused";
  }
}

/** This Core has no Home widgets (a release before them): Home shows none and breaks nothing. */
export class WidgetsUnsupported extends Error {
  constructor() {
    super("This Core has no Home widgets.");
    this.name = "WidgetsUnsupported";
  }
}

async function call<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/api${path}`, {
      method: init.method ?? "GET",
      signal: init.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Yuzuno-Client": "desktop",
        // As api.ts says it: Core counts each route's requests by whether the page was hidden (YN-221 S7a).
        "X-Yuzuno-Visibility": typeof document !== "undefined" && document.visibilityState === "hidden" ? "hidden" : "visible",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (error) {
    if (error instanceof TypeError) throw new NetworkError(error);
    throw error;
  }
  const text = await response.text();
  let parsed: unknown = undefined;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    /* a plain answer: an older Core, a proxy */
  }
  if (response.ok) {
    if (parsed === undefined) throw new WidgetsUnsupported();
    return parsed as T;
  }
  const body = (parsed ?? {}) as { error?: unknown; message?: unknown };
  const code = typeof body.error === "string" ? body.error : "";
  // A route this Core doesn't have answers without a code of its own.
  if ((response.status === 404 || response.status === 405) && !code) throw new WidgetsUnsupported();
  const message = typeof body.message === "string" ? body.message : code || `HTTP ${response.status}`;
  throw new WidgetRefused(message, code || "refused", response.status);
}

const SIZES = new Set<unknown>(["small", "wide", "large"]);
/** A widget as listed, its title, size and interval only as this page reads them: Core lists them from the version's
 * definition as it is (routes.rs `view`), which in a format this page doesn't read may be anything, or missing. */
function listed(widget: BackgroundWidget): BackgroundWidget {
  const minutes = widget.intervalMinutes;
  return {
    ...widget,
    title: typeof widget.title === "string" ? widget.title : null,
    size: SIZES.has(widget.size) ? widget.size : null,
    intervalMinutes: typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? minutes : null,
    weather: weatherListOf(widget.weather),
  };
}

/** A place as spec.rs `Place` has it, when it is one; null otherwise. */
export function placeOf(value: unknown): WeatherPlace | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const place = value as Record<string, unknown>;
  const { id, name, region, latitude, longitude, timezone } = place;
  if (typeof id !== "string" || !id || typeof name !== "string" || !name || typeof timezone !== "string" || !timezone) return null;
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || Math.abs(latitude) > 90) return null;
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
  if (region != null && typeof region !== "string") return null;
  return { id, name, ...(typeof region === "string" && region ? { region } : {}), latitude, longitude, timezone };
}
/** A weather widget's places as the list names them, each as spec.rs has it, without one named twice; null for any
 * other widget, or a list of another shape. Its default only while one of them is it. */
function weatherListOf(value: unknown): WeatherList | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const list = value as { places?: unknown; default?: unknown };
  if (!Array.isArray(list.places)) return null;
  const places: WeatherPlace[] = [];
  for (const item of list.places) {
    const place = placeOf(item);
    if (place && !places.some((known) => known.id === place.id)) places.push(place);
  }
  const named = typeof list.default === "string" && places.some((place) => place.id === list.default) ? list.default : null;
  return { places, default: named };
}

/** The capabilities a list answer names, when they are of the kinds this page reads; null otherwise (an older Core). */
function capabilitiesOf(value: unknown): WidgetCapabilities | null {
  const named = value && typeof value === "object" ? (value as { specs?: unknown; transforms?: unknown }) : null;
  if (!named || !Array.isArray(named.specs)) return null;
  const specs = named.specs.filter((spec): spec is number => Number.isSafeInteger(spec));
  return { specs, transforms: typeof named.transforms === "string" ? named.transforms : "unsupported" };
}

export async function readWidgetList(signal?: AbortSignal): Promise<{ widgets: BackgroundWidget[]; capabilities: WidgetCapabilities | null }> {
  const answer = await call<{ widgets?: unknown; capabilities?: unknown }>("/widgets", { signal });
  if (!Array.isArray(answer.widgets)) throw new WidgetsUnsupported();
  return { widgets: (answer.widgets as BackgroundWidget[]).map(listed), capabilities: capabilitiesOf(answer.capabilities) };
}
export const readWidgets = (signal?: AbortSignal) => readWidgetList(signal).then((list) => list.widgets);

/** The widget definition formats this page reads (design r2 §2, spec 2: reads chained on one host; spec 3: the weather
 * of the user's places, R-130). */
export const PAGE_SPECS: readonly number[] = [1, 2, 3];
/** A weather widget's format (spec.rs `WEATHER_SPEC`), and the most places it shows (`MAX_PLACES`). */
export const WEATHER_SPEC = 3;
export const MAX_PLACES = 8;
/** The one host a weather widget reads, and the path of its read (weather.rs `FORECAST`). */
export const WEATHER_HOST = "api.open-meteo.com";
export const WEATHER_PATH = "/v1/forecast";
/** What a Core without capabilities reads (an older release, design r2 §6.6). */
const ONLY_SPEC_1: WidgetCapabilities = { specs: [1], transforms: "unsupported" };
/**
 * Whether this page can review, try and enable a version (design r2 §6.6, 2-0w and 2-1w), and if not, why:
 * - `page`: Core reads it, this page doesn't (Core is newer, the page was opened or cached before), or Core's offer
 *   names more than this page can show: refresh the page. Core says so of a trial or an enable too (`needs_newer_page`).
 * - `core`: Core itself refused it as a definition it doesn't read (`spec_version`, as its offer says), or it is of a
 *   format Core's capabilities don't name (a Core without them reads spec 1 only): update Core, or have the Agent
 *   write a version this Core reads.
 * - `code`: it runs code on what it reads (`transform`), which this Core refused to offer at all (a Core before PR
 *   2-4, `transform`): have the Agent write a version without code, or update Core. Its code is still shown, as text.
 * Whichever, the page tries and enables nothing of it, and reads nothing of it but its text.
 *
 * A version that runs code which Core offers whole (PR 2-4) is `ok`: the page shows its code, all of it, and whether
 * it may be tried, enabled or resumed is Core's capability's (`codeGate`), never the definition's. One whose code the
 * offer doesn't name, or names otherwise than the definition writes it, is `page`.
 */
export type SpecSupport = "ok" | "page" | "core" | "code";
export function specSupport(version: Pick<WidgetVersion, "spec" | "offer" | "offerError">, capabilities: WidgetCapabilities | null = ONLY_SPEC_1): SpecSupport {
  if (version.offerError?.error === "spec_version") return "core";
  if (version.offerError?.error === "transform") return "code";
  const spec: unknown = version.spec;
  const format = specFormat(spec);
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || format === null || !PAGE_SPECS.includes(format)) return "page";
  const core = capabilities ?? ONLY_SPEC_1;
  if (!core.specs.includes(format)) return "core";
  if ("transform" in spec) {
    // Code of a shape this page doesn't know, or an offer that doesn't name exactly the code the definition writes.
    const written = specCode((spec as WidgetSpec).transform);
    if (!written || format < 2) return "page";
    if (version.offer && offerCode(version.offer.transform)?.code !== written.code) return "page";
  }
  if (format >= 2 && version.offer && !(isUsage(spec as WidgetSpec) ? usageOffer(version.offer) : chainOffer(version.offer))) return "page";
  return "ok";
}
/**
 * Why this Core runs no code now, or null when it may (`ready`, design r2 §4.10): `old` for a Core that names no
 * capabilities, `unknown` for a word this page doesn't know. A version that runs code is only read while it is
 * anything but null: not tried, enabled, resumed or refreshed from here.
 */
export type CodeGate = Exclude<TransformsState, "ready"> | "old" | "unknown";
export function codeGate(capabilities: WidgetCapabilities | null | undefined): CodeGate | null {
  if (!capabilities) return "old";
  const state = capabilities.transforms;
  if (state === "ready") return null;
  return state === "unsupported" || state === "off" || state === "missing" || state === "untrusted" ? state : "unknown";
}
/** Codes a run, a trial or a refusal gives when no code may run now (transform.rs `Closed`): the widget was paused, or
 * nothing was tried or enabled, because of Core's capability, not the code. */
export const CLOSED_CODES = new Set(["transforms_off", "runner_missing", "runner_untrusted", "runner_launch"]);
/** A transform as a definition writes it, when it is of that shape; null otherwise. */
export function specCode(value: unknown): SpecCode | null {
  if (!only(value, new Set(["lang", "fields", "code"])) || typeof value.lang !== "string" || typeof value.code !== "string") return null;
  const fields = value.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return null;
  for (const field of Object.values(fields)) {
    if (!only(field, new Set(["path", "keep", "history"])) || Object.keys(field).length !== 1) return null;
    if (!(typeof field.path === "string" || typeof field.keep === "string" || field.history === true)) return null;
  }
  return value as unknown as SpecCode;
}
/**
 * The code an offer names, when it is of the shape Core gives (`{sha256, bytes, fields, code}`) and the code it draws
 * is the one its digest and size are of: the page counts the bytes and takes the SHA-256 of the code it shows, so what
 * a trial confirms (`runCode.sha256`) is the digest of exactly that code. Null otherwise: such an offer is never tried
 * or enabled from here.
 */
export function offerCode(value: unknown): OfferCode | null {
  if (!only(value, new Set(["sha256", "bytes", "fields", "code"]))) return null;
  if (typeof value.code !== "string" || typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256) || !whole(value.bytes)) return null;
  if (!Array.isArray(value.fields) || !value.fields.every(named)) return null;
  if (utf8(value.code).length !== value.bytes || sha256Hex(value.code) !== value.sha256) return null;
  return value as unknown as OfferCode;
}
/** The format a version's definition names, when it names a whole number; null otherwise. */
export function specFormat(spec: unknown): number | null {
  const named = spec && typeof spec === "object" ? (spec as { spec?: unknown }).spec : undefined;
  return typeof named === "number" && Number.isSafeInteger(named) && named >= 0 ? named : null;
}
/** Refusals that say which side is behind for a version: as `specSupport` reads them. */
export const SIDE_OF: Record<string, Exclude<SpecSupport, "ok">> = { needs_newer_page: "page", spec_version: "core", transform: "code" };

const OFFER_FIELDS = new Set(["version", "hash", "targets", "account", "slots", "accounts", "requestsPerDay", "steps", "requests", "transform", "flowDigest"]);
const STEP_FIELDS = new Set(["id", "host", "path", "slots", "sends", "keeps", "cacheMinutes"]);
const SEND_FIELDS = new Set(["param", "from", "value"]);
const KEEP_FIELDS = new Set(["name", "type", "min", "max", "maxLength"]);
const REQUEST_FIELDS = ["scheduledExpected", "scheduledMax", "perTrial", "perRefresh"] as const;
const only = (value: unknown, fields: Set<string>): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => fields.has(key));
const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const named = (value: unknown): value is string => typeof value === "string" && value.length > 0;
/**
 * A spec 2 offer as this page shows all of it, or null: one naming more than this page knows (a field of another
 * kind, a step of another shape, code not of the shape Core gives or not the code its digest is of) is not one it can
 * show the user whole, so it is never tried or enabled from here (design r2 §5.4, §6.6). Its `flowDigest` is Core's
 * digest of exactly these steps and that code.
 */
export function chainOffer(offer: WidgetOffer): (WidgetOffer & { steps: ChainStep[]; requests: ChainRequests; flowDigest: string }) | null {
  // Code it runs on what it reads (PR 2-4) only as all of it, checked against its digest (`offerCode`).
  if (!only(offer, OFFER_FIELDS) || !named(offer.flowDigest) || (offer.transform != null && !offerCode(offer.transform))) return null;
  const requests: unknown = offer.requests;
  if (!only(requests, new Set(REQUEST_FIELDS)) || !REQUEST_FIELDS.every((field) => whole(requests[field]))) return null;
  if (!Array.isArray(offer.steps) || offer.steps.length === 0) return null;
  for (const step of offer.steps as unknown[]) {
    if (!only(step, STEP_FIELDS) || !named(step.id) || !named(step.host) || typeof step.path !== "string") return null;
    if (!Array.isArray(step.slots) || !step.slots.every(named) || !Array.isArray(step.sends)) return null;
    if (!step.sends.every((send) => only(send, SEND_FIELDS) && named(send.param) && (send.from === undefined || named(send.from)))) return null;
    if (step.keeps !== undefined && (!Array.isArray(step.keeps) || !step.keeps.every((keep) => only(keep, KEEP_FIELDS) && named(keep.name)
      && ["number", "integer", "text"].includes(String(keep.type))))) return null;
    if (step.cacheMinutes !== undefined && !whole(step.cacheMinutes)) return null;
  }
  return offer as WidgetOffer & { steps: ChainStep[]; requests: ChainRequests; flowDigest: string };
}
/** A spec 2 usage widget's offer, as this page shows all of it: its accounts and digest, and no steps, which it has none
 * of (it sends nothing), nor code. */
export function usageOffer(offer: WidgetOffer): (WidgetOffer & { flowDigest: string }) | null {
  if (!only(offer, OFFER_FIELDS) || !named(offer.flowDigest) || offer.transform != null) return null;
  return offer.steps === undefined && offer.requests === undefined ? (offer as WidgetOffer & { flowDigest: string }) : null;
}
/** Whether a version is tried and enabled with the offer it names (design r2 §5.2–5.3): spec 2 and later. */
export const chained = (spec: unknown) => (specFormat(spec) ?? 0) >= 2;

const id = encodeURIComponent;
export const readVersion = (widgetId: string, version: number, signal?: AbortSignal) =>
  call<WidgetVersion>(`/widgets/${id(widgetId)}/versions/${version}`, { signal });
/** What a trial of a spec 2 version names (design r2 §5.2): the offer the page shows, as Core gave it, and for a
 * version that runs code, the SHA-256 of the code drawn (`runCode`), which confirms running it in this one trial. */
export type TrialScope = Pick<WidgetOffer, "hash" | "targets" | "account"> & { flowDigest: string; runCode?: { sha256: string } };
/** A trial of a version: a spec 1 version's body is `{}`, as it always was; a spec 2 version's names the offer shown. */
export const tryVersion = (widgetId: string, version: number, scope?: TrialScope) =>
  call<WidgetTrial>(`/widgets/${id(widgetId)}/versions/${version}/trial`, {
    method: "POST",
    body: scope ? { hash: scope.hash, targets: scope.targets, account: scope.account, flowDigest: scope.flowDigest,
      ...(scope.runCode ? { runCode: { sha256: scope.runCode.sha256 } } : {}) } : {},
  });
/** Enables the offer exactly as the user saw it; Core refuses one that no longer stands. A spec 2 version also names
 * its `flowDigest` and the ID of a trial of that very offer (`trial`), which Core takes once. */
export const enableOffer = (widgetId: string, offer: Pick<WidgetOffer, "version" | "hash" | "targets" | "account">,
  trial?: { flowDigest: string; trialId: string }) =>
  call<{ state: "active"; grant: WidgetGrant }>(`/widgets/${id(widgetId)}/enable`, {
    method: "POST",
    body: { version: offer.version, hash: offer.hash, targets: offer.targets, account: offer.account,
      ...(trial ? { flowDigest: trial.flowDigest, trialId: trial.trialId } : {}) },
  });
export const pauseWidget = (widgetId: string) => call<{ paused: boolean }>(`/widgets/${id(widgetId)}/pause`, { method: "POST", body: {} });
export const resumeWidget = (widgetId: string) => call<{ resumed: boolean }>(`/widgets/${id(widgetId)}/resume`, { method: "POST", body: {} });
export type Refreshed = { runId: string; how: "joined" | "coalesced" | "started" };
export const refreshWidget = (widgetId: string) => call<Refreshed>(`/widgets/${id(widgetId)}/refresh`, { method: "POST", body: {} });
export const deleteWidget = (widgetId: string) => call<{ deleted: boolean }>(`/widgets/${id(widgetId)}`, { method: "DELETE" });
/** The user's new version of a widget (`POST …/versions`): a draft beside the version running, which reads nothing until
 * the user tries and enables it. */
export const redraftWidget = (widgetId: string, spec: WidgetSpec) =>
  call<{ version: number; hash: string }>(`/widgets/${id(widgetId)}/versions`, { method: "POST", body: { spec } });

/** Whether a version is a weather widget's (spec 3, R-130): its places, and the read Core writes from them. */
export const isWeather = (spec: unknown) =>
  specFormat(spec) === WEATHER_SPEC && (spec as WidgetSpec).source?.type === "weather";
/**
 * Searches Open-Meteo's places for the name the user typed, in the page's language (routes.rs `search`): Core sends
 * that one request, keeps nothing of it, and answers what the user picks a place by. Only when the user asks.
 */
export async function searchPlaces(name: string, language: "zh" | "en", signal?: AbortSignal): Promise<PlaceFound[]> {
  const answer = await call<{ results?: unknown }>("/widgets/weather/search", { method: "POST", body: { name, language }, signal });
  if (!Array.isArray(answer.results)) return [];
  return answer.results.filter((found): found is PlaceFound => {
    const item = found as Partial<PlaceFound> | null;
    return !!item && typeof item.name === "string" && !!item.name && typeof item.timezone === "string"
      && typeof item.latitude === "number" && Number.isFinite(item.latitude) && Math.abs(item.latitude) <= 90
      && typeof item.longitude === "number" && Number.isFinite(item.longitude) && Math.abs(item.longitude) <= 180;
  }).map((item) => ({
    name: item.name,
    admin1: typeof item.admin1 === "string" ? item.admin1 : "",
    admin2: typeof item.admin2 === "string" ? item.admin2 : "",
    country: typeof item.country === "string" ? item.country : "",
    countryCode: typeof item.countryCode === "string" ? item.countryCode : "",
    population: typeof item.population === "number" && Number.isFinite(item.population) ? item.population : null,
    timezone: item.timezone,
    latitude: item.latitude,
    longitude: item.longitude,
  }));
}
/** Sets the place a weather widget shows first on every device, or none (its first place). No version, no read. */
export const setDefaultPlace = (widgetId: string, place: string | null) =>
  call<{ default: string | null }>(`/widgets/${id(widgetId)}/weather/default`, { method: "PUT", body: { place } });

export async function readKeys(signal?: AbortSignal): Promise<KeySlot[]> {
  const answer = await call<{ keys?: unknown }>("/widget-keys", { signal });
  return Array.isArray(answer.keys) ? (answer.keys as KeySlot[]) : [];
}
/** Sets a slot's key, bound to one host, as a new key version. It resumes and enables nothing. */
export const putKey = (slot: string, host: string, value: string) =>
  call<KeySlot>(`/widget-keys/${id(slot)}`, { method: "PUT", body: { value, host } });
export const removeKey = (slot: string) => call<{ removed: boolean }>(`/widget-keys/${id(slot)}`, { method: "DELETE" });

export const readLimits = (signal?: AbortSignal) => call<WidgetLimits>("/widgets/limits", { signal });
export const saveLimits = (limits: WidgetLimits) => call<WidgetLimits>("/widgets/limits", { method: "PUT", body: limits });
/** A chain's run limits; an older Core has no such route (`WidgetsUnsupported`). */
export const readRunLimits = (signal?: AbortSignal) => call<RunLimits>("/widgets/run-limits", { signal });
export const saveRunLimits = (limits: RunLimits) => call<RunLimits>("/widgets/run-limits", { method: "PUT", body: limits });

/** The key versions a grant names, slot by slot (`slot@keyVersion,…`). A usage widget's grant names accounts instead. */
export function grantKeys(grant: WidgetGrant | null | undefined): Map<string, string> {
  const keys = new Map<string, string>();
  if (!grant || grant.targets.some((target) => target.startsWith("quota:"))) return keys;
  for (const part of grant.account.split(",")) {
    const at = part.lastIndexOf("@");
    if (at > 0) keys.set(part.slice(0, at), part.slice(at + 1));
  }
  return keys;
}

/** The slots whose key changed (set again, or removed) since the user enabled the widget: it reads with none of them,
 * and nothing resumes it until the user enables it again, choosing the key there is now. */
export function changedKeys(widget: BackgroundWidget, keys: KeySlot[] | null): string[] {
  if (!keys) return [];
  const now = new Map(keys.map((key) => [key.slot, key.keyVersion]));
  return [...grantKeys(widget.enabled)].filter(([slot, version]) => now.get(slot) !== version).map(([slot]) => slot);
}

/** A usage widget's readings are stale past this, as the quota reader says (quota.rs `STALE_AFTER_SECONDS`). */
const USAGE_STALE_MS = 600_000;
/** Whether a snapshot is past its time now: as Core said when the page read it, or since, by the same rule (twice
 * the interval; a usage widget's, its readings' ten minutes), so a page left open sees it go stale without asking. */
export function snapshotStale(widget: Pick<BackgroundWidget, "snapshot" | "intervalMinutes" | "enabled">, now = Date.now()): boolean {
  const snapshot = widget.snapshot;
  if (!snapshot) return false;
  if (snapshot.stale) return true;
  const at = Date.parse(snapshot.observedAt);
  if (!Number.isFinite(at)) return true;
  const limit = isUsageGrant(widget.enabled) ? USAGE_STALE_MS : 2 * (widget.intervalMinutes ?? 0) * 60_000;
  return limit > 0 && now - at > limit;
}

/** Whether a version is a usage widget's: it reads the quota reader, no network. */
export const isUsage = (spec: Pick<WidgetSpec, "source"> | null | undefined) => spec?.source?.type === "quota";
export const isUsageGrant = (grant: WidgetGrant | null | undefined) => !!grant?.targets.some((target) => target.startsWith("quota:"));

/** The host a spec reads from, as a key is bound to it; null for a usage widget or an address it can't read. A weather
 * widget's is the one Core writes its read for. */
export function specHost(spec: WidgetSpec | null | undefined): string | null {
  if (isWeather(spec)) return WEATHER_HOST;
  const url = spec?.source?.url;
  if (!spec || isUsage(spec) || typeof url !== "string" || !url) return null;
  try {
    const parsed = new URL(url);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return null;
  }
}
/** The sources a spec reads: each step's before its own (spec 2), all on its one host. */
const specSources = (spec: WidgetSpec | null | undefined): NonNullable<WidgetSpec["source"]>[] => [
  ...(Array.isArray(spec?.before) ? spec.before : []).map((step) => (step as { source?: WidgetSpec["source"] } | null)?.source),
  spec?.source,
].filter((source): source is NonNullable<WidgetSpec["source"]> => !!source && typeof source === "object");
/** The headers a spec's reads set, by name: its own and each step's. */
export const specHeaders = (spec: WidgetSpec | null | undefined): string[] =>
  [...new Set(specSources(spec).flatMap((source) => Object.keys({ ...source.headers, ...source.secretHeaders })))].sort();
/** The slots a spec sends a key from, by header: of its source and each step before it. */
export const specSlots = (spec: WidgetSpec | null | undefined): string[] =>
  [...new Set(specSources(spec).flatMap((source) => Object.values(source.secretHeaders ?? {}))
    .filter((slot): slot is string => typeof slot === "string"))].sort();

/** A digest as people compare it: its start and its end. */
export const shortHash = (hash: string) => (hash.length > 16 ? `${hash.slice(0, 12)}…${hash.slice(-4)}` : hash);

/** A spec as text, keys sorted as Core keeps it, to read and to compare two versions. */
export function specText(spec: unknown): string {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]))
        : value;
  return JSON.stringify(sorted(spec), null, 2);
}

/** Line changes from `before` to `after` (longest common subsequence), for a version against the one enabled. */
export function lineDiff(before: string, after: string): { kind: "same" | "del" | "add"; text: string }[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const table = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const out: { kind: "same" | "del" | "add"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) out.push({ kind: "del", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < n) out.push({ kind: "del", text: a[i++] });
  while (j < m) out.push({ kind: "add", text: b[j++] });
  return out;
}
