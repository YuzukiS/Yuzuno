import { ArrowDown, ArrowRight, ArrowUp } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { useLanguage } from "../i18n";
import { projectColour } from "../project-groups";
import { useTimeDisplay } from "../time-preferences";
import { Tip, TipText } from "../Tip";
import type { Agent } from "../types";
import { projectDomId, unreadChange } from "./brief-layout";
import { absolute, relative, shortDate } from "./format";
import { homeText } from "./home-text";
import { NeedsIcon, needsTitle, needsYouKey } from "./NeedsYou";
import { GLANCE_DAY_MS, GLANCE_LIST, glanceLine, glanceText, projectGlance, type Glance, type GlanceLine } from "./project-glance";
import { authorOf } from "./request-blocks";
import type { NeedsYouItem, ProjectPanel, Section } from "./types";
import "./project-glance.css";

/**
 * Each project at a glance on the whole of Home (YN-86 §2.1), in Project
 * Priority: the one thing its state puts first (R-54, YN-239 design 10 "按状态选重点",
 * project-glance.ts `GlanceFocus`): what waits for the user, each opening where it is answered; else the work going
 * on, the card that says what it is and its newest result; else the reports of the last day; else what changed in it;
 * else what the project said last, dated. A project keeps its place whichever it is. The whole card opens the
 * project's page, as its Open project button does for the keyboard; a card named on it opens the page at that card.
 * Nothing here is answered or marked.
 */
