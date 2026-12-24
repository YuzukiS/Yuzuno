/** The account allowances the status bar shows (YN-244): what each account
 * and key in Accounts & keys has left, as Core keeps it
 * (`GET /api/routing/allowances`, docs/executor-routing.md). The same for
 * every Agent and for Home: it is the Workspace's, never the selected
 * Agent's.
 *
 * - Claude: each claude-swap account by its number and fingerprint; Codex:
 *   this host's login and each Codex home by its label. The share is what is
 *   LEFT of the 7-day window, the other way round from the "used" an Agent's
 *   details show, so every form says so.
 * - DeepSeek: each key's account balance in its own currency, never added
 *   up: two keys of one account show the same balance.
 *
 * One read at a time per window, shared by everything here: on mount, when
 * Core said its next pass is due, again soon while Core is reading, when the
 * page is shown again, when a key changes and when the list is opened (the
 * one read that may read 1Password keys). None while the page is hidden.
 * Core answers from what it keeps, so a read never runs claude-swap. */
import { useEffect, useSyncExternalStore } from "react";
import { api, HttpError } from "./api";
import { strings, type Language } from "./i18n";
import { ROUTING_CREDENTIALS_CHANGED, type KeyProvider, type KeySource, type Unavailable } from "./routing-keys";

export interface Week { leftPct: number | null; resetsAt: string | null }
export interface ClaudeAccount { number: number; fingerprint: string; active: boolean; week?: Week; unknown?: Unavailable }
export interface ClaudeAllowance { observedAt: string; stale: boolean; accounts: ClaudeAccount[]; unavailable?: Unavailable }
/** `id` is "login" for this host's own Codex login, else a Codex home's id. */
export interface CodexAllowance { id: string; label?: string; observedAt?: string; stale?: boolean; week?: Week; unknown?: Unavailable }
export interface Balance { currency: string; total: string; granted: string | null; toppedUp: string | null }
export interface DeepseekAllowance {
  keyId: string;
  source: KeySource;
  observedAt?: string;
  stale?: boolean;
  available?: boolean;
  balances?: Balance[];
  unknown?: Unavailable;
}
export interface Allowances {
  at: string;
  reading: boolean;
  nextAt: string | null;
  claude: ClaudeAllowance | null;
  codex: CodexAllowance[];
  deepseek: DeepseekAllowance[];
  noAllowance: { keyId: string; provider: KeyProvider }[];
  keysUnavailable?: Unavailable;
}

// Only the fields shown are kept, each checked; anything else Core sends is
// dropped as it arrives.
const text = (value: unknown): value is string => typeof value === "string";
const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const reasonOf = (value: unknown): Unavailable | undefined => {
  const r = record(value);
  if (!r || !text(r.code)) return undefined;
  const message = text(r.message) ? r.message : r.code;
  return { code: r.code, message, messageZh: text(r.messageZh) ? r.messageZh : message };
};
const weekOf = (value: unknown): Week | undefined => {
  const w = record(value);
  if (!w) return undefined;
  const left = typeof w.leftPct === "number" && Number.isFinite(w.leftPct) ? Math.min(100, Math.max(0, w.leftPct)) : null;
  return { leftPct: left, resetsAt: text(w.resetsAt) && !Number.isNaN(Date.parse(w.resetsAt)) ? w.resetsAt : null };
};
const listOf = <T>(value: unknown, of: (item: unknown) => T | null): T[] =>
  Array.isArray(value) ? value.map(of).filter((item): item is T => item !== null) : [];
const timed = (r: Record<string, unknown>) =>
  text(r.observedAt) ? { observedAt: r.observedAt, stale: r.stale === true } : {};
const extra = (r: Record<string, unknown>) => {
  const week = weekOf(r.week);
  const unknown = reasonOf(r.unknown);
  return { ...(week ? { week } : {}), ...(unknown ? { unknown } : {}) };
};
const PROVIDERS: readonly KeyProvider[] = ["anthropic", "openai", "deepseek"];
// A currency as DeepSeek names it, an amount as a plain decimal: anything
// else is not shown as money.
const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT = /^-?\d+(\.\d+)?$/;
const amount = (value: unknown) => (text(value) && AMOUNT.test(value) ? value : null);

