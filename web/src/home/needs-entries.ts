import type { NeedsYouItem } from "./types";

/** What an item of Needs you asks of the user (R-107 §2.5): to decide, approve or answer; to check a version of a
 * report; or to accept a request. Each has its own mark and count. */
export type NeedsMark = "decide" | "check" | "accept";

export const needsMark = (item: NeedsYouItem): NeedsMark =>
  item.kind === "request" ? "accept" : item.kind === "ask" && item.mode === "check" ? "check" : "decide";

/**
 * One entry of Needs you (R-107 §2.5): everything one request of a Project asks of the user, its asks, checks and
 * acceptance, in Core's order; or one item that is no request's (a standalone Ask, an approval, a question, an
 * executor). `key` is the entry's, `request` the request's number when it is one's.
 */
export type NeedsEntry = { key: string; projectId: string | null; request: number | null; title: string | null; items: NeedsYouItem[] };

/** The request an item is part of, by its number: an Ask's (from a Core that knows, R-107), or the request to accept. */
export const requestOf = (item: NeedsYouItem): number | null =>
  item.kind === "request" ? item.n ?? null : item.kind === "ask" ? item.request ?? null : null;

/**
 * Items grouped into entries, each where its first item stands, by `keyOf` (needsYouKey). A request's entry is titled
 * by its name, as its request to accept or an Ask in it says it.
 */
export function needsEntries(items: readonly NeedsYouItem[], keyOf: (item: NeedsYouItem) => string): NeedsEntry[] {
  const entries: NeedsEntry[] = [];
  const byRequest = new Map<string, NeedsEntry>();
  for (const item of items) {
    const n = requestOf(item);
    if (n === null || !item.projectId) {
      entries.push({ key: keyOf(item), projectId: item.projectId, request: null, title: null, items: [item] });
      continue;
    }
    const id = `${item.projectId}\n${n}`;
    const name = item.kind === "request" ? item.title : item.requestTitle ?? null;
    const entry = byRequest.get(id);
    if (entry) {
      entry.items.push(item);
      if (!entry.title && name) entry.title = name;
      continue;
    }
    const made: NeedsEntry = { key: `request:${item.projectId}:${n}`, projectId: item.projectId, request: n, title: name, items: [item] };
    byRequest.set(id, made);
    entries.push(made);
  }
  return entries;
}

/** How many of each mark an entry holds, in the order they are said. */
export function markCounts(items: readonly NeedsYouItem[]): [NeedsMark, number][] {
  const counts = new Map<NeedsMark, number>();
  for (const item of items) counts.set(needsMark(item), (counts.get(needsMark(item)) ?? 0) + 1);
  return (["decide", "check", "accept"] as const).filter((mark) => counts.has(mark)).map((mark) => [mark, counts.get(mark)!]);
}
