import { useEffect, useRef } from "react";
import { ReadPace } from "./read-pacing";
import { readSnapshot } from "./snapshot-request";

/** Refreshes coalesce behind the current request. Continuous events must not
 * invalidate every response before it can render, even on a slow connection.
 * After a read that found Core busy (read-pacing.ts), the next one waits its
 * turn there too: refreshes asked for meanwhile are one read when it ends. */
export function useSnapshot<T>(
  path: string | null,
  revision: number,
  onData: (data: T) => void,
  onError: (error: unknown) => void,
  // `more`: a read asked for meanwhile runs next.
  onSettled?: (more: boolean) => void,
  // Sent with each read; keep the same object across renders.
  headers?: HeadersInit,
) {
  const callbacks = useRef({ onData, onError, onSettled });
  callbacks.current = { onData, onError, onSettled };
  const request = useRef(() => {});
  useEffect(() => {
    if (!path) return;
    let disposed = false;
    let running = false;
    let queued = false;
    // A busy Core's wait before the next read (`pace`), while it is timed.
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const pace = new ReadPace();
    const controller = new AbortController();
    const run = async () => {
      if (disposed) return;
      if (running || waiting !== undefined) {
        queued = true;
        return;
      }
      const wait = pace.wait();
      if (wait > 0) {
        queued = true;
        waiting = setTimeout(() => {
          waiting = undefined;
          void run();
        }, wait);
        return;
      }
      running = true;
      queued = false;
      try {
        const data = await readSnapshot<T>(path, controller.signal, headers);
        pace.settled();
        if (!disposed) callbacks.current.onData(data);
      } catch (error) {
        pace.settled(error);
        if (!disposed) callbacks.current.onError(error);
      } finally {
        running = false;
        if (!disposed) {
          callbacks.current.onSettled?.(queued);
          if (queued) void run();
        }
      }
    };
    request.current = run;
    return () => {
      disposed = true;
      clearTimeout(waiting);
      controller.abort();
      if (request.current === run) request.current = () => {};
    };
  }, [path, headers]);
  useEffect(() => {
    request.current();
  }, [path, revision]);
}
