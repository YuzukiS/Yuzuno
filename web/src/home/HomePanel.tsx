import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLanguage, useStrings } from "../i18n";
import { useTimeDisplay } from "../time-preferences";
import { Check, ChevronRight, Github, History, MessageSquareReply, Workflow } from "lucide-react";
import { api, post } from "../api";
import type { OpenedService, ProjectService } from "../ProjectServices";
import { OpenChoice } from "../portal/OpenChoice";
import { proveServicePort, type PortalTarget } from "../portal/portal-state";
import { serviceIdle } from "../portal/service-lifecycle";
import { openJobs } from "../Jobs";
import type { Agent } from "../types";
import { CardReply, cardReplySlot, hasCardReply } from "./CardReply";
import { absolute, relative } from "./format";
import { readLinkedRepositories, type LinkedRepositories } from "./home-api";
import { homeText } from "./home-text";
import { RepoActivity } from "./RepoActivity";
import { SectionBody } from "./SectionBody";
import type { useHistoryPages } from "./history-pages";
import { HistoryBodyState } from "./HistoryBodyState";
import type { ProjectPanel, Section } from "./types";
import "./home-editors.css";
import { Tip, TipText } from "../Tip";
import { ReplyAnswer } from "../home-reply/HomeReply";
import { withoutFormIds } from "./AskReply";
import { answerShown, optionsThen } from "./answer-card";
import { answeredByChoice } from "./DesignationProposal";

/*
 * A Project's facts, as its panel and its page on Home show them (YN-86
 * §2.2): its Agents and their work, its repositories and its 30-day history.
 * The page's requests are RequestBlocks.tsx's (YN-212).
 */

/**
 * Linked repositories (T-18; the design's layout A, YN-8 S7): each one's
 * line, then its open PRs grouped by what they need, its recent commits
 * folded under them. Linking repositories, their sync and the merge queue
 * switch are in Settings › Projects, which Manage in Settings opens. A
 * project without any repository shows nothing.
 */
export function RepoBlock({ projectId, readOnly, onManage }: { projectId: string; readOnly: boolean; onManage: () => void }) {
  const t = useStrings(homeText);
  const [page, setPage] = useState<LinkedRepositories | null>(null);
  useEffect(() => {
    if (readOnly) return;
    const controller = new AbortController();
    readLinkedRepositories(projectId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && Array.isArray(value.repositories)) setPage(value);
      })
      // The block is optional: an older Core or an unreachable list hides it.
      .catch(() => {});
    return () => controller.abort();
  }, [projectId, readOnly]);
  if (!page?.repositories.length) return null;
  return (
    <section className="home-widget" aria-label="GitHub">
      <h3><Github size={13} aria-hidden /> GitHub</h3>
      <div className="home-repos">
        <RepoActivity projectId={projectId} linked={page.repositories} line lists={false} groups />
        <button type="button" className="quiet-button home-repos-manage" onClick={onManage}>
          {t.manageRepositories}
          <ChevronRight size={13} aria-hidden />
        </button>
      </div>
    </section>
  );
}

function readServices(projectId: string, signal?: AbortSignal) {
  return api<{ services?: ProjectService[] }>(`/projects/${encodeURIComponent(projectId)}/services`, { signal });
}

async function openJobService(service: ProjectService, jobId: string, t: ReturnType<typeof homeText>): Promise<Extract<PortalTarget, { kind: "service" }>> {
  const currentRun = async () => {
    const page = await readServices(service.projectId);
    const current = page.services?.find((entry) => entry.id === service.id);
    if (current?.job?.jobId !== jobId || current.job.status !== "running" || serviceIdle(current)) {
      throw new Error(t.previewRunChanged);
    }
    if (current.job.owner !== "verified") throw new Error(t.previewNotServing);
    return current;
  };
  await currentRun();
  const opened = await post<OpenedService>(`/services/${encodeURIComponent(service.id)}/open`);
  const port = opened.connection.localPort;
  if (opened.connection.state !== "available" || !port || !opened.proof) {
    throw new Error(opened.connection.reason || t.previewNotServing);
  }
  if (!(await proveServicePort(port, opened.proof))) throw new Error(t.previewUnreachable);
  const checkedAt = new Date().toISOString();
  const current = await currentRun();
  if (current.connection.state !== "available" || current.connection.localPort !== port || current.path !== opened.path) {
    throw new Error(t.previewRunChanged);
  }
  return {
    kind: "service",
    service: current,
    url: `http://127.0.0.1:${port}${current.path}`,
    browserCheckedAt: checkedAt,
    browserJobId: jobId,
    where: `${current.machineId} · ${current.port}`,
  };
}

