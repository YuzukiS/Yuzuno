import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { animates } from "../motion";
import { holdAnchor, letGoAnchor } from "../surface";

/** A motion token such as `--motion-small`, in milliseconds (as surface.ts reads them). */
function token(name: string): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const ms = value.endsWith("ms") ? parseFloat(value) : value.endsWith("s") ? parseFloat(value) * 1000 : NaN;
  return Number.isFinite(ms) ? ms : 0;
}
const curve = (name: string, fallback: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

/** The id of a fold's own animation, by which a landing finds it to move with it (foldOf). */
const FOLD = "disclosure-fold";

const px = (value: string) => Number.parseFloat(value) || 0;

/** Each fold's element, its own bottom margin, and the margins it goes from and to. */
const folds = new WeakMap<Animation, { element: HTMLElement; margin: number; first: number; last: number }>();

/**
 * Shows or hides the part of `element` below the rest of it (R-126 M-01–M-03), `hidden` px of it: its bottom margin
 * goes from minus that part to its own, so what follows moves with it, while a clip of its own shows it from the top.
 * Nothing in it is laid out anew meanwhile, so what is measured in it as it opens (where a conversation lands) is
 * where it will be, and a box in it that scrolls keeps its height. Opening over --motion-small on the standard curve;
 * closing over --motion-exit-small on the exit curve, holding its end until let go. `from`, the px of that part still
 * hidden, when a fold turned back takes over from where the other was. Under reduced motion, or without the Web
 * Animations API, nothing plays.
 */
function fold(element: HTMLElement, hidden: number, opening: boolean, from?: number): Animation | null {
  if (!animates() || hidden < 1) return null;
  const ms = token(opening ? "--motion-small" : "--motion-exit-small");
  if (!ms) return null;
  const margin = px(getComputedStyle(element).marginBottom);
  const at = (part: number): Keyframe => ({ marginBottom: `${margin - part}px`, clipPath: `inset(-8px -8px ${part}px -8px)` });
  const start = Math.max(0, Math.min(hidden, from ?? (opening ? hidden : 0)));
  const end = opening ? 0 : hidden;
  // A fold turned back goes only the rest of the way, in its share of the time.
  const share = Math.abs(end - start) / hidden;
  if (share * ms < 1) return null;
  const played = element.animate([at(start), at(end)], {
    duration: ms * share,
    easing: opening ? curve("--ease-standard", "ease") : curve("--ease-exit", "ease-in"),
    fill: opening ? "none" : "forwards",
  });
  played.id = FOLD;
  folds.set(played, { element, margin, first: margin - start, last: margin - end });
  // Home's scroll is not anchored meanwhile: what the fold moves would have moved it (a jump landing as it opens).
  const view = element.closest<HTMLElement>(".home-view");
  if (view) {
    holdAnchor(view);
    let held = true;
    const done = () => {
      if (!held) return;
      held = false;
      letGoAnchor(view);
    };
    played.addEventListener("finish", done);
    played.addEventListener("cancel", done);
  }
  return played;
}

/** The part of its element a fold under way hides now, in px. */
function hiddenBy(played: Animation): number | undefined {
  const fold = folds.get(played);
  return fold ? Math.max(0, fold.margin - px(getComputedStyle(fold.element).marginBottom)) : undefined;
}

/** The fold under way on `element`, if one is (a landing moves with it). */
export function foldOf(element: HTMLElement | null): Animation | null {
  return element?.getAnimations?.().find((one) => one.id === FOLD && one.playState === "running") ?? null;
}

/** How far a fold under way has come, from 0 to 1, by where its element is now: its own curve, as drawn. */
export function foldProgress(played: Animation): number {
  const fold = folds.get(played);
  if (!fold || played.playState !== "running" || fold.first === fold.last) return 1;
  return Math.max(0, Math.min(1, (px(getComputedStyle(fold.element).marginBottom) - fold.first) / (fold.last - fold.first)));
}

/** The room each Home view keeps below its end, and what lets it go. */
const rooms = new WeakMap<HTMLElement, { px: number; top: number; scrolled: () => void }>();

/**
 * Something in Home's scroll is about to lose `lost` px of its height (R-126 M-02: a conversation closing near the end
 * of the page). Where the view could then no longer scroll as far as it is, it would scroll back by the difference and
 * move everything on screen; the room that takes is kept below the end instead (--home-room, home.css), so what is
 * above the change stays where it is. It goes as the view scrolls back up through it, never all at once.
 */
export function keepPlace(element: HTMLElement, lost: number) {
  const view = element.closest<HTMLElement>(".home-view");
  if (!view || lost < 1) return;
  const need = view.scrollTop - (view.scrollHeight - view.clientHeight - lost);
  if (need < 1) return;
  const room = rooms.get(view);
  if (room) {
    room.px += need;
    room.top = view.scrollTop;
  } else {
    const scrolled = () => {
      const held = rooms.get(view);
      if (!held) return;
      const up = held.top - view.scrollTop;
      held.top = view.scrollTop;
      if (up <= 0) return;
      held.px = Math.max(0, held.px - up);
      if (held.px >= 1) {
        view.style.setProperty("--home-room", `${held.px}px`);
        return;
      }
      rooms.delete(view);
      view.style.removeProperty("--home-room");
      view.removeEventListener("scroll", held.scrolled);
    };
    rooms.set(view, { px: need, top: view.scrollTop, scrolled });
    view.addEventListener("scroll", scrolled, { passive: true });
  }
  view.style.setProperty("--home-room", `${rooms.get(view)!.px}px`);
}

/**
 * A disclosure's body that is drawn only while it is open (R-126 M-01, M-02), the last thing in a box that clips it:
 * drawn at once as `open` turns on and opening then (fold); as it turns off, still drawn, `closing`, while it closes,
 * then gone. What is above it stays where it was as it closes: only what follows moves. Turned back while it moves, it
 * goes back from where it is. Only a change moves: drawn open at first, it is just there. Under reduced motion, or
 * without the Web Animations API, it is there and gone at once.
 */
export function useBodyFold(open: boolean, body: RefObject<HTMLElement | null>): { drawn: boolean; closing: boolean } {
  const [closing, setClosing] = useState(false);
  const [was, setWas] = useState(open);
  if (was !== open) {
    setWas(open);
    // Drawn for one more commit even without motion, never painted: what it took is measured before it goes.
    setClosing(!open);
  }
  const played = useRef<Animation | null>(null);
  const drawnOpen = useRef(open);
  useLayoutEffect(() => {
    if (drawnOpen.current === open) return;
    drawnOpen.current = open;
    const element = body.current;
    const before = played.current;
    played.current = null;
    // Only a fold still under way hands on where it is; one that ended (a close, its body gone since) does not.
    const from = before?.playState === "running" ? hiddenBy(before) : undefined;
    before?.cancel();
    if (!element) {
      if (!open) setClosing(false);
      return;
    }
    const height = element.getBoundingClientRect().height;
    if (!open) keepPlace(element, height - (from ?? 0));
    const now = fold(element, height, open, from);
    played.current = now;
    if (open) return;
    if (!now) {
      setClosing(false);
      return;
    }
    void now.finished.then(
      () => {
        if (played.current === now) setClosing(false);
      },
      () => {},
    );
    // `body` is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return { drawn: open || closing, closing };
}

/**
 * `<details>` under `root` matching `selector` (root itself among them) open and close by their summary as a fold
 * (R-126 M-03): opened first, then the part under the summary shown; that part hidden first, then closed. Only the
 * user's own press on the summary moves one: one opened by find-in-page or a jump to what it holds is open at once.
 * `onOpen`, for one whose part under its summary the page draws only while it is open (Other): asked to open it, and
 * drawn at once, before it is measured; asked to close it once it has closed. Under reduced motion, or without the
 * Web Animations API, a press toggles it at once, one with `onOpen` opening with that part drawn in the same frame.
 */
export function useDetailsFolds(root: RefObject<HTMLElement | null>, selector: string, onOpen?: (details: HTMLDetailsElement, open: boolean) => void) {
  const latest = useRef(onOpen);
  latest.current = onOpen;
  useEffect(() => {
    const playing = new WeakMap<HTMLDetailsElement, { played: Animation; opening: boolean }>();
    const set = (details: HTMLDetailsElement, open: boolean) => {
      const asked = latest.current;
      if (asked) flushSync(() => asked(details, open));
      details.open = open;
    };
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const at = event.target instanceof Element ? event.target : null;
      const summary = at?.closest("summary");
      const details = summary?.parentElement;
      // On the document, for a root drawn only once the page is read.
      const box = root.current;
      if (!box || !summary || !(details instanceof HTMLDetailsElement) || !details.matches(selector) || !box.contains(details)) return;
      if (details.querySelector(":scope > summary") !== summary) return;
      // A control of its own in the summary keeps its press.
      const control = at?.closest("a[href], button, input, select, textarea, label");
      if (control && summary.contains(control)) return;
      // The summary and what is above it stay; the rest is the part that folds.
      const style = getComputedStyle(details);
      const kept = () => summary.getBoundingClientRect().bottom - details.getBoundingClientRect().top + px(style.paddingBottom) + px(style.borderBottomWidth);
      if (!animates()) {
        // It toggles at once. One whose body is drawn only while it is open opens with its body in that same frame,
        // never empty for the frame its toggle event comes after; one closing near the end of the page still leaves
        // what is above it in place.
        if (details.open) keepPlace(details, details.getBoundingClientRect().height - kept());
        else if (latest.current) {
          event.preventDefault();
          set(details, true);
        }
        return;
      }
      event.preventDefault();
      const before = playing.get(details);
      playing.delete(details);
      const opening = before ? !before.opening : !details.open;
      const from = before?.played.playState === "running" ? hiddenBy(before.played) : undefined;
      before?.played.cancel();
      if (opening && !details.open) set(details, true);
      const hidden = details.getBoundingClientRect().height - kept();
      if (!opening) keepPlace(details, hidden - (from ?? 0));
      const played = fold(details, hidden, opening, from);
      if (!played) {
        if (!opening) set(details, false);
        return;
      }
      const record = { played, opening };
      playing.set(details, record);
      void played.finished.then(
        () => {
          if (playing.get(details) !== record) return;
          playing.delete(details);
          if (!opening) {
            // Closed before its end is let go, in the same frame: nothing shows in between.
            set(details, false);
            played.cancel();
          }
        },
        () => {},
      );
    };
    document.addEventListener("click", click);
    return () => document.removeEventListener("click", click);
    // `root` is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selector]);
}

const edges = new WeakMap<HTMLElement, Animation>();

/**
 * A box whose content just changed moves its edge from `from` px, its height as drawn before, to its own (R-126 M-07:
 * the dock as a follow-up's strip comes and goes): over --motion-small for what comes in, --motion-exit-small for what
 * goes, its content packed to its end meanwhile, so its last part (the field) stays where it is and what is new shows
 * from its top, clipped there. A change while one plays goes on from where it was. Under reduced motion, or without
 * the Web Animations API, nothing plays.
 */
export function resizeEdge(element: HTMLElement, from: number, entering: boolean): Animation | null {
  edges.get(element)?.cancel();
  if (!animates()) return null;
  const to = element.getBoundingClientRect().height;
  const ms = token(entering ? "--motion-small" : "--motion-exit-small");
  if (Math.abs(to - from) < 1 || !ms) return null;
  const was = { clipPath: element.style.clipPath, alignContent: element.style.alignContent };
  element.style.clipPath = "inset(0 -64px -64px -64px)";
  element.style.alignContent = "end";
  const played = element.animate([{ height: `${from}px` }, { height: `${to}px` }], {
    duration: ms,
    easing: entering ? curve("--ease-standard", "ease") : curve("--ease-exit", "ease-in"),
  });
  edges.set(element, played);
  const done = () => {
    if (edges.get(element) !== played) return;
    edges.delete(element);
    element.style.clipPath = was.clipPath;
    element.style.alignContent = was.alignContent;
  };
  played.addEventListener("finish", done);
  played.addEventListener("cancel", done);
  return played;
}

/**
 * Something drawn while `open`, that plays its own way out in CSS before it goes (R-126 M-08: a popup): `drawn` at once
 * as `open` turns on; as it turns off, still drawn, `leaving`, for the `exit` token's time, then gone. Opened again
 * meanwhile, it is simply open. Under reduced motion, or without the Web Animations API, gone at once.
 */
export function usePresence(open: boolean, exit = "--motion-exit-small"): { drawn: boolean; leaving: boolean } {
  const [leaving, setLeaving] = useState(false);
  const [was, setWas] = useState(open);
  if (was !== open) {
    setWas(open);
    setLeaving(!open && animates() && token(exit) > 0);
  }
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(false), token(exit));
    return () => clearTimeout(timer);
  }, [leaving, exit]);
  return { drawn: open || leaving, leaving };
}

/**
 * A row the user took out of its list goes (R-126 M-09): it fades out over --motion-exit-small on the exit curve, then
 * its box closes over --motion-small, so what is below moves up into its place after it has gone from sight, the
 * list's box with it. It closes on the exit curve too, which never moves faster than 1.7 times its even pace: the
 * standard curve's start (4 times) moved what is below a row 40 px in a frame. To `keep` px, where what takes its place
 * needs that much (the words that say its list is empty). Both hold their end till the list draws it no more; it is
 * clipped meanwhile. The promise settles once it has closed: at once under reduced motion, or without the Web
 * Animations API.
 */
export function leaveRow(row: HTMLElement, keep = 0): { played: Animation[]; closed: Promise<void> } {
  const fade = token("--motion-exit-small");
  const close = token("--motion-small");
  if (!animates() || !fade || !close) return { played: [], closed: Promise.resolve() };
  const style = getComputedStyle(row);
  const open: Keyframe = {
    height: `${row.getBoundingClientRect().height}px`, minHeight: "0px", paddingTop: style.paddingTop, paddingBottom: style.paddingBottom,
    borderTopWidth: style.borderTopWidth, borderBottomWidth: style.borderBottomWidth, marginTop: style.marginTop, marginBottom: style.marginBottom,
  };
  const shut: Keyframe = {
    height: `${Math.max(0, keep)}px`, minHeight: "0px", paddingTop: "0px", paddingBottom: "0px", borderTopWidth: "0px", borderBottomWidth: "0px", marginTop: "0px", marginBottom: "0px",
  };
  const overflow = row.style.overflow;
  row.style.overflow = "hidden";
  const played = [
    row.animate([{ opacity: 1 }, { opacity: 0 }], { duration: fade, easing: curve("--ease-exit", "ease-in"), fill: "forwards" }),
    row.animate([open, shut], { duration: close, delay: fade, easing: curve("--ease-exit", "ease-in"), fill: "forwards" }),
  ];
  for (const one of played) one.addEventListener("cancel", () => {
    row.style.overflow = overflow;
  });
  return { played, closed: Promise.all(played.map((one) => one.finished)).then(() => {}, () => {}) };
}
