import { reportLine } from "./request-blocks.ts";
import type { HomeData, NeedsYouResult, SuggestedFollowUps } from "./types";

/**
 * What a request delivered, in a line (YN-241): a report as its project's page says it (its conclusion's first
 * sentence, request-blocks.ts `reportLine`) where Home's read has that report, else its title; an answer, a note, a PR
 * or a release as Core named it.
 */
export function resultLine(result: NeedsYouResult | null | undefined, data: HomeData | null, projectId: string | null): string | null {
  if (!result) return null;
  if (result.kind === "answer" || result.kind === "note") return result.text || null;
  if (result.kind === "pr" || result.kind === "release") return result.title || result.url || null;
  const report = result;
  const panel = data?.projects.find((p) => p.project.id === projectId);
  const sections = [...(panel?.brief.sections ?? []), ...(panel?.brief.history ?? [])];
  const section = sections.find((s) => s.id === report.sectionId && s.version === report.version && !s.bodyOmitted)
    ?? sections.find((s) => s.key === report.key && s.version === report.version && !s.bodyOmitted);
  return (section ? reportLine(section) : null) || report.title || null;
}

/**
 * The name of what a request delivered (R-70), the words that open it from its acceptance: a report's title, a PR's or a
 * release's title (else its address). An answer or a note has none: its words are its line, and there is nothing to open.
 */
export function deliverableName(result: NeedsYouResult | null | undefined): string | null {
  if (!result) return null;
  if (result.kind === "report") return result.title || null;
  if (result.kind === "pr" || result.kind === "release") return result.title || result.url || null;
  return null;
}

/** A PR's or a release's address, only as an https link: anything else is said, never opened. */
export const deliverableHref = (url: string | null | undefined): string | null => (url && /^https:\/\//i.test(url) ? url : null);

/** At most this many suggested follow-ups are shown: Core's limit (collaboration_store/suggested_follow_ups.rs, R-72). */
export const MOST_SUGGESTIONS = 2;

/**
 * The suggested follow-ups to show (R-72): Core's, each trimmed, the blank and the repeated left out, at most
 * MOST_SUGGESTIONS; none from an older Core or for a delivery that suggested none.
 */
export function suggestedItems(suggested: SuggestedFollowUps | null | undefined): string[] {
  const items: string[] = [];
  const given: unknown = suggested?.items;
  for (const item of Array.isArray(given) ? given : []) {
    const words = typeof item === "string" ? item.trim() : "";
    if (words && !items.includes(words)) items.push(words);
    if (items.length === MOST_SUGGESTIONS) break;
  }
  return items;
}
