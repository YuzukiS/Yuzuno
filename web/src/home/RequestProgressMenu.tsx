import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { strings, useStrings } from "../i18n";

const menuText = strings({
  steps: "Outcomes", close: "Close progress", history: "Progress history",
}, {
  steps: "各项结果", close: "收起进度", history: "查看进展记录",
});

/** A non-modal popup outside the clipping and scroll boundaries of the request card.
 * The trigger stays where it was, including when updates arrive or the view changes. It shows the outcomes only
 * (R-113 §2.3, A): the bar's count as its title, the list, focused as it opens with the step the bar's line names in
 * view, and at its foot the way to the request's progress in its conversation (`onHistory`). */
export function RequestProgressMenu({ id, label, anchor, leaving = false, onClose, onHistory, children }: {
  id: string;
  label: string;
  /** Closed, and fading out before it goes (R-126 M-08): it takes no input. */
  leaving?: boolean;
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onHistory: () => void;
  children: ReactNode;
}) {
  const t = useStrings(menuText);
  const menu = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const button = anchor.current;
    const panel = menu.current;
    if (!button || !panel) return;
    const viewport = window.visualViewport;
    const home = button.closest(".home-view");
    const place = () => {
      const rect = button.getBoundingClientRect();
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? window.innerWidth;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const view = home?.getBoundingClientRect();
      if (rect.bottom < top || rect.top > bottom || rect.right < left || rect.left > left + width ||
          (view && (rect.bottom < view.top || rect.top > view.bottom))) {
        onClose();
        return;
      }
      const edge = 8;
      const gap = 6;
      const below = bottom - rect.bottom - gap - edge;
      const above = rect.top - top - gap - edge;
      const up = below < 220 && above > below;
      panel.style.maxWidth = `${width - 2 * edge}px`;
      panel.style.maxHeight = `${Math.max(0, Math.min(356, up ? above : below))}px`;
      panel.style.left = `${Math.max(left + edge, Math.min(rect.right, left + width - edge) - panel.offsetWidth)}px`;
      panel.style.top = `${up ? rect.top - gap - panel.offsetHeight : rect.bottom + gap}px`;
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !button.contains(event.target) && !panel.contains(event.target)) onClose();
    };
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        // The portal is at the end of the document. Leave it at the trigger in either direction.
        const stops = [...panel.querySelectorAll<HTMLElement>('button, a[href], [tabindex="0"]')]
          .filter((el) => !el.closest("[hidden]"));
        if (document.activeElement !== (event.shiftKey ? stops[0] : stops.at(-1))) return;
      } else if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      button.focus({ preventScroll: true });
    };
    place();
    const list = content.current;
    list?.focus({ preventScroll: true });
    // The step the bar's line names, in view in a long list: only the list scrolls.
    const current = list?.querySelector<HTMLElement>('[aria-current="step"]');
    if (list && current) {
      const row = current.getBoundingClientRect();
      const box = list.getBoundingClientRect();
      if (row.top < box.top || row.bottom > box.bottom) list.scrollTop += row.top - box.top - 8;
    }
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(panel);
    observer?.observe(button);
    if (home) observer?.observe(home);
    // Live text above the trigger can wrap without changing the button's own dimensions.
    if (button.parentElement) observer?.observe(button.parentElement);
    document.addEventListener("keydown", keys, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer?.disconnect();
      document.removeEventListener("keydown", keys, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div className="request-progress-menu" ref={menu} role="dialog" aria-label={label} id={leaving ? undefined : id}
      data-leaving={leaving ? "" : undefined} inert={leaving || undefined}>
      <div className="request-progress-head">
        <p className="request-progress-title">{label}</p>
        <button type="button" aria-label={t.close} onClick={() => {
          onClose();
          anchor.current?.focus({ preventScroll: true });
        }}><X size={16} aria-hidden="true" /></button>
      </div>
      <div ref={content} className="request-progress-content" role="region" aria-label={t.steps} tabIndex={0}>{children}</div>
      <div className="request-progress-foot">
        <button type="button" className="talk-link" onClick={onHistory}>{t.history} →</button>
      </div>
    </div>,
    document.body,
  );
}
