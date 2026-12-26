// Home's "My widgets": the widgets the user keeps on Home, in a grid of two
// columns where the pane is wide and one where it is narrow, in the same
// order. Which widgets show, and in what order, is kept on this device for
// each workspace (widget-layout.ts) and changed only in Organize; an Agent's
// update changes a widget's content, never its place. Machines is a widget,
// on show once the user puts it there (R-70); Brief sections the user pins
// join it. Nothing is pinned for the user. With no widget on show the column
// is not drawn: Home's header opens Organize instead.
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { ArrowDown, ArrowUp, Eye, EyeOff, LayoutGrid, PinOff, SlidersHorizontal } from "lucide-react";
import { Modal } from "../components";
import { useStrings } from "../i18n";
import { homeText } from "./home-text";
import type { CardSize } from "./card-preview";
import { SizeChoice } from "./SizeChoice";
import { cardText } from "./card-text";
import type { WidgetLayout } from "./widget-layout";
import type { DeckItem } from "./deck-pack.ts";
import { useDeckPacking } from "./deck-packing";
import { leaveRow } from "./disclosure";
import { animates } from "../motion";
import { Tip, TipText } from "../Tip";
import { widgetsDomId } from "./brief-layout";

/** A pinned card's size on the widget column: the user's, else its Agent's (`own`). */
export type WidgetSize = { shown: CardSize; own: CardSize; chosen: CardSize | null; onChange: (size: CardSize | null) => void };

/** "Small 1×1" as one unit: a long line wraps before it, never inside it. */
const Unit = ({ children }: { children: ReactNode }) => <span className="home-size-unit">{children}</span>;

export type HomeWidget = {
  id: string;
  name: string;
  /** Drawn only while the widget is on show, so a hidden one reads nothing. */
  body: ReactNode;
  /** A pinned card with a summary has one (T-18, Dev 7's v19). */
  size?: WidgetSize;
  /** The whole row at its content's height: Machines, built in; a pin with no summary, shown in full. */
  full?: "builtin" | "legacy";
  /** A background widget's size, as its definition gives it (YN-296): no size to choose here. */
  fixedSize?: CardSize;
  /** A pinned section can also be unpinned: hidden, it stays pinned to show again. */
  onUnpin?: () => void;
};

/** The widgets on show in the saved order (new ones last), and the hidden ones. */
export function arrangeWidgets(widgets: HomeWidget[], layout: WidgetLayout) {
  const ids = widgets.map((widget) => widget.id);
  const placed = layout.order.filter((id) => ids.includes(id));
  const order = [...placed, ...ids.filter((id) => !placed.includes(id))];
  const byId = new Map(widgets.map((widget) => [widget.id, widget] as const));
  const pick = (hidden: boolean) =>
    order.filter((id) => layout.hidden.includes(id) === hidden).map((id) => byId.get(id)!);
  return { shown: pick(false), hidden: pick(true) };
}

/**
 * How tall the last row of its list closes to (R-126 M-09): the room the words that then say the list is empty take,
 * measured where they will be, so nothing below moves again as they come. 0 for a row with others in its list.
 */
function emptyListRoom(row: HTMLElement, words: string): number {
  const list = row.parentElement;
  const next = list?.nextElementSibling;
  if (!list || !next || list.children.length !== 1) return 0;
  const now = next.getBoundingClientRect().top;
  const note = document.createElement("p");
  note.className = "home-note";
  note.textContent = words;
  const display = list.style.display;
  list.style.display = "none";
  list.after(note);
  const then = next.getBoundingClientRect().top;
  note.remove();
  list.style.display = display;
  return Math.max(0, row.getBoundingClientRect().height - (now - then));
}

