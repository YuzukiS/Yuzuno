// Phones (T-170): the conversation's two docks, jobs and CI on the left and
// Turns on the right, take no width of their own there. Two buttons at the
// foot of the conversation, named in words (R-92: "Work" and "Turns", where
// they were a bare icon and a number), open one of them over it; the rest of
// the time the text has the whole width. phone-docks.css lays the open dock
// out as a panel above its button: the work dock's rows as they are, the
// Turn dock as a list to read by inputs or by Turns (TurnNavigator.tsx).
// Each button shows only while its dock has something to show.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { BriefcaseBusiness, History } from "lucide-react";
import { strings, useStrings } from "./i18n";
import { animates } from "./motion";
import { Tip, TipText } from "./Tip";
import "./phone-docks.css";

// The two buttons' own names (T-189). Each says its word first, so the name
// a screen reader or voice control uses starts with what the button shows.
const text = strings({
  closeWork: "Close work",
  closeTurns: "Close turns",
  workLabel: "Work",
  work: "Jobs, CI, reviews and sub-agents",
  turnsLabel: "Turns",
  reading: (turn: number, turns: number) => `reading turn ${turn} of ${turns}`,
  inputs: "Your inputs",
  readingInput: (input: number, inputs: number) => `your inputs, reading input ${input} of ${inputs}`,
  name: (label: string, detail: string) => `${label}: ${detail}`,
}, {
  closeWork: "关闭工作",
  closeTurns: "关闭回合",
  workLabel: "工作",
  work: "Job、CI、审查与子 Agent",
  turnsLabel: "回合",
  reading: (turn, turns) => `正在阅读第 ${turn} 个，共 ${turns} 个`,
  inputs: "你的输入",
  readingInput: (input, inputs) => `你的输入，正在阅读第 ${input} 条，共 ${inputs} 条`,
  name: (label, detail) => `${label}：${detail}`,
});

export type PhoneDock = "work" | "turns" | null;

/** The longer of a dock's way in (small) and out (exit-small), and a margin. */
const DOCK_MOTION_MS = 180 + 100;
/** What an open panel keeps below it in the conversation (phone-docks.css):
 * its button's strip, 62px from the foot, and a margin above. */
const PANEL_FOOT = 72;
/** The least room a panel opens into above its button: the Turns list's head
 * (59px) and two whole rows of two lines (74px each on a 320px phone) with
 * its padding, about 220px; the 240px phone-docks.css already gives a panel
 * that rises over the header. */
const SHORT_ROOM = 240;

/**
 * The dock shown and its way in or out (T-19): a panel the reader opens rises
 * from its button, one they close fades back into it, with nothing on it to
 * reach on its way (PhoneDockButtons). Any other change is at once:
 * navigating, switching docks, or the panel coming back as the on-screen
 * keyboard goes. `choose` is for the reader's own open and close; `end` for
 * the animation's end.
 */
