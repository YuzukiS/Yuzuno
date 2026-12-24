/**
 * Each project's requests for its card on the whole of Home (R-115, design D §5): its first page, read with the
 * project page's own route, only when something says it may have changed, never on Home's every read.
 *
 * - The first time the list is shown, every project once, in Project Priority.
 * - Core's change of a project's requests or Brief (`workspace.changed`, scope requests or brief, with its projectId;
 *   App.tsx calls `projectRequestsChanged`): that project only. Agent, Job and executor changes read nothing, nor does
 *   Home's safety net.
 * - A reset of Core's event stream, which may have dropped such changes: each project read before it, once.
 * - The user's Refresh on Home: every project once; a card's Retry: that project.
 * - While the page is hidden, or Home is not on screen, nothing is read: what changed meanwhile is read when the list
 *   shows again, as Home reads once on coming back (YN-221).
 *
 * At most MAX_READS projects at once, the rest in Project Priority; a project already on its way is read once more after
 * it, never twice at once (Home's readInFlight). Leaving Home stops the reads on their way; a read of another
 * Workspace, or one stopped, never lands. What was read stays for this page only, so a card keeps its numbers while it
 * is read again; reloading the page reads anew.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { readRequests } from "./project-talk-api";
import { summaryRead, type SummaryRead } from "./project-summary";

/**
 * Projects read at once. A browser keeps about 6 HTTP/1.1 connections to one host (Chromium's and Firefox's default);
 * Core's event stream holds one and Home's own reads need theirs, so two leave at least three for Home.
 */
export const MAX_READS = 2;

/** One project's requests as last read. */
export type SummaryEntry = {
  /** The newest read that succeeded; null before one has. */
  read: SummaryRead | null;
  /** The newest read failed. A card says so only while none has succeeded; after one, it keeps those numbers. */
  failed: boolean;
};

type Flight = { controller: AbortController; again: boolean };

const store = {
  workspaceId: "",
  entries: new Map<string, SummaryEntry>(),
  /** What the cards read: replaced whenever an entry changes. */
  snapshot: new Map<string, SummaryEntry>() as ReadonlyMap<string, SummaryEntry>,
  /** Projects to read, as soon as they may be. */
  wanted: new Set<string>(),
  flights: new Map<string, Flight>(),
  /** The projects on the list, in Project Priority. */
  order: [] as readonly string[],
  /** The list is on screen. */
  shown: false,
  listeners: new Set<() => void>(),
};

function changed() {
  store.snapshot = new Map(store.entries);
  for (const listener of store.listeners) listener();
}

function stopAll() {
  for (const [id, flight] of store.flights) {
    flight.controller.abort();
    store.wanted.add(id);
  }
  store.flights.clear();
}

/** Another Workspace: nothing read for the one before is kept or lands. */
function forWorkspace(workspaceId: string) {
  if (store.workspaceId === workspaceId) return;
  stopAll();
  store.workspaceId = workspaceId;
  store.entries.clear();
  store.wanted.clear();
  changed();
}

function pump() {
  if (!store.shown || document.visibilityState === "hidden") return;
  while (store.flights.size < MAX_READS) {
    const next = store.order.find((id) => store.wanted.has(id) && !store.flights.has(id));
    if (next === undefined) return;
    store.wanted.delete(next);
    start(next);
  }
}

function start(projectId: string) {
  const controller = new AbortController();
  const workspaceId = store.workspaceId;
  const flight: Flight = { controller, again: false };
  store.flights.set(projectId, flight);
  const before = store.entries.get(projectId);
  // A card that never read says it reads again, not that it failed, while its retry is on its way.
  if (before && !before.read && before.failed) {
    store.entries.set(projectId, { read: null, failed: false });
    changed();
  }
  const ours = () => !controller.signal.aborted && store.workspaceId === workspaceId && store.flights.get(projectId) === flight;
  // A page with a request not whole fails in summaryRead, before it is kept: this project's failed read, as one Core
  // refused, never the whole of Home's.
  readRequests(projectId, undefined, controller.signal)
    .then(summaryRead)
    .then(
      (read) => {
        if (ours()) store.entries.set(projectId, { read, failed: false });
      },
      () => {
        if (ours()) store.entries.set(projectId, { read: store.entries.get(projectId)?.read ?? null, failed: true });
      },
    )
    .finally(() => {
      if (!ours()) return;
      store.flights.delete(projectId);
      if (flight.again) store.wanted.add(projectId);
      changed();
      pump();
    });
}

/** Reads these projects again: now if they may be, else once the list shows. */
function want(projectIds: Iterable<string>) {
  for (const id of projectIds) {
    const flight = store.flights.get(id);
    if (flight) flight.again = true;
    else store.wanted.add(id);
  }
  pump();
}

/** Core says a project's requests or Brief changed (App.tsx): its card reads them again. */
export function projectRequestsChanged(workspaceId: string, projectId: string) {
  if (workspaceId && store.workspaceId === workspaceId) want([projectId]);
}

/** Core's event stream was reset, so a change may have been missed: each project read before reads once more. */
export function projectRequestsMissed(workspaceId: string) {
  if (workspaceId && store.workspaceId === workspaceId) want([...store.entries.keys(), ...store.flights.keys()]);
}

const subscribe = (listener: () => void) => {
  store.listeners.add(listener);
  return () => store.listeners.delete(listener);
};
const snapshot = () => store.snapshot;

/**
 * The cards' reads while the list is on screen (`on`), in `order` (Project Priority): each project's entry, none
 * before its first read; `retry` reads one again, `refresh` (the user's Refresh) every one. Off, nothing is read.
 */
export function useProjectSummaries(workspaceId: string, order: readonly string[], on: boolean) {
  const entries = useSyncExternalStore(subscribe, snapshot);
  const key = order.join("\n");
  const current = useRef(order);
  current.current = order;
  useEffect(() => {
    if (!on) return;
    forWorkspace(workspaceId);
    store.shown = true;
    pump();
    const visible = () => pump();
    document.addEventListener("visibilitychange", visible);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      store.shown = false;
      stopAll();
    };
  }, [on, workspaceId]);
  useEffect(() => {
    if (!on) return;
    store.order = current.current;
    // A project not read yet (the first showing, or one new to the list) is read; the others keep what they have.
    want(store.order.filter((id) => !store.entries.has(id) && !store.flights.has(id)));
  }, [on, workspaceId, key]);
  const retry = useCallback((projectId: string) => want([projectId]), []);
  const refresh = useCallback(() => want(store.order), []);
  // Before the store is this Workspace's (its effect has not run yet), nothing read: each card says it reads.
  return { entries: on ? (store.workspaceId === workspaceId ? entries : NONE) : null, retry, refresh };
}

const NONE: ReadonlyMap<string, SummaryEntry> = new Map();