export function ProjectGlance({
  panels,
  needsYou,
  agentsOf,
  reorder,
  onOpen,
  onNeeds,
}: {
  /** The projects in Home's order. */
  panels: ProjectPanel[];
  needsYou: NeedsYouItem[];
  /** A project's open Agents, its executors among them. */
  agentsOf: (projectId: string) => Agent[];
  /** While the user reorders: each project's arrows, unavailable while the order saves. */
  reorder: { busy: boolean; move: (index: number, by: -1 | 1) => void } | null;
  onOpen: (projectId: string, sectionKey?: string) => void;
  /** Where an item of Needs you is answered, as Needs you itself goes there. */
  onNeeds: (item: NeedsYouItem) => void;
}) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const t = homeText(language);
  // A click on the card opens its page; one on a control in it, or in the work it lists, does what that does.
  const openFrom = (projectId: string) => (event: MouseEvent<HTMLElement>) => {
    if ((event.target as Element).closest("button, a, summary, details, input, textarea, select")) return;
    onOpen(projectId);
  };
  const when = (at: string) => (
    <Tip content={<TipText title={absolute(at, time)} />}>
      <time dateTime={at}>{relative(at, language)}</time>
    </Tip>
  );
  /** A line older than the last day says the day its facts are from; one out of date sooner, how long ago. */
  const dated = (line: GlanceLine) =>
    Date.now() - Date.parse(line.at) > GLANCE_DAY_MS
      ? t.glanceDated(shortDate(line.at, time), line.text)
      : line.stale
        ? t.glanceDated(relative(line.at, language), line.text)
        : line.text;
  /**
   * Cards a glance names, each opening its project's page at it: its line, else its title, and when it changed. A
   * status out of date says first when its facts are from, so it reads as what was said then, not as now.
   */
  const cards = (projectId: string, sections: readonly Section[], label: string) =>
    sections.length > 0 && (
      <ul className="project-glance-recent" aria-label={label}>
        {sections.map((section) => {
          const line = glanceLine(section);
          return (
            <li key={section.key} className={line.stale ? "is-stale" : undefined}>
              <Tip content={<TipText title={section.title} body={line.text === section.title ? undefined : line.text} />}>
                <button type="button" onClick={() => onOpen(projectId, section.key)}>
                  {unreadChange(section) && <span className="project-glance-new" aria-label={t.glanceUnread} role="img" />}
                  <span className="project-glance-card">{line.stale ? dated(line) : line.text}</span>
                </button>
              </Tip>
              {!line.stale && when(section.updatedAt)}
            </li>
          );
        })}
      </ul>
    );
  /** What a glance puts first, and the card it comes from, which opens its project's page at that card. */
  const sourced = (projectId: string, text: string, source: Section) => (
    <div className="project-glance-line">
      <p><strong>{text}</strong></p>
      <button type="button" className="project-glance-source" onClick={() => onOpen(projectId, source.key)}>
        {t.glanceSource(authorOf(source), source.title)}
      </button>
    </div>
  );
  const lead = (text: string) => (
    <div className="project-glance-line">
      <p><strong>{text}</strong></p>
    </div>
  );
  /** Core's facts of its work, each only when it holds, and what a state adds after them. */
  const factsOf = ({ facts }: Glance, extra?: ReactNode) => {
    const executors = [facts.running ? t.glanceRunning(facts.running) : "", facts.queued ? t.glanceQueued(facts.queued) : ""]
      .filter(Boolean)
      .join(" · ");
    if (!executors && !facts.jobs && !facts.jobsWaiting && !facts.errors && !extra) return null;
    return (
      <p className="project-glance-facts">
        {executors && (
          <span>
            <span className={`status-dot ${facts.running ? "working" : "waiting"}`} aria-hidden />
            {t.glanceExecutors(executors)}
          </span>
        )}
        {facts.jobs > 0 && <span>{t.glanceJobs(facts.jobs)}</span>}
        {facts.jobsWaiting > 0 && <span>{t.glanceJobsWaiting(facts.jobsWaiting)}</span>}
        {facts.errors > 0 && <span className="is-error">{t.glanceErrors(facts.errors)}</span>}
        {extra}
      </p>
    );
  };
  const more = (count: number, text: (count: number) => string) => count > 0 && <p className="project-glance-more">{text(count)}</p>;
  function focusOf(projectId: string, glance: Glance) {
    const { focus } = glance;
    switch (focus.kind) {
      case "needs":
        return (
          <>
            {lead(t.glanceNeeds(focus.items.length))}
            <ul className="project-glance-recent" aria-label={t.glanceNeedsList}>
              {focus.items.slice(0, GLANCE_LIST).map((item) => (
                <li key={needsYouKey(item)}>
                  <button type="button" onClick={() => onNeeds(item)}>
                    <NeedsIcon item={item} size={12} />
                    <span className="project-glance-card">{needsTitle(item)}</span>
                  </button>
                  {when(item.since)}
                </li>
              ))}
            </ul>
            {more(focus.items.length - GLANCE_LIST, t.glanceNeedsMore)}
            {factsOf(glance)}
          </>
        );
      case "working":
        // The card that says what the work is heads it once, as its source; not again among the cards under it.
        return (
          <>
            {focus.source && focus.headline ? sourced(projectId, focus.headline, focus.source) : lead(focus.headline ?? t.glanceAtWork)}
            {factsOf(glance)}
            {focus.eta && <p className="project-glance-more">{t.glanceEta(absolute(focus.eta, time))}</p>}
            {cards(
              projectId,
              [focus.basis === focus.source ? null : focus.basis, focus.result].filter((s): s is Section => !!s),
              t.glanceBasis,
            )}
            <details className="home-replied-details project-glance-work">
              <summary>{t.glanceWork}</summary>
              <ul>
                {focus.work.map((work, index) => (
                  <li key={index}>
                    <span className="project-glance-card">
                      {work.kind === "executor" ? work.task ?? work.name : work.agent ? `${work.name} · ${work.agent}` : work.name}
                    </span>
                    <span className="project-glance-state">
                      {work.running ? t.glanceWorkRunning : work.kind === "executor" ? t.glanceWorkQueued : t.glanceJobWaiting}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          </>
        );
      case "reports":
        return (
          <>
            {lead(t.glanceReports(focus.reports.length))}
            {factsOf(glance)}
            {cards(projectId, focus.reports.slice(0, GLANCE_LIST), t.glanceReportsList)}
            {more(focus.reports.length - GLANCE_LIST, t.glanceMore)}
          </>
        );
      case "updated": {
        const { line } = focus;
        const changed = focus.changed.filter((section) => section.key !== line?.section.key);
        return (
          <>
            {line ? sourced(projectId, dated(line), line.section) : lead(t.glanceChanged)}
            {factsOf(glance)}
            {cards(projectId, changed.slice(0, GLANCE_LIST), t.glanceChanged)}
          </>
        );
      }
      case "settled": {
        const { line } = focus;
        return (
          <>
            {lead(line ? dated(line) : t.glanceNoCards)}
            {factsOf(
              glance,
              <>
                {line && <span>{t.glanceNoChange}</span>}
                <span>{t.glanceIdle}</span>
                {line && (
                  <Tip content={<TipText title={line.section.title} />}>
                    <button type="button" className="project-glance-link" onClick={() => onOpen(projectId, line.section.key)}>
                      {t.glanceOpenLine}
                    </button>
                  </Tip>
                )}
              </>,
            )}
          </>
        );
      }
    }
  }
  return (
    <section className="project-glance-list" aria-labelledby="home-projects-title">
      <h2 className="project-glance-title" id="home-projects-title">
        {t.glanceTitle}
        <span className="project-glance-count">{t.glanceCount(panels.length)}</span>
        <span className="project-glance-note">{t.glanceNote}</span>
      </h2>
      {panels.length === 0 ? (
        <p className="home-note home-empty">{t.noProjects}</p>
      ) : (
        <div className="project-glance-grid">
          {panels.map((panel, index) => {
            const id = panel.project.id;
            const name = panel.project.name;
            const glance = projectGlance(panel, needsYou, agentsOf(id));
            const arrows = reorder && (
              // Unavailable while the order saves, or at the end it would move past, an arrow says so but stays
              // focusable, so the one just pressed keeps the focus (T-19 HM:H7).
              <span className="home-reorder" role="group" aria-label={t.move(name)}>
                <button
                  type="button"
                  className="icon-button"
                  data-move="up"
                  aria-label={t.moveUp(name)}
                  aria-disabled={index === 0 || reorder.busy || undefined}
                  onClick={() => { if (index > 0 && !reorder.busy) reorder.move(index, -1); }}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  data-move="down"
                  aria-label={t.moveDown(name)}
                  aria-disabled={index === panels.length - 1 || reorder.busy || undefined}
                  onClick={() => { if (index < panels.length - 1 && !reorder.busy) reorder.move(index, 1); }}
                >
                  <ArrowDown size={14} />
                </button>
              </span>
            );
            return (
              <article
                key={id}
                id={projectDomId(id)}
                className="project-glance"
                data-glance-project={id}
                data-glance-focus={glance.focus.kind}
                onClick={openFrom(id)}
              >
                <header className="project-glance-head">
                  <span className="project-dot" style={{ background: projectColour(id) }} aria-hidden />
                  <h3>{name}</h3>
                  <span className="home-panel-chips">
                    {glance.needs > 0 && <span className="home-chip is-attention">{t.needCount(glance.needs)}</span>}
                    {glance.unseen > 0 && <span className="home-chip is-new">{t.newCount(glance.unseen)}</span>}
                  </span>
                  {arrows}
                </header>
                {focusOf(id, glance)}
                <button type="button" className="project-glance-open" aria-label={t.openProject(name)} onClick={() => onOpen(id)}>
                  {t.glanceOpen}
                  <ArrowRight size={13} aria-hidden />
                </button>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
