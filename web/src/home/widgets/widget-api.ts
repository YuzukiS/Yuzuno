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
};

/** A key slot as Core lists it: never its key. */
export type KeySlot = { slot: string; host: string; keyVersion: string; setAt: string };
/** A usage widget's account, as the user grants the whole group of them. */
export type WidgetAccount = { scope: string; label: string; account: string };
/** What enabling one version authorizes now; the user enables it back exactly as shown. */
export type WidgetOffer = {
  version: number;
  hash: string;
  targets: string[];
  account: string;
  slots: KeySlot[];
  accounts?: WidgetAccount[];
  requestsPerDay: number;
};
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
  source?: { type: "http" | "quota"; url?: string; headers?: Record<string, string>; secretHeaders?: Record<string, string>; show?: string[] };
  display?: Record<string, unknown>;
  attribution?: { text: string; url?: string };
};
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
};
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
  };
}

export async function readWidgets(signal?: AbortSignal): Promise<BackgroundWidget[]> {
  const answer = await call<{ widgets?: unknown }>("/widgets", { signal });
  if (!Array.isArray(answer.widgets)) throw new WidgetsUnsupported();
  return (answer.widgets as BackgroundWidget[]).map(listed);
}

/** The widget definition format this page reads, as core/src/widgets/spec.rs `SPEC` of its release. */
export const PAGE_SPEC = 1;
/**
 * Whether this page can review, try and enable a version (design r2 §6.6, 2-0w), and if not, which side is behind:
 * - `page`: Core reads it, this page doesn't (Core is newer, the page was opened or cached before): refresh the page.
 *   Core says so of a trial or an enable too (`needs_newer_page`).
 * - `core`: Core itself refused it as a definition it doesn't read (`spec_version`, as its offer says): update Core,
 *   or have the Agent write a version this Core reads.
 * Either way the page tries and enables nothing of it, and reads nothing of it but its text.
 */
export type SpecSupport = "ok" | "page" | "core";
export function specSupport(version: Pick<WidgetVersion, "spec" | "offerError">): SpecSupport {
  if (version.offerError?.error === "spec_version") return "core";
  const spec: unknown = version.spec;
  return spec && typeof spec === "object" && !Array.isArray(spec) && (spec as { spec?: unknown }).spec === PAGE_SPEC ? "ok" : "page";
}
/** The format a version's definition names, when it names a whole number; null otherwise. */
export function specFormat(spec: unknown): number | null {
  const named = spec && typeof spec === "object" ? (spec as { spec?: unknown }).spec : undefined;
  return typeof named === "number" && Number.isSafeInteger(named) && named >= 0 ? named : null;
}
/** Refusals that say which side is behind for a version: as `specSupport` reads them. */
export const SIDE_OF: Record<string, Exclude<SpecSupport, "ok">> = { needs_newer_page: "page", spec_version: "core" };

const id = encodeURIComponent;
export const readVersion = (widgetId: string, version: number, signal?: AbortSignal) =>
  call<WidgetVersion>(`/widgets/${id(widgetId)}/versions/${version}`, { signal });
export const tryVersion = (widgetId: string, version: number) =>
  call<WidgetTrial>(`/widgets/${id(widgetId)}/versions/${version}/trial`, { method: "POST", body: {} });
/** Enables the offer exactly as the user saw it; Core refuses one that no longer stands. */
export const enableOffer = (widgetId: string, offer: Pick<WidgetOffer, "version" | "hash" | "targets" | "account">) =>
  call<{ state: "active"; grant: WidgetGrant }>(`/widgets/${id(widgetId)}/enable`, {
    method: "POST",
    body: { version: offer.version, hash: offer.hash, targets: offer.targets, account: offer.account },
  });
export const pauseWidget = (widgetId: string) => call<{ paused: boolean }>(`/widgets/${id(widgetId)}/pause`, { method: "POST", body: {} });
export const resumeWidget = (widgetId: string) => call<{ resumed: boolean }>(`/widgets/${id(widgetId)}/resume`, { method: "POST", body: {} });
export type Refreshed = { runId: string; how: "joined" | "coalesced" | "started" };
export const refreshWidget = (widgetId: string) => call<Refreshed>(`/widgets/${id(widgetId)}/refresh`, { method: "POST", body: {} });
export const deleteWidget = (widgetId: string) => call<{ deleted: boolean }>(`/widgets/${id(widgetId)}`, { method: "DELETE" });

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

/** The host a spec reads from, as a key is bound to it; null for a usage widget or an address it can't read. */
export function specHost(spec: WidgetSpec | null | undefined): string | null {
  const url = spec?.source?.url;
  if (!spec || isUsage(spec) || typeof url !== "string" || !url) return null;
  try {
    const parsed = new URL(url);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return null;
  }
}
/** The slots a spec sends a key from, by header. */
export const specSlots = (spec: WidgetSpec | null | undefined): string[] => {
  const headers = spec?.source?.secretHeaders;
  return headers && typeof headers === "object"
    ? [...new Set(Object.values(headers).filter((slot): slot is string => typeof slot === "string"))].sort()
    : [];
};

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
