import { useEffect, useMemo, useRef, useState } from "react";
import { AlarmClock, LoaderCircle } from "lucide-react";
import { errorText } from "../api";
import { readRefreshes, type RefreshItem } from "../brief-refreshes";
import { useLanguage, useStrings } from "../i18n";
import { useTimeDisplay } from "../time-preferences";
import type { OpenDeliveredReport } from "./DeliverableLine";
import { readRefreshIssues } from "./home-api";
import { homeText } from "./home-text";
import { projectSchedules, scheduleLine } from "./project-schedules";
import { refreshDateTime } from "./refresh-state";
import type { Section } from "./types";

/** The last list read, for the Workspace it was read in: a Project's page opened next shows its own part at once,
 * and reads the list again. Never another Workspace's. */
let kept: { workspaceId: string; items: RefreshItem[] } | null = null;

/**
 * Core's list of every refresh (GET /api/brief-refreshes), read when the page opens and again each time Core says a
 * refresh may have changed (`revision`: its send, settle or pause, a card's change, a reconnect), never on a timer.
 * A read asked for while one runs runs once after it. A read that fails keeps the last one; with none, null, and the
 * section is not shown, as with an older Core.
 */
function useRefreshList(workspaceId: string, revision: number, enabled: boolean): RefreshItem[] | null {
  const [read, setRead] = useState(() => (kept?.workspaceId === workspaceId ? kept : null));
  const request = useRef(() => {});
  useEffect(() => {
    if (!enabled || !workspaceId) return;
    let disposed = false;
    let running = false;
    let queued = false;
    const controller = new AbortController();
    const run = async () => {
      if (disposed) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      queued = false;
      try {
        const list = await readRefreshes(controller.signal);
        if (disposed) return;
        const next = { workspaceId, items: Array.isArray(list?.items) ? list.items : [] };
        kept = next;
        setRead(next);
      } catch {
        // The last read stays; none read leaves the section out.
      } finally {
        running = false;
        if (!disposed && queued) void run();
      }
    };
    request.current = run;
    return () => {
      disposed = true;
      controller.abort();
      if (request.current === run) request.current = () => {};
    };
  }, [workspaceId, enabled]);
  useEffect(() => {
    // After the render that asked for it, as RepoActivity does: the page measures itself as it first draws and may
    // move its column from the narrow page's fold to beside the requests at once, which mounts this anew. Only the
    // one that stays reads.
    const timer = window.setTimeout(() => request.current(), 0);
    return () => window.clearTimeout(timer);
  }, [workspaceId, enabled, revision]);
  return enabled && read?.workspaceId === workspaceId ? read.items : null;
}

/**
 * The Project's scheduled tasks (YN-264, R-78), after its Jobs and GitHub: each report of this Project that refreshes
 * itself, by its title, its schedule and its next run, or that it is paused and why (project-schedules.ts). A click
 * opens the report: the version on Home, or the newest Core keeps of a report the user marked seen. None: one line.
 */
export function ProjectSchedules({ projectId, workspaceId, revision, live, readOnly, onReport }: {
  projectId: string;
  workspaceId: string;
  /** Bumped when Core says a refresh may have changed. */
  revision: number;
  /** The Project's live sections as Home read them: a report on Home opens from them without another read. */
  live: readonly Section[];
  readOnly: boolean;
  onReport: OpenDeliveredReport;
}) {
  const t = useStrings(homeText);
  const language = useLanguage();
  const time = useTimeDisplay();
  const dates = useMemo(() => refreshDateTime(time), [time]);
  const items = useRefreshList(workspaceId, revision, !readOnly);
  const [opening, setOpening] = useState<number | null>(null);
  const [failed, setFailed] = useState<{ identity: number; reason: string } | null>(null);
  if (items === null) return null;
  const shown = projectSchedules(items, projectId);

  async function open(item: RefreshItem) {
    setFailed(null);
    const card = live.find((section) => section.id === item.identity);
    if (card) {
      onReport({ key: card.key, version: card.version, sectionId: item.identity });
      return;
    }
    // Not live on Home: a report the user marked seen, whose newest version History keeps.
    setOpening(item.identity);
    try {
      const issues = await readRefreshIssues(projectId, item.identity);
      const newest = issues.versions[0];
      if (!newest) throw new Error(t.scheduleNotKept);
      onReport({ key: issues.key, version: newest.version, sectionId: item.identity });
    } catch (error) {
      setFailed({ identity: item.identity, reason: errorText(error) });
    } finally {
      setOpening(null);
    }
  }

  return (
    <section className="home-widget home-schedules" aria-label={t.schedules}>
      <h3>
        <AlarmClock size={13} aria-hidden /> {t.schedules}
      </h3>
      {shown.length ? (
        <ul>
          {shown.map((item) => {
            const line = scheduleLine(item, language, dates);
            return (
              <li key={`${item.projectId}/${item.identity}`}>
                <button
                  type="button"
                  className="home-schedule"
                  data-schedule={item.identity}
                  data-paused={line.paused || undefined}
                  aria-busy={opening === item.identity || undefined}
                  onClick={() => void open(item)}
                >
                  <span className="home-schedule-head">
                    <strong>{line.title}</strong>
                    {line.paused && <span className="home-schedule-paused">{line.pausedTag}</span>}
                    {opening === item.identity && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
                  </span>
                  <span className="home-schedule-meta">{[line.schedule, line.state].filter(Boolean).join(" · ")}</span>
                </button>
                {failed?.identity === item.identity && <p className="inline-error" role="alert">{failed.reason}</p>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="home-note">{t.noSchedules}</p>
      )}
    </section>
  );
}