export function usePhoneDockMotion(open: PhoneDock, setOpen: (dock: PhoneDock) => void) {
  const [moving, setMoving] = useState<{ dock: "work" | "turns"; way: "in" | "out" } | null>(null);
  const choose = useCallback((dock: PhoneDock) => {
    setOpen(dock);
    if (!animates()) setMoving(null);
    else setMoving(dock ? { dock, way: "in" } : open ? { dock: open, way: "out" } : null);
  }, [open, setOpen]);
  // A change it did not make (navigation) stops it.
  useEffect(() => {
    setMoving((was) => (was && (was.way === "in" ? was.dock === open : open === null) ? was : null));
  }, [open]);
  useEffect(() => {
    if (!moving) return;
    const timer = window.setTimeout(() => setMoving(null), DOCK_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [moving]);
  const end = useCallback(() => setMoving(null), []);
  return {
    shown: open ?? (moving?.way === "out" ? moving.dock : null),
    way: moving?.way ?? null,
    leaving: moving?.way === "out" ? moving.dock : null,
    choose,
    end,
  };
}

export function PhoneDockButtons({
  open,
  onOpen,
  leaving = null,
  turn,
  turns,
  inputs = false,
}: {
  open: PhoneDock;
  onOpen: (dock: PhoneDock) => void;
  /** The closed panel on its way out (usePhoneDockMotion). */
  leaving?: PhoneDock;
  /** The Turn being read, counted from 1, and how many there are. */
  turn: number;
  turns: number;
  /** The dock reads by inputs (T-6): `turn` and `turns` count inputs. */
  inputs?: boolean;
}) {
  const t = useStrings(text);
  const workButton = useRef<HTMLButtonElement>(null);
  const turnsButton = useRef<HTMLButtonElement>(null);
  // The panel the reader has just closed, for its button to take focus.
  const closed = useRef<PhoneDock>(null);
  // The panel just opened from the keyboard, for focus to go into it.
  const entered = useRef<PhoneDock>(null);
  const choose = (dock: "work" | "turns", event: MouseEvent) => {
    if (open === dock) return close();
    // A click from Enter or Space has no pointer press behind it (detail 0).
    entered.current = event.detail === 0 ? dock : null;
    onOpen(dock);
  };
  const close = useCallback(() => {
    closed.current = open;
    onOpen(null);
  }, [open, onOpen]);
  // Escape closes the open panel, as tapping outside it does, and only that:
  // handled here, it does not also interrupt a working Agent (App's Escape).
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open, close]);
  // Closed by the reader, a panel gives focus back to its button, unless it
  // is somewhere else by then (the composer). A panel closed by navigating
  // leaves focus to where the reader went.
  useLayoutEffect(() => {
    const dock = closed.current;
    closed.current = null;
    if (!dock || open) return;
    const at = document.activeElement;
    if (!at || at === document.body || at.closest(".work-dock, .turn-dock, .phone-dock-scrim"))
      (dock === "work" ? workButton : turnsButton).current?.focus({ preventScroll: true });
  }, [open]);
  // Opened from the keyboard, the panel takes focus where the reader is in
  // it, the row being read, or else at its first stop: it comes before its
  // button in the page, so Tab from the button would pass it by. Opened by
  // a finger, focus stays where it was.
  useLayoutEffect(() => {
    const dock = entered.current;
    entered.current = null;
    const body = workButton.current?.parentElement;
    if (!dock || dock !== open || !body) return;
    const panel = body.querySelector(`:scope > .${dock === "work" ? "work-dock" : "turn-dock"}`);
    const stop = panel?.querySelector<HTMLElement>('[aria-current="location"]')
      ?? panel?.querySelector<HTMLElement>("button:not(:disabled), a[href]");
    stop?.focus({ preventScroll: true });
  }, [open]);
  // How far beyond the conversation an open panel may go: up over its header,
  // which sits above it in the same pane, and down over the notices and the
  // composer below it. phone-docks.css takes them only when the conversation
  // is short: a panel with less than SHORT_ROOM above its button, even over
  // the header, opens below it instead, if there is more room there
  // (data-phone-dock-short; R-92: 101px on a 320x568 phone with a notice and
  // a draft). Kept after it closes, so a panel on its way out stays where it
  // was; the next one to open measures again.
  useLayoutEffect(() => {
    const body = workButton.current?.parentElement;
    if (!open || !body) return;
    const fit = () => {
      const reach = body.offsetTop;
      const pane = body.offsetParent instanceof HTMLElement ? body.offsetParent.clientHeight : 0;
      const below = Math.max(0, pane - reach - body.offsetHeight);
      body.style.setProperty("--phone-dock-reach", `${reach}px`);
      body.style.setProperty("--phone-dock-below", `${below}px`);
      const above = body.clientHeight - PANEL_FOOT + reach;
      body.toggleAttribute("data-phone-dock-short", above < SHORT_ROOM && below > above);
    };
    fit();
    // The conversation changes height under an open panel too: a notice
    // comes or goes, the window turns.
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    watch?.observe(body);
    window.addEventListener("resize", fit);
    return () => {
      watch?.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [open]);
  // On its way out the panel is still on screen but no longer there: no tap,
  // key or focus reaches it (its Back to latest takes taps of its own) and it
  // is not read out. It may be a new element after any render (another
  // Agent's dock), so this is set again each time.
  useLayoutEffect(() => {
    const body = workButton.current?.parentElement;
    if (!leaving || !body) return;
    const panels = [...body.querySelectorAll(`:scope > .${leaving === "work" ? "work-dock" : "turn-dock"}`)];
    for (const panel of panels) {
      panel.setAttribute("inert", "");
      panel.setAttribute("aria-hidden", "true");
    }
    return () => {
      for (const panel of panels) {
        panel.removeAttribute("inert");
        panel.removeAttribute("aria-hidden");
      }
    };
  });
  return (
    <>
      {open ? (
        <button
          type="button"
          className="phone-dock-scrim"
          aria-label={open === "work" ? t.closeWork : t.closeTurns}
          onClick={close}
        />
      ) : leaving && <div className="phone-dock-scrim" aria-hidden="true" inert />}
      <Tip content={<TipText title={t.work} />} describe={false}>
        <button
          ref={workButton}
          type="button"
          className="phone-dock-button phone-dock-work"
          aria-expanded={open === "work"}
          aria-label={t.name(t.workLabel, t.work)}
          onClick={(event) => choose("work", event)}
        >
          <BriefcaseBusiness size={15} aria-hidden="true" />
          <span>{t.workLabel}</span>
          <span className="phone-dock-signal" aria-hidden="true" />
        </button>
      </Tip>
      <Tip content={<TipText title={inputs ? t.inputs : t.turnsLabel} />} describe={false}>
        <button
          ref={turnsButton}
          type="button"
          className="phone-dock-button phone-dock-turns"
          aria-expanded={open === "turns"}
          aria-label={t.name(t.turnsLabel, inputs ? t.readingInput(turn, turns) : t.reading(turn, turns))}
          onClick={(event) => choose("turns", event)}
        >
          <History size={15} aria-hidden="true" />
          <span>{t.turnsLabel}</span>
        </button>
      </Tip>
    </>
  );
}