export function ProjectJobs({ projectId, jobs, showServices }: { projectId: string; jobs: ProjectPanel["jobs"]; showServices: boolean }) {
  const t = useStrings(homeText);
  const [services, setServices] = useState<ProjectService[]>([]);
  const runningIds = jobs.filter((job) => job.status === "running").map((job) => job.id).join(",");
  useEffect(() => {
    if (!showServices || !runningIds) return;
    const controller = new AbortController();
    void readServices(projectId, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) setServices(Array.isArray(page.services) ? page.services : []);
      })
      .catch(() => { if (!controller.signal.aborted) setServices([]); });
    return () => controller.abort();
  }, [projectId, runningIds, showServices]);
  return (
    <section className="home-widget home-jobs" aria-label={t.jobs}>
      <h3><Workflow size={13} aria-hidden /> {t.jobs}</h3>
      {jobs.length ? (
        <ul>
          {jobs.map((job) => {
            const service = showServices && job.status === "running"
              ? services.find((entry) => entry.job?.jobId === job.id && entry.job.status === "running" && !serviceIdle(entry))
              : undefined;
            return (
              <li key={job.id} className={service ? "has-job-preview" : undefined}>
                <button type="button" className="home-job" onClick={() => openJobs({ source: "local", jobId: job.id })}>
                  <span className={`home-job-status status-${job.status}`}>{job.status}</span>
                  <strong>{job.name}</strong>
                  <span>{job.agentName || t.noAgent}</span>
                </button>
                {service && <OpenChoice key={service.id} buttonLabel={t.openJobPreview} prepareService={() => openJobService(service, job.id, t)} />}
              </li>
            );
          })}
        </ul>
      ) : <p className="home-note">{t.noJobs}</p>}
    </section>
  );
}

/** A History entry a reply can still refer to (T-174): its own Reply. */
function HistoryReply({ section, projectId, workspaceId, agents }: { section: Section; projectId: string; workspaceId: string; agents: Agent[] }) {
  const t = useStrings(homeText);
  const [open, setOpen] = useState(() => hasCardReply(cardReplySlot(workspaceId, projectId, section.key)));
  // Reply and the reply take each other's place: focus goes with them (T-19 HM:S7).
  const [opened, setOpened] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const closing = useRef(false);
  useLayoutEffect(() => {
    if (open || !closing.current) return;
    closing.current = false;
    button.current?.focus();
  }, [open]);
  return open ? (
    <CardReply
      section={section}
      projectId={projectId}
      workspaceId={workspaceId}
      agents={agents}
      opened={opened}
      onClose={() => {
        closing.current = true;
        setOpen(false);
      }}
    />
  ) : (
    <Tip content={<TipText title={t.replyTitle(section.owner.name)} />}>
      <button
        type="button"
        className="quiet-button"
        ref={button}
        aria-label={t.replyLabel(section.title)}
        onClick={() => {
          setOpened(true);
          setOpen(true);
        }}
      >
        <MessageSquareReply size={13} /> {t.reply}
      </button>
    </Tip>
  );
}

