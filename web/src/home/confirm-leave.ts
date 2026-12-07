import { useLayoutEffect, useRef } from "react";
import { leaveOut } from "../surface";

/** How a list lets the requests the user confirmed done leave it (useLeaveOut). */
export type LeaveOut = {
  /** The entry drawn for `key`. */
  find: (key: string) => HTMLElement | null;
  /** The box that goes with them when every entry the list draws is leaving (Needs you's section), else none. */
  whole?: () => HTMLElement | null;
  /** Where the focus goes in a neighbouring entry, if anywhere. */
  pick: (neighbour: HTMLElement) => HTMLElement | null;
  /** Where it goes with no neighbour to take it. */
  fallback: () => HTMLElement | null;
  /** They have left: their list stops drawing them. */
  left: (keys: readonly string[]) => void;
};

/**
 * Requests the user confirmed done leave their list (R-81). `leaving` names the entries the list keeps drawn in their
 * places only once Core no longer lists them, as each was: each leaves once (surface.ts `leaveOut`), what is below
 * moving up into its place, and is then given to `left`; at once under reduced motion. Where every entry it draws is
 * leaving, `whole` leaves with them. Where the focus was in what leaves, or fell to the page as its buttons were
 * disabled, it goes first to the next entry (`pick`), else the one before, else `fallback`; what leaves takes no input
 * meanwhile. Nothing waits for a time of its own: an entry leaves when Core's read no longer lists it. One Core lists
 * again while it leaves (followed up, or delivered again, from another window) is no longer `leaving`: it is shown
 * again at once, taking input, and its leave ends without `left`; so is the section when a card comes into it meanwhile.
 */
export function useLeaveOut(leaving: readonly string[], how: LeaveOut) {
  // What each key's leave played on, to put back if its list still draws it afterwards.
  const started = useRef(new Map<string, { element: HTMLElement | null; played: Animation[]; overflow: string }>());
  const latest = useRef(how);
  latest.current = how;
  useLayoutEffect(() => {
    for (const [key, { element, played, overflow }] of started.current) {
      if (leaving.includes(key)) continue;
      started.current.delete(key);
      if (!element?.isConnected || [...started.current.values()].some((other) => other.element === element)) continue;
      for (const motion of played) motion.cancel();
      element.inert = false;
      element.style.overflow = overflow;
    }
    const fresh = leaving.filter((key) => !started.current.has(key));
    if (!fresh.length) return;
    const { find, whole, pick, fallback, left } = latest.current;
    const box = whole?.() ?? null;
    const goes: [HTMLElement | null, string[]][] = box ? [[box, fresh]] : fresh.map((key) => [find(key), [key]]);
    for (const [element, keys] of goes) {
      if (!element) {
        for (const key of keys) started.current.set(key, { element, played: [], overflow: "" });
        left(keys);
        continue;
      }
      handOff(element, pick, fallback);
      const overflow = element.style.overflow;
      element.inert = true;
      const played = leaveOut(element);
      const record = { element, played, overflow };
      for (const key of keys) started.current.set(key, record);
      // Only those still leaving by this leave: one shown again meanwhile is its list's again.
      const done = () => {
        const still = keys.filter((key) => started.current.get(key) === record);
        if (still.length) left(still);
      };
      if (!played.length) done();
      else void Promise.all(played.map((motion) => motion.finished)).then(done, done);
    }
    // Run after each commit: `leaving` is read as it is then.
  });
}

/** The focus out of `element` before it leaves, where it was in it or fell to the page. */
function handOff(element: HTMLElement, pick: LeaveOut["pick"], fallback: LeaveOut["fallback"]) {
  const active = element.ownerDocument.activeElement;
  if (active && active !== element.ownerDocument.body && !element.contains(active)) return;
  const near = (from: Element | null, step: (el: Element) => Element | null) => {
    for (let el = from; el; el = step(el)) if (el instanceof HTMLElement && !el.inert) {
      const to = pick(el);
      if (to) return to;
    }
    return null;
  };
  const to = near(element.nextElementSibling, (el) => el.nextElementSibling) ?? near(element.previousElementSibling, (el) => el.previousElementSibling) ?? fallback();
  to?.focus({ preventScroll: true });
}
