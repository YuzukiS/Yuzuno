import { useEffect, useMemo, useRef, useState } from "react";
import { usePageHidden } from "../page-visibility";
import { requestScope, requestScopeVersion } from "../api";
import { readSnapshot } from "../snapshot-request";
import { prepareIndexRows, useHistoryBodies, wholeSection } from "./history-bodies";
import { homeRecoveryVersion, onHomeRecovery, transientReadError } from "./read-recovery";
import type { ProjectPanel, Section } from "./types";

// Compact deltas preserve unchanged panels. A replacement may change who is responsible for a
// historical card, even at the same Brief version. Merging a body preserves panel.project.
const panelRevisions = new WeakMap<ProjectPanel["project"], number>();
let nextRevision = 0;
export function historyRevision(panel?: ProjectPanel | null, epoch = "") {
  if (!panel) return "";
  let revision = panelRevisions.get(panel.project);
  if (revision === undefined) panelRevisions.set(panel.project, (revision = ++nextRevision));
  return `${revision}:${epoch}`;
}

type Page = { entries: Section[]; nextCursor: string | null };
type State = Page & { source: string; pages: number; reading: boolean; failed: boolean };

export async function readHistoryPage(projectId: string, query: string, cursor: string | null, signal: AbortSignal, workspaceId: string) {
  const params = new URLSearchParams(query);
  if (cursor) params.set("cursor", cursor);
  const path = `/projects/${encodeURIComponent(projectId)}/brief/history/page`;
  const page = await readSnapshot<Page & { workspaceId?: string }>(params.size ? `${path}?${params}` : path, signal,
    { "X-Yuzuno-Home-Workspace": workspaceId });
  if (page.workspaceId && page.workspaceId !== workspaceId) throw new Error("Workspace changed.");
  return page;
}

/** Null query disables this read. Ordinary History takes one page at a time. A filtered set needed
 * to resolve a link or the visible requests can continue through its pages, retaining one cursor. */
export function useHistoryPages(workspaceId: string, projectId: string, revision: string, query: string | null, readAll = false, visible = true) {
  const source = JSON.stringify([workspaceId, projectId, query]);
  const [saved, setSaved] = useState<State | null>(null);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const control = useRef<((manual: boolean) => void) | null>(null);
  const resume = useRef<(() => void) | null>(null);
  const hidden = usePageHidden();
  const activeView = visible && !hidden;
  const shown = useRef(activeView);
  shown.current = activeView;
  useEffect(() => {
    if (query === null || !workspaceId) return;
    const controller = new AbortController();
    const previous = savedRef.current?.source === source ? savedRef.current : null;
    const restorePages = previous?.pages ?? 0;
    let state: State = { source, pages: 0, entries: [], nextCursor: null, reading: false, failed: false };
    // Keep the reader's open entry mounted until the refreshed prefix reaches their page.
    const publish = () => setSaved(previous && state.pages < restorePages && !finished
      ? { ...previous, nextCursor: null, reading: state.reading, failed: state.failed } : state);
    let deferred = true;
    let retryable = false;
    let retried = false;
    let finished = false;
    const seenCursors = new Set<string>();
    const generation = requestScopeVersion();
    const initialScope = requestScope();
    const current = () => !controller.signal.aborted && (initialScope !== workspaceId || generation === requestScopeVersion()) && (!requestScope() || requestScope() === workspaceId);
    async function read(manual: boolean) {
      if (state.reading || finished || controller.signal.aborted) return;
      deferred = false;
      if (manual) retried = false;
      retryable = false;
      state = { ...state, reading: true, failed: false };
      publish();
      let recoveryBefore = homeRecoveryVersion();
      try {
        do {
          recoveryBefore = homeRecoveryVersion();
          const page = await readHistoryPage(projectId, query!, state.nextCursor, controller.signal, workspaceId);
          if (!current()) return;
          if (!Array.isArray(page.entries) || !(page.nextCursor === null || typeof page.nextCursor === "string" && page.nextCursor && !seenCursors.has(page.nextCursor)))
            throw new Error("Invalid history page.");
          if (page.nextCursor) seenCursors.add(page.nextCursor);
          finished = page.nextCursor === null;
          retried = false;
          const pages = state.pages + 1;
          const continueReading = !finished && (readAll || pages < restorePages);
          deferred = continueReading && !shown.current;
          state = { source, pages, entries: [...state.entries, ...prepareIndexRows(page.entries)], nextCursor: page.nextCursor, reading: continueReading && shown.current, failed: false };
          publish();
        } while (state.reading);
      } catch (error) {
        if (!current()) return;
        retryable = transientReadError(error);
        state = { ...state, reading: false, failed: true };
        publish();
        if (recoveryBefore !== homeRecoveryVersion()) recover();
      }
    }
    function recover() {
      if (current() && shown.current && document.visibilityState !== "hidden" && retryable && !retried) {
        retried = true;
        void read(false);
      }
    }
    control.current = read;
    resume.current = () => { if (deferred && shown.current) void read(false); };
    resume.current();
    const off = onHomeRecovery(recover);
    return () => {
      off();
      controller.abort();
      control.current = null;
      resume.current = null;
    };
  }, [source, revision, workspaceId, projectId, query, readAll]);
  useEffect(() => { if (activeView) resume.current?.(); }, [activeView]);
  const active = saved?.source === source ? saved : null;
  const bodies = useHistoryBodies();
  const entries = useMemo(() => active?.entries.map((row) => wholeSection(projectId, row)) ?? [], [active?.entries, bodies, projectId]);
  return {
    entries, nextCursor: active?.nextCursor ?? null, failed: !!active?.failed, reading: !!active?.reading || (!active && query !== null),
    more: () => control.current?.(true), retry: () => control.current?.(true),
  };
}