/** Core's answer as the status bar shows it, or null when it is not one. */
export function allowancesView(value: unknown): Allowances | null {
  const v = record(value);
  if (!v || !text(v.at) || !Array.isArray(v.codex)) return null;
  const c = record(v.claude);
  const claude: ClaudeAllowance | null = c && text(c.observedAt)
    ? {
        observedAt: c.observedAt,
        stale: c.stale === true,
        accounts: listOf(c.accounts, (item) => {
          const a = record(item);
          return a && typeof a.number === "number" && text(a.fingerprint)
            ? { number: a.number, fingerprint: a.fingerprint, active: a.active === true, ...extra(a) }
            : null;
        }),
        ...(reasonOf(c.unavailable) ? { unavailable: reasonOf(c.unavailable) } : {}),
      }
    : null;
  const codex = listOf(v.codex, (item) => {
    const r = record(item);
    return r && text(r.id) ? { id: r.id, ...(text(r.label) ? { label: r.label } : {}), ...timed(r), ...extra(r) } : null;
  });
  const deepseek = listOf(v.deepseek, (item): DeepseekAllowance | null => {
    const r = record(item);
    if (!r || !text(r.keyId) || (r.source !== "local" && r.source !== "1password")) return null;
    const unknown = reasonOf(r.unknown);
    const balances = listOf(r.balances, (entry): Balance | null => {
      const b = record(entry);
      const total = amount(b?.total);
      return b && text(b.currency) && CURRENCY.test(b.currency) && total !== null
        ? { currency: b.currency, total, granted: amount(b.granted), toppedUp: amount(b.toppedUp) }
        : null;
    });
    const read = unknown
      ? { unknown }
      : typeof r.available === "boolean" && Array.isArray(r.balances)
        ? { available: r.available, balances }
        : {};
    return { keyId: r.keyId, source: r.source, ...timed(r), ...read };
  });
  const noAllowance = listOf(v.noAllowance, (item) => {
    const r = record(item);
    return r && text(r.keyId) && PROVIDERS.includes(r.provider as KeyProvider) ? { keyId: r.keyId, provider: r.provider as KeyProvider } : null;
  });
  const keysUnavailable = reasonOf(v.keysUnavailable);
  return {
    at: v.at,
    reading: v.reading === true,
    nextAt: text(v.nextAt) && !Number.isNaN(Date.parse(v.nextAt)) ? v.nextAt : null,
    claude,
    codex,
    deepseek,
    noAllowance,
    ...(keysUnavailable ? { keysUnavailable } : {}),
  };
}

// --- One shared read -------------------------------------------------------

/** While Core is reading what is missing or stale. */
export const READING_AGAIN_MS = 5_000;
/** After a failed read, or when Core names no next pass. */
export const RETRY_MS = 60_000;
/** Core's passes are 5 minutes apart: never wait much longer than one. */
const LONGEST_MS = 6 * 60_000;
/** A page shown again within this of the last read keeps its schedule. */
const RECENT_MS = 30_000;

export type AllowancesState = {
  view: Allowances | null;
  /** The last read failed: the view, if any, is the one before it. */
  failed: boolean;
  /** This Core has no allowances route: nothing is asked again. */
  unsupported: boolean;
};
let state: AllowancesState = { view: null, failed: false, unsupported: false };
const listeners = new Set<() => void>();
let users = 0;
let out: { opened: boolean; done: Promise<void> } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastRead = 0;
/** Lists open in this window: while one is, every read may read 1Password keys. */
let listsOpen = 0;

const publish = (next: AllowancesState) => {
  state = next;
  listeners.forEach((listener) => listener());
};
const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

function schedule() {
  clearTimeout(timer);
  if (!users || state.unsupported || hidden()) return;
  const view = state.view;
  let wait = RETRY_MS;
  if (view && !state.failed) {
    if (view.reading) wait = READING_AGAIN_MS;
    // Counted on Core's clock, from its own answer, a little after the pass starts.
    else if (view.nextAt) wait = Math.min(LONGEST_MS, Math.max(READING_AGAIN_MS, Date.parse(view.nextAt) - Date.parse(view.at) + 2_000));
  }
  timer = setTimeout(() => void readAllowances(), wait);
}

async function ask(opened: boolean) {
  clearTimeout(timer);
  try {
    const body = await api<unknown>(`/routing/allowances${opened ? "?opened=true" : ""}`);
    const view = allowancesView(body);
    publish(view ? { view, failed: false, unsupported: false } : { ...state, failed: true });
  } catch (error) {
    // An older Core answers 404, or its page (the web app's fallback for an
    // unknown path), which is not JSON: ask it no more.
    const unsupported = (error instanceof HttpError && error.status === 404) || error instanceof SyntaxError;
    publish({ ...state, failed: true, unsupported });
  } finally {
    lastRead = Date.now();
  }
  schedule();
}

