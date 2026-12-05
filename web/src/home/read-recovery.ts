import { HttpError } from "../api";
import { SnapshotTimeoutError } from "../snapshot-request";

/** A failed GET with a lost connection, deadline or temporary server response. Body reads can reject
 * with TypeError after fetch has already resolved. Cancellation and invalid JSON are final for this read. */
export const transientReadError = (error: unknown) =>
  error instanceof TypeError || error instanceof SnapshotTimeoutError ||
  (error instanceof HttpError && (error.status === 408 || error.status === 429 || error.status >= 500));

const RECOVER = "yuzuno:home-read-recovery";
let version = 0;
let last: Event | null = null;
export const homeRecoveryVersion = () => version;

/** A heartbeat, a reopened stream, or a previously unavailable Home snapshot now answering. */
export function signalHomeRecovery() {
  window.dispatchEvent(new Event(RECOVER));
}

/** The caller checks that its GET is still wanted and spends its own single retry. */
export function onHomeRecovery(retry: () => void) {
  let deferred: Event | null = null;
  const recover = (event: Event) => {
    if (navigator.onLine === false) return;
    if (document.visibilityState === "hidden") {
      deferred = event;
      return;
    }
    deferred = null;
    if (last !== event) {
      version++;
      last = event;
    }
    retry();
  };
  const visible = () => { if (deferred) recover(deferred); };
  window.addEventListener("online", recover);
  window.addEventListener(RECOVER, recover);
  document.addEventListener("visibilitychange", visible);
  return () => {
    window.removeEventListener("online", recover);
    window.removeEventListener(RECOVER, recover);
    document.removeEventListener("visibilitychange", visible);
  };
}
