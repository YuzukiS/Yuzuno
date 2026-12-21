import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { strings, useStrings } from "../i18n";

const menuText = strings({
  recent: "Recent progress", steps: "Outcomes", close: "Close progress",
}, {
  recent: "最近进展", steps: "各项结果", close: "收起进度",
});

/** A non-modal popup outside the clipping and scroll boundaries of the request card.
 * The trigger stays where it was, including when updates arrive or the view changes. */
export function RequestProgressMenu({ id, label, anchor, onClose, recent, children }: {
  id: string;
  label: string;
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  recent: ReactNode;
  children: ReactNode;
}) {
  const t = useStrings(menuText);
  const menu = useRef<HTMLDivElement>(null);
  const [steps, setSteps] = useState(false);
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
    panel.querySelector("button")?.focus({ preventScroll: true });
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
    <div className="request-progress-menu" ref={menu} role="dialog" aria-label={label} id={id}>
      <div className="request-progress-switch" onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button[aria-pressed]");
        const other = event.target === buttons[0] ? buttons[1] : event.target === buttons[1] ? buttons[0] : null;
        if (other) {
          event.preventDefault();
          other.focus();
          setSteps(other === buttons[1]);
        }
      }}>
        <button type="button" aria-pressed={!steps} onClick={() => setSteps(false)}>{t.recent}</button>
        <button type="button" aria-pressed={steps} onClick={() => setSteps(true)}>{t.steps}</button>
        <button type="button" aria-label={t.close} onClick={() => {
          onClose();
          anchor.current?.focus({ preventScroll: true });
        }}><X size={16} aria-hidden="true" /></button>
      </div>
      <div className="request-progress-content" role="region" aria-label={t.recent} tabIndex={0} hidden={steps}>{recent}</div>
      <div className="request-progress-content" role="region" aria-label={t.steps} tabIndex={0} hidden={!steps}>{children}</div>
    </div>,
    document.body,
  );
}
