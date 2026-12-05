import { unreadChange } from "./brief-layout.ts";
import { sectionSummary } from "./card-summary.ts";
import { projectLine, splitLead } from "./request-blocks.ts";
import { projectUnseen } from "./unseen.ts";
import type { NeedsYouItem, ProjectPanel, Section } from "./types";

/** An open Agent as a glance reads it: its executor's state and task, as the rail's executor group counts them (ExecutorRail.tsx). */
type ExecutorLike = {
  name?: string;
  executor?: { state?: string; task?: { id: string; title: string; shortName?: string | null } | null } | null;
};

/** What a line on a glance says, the card it comes from, when that card's facts are from, and whether it is out of date. */
export type GlanceLine = { section: Section; text: string; at: string; stale: boolean };

/**
 * One piece of work going on in the project: an executor running or queued (`task` its task's key and name), or one of
 * its live Jobs (`task` the task it is for, as Core names it).
 */
export type GlanceWork =
  | { kind: "executor"; name: string; task: string | null; taskId: string | null; running: boolean }
  | { kind: "job"; name: string; agent: string | null; taskId: string | null; running: boolean };

/**
 * The one thing a project's glance puts first (R-54, YN-239 design 10 "按状态选重点"), the first of these that holds:
 * what waits for the user, else the work going on with its basis and newest result, else the reports of the last day
 * the user has not read, else the cards that changed in it, else the project's last conclusion with its date. The
 * project keeps its place on Home whichever it is; only what its card says changes.
 */
export type GlanceFocus =
  /** Core's Needs you for the project, in Core's order: each opens where it is answered. */
  | { kind: "needs"; items: NeedsYouItem[] }
  /**
   * Executors or Jobs at work, running before queued, executors before Jobs (`work`). `basis` is what it rests on: the
   * card of the task the work is for, else the project's own status. Only a task's card still current says what the
   * work is (`headline`, its first sentence, with that card as its `source`) and when it ends (`eta`, while ahead);
   * otherwise the work itself does: the task an executor runs, else a Job and its task, and `source` is null. A
   * project's status may be old or out of date ("waiting for you" long after it was answered), so it never says either;
   * out of date, it is a basis with the date of its facts. `result` is the newest unread report of the last day.
   */
  | {
      kind: "working";
      headline: string | null;
      source: Section | null;
      basis: Section | null;
      eta: string | null;
      result: Section | null;
      work: GlanceWork[];
    }
  /** Reports changed in the last day the user has not read, newest first. */
  | { kind: "reports"; reports: Section[] }
  /** Cards changed in the last day, newest first, after what the project says now. */
  | { kind: "updated"; line: GlanceLine | null; changed: Section[] }
  /**
   * Nothing changed in the last day: what the project said last, with the date its facts are from (its lead's status,
   * stale or not, else its newest report, else its newest card); null with no card.
   */
  | { kind: "settled"; line: GlanceLine | null };

/**
 * One project at a glance on the whole of Home (YN-86 §2.1): every value is
 * read from Home's read of Core and the Workspace's Agents, never written by
 * an Agent for it and never kept here.
 */
export type Glance = {
  /** Core's Needs you for this project: open Asks, approvals, questions and the executors the user dispatched. */
  needs: number;
  /** The cards the user has not read, as the project's page counts them (unseen.ts). */
  unseen: number;
  facts: {
    running: number;
    queued: number;
    /** The project's Jobs running now (Core's live Jobs whose status is running). */
    jobs: number;
    /** Its other live Jobs: queued, or holding their place without running. */
    jobsWaiting: number;
    /** Its Agents' errors, as its page lists them. */
    errors: number;
  };
  focus: GlanceFocus;
};

/** How many cards a glance lists under its first line: the needs, reports or changes past it are counted, not listed. */
export const GLANCE_LIST = 3;
/** The design's "last day" (design 10, 03 "一日更新"): what changed within it is new on a glance, before it settled. */
export const GLANCE_DAY_MS = 86_400_000;

const time = (at: string | null | undefined) => {
  const parsed = at ? Date.parse(at) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
};
const newestFirst = (a: Section, b: Section) => time(b.updatedAt) - time(a.updatedAt);

/** A card's line: its conclusion's first sentence (request-blocks.ts `splitLead`, as a request's result says it), else its title. */
export const glanceText = (section: Section) => splitLead(sectionSummary(section))?.head || section.title;

