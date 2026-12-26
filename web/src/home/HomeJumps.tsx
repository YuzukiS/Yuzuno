import { useLayoutEffect, useRef, type ReactNode } from "react";
import { FileText, LayoutGrid, MessageCircleQuestion } from "lucide-react";
import { useStrings } from "../i18n";
import { homeText } from "./home-text";
import { foldProgress } from "./disclosure";
import { glideTo } from "../surface";
import type { NeedsYouItem } from "./types";
import { Tip, TipText } from "../Tip";

/**
 * The open Asks waiting for the user, as Needs you lists them (Core's
 * order: Project Priority, then the longest wait). An Ask put off is not
 * among them, nor approvals and questions, which keep their own entries.
 */
export const waitingAsks = (items: readonly NeedsYouItem[]) => items.filter((item) => item.kind === "ask" && item.projectId && item.sectionKey);

/**
 * Scrolls Home's own scroller, and nothing around it, to show `target`
 * (YN-86): centred in the room below the jumps (the view's scroll-padding
 * and the target's scroll-margin), or at its top when it is taller than
 * that room. Outside Home it scrolls as the browser does.
 */
export function scrollWithinHome(target: HTMLElement, block: ScrollLogicalPosition, smooth: boolean) {
  const view = target.closest<HTMLElement>(".home-view");
  const behavior: ScrollBehavior = smooth ? "smooth" : "auto";
  if (!view) {
    target.scrollIntoView({ behavior, block });
    return;
  }
  const px = (value: string) => Number.parseFloat(value) || 0;
  const padding = px(getComputedStyle(view).scrollPaddingTop);
  const margin = px(getComputedStyle(target).scrollMarginTop);
  const box = target.getBoundingClientRect();
  const top = box.top - view.getBoundingClientRect().top - view.clientTop + view.scrollTop;
  const room = view.clientHeight - padding;
  let to: number;
  if (block === "nearest" && box.top - view.getBoundingClientRect().top >= padding + margin && box.bottom <= view.getBoundingClientRect().bottom) return;
  if (block === "start" || box.height + margin > room) to = top - padding - margin;
  else if (block === "end") to = top + box.height - view.clientHeight;
  else to = top - padding - (room - box.height) / 2;
  // Once, quickly, never a long slide (R-126 M-06).
  glideTo(view, to, smooth);
}

/** Home's scroller of `element`, with how far under its top a target is kept (the jump bar's height, and a little). */
function homeView(element: HTMLElement): { view: HTMLElement; padding: number } | null {
  const view = element.closest<HTMLElement>(".home-view");
  return view ? { view, padding: Number.parseFloat(getComputedStyle(view).scrollPaddingTop) || 0 } : null;
}

/** A little room under the line a view lands on, so it does not end at the view's very edge. */
const LANDING_ROOM = 8;

/**
 * Above `keep`, where a landing puts it at the top of Home's view: the room the view keeps clear there, from its top
 * edge. Under `head`, sticky at that edge (a short window, request-blocks.css), that is the head's height; else the
 * view's scroll-padding (the jump bar's height, and a little).
 */
function keptAbove(padding: number, head: HTMLElement, keep: HTMLElement): number {
  if (keep !== head && getComputedStyle(head).position === "sticky") return head.getBoundingClientRect().height;
  return padding;
}

/**
 * The height Home's view has for `below` when `keep`, above it, is at the top of the view: just under the jump bar, or
 * under `head` where `head` stays there (R-126 P-02). `keep` is `head` itself unless given. Null outside Home's
 * scroller.
 */
export function roomUnder(head: HTMLElement, below: HTMLElement, keep: HTMLElement = head): number | null {
  const home = homeView(head);
  if (!home) return null;
  const above = keptAbove(home.padding, head, keep);
  return home.view.clientHeight - above - (below.getBoundingClientRect().top - keep.getBoundingClientRect().top) - LANDING_ROOM;
}

/**
 * Shows a block's `head` and `last`, a line under it, together in Home's view (R-126 P-02, M-01): the least scroll that
 * shows both, the head never under the jump bar; where both do not fit, the head just under the bar. `keep`, given,
 * is what stays at the top instead (a short window: the row of actions under the first look, the head staying over
 * it where it is sticky). While the block opens (`opening`, its fold), the page moves with it, at its pace, so it
 * moves once and only as far as the open block lets it; else smoothly, or at once under reduced motion (`smooth`
 * false). The user's own wheel, touch, key or press meanwhile ends it where it is, and so does the block closing
 * again. Outside Home's scroller the head comes to the top.
 */
export function revealWithHead(head: HTMLElement, last: HTMLElement, smooth: boolean, opening: Animation | null, keep: HTMLElement = head) {
  const home = homeView(head);
  if (!home) {
    head.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
    return;
  }
  const { view, padding } = home;
  const frame = view.getBoundingClientRect().top + view.clientTop;
  const from = view.scrollTop;
  const keepAt = keep.getBoundingClientRect().top - frame + from;
  const lastEnd = last.getBoundingClientRect().bottom - frame + from;
  const most = keepAt - keptAbove(padding, head, keep);
  const least = lastEnd + LANDING_ROOM - view.clientHeight;
  const to = Math.max(0, least > most ? most : Math.min(Math.max(from, least), most));
  if (Math.abs(to - from) < 1) return;
  if (!opening || !smooth) {
    glideTo(view, to, smooth);
    return;
  }
  // Each frame where the fold has come to, until it ends. Every way the user can take over is listened for until then
  // and no longer, whichever ends it (R-126 P-02: an interrupted landing left the others behind).
  const ways = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const way of ways) view.removeEventListener(way, stop);
  };
  for (const way of ways) view.addEventListener(way, stop, { passive: true });
  const step = () => {
    if (stopped) return;
    // Closed again before it opened: the page stays where the user left it.
    if (opening.playState === "idle") return stop();
    const progress = foldProgress(opening);
    view.scrollTop = from + (to - from) * progress;
    if (progress < 1) requestAnimationFrame(step);
    else stop();
  };
  step();
}

