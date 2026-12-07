import { useSyncExternalStore } from "react";
import { liveRead } from "./live-read";
import { strings, type Language } from "./i18n";

/** One Agent's unfinished local jobs: queued or still holding a reservation.
 * `unknown` of them have an outcome Core could not confirm; `name` is the
 * oldest of the others' (YN-51), from a Core that says it. */
export type AgentJobs = { active: number; unknown: number; name?: string };
type Snapshot = Record<string, AgentJobs>;

// Workspace-wide and outside React state: a job change re-renders only the
// Agent rows whose counts changed, never the conversation.
let snapshot: Snapshot = {};
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

/** Every Agent's unfinished jobs, one read at a time (live-read.ts). A
 * failed read keeps the last snapshot until the next job change or
 * reconnect reads again. */
const reader = liveRead<{ agents?: Record<string, Partial<AgentJobs>> }>(
  "/jobs/live",
  (value) => {
    if (!value?.agents || typeof value.agents !== "object") return;
    const next: Snapshot = {};
    for (const [id, counts] of Object.entries(value.agents)) {
      const active = Math.max(0, Number(counts?.active) || 0);
      const unknown = Math.min(active, Math.max(0, Number(counts?.unknown) || 0));
      const name = typeof counts?.name === "string" && counts.name.trim() ? counts.name : undefined;
      if (!active) continue;
      const old = snapshot[id];
      next[id] =
        old?.active === active && old.unknown === unknown && old.name === name
          ? old
          : name ? { active, unknown, name } : { active, unknown };
    }
    snapshot = next;
    emit();
  },
  () => {},
);

/** Read every Agent's unfinished jobs: now, or once the read on its way
 * ends. Another workspace starts empty and drops the read on its way. */
export function refreshLiveJobs(workspaceId: string) {
  if (reader.workspace() !== workspaceId && Object.keys(snapshot).length) {
    snapshot = {};
    emit();
  }
  reader.refresh(workspaceId);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export function useAgentJobs(agentId: string): AgentJobs | undefined {
  return useSyncExternalStore(subscribe, () => snapshot[agentId]);
}

// The Agent list's words for an Agent's jobs (T-189). Each label keeps its
// " · " and "/" parts, which the row's layout reads. Its detail says what
// waits, not where to look (YN-44: the row's card has no such hints).
const words = strings({
  waiting: "Waiting · Job",
  check: "Check job",
  unknown: (count: number) => `${count} job${count === 1 ? "" : "s"} with an unknown outcome still ${count === 1 ? "holds its" : "hold their"} reservation. `,
  running: (count: number, unknown: string) => `${count} job${count === 1 ? "" : "s"} queued or running. ${unknown}`.trim(),
  checkIn: (unknown: string) => unknown.trim(),
}, {
  waiting: "等待中 · Job",
  check: "核对 Job",
  unknown: (count) => `${count} 个结果未知的 Job 仍占用其预留资源。`,
  running: (count, unknown) => `${count} 个 Job 正在排队或运行。${unknown}`,
  checkIn: (unknown) => unknown,
});
/** What the Agent list shows for an idle Agent with unfinished jobs, in
 * `language`: waiting on them, or only ones to check. */
export function waitingLabel(counts: AgentJobs | undefined, language: Language = "en") {
  if (!counts?.active) return null;
  const w = words(language);
  const running = counts.active - counts.unknown;
  const unknown = counts.unknown ? w.unknown(counts.unknown) : "";
  return running > 0
    ? { kind: "waiting" as const, label: w.waiting, detail: w.running(running, unknown) }
    : { kind: "check" as const, label: w.check, detail: w.checkIn(unknown) };
}
