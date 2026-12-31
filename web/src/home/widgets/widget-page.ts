// YN-310: what passes between a Home widget's page of its own (spec 3) in its
// sandboxed frame and its card, apart from React (WidgetPageFrame.tsx connects
// a frame). Pure but for the device's own storage, so the guide and the Node
// tests read the same limits.
import { FRAME_HEIGHT } from "../../intelligent-ui/page-bridge.ts";
import type { BackgroundWidget, ChoiceTarget } from "./widget-api";

/**
 * A widget's page is shown in the card's sandboxed frame (scripts only: an opaque origin, no same-origin, no forms,
 * popups or navigation), with Core's preview policy: it reads nothing itself. Home gives it its data by message:
 *
 * - out, `yuzuno:theme` (page-bridge.ts): the colours and font around it.
 * - out, `yuzuno:widget` (`WidgetPageMessage`): what Core kept for the widget, after the page says it is ready and
 *   again whenever that changes. The values its definition takes (`data.fields`, as Core took them, each by a pointer
 *   of its own), the items of its list as the user chose them (each item's texts, never what it sends), the widget's
 *   state, and what this page last kept on this device. Nothing else: no URL, header, key, request or answer.
 * - in, `yuzuno:ready`; `yuzuno:height` {px}, kept within 120–1600 px; `yuzuno:state` {value}, a small JSON value
 *   (`STATE_BYTES`) kept on this device alone and given back as `state`; `yuzuno:manage` {choice}, which opens Home's
 *   own panel for that list. In that panel the user alone searches, confirms, removes, orders and sets the default: a
 *   page chooses, confirms or changes nothing.
 *
 * Only messages from that frame's own window with an opaque origin are read.
 */
export const STATE_BYTES = 2048;

export type WidgetFrameMessage =
  | { kind: "ready" }
  | { kind: "height"; px: number }
  | { kind: "state"; value: unknown }
  | { kind: "manage"; choice: string };

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/** A page's state as kept: the JSON value it names, of at most `STATE_BYTES`, or undefined for anything else. */
export function keptState(value: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (text === undefined || utf8Length(text) > STATE_BYTES) return undefined;
  return JSON.parse(text);
}

/** One message a widget's page sent, as the card takes it, or null for anything else. */
export function readWidgetFrameMessage(data: unknown): WidgetFrameMessage | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const message = data as { type?: unknown; px?: unknown; value?: unknown; choice?: unknown };
  switch (message.type) {
    case "yuzuno:ready":
      return { kind: "ready" };
    case "yuzuno:height":
      if (typeof message.px !== "number" || !Number.isFinite(message.px)) return null;
      return { kind: "height", px: Math.round(Math.min(FRAME_HEIGHT.max, Math.max(FRAME_HEIGHT.min, message.px))) };
    case "yuzuno:state": {
      if (!("value" in message)) return null;
      const value = keptState(message.value);
      return value === undefined ? null : { kind: "state", value };
    }
    case "yuzuno:manage":
      return typeof message.choice === "string" && message.choice ? { kind: "manage", choice: message.choice } : null;
    default:
      return null;
  }
}

export type WidgetPageData = { observedAt: string; stale: boolean; fields: Record<string, unknown>; choiceIds: string[] };
export type WidgetPageChoice = { items: { id: string; show: Record<string, string | null> }[]; default: string | null; max: number };
export type WidgetPageMessage = {
  type: "yuzuno:widget";
  v: 1;
  locale: "zh" | "en";
  /** Null before Core has kept a read of it (or after its list was emptied). */
  data: WidgetPageData | null;
  status: { reading: boolean; error: { code: string; at: string | null } | null; nextDue: string | null; intervalMinutes: number | null };
  choices: Record<string, WidgetPageChoice>;
  state: unknown;
};

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** What the card gives its page now: of `widget` as Core listed it (its snapshot already the items its list holds),
 * whether its snapshot is past its time, Home's language, and what the page kept on this device. */
export function widgetPageMessage(
  widget: Pick<BackgroundWidget, "snapshot" | "running" | "lastError" | "lastErrorAt" | "nextDue" | "intervalMinutes" | "choices">,
  language: string,
  stale: boolean,
  state: unknown,
): WidgetPageMessage {
  const body = widget.snapshot?.body;
  const list = widget.choices ?? null;
  const fields = plain(body) && plain(body.view) ? body.view : null;
  const chosen = plain(body) && plain(body.chosen) && list ? body.chosen[list.name] : undefined;
  return {
    type: "yuzuno:widget",
    v: 1,
    locale: language === "en" ? "en" : "zh",
    data: widget.snapshot && fields
      ? { observedAt: widget.snapshot.observedAt, stale, fields,
        choiceIds: Array.isArray(chosen) ? chosen.filter((id): id is string => typeof id === "string") : [] }
      : null,
    status: {
      reading: widget.running,
      error: widget.lastError ? { code: widget.lastError, at: widget.lastErrorAt } : null,
      nextDue: widget.nextDue,
      intervalMinutes: widget.intervalMinutes,
    },
    choices: list ? { [list.name]: { items: list.items.map((item) => ({ id: item.id, show: { ...item.show } })), default: list.default, max: list.max } } : {},
    state,
  };
}

const stateKey = (widgetId: string) => `yuzuno.widget-page-state.${widgetId}`;
/** What widget `widgetId`'s page kept on this device, or null. Never sent anywhere. */
export function readPageState(widgetId: string, storage: Pick<Storage, "getItem"> | null = safeStorage()): unknown {
  try {
    const text = storage?.getItem(stateKey(widgetId));
    return text ? (keptState(JSON.parse(text)) ?? null) : null;
  } catch {
    return null;
  }
}
export function writePageState(widgetId: string, value: unknown, storage: Pick<Storage, "setItem"> | null = safeStorage()) {
  try {
    storage?.setItem(stateKey(widgetId), JSON.stringify(value));
  } catch {
    /* a full or closed storage: the page starts afresh next time */
  }
}
function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The name a place is shown by (its `name` text, else its first text), and its other texts, as one line. */
export function placeName(show: Record<string, string | null>, fallback: string): { name: string; more: string } {
  const key = show.name ? "name" : Object.keys(show).find((field) => !!show[field]);
  const name = (key && show[key]) || fallback;
  const more = Object.entries(show).filter(([field, text]) => field !== key && !!text).map(([, text]) => text).join(" · ");
  return { name, more };
}

/** What a place sends where `target` takes it: each query parameter with the number it takes, in the URL's order, as
 * Core writes it ("—" for one the place has none of, which Core never sends). */
export function sentValues(target: Pick<ChoiceTarget, "params">, send: Record<string, number | null>): [string, string][] {
  return target.params.map(([param, field]) => [param, typeof send[field] === "number" ? String(send[field]) : "—"]);
}