/** A line from a card, dated by when its facts are from: a status's asOf, else when it was written. */
export const glanceLine = (section: Section): GlanceLine => ({
  section,
  text: glanceText(section),
  at: section.status?.asOf || section.updatedAt,
  stale: !!section.status?.stale,
});

/**
 * A project's glance from its panel in Home's read, Core's Needs you for it
 * and its open Agents. The counts are the ones a project's panel showed
 * (Core's Needs you for the project, projectUnseen) and its page shows.
 */
export function projectGlance(
  panel: ProjectPanel,
  needsYou: readonly NeedsYouItem[],
  agents: readonly ExecutorLike[],
  now = Date.now(),
): Glance {
  const sections = panel.brief.sections.filter((section) => !section.history);
  const needing = needsYou.filter((item) => item.projectId === panel.project.id);
  const unseen = projectUnseen(panel);
  const atWork = (agent: ExecutorLike) => {
    const state = agent.executor?.state;
    return state === "running" || state === "delivering" ? "running" : state === "queued" || state === "starting" ? "queued" : null;
  };
  const executors = agents.flatMap((agent) => {
    const state = atWork(agent);
    return state ? [{ agent, running: state === "running" }] : [];
  });
  const running = executors.filter((e) => e.running).length;
  const queued = executors.length - running;
  const jobs = panel.jobs.filter((job) => job.status === "running").length;
  const facts = { running, queued, jobs, jobsWaiting: panel.jobs.length - jobs, errors: panel.errors.length };
  // Core keeps cards from members who don't edit Home in teamSections; a lead's are these, or any when the project
  // names no leads. The project's own word is its lead's newest status bound to no task, as its page's head says it.
  const editors = panel.contentEditors?.editorAgentIds ?? null;
  const said = projectLine(sections, editors);
  const report = sections.filter((section) => section.kind === "report").sort(newestFirst)[0];
  const conclusion = said ? glanceLine(said) : report ? glanceLine(report) : null;
  const lastDay = (section: Section) => {
    const age = now - time(section.updatedAt);
    return age >= 0 && age <= GLANCE_DAY_MS;
  };
  const newReports = sections.filter((section) => section.kind === "report" && unreadChange(section) && lastDay(section)).sort(newestFirst);

  let focus: GlanceFocus;
  if (needing.length) {
    focus = { kind: "needs", items: needing };
  } else if (executors.length || panel.jobs.length) {
    const work: GlanceWork[] = [
      ...executors.map(({ agent, running }): GlanceWork => {
        const task = agent.executor?.task;
        return { kind: "executor", name: agent.name || task?.id || "", task: task ? `${task.id} · ${task.shortName || task.title}` : null, taskId: task?.id ?? null, running };
      }),
      ...panel.jobs.map((job): GlanceWork => ({ kind: "job", name: job.name, agent: job.agentName, taskId: job.taskRef ?? null, running: job.status === "running" })),
    ].sort((a, b) => Number(b.running) - Number(a.running));
    // The first of their tasks with a card of its own: that card, at the task's own key before its sub-topics.
    const cardOf = (task: string) => {
      const own = sections.filter((section) => section.kind !== "ask" && section.card?.task.id === task).sort(newestFirst);
      return own.find((section) => section.key === task.toLowerCase()) ?? own[0];
    };
    const taskCard = work.map((w) => (w.taskId ? cardOf(w.taskId) : undefined)).find(Boolean) ?? null;
    const current = taskCard && !taskCard.status?.stale ? taskCard : null;
    const first = work[0];
    const named = first.kind === "executor" ? first.task || first.name : first.taskId ? `${first.taskId} · ${first.name}` : first.name;
    const basis = taskCard ?? said;
    focus = {
      kind: "working",
      headline: current ? glanceText(current) : named || null,
      source: current,
      basis,
      eta: current?.time?.eta && time(current.time.eta) > now ? current.time.eta : null,
      result: newReports.find((section) => section.key !== basis?.key) ?? null,
      work,
    };
  } else if (newReports.length) {
    focus = { kind: "reports", reports: newReports };
  } else if (sections.some(lastDay)) {
    focus = { kind: "updated", line: conclusion, changed: sections.filter(lastDay).sort(newestFirst) };
  } else {
    // No status or report to say it: the newest card, dated, is what the project has; none without a card.
    const last = [...sections].sort(newestFirst)[0];
    focus = { kind: "settled", line: conclusion ?? (last ? glanceLine(last) : null) };
  }
  return {
    needs: needing.length,
    unseen,
    facts,
    focus,
  };
}
