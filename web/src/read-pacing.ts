import { HttpError } from "./api";
import { SNAPSHOT_TIMEOUT_MS, SnapshotTimeoutError } from "./snapshot-request";

/**
 * How reads slow down while Core is busy (YN-258). A read Core has started
 * runs to its end there whether or not the page still waits for it, so a
 * page that gives up and asks again at once only adds to what Core is
 * already doing. After a read that found Core busy the next one waits:
 * from Core's own `Retry-After` (1 s for a busy read), doubling up to the
 * longest a read may take (`SNAPSHOT_TIMEOUT_MS`), so a busy Core is asked
 * about once per read's own deadline. Every wait is drawn between half and
 * all of its length, so pages do not ask in step. A read that failed for
 * another reason (no network, a refused request) waits for nothing: coming
 * back online, or switching Workspace, reads at once as before.
 */
export const BUSY_FIRST_MS = 1_000;
export const BUSY_MAX_MS = SNAPSHOT_TIMEOUT_MS;

/** Whether a failed read says Core is busy or slow, rather than gone or
 * refusing: it answered 5xx or 429, or gave no answer within the page's
 * deadline. */
export function busy(error: unknown): boolean {
  if (error instanceof SnapshotTimeoutError) return true;
  if (error instanceof HttpError) return error.status >= 500 || error.status === 429;
  return false;
}

/** How long to wait before the next read after `failures` busy reads in a
 * row, the last of them `error`: never less than its `Retry-After`. */
export function busyWait(failures: number, error?: unknown, random: () => number = Math.random): number {
  const doubled = Math.min(BUSY_MAX_MS, BUSY_FIRST_MS * 2 ** Math.max(0, failures - 1));
  const drawn = doubled * (0.5 + random() / 2);
  const asked = error instanceof HttpError ? (error.retryAfterMs ?? 0) : 0;
  return Math.round(Math.max(drawn, asked));
}

/** The pace of one kind of read: when the next may start. */
export class ReadPace {
  private failures = 0;
  private notBefore = 0;

  /** A read ended: busy failures in a row lengthen the wait; anything else ends it. */
  settled(error?: unknown, now = Date.now()) {
    if (error !== undefined && busy(error)) {
      this.failures++;
      this.notBefore = now + busyWait(this.failures, error);
    } else {
      this.failures = 0;
      this.notBefore = 0;
    }
  }

  /** How long until the next read may start; 0 for now. */
  wait(now = Date.now()) {
    return Math.max(0, this.notBefore - now);
  }

  reset() {
    this.failures = 0;
    this.notBefore = 0;
  }
}