/** Reads the allowances now, sharing a read already out. `opened` (the list
 * was opened) also lets Core read 1Password keys; asked while a plain read is
 * out, it follows that one rather than running beside it. */
export function readAllowances(opened = false): Promise<void> {
  if (state.unsupported) return Promise.resolve();
  opened ||= listsOpen > 0;
  if (out && (out.opened || !opened)) return out.done;
  const before = out?.done ?? Promise.resolve();
  const entry = { opened, done: before.then(() => ask(opened)) };
  out = entry;
  void entry.done.finally(() => {
    if (out === entry) out = null;
  });
  return entry.done;
}

/** Says a list of every account opened (and reads now) or closed. While one
 * is open the reads that follow Core's reading ask for 1Password keys too, so
 * the list shows them once Core has read them. */
export function listOpened(open: boolean) {
  listsOpen = Math.max(0, listsOpen + (open ? 1 : -1));
  if (open) void readAllowances(true);
}

const onVisible = () => {
  if (hidden()) return clearTimeout(timer);
  if (Date.now() - lastRead > RECENT_MS) void readAllowances();
  else schedule();
};
const onKeysChanged = () => void readAllowances();

function start() {
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener(ROUTING_CREDENTIALS_CHANGED, onKeysChanged);
  if (hidden()) return;
  if (!state.view || Date.now() - lastRead > RECENT_MS) void readAllowances();
  else schedule();
}
function stop() {
  clearTimeout(timer);
  document.removeEventListener("visibilitychange", onVisible);
  window.removeEventListener(ROUTING_CREDENTIALS_CHANGED, onKeysChanged);
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The allowances as last read, shared by every user in this window; null
 * while `enabled` is false (a visual specimen asks Core nothing). */
export function useAllowances(enabled: boolean): AllowancesState | null {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (!enabled) return;
    users++;
    if (users === 1) start();
    return () => {
      users--;
      if (!users) stop();
    };
  }, [enabled]);
  return enabled ? current : null;
}

/** The allowances as last read, without asking for any read: for a view that
 * only follows what the status bar reads (a usage widget waiting for the
 * quota reader), so it adds no read of its own. */
export function useAllowancesSeen(): AllowancesState {
  return useSyncExternalStore(subscribe, () => state);
}

// --- What the bar says -----------------------------------------------------

export const allowanceWords = strings({
  weekLeft: "7d left",
  left: "Left",
  balance: "balance",
  host: "host",
  reset: "reset",
  reading: "Reading allowances",
  none: "No allowance read",
  name: "Account allowances",
}, {
  weekLeft: "7天剩余",
  left: "剩余",
  balance: "余额",
  host: "本机",
  reset: "已重置",
  reading: "额度读取中",
  none: "未读到额度",
  name: "账户额度",
});

/** A piece of what the bar says, with how it is coloured: `low` is used up
 * (0% left, or a balance too low for calls), `stale` a reading over ten
 * minutes old. */
export type Bit = { text: string; low?: boolean; stale?: boolean; quiet?: boolean };
/** One account's reading as the bar shows it. */
type Piece = { name: string; value: string; percent: number | null; low: boolean; stale: boolean };

/** A share left, whole: under 1% is never rounded down to a used-up 0%. */
export const percentText = (left: number) => (left <= 0 ? "0%" : left < 1 ? "<1%" : `${Math.round(left)}%`);
const pastReset = (week: Week, now: number) => !!week.resetsAt && Date.parse(week.resetsAt) <= now;
const piece = (name: string, week: Week | undefined, stale: boolean, now: number, reset: string): Piece | null => {
  if (!week || week.leftPct === null) return null;
  if (pastReset(week, now)) return { name, value: reset, percent: null, low: false, stale };
  return { name, value: percentText(week.leftPct), percent: week.leftPct, low: week.leftPct <= 0, stale };
};
const range = (list: Piece[], reset: string) => {
  const known = list.map((p) => p.percent).filter((n): n is number => n !== null);
  if (!known.length) return reset;
  const [low, high] = [Math.min(...known), Math.max(...known)];
  return low === high || percentText(low) === percentText(high) ? percentText(low) : `${percentText(low).replace("%", "")}–${percentText(high)}`;
};
/** A key's balances as one value: each currency as DeepSeek gives it. */
export const balanceText = (balances: Balance[]) => balances.map((b) => `${b.total} ${b.currency}`).join(" / ");

