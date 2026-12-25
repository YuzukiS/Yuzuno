/** Whether a way out is worth keeping something on screen for (T-19): not
    under reduced motion, and not without Web Animations (jsdom), where
    nothing would play and it would only linger. */
export function animates(): boolean {
  return typeof Element.prototype.animate === "function" && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** A motion token such as `--motion-exit-medium` ("170ms", or ".17s" once built), in milliseconds; 0 without one. */
export function motionMs(name: string): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const ms = value.endsWith("ms") ? parseFloat(value) : value.endsWith("s") ? parseFloat(value) * 1000 : NaN;
  return Number.isFinite(ms) ? ms : 0;
}