export function HomeWidgets({
  widgets,
  layout,
  onChange,
  onResetSizes,
  organizing,
  onOrganizing,
}: {
  widgets: HomeWidget[];
  /** null until this workspace's layout is read: nothing is drawn as arranged. */
  layout: WidgetLayout | null;
  /** Absent where the layout can't be changed (the design preview). */
  onChange?: (next: (current: WidgetLayout) => WidgetLayout) => void;
  /** Gives every pinned widget back to its Agent's size. */
  onResetSizes?: () => void;
  /** Organize open: Home holds it, so its header opens it while the column is not drawn. */
  organizing: boolean;
  onOrganizing: (open: boolean) => void;
}) {
  const t = useStrings(homeText);
  const c = useStrings(cardText);
  const setOrganizing = onOrganizing;
  // What opened Organize: focus goes back to it, or, gone with the last widget hidden or the column drawn by the first
  // one shown, to the Organize that is there now.
  const opener = useRef<Element | null>(null);
  const { shown, hidden } = arrangeWidgets(widgets, layout ?? { order: [], hidden: [], pins: [] });
  // With no holes, in the user's order, as the deck is (deck-pack.ts, YN-3).
  const grid = useRef<HTMLDivElement>(null);
  useDeckPacking(grid, (el) => Array.from(el.children) as HTMLElement[], widgetSlot);
  function change(order: HomeWidget[], hiddenIds: string[]) {
    onChange?.((current) => ({ ...current, order: order.map((widget) => widget.id), hidden: hiddenIds }));
  }
  function move(index: number, by: -1 | 1) {
    if (!layout) return;
    const order = [...shown];
    [order[index], order[index + by]] = [order[index + by], order[index]];
    change([...order, ...hidden], layout.hidden);
  }
  // A row taken out of its list leaves it first (R-126 M-09): it fades, then closes, the focus on the button in the same
  // place on the row after it (else before it); then the change is made. The last row of its list keeps the focus
  // until the list is gone, and the words that say it is empty take it then.
  const leavingRows = useRef(new Set<string>());
  const noteNext = useRef<"shown" | "hidden" | null>(null);
  useLayoutEffect(() => {
    const which = noteNext.current;
    if (!which) return;
    noteNext.current = null;
    document.querySelector<HTMLElement>(`.home-organize [data-none="${which}"]`)?.focus({ preventScroll: true });
  });
  function leaveThen(button: HTMLElement, widget: HomeWidget, run: () => void) {
    const row = button.closest<HTMLElement>(".home-organize-list > li");
    if (!row) return run();
    if (leavingRows.current.has(widget.id)) return;
    leavingRows.current.add(widget.id);
    const tools = (el: Element | null) => (el ? [...el.querySelectorAll<HTMLButtonElement>(".home-organize-tools button")] : []);
    const at = tools(row).indexOf(button as HTMLButtonElement);
    const same = (el: Element | null) => {
      const buttons = tools(el);
      const nearest = buttons.map((_, i) => i).sort((a, b) => Math.abs(a - at) - Math.abs(b - at) || a - b);
      return nearest.map((i) => buttons[i]).find((one) => !one.disabled) ?? null;
    };
    const to = same(row.nextElementSibling) ?? same(row.previousElementSibling);
    const list = row.parentElement?.tagName === "OL" ? "shown" : "hidden";
    if (to) {
      to.focus({ preventScroll: true });
      row.inert = true;
    }
    row.style.pointerEvents = "none";
    const { played, closed } = leaveRow(row, animates() ? emptyListRoom(row, list === "shown" ? t.noneOnShow : t.noneHidden) : 0);
    const done = (now: () => void) => {
      leavingRows.current.delete(widget.id);
      if (!to) noteNext.current = list;
      now();
      if (!row.isConnected) return;
      for (const one of played) one.cancel();
      row.inert = false;
      row.style.pointerEvents = "";
    };
    // Under reduced motion it goes at once, in the press itself.
    if (!played.length) done(run);
    else void closed.then(() => done(() => flushSync(run)));
  }
  // Hide and Show are made once their row has left (leaveThen), so from the layout as it is then, not as it was drawn
  // when pressed: another row may have been taken out meanwhile, its change made first (the focus is already on the
  // next row's same button, a second press away).
  const latest = useRef(widgets);
  latest.current = widgets;
  function arrange(next: (now: { shown: string[]; hidden: string[] }, current: WidgetLayout) => { order: string[]; hidden: string[] }) {
    onChange?.((current) => {
      const now = arrangeWidgets(latest.current, current);
      return { ...current, ...next({ shown: now.shown.map((one) => one.id), hidden: now.hidden.map((one) => one.id) }, current) };
    });
  }
  const hide = (widget: HomeWidget) => {
    if (!layout) return;
    arrange((now, current) => ({ order: [...now.shown, ...now.hidden], hidden: [...current.hidden.filter((id) => id !== widget.id), widget.id] }));
  };
  // Shown again after the others on show.
  const show = (widget: HomeWidget) => {
    if (!layout) return;
    arrange((now, current) => ({
      order: [...now.shown.filter((id) => id !== widget.id), widget.id, ...now.hidden.filter((id) => id !== widget.id)],
      hidden: current.hidden.filter((id) => id !== widget.id),
    }));
  };
  const unpin = (widget: HomeWidget) =>
    widget.onUnpin && (
      <Tip content={<TipText title={t.unpinShort} />} describe={false}>
        <button
          type="button"
          className="icon-button"
          aria-label={t.unpinWidget(widget.name)}
          onClick={(event) => leaveThen(event.currentTarget, widget, widget.onUnpin!)}
        >
          <PinOff size={13} />
        </button>
      </Tip>
    );
  const canOrganize = !!onChange && !!layout;
  return (
    <>
      {/* Where Home's jump to My widgets lands and takes the focus (YN-86); only while a widget is on show (R-70). */}
      {layout && shown.length > 0 && (
        <section className="home-widget-column" id={widgetsDomId} tabIndex={-1} aria-label={t.widgets}>
          <header className="home-widget-column-head">
            <h2>
              <LayoutGrid size={14} />
              {t.widgets}
            </h2>
            <span className="home-widget-count">{t.pinnedCount(layout.pins.length)}</span>
            {canOrganize && (
              <button type="button" className="quiet-button home-widget-organize" aria-haspopup="dialog" onClick={() => setOrganizing(true)}>
                <SlidersHorizontal size={13} />
                {t.organize}
              </button>
            )}
          </header>
          <div ref={grid} className="home-widget-grid">
            {shown.map((widget) => (
              <div
                key={widget.id}
                className={`home-widget-slot${widget.size || widget.fixedSize ? ` size-${widget.size?.shown ?? widget.fixedSize}` : ""}${widget.full ? " is-full" : ""}`}
                data-widget={widget.id}
                data-widget-size={widget.size?.shown ?? widget.fixedSize}
              >
                {widget.body}
              </div>
            ))}
          </div>
        </section>
      )}
      {canOrganize && (
        <Modal
          open={organizing}
          onOpenChange={setOrganizing}
          title={t.organizeTitle}
          description={t.organizeHelp}
          className="home-organize"
          onOpenAutoFocus={() => {
            opener.current = document.activeElement;
          }}
          onCloseAutoFocus={(event) => {
            // Back to what opened it (R-126 A-06): opened without a Dialog.Trigger, Radix would give the focus back to
            // nothing. A click focuses no button in Safari, and showing the first widget replaces the header's My
            // widgets with the column's own Organize: then, too, the focus goes to Organize rather than the page.
            event.preventDefault();
            const back = opener.current;
            opener.current = null;
            const target = back instanceof HTMLElement && back !== document.body && back.isConnected ? back : document.querySelector<HTMLElement>(".home-widget-organize, .home-widgets-open");
            target?.focus();
          }}
        >
          <h3>{t.onShow}</h3>
          <p className="home-note home-widget-sizes-note">{c.widgetSizesNote}</p>
          {shown.length ? (
            <ol className="home-organize-list">
              {shown.map((widget, index) => (
                <li key={widget.id} data-widget={widget.id} className="home-widget-row">
                  <span className="home-widget-name">{widget.name}</span>
                  {/* Where a widget's size comes from (Dev 7's v19); only a pinned card with a summary has one to choose. */}
                  {widget.size ? (
                    <>
                      <small className="home-size-source">
                        {widget.size.chosen ? (
                          <>
                            {c.youSetPrefix} <Unit>{c.sizeLabel(widget.size.shown)}</Unit> · {c.cardStays} <Unit>{c.sizeLabel(widget.size.own)}</Unit>
                          </>
                        ) : (
                          <>
                            {c.followPrefix} <Unit>{c.sizeLabel(widget.size.shown)}</Unit>
                          </>
                        )}
                      </small>
                      <SizeChoice
                        name={`size-${widget.id}`}
                        legend={c.sizeOf(widget.name)}
                        value={widget.size.chosen}
                        own={widget.size.own}
                        variant="row"
                        onChange={widget.size.onChange}
                      />
                    </>
                  ) : widget.fixedSize ? (
                    <small className="home-size-source is-note">
                      {t.definitionSize} <Unit>{c.sizeLabel(widget.fixedSize)}</Unit>
                    </small>
                  ) : (
                    widget.full && <small className="home-size-source is-note">{widget.full === "builtin" ? c.builtIn : c.shownInFull}</small>
                  )}
                  <span className="home-organize-tools" role="group" aria-label={t.arrangeWidget(widget.name)}>
                    <Tip content={<TipText title={t.moveUpTitle} />} describe={false}>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t.moveUp(widget.name)}
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                      >
                        <ArrowUp size={13} />
                      </button>
                    </Tip>
                    <Tip content={<TipText title={t.moveDownTitle} />} describe={false}>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t.moveDown(widget.name)}
                        disabled={index === shown.length - 1}
                        onClick={() => move(index, 1)}
                      >
                        <ArrowDown size={13} />
                      </button>
                    </Tip>
                    <Tip content={<TipText title={t.hide} />} describe={false}>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t.hideWidget(widget.name)}
                        onClick={(event) => leaveThen(event.currentTarget, widget, () => hide(widget))}
                      >
                        <EyeOff size={13} />
                      </button>
                    </Tip>
                    {unpin(widget)}
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="home-note" data-none="shown" tabIndex={-1}>{t.noneOnShow}</p>
          )}
          <p className="home-note">{t.organizeNote}</p>
          <h3>{t.hiddenWidgets}</h3>
          {hidden.length ? (
            <ul className="home-organize-list">
              {hidden.map((widget) => (
                <li key={widget.id} data-widget={widget.id}>
                  <span>{widget.name}</span>
                  <span className="home-organize-tools" role="group" aria-label={t.arrangeWidget(widget.name)}>
                    <button type="button" className="quiet-button" aria-label={t.showWidget(widget.name)}
                      onClick={(event) => leaveThen(event.currentTarget, widget, () => show(widget))}>
                      <Eye size={13} />
                      {t.show}
                    </button>
                    {unpin(widget)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="home-note" data-none="hidden" tabIndex={-1}>{t.noneHidden}</p>
          )}
          <p className="home-note">{t.addFromProject}</p>
          {onResetSizes && (
            <div className="home-size-foot">
              <button
                type="button"
                className="quiet-button home-size-reset"
                disabled={!layout?.pins.some((pin) => pin.size)}
                onClick={onResetSizes}
              >
                {c.resetWidgetSizes}
              </button>
              <p className="home-note">{c.widgetSizesSaved}</p>
            </div>
          )}
          <div className="modal-actions">
            <button type="button" className="primary-button" onClick={() => setOrganizing(false)}>
              {t.reorderDone}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

/** A widget as a deck item: a pinned card at its size; null for one that takes its row (Machines, a pin shown in full). */
function widgetSlot(slot: HTMLElement): DeckItem | null {
  if (slot.classList.contains("is-full")) return null;
  switch (slot.dataset.widgetSize) {
    case "small":
      return { span: 1 };
    case "wide":
      return { span: 2 };
    case "large":
      return { span: 2, tall: true };
    default:
      return null;
  }
}