/**
 * What the bar says of the allowances in each form (YN-244), and whether
 * any provider is used up everywhere. Unknown readings are left out of the
 * bar (the list says why); a window past its reset says "reset", not its old
 * share.
 */
export function allowanceForms(view: Allowances, language: Language, now = Date.now()) {
  const t = allowanceWords(language);
  const claude = view.claude?.accounts.flatMap((a) => piece(`#${a.number}`, a.week, !!view.claude?.stale, now, t.reset) ?? []) ?? [];
  const codex = view.codex.flatMap((c) => piece(c.id === "login" ? t.host : c.label ?? c.id, c.week, c.stale === true, now, t.reset) ?? []);
  const readable = view.deepseek.filter((d) => d.balances && d.balances.length > 0);
  const several = readable.length > 1;
  const deepseek: Piece[] = readable.map((d) => ({
    name: several ? d.keyId : "",
    value: balanceText(d.balances!),
    percent: null,
    low: d.available === false,
    stale: d.stale === true,
  }));
  const sep = (mark: string): Bit => ({ text: mark, quiet: true });
  const bitsOf = (list: Piece[]) =>
    list.flatMap((p, i): Bit[] => [...(i ? [{ text: " " }] : []), { text: p.name ? `${p.name} ${p.value}` : p.value, low: p.low, stale: p.stale }]);

  const plans: Bit[][] = [];
  if (claude.length) plans.push([{ text: "Claude " }, ...bitsOf(claude)]);
  if (codex.length) plans.push([{ text: "Codex " }, ...bitsOf(codex)]);
  const full: Bit[] = [];
  if (plans.length) full.push({ text: `${t.weekLeft} `, quiet: true }, ...plans.flatMap((p, i) => [...(i ? [sep(" · ")] : []), ...p]));
  if (deepseek.length) {
    if (full.length) full.push(sep(" │ "));
    full.push({ text: `DeepSeek ${t.balance} ` }, ...bitsOf(deepseek));
  }

  const groups: Bit[][] = [];
  const stale = (list: Piece[]) => list.every((p) => p.stale);
  if (claude.length) groups.push([{ text: "Claude " }, { text: range(claude, t.reset), low: claude.some((p) => p.low), stale: stale(claude) }]);
  if (codex.length) groups.push([{ text: "Codex " }, { text: range(codex, t.reset), low: codex.some((p) => p.low), stale: stale(codex) }]);
  const amounts = readable.flatMap((d) => d.balances!.map((b) => ({ text: `${b.total} ${b.currency}`, low: d.available === false, stale: d.stale === true })));
  if (amounts.length)
    groups.push([
      { text: groups.length ? "DeepSeek " : `DeepSeek ${t.balance} ` },
      { text: amounts[0].text, low: amounts[0].low, stale: amounts[0].stale },
      ...(amounts.length > 1 ? [{ text: ` +${amounts.length - 1}`, quiet: true }] : []),
    ]);
  const compact: Bit[] = [];
  if (claude.length || codex.length) compact.push({ text: `${t.left} `, quiet: true });
  compact.push(...groups.flatMap((g, i) => [...(i ? [sep(" · ")] : []), ...g]));

  // Used up everywhere: every fresh account of a provider with a share now
  // has none left, or every fresh DeepSeek key is too low for calls.
  // A window past its reset is not counted either way.
  const going = (list: Piece[]) => list.filter((p) => !p.stale && p.percent !== null);
  const usedUp = [going(claude), going(codex), deepseek.filter((p) => !p.stale)].filter((list) => list.length > 0 && list.every((p) => p.low)).length;

  const known = full.length > 0;
  const neverRead = !view.claude && view.codex.every((c) => !c.observedAt) && view.deepseek.every((d) => !d.observedAt);
  const empty: Bit[] = [{ text: neverRead && view.reading ? t.reading : t.none, quiet: true }];
  const plain = (bits: Bit[]) => bits.map((b) => b.text).join("");
  return {
    known,
    full: known ? full : empty,
    compact: known ? compact : empty,
    plain: plain(known ? full : empty),
    /** Whether the compact form says less than the full one. */
    shorter: known && plain(compact) !== plain(full),
    usedUp,
    stale: known && [...claude, ...codex, ...deepseek].every((p) => p.stale),
  };
}
