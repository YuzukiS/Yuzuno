import { MessageContent } from "./MessageContent";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { ArrowDownToLine, History } from "lucide-react";
import { nativeTurnLabel } from "./components";
import { userRequests } from "./CurrentTurnPrompt";
import { isCompacting } from "./conversation-blocks";
import type { NativeTurn } from "./types";
import type { InputDock, ReadBy } from "./input-dock";
import { useAppearance } from "./appearance";
import { strings, useLanguage } from "./i18n";
import { TIP_DELAY_MS, Tip, TipText, focusByKeyboard } from "./Tip";
import { turnWords } from "./turn-text";
import "./turn-dock.css";
import "./input-dock.css";

/** By default this many Turns show their number; the rest of the nearby
 * Turns are short rounded bars, up to BARS on each side, shorter and fainter
 * with distance. Settings changes both (Appearance, Turn dock). */
const NUMBERS = 5;
const BARS = 5;
/** Wheel travel that moves the dock's window by one Turn. */
const WHEEL_STEP = 60;
/** Row heights, here so the glide below can place rows without measuring. */
const NUMBER_ROW = 32;
const BAR_ROW = 11;
/** Distance within which the pointer magnifies rows, strongest at its tip. */
const LENS = 64;
/** The rows' glide: --motion-medium with --ease-standard (styles.css). */
const GLIDE = { duration: 240, easing: "cubic-bezier(.2, .8, .2, 1)" };

const still = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** How far a row is currently shifted by a running glide. */
function glideOffset(row: HTMLElement) {
  const value = getComputedStyle(row).translate;
  return value && value !== "none" ? parseFloat(value.split(" ")[1] ?? "0") || 0 : 0;
}

// The dock's own words (T-189); a status it doesn't know as the turn has it.
const text = strings({
  compacting: "Compacting",
  working: "Working",
  ended: { completed: "Completed", interrupted: "Interrupted", failed: "Failed" } as Record<string, string>,
  label: (loaded: boolean): string => (loaded ? "Loaded turn" : "Turn"),
  nav: (loaded: boolean): string => (loaded ? "Loaded conversation turns" : "Conversation turns"),
  heading: (loaded: boolean): string => (loaded ? "Loaded turns" : "Turns"),
  reading: (loaded: boolean, at: number, of: number) => `Reading ${loaded ? "loaded turn" : "turn"} ${at} of ${of}`,
  latestTitle: "Back to latest",
  latestLabel: "Back to the latest turn",
  collaboration: "Workspace collaboration",
  noMessage: "No user message",
  // Reading by your inputs (T-6).
  input: "Input",
  inputsNav: "Your inputs",
  readingInput: (at: number, of: number) => `Reading input ${at} of ${of}`,
  unconfirmed: "Earlier input · source not recorded",
  readBy: "Read by",
  byInputs: "Inputs",
  byTurns: "Turns",
  earlierInputs: "Load earlier inputs",
  inTurn: (turn: number) => `Turn ${turn}`,
  readingNow: "reading",
  // The position's way into the whole index in the rail (R-92).
  indexTitle: "Where you are reading",
  indexOpen: "Open the list",
  indexClose: "Close the list",
}, {
  compacting: "正在压缩",
  working: "工作中",
  ended: { completed: "已完成", interrupted: "已中断", failed: "失败" },
  label: (loaded) => (loaded ? "已载入的 Turn" : "Turn"),
  nav: (loaded) => (loaded ? "已载入的会话 Turn" : "会话 Turn"),
  heading: (loaded) => (loaded ? "已载入的 Turn" : "Turn"),
  reading: (loaded, at, of) => `正在阅读第 ${at} 个${loaded ? "已载入的 " : ""}Turn，共 ${of} 个`,
  latestTitle: "回到最新",
  latestLabel: "回到最新的 Turn",
  collaboration: "工作区协作",
  noMessage: "没有用户消息",
  input: "输入",
  inputsNav: "你的输入",
  readingInput: (at, of) => `正在阅读第 ${at} 条输入，共 ${of} 条`,
  unconfirmed: "较早的输入 · 来源未记录",
  readBy: "阅读方式",
  byInputs: "输入",
  byTurns: "Turn",
  earlierInputs: "载入更早的输入",
  inTurn: (turn) => `Turn ${turn}`,
  readingNow: "正在阅读",
  indexTitle: "阅读位置",
  indexOpen: "打开列表",
  indexClose: "关闭列表",
});
type DockWords = ReturnType<typeof text>;

