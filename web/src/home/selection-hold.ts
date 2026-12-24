import { useEffect } from "react";

/** The scrollers whose words a selecting drag holds: Home's page, and a report open over it. */
const SCROLLERS = ".home-view, .home-report";
/** An editor keeps its own selection and scroll: its words are not held. */
const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
/** Set on the scroller while it holds: its own scroll anchoring waits (home.css). */
export const HOLDING_CLASS = "is-holding-selection";

/**
 * Holds the word under a selecting drag where it is while Home lays out again under it (YN-299).
 *
 * Home reads Core again while it is open and lays its page out anew: a request that comes in goes above the
 * others, a block moves to Needs you, a card's state grows or its first look changes. The browser's scroll
 * anchoring keeps what is read in place only for a change above the view, and not at its top: a change within it,
 * above the selection, moved the words under the still pointer, and the drag went on from whatever was there then
 * (R-85 coming in took the neighbouring request's words into the selection, wide and narrow).
 *
 * While a mouse or pen is pressed and its words are selected, the word under the pointer (the selection's focus)
 * is put back where it was: in the task that changed the page, after the DOM changed and before it is painted or
 * the pointer is read again, and at each frame for a height that plays. The scroller's own anchoring waits
 * meanwhile, so the two never correct one change twice. A scroll stands (the reader's wheel, the drag's own scroll
 * at an edge, of any scroller around the words), and so does a change below the word.
 *
 * Released, cancelled, the window left or the words dragged away, it holds nothing more. Nothing was kept back, so
 * nothing has to catch up, and it never sets the selection. Words that leave the page leave the selection too (the
 * browser's own rule): nothing is held for them. A touch selection, made with the system's handles, is not held.
 */
export function useSelectionHold() {
  useEffect(() => holdSelections(document), []);
}

const installed = new WeakMap<Document, { count: number; stop: () => void }>();

/** Holds selections in `doc` until the returned function is called; once for a document, however often asked. */
export function holdSelections(doc: Document): () => void {
  const now = installed.get(doc);
  if (now) now.count += 1;
  else installed.set(doc, { count: 1, stop: install(doc) });
  let done = false;
  return () => {
    const it = installed.get(doc);
    if (done || !it) return;
    done = true;
    if (--it.count > 0) return;
    installed.delete(doc);
    it.stop();
  };
}

function install(doc: Document): () => void {
  const win = doc.defaultView;
  if (!win) return () => {};
  // The scroller pressed in, while pressed.
  let scroller: HTMLElement | null = null;
  // The word held: its place in the DOM, where it was drawn, and how far the scrollers around it were scrolled then.
  let held: { node: Node; offset: number; top: number; scrolled: number } | null = null;
  let observer: MutationObserver | null = null;
  let frame = 0;

  const elementOf = (node: Node) => (node.nodeType === node.ELEMENT_NODE ? (node as Element) : node.parentElement);
  // Where the character at `offset` is drawn, its block where it has none.
  const topOf = (node: Node, offset: number): number | null => {
    if (!node.isConnected || !scroller?.contains(node)) return null;
    if (node.nodeType === node.TEXT_NODE && (node as Text).length > 0) {
      const at = Math.min(offset, (node as Text).length - 1);
      const range = doc.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      // (A page without layout, as in a test's DOM, has no boxes for text: its block's is taken.)
      const box = typeof range.getClientRects === "function" ? range.getClientRects()[0] : undefined;
      if (box) return box.top;
    }
    return elementOf(node)?.getBoundingClientRect().top ?? null;
  };
  // How far the scrollers from the word up to the held one are scrolled, together.
  const scrolledAround = (node: Node) => {
    let sum = 0;
    for (let element = node.parentElement; element; element = element.parentElement) {
      sum += element.scrollTop;
      if (element === scroller) break;
    }
    return sum;
  };

  // Puts the held word back where it was, less any scroll since.
  const hold = () => {
    if (!held || !scroller) return;
    const top = topOf(held.node, held.offset);
    if (top === null) {
      held = null;
      return;
    }
    const drift = top - held.top + (scrolledAround(held.node) - held.scrolled);
    if (Math.abs(drift) >= 0.5) scroller.scrollTop += drift;
    held.top = topOf(held.node, held.offset) ?? top;
    held.scrolled = scrolledAround(held.node);
  };
  const frames = typeof win.requestAnimationFrame === "function";
  const loop = () => {
    hold();
    frame = win.requestAnimationFrame(loop);
  };
  const begin = () => {
    if (observer || !scroller) return;
    scroller.classList.add(HOLDING_CLASS);
    observer = new MutationObserver(() => hold());
    observer.observe(scroller, { subtree: true, childList: true, characterData: true, attributes: true });
    if (frames) frame = win.requestAnimationFrame(loop);
  };
  const end = () => {
    observer?.disconnect();
    observer = null;
    if (frames) win.cancelAnimationFrame(frame);
    frame = 0;
    scroller?.classList.remove(HOLDING_CLASS);
    scroller = null;
    held = null;
  };
  // The word under the pointer now: the selection's focus, while words of the scroller pressed in are selected.
  const note = () => {
    held = null;
    const selection = doc.getSelection();
    const node = selection?.focusNode;
    if (!scroller || !selection || selection.isCollapsed || !node || !scroller.contains(node)) return;
    if (elementOf(node)?.closest(EDITABLE)) return;
    const top = topOf(node, selection.focusOffset);
    if (top === null) return;
    held = { node, offset: selection.focusOffset, top, scrolled: scrolledAround(node) };
    begin();
  };

  const press = (event: PointerEvent) => {
    end();
    if (event.button !== 0 || event.pointerType === "touch" || !(event.target instanceof Element)) return;
    if (event.target.closest(EDITABLE)) return;
    scroller = event.target.closest<HTMLElement>(SCROLLERS);
  };
  const selected = () => {
    if (!scroller) return;
    // What changed since the last word was noted is taken back before the next one is.
    hold();
    note();
  };
  const moved = (event: PointerEvent) => {
    if (scroller && event.buttons === 0) end();
  };
  const hidden = () => {
    if (doc.visibilityState === "hidden") end();
  };
  const capture = { capture: true, passive: true } as const;
  doc.addEventListener("pointerdown", press, capture);
  doc.addEventListener("selectionchange", selected);
  doc.addEventListener("pointermove", moved, capture);
  doc.addEventListener("dragstart", end, capture);
  doc.addEventListener("visibilitychange", hidden);
  win.addEventListener("pointerup", end, capture);
  win.addEventListener("pointercancel", end, capture);
  win.addEventListener("blur", end);
  return () => {
    end();
    doc.removeEventListener("pointerdown", press, capture);
    doc.removeEventListener("selectionchange", selected);
    doc.removeEventListener("pointermove", moved, capture);
    doc.removeEventListener("dragstart", end, capture);
    doc.removeEventListener("visibilitychange", hidden);
    win.removeEventListener("pointerup", end, capture);
    win.removeEventListener("pointercancel", end, capture);
    win.removeEventListener("blur", end);
  };
}
