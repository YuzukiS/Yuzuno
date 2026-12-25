import { ArrowDown, ArrowRight, ArrowUp, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useLanguage } from "../i18n";
import { projectColour } from "../project-groups";
import { Tip, TipText } from "../Tip";
import { projectDomId } from "./brief-layout";
import { homeText } from "./home-text";
import { projectSummary } from "./project-summary";
import type { ProjectPanel } from "./types";
import { useProjectSummaries, type SummaryEntry } from "./useProjectSummaries";
import "./project-list.css";

type Text = ReturnType<typeof homeText>;

/**
 * The projects on the whole of Home (R-70, the approved design: "总首页只放 Needs you 和固定顺序的项目名"): each one a
 * card in Project Priority, the whole card the way to its page. Under its name, its requests as its page counts them
 * (R-115, design D): a bar of those that need the user, those waiting on a condition and the rest in progress, then
 * how many are open and each part, in numbers. No request's title, nor where it is on Home: what waits for the user
 * is Needs you's alone, above. While the user reorders, each card has its arrows.
 */
export function ProjectList({
  panels,
  reorder,
  onOpen,
  workspaceId,
  summaries,
  refreshes,
}: {
  /** The projects in Home's order. */
  panels: ProjectPanel[];
  /** While the user reorders: each project's arrows, unavailable while the order saves. */
  reorder: { busy: boolean; move: (index: number, by: -1 | 1) => void } | null;
  onOpen: (projectId: string) => void;
  workspaceId: string;
  /** Each card reads its project's requests (not in the design preview, which has no Core). */
  summaries: boolean;
  /** The user's Refresh on Home, counted: each one reads every project's requests again. */
  refreshes: number;
}) {
  const t = homeText(useLanguage());
  const order = useMemo(() => panels.map((panel) => panel.project.id), [panels]);
  const { entries, retry, refresh } = useProjectSummaries(workspaceId, order, summaries);
  const pressed = useRef(refreshes);
  useEffect(() => {
    if (pressed.current === refreshes) return;
    pressed.current = refreshes;
    refresh();
  }, [refreshes, refresh]);
  return (
    <section className="project-list" aria-labelledby="home-projects-title">
      <h2 className="project-list-title" id="home-projects-title">
        {t.projectsTitle}
        <span className="project-list-note">{t.projectsNote}</span>
      </h2>
      {panels.length === 0 ? (
        <p className="home-note home-empty">{t.noProjects}</p>
      ) : (
        <ol className="project-list-rows">
          {panels.map((panel, index) => (
            <ProjectRow
              key={panel.project.id}
              panel={panel}
              entry={entries ? (entries.get(panel.project.id) ?? null) : undefined}
              onOpen={onOpen}
              onRetry={retry}
              t={t}
              arrows={reorder && (
                // Unavailable while the order saves, or at the end it would move past, an arrow says so but stays
                // focusable, so the one just pressed keeps the focus (T-19 HM:H7).
                <span className="home-reorder" role="group" aria-label={t.move(panel.project.name)}>
                  <button
                    type="button"
                    className="icon-button"
                    data-move="up"
                    aria-label={t.moveUp(panel.project.name)}
                    aria-disabled={index === 0 || reorder.busy || undefined}
                    onClick={() => { if (index > 0 && !reorder.busy) reorder.move(index, -1); }}
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    data-move="down"
                    aria-label={t.moveDown(panel.project.name)}
                    aria-disabled={index === panels.length - 1 || reorder.busy || undefined}
                    onClick={() => { if (index < panels.length - 1 && !reorder.busy) reorder.move(index, 1); }}
                  >
                    <ArrowDown size={14} />
                  </button>
                </span>
              )}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

/** What a card says of its project's requests: a state with no numbers, or the numbers. */
type Look =
  | { kind: "reading" }
  | { kind: "failed" }
  | { kind: "empty"; text: string }
  | { kind: "open"; open: number; needs: number; doing: number; waiting: number; read: number; limited: boolean };

/**
 * One project's card. `entry`: its requests as read (null before its first read), or undefined where cards read none
 * (its name alone, as before R-115).
 */
function ProjectRow({ panel, entry, onOpen, onRetry, t, arrows }: {
  panel: ProjectPanel;
  entry: SummaryEntry | null | undefined;
  onOpen: (projectId: string) => void;
  onRetry: (projectId: string) => void;
  t: Text;
  arrows: ReactNode;
}) {
  const { id, name } = panel.project;
  const read = entry?.read ?? null;
  const { sections, teamSections } = panel.brief;
  const summary = useMemo(
    () => (read ? projectSummary(read, teamSections ? [...sections, ...teamSections] : sections) : null),
    [read, sections, teamSections],
  );
  const look: Look | null =
    entry === undefined ? null
      : !summary ? (entry?.failed ? { kind: "failed" } : { kind: "reading" })
        // Never a request: the page lists none and has no more (design D §4).
        : summary.read === 0 && !summary.limited ? { kind: "empty", text: t.summaryNoRequests }
          // None open among those read: all of them only when every request was read.
          : summary.open === 0 ? { kind: "empty", text: summary.limited ? t.summaryNoneRead(summary.read) : t.summaryNoneOpen }
            : { kind: "open", ...summary };
  const said = look ? lookWords(look, t) : [];
  return (
    <li id={projectDomId(id)} className="project-list-row" data-project-row={id}>
      <span className={`project-list-card${look?.kind === "failed" ? " has-retry" : ""}`} data-summary={look?.kind}>
        <button
          type="button"
          className="project-list-open"
          aria-label={said.length ? t.projectSummaryLabel(name, said) : t.openProject(name)}
          onClick={() => onOpen(id)}
        >
          <span className="project-list-head">
            <span className="project-dot" style={{ background: projectColour(id) }} aria-hidden />
            {/* Its whole name, when the card cuts it; the button's label already says it. */}
            <Tip content={<TipText title={name} />} cut describe={false}>
              <span className="project-list-name">{name}</span>
            </Tip>
            <ArrowRight size={13} aria-hidden className="project-list-go" />
          </span>
          {look && <SummaryBody look={look} t={t} />}
        </button>
        {look?.kind === "failed" && (
          <button type="button" className="project-list-retry" aria-label={t.summaryRetryLabel(name)} onClick={() => onRetry(id)}>
            {t.summaryRetry}
          </button>
        )}
        {/* Its arrows inside its own card (R-126 H-01), never between it and the next. */}
        {arrows}
      </span>
    </li>
  );
}

/** The card's words in the order shown, for its name (its accessible label). */
function lookWords(look: Look, t: Text): string[] {
  if (look.kind === "reading") return [t.summaryReading];
  if (look.kind === "failed") return [t.summaryFailed];
  if (look.kind === "empty") return [look.text];
  return [
    look.limited ? t.summaryOpenAtLeast(look.open) : t.summaryOpen(look.open),
    ...(look.needs ? [t.summaryNeeds(look.needs)] : []),
    ...(look.doing ? [t.summaryDoing(look.doing)] : []),
    ...(look.waiting ? [t.summaryWaiting(look.waiting)] : []),
    ...(look.limited ? [t.summaryCounted(look.read)] : []),
  ];
}

function SummaryBody({ look, t }: { look: Look; t: Text }) {
  if (look.kind === "reading") return <span className="project-summary-note is-reading">{t.summaryReading}</span>;
  if (look.kind === "failed")
    return (
      <span className="project-summary-note project-summary-failed">
        <TriangleAlert size={14} aria-hidden />
        <span>{t.summaryFailed}</span>
      </span>
    );
  if (look.kind === "empty")
    return (
      <>
        <span className="project-summary-bar is-empty" aria-hidden />
        <span className="project-summary-note">{look.text}</span>
      </>
    );
  // In progress is the page's whole group; its light part is what does not wait on a condition, and its key has no
  // swatch when every one of them waits.
  const rest = look.doing - look.waiting;
  const parts = ([["needs", look.needs], ["waiting", look.waiting], ["doing", rest]] as const).filter(([, n]) => n > 0);
  return (
    <>
      <span className="project-summary-bar" aria-hidden>
        {parts.map(([part, n]) => (
          <span key={part} className={`project-summary-part is-${part}`} style={{ flexGrow: n }} />
        ))}
      </span>
      <span className="project-summary-legend">
        <span className="project-summary-total">{look.limited ? t.summaryOpenAtLeast(look.open) : t.summaryOpen(look.open)}</span>
        {look.needs > 0 && (
          <span className="project-summary-key is-needs">
            <span className="project-summary-swatch is-needs" aria-hidden />
            {t.summaryNeeds(look.needs)}
          </span>
        )}
        {look.doing > 0 && (
          <span className="project-summary-key">
            {rest > 0 && <span className="project-summary-swatch is-doing" aria-hidden />}
            {t.summaryDoing(look.doing)}
          </span>
        )}
        {look.waiting > 0 && (
          <span className="project-summary-key">
            <span className="project-summary-swatch is-waiting" aria-hidden />
            {t.summaryWaiting(look.waiting)}
          </span>
        )}
      </span>
      {look.limited && <span className="project-summary-note">{t.summaryCounted(look.read)}</span>}
    </>
  );
}
