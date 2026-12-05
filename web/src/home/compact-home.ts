import { requestScope, requestScopeVersion } from "../api";
import { readSnapshot } from "../snapshot-request";
import { keepUnchanged } from "./brief-layout";
import { COMPACT_HOME_HEADERS, indexRows } from "./history-bodies";
import type { HomeData } from "./types";

type CompactHome = HomeData & { workspaceId?: string; token?: string; base?: string | null };
type CachedHome = { workspaceId: string; generation: number; pins: string; token: string; data: HomeData };
let cached: CachedHome | null = null;
let latest = 0;

function assemble(reply: CompactHome, previous: CachedHome | null): HomeData | null {
  if (!Array.isArray(reply.projects) || !Array.isArray(reply.order) || !Array.isArray(reply.needsYou)) return null;
  if (reply.base !== null && (!previous || reply.base !== previous.token)) return null;
  // Core always sends the full current order, including a project that moved and excluding a deleted one.
  const panels = new Map((reply.base === null ? [] : previous!.data.projects).map((p) => [p.project.id, p]));
  for (const panel of reply.projects) panels.set(panel.project.id, panel);
  if (reply.order.some((id) => !panels.has(id))) return null;
  return { ...reply, projects: reply.order.map((id) => panels.get(id)!) };
}

/** Reuse only a validated response for the same workspace and set of pin references. The ordinary
 * history-index header also asks older Cores for their smallest supported representation. */
export async function readCompactHome(workspaceId: string, pins: string, signal: AbortSignal): Promise<HomeData> {
  const seq = ++latest;
  const generation = requestScopeVersion();
  const initialScope = requestScope();
  if (cached?.workspaceId !== workspaceId || cached.generation !== requestScopeVersion()) cached = null;
  let previous = cached?.pins === pins ? cached : null;
  const headers: Record<string, string> = { ...COMPACT_HOME_HEADERS };
  if (pins !== "[]") headers["X-Yuzuno-Home-Pins"] = pins;
  if (previous) headers["X-Yuzuno-Home-Since"] = previous.token;
  for (;;) {
    const reply = await readSnapshot<CompactHome>("/home", signal, headers);
    if (signal.aborted || seq !== latest || (initialScope === workspaceId && generation !== requestScopeVersion()) || (requestScope() && workspaceId !== requestScope()))
      throw new DOMException("Home read superseded", "AbortError");
    if (!reply?.token) {
      // A Core without compact Home always sends a complete response.
      cached = null;
      if (reply?.base != null || reply?.workspaceId && reply.workspaceId !== workspaceId)
        throw new Error("Home response does not match this workspace.");
      return indexRows(reply);
    }
    if (reply.workspaceId !== workspaceId) throw new Error("Home response does not match this workspace.");
    const data = assemble(indexRows(reply) as CompactHome, previous);
    if (data) {
      const value = keepUnchanged(previous?.data ?? null, data);
      cached = { workspaceId, generation: requestScopeVersion(), pins, token: reply.token, data: value };
      return value;
    }
    // A delta with no usable local base gets one unconditional read.
    if (!previous) throw new Error("Incomplete Home response.");
    previous = null;
    delete headers["X-Yuzuno-Home-Since"];
  }
}
