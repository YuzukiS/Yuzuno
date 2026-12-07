import type { RefreshItem } from "../brief-refreshes";
import type { Language } from "../i18n.ts";
import { cadenceLabel } from "./refresh-state.ts";
import { refreshText } from "./refresh-text.ts";

/*
 * A Project's scheduled tasks, as its page's right column lists them beside its Jobs and GitHub (YN-264, R-78): the
 * Project's Home reports that refresh themselves, from Core's list of every refresh (GET /api/brief-refreshes,
 * YN-113 R4). Each belongs to its Project by the Project's id and to its report by the card's identity, never by a
 * name: two Projects may share one. A refresh on a report the user marked seen is still Core's to run, and stays.
 */

/**
 * Core's pause reasons that mean the card itself left Home (core/src/project_brief/refresh.rs, `card`): archived with
 * its task, removed, no longer a report, or its Project archived or deleted. Such a refresh can't run again, so the
 * page leaves it out; Settings → Home → Refreshes still lists it, where it can be removed.
 */
export const CARD_GONE: ReadonlySet<string> = new Set(["card_archived", "card_removed", "not_report", "project_archived", "project_gone"]);

const name = (item: RefreshItem) => item.title?.trim() || item.key;
const moment = (iso: string | null) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
};

/** The ones on, soonest first; then the paused ones, by name. */
function order(a: RefreshItem, b: RefreshItem): number {
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
  if (a.enabled) {
    const [x, y] = [moment(a.nextAt), moment(b.nextAt)];
    if (x !== y) return x < y ? -1 : 1;
  }
  return name(a).localeCompare(name(b)) || a.identity - b.identity;
}

/** Project `projectId`'s schedules in the order the page lists them; those whose card left Home are left out. */
export function projectSchedules(items: readonly RefreshItem[], projectId: string): RefreshItem[] {
  return items
    .filter((item) => item.projectId === projectId && (item.enabled || !CARD_GONE.has(item.pausedReason?.code ?? "")))
    .sort(order);
}

/**
 * One schedule's line: the report's title, its schedule in the card's own words ("Weekly Mon 09:00"), and the next
 * run, in the reader's time zone (`date`), or why it is paused, in Core's words.
 */
export function scheduleLine(item: RefreshItem, language: Language, date: (iso: string | null | undefined) => string) {
  const t = refreshText(language);
  const schedule = cadenceLabel(item.cadence, language, t);
  if (!item.enabled) {
    const reason = item.pausedReason;
    const why = !reason ? "" : language === "zh-Hans" ? reason.messageZh || reason.message : reason.message;
    return { title: name(item), schedule, paused: true, state: why, pausedTag: t.pausedTag };
  }
  const next = date(item.nextAt);
  return { title: name(item), schedule, paused: false, state: next ? t.next(next) : "", pausedTag: t.pausedTag };
}
