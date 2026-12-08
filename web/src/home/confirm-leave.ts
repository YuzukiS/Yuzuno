import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { leaveOut } from "../surface";

/** How a list lets the requests the user confirmed done, or an Ask they answered (R-84 ①), leave it (useLeaveOut). */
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
  /** Whether an entry waits before it leaves (the user still writes in it, `writingIn`): asked again after each
   * commit, and as the focus moves. */
  hold?: (entry: HTMLElement) => boolean;
};

/** A field the user writes in: a text field, or a composer's editor. */
const WRITING = "textarea:not([disabled]), input[type='text']:not([disabled]), input:not([type]):not([disabled]), [contenteditable='true']";

/**
 * Whether the user is still writing in `element` (R-84 ①): the focus is in one of its text fields, or one of them
 * holds words not sent yet. Its leave waits for neither to be true; a button or an option the focus is on does not
 * hold it, the focus going on to its neighbour as it leaves.
 */
export function writingIn(element: HTMLElement): boolean {
  const active = element.ownerDocument.activeElement;
  if (active instanceof HTMLElement && element.contains(active) && active.matches(WRITING)) return true;
  return [...element.querySelectorAll<HTMLElement>(WRITING)].some((field) =>
    (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement ? field.value : written(field)).trim() !== "",
  );
}

/** What the editor draws that is not the user's words: an empty composer's placeholder, which CodeMirror hides from
 * assistive technology. A long paste folded into a chip is the user's words, and counts. */
const NOT_WORDS = ".cm-placeholder, [aria-hidden='true']";

/** The words in an editable element: its text but its placeholder. */
function written(field: HTMLElement): string {
  const walker = field.ownerDocument.createTreeWalker(field, NodeFilter.SHOW_TEXT);
  let words = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const drawn = node.parentElement?.closest(NOT_WORDS);
    if (!drawn || !field.contains(drawn)) words += node.nodeValue ?? "";
  }
  return words;
}

/**
 * Requests the user confirmed done leave their list (R-81). `leaving` names the entries the list keeps drawn in their
 * places only once Core no longer lists them, as each was: each leaves once (surface.ts `leaveOut`), what is below
 * moving up into its place, and is then given to `left`; at once under reduced motion. Where every entry it draws is
 * leaving, `whole` leaves with them. Where the focus was in what leaves, or fell to the page as its buttons were
 * disabled, it goes first to the next entry (`pick`), else the one before, else `fallback`; what leaves takes no input
 * meanwhile. Nothing waits for a time of its own: an entry leaves when Core's read no longer lists it. One Core lists
 * again while it leaves (followed up, or delivered again, from another window) is no longer `leaving`: it is shown
 * again at once, taking input, and its leave ends without `left`; so is the section when a card comes into it meanwhile.
 * An Ask the user answered (R-84 ①) leaves the same way, once nothing else holds its entry there; one the user still
 * writes in (`hold`) waits, and leaves once the focus has left its fields and they hold nothing unsent.
 */
export function useLeaveOut(leaving: readonly string[], how: LeaveOut) {
  // What each key's leave played on, to put back if its list still draws it afterwards.
  const started = useRef(new Map<string, { element: HTMLElement | null; played: Animation[]; overflow: string }>());
  const latest = useRef(how);
  latest.current = how;
  // An entry held (`hold`) is asked again as the focus moves, which draws nothing of its own.
  const waiting = useRef(false);
  const [, wake] = useState(0);
  useEffect(() => {
    const again = () => {
      if (waiting.current) wake((n) => n + 1);
    };
    document.addEventListener("focusin", again);
    document.addEventListener("focusout", again);
    return () => {
      document.removeEventListener("focusin", again);
      document.removeEventListener("focusout", again);
    };
  }, []);
  useLayoutEffect(() => {
    for (const [key, { element, played, overflow }] of started.current) {
      if (leaving.includes(key)) continue;
      started.current.delete(key);
      if (!element?.isConnected || [...started.current.values()].some((other) => other.element === element)) continue;
      for (const motion of played) motion.cancel();
      element.inert = false;
      element.style.overflow = overflow;
    }
    const { find, whole, pick, fallback, left, hold } = latest.current;
    const held = (key: string) => {
      const element = hold ? find(key) : null;
      return !!element && hold!(element);
    };
    const unstarted = leaving.filter((key) => !started.current.has(key));
    const fresh = unstarted.filter((key) => !held(key));
    waiting.current = fresh.length < unstarted.length;
    if (!fresh.length) return;
    const box = fresh.length === unstarted.length ? whole?.() ?? null : null;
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