function turnStatus(turn: NativeTurn, t: DockWords) {
  if (isCompacting(turn)) return t.compacting;
  if (/inProgress|running/.test(turn.status)) return t.working;
  return t.ended[turn.status] || turn.status;
}

function readingIndex(starts: number[], position: number) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle] <= position) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The Turns on show around `center`: numbered ones, then bars by distance. */
export function dockWindow(
  count: number,
  center: number,
  numbered = NUMBERS,
  bars = BARS,
) {
  const numbers = Math.min(numbered, count);
  const start = Math.max(
    0,
    Math.min(count - numbers, center - Math.floor(numbers / 2)),
  );
  const end = start + numbers;
  const shown: { index: number; distance: number }[] = [];
  for (let index = Math.max(0, start - bars); index < Math.min(count, end + bars); index++)
    shown.push({
      index,
      distance: index < start ? start - index : index >= end ? index - end + 1 : 0,
    });
  return shown;
}

export function TurnNavigator({
  turns,
  scrollRef,
  onNavigate,
  onInteractionChange,
  atLatest = true,
  onLatest,
  loadedNumbering = false,
  readingTurnId,
  touch = false,
  panelOpen = false,
  fullIndex,
  by,
  inputs,
}: {
  /** Turns, or in `inputs` the person's inputs as entries (input-dock.ts). */
  turns: NativeTurn[];
  /** Logical turn selected by the virtual conversation's position model. */
  readingTurnId?: string;
  loadedNumbering?: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  onNavigate: (turnId: string) => void;
  onInteractionChange: (engaged: boolean) => void;
  /** Whether the conversation already shows its latest content. */
  atLatest?: boolean;
  /** Back to the latest content, as the conversation's own button does. */
  onLatest?: () => void;
  /**
   * A phone (PhoneDocks.tsx): the dock is a panel of rows to read and press,
   * newest first, by inputs or by Turns (R-92), rather than a scale.
   */
  touch?: boolean;
  /** On a phone, whether its panel is on screen: only then are its rows drawn. */
  panelOpen?: boolean;
  /**
   * The way into the whole Turn index in the rail, from the dock's position
   * (R-92). Where a finger reads the dock as a scale this is the one part of
   * it besides its switch that takes a press.
   */
  fullIndex?: { open: boolean; onOpen: () => void };
  /** How the conversation is read, and the switch between the two (T-6). */
  by?: { value: ReadBy; onChange: (value: ReadBy) => void };
  /** Reading by inputs: where the entries are in all of them, and earlier ones. */
  inputs?: InputDock;
}) {
  const [reading, setReading] = useState(turns.at(-1)?.id);
  // Where the reader moved the dock's window by wheel or keyboard; null
  // follows the conversation's reading position.
  const [browse, setBrowse] = useState<number | null>(null);
  const [dialogTurn, setDialogTurn] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  // The first preview waits for the pointer to rest, as any tip does
  // (Tip.tsx); while one shows, the next Turn's follows at once.
  const rest = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(rest.current), []);
  const [focused, setFocused] = useState<number | null>(null);
  // Whether the keyboard moved focus to the focused Turn: only then does
  // focus preview it, as any tip (Tip.tsx). A press or a tap focuses a Turn
  // on its way to reading it, and previews nothing.
  const [focusPreview, setFocusPreview] = useState(false);
  const [previewTop, setPreviewTop] = useState(8);
  const [engaged, setEngaged] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const pointerInside = useRef(false);
  const focusInside = useRef(false);
  const engagedRef = useRef(false);
  const wheel = useRef(0);
  const focusAfterRender = useRef<number | null>(null);
  const tooltipId = useId();
  const turnKey = JSON.stringify(turns.map((turn) => turn.id));
  // Until the scroll position says otherwise, the reader is at the end: a
  // conversation opens at its latest Turn.
  const found = turns.findIndex((turn) => turn.id === (readingTurnId ?? reading));
  const index = found >= 0 ? found : Math.max(0, turns.length - 1);
  const center = Math.max(0, Math.min(turns.length - 1, browse ?? index));
  const { turnDock } = useAppearance();
  const shown = dockWindow(turns.length, center, turnDock.numbers, turnDock.bars);
  // Where each shown Turn's row sits, from the list's middle (the dock stays
  // vertically centred), and whether it is a number or a bar.
  const layout = useMemo(() => {
    const rows = shown.map(({ index, distance }) => ({
      id: turns[index]?.id,
      kind: distance ? "bar" : "number",
      height: distance ? BAR_ROW : NUMBER_ROW,
    }));
    let y = -rows.reduce((sum, row) => sum + row.height, 0) / 2;
    const places = new Map<string, { y: number; kind: string }>();
    for (const row of rows) {
      places.set(row.id, { y: y + row.height / 2, kind: row.kind });
      y += row.height;
    }
    return places;
  }, [turnKey, center, turnDock.numbers, turnDock.bars]);
  const placed = useRef(layout);
  const lensFrame = useRef(0);
  const highlighted = dialogTurn ?? hover ?? (focusPreview ? focused : null);
  const previewTurn = highlighted === null ? undefined : turns[highlighted];
  const previewMessage = previewTurn && userRequests(previewTurn)[0];

  function engage() {
    const next = pointerInside.current || focusInside.current;
    if (next !== engagedRef.current) {
      engagedRef.current = next;
      setEngaged(next);
      onInteractionChange(next);
    }
    // Let go of the dock: its window returns to the reading position.
    if (!next) setBrowse(null);
  }
  useEffect(
    () => () => {
      onInteractionChange(false);
    },
    [onInteractionChange],
  );

  // When the window moves, rows that stay glide from where they were, a bar
  // grows into a number (or settles back into a bar), and new rows fade in.
  // A glide interrupted by the next step continues from where it had got to.
  useLayoutEffect(() => {
    const before = placed.current;
    placed.current = layout;
    const rows = list.current?.children;
    if (!rows || before === layout || still()) return;
    for (const row of Array.from(rows) as HTMLElement[]) {
      if (typeof row.animate !== "function") return;
      const id = row.dataset.dockTurn!;
      const now = layout.get(id);
      const was = before.get(id);
      if (!now) continue;
      if (!was) {
        row.animate(
          [
            { opacity: 0, scale: "0.5" },
            { opacity: 1, scale: "1" },
          ],
          GLIDE,
        );
        continue;
      }
      let from = was.y - now.y;
      const running = row.getAnimations().find((a) => a.id === "dock-glide");
      if (running) {
        from += glideOffset(row);
        running.cancel();
      }
      if (Math.abs(from) > 0.5)
        row.animate([{ translate: `0 ${from}px` }, { translate: "0 0" }], GLIDE).id =
          "dock-glide";
      if (was.kind !== now.kind)
        row
          .querySelector<HTMLElement>(".turn-dock-chip, .turn-dock-bar")
          ?.animate(
            now.kind === "number"
              ? [
                  { opacity: 0, scale: "0.3" },
                  { opacity: 1, scale: "1" },
                ]
              : [{ scale: "1.8 1" }, { scale: "1" }],
            GLIDE,
          );
    }
  }, [layout]);

  /** Magnify the rows near the pointer, most at its tip (null: rest). */
  function lens(clientY: number | null) {
    cancelAnimationFrame(lensFrame.current);
    lensFrame.current = requestAnimationFrame(() => {
      for (const row of Array.from(list.current?.children ?? []) as HTMLElement[]) {
        let lift = 0;
        if (clientY !== null) {
          const box = row.getBoundingClientRect();
          const distance = Math.abs(clientY - (box.top + box.height / 2));
          if (distance < LENS) lift = (1 + Math.cos((Math.PI * distance) / LENS)) / 2;
        }
        row.style.setProperty("--lift", lift.toFixed(3));
      }
    });
  }
  useEffect(() => () => cancelAnimationFrame(lensFrame.current), []);

  // Cache positions when message layout changes; scrolling only does a binary
  // search. Following the reading marker never scrolls the conversation.
  useLayoutEffect(() => {
    if (readingTurnId !== undefined) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    let starts: number[] = [];
    let ids: string[] = [];
    let frame = 0;
    const update = () => {
      if (!starts.length || !scroller.clientHeight) return;
      const bottom =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 8;
      const position = scroller.scrollTop + 32;
      setReading(
        ids[bottom ? starts.length - 1 : readingIndex(starts, position)],
      );
    };
    const measure = () => {
      const top = scroller.getBoundingClientRect().top;
      const nodes = Array.from(
        scroller.querySelectorAll<HTMLElement>(".turn[data-turn-id]"),
      );
      starts = nodes.map(
        (node) => node.getBoundingClientRect().top - top + scroller.scrollTop,
      );
      ids = nodes.map((node) => node.dataset.turnId!);
      update();
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    measure();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(scroller);
    const inner = scroller.querySelector(".conversation-inner");
    if (inner) observer?.observe(inner);
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
    };
  }, [scrollRef, turnKey, readingTurnId]);

  function stop(turnIndex: number) {
    return list.current?.querySelector<HTMLButtonElement>(
      `[data-turn-index="${turnIndex}"]`,
    );
  }
  function positionPreview(turnIndex: number) {
    const row = stop(turnIndex);
    const root = nav.current;
    if (row && root)
      setPreviewTop(
        Math.max(
          8,
          Math.min(
            row.getBoundingClientRect().top -
              root.getBoundingClientRect().top -
              25,
            root.clientHeight - 180,
          ),
        ),
      );
  }
  // A Turn reached by keyboard may only now be on show; focus it once drawn.
  useLayoutEffect(() => {
    const target = focusAfterRender.current;
    if (target === null) return;
    focusAfterRender.current = null;
    stop(target)?.focus({ preventScroll: true });
    positionPreview(target);
  });

  // A phone's panel opens at the row being read, once: a render while it
  // is open (a reply streaming in) leaves the list where the reader put it.
  const readingRow = useRef<HTMLLIElement | null>(null);
  useLayoutEffect(() => {
    if (touch && panelOpen) readingRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [touch, panelOpen]);

  const language = useLanguage();
  const t = text(language);
  const label = inputs ? t.input : t.label(!!loadedNumbering);
  const navLabel = inputs ? t.inputsNav : t.nav(!!loadedNumbering);
  // Inputs are numbered among all of them; one no record attributes to the
  // person shows a dot instead of a number (T-6).
  const unconfirmed = (entry: NativeTurn | undefined) => entry?._yuzunoInputOf?.by === "unconfirmed";
  const number = (at: number) => (inputs ? inputs.offset : 0) + at + 1;
  const total = inputs ? inputs.total : turns.length;
  const readingLabel = inputs ? t.readingInput(number(index), total) : t.reading(!!loadedNumbering, index + 1, turns.length);
  // No numbered Turns: the reader hid the dock in Settings. With nothing to
  // number, the switch still shows.
  if ((!turns.length && !by) || turnDock.numbers === 0) return null;
  const switcher = by && (
    <div className="turn-dock-by" role="group" aria-label={t.readBy}>
      {(["inputs", "turns"] as const).map((value) => (
        <button key={value} type="button" aria-pressed={by.value === value} onClick={() => by.onChange(value)}>
          {value === "inputs" ? t.byInputs : t.byTurns}
        </button>
      ))}
    </div>
  );
  const earlier = inputs?.hasBefore && (
    <Tip content={touch ? null : <TipText title={t.earlierInputs} />} describe={false}>
      <button type="button" className="turn-dock-earlier" disabled={inputs.loading}
        aria-label={t.earlierInputs} onClick={inputs.onEarlier}>
        <History size={touch ? 14 : 12} aria-hidden="true" />
        {touch && <span>{t.earlierInputs}</span>}
      </button>
    </Tip>
  );
  // What a Turn or an input says, as its preview does on a wider screen.
  const said = (turn: NativeTurn) =>
    userRequests(turn)[0]?.text ??
    (turn._yuzunoSource === "peer"
      ? t.collaboration
      : turn._yuzunoSource === "native"
        ? nativeTurnLabel(turn, turnWords(language))
        : t.noMessage);
  // On a phone the dock is a list to read, each row with its words: the
  // newest first, Back to latest beside the switch above them (both stay
  // as the rows scroll) and earlier inputs at the foot
  // (R-92: by Turns too, where it was a column of bare numbers). Its rows
  // are drawn only while the panel shows; the closed dock keeps its place
  // for the Turns button (phone-docks.css).
  if (touch) {
    return (
      <nav ref={nav} className="turn-dock touch-list" aria-label={navLabel}>
        {panelOpen && (
          <>
            <div className="touch-list-head">
              {switcher || <h2 className="touch-list-heading">{t.heading(!!loadedNumbering)}</h2>}
              {!atLatest && onLatest && (
                <button type="button" className="touch-list-latest" onClick={onLatest}>
                  <ArrowDownToLine size={14} aria-hidden="true" />
                  {t.latestTitle}
                </button>
              )}
            </div>
            <ol>
              {turns.map((entry, at) => ({ entry, at })).reverse().map(({ entry, at }) => {
                const of = entry._yuzunoInputOf;
                const here = at === index;
                return (
                  <li key={entry.id} ref={here ? readingRow : undefined}>
                    <button type="button" className="touch-list-row" data-active={here}
                      data-unconfirmed={unconfirmed(entry) || undefined}
                      aria-current={here ? "location" : undefined}
                      onClick={() => onNavigate(entry.id)}>
                      <span className="touch-list-number">
                        {unconfirmed(entry) ? "·" : number(at)}
                      </span>
                      <span className="touch-list-text">{said(entry)}</span>
                      <small>
                        {[of ? t.inTurn(of.turn) : turnStatus(entry, t), unconfirmed(entry) ? t.unconfirmed : "",
                          here ? t.readingNow : ""].filter(Boolean).join(" · ")}
                      </small>
                    </button>
                  </li>
                );
              })}
            </ol>
            {earlier}
          </>
        )}
      </nav>
    );
  }
  return (
    <nav
      ref={nav}
      className="turn-dock"
      aria-label={navLabel}
      data-engaged={engaged}
      onPointerEnter={() => {
        pointerInside.current = true;
        engage();
      }}
      onPointerLeave={() => {
        pointerInside.current = false;
        window.clearTimeout(rest.current);
        setHover(null);
        lens(null);
        engage();
      }}
      onPointerMove={(event) => {
        if (event.pointerType === "mouse") lens(event.clientY);
      }}
      onWheel={(event) => {
        // The wheel walks the dock through Turns without moving the
        // conversation; a click on a Turn then reads it.
        wheel.current += event.deltaY;
        const steps = Math.trunc(wheel.current / WHEEL_STEP);
        if (!steps) return;
        wheel.current -= steps * WHEEL_STEP;
        setHover(null);
        setBrowse(Math.max(0, Math.min(turns.length - 1, center + steps)));
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          focusInside.current = false;
          setFocused(null);
          engage();
        }
      }}
      onKeyDown={(event) => {
        if (dialogTurn !== null) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setFocused(null);
          setHover(null);
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
          return;
        event.preventDefault();
        setHover(null);
        const at = Number(
          (document.activeElement as HTMLElement)?.dataset.turnIndex ?? index,
        );
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? turns.length - 1
              : Math.max(
                  0,
                  Math.min(
                    turns.length - 1,
                    at + (event.key === "ArrowDown" ? 1 : -1),
                  ),
                );
        setBrowse(next);
        setFocused(next);
        focusAfterRender.current = next;
      }}
    >
      {switcher || (
        <Tip content={<TipText title={t.nav(!!loadedNumbering)} />} describe={false}>
          <span className="turn-dock-heading">
            <History size={12} aria-hidden="true" />
            <span className="sr-only">
              {t.heading(!!loadedNumbering)}
            </span>
          </span>
        </Tip>
      )}
      {earlier}
      <ol
        ref={list}
        className="turn-dock-list"
        style={{ "--bar-span": Math.max(1, turnDock.bars - 1) } as CSSProperties}
      >
        {shown.map(({ index: turnIndex, distance }) => {
          const turn = turns[turnIndex];
          const bar = distance > 0;
          return (
            <li
              key={turn.id}
              data-kind={bar ? "bar" : "number"}
              data-dock-turn={turn.id}
              style={{ height: bar ? BAR_ROW : NUMBER_ROW }}
            >
              <button
                type="button"
                className="turn-dock-stop"
                data-turn-choice={turn.id}
                data-turn-index={turnIndex}
                data-active={turnIndex === index}
                data-highlighted={turnIndex === highlighted}
                aria-label={unconfirmed(turn) ? `${t.unconfirmed} · ${turnStatus(turn, t)}`
                  : `${label} ${number(turnIndex)} · ${turnStatus(turn, t)}`}
                aria-current={turnIndex === index ? "location" : undefined}
                aria-describedby={
                  turnIndex === highlighted ? tooltipId : undefined
                }
                tabIndex={turnIndex === (focused ?? center) ? 0 : -1}
                onPointerEnter={(event) => {
                  window.clearTimeout(rest.current);
                  // A finger's tap reads the Turn; it previews nothing.
                  if (event.pointerType === "touch") return;
                  const show = () => {
                    setHover(turnIndex);
                    positionPreview(turnIndex);
                  };
                  if (hover !== null || focused !== null) show();
                  else rest.current = window.setTimeout(show, TIP_DELAY_MS);
                }}
                onFocus={() => {
                  focusInside.current = true;
                  setFocusPreview(focusByKeyboard());
                  setFocused(turnIndex);
                  engage();
                  positionPreview(turnIndex);
                }}
                onClick={() => {
                  setHover(null);
                  setFocused(null);
                  // The clicked Turn becomes the reading position.
                  setBrowse(null);
                  onNavigate(turn.id);
                }}
              >
                {bar ? (
                  <span
                    className="turn-dock-bar"
                    data-running={/inProgress|running/.test(turn.status)}
                    style={{ "--bar-distance": distance } as CSSProperties}
                  />
                ) : (
                  <span
                    className="turn-dock-chip"
                    data-running={/inProgress|running/.test(turn.status)}
                    data-unconfirmed={unconfirmed(turn) || undefined}
                  >
                    {unconfirmed(turn) ? "·" : number(turnIndex)}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
      {turns.length > 0 && (fullIndex ? (
        // Where the reader is, and the way into the whole index (R-92): what
        // the head of the conversation used to carry beside the name.
        <Tip content={<TipText title={t.indexTitle} meta={fullIndex.open ? t.indexClose : t.indexOpen} />} describe={false}>
          <button
            type="button"
            className="turn-dock-position"
            aria-label={`${t.indexTitle} · ${readingLabel}`}
            aria-expanded={fullIndex.open}
            onClick={fullIndex.onOpen}
          >
            {number(index)}
            <span>/ {total}</span>
          </button>
        </Tip>
      ) : (
        <span className="turn-dock-position" aria-label={readingLabel}>
          {number(index)}
          <span>/ {total}</span>
        </span>
      ))}
      {/* Shown while the pointer or focus is at the dock, and only away
          from the latest content. */}
      {!atLatest && onLatest && (
        <Tip content={<TipText title={t.latestTitle} />} describe={false}>
          <button
            type="button"
            className="turn-dock-latest"
            aria-label={t.latestLabel}
            onClick={() => {
              setHover(null);
              setFocused(null);
              setBrowse(null);
              onLatest();
            }}
          >
            <ArrowDownToLine size={13} aria-hidden="true" />
          </button>
        </Tip>
      )}
      {previewTurn && (
        <div
          className="turn-dock-preview"
          id={tooltipId}
          role="tooltip"
          style={{ top: previewTop }}
        >
          <div>
            <strong>
              {unconfirmed(previewTurn) ? t.unconfirmed : `${label} ${number(highlighted!)}`}
            </strong>
            <span>{turnStatus(previewTurn, t)}</span>
          </div>
          <p>
            {previewMessage ? <MessageContent text={previewMessage.text} blocks={previewMessage.blocks} compact onDialogChange={open => { if (!open) setFocused(highlighted); setDialogTurn(open ? highlighted : null); }} /> :
              (previewTurn._yuzunoSource === "peer"
                ? t.collaboration
                : previewTurn._yuzunoSource === "native"
                  ? nativeTurnLabel(previewTurn, turnWords(language))
                  : t.noMessage)}
          </p>
        </div>
      )}
    </nav>
  );
}
