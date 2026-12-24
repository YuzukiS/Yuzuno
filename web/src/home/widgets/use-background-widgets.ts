/**
 * The background widgets as Core keeps them, for Home (YN-296): read once, and
 * again only when Core says a widget changed (`workspace.changed` with scope
 * `widgets`, App.tsx bumps `revision`) or the user acted here; while the live
 * stream is down, at most once a minute. Nothing polls a source, and a
 * minute's tick only redraws the cards, so one left open sees its data go
 * stale by the same rule Core uses.
 *
 * A Core without widgets (an older release) is `unsupported`: Home shows none,
 * and nothing else on it changes. What the list names this Core reads
 * (`capabilities`, design r2 §5.5) is read with it each time, so a Core that
 * was updated meanwhile is read as it is now; one without them reads spec 1.
 */
import { useCallback, useEffect, useState } from "react";
import { readKeys, readWidgetList, WidgetsUnsupported, type BackgroundWidget, type KeySlot, type WidgetCapabilities } from "./widget-api";

export type WidgetsRead =
  | { status: "reading" }
  | { status: "unsupported" }
  | { status: "failed"; error: unknown }
  | { status: "ready"; widgets: BackgroundWidget[]; keys: KeySlot[] | null; capabilities: WidgetCapabilities | null };

const MINUTE = 60_000;

/** Now, to the minute, while a widget is on show: what stale is measured against. */
export function useMinute(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), MINUTE);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function useBackgroundWidgets(revision: number, enabled: boolean) {
  const [read, setRead] = useState<WidgetsRead>({ status: "reading" });
  const [own, setOwn] = useState(0);
  const reload = useCallback(() => setOwn((n) => n + 1), []);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    Promise.all([
      readWidgetList(controller.signal),
      // The keys say which widget was enabled with a key set again since; an unreadable list only hides that note.
      readKeys(controller.signal).catch(() => null),
    ]).then(
      ([list, keys]) => {
        if (!controller.signal.aborted) setRead({ status: "ready", widgets: list.widgets, keys, capabilities: list.capabilities });
      },
      (error) => {
        if (controller.signal.aborted) return;
        if (error instanceof WidgetsUnsupported) setRead({ status: "unsupported" });
        // A failed read keeps what was shown: the cards stay, and their data age says how old it is.
        else setRead((last) => (last.status === "ready" ? last : { status: "failed", error }));
      },
    );
    return () => controller.abort();
  }, [revision, own, enabled]);
  return { read, reload };
}
