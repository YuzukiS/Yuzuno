import { api } from "./api";
import { ReadPace } from "./read-pacing";
import { SNAPSHOT_TIMEOUT_MS, SnapshotTimeoutError } from "./snapshot-request";

/**
 * One workspace-wide read that Core's events ask for again (live-ci.ts,
 * live-executors.ts, live-jobs.ts, live-waits.ts; YN-258). At most one is on
 * its way: a refresh asked for meanwhile is one more read once it ends,
 * however many came, never an abort of the one on its way (Core finishes a
 * read it started whether or not the page waits, so aborting only adds
 * another). After a read that found Core busy the next one waits
 * (read-pacing.ts). Another Workspace, or `clear`, drops what is on its way
 * at once and reads anew without waiting.
 */
export interface LiveRead {
  /** Read for `workspaceId`: now, or once the read on its way (or a busy Core's wait) ends. */
  refresh(workspaceId: string): void;
  /** Drop what is on its way and anything asked for: no Workspace. */
  clear(): void;
  /** The Workspace read for; empty when cleared (or read for none yet). */
  workspace(): string;
}

export function liveRead<T>(
  path: string,
  /** What a read answered, for the Workspace it was read for; a throw counts as a failed read. */
  take: (value: T, workspaceId: string) => void,
  failed: (error: unknown, workspaceId: string) => void,
): LiveRead {
  let workspace = "";
  let active = false;
  let generation = 0;
  let running = false;
  let again = false;
  let controller: AbortController | null = null;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const pace = new ReadPace();
  const run = () => {
    if (!active) return;
    if (running || waiting !== undefined) {
      again = true;
      return;
    }
    const wait = pace.wait();
    if (wait > 0) {
      again = true;
      waiting = setTimeout(() => {
        waiting = undefined;
        run();
      }, wait);
      return;
    }
    running = true;
    again = false;
    const mine = generation;
    const id = workspace;
    const current = new AbortController();
    controller = current;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      current.abort();
    }, SNAPSHOT_TIMEOUT_MS);
    void api<T>(path, { signal: current.signal })
      .then(
        (value) => {
          if (mine !== generation) return;
          try {
            take(value, id);
            pace.settled();
          } catch (error) {
            pace.settled(error);
            failed(error, id);
          }
        },
        (error: unknown) => {
          if (mine !== generation) return;
          const reason = timedOut ? new SnapshotTimeoutError() : error;
          pace.settled(reason);
          failed(reason, id);
        },
      )
      .finally(() => {
        clearTimeout(timer);
        if (mine !== generation) return;
        running = false;
        controller = null;
        if (again) run();
      });
  };
  const clear = () => {
    generation++;
    controller?.abort();
    controller = null;
    clearTimeout(waiting);
    waiting = undefined;
    running = false;
    again = false;
    pace.reset();
    workspace = "";
    active = false;
  };
  return {
    refresh(workspaceId) {
      if (!active || workspaceId !== workspace) {
        clear();
        workspace = workspaceId;
        active = true;
      }
      run();
    },
    clear,
    workspace: () => workspace,
  };
}
