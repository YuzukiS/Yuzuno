import { ArrowDown, ArrowRight, ArrowUp } from "lucide-react";
import { useLanguage } from "../i18n";
import { projectColour } from "../project-groups";
import { projectDomId } from "./brief-layout";
import { homeText } from "./home-text";
import type { ProjectPanel } from "./types";
import "./project-list.css";

/**
 * The projects on the whole of Home (R-70, the approved design: "总首页只放 Needs you 和固定顺序的项目名"): each one a
 * row in Project Priority, its name the way to its page. What waits for the user is Needs you's alone, above, so a
 * project row repeats none of it; how a project stands, its requests and its reports are on its page. While the user
 * reorders, each row has its arrows.
 */
export function ProjectList({
  panels,
  reorder,
  onOpen,
}: {
  /** The projects in Home's order. */
  panels: ProjectPanel[];
  /** While the user reorders: each project's arrows, unavailable while the order saves. */
  reorder: { busy: boolean; move: (index: number, by: -1 | 1) => void } | null;
  onOpen: (projectId: string) => void;
}) {
  const t = homeText(useLanguage());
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
          {panels.map((panel, index) => {
            const id = panel.project.id;
            const name = panel.project.name;
            return (
              <li key={id} id={projectDomId(id)} className="project-list-row" data-project-row={id}>
                <button type="button" className="project-list-open" aria-label={t.openProject(name)} onClick={() => onOpen(id)}>
                  <span className="project-dot" style={{ background: projectColour(id) }} aria-hidden />
                  <span className="project-list-name">{name}</span>
                  <ArrowRight size={13} aria-hidden className="project-list-go" />
                </button>
                {reorder && (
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
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
