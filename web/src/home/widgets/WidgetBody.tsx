/**
 * What a background widget's snapshot shows (YN-296, design §5.3): the
 * Brief's own Metrics and LineChart, which Core built from the definition's
 * mapping (core/src/widgets/map.rs, quota_source.rs). Only those parts are
 * drawn: anything else in a body is not a snapshot Core made, and shows
 * nothing.
 *
 * Its Metrics are drawn by Home's Brief renderer; each line as a Home card's
 * chart is (CardChart in a card frame, as the approved preview draws it): the
 * plot with its axes, fitted to the frame, nothing to focus. A definition's
 * `display.history` is kept apart from the snapshot (the widget's `history`,
 * routes.rs `view`): drawn as one more line under it, once it has two values.
 */
import { useMemo } from "react";
import { BriefContext } from "../brief/BriefContext";
import { BriefSectionBody } from "../brief/BriefSectionBody";
import type { ChartProps } from "../brief/brief-catalog";
import { CardChart } from "../brief/Charts";
import { BriefDensity, type Density } from "../brief/density";
import type { Section } from "../types";

const PARTS = new Set(["Group", "Metrics", "LineChart"]);
const ROOT = "widget-root";
const HISTORY = "widget-history";

type Element = { type?: unknown; props?: unknown; children?: unknown };
/** The values a widget's history kept, as one line: each an [x label, value] pair. */
export type HistoryChart = { title: string; axis: string; unit?: string; caption: string; points: [string, number][] };
/** A line to draw as a card's chart, with what a screen reader is told it is. */
type Line = { id: string; props: ChartProps; caption: string };
export type Snapshot = { section: Section | null; lines: Line[] };

/** A usage reading's reset as Core writes it (quota_source.rs `week`): one fixed English form, in UTC. */
const RESETS = /^Resets (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC$/;
/** That reset as the reader says it: in their language, clock and time zone. Any other detail is Core's, as sent. */
export function readerDetail(detail: string, resets: (at: string) => string): string {
  const match = RESETS.exec(detail);
  return match ? resets(`${match[1]}T${match[2]}:00Z`) : detail;
}

/**
 * A snapshot as Home draws it: its Metrics as a section under a BriefBody root of its own (null with none), and
 * its lines, the history's last; null when it isn't a body Core made.
 */
export function snapshotParts(body: unknown, widgetId: string, title: string, history?: HistoryChart | null,
  resets?: (at: string) => string): Snapshot | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { root, elements } = body as { root?: unknown; elements?: unknown };
  if (typeof root !== "string" || !elements || typeof elements !== "object" || Array.isArray(elements)) return null;
  if (!Object.hasOwn(elements, root) || Object.hasOwn(elements, ROOT)) return null;
  if (!Object.values(elements).every((element) => element && typeof element === "object" && PARTS.has((element as Element).type as string))) return null;
  // A copy (the body is JSON as Core sent it): the snapshot read stays as it came.
  const all = JSON.parse(JSON.stringify(elements)) as Record<string, Element>;
  const lines: Line[] = [];
  const rest: Record<string, Element> = {};
  for (const [id, element] of Object.entries(all)) {
    const items = element.type === "Metrics" ? (element.props as { items?: unknown })?.items : null;
    if (resets && Array.isArray(items)) {
      for (const item of items) if (item && typeof item.detail === "string") item.detail = readerDetail(item.detail, resets);
    }
    if (element.type !== "LineChart") rest[id] = element;
    else {
      const props = element.props as ChartProps;
      lines.push({ id: `${widgetId}-${id}`, props, caption: typeof props?.title === "string" ? props.title : title });
    }
  }
  // A Group names what it holds; one drawn apart is no longer under it.
  for (const element of Object.values(rest)) {
    if (Array.isArray(element.children)) element.children = element.children.filter((child) => Object.hasOwn(rest, child as string));
  }
  if (history && history.points.length > 1) {
    lines.push({
      id: `${widgetId}-${HISTORY}`,
      caption: history.caption,
      props: { id: HISTORY, x: { label: history.axis }, y: { label: history.title, ...(history.unit ? { unit: history.unit } : {}) },
        series: [{ name: history.title, points: history.points }] } as ChartProps,
    });
  }
  const shown = Object.hasOwn(rest, root) && Object.values(rest).some((element) => element.type === "Metrics");
  return {
    lines,
    section: shown
      ? {
        key: `widget-${widgetId}`,
        kind: "status",
        title,
        version: 1,
        owner: { agentId: "", name: "", state: "active" },
        updatedAt: "",
        updatedTurnId: null,
        body: { root: ROOT, elements: { ...rest, [ROOT]: { type: "BriefBody", props: {}, children: [root] } } },
        attachments: [],
        refs: {},
        seen: null,
        history: false,
      }
      : null,
  };
}

/** A chart drawn from its own points reads no attachment: the section it is under is only its context. */
const LINE_SECTION: Section = { key: "widget-line", kind: "status", title: "", version: 1, owner: { agentId: "", name: "", state: "active" },
  updatedAt: "", updatedTurnId: null, body: { root: "r", elements: {} }, attachments: [], refs: {}, seen: null, history: false };
const LINE_CONTEXT = { projectId: "", section: LINE_SECTION };

export function WidgetBody({ body, widgetId, title, history, resets, density = "low" }: {
  body: unknown; widgetId: string; title: string; history?: HistoryChart | null;
  /** How a usage reading's reset reads to this reader (readerDetail). */
  resets?: (at: string) => string; density?: Density;
}) {
  const parts = useMemo(() => snapshotParts(body, widgetId, title, history, resets), [body, widgetId, title, history, resets]);
  if (!parts) return null;
  return (
    <>
      {parts.section && (
        <BriefDensity.Provider value={density}>
          <BriefSectionBody section={parts.section} projectId="" />
        </BriefDensity.Provider>
      )}
      {parts.lines.map((line) => (
        <figure key={line.id} className="home-card-frame is-chart home-bg-line">
          <div className="home-card-frame-body">
            <BriefContext.Provider value={LINE_CONTEXT}>
              <CardChart kind="line" props={line.props} elementKey={line.id} legendLines={1} />
            </BriefContext.Provider>
          </div>
          <figcaption className="sr-only">{line.caption}</figcaption>
        </figure>
      ))}
    </>
  );
}
