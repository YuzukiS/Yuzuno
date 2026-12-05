import { reportLine } from "./request-blocks.ts";
import type { HomeData, NeedsYouResult } from "./types";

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
