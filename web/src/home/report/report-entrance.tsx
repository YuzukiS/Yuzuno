import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { animates } from "../../motion";
import { PlotsDue } from "../brief/plots-due";

/**
 * A report page's body (`.report-page`), and the page's entrance (R-126 M-04), timed from the open itself (`openedAt`,
 * when Home acted on it): the work the open takes before its first frame is part of the entrance's duration, never
 * added to it, so that frame shows the page already part way in rather than drawn at no opacity. It never starts before the open and plays its whole duration
 * from there (report.css holds its first keyframe on a frame drawn before that).
 *
 * The page's charts draw their plots as it ends: laying a plot out takes a long frame, which would otherwise fall inside
 * it. Until then each plot keeps its size and says it is loading (Charts.tsx). They draw at once where nothing plays
 * (reduced motion, no Web Animations, an entrance that never started), and at its end even should it never say it
 * finished; never on a page that is leaving, which goes as it is.
 */
export function ReportEntrance({ openedAt, leaving, children }: { openedAt?: number; leaving: boolean; children: ReactNode }) {
  const [due, setDue] = useState(() => !animates());
  const leavingNow = useRef(leaving);
  leavingNow.current = leaving;
  // The page's body, whose own ref is there by its layout effect (the page's, its parent's, is attached only after it).
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (due) return;
    const box = body.current?.closest<HTMLElement>(".home-report");
    const entrance = typeof box?.getAnimations === "function"
      ? box.getAnimations().find((played) => (played as CSSAnimation).animationName === "report-open")
      : undefined;
    if (!entrance) {
      setDue(true);
      return;
    }
    if (typeof openedAt === "number" && openedAt <= performance.now()) entrance.startTime = openedAt;
    let live = true;
    const end = () => {
      if (live && !leavingNow.current) setDue(true);
      live = false;
    };
    // Its end on the clock it runs on, and a little after it should it never say it finished (cancelled under the page
    // as it leaves, or taken away with a setting that changed meanwhile).
    const start = typeof entrance.startTime === "number" ? entrance.startTime : performance.now();
    const ends = start + Number(entrance.effect?.getComputedTiming().endTime ?? 0);
    const timer = window.setTimeout(end, Math.max(0, ends - performance.now()) + 50);
    entrance.finished.then(end, () => {});
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // Once, as the page mounts: a report opened again, or another version of it, is another page (its entry's key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="report-page" ref={body}>
      <PlotsDue.Provider value={due}>{children}</PlotsDue.Provider>
    </div>
  );
}