/** The Ask after the one last gone to, from the first again; the first when that one is no longer waiting. */
export function nextAsk(asks: readonly NeedsYouItem[], last: string | null): NeedsYouItem | null {
  if (!asks.length) return null;
  const keyOf = (item: NeedsYouItem) => JSON.stringify([item.projectId, item.sectionKey]);
  const at = last === null ? -1 : asks.findIndex((item) => keyOf(item) === last);
  return asks[(at + 1) % asks.length];
}
export const askKey = (item: NeedsYouItem) => JSON.stringify([item.projectId, item.sectionKey]);

/**
 * Home's own jumps (YN-86): to the Asks waiting for the user and My widgets
 * on the whole of Home, which shows the bar only while an Ask waits (R-70);
 * to the Asks and the project's report updated last on a Project's page,
 * where that report is a card there to go to. It stays at the top of Home's
 * own scroller, under nothing of the app's, and goes with Home when a report
 * covers it. Each jump is the user's own press; nothing here scrolls on its
 * own. With nothing to go to, a jump says why and does nothing. Its measured
 * height is what Home keeps clear above a target.
 *
 * A Project's page puts its Requests | Conversation switch (`views`) in this
 * same bar, after the jumps (R-36): one row at the top that stays as the page
 * scrolls. The jumps keep their own navigation landmark; the switch is beside
 * it, not in it. The whole of Home has no such switch and keeps its bar as it
 * was.
 */
export function HomeJumps({
  asks,
  report,
  widgets,
  onAsk,
  onReport,
  onWidgets,
  views,
}: {
  asks: number;
  /** A Project's page only: its report updated last, or null without one. */
  report?: { title: string; projectName: string } | null;
  /** Widgets on show in My widgets, as arranged: a hidden one is not counted.
   * Absent on a Project's page, which has no My widgets (YN-86). */
  widgets?: number;
  onAsk: () => void;
  onReport?: () => void;
  onWidgets?: () => void;
  /** A Project's page only: its view switch, drawn after the jumps in the same bar (R-36). */
  views?: ReactNode;
}) {
  const t = useStrings(homeText);
  const bar = useRef<HTMLDivElement>(null);
  // The room Home keeps clear above a jump's target (scroll-padding), from the
  // bar's height as drawn, which wraps and follows the font size.
  useLayoutEffect(() => {
    const element = bar.current;
    const view = element?.closest<HTMLElement>(".home-view");
    if (!element || !view) return;
    const keep = () => view.style.setProperty("--home-jumps-height", `${Math.ceil(element.getBoundingClientRect().height)}px`);
    keep();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(keep);
    observer.observe(element);
    return () => {
      observer.disconnect();
      view.style.removeProperty("--home-jumps-height");
    };
  }, []);
  const jumps = (
    <>
      <Jump
        icon={<MessageCircleQuestion size={14} />}
        label={t.jumpAsks}
        count={asks}
        unit={t.jumpAsksUnit(asks)}
        name={t.jumpAsksLabel(asks)}
        help={asks ? t.jumpAsksHelp(asks) : t.jumpAsksNone}
        enabled={asks > 0}
        onPress={onAsk}
        kind="asks"
      />
      {report !== undefined && onReport && (
        <Jump
          icon={<FileText size={14} />}
          label={t.jumpReport}
          help={report ? t.jumpReportHelp(report.title, report.projectName) : t.jumpReportNone}
          enabled={!!report}
          onPress={onReport}
          kind="report"
        />
      )}
      {onWidgets && widgets !== undefined && (
        <Jump
          icon={<LayoutGrid size={14} />}
          label={t.widgets}
          count={widgets}
          help={widgets ? t.jumpWidgetsHelp(widgets) : t.jumpWidgetsNone}
          enabled={widgets > 0}
          onPress={onWidgets}
          kind="widgets"
        />
      )}
    </>
  );
  if (!views) {
    return (
      <nav ref={bar} className="home-jumps" aria-label={t.jumps}>
        {jumps}
      </nav>
    );
  }
  return (
    <div ref={bar} className="home-jumps has-views">
      <nav className="home-jumps-group" aria-label={t.jumps}>
        {jumps}
      </nav>
      <span className="home-jumps-divider" aria-hidden="true" />
      {views}
    </div>
  );
}

/** One jump. With nothing to go to it stays focusable, so its tip says why to the keyboard too, and does nothing. */
function Jump({
  icon,
  label,
  count,
  unit,
  name,
  help,
  enabled,
  onPress,
  kind,
}: {
  icon: ReactNode;
  label: string;
  count?: number;
  /** What the count counts, beside it where the label doesn't say (R-126 H-02). */
  unit?: string;
  name?: string;
  help: string;
  enabled: boolean;
  onPress: (from: HTMLElement) => void;
  kind: string;
}) {
  return (
    <Tip content={<TipText body={help} />} side="bottom">
      <button
        type="button"
        className="home-jump"
        data-jump={kind}
        aria-label={name}
        aria-disabled={enabled ? undefined : true}
        // Why it has nothing to go to, said to assistive technology while no tip shows.
        aria-description={enabled ? undefined : help}
        onClick={(event) => {
          if (enabled) onPress(event.currentTarget);
        }}
      >
        {icon}
        <span className="home-jump-label">{label}</span>
        {count !== undefined && <span className="home-jump-count">{count}</span>}
        {count !== undefined && unit && <span className="home-jump-unit">{unit}</span>}
      </button>
    </Tip>
  );
}