/** A resolved Ask's question and the user's answer, in History (YN-223). */
function HistoryAnswer({ ask: kept }: { ask: NonNullable<Section["ask"]> }) {
  const t = useStrings(homeText);
  // A designation's reply by the id chosen, in Core's meaning, never by the lead's labels (R-112 M9).
  const ask = answeredByChoice(kept, useLanguage());
  const text = withoutFormIds(ask.replyText ?? "").trim();
  const shown = answerShown(ask, text);
  return (
    <>
      <p className="home-question">{shown.question}</p>
      {shown.snapshot ? (
        <div className="home-reply home-answer-given home-history-answer" role="group" aria-label={t.yourAnswer}>
          <ReplyAnswer snapshot={shown.snapshot} />
          {/* The options as the user saw them, the chosen one marked, as its answer card's Options then shows them. */}
          {optionsThen(shown.snapshot).length > 0 && (
            <section className="home-answer-options" aria-label={t.optionsThenLabel}>
              <ul>
                {optionsThen(shown.snapshot).map((option) => (
                  <li key={option.id} aria-current={option.chosen || undefined}>
                    {option.chosen && <Check size={14} aria-hidden="true" />}
                    <span>{option.label}</span>
                    {option.chosen && <small>{t.chosenOption}</small>}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ) : (
        text && <p className="home-history-reply">{t.yourReply}{text}</p>
      )}
    </>
  );
}

export function History30({
  sections,
  total = sections.length,
  onToggle,
  pages,
  projectId,
  reply,
}: {
  sections: Section[];
  total?: number;
  onToggle?: (open: boolean) => void;
  pages?: ReturnType<typeof useHistoryPages>;
  projectId: string;
  /** Not in the design preview: who can be replied to, and which entries a reply may refer to. */
  reply?: { workspaceId: string; agents: Agent[]; referable: Section[] };
}) {
  const time = useTimeDisplay();
  const language = useLanguage();
  const t = homeText(language);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  if (!total) return null;
  return (
    <details className="home-history" onToggle={(event) => onToggle?.(event.currentTarget.open)}>
      <summary>
        <History size={13} /> {t.history} · {total}
      </summary>
      <ul>
        {sections.map((section) => {
          const id = `${section.key}:${section.version}`;
          return (
            <li key={id}>
              <details
                onToggle={(event) => {
                  const shown = (event.currentTarget as HTMLDetailsElement).open;
                  setOpen((current) => {
                    const next = new Set(current);
                    if (shown) next.add(id);
                    else next.delete(id);
                    return next;
                  });
                }}
              >
                <summary>
                  <span className={`home-kind kind-${section.kind}`}>{t.historyKind[section.kind]}</span>
                  {section.title}
                  <small>
                    {section.owner.name} · <Tip content={<TipText title={absolute(section.updatedAt, time)} />}><span>{relative(section.updatedAt, language)}</span></Tip>
                  </small>
                </summary>
                {/* Read only when opened: history never costs the live view. */}
                {open.has(id) && (
                  <>
                    {/* A resolved ask keeps its question and the user's answer: as the user gave it to that question
                        when Core kept it (YN-223), else the reply as sent, without a form's line of IDs. In Home's history
                        index both come with the entry read whole, as it is opened (YN-221 S2). */}
                    {section.ask && !section.bodyOmitted && <HistoryAnswer ask={section.ask} />}
                    {section.bodyOmitted ? (
                      <HistoryBodyState projectId={projectId} section={section} />
                    ) : (
                      <SectionBody section={section} projectId={projectId} />
                    )}
                    {reply?.referable.includes(section) && (
                      <HistoryReply section={section} projectId={projectId} workspaceId={reply.workspaceId} agents={reply.agents} />
                    )}
                  </>
                )}
              </details>
            </li>
          );
        })}
      </ul>
      {pages?.reading && <p role="status">{t.reading}</p>}
      {pages?.failed
        ? <p role="alert">{t.historyPageFailed} <button type="button" className="quiet-button" onClick={pages.retry}>{t.historyBody.retry}</button></p>
        : pages?.nextCursor && <button type="button" className="quiet-button" disabled={pages.reading} onClick={pages.more}>{t.olderHistory}</button>}
    </details>
  );
}
