import { useCallback, useEffect, useRef, useState, type ReactNode, useMemo } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogExitGhost } from "./DialogExitGhost";
import {
  ArrowLeft,
  ArrowRight,
  BriefcaseBusiness,
  Github,
  GitMerge,
  GitPullRequest,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Square,
  StepForward,
  X,
} from "lucide-react";
import { api, API_BASE, errorText, HttpError, post } from "./api";
import { readSnapshot } from "./snapshot-request";
import {
  DiskSpace,
  GpuDevices,
  maxActiveOf,
  UsageMeter,
  useMachineLoad,
  validBudget,
  WindowsJobs,
  type JobsBudgetView,
  type QueueHeadView,
} from "./JobBudget";
import type { SettingsEditor } from "./settings-catalog";
import { ArtifactsCard, ReportedLines, RunCard, PendingAnalysisRuns, TaskSpendCard, type Artifact, type Cost, type Progress } from "./JobRun";
import { ConversationReviews, openTaskReview, ReviewJobs, type ReviewOpen } from "./ReviewJobs";
import { MergeQueue, type MergeQueueOpen } from "./MergeQueue";
import { ProvenanceCard } from "./Provenance";
import type { Agent, Project } from "./types";
import { SendToAgentButton, startHandoffDrag } from "./SendToAgent";
import type { HandoffSource } from "./handoff";
import "./jobs.css";
import {
  CiJobs,
  ConversationCi,
  runActive,
  useConversationCi,
  type CiOpen,
  type Run,
} from "./CiJobs";
import { StatusMark, WorkDock, WorkDockGroup, WorkDockItem, WorkDockMore, useWorkActivity, type WorkEntry } from "./WorkDock";
import { jobWork, runWork } from "./work-activity.ts";
import { useAppearance } from "./appearance";
import { useDocumentVisible } from "./document-visible";
import { langTag, strings, useLanguage, useStrings } from "./i18n";
import { Tip, TipText } from "./Tip";
import { jobsText, type JobsText } from "./jobs-text";
import { TASK_KEY } from "./intelligent-ui/task-key";
import {
  clock,
  FOLDED,
  JobCard,
  JobDetailHeading,
  JobRow,
  JobsSourceHeading,
  moments,
  StateGroups,
  type Placement,
} from "./JobParts";
import { randomId } from "./random-id";
import { FieldLength } from "./FieldLength";
import { coreLimits, overLimit } from "./core-limits";

type Resources = { cpuMillis: number; memoryMiB: number; swapMiB: number };
type Job = {
  id: string;
  name: string;
  status: string;
  /** This attempt's id: a retry is a new one. */
  attempt?: string;
  reason: string | null;
  agentId: string;
  agent: { name: string };
  taskRef: string;
  cwd: string;
  argv?: string[];
  env?: Record<string, string>;
  inputs?: string[];
  outputs?: string[];
  usage?: Record<string, string> | null;
  guardGit?: boolean;
  timeoutSeconds?: number;
  snapshot?: { scope: string };
  machine: { id?: string; name: string };
  /** Where it runs when not on this host: an SSH machine or Windows (T-108). */
  executor?: { kind: string; machineId?: string; machineName?: string } | null;
  /** What its executor offers; `downloads` when a remote machine streams
   * its artifacts and outputs on demand (YN-83 S2). */
  capabilities?: { downloads?: string } | null;
  /** Where it runs as the submission named it (`agent`, `local`, an id or
   * null) and as Core resolved it then (T-162). Older Jobs have none. */
  target?: { requested?: string | null; kind: string; machineId: string; machineName?: string } | null;
  resources: Resources;
  exclusive?: boolean;
  reservation: Resources;
  /** Local GPUs requested and, once admitted, reserved (T-106). */
  gpu?: GpuRequest | null;
  gpuReservation?: { uuid: string; index: number | null; name: string; memoryMiB: number; mode: string }[] | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  reserved: boolean;
  cursor: number;
  requestId: string;
  result?: {
    evidence?: { systemd?: Record<string, string> };
    reason?: string;
    artifacts?: Artifact[] | null;
    /** The machine a remote job's artifacts were checked on, and stay on. */
    artifactsOn?: { name: string } | null;
    /** A remote attempt's start: the scope holding its limits there, if any. */
    started?: { limits?: { held?: { unit?: string } | null } | null } | null;
    cost?: Cost | null;
    progress?: Progress | null;
    /** What the wrapper checked after a stop at a checkpoint (T-109). */
    checkpoint?: { ok: boolean; reason?: string | null; files?: { path: string; bytes: number }[] } | null;
  };
  /** One attempt of a run's stage (T-105). */
  run?: { id: string; stage: string; attempt: number } | null;
  /** A waiting stage that cannot start without a retry or a cancel, and
   * why (YN-194): not counted as still going. */
  stalled?: "upstream" | "costLimit" | null;
  artifacts?: { path: string }[];
  /** What a live attempt has reported so far. */
  reports?: { cost?: Cost | null; progress?: Progress | null } | null;
  /** The user's pause and what the host confirmed (T-107). */
  pause?: JobPause | null;
  /** How its command stops at a checkpoint, if it declared one (T-109). */
  checkpoint?: { signal?: string; graceSeconds: number; stoppedExitCode: number } | null;
  /** The user's stop at a checkpoint and how it ended. */
  checkpointStop?: CheckpointStop | null;
  /** The job this one resumes from its checkpoint. */
  resumeOf?: string | null;
  checkpointFrom?: { jobId: string } | null;
  /** Its mail by status: delivery, and why when it did not go through (T-50). */
  mail?: Record<string, { messageId: string; delivery: string; problem?: string | null }> | null;
  /** How admission started it: ahead of the blocked queue head, within what
   * that head's need left (T-38). */
  admission?: { passed?: PassedHead | null } | null;
  /** Its memory limit lowered while it ran, newest last (T-38 B). */
  limitChanges?: { by: { kind: string; name: string }; at: string; fromMiB: number; toMiB: number }[] | null;
  /** The last lowering that did not take, and why. */
  limitRefusal?: { at: string; toMiB: number; state: string; reason: string } | null;
  /** What earlier measured runs of the same Job suggested when it was
   * submitted, beside its own request (YN-6 S2): null without any; a Job
   * submitted before that has none. */
  suggestion?: KeptSuggestion | null;
};
type KeptSuggestion = {
  memoryMiB: number;
  memoryPeakMiB: number;
  scope?: "task" | "project";
  hitMemoryLimit?: boolean;
  basedOn: unknown[];
  request?: { memoryMiB: number; verdict: "far_above" | "below_peak" | "within" } | null;
};
/** The queue head a job started ahead of, as Core recorded it then. */
type PassedHead = { jobId: string; name: string; waits: string; need: Resources; room: Resources; headNeed: Resources };
type CheckpointStop = {
  state: "requested" | "signalled" | "pending" | "failed" | "expired" | "checkpointed" | "notResumable";
  reason?: string | null;
  deadline?: string | null;
  graceSeconds?: number;
  resumedAs?: string | null;
};
type JobPause = {
  intent?: "pause" | "resume";
  state: "requested" | "paused" | "resuming" | "failed" | "unknown";
  requestedAt?: string | null;
  confirmedAt?: string | null;
  reason?: string | null;
};
type Page = {
  jobs: Job[];
  liveJobs?: Job[];
  hasMore: boolean;
  nextBefore: number | null;
};
const uniqueJobs = (jobs: Job[]) => [
  ...new Map(jobs.map((j) => [j.id, j])).values(),
];
type Budget = JobsBudgetView;
type GpuRequest = { count?: number; devices?: string[]; memoryMiB: number; mode?: "exclusive" | "shared" };
type Log = {
  text: string;
  offset: number;
  nextOffset: number;
  oldestOffset: number;
  totalBytes: number;
  truncated: boolean;
};
/** Core's finished states (jobs/store.rs, runs.rs TERMINAL): a finished
 * job's details and output no longer change (T-60). An unknown job is not
 * one: Core holds its reservation and checks the attempt again. */
const FINISHED = new Set(["succeeded", "failed", "cancelled", "interrupted", "rejected"]);
/** The Jobs that wait for an earlier stage of their run (T-69), in neither
 * the running nor the queued count; undefined from a Core that does not
 * count them. */
const waitingOf = (budget: JobsBudgetView) => (Number.isFinite(budget.waitingCount) ? budget.waitingCount : undefined);
/** Still to finish: holding capacity, queued, or a stage waiting for an
 * upstream that can still let it start (one marked stalled cannot, YN-194). */
const active = (job: Job) =>
  job.reserved || job.status === "queued" || (job.status === "waiting" && !job.stalled);
const memory = (miB: number) =>
  miB >= 1024
    ? `${(miB / 1024).toFixed(1)} GiB`
    : `${Number(miB.toFixed(1))} MiB`;
/** "Started ahead of check, …": in the dimension the head waited for. */
function passedAhead(passed: PassedHead, t: JobsText) {
  const kind = passed.waits.includes("CPU") ? "cpu" : passed.waits.includes("swap") ? "swap" : "ram";
  const amount = (r: Resources) =>
    t.aheadAmount(kind, kind === "cpu" ? `${r.cpuMillis / 1000}` : memory(kind === "swap" ? r.swapMiB : r.memoryMiB));
  return t.startedAhead(passed.name, kind, amount(passed.need), amount(passed.room), amount(passed.headNeed));
}
// English, for what stays English outside the panel (the conversation's dock).
const en = jobsText("en");
/** A systemd byte count as MiB, or null when it is not a measurement. */
const mibOf = (raw: string | undefined) => {
  const bytes = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes / 1048576 : null;
};
/** The new limit a lowering starts from (T-38 B): twice the peak, at least
 * what the job uses now plus 256 MiB, below its request; none when the
 * reading is not there or nothing below the request would do. */
export function suggestedLimit(job: Job): number | null {
  const peak = mibOf(job.usage?.MemoryPeak);
  const now = mibOf(job.usage?.MemoryCurrent);
  if (peak == null || now == null) return null;
  const value = Math.ceil(Math.max(peak * 2, now + 256));
  return value < job.resources.memoryMiB ? value : null;
}
const ramReading = (raw: string | undefined, t: JobsText) => {
  const bytes = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  // systemd uses UINT64_MAX for an unavailable measurement.
  return Number.isSafeInteger(bytes) && bytes >= 0
    ? memory(bytes / 1048576)
    : t.notAvailable;
};
/** What the Machine row adds to the machine's name: that it is the Core host,
 * and that Core chose it as the machine the submitting Agent runs on. */
export const targetNote = (job: Pick<Job, "target" | "executor">, t: JobsText = en) => {
  // This Mac is a macOS Core's own host (YN-108 M2c).
  const hostKind = (kind?: string) => kind === "local" || kind === "mac";
  const here = job.target ? hostKind(job.target.kind) : !job.executor || hostKind(job.executor.kind);
  if (job.target?.requested === "agent") {
    return here ? t.hostAgent : t.agentMachine;
  }
  return here ? t.host : "";
};
/** Why this job cannot be paused, or null; Core's rule (remote.rs
 * pause_refusal): on another machine only an attempt that runs in a scope of
 * its own there, and never on Windows. */
const pauseRefusal = (job: Job, t: JobsText) =>
  !job.executor || job.executor.kind === "local"
    ? null
    : job.executor.kind === "ssh"
      ? job.result?.started?.limits?.held?.unit
        ? null
        : t.noScope(job.machine.name)
      : t.noPauseOn(job.machine.name);
/** A running job's pause: it keeps status running and every reservation. */
const pauseOf = (job: Job) =>
  (job.status === "running" || job.status === "cancelling") && job.pause?.state
    ? job.pause
    : null;
/** Core's reason as a sentence, so more can follow it. */
const sentence = (text?: string | null) => (text && !/[.!?]$/.test(text) ? `${text}.` : text || "");
/** A running job the user asked to stop at a checkpoint. */
const stoppingAtCheckpoint = (job: Job) =>
  job.status === "running" && ["requested", "signalled", "pending", "failed"].includes(job.checkpointStop?.state ?? "");
/** A finished job its wrapper verified a checkpoint for. */
const checkpointed = (job: Job) =>
  !job.reserved && job.checkpointStop?.state === "checkpointed" && job.result?.checkpoint?.ok === true;
/** Its status in words, and the mark drawn for it. */
function stateOf(job: Job, t: JobsText = en) {
  if (stoppingAtCheckpoint(job)) return { name: t.stoppingAtCheckpoint, mark: job.status };
  if (checkpointed(job)) return { name: t.stoppedAtCheckpoint, mark: job.status };
  if (job.status === "waiting" && job.stalled) return { name: t.stalled[job.stalled] || job.stalled, mark: job.status };
  const pause = job.status === "running" ? pauseOf(job) : null;
  if (!pause) return { name: t.status[job.status] || job.status, mark: job.status };
  const name =
    pause.state === "failed" && pause.intent === "resume" ? t.resumeFailed : t.pause[pause.state];
  return { name, mark: pause.state === "paused" ? "paused" : job.status };
}
/** Order of the entry card's rows, the badge's order: holding a slot, queued, then waiting. */
const unfinishedRank = (job: Job) => (job.reserved ? 0 : job.status === "queued" ? 1 : 2);
/**
 * This host's unfinished Jobs from a list answer, as the badge counts them:
 * Core's live rows first, in its order (holding a reservation, then oldest),
 * then any only on the history page; a Job on an SSH machine or Windows is
 * not this host's (job_budget_view). Sorted stably into the badge's order.
 */
function hostUnfinished(page: Page): Job[] {
  return uniqueJobs([...(page.liveJobs || []), ...page.jobs])
    .filter((job) => active(job) && (!job.executor || job.executor.kind === "mac"))
    .map((job, index) => ({ job, index }))
    .sort((a, b) => unfinishedRank(a.job) - unfinishedRank(b.job) || a.index - b.index)
    .map(({ job }) => job);
}
type EntryRows = { state: "reading" } | { state: "failed"; error: string } | { state: "read"; jobs: Job[] };
/**
 * The entry card's Jobs, read only while `active` (the entry pointed at,
 * focused or its card shown) and again on each job change meanwhile; never
 * in the background. Rows already shown stay while a newer read is on its
 * way; once inactive the next showing reads afresh.
 */
function useEntryRows(active: boolean, revision: string): EntryRows {
  const [rows, setRows] = useState<EntryRows>({ state: "reading" });
  useEffect(() => {
    if (!active) {
      setRows({ state: "reading" });
      return;
    }
    const controller = new AbortController();
    void api<Page>("/jobs", { signal: controller.signal })
      .then((list) => {
        if (!Array.isArray(list?.jobs)) throw new Error(en.updatedCore);
        if (!controller.signal.aborted) setRows({ state: "read", jobs: hostUnfinished(list) });
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setRows({ state: "failed", error: errorText(e) });
      });
    return () => controller.abort();
  }, [active, revision]);
  return rows;
}
/**
 * The Jobs entry's card (R-68): the list behind the badge's numbers, each
 * unfinished Job of this host by name with its state in the Jobs list's
 * words and marks, in the badge's order. As many rows show as the Jobs list
 * shows before folding; the rest scroll, under the pointer or by keys on the
 * entry. Reading, a failed read and none each say so.
 */
function JobsEntryTip({ rows, list, t }: { rows: EntryRows; list: React.RefObject<HTMLDivElement | null>; t: JobsText }) {
  if (rows.state === "reading") return <span className="tip-body jobs-entry-note">{t.reading}</span>;
  if (rows.state === "failed") return <span className="tip-body jobs-entry-note is-error">{t.entryFailed(rows.error)}</span>;
  if (!rows.jobs.length) return <span className="tip-body jobs-entry-note">{t.entryNone}</span>;
  return (
    <div className="jobs-entry-scroll" ref={list} style={{ "--jobs-entry-rows": FOLDED } as React.CSSProperties}>
      <ul className="jobs-entry-list" aria-label={t.entryList}>
        {rows.jobs.map((job) => {
          const state = stateOf(job, t);
          return (
            <li key={job.id} className="jobs-entry-job" data-state={state.mark}>
              <StatusMark status={state.mark} />
              <span className="jobs-entry-name">{job.name}</span>
              <span className="jobs-entry-state">{state.name}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
/** Keys on the entry that scroll its card's list while it shows: a row, a page, the ends. */
function scrollEntryList(list: HTMLDivElement | null, key: string) {
  if (!list || list.scrollHeight <= list.clientHeight) return false;
  const row = list.querySelector("li")?.getBoundingClientRect().height || 16;
  const page = Math.max(row, list.clientHeight - row);
  const by = { ArrowDown: row, ArrowUp: -row, PageDown: page, PageUp: -page, Home: -list.scrollHeight, End: list.scrollHeight }[key];
  if (by === undefined) return false;
  list.scrollBy({ top: by });
  return true;
}
/** When the timeout stops it: wall-clock time from its start, pauses included. */
const deadline = (job: Job) =>
  job.startedAt && job.timeoutSeconds
    ? new Date(Date.parse(job.startedAt) + job.timeoutSeconds * 1000)
    : null;
function elapsed(job: Job, now = Date.now(), t: JobsText = en) {
  if (!job.startedAt) return t.notStarted;
  const seconds = Math.max(
    0,
    Math.floor(
      ((job.finishedAt ? Date.parse(job.finishedAt) : now) -
        Date.parse(job.startedAt)) /
        1000,
    ),
  );
  return seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
      : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
/** A span of seconds as the list shows times: 45s, 12m, 1h 12m. */
const span = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.round(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
/** The first Job in the queue, what it waits for and how much it lacks, and
 * the running Jobs that hold most of that (YN-194): one line and its holders.
 * How long they usually take is earlier runs' median, not a forecast. */
function QueueHead({ head, t }: { head: QueueHeadView; t: JobsText }) {
  const cores = (millis: number) => `${Number((millis / 1000).toFixed(1))} CPU`;
  const amount = (r: Resources) =>
    head.waits === "cpu" ? cores(r.cpuMillis) : head.waits === "swap" ? memory(r.swapMiB) : memory(r.memoryMiB);
  const lacking =
    (head.waits === "cpu" && head.short.cpuMillis > 0) ||
    (head.waits === "memory" && head.short.memoryMiB > 0) ||
    (head.waits === "swap" && head.short.swapMiB > 0);
  const since = head.waitingSince ? Math.max(0, Math.floor((Date.now() - Date.parse(head.waitingSince)) / 1000)) : null;
  return (
    <div className="jobs-queue-head" role="group" aria-label={t.headTitle}>
      <Tip content={head.reason ? <TipText body={head.reason} /> : null} size="wide">
        <p className="jobs-queue-head-line">
          <strong>{t.headTitle}</strong>{t.headWaits(head.name, t.waitsFor[head.waits] ?? head.waits, lacking ? amount(head.short) : "")}
          {since !== null && Number.isFinite(since) ? ` · ${t.waited(span(since))}` : ""}
        </p>
      </Tip>
      {head.holders.length > 0 && (
        <p className="jobs-queue-head-holders">
          {t.holdersLabel}
          {head.holders
            .map((h) =>
              t.holder(
                h.name,
                head.waits === "gpu" ? "" : amount(h.reservation),
                h.typicalSeconds != null ? span(Math.round(h.typicalSeconds)) : null,
                h.endsBy ? clock(h.endsBy) : null,
              ),
            )
            .join(t.listSeparator)}
        </p>
      )}
    </div>
  );
}
/** Still running, so its time so far grows. An unknown outcome does not. */
const live = (job: Job) =>
  !!job.startedAt &&
  !job.finishedAt &&
  (job.status === "starting" ||
    job.status === "running" ||
    job.status === "cancelling");
/** How long it ran, or has run so far; nothing before it starts. */
const ranFor = (job: Job, now: number, t: JobsText = en) =>
  job.finishedAt || live(job) ? elapsed(job, now, t) : null;
/** The time now, again every second while something runs. */
function useNow(ticking: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
/** Still going (holding capacity, queued or waiting for upstream), or ended
 * however it ended. */
const placeJob = (job: Job): Placement => (active(job) ? "active" : "done");
/** When it was queued and, once it has, when it finished. */
const queuedAndFinished = (job: Job, t: JobsText) =>
  moments([
    [t.queuedAt, job.createdAt],
    [t.finishedAt, job.finishedAt],
  ]);
/** Its latest moment, for the dock: finished, else started, else queued. */
const latestMoment = (job: Job, t: JobsText) =>
  job.finishedAt
    ? moments([[t.finishedAt, job.finishedAt]])
    : job.startedAt
      ? moments([[t.startedAt, job.startedAt]])
      : moments([[t.queuedAt, job.createdAt]]);
const when = (job: Job, t: JobsText) =>
  [
    job.startedAt && t.started(new Date(job.startedAt).toLocaleString()),
    job.finishedAt && t.finished(new Date(job.finishedAt).toLocaleString()),
  ]
    .filter(Boolean)
    .join(" · ") || undefined;
type JobScope = { agentId?: string; taskId?: string };
type JobSource = "local" | "github_actions" | "reviews" | "merge_queue";
type JobOpen = JobScope &
  Omit<CiOpen, "source"> &
  ReviewOpen &
  MergeQueueOpen & {
    source?: JobSource;
    jobId?: string;
    /** Reviews only: this Agent's own reviews, as its conversation's dock lists them (T-25). */
    involving?: string;
  };
export const openJobs = (detail: JobOpen = {}) =>
  window.dispatchEvent(new CustomEvent("yuzuno:open-job", { detail }));

// The last jobs read for each Agent, shown again when its conversation comes
// back, so the dock keeps its room until the next answer (see lastCi).
const lastJobs = new Map<string, Job[]>();
export function ConversationJobs({
  agentId,
  revision,
  disabled,
  list,
  children,
}: {
  agentId: string;
  revision: string;
  disabled: boolean;
  /** The dock's way into the whole work list in the rail (WorkDock.tsx, R-92). */
  list?: { open: boolean; onOpen: () => void };
  /** More groups for the dock, after jobs and runs (the sub-agents). */
  children?: ReactNode;
}) {
  const t = useStrings(jobsText);
  const [jobs, setJobs] = useState<Job[]>(() => lastJobs.get(agentId) ?? []);
  useEffect(() => {
    if (disabled) return;
    const controller = new AbortController();
    void api<Page>(`/jobs?agentId=${encodeURIComponent(agentId)}`, {
      signal: controller.signal,
    })
      .then((page) => {
        if (controller.signal.aborted || !Array.isArray(page.jobs)) return;
        const next = uniqueJobs([...(page.liveJobs || []), ...page.jobs]);
        lastJobs.set(agentId, next);
        setJobs(next);
      })
      .catch(() => {
        /* Old/offline Core has no job cards; the panel shows errors on demand. */
      });
    return () => controller.abort();
  }, [agentId, revision, disabled]);
  const ci = useConversationCi(agentId, revision, disabled);
  // As many marks of each kind as Settings allows (Appearance, Conversation
  // dock): what is running or waiting first, then whatever finished last.
  const { dock } = useAppearance();
  const time = (value?: string | null) => Date.parse(value || "") || 0;
  const first = <T,>(items: T[], waiting: (item: T) => boolean, at: (item: T) => number, limit: number) =>
    items
      .map((item) => ({ item, waiting: waiting(item), at: at(item) }))
      .sort((a, b) => +b.waiting - +a.waiting || (a.waiting ? 0 : b.at - a.at))
      .slice(0, limit)
      .map(({ item }) => item);
  const shown = first(jobs, active, (job) => time(job.finishedAt), dock.jobs);
  // A running job's time so far, as a finished one shows how long it took.
  const now = useNow(shown.some(live));
  const runs = first(ci.runs, runActive, (run) => time(run.updatedAt), dock.actions);
  /**
   * What Work activity counts, which is deliberately not everything the Jobs
   * panel keeps (#459 round 1, P2c; recorded as deviation row 14, a
   * refinement of d6 B2).
   *
   * The panel is the history. Work activity is what went wrong and what is
   * going on, so a thing already answered is not held against it for good:
   *
   *  - a CI workflow is its **latest run**. An older failing run that a
   *    later run of the same workflow has replaced is history; counting it
   *    meant one bad run stayed in Work activity as failed forever.
   *  - a Job the **user cancelled** is not a problem to go and see.
   *  - a Job that failed and whose **name has since succeeded** is resolved.
   *
   * Anything still running counts whatever else is true of it, and nothing
   * here changes what the panel itself lists.
   */
  const work = useMemo<WorkEntry[]>(() => {
    // One run per workflow — repository and workflow name — the newest kept.
    const newestRun = new Map<string, Run>();
    for (const run of ci.runs) {
      const workflow = `${run.repository}\u0000${run.name}`;
      const had = newestRun.get(workflow);
      const newer =
        !had ||
        time(run.createdAt) > time(had.createdAt) ||
        (time(run.createdAt) === time(had.createdAt) && run.cursor > had.cursor);
      if (newer) newestRun.set(workflow, run);
    }
    // When each name last succeeded, so an earlier failure of it is answered.
    const succeededAt = new Map<string, number>();
    for (const job of jobs)
      if (job.status === "succeeded")
        succeededAt.set(job.name, Math.max(succeededAt.get(job.name) ?? 0, time(job.finishedAt)));
    const jobState = (job: Job) => {
      const state = jobWork(job.status);
      if (state !== "exception") return state;
      if (job.status === "cancelled") return "uncounted";
      const answered = succeededAt.get(job.name);
      return answered && answered > time(job.finishedAt) ? "uncounted" : state;
    };
    return [
      ...jobs.map((job) => ({ id: job.id, kind: "job" as const, state: jobState(job),
        resumable: checkpointed(job) || stoppingAtCheckpoint(job),
        name: job.name, says: stateOf(job, t).name,
        // Its own detail, where it already lives.
        onOpen: () => openJobs({ jobId: job.id, agentId }) })),
      ...[...newestRun.values()].map((run) => ({ id: run.id, kind: "run" as const,
        state: runWork(run.status, run.conclusion),
        name: run.name, says: run.conclusion ?? run.status,
        onOpen: () => openJobs({ agentId, source: "github_actions" }) })),
    ].filter((item) => item.state !== "uncounted") as WorkEntry[];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobs, ci.runs, agentId, t]);
  // The way into each whole list, which the column offers where the dock's
  // own heading and "+N more" take no presses by touch (#459 round 1, P2a).
  // Offered while there are any at all, counted or not: a conversation
  // whose only Job was cancelled has it on the dock, and by touch this is
  // the one way to it (#459 R8, P3).
  useWorkActivity("job", work.filter((item: WorkEntry) => item.kind === "job"),
    () => openJobs({ agentId }), jobs.length > 0);
  useWorkActivity("run", work.filter((item: WorkEntry) => item.kind === "run"),
    () => openJobs({ agentId, source: "github_actions" }), ci.runs.length > 0);
  // Jobs, then CI, as marks on the conversation's left edge (WorkDock.tsx).
  // A kind set to 0 has no group here at all.
  return (
    <WorkDock label={t.dock} list={list}>
      {jobs.length > 0 && dock.jobs > 0 && (
        <WorkDockGroup
          label={t.local}
          icon={<BriefcaseBusiness size={14} />}
          onOpen={() => openJobs({ agentId })}
        >
          {shown.map((job) => (
            <WorkDockItem
              key={job.id}
              className="conversation-job"
              status={stateOf(job, t).mark}
              state={stateOf(job, t).name}
              name={job.name}
              sub={[stateOf(job, t).name, ranFor(job, now, t)]
                .filter(Boolean)
                .join(" · ")}
              detail={`${job.taskRef} · ${job.exclusive ? t.exclusive : t.normal} · ${job.resources.cpuMillis / 1000} CPU · ${memory(job.resources.memoryMiB)}`}
              when={latestMoment(job, t)}
              onOpen={() => openJobs({ jobId: job.id, agentId })}
            />
          ))}
          {jobs.length > shown.length && (
            <WorkDockMore
              label={t.local}
              count={jobs.length - shown.length}
              onOpen={() => openJobs({ agentId })}
            />
          )}
        </WorkDockGroup>
      )}
      {dock.actions > 0 && (
        <ConversationCi
          agentId={agentId}
          page={ci}
          runs={runs}
          more={ci.runs.length - runs.length}
        />
      )}
      {/* Its PR reviews, after the runs (T-25), as many as Settings allows.
          Mounted at 0 too: it draws nothing then, but it is what tells Work
          activity about them (#459 R7, P3). */}
      <ConversationReviews agentId={agentId} revision={revision} disabled={disabled} limit={dock.reviews} />
      {children}
    </WorkDock>
  );
}

// The toolbar's entry to Jobs follows the interface language (T-189), as the
// panel does (jobs-text.ts).
const entryText = strings({ label: "Jobs" }, { label: "Job" });

export function Jobs({
  workspaceId,
  agent,
  agents,
  projects,
  revision,
  mergeQueueRevision = "",
  disabled,
  onOpenSettings,
}: {
  workspaceId: string;
  agent?: Agent | null;
  agents?: Agent[];
  projects?: Project[];
  revision: string;
  /** Core said the merge queue changed (T-65). */
  mergeQueueRevision?: string;
  disabled: boolean;
  /** Opens Settings at an editor: the machine card's Edit in Settings (T-55). */
  onOpenSettings?: (editor: SettingsEditor) => void;
}) {
  const entry = useStrings(entryText);
  const language = useLanguage();
  const t = jobsText(language);
  const owners = (agents || (agent ? [agent] : [])).filter(
    (a) => !a.closedAt && !a.remote,
  );
  const pendingKey = `yuzuno.job-submission.v1:${JSON.stringify([workspaceId])}`;
  const [saved] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(pendingKey) || "null");
      return value &&
        typeof value.key === "string" &&
        typeof value.requestId === "string" &&
        value.draft
        ? value
        : null;
    } catch {
      return null;
    }
  });
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<JobScope>({});
  const [source, setSource] = useState<JobSource>("local");
  const [ciInitial, setCiInitial] = useState<CiOpen>({});
  const [reviewInitial, setReviewInitial] = useState<ReviewOpen>({});
  const [mergeInitial, setMergeInitial] = useState<MergeQueueOpen>({});
  // Reviews read as the conversation's dock reads them (T-25): those the
  // scope's Agent requested, was sent, or has on its tasks. Other sources
  // keep that Agent's scope.
  const [reviewsInvolving, setReviewsInvolving] = useState(false);
  const [page, setPage] = useState<Page>({
    jobs: [],
    hasMore: false,
    nextBefore: null,
  });
  const [budget, setBudget] = useState<Budget | null>(null);
  // The entry's card of unfinished Jobs: shown, and the pointer on the entry.
  // Its list is read only then (R-68), never in the background.
  const [entryCard, setEntryCard] = useState(false);
  const [pointed, setPointed] = useState(false);
  const entryList = useRef<HTMLDivElement>(null);
  const entryRows = useEntryRows(!disabled && !open && (entryCard || pointed), revision);
  // Why this Core gave no budget, e.g. its host cannot run local Jobs.
  const [budgetRefusal, setBudgetRefusal] = useState("");
  const [selected, setSelected] = useState("");
  // Whether this scope's list has answered yet: before it has, an empty
  // list is still being read, not a list with no jobs (T-19 JB-04).
  const [listed, setListed] = useState(false);
  // A row the reader chose: on a narrow window the job shows under the
  // list, so it is brought into view (T-19 JB-07).
  const detailBox = useRef<HTMLDivElement>(null);
  const reveal = useRef(false);
  // The chosen job's own read (T-19 JB-07), apart from the list's: whose it
  // is, and why it failed. null: under way or done; "": the list read failed
  // first, so this one did not happen; text: it failed, and says why.
  const [detailRead, setDetailRead] = useState<{ id: string; failure: string | null } | null>(null);
  const [detail, setDetail] = useState<Job | null>(null);
  const [log, setLog] = useState<Log | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(!!saved);
  const [draft, setDraft] = useState<Draft>(
    saved?.draft || {
      agentId: agent?.id || owners[0]?.id || "",
      name: "",
      taskId: "",
      command: "",
      cwd: agent?.cwd || owners[0]?.cwd || "",
      cpu: "1",
      memory: "512",
      swap: "0",
      timeout: "86400",
      env: "{}",
      inputs: "",
      outputs: "",
      guardGit: true,
      exclusive: false,
    },
  );
  const pending = useRef<{ key: string; requestId: string } | null>(saved);
  const generation = useRef(0);
  // The newest answer written for the list (with the budget) and for the
  // chosen job's details and output. A read writes only if it is newer than
  // what is already on screen: a slow answer that started first but arrives
  // last is dropped, while a read that takes longer than the poll interval
  // still shows once it answers (the interval starts reads whether or not
  // one is in flight; R-18 / YN-210).
  const reads = useRef(0);
  const listedAt = useRef(0);
  const detailedAt = useRef(0);
  // The selected job as last read finished (T-60): its details and output are
  // read no more until the list shows it changed, or it is looked at afresh.
  const settled = useRef<{ id: string; status: string; attempt?: string } | null>(null);
  const visible = useDocumentVisible();
  const load = useCallback(
    async (before?: number, signal: AbortSignal = new AbortController().signal) => {
      const stamp = generation.current;
      const read = ++reads.current;
      // Each read ends within its deadline (`readSnapshot`), even on a
      // connection that never answers, so the polls waiting for this load
      // go on (YN-258).
      const get = <T,>(path: string) => readSnapshot<T>(path, signal);
      // An "Earlier" read adds one older page to the live list; it never
      // replaces the list or the budget, so a poll read that started later
      // must not discard it (the merge uses the rows shown now).
      const paged = before !== undefined;
      // This read still belongs to the shown panel, and is newer than what
      // the list or the details already show.
      const shown = () => stamp === generation.current;
      const ownsList = () => shown() && read > listedAt.current;
      const ownsDetail = () => shown() && read > detailedAt.current;
      // The selected job's row in the list just read, if it is there (T-60).
      let row: Job | undefined;
      try {
        const query = new URLSearchParams(scope);
        if (before) query.set("before", String(before));
        const [next, capacity] = await Promise.all([
          get<Page>(`/jobs?${query}`),
          // A refused budget leaves the list: Jobs on registered machines and
          // the history are still this Core's to show.
          get<Budget>("/jobs/budget").catch((e: unknown) => {
            if (e instanceof HttpError) return errorText(e);
            throw e;
          }),
        ]);
        if (paged) {
          if (!shown()) return;
        } else if (!ownsList()) {
          return;
        }
        if (!Array.isArray(next.jobs))
          throw new Error(en.updatedCore);
        row = [...next.jobs, ...(next.liveJobs || [])].find((j) => j.id === selected);
        setPage((old) => {
          if (paged) {
            // An Earlier page only adds the history it alone has: rows
            // already on screen, active or finished, stay as the live reads
            // show them, and a page row never overwrites one of them. Its own
            // page carries the cursor.
            const shownIds = new Set(old.jobs.map((j) => j.id));
            const older = [...next.jobs, ...(next.liveJobs || [])].filter(
              (j) => !active(j) && !shownIds.has(j.id),
            );
            const jobs = [...old.jobs, ...older];
            jobs.sort(
              (a, b) =>
                Number(active(b)) - Number(active(a)) || b.cursor - a.cursor,
            );
            return { ...next, jobs, liveJobs: old.liveJobs, hasMore: next.hasMore, nextBefore: next.nextBefore };
          }
          const retained = old.jobs.filter((j) => !active(j));
          const jobs = uniqueJobs([
            ...retained,
            ...next.jobs,
            ...(next.liveJobs || []),
          ]);
          jobs.sort(
            (a, b) =>
              Number(active(b)) - Number(active(a)) || b.cursor - a.cursor,
          );
          return {
            ...next,
            jobs,
            hasMore: before || !old.jobs.length ? next.hasMore : old.hasMore,
            nextBefore:
              before || !old.jobs.length ? next.nextBefore : old.nextBefore,
          };
        });
        // The live list, budget and chosen job stay the poll's: this answer
        // only added its page.
        if (paged) return;
        setListed(true);
        if (typeof capacity === "string") {
          setBudget(null);
          setBudgetRefusal(capacity);
        } else {
          if (!validBudget(capacity))
            throw new Error(en.updatedCore);
          setBudget(capacity);
          setBudgetRefusal("");
        }
        listedAt.current = read;
      } catch (e) {
        // A page the reader asked for says why it failed, even if a poll has
        // answered since; the poll's list read owns the live list.
        if (paged ? shown() : ownsList()) {
          if (!paged) {
            // This answer, not the one before it, owns the list now: an older
            // success must not cover a newer failure either.
            listedAt.current = read;
          }
          setError(errorText(e));
          if (selected)
            setDetailRead((old) => (old?.id === selected && old.failure ? old : { id: selected, failure: "" }));
        }
        return;
      }
      if (!selected) return;
      // Finished as last read, and the list still says so: nothing to read
      // again (T-60). A row turning finished gives one more read, then none.
      const done = settled.current;
      if (done?.id === selected && (!row || (row.status === done.status && row.attempt === done.attempt))) return;
      // A newer read already showed this job's details: this older answer
      // adds nothing. A newer list read that stopped before the details
      // (the settled return above) leaves this read to show them.
      if (!ownsDetail()) return;
      // A failure already shown for this job stays until its read succeeds.
      setDetailRead((old) => (old?.id === selected && old.failure ? old : { id: selected, failure: null }));
      try {
        // Its details first, then its output: output read after a finished
        // job's details has all of it, so only that read settles the job.
        // Read side by side, the output could be from before it finished
        // (T-60, #642 R2 1e487ee9).
        const job = await get<Job>(`/jobs/${selected}`);
        const output = await get<Log>(`/jobs/${selected}/logs`);
        if (ownsDetail()) {
          detailedAt.current = read;
          setDetail(job);
          setLog(output);
          setDetailRead({ id: selected, failure: null });
          settled.current = FINISHED.has(job.status) ? { id: selected, status: job.status, attempt: job.attempt } : null;
        }
      } catch (e) {
        if (ownsDetail()) {
          detailedAt.current = read;
          setDetailRead({ id: selected, failure: errorText(e) });
        }
      }
    },
    [scope, selected],
  );
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<JobOpen>).detail;
      setScope(
        detail.taskId
          ? { taskId: detail.taskId }
          : detail.involving
            ? { agentId: detail.involving }
            : detail.agentId
              ? { agentId: detail.agentId }
              : {},
      );
      setReviewsInvolving(detail.source === "reviews" && !detail.taskId && !!detail.involving);
      setSource(detail.source || "local");
      setCiInitial(
        detail.source === "github_actions"
          ? { ...detail, source: "github_actions" }
          : {},
      );
      setReviewInitial(
        detail.source === "reviews"
          ? { reviewId: detail.reviewId, taskId: detail.taskId }
          : {},
      );
      setMergeInitial(detail.source === "merge_queue" ? { entryId: detail.entryId } : {});
      setSelected(detail.jobId || "");
      setCreating(false);
      setOpen(true);
    };
    window.addEventListener("yuzuno:open-job", listener);
    // Send to Agent added a Job to a draft and opened that Agent (T-152).
    const sent = () => setOpen(false);
    window.addEventListener("yuzuno:handoff-sent", sent);
    return () => {
      window.removeEventListener("yuzuno:open-job", listener);
      window.removeEventListener("yuzuno:handoff-sent", sent);
    };
  }, []);
  // A finished job is read again once looked at afresh (T-60).
  useEffect(() => {
    settled.current = null;
  }, [open, revision, selected, scope]);
  useEffect(() => {
    generation.current++;
    // Not while the page is hidden: shown again, it reads at once (T-60).
    if (!open || disabled || source !== "local" || !visible) return;
    const reads = new AbortController();
    void load(undefined, reads.signal);
    // A poll is skipped while the last one is still on its way: a slow Core
    // gets the next read after it, not one more beside it (YN-258). Its
    // reads end within their deadline, so one that never answers holds the
    // polls back no longer; a read slower than the interval still shows.
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      void load(undefined, reads.signal).finally(() => {
        polling = false;
      });
    }, 3000);
    return () => {
      generation.current++;
      clearInterval(timer);
      reads.abort();
    };
  }, [open, disabled, load, revision, source, visible]);
  useEffect(() => {
    setPage({ jobs: [], hasMore: false, nextBefore: null });
    setListed(false);
  }, [scope]);
  useEffect(() => {
    if (!reveal.current) return;
    reveal.current = false;
    if (!window.matchMedia?.("(max-width: 720px)").matches) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    detailBox.current?.scrollIntoView?.({ block: "start", behavior: still ? "auto" : "smooth" });
  }, [selected]);
  // A job chosen whose answer has not come yet is being read, not unchosen;
  // one whose read failed, or could not start, is not.
  const detailFailure = selected && detailRead?.id === selected ? detailRead.failure : null;
  const reading = !!selected && detail?.id !== selected && detailFailure === null;
  useEffect(() => {
    setDetail(null);
    setLog(null);
    setDetailRead(selected ? { id: selected, failure: null } : null);
  }, [selected]);
  useEffect(() => {
    if (disabled || open) return;
    const controller = new AbortController();
    void api<Budget>("/jobs/budget", { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted && validBudget(value)) setBudget(value);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [revision, disabled, open]);
  // A macOS Core runs this host's Jobs on This Mac, in the limited mode.
  const mac = budget?.mac?.available === true;
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || overLimit(draft.name, coreLimits.jobName)) return;
    setBusy(true);
    setError("");
    try {
      const env: unknown = JSON.parse(draft.env);
      if (
        !env ||
        Array.isArray(env) ||
        typeof env !== "object" ||
        Object.values(env).some((v) => typeof v !== "string")
      )
        throw new Error(en.envObject);
      const body = {
        agentId: draft.agentId,
        taskId: draft.taskId.trim(),
        name: draft.name.trim(),
        cwd: draft.cwd,
        argv: ["/bin/sh", "-c", draft.command],
        env,
        inputs: draft.inputs
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
        outputs: draft.outputs
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
        // This Mac's helper reads Git too (YN-83 S2).
        guardGit: draft.guardGit,
        // Keep an old unconfirmed ordinary draft's request key unchanged.
        ...(draft.exclusive ? { exclusive: true } : {}),
        ...(draft.gpuMemory?.trim()
          ? {
              gpu: {
                ...(draft.gpuCount && draft.gpuCount > 1 ? { count: draft.gpuCount } : {}),
                ...(draft.gpuDevices?.length ? { devices: draft.gpuDevices } : {}),
                memoryMiB: Number(draft.gpuMemory),
                ...(draft.gpuShared ? { mode: "shared" } : {}),
              },
            }
          : {}),
        resources: {
          cpuMillis: Math.round(Number(draft.cpu) * 1000),
          memoryMiB: Number(draft.memory),
          swapMiB: Number(draft.swap),
        },
        timeoutSeconds: Number(draft.timeout),
      };
      const key = JSON.stringify(body);
      if (pending.current && pending.current.key !== key)
        throw new Error(en.unconfirmed);
      pending.current ||= { key, requestId: randomId() };
      localStorage.setItem(
        pendingKey,
        JSON.stringify({ ...pending.current, draft }),
      );
      const job = await post<Job>("/jobs", {
        ...body,
        requestId: pending.current.requestId,
      });
      localStorage.removeItem(pendingKey);
      pending.current = null;
      setCreating(false);
      setSelected(job.id);
      await load();
      window.dispatchEvent(new CustomEvent("yuzuno:jobs-refresh"));
    } catch (e) {
      if (e instanceof HttpError && e.status >= 400 && e.status < 500) {
        pending.current = null;
        try {
          localStorage.removeItem(pendingKey);
        } catch {
          /* Keep visible error. */
        }
      }
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function cancel(job: Job) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await post(`/jobs/${job.id}/cancel`);
      await load();
      window.dispatchEvent(new CustomEvent("yuzuno:jobs-refresh"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  /** Stop at a checkpoint, or resume from one as a new job (T-109). */
  async function checkpoint(job: Job, resume: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const value = await post<Job>(`/jobs/${job.id}/${resume ? "resume-checkpoint" : "checkpoint"}`);
      await load();
      window.dispatchEvent(new CustomEvent("yuzuno:jobs-refresh"));
      if (resume && value?.id) setSelected(value.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  /** Lower the running job's memory limit (T-38 B). */
  async function lowerMemory(job: Job, memoryMiB: number) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await post(`/jobs/${job.id}/memory`, { memoryMiB });
      await load();
      window.dispatchEvent(new CustomEvent("yuzuno:jobs-refresh"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function pause(job: Job, resume: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await post(`/jobs/${job.id}/${resume ? "resume" : "pause"}`);
      await load();
      window.dispatchEvent(new CustomEvent("yuzuno:jobs-refresh"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function rerun(job: Job) {
    if (job.reserved || !job.argv) return;
    setDraft({
      agentId: job.agentId,
      name: job.name,
      taskId: job.taskRef,
      command:
        job.argv.length === 3 &&
        job.argv[0] === "/bin/sh" &&
        job.argv[1] === "-c"
          ? job.argv[2]
          : job.argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" "),
      cwd: job.cwd,
      cpu: String(job.resources.cpuMillis / 1000),
      memory: String(job.resources.memoryMiB),
      swap: String(job.resources.swapMiB),
      timeout: String(job.timeoutSeconds || 86400),
      env: JSON.stringify(job.env || {}, null, 2),
      inputs: (job.inputs || []).join("\n"),
      outputs: (job.outputs || []).join("\n"),
      guardGit: job.guardGit !== false,
      exclusive: job.exclusive === true,
      gpuMemory: job.gpu ? String(job.gpu.memoryMiB) : "",
      gpuShared: job.gpu?.mode === "shared",
      gpuDevices: job.gpu?.devices,
      gpuCount: job.gpu?.count,
    });
    setCreating(true);
  }
  const now = useNow(open && source === "local" && page.jobs.some(live));
  // This window's own errors are kept in English and said in the language
  // shown; Core's are shown as they came.
  const shownError = (text: string) =>
    text === en.updatedCore ? t.updatedCore : text === en.envObject ? t.envObject : text === en.unconfirmed ? t.unconfirmed : text;
  const rail = useRef<HTMLDivElement>(null);
  // Closed by Edit in Settings (T-55): Settings opens at its editor and puts
  // the focus there, so this dialog gives none back to its trigger. Any other
  // close gives it back, as Radix does; a new opening forgets the handoff.
  const handingOff = useRef(false);
  useEffect(() => {
    if (open) handingOff.current = false;
  }, [open]);
  const overlay = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const upstream = budget ? waitingOf(budget) : undefined;
  const waiting = budget ? budget.activeCount + budget.queuedCount + (upstream ?? 0) : 0;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value) generation.current++;
      }}
    >
      <DialogExitGhost open={open} parts={[overlay, box]} />
      {/* One card for the entry (YN-44): the Jobs behind its numbers, which the
          pointer can rest on to scroll; the numbers in words for assistive
          technology only, as the badge shows them. */}
      <Tip
        side="bottom"
        size="wide"
        hoverable
        open={entryCard}
        onOpenChange={setEntryCard}
        card={{ "data-jobs-entry": "" }}
        content={
          disabled ? null : (
            <>
              {budget && <span className="sr-only">{t.countsTitle(budget.activeCount, budget.queuedCount, upstream)}</span>}
              <JobsEntryTip rows={entryRows} list={entryList} t={t} />
            </>
          )
        }
      >
      <Dialog.Trigger asChild>
        <button
          type="button"
          className={`catchup-nav jobs-nav${open ? " selected" : ""}`}
          onPointerEnter={() => setPointed(true)}
          onPointerLeave={() => setPointed(false)}
          onKeyDown={(event) => {
            if (entryCard && scrollEntryList(entryList.current, event.key)) event.preventDefault();
          }}
          onClick={() => {
            setScope({});
            setReviewInitial({});
            setSelected("");
            if (!pending.current) setCreating(false);
          }}
          disabled={disabled}
          aria-label={entry.label}
        >
          <BriefcaseBusiness size={15} />
          <span className="toolbar-nav-label">{entry.label}</span>
          {budget && (
            <span
              className="nav-count"
              aria-label={t.counts(budget.activeCount, budget.queuedCount, upstream)}
            >
              {budget.activeCount} / {budget.queuedCount}
              {upstream !== undefined && ` / ${upstream}`}
            </span>
          )}
        </button>
      </Dialog.Trigger>
      </Tip>
      <Dialog.Portal>
        <Dialog.Overlay ref={overlay} className="modal-overlay" />
        <Dialog.Content
          ref={box}
          className="modal jobs-dialog"
          lang={langTag(language)}
          onCloseAutoFocus={(event) => {
            if (!handingOff.current) return;
            handingOff.current = false;
            event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }}
        >
          <div className="modal-heading">
            <div>
              <Dialog.Title>{t.title}</Dialog.Title>
              <Dialog.Description>{t.description}</Dialog.Description>
            </div>
            <div className="jobs-scope" role="group" aria-label={t.scope}>
              <button
                type="button"
                aria-pressed={!scope.agentId && !scope.taskId}
                onClick={() => {
                  setScope({});
                  setReviewInitial({});
                  setReviewsInvolving(false);
                }}
              >
                {t.workspace}
              </button>
              {agent && (
                <Tip content={<TipText title={t.askedFor(agent.name)} />} describe={false}>
                  <button
                    type="button"
                    aria-pressed={scope.agentId === agent.id}
                    onClick={() => {
                      setScope({ agentId: agent.id });
                      setReviewInitial({});
                      setReviewsInvolving(false);
                    }}
                  >
                    {agent.name}
                  </button>
                </Tip>
              )}
              {scope.taskId && (
                <span className="job-task-scope">{t.task(scope.taskId)}</span>
              )}
            </div>
            <Dialog.Close className="icon-button" aria-label={t.close}>
              <X size={18} />
            </Dialog.Close>
          </div>
          <div className="jobs-layout">
            <div
              ref={rail}
              className="settings-nav jobs-rail"
              role="tablist"
              aria-label={t.source}
              aria-orientation="vertical"
              onKeyDown={(event) => {
                const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
                if (!step) return;
                event.preventDefault();
                const index = jobSources.findIndex((s) => s.id === source);
                const next = jobSources[(index + step + jobSources.length) % jobSources.length];
                setSource(next.id);
                rail.current?.querySelector<HTMLElement>(`#jobs-tab-${next.id}`)?.focus();
              }}
            >
              {jobSources.map(({ id, Icon }) => (
                // The local tab's count in words, one tip for the whole tab.
                <Tip key={id} content={id === "local" && waiting > 0 ? <TipText title={t.onMachine(budget!.activeCount, budget!.queuedCount, upstream)} /> : null} side="right">
                  <button
                    type="button"
                    role="tab"
                    id={`jobs-tab-${id}`}
                    aria-selected={source === id}
                    aria-controls="jobs-source-panel"
                    tabIndex={source === id ? 0 : -1}
                    onClick={() => setSource(id)}
                  >
                    <Icon size={15} aria-hidden="true" />
                    {t.sources[id]}
                    {id === "local" && waiting > 0 && (
                      <span className="jobs-rail-count">
                        {waiting}
                      </span>
                    )}
                  </button>
                </Tip>
              ))}
            </div>
            <div
              className="jobs-pane"
              role="tabpanel"
              id="jobs-source-panel"
              aria-labelledby={`jobs-tab-${source}`}
            >
              {source === "reviews" ? (
                <ReviewJobs
                  key={JSON.stringify([scope, reviewInitial, reviewsInvolving])}
                  scope={scope}
                  involving={reviewsInvolving}
                  agentName={agent?.name}
                  revision={revision}
                  initial={reviewInitial}
                  onOpenReport={(review) => {
                    // One dialog at a time: Jobs closes, the task opens.
                    setOpen(false);
                    openTaskReview({ taskId: review.taskRef, reviewId: review.id });
                  }}
                />
              ) : source === "merge_queue" ? (
                <MergeQueue
                  key={JSON.stringify([scope, mergeInitial])}
                  scope={scope}
                  agents={agents || []}
                  projects={projects || []}
                  // Only Core's merge queue changes and reconnects (App's
                  // mergeQueueRevision), not every Jobs change (T-65 R1).
                  revision={mergeQueueRevision}
                  initial={mergeInitial}
                  onOpenTask={(taskId) => {
                    // One dialog at a time: Jobs closes, the task opens.
                    setOpen(false);
                    window.dispatchEvent(new CustomEvent("yuzuno:open-task-review", { detail: { taskId } }));
                  }}
                />
              ) : source === "github_actions" ? (
                <CiJobs
                  key={JSON.stringify([scope, ciInitial])}
                  scope={scope}
                  owners={owners}
                  defaultAgent={agent?.id}
                  revision={revision}
                  initial={ciInitial}
                />
              ) : (
                <section className="jobs-source local-jobs" aria-labelledby="jobs-local-title">
                  <JobsSourceHeading
                    id="jobs-local-title"
                    title={t.local}
                    actions={
                      <>
                        {!creating && (
                          <Tip content={<TipText title={t.refresh} />} describe={false}>
                            <button
                              type="button"
                              className="icon-button"
                              onClick={() => {
                                setError("");
                                settled.current = null;
                                void load();
                              }}
                              aria-label={t.refresh}
                            >
                              <RefreshCw size={15} />
                            </button>
                          </Tip>
                        )}
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={!owners.length || busy}
                          onClick={() => {
                            if (!creating && scope.taskId && !pending.current)
                              setDraft((d) => ({ ...d, taskId: scope.taskId! }));
                            setCreating((v) => !v);
                          }}
                        >
                          {creating ? <ArrowLeft size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
                          {creating ? t.back : t.newJob}
                        </button>
                      </>
                    }
                  >
                    {t.localIntro}
                  </JobsSourceHeading>
                  {budget && (
                    <JobsBudget
                      budget={budget}
                      // GPUs on which the user paused a running job (T-107).
                      pausedGpus={
                        new Set(
                          page.jobs
                            .filter((j) => j.status === "running" && j.pause?.intent === "pause")
                            .flatMap((j) => j.gpuReservation?.map((d) => d.uuid) ?? []),
                        )
                      }
                      onSaved={() => void load()}
                      onEditSettings={
                        onOpenSettings &&
                        (() => {
                          // One dialog at a time: Jobs closes, Settings opens
                          // and takes the focus (onCloseAutoFocus above).
                          handingOff.current = true;
                          setOpen(false);
                          onOpenSettings("jobs-budget");
                        })
                      }
                    />
                  )}
                  {!budget && budgetRefusal && (
                    <p className="job-footnote" role="status">
                      {budgetRefusal}
                    </p>
                  )}
                  {(error || detailFailure) && (
                    <p className="inline-error" role="alert">
                      {shownError(error || detailFailure || "")}
                    </p>
                  )}
                  {creating ? (
                    <JobForm
                      draft={draft}
                      setDraft={setDraft}
                      owners={owners}
                      locked={!!pending.current}
                      busy={busy}
                      mac={mac}
                      onSubmit={submit}
                    />
                  ) : (
                    <>
                    {scope.taskId && <TaskSpendCard key={scope.taskId} taskId={scope.taskId} revision={revision} />}
                    <PendingAnalysisRuns key={`${scope.agentId || ""}:${scope.taskId || ""}`} scope={scope} revision={revision} onOpen={setSelected} />
                    <div className="jobs-browser">
                      <StateGroups
                        label={t.queue}
                        items={page.jobs}
                        place={placeJob}
                        // A stage stalled behind its run waits on, out of the
                        // active group: the group's title must not say it ended (YN-194).
                        historyLabel={page.jobs.some((job) => job.status === "waiting" && job.stalled) ? t.endedOrStopped : undefined}
                        selected={selected}
                        empty={
                          listed ? (
                            <p className="jobs-empty">{t.none}</p>
                          ) : (
                            !error && <p className="jobs-empty">{t.reading}</p>
                          )
                        }
                        row={(job) => (
                          <JobRow
                            status={stateOf(job, t).mark}
                            state={stateOf(job, t).name}
                            name={job.name}
                            meta={[
                              job.taskRef,
                              job.agent.name,
                              job.run && t.attempt(job.run.stage, job.run.attempt),
                              job.exclusive && t.exclusive,
                            ]}
                            note={pauseOf(job)?.reason || (active(job) ? job.reason : null)}
                            time={ranFor(job, now, t)}
                            timeTitle={when(job, t)}
                            moments={queuedAndFinished(job, t)}
                            selected={selected === job.id}
                            onSelect={() => {
                              reveal.current = job.id !== selected;
                              setSelected(job.id);
                            }}
                            onDragStart={(event) => {
                              event.dataTransfer.effectAllowed = "copy";
                              startHandoffDrag(event, jobHandoff(job));
                            }}
                          />
                        )}
                      >
                        {page.hasMore && (
                          <button
                            type="button"
                            className="quiet-button"
                            onClick={() => void load(page.nextBefore!)}
                          >
                            {t.earlier}
                          </button>
                        )}
                      </StateGroups>
                      <div
                        className="job-detail"
                        ref={detailBox}
                        aria-busy={reading || undefined}
                      >
                        {/* Only the selected job: a reply for the job selected
                            before can land after the selection changed, until
                            the selection's effects have run. */}
                        {detail && detail.id === selected ? (
                          <JobDetail
                            key={detail.id}
                            job={detail}
                            log={log}
                            now={now}
                            busy={busy}
                            revision={revision}
                            onCancel={() => void cancel(detail)}
                            onPause={(resume) => void pause(detail, resume)}
                            onLowerMemory={(memoryMiB) => void lowerMemory(detail, memoryMiB)}
                            onCheckpoint={(resume) => void checkpoint(detail, resume)}
                            onRerun={() => rerun(detail)}
                            onOpen={setSelected}
                          />
                        ) : (
                          <p className="jobs-empty">
                            {reading ? t.readingJob : t.selectOne}
                          </p>
                        )}
                      </div>
                    </div>
                    </>
                  )}
                </section>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const jobSources: { id: JobSource; Icon: typeof BriefcaseBusiness }[] = [
  { id: "local", Icon: BriefcaseBusiness },
  { id: "github_actions", Icon: Github },
  { id: "reviews", Icon: GitPullRequest },
  { id: "merge_queue", Icon: GitMerge },
];

/**
 * The machine at a glance, read only: one bar per resource, the lighter band
 * what jobs have reserved and the solid part what they use now, and how many
 * hold a slot of how many may. The fine print sits in tips; its settings are
 * in Settings (T-55), and only the pause of GPU work, an action on running
 * jobs, stays here.
 */
function JobsBudget({
  budget,
  pausedGpus,
  onSaved,
  onEditSettings,
}: {
  budget: Budget;
  pausedGpus: Set<string>;
  /** After a GPU pause or resume, to read it again. */
  onSaved: () => void;
  onEditSettings?: () => void;
}) {
  const t = useStrings(jobsText);
  const load = useMachineLoad();
  const cpu = (millis: number) => Number((millis / 1000).toFixed(1));
  // Jobs' share of the whole host, in CPUs, as the budget counts them.
  const cpuUsed = load ? Number(((load.cpu.jobsPct / 100) * load.cpu.cores).toFixed(1)) : null;
  const memoryUsed = load ? load.memory.jobsMiB : null;
  const unknown = t.unknown;
  const hostAvailable =
    budget.machine.memoryAvailableMiB == null ? t.unknown : memory(budget.machine.memoryAvailableMiB);
  // A Core before T-55 says nothing of how many may run at once.
  const slots = maxActiveOf(budget);
  return (
    <div className="jobs-budget">
      <div className="jobs-budget-head">
        <div className="jobs-budget-machine">
          <strong>{budget.machine.name}</strong>
          {slots ? (
            <Tip content={<TipText body={t.slotsTitle(slots.value, slots.set)} />}>
              <span className="jobs-budget-counts">
                {t.activeOf(budget.activeCount, slots.value, budget.queuedCount, waitingOf(budget))}
              </span>
            </Tip>
          ) : (
            <span className="jobs-budget-counts">{t.activeQueued(budget.activeCount, budget.queuedCount, waitingOf(budget))}</span>
          )}
        </div>
        <div className="jobs-budget-side">
          <Tip content={<TipText body={t.keyTitle} />} size="wide">
            <span className="jobs-budget-key">
              <span className="jobs-key is-used" aria-hidden="true" /> {t.inUse}
              <span className="jobs-key is-reserved" aria-hidden="true" /> {t.reservedKey}
            </span>
          </Tip>
          {onEditSettings && (
            <Tip content={<TipText body={t.editInSettingsTitle} />}>
              <button type="button" className="quiet-button jobs-budget-edit" onClick={onEditSettings}>
                {t.editInSettings}
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            </Tip>
          )}
        </div>
      </div>
      <div className="jobs-budget-meters">
        <UsageMeter
          label="CPU"
          used={cpuUsed}
          reserved={budget.reserved.cpuMillis / 1000}
          total={budget.budget.cpuMillis / 1000}
          value={
            <>
              <strong>{cpuUsed ?? unknown}</strong>{t.inUseValue}
            </>
          }
          title={t.cpuTitle(String(cpuUsed ?? unknown), cpu(budget.reserved.cpuMillis), cpu(budget.budget.cpuMillis))}
        >
          <span className="jobs-cell-foot">
            <span className="jobs-reserved-text">
              {t.reservedOf(String(cpu(budget.reserved.cpuMillis)), String(cpu(budget.budget.cpuMillis)))}
            </span>
          </span>
        </UsageMeter>
        <UsageMeter
          label={t.ramMeter}
          used={memoryUsed}
          reserved={budget.reserved.memoryMiB}
          total={budget.budget.memoryMiB}
          value={
            <>
              <strong>{memoryUsed == null ? unknown : memory(memoryUsed)}</strong>{t.inUseValue}
            </>
          }
          title={t.ramTitle(memoryUsed == null ? unknown : memory(memoryUsed), memory(budget.reserved.memoryMiB), memory(budget.budget.memoryMiB))}
        >
          <span className="jobs-cell-foot">
            <span className="jobs-reserved-text">
              {t.reservedOf(memory(budget.reserved.memoryMiB), memory(budget.budget.memoryMiB))}
            </span>
            <span className="jobs-budget-host">{t.hostFree(hostAvailable)}</span>
          </span>
        </UsageMeter>
        {budget.disk && <DiskSpace disk={budget.disk} />}
        {budget.windows?.available && <WindowsJobs windows={budget.windows} />}
        {budget.gpus && (
          <GpuDevices gpus={budget.gpus} paused={pausedGpus} busyNow={load?.gpus} onSaved={onSaved} />
        )}
      </div>
      {budget.queueHead && <QueueHead head={budget.queueHead} t={t} />}
    </div>
  );
}

/** A Job for Send to Agent (T-152): where its files stay decides what another Agent can open. */
function jobHandoff(job: Job): HandoffSource {
  const executor = job.executor;
  return {
    kind: "job",
    jobId: job.id,
    name: job.name,
    status: job.status,
    reason: job.result?.reason || job.reason || null,
    finishedAt: job.finishedAt,
    machine:
      // An SSH machine without a recorded id still is not this host.
      executor?.kind === "ssh"
        ? { kind: "ssh", id: executor.machineId || "", name: executor.machineName || job.machine.name }
        : executor?.kind === "windows"
          ? { kind: "windows", name: executor.machineName || job.machine.name }
          : { kind: "core" },
    artifacts: job.result?.artifacts?.map(a => a.absolutePath || a.path) ?? (job.artifacts || []).map(a => a.path),
  };
}

function JobDetail({
  job,
  log,
  now,
  busy,
  revision,
  onCancel,
  onPause,
  onLowerMemory,
  onCheckpoint,
  onRerun,
  onOpen,
}: {
  job: Job;
  log: Log | null;
  now: number;
  busy: boolean;
  revision: string;
  onCancel: () => void;
  /** Pause, or with true resume, the running job. */
  onPause: (resume: boolean) => void;
  /** Lower the running job's memory limit to this many MiB. */
  onLowerMemory: (memoryMiB: number) => void;
  /** Stop the running job at a checkpoint, or with true resume from it. */
  onCheckpoint: (resume: boolean) => void;
  onRerun: () => void;
  onOpen: (jobId: string) => void;
}) {
  const t = useStrings(jobsText);
  const pause = pauseOf(job);
  const ends = deadline(job);
  // Resume whenever a pause was asked for or found, also to abandon one that
  // has not taken hold; pause again after a pause that failed.
  const resume = !!pause && !(pause.state === "failed" && pause.intent === "pause");
  const refused = resume ? null : pauseRefusal(job, t);
  const stop = job.checkpointStop;
  const stopping = stoppingAtCheckpoint(job);
  // Lowering the memory limit: this host's own running jobs only.
  const lowerable = job.status === "running" && !stopping && (!job.executor || job.executor.kind === "local");
  const [lowering, setLowering] = useState(false);
  const [limitDraft, setLimitDraft] = useState("");
  const lowered = job.limitChanges?.length ? job.limitChanges[job.limitChanges.length - 1] : null;
  const kept =
    typeof job.suggestion?.memoryMiB === "number" && typeof job.suggestion.memoryPeakMiB === "number" ? job.suggestion : null;
  return (
    <>
      <JobDetailHeading
        status={stateOf(job, t).mark}
        state={[stateOf(job, t).name, ranFor(job, now, t) || (!job.startedAt && t.notStarted)]
          .filter(Boolean)
          .join(" · ")}
        title={job.name}
        role={active(job) ? "status" : undefined}
      >
        {job.status === "running" && !stopping && (
          // Held: refused, it still says why (Tip `hold`).
          <Tip content={<TipText body={refused ?? (resume ? t.continueSame : t.freeze)} />} hold>
            <button
              type="button"
              className="secondary-button"
              // Only while a request is in flight: a resume that has not taken
              // hold (still frozen, or Core restarted mid-way) is asked again.
              // A job that cannot be paused says why.
              disabled={busy || !!refused}
              aria-description={refused ?? undefined}
              onClick={() => onPause(resume)}
            >
              {resume ? <Play size={12} aria-hidden="true" /> : <Pause size={12} aria-hidden="true" />}
              {resume ? t.resume : t.pauseButton}
            </button>
          </Tip>
        )}
        {lowerable && (
          <Tip content={<TipText body={t.lowerMemoryTitle} />}>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              aria-expanded={lowering}
              onClick={() => {
                setLimitDraft(String(suggestedLimit(job) ?? ""));
                setLowering(!lowering);
              }}
            >
              {t.lowerMemory}
            </button>
          </Tip>
        )}
        {job.status === "running" && job.checkpoint && (stop?.state === "failed" || !stopping) && (
          // Held: paused, it still says to resume first.
          <Tip content={<TipText body={pause ? t.resumeFirst : t.checkpointTitle(job.checkpoint.graceSeconds)} />} hold>
            <button
              type="button"
              className="secondary-button"
              // A paused command cannot save; Core refuses it until resumed.
              disabled={busy || !!pause}
              aria-description={pause ? t.resumeFirst : undefined}
              onClick={() => onCheckpoint(false)}
            >
              <Save size={12} aria-hidden="true" />
              {t.stopAtCheckpoint}
            </button>
          </Tip>
        )}
        {checkpointed(job) && !stop?.resumedAs && (
          <Tip content={<TipText body={t.resumeCheckpointTitle} />}>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => onCheckpoint(true)}
            >
              <StepForward size={12} aria-hidden="true" />
              {t.resumeFromCheckpoint}
            </button>
          </Tip>
        )}
        {active(job) ? (
          <button
            type="button"
            className="secondary-button"
            disabled={busy || job.status === "cancelling"}
            onClick={onCancel}
          >
            <Square size={12} aria-hidden="true" />
            {t.cancel}
          </button>
        ) : (
          // A stage is retried in its run, with its frozen inputs, not rerun as a free job.
          !job.run && (
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={onRerun}
            >
              <RotateCcw size={13} aria-hidden="true" />
              {t.runAgain}
            </button>
          )
        )}
        <SendToAgentButton source={() => jobHandoff(job)} />
      </JobDetailHeading>
      {stop && (job.status === "running" || job.status === "cancelling" || !job.reserved) ? (
        <p className="job-checkpoint-note">
          {sentence(stop.reason)}
          {stopping && stop.deadline && t.stopBy(new Date(stop.deadline).toLocaleString())}
          {stop.state === "checkpointed" && !!job.result?.checkpoint?.files?.length &&
            t.checkpointFiles(job.result.checkpoint.files.length)}
          {stop.resumedAs && (
            <>
              {" "}
              <button type="button" className="quiet-button" onClick={() => onOpen(stop.resumedAs!)}>
                {t.resumedAs}
              </button>
            </>
          )}
        </p>
      ) : pause ? (
        <p className="job-pause-note">
          {pause.state === "paused"
            ? job.executor && job.executor.kind !== "local"
              ? t.pausedOn(job.machine.name)
              : t.pausedHere
            : pause.reason}
          {ends && t.timeoutCounts(ends.toLocaleString())}
          {job.status === "cancelling" && t.cancellingResumes}
        </p>
      ) : (
        job.reason && <p>{job.reason}</p>
      )}
      {Object.entries(job.mail || {})
        .filter(([, mail]) => mail.problem)
        .map(([status, mail]) => (
          <p key={status} className="job-mail-problem">
            {t.mailProblem} {mail.problem}
          </p>
        ))}
      {lowerable && lowering && (
        <form
          className="job-lower-memory"
          onSubmit={(event) => {
            event.preventDefault();
            const value = Number(limitDraft);
            if (!Number.isInteger(value) || value < 1 || value >= job.resources.memoryMiB) return;
            setLowering(false);
            onLowerMemory(value);
          }}
        >
          <label>
            {t.newMemoryLimit}
            <input
              type="number"
              min={1}
              max={job.resources.memoryMiB - 1}
              step={1}
              required
              value={limitDraft}
              onChange={(event) => setLimitDraft(event.target.value)}
            />
          </label>
          <small>{t.lowerMemoryBounds(memory(job.resources.memoryMiB))}</small>
          <div className="job-lower-memory-actions">
            <button type="submit" className="primary-button" disabled={busy}>{t.lowerLimit}</button>
            <button type="button" className="quiet-button" onClick={() => setLowering(false)}>{t.cancelLowering}</button>
          </div>
        </form>
      )}
      {job.limitRefusal && (!lowered || job.limitRefusal.at > lowered.at) && (
        <p className="job-limit-note" role="status">{t.notLowered(job.limitRefusal.reason)}</p>
      )}
      <JobCard title={t.summary}>
        <dl>
          <dt>{t.sourceLabel}</dt>
          <dd>
            {job.taskRef} · {job.agent.name}
          </dd>
          <dt>{t.machine}</dt>
          <dd>
            {job.machine.name}
            {targetNote(job, t) && ` · ${targetNote(job, t)}`}
          </dd>
          <dt>{t.execution}</dt>
          <dd>{job.exclusive ? t.exclusiveExecution : t.normal}</dd>
          {job.admission?.passed && (
            <>
              <dt>{t.admission}</dt>
              <dd className="job-admission">{passedAhead(job.admission.passed, t)}</dd>
            </>
          )}
          <dt>{t.resources}</dt>
          <dd>{t.resourceLine(job.resources.cpuMillis / 1000, memory(job.resources.memoryMiB), memory(job.resources.swapMiB))}</dd>
          {kept && (
            <>
              <dt>{t.suggestedRam}</dt>
              <dd className="job-kept-suggestion">
                {t.keptSuggestion(
                  memory(kept.request?.memoryMiB ?? job.resources.memoryMiB),
                  memory(kept.memoryMiB),
                  kept.basedOn.length,
                  memory(kept.memoryPeakMiB),
                  kept.scope === "project",
                  !!kept.hitMemoryLimit,
                )}
                {kept.request?.verdict === "far_above" && <small>{t.farAboveSuggestion}</small>}
                {kept.request?.verdict === "below_peak" && <small className="job-below-peak">{t.belowPeak}</small>}
              </dd>
            </>
          )}
          {lowered && (
            <>
              <dt>{t.memoryLimit}</dt>
              <dd className="job-limit-changes">
                {t.loweredLine(memory(lowered.fromMiB), memory(lowered.toMiB), lowered.by.name, new Date(lowered.at).toLocaleString())}
              </dd>
            </>
          )}
          {job.gpu && (
            <>
              <dt>GPU</dt>
              <dd className="job-gpu">
                {job.gpuReservation?.length
                  ? job.gpuReservation
                      .map((d) => `${d.index == null ? "" : `GPU ${d.index} · `}${d.name} (${d.uuid}) · ${d.memoryMiB} MiB ${d.mode}`)
                      .join("; ")
                  : `${job.gpu.count && job.gpu.count > 1 ? `${job.gpu.count} × ` : ""}${job.gpu.memoryMiB} MiB ${job.gpu.mode || "exclusive"}${
                      job.gpu.devices?.length ? t.onDevices(job.gpu.devices.join(", ")) : ""
                    }${t.notReserved}`}
              </dd>
            </>
          )}
          <dt>{t.currentRam}</dt>
          <dd>{ramReading(job.usage?.MemoryCurrent, t)}</dd>
          <dt>{t.taskLimit}</dt>
          <dd>
            {job.usage?.TasksMax ||
              job.result?.evidence?.systemd?.TasksMax ||
              t.notReported}
          </dd>
          <dt>{t.peakRam}</dt>
          <dd>
            {ramReading(
              job.usage?.MemoryPeak || job.result?.evidence?.systemd?.MemoryPeak,
              t,
            )}
          </dd>
          <dt>{t.directory}</dt>
          <dd>{job.cwd}</dd>
          {(job.checkpoint || (job.status === "running" && !job.run)) && (
            <>
              <dt>{t.checkpoint}</dt>
              <dd>
                {job.checkpoint
                  ? t.onStop(job.checkpoint.signal || "SIGTERM", job.checkpoint.graceSeconds, job.checkpoint.stoppedExitCode)
                  : t.noCheckpoint}
              </dd>
            </>
          )}
          {(job.resumeOf || job.checkpointFrom?.jobId) && (
            <>
              <dt>{t.resumes}</dt>
              <dd>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => onOpen((job.resumeOf || job.checkpointFrom?.jobId)!)}
                >
                  {t.continuesFrom}
                </button>
              </dd>
            </>
          )}
          <ReportedLines
            cost={job.result?.cost ?? job.reports?.cost}
            progress={job.result?.progress ?? job.reports?.progress}
          />
        </dl>
      </JobCard>
      {job.run && (
        <RunCard
          runId={job.run.id}
          jobId={job.id}
          revision={`${revision}|${job.status}`}
          onOpen={onOpen}
        />
      )}
      {!!job.artifacts?.length && (
        <ArtifactsCard
          jobId={job.id}
          declared={job.artifacts}
          checked={job.result?.artifacts}
          on={job.result?.artifactsOn ?? (job.executor && job.executor.kind !== "local" ? job.machine : null)}
          streamed={typeof job.capabilities?.downloads === "string"}
        />
      )}
      <JobCard title={t.command}>
        <pre className="job-command">
          {job.argv?.map((a) => JSON.stringify(a)).join(" ")}
        </pre>
        {job.snapshot && <p className="job-footnote">{job.snapshot.scope}</p>}
      </JobCard>
      <JobCard
        title={t.output}
        className="job-output"
        aside={<small>{log ? t.written(log.totalBytes.toLocaleString()) : t.loading}</small>}
      >
        {log && (log.oldestOffset > 0 || log.truncated) && <p className="job-footnote">{t.rotated}</p>}
        <pre className="job-log" tabIndex={0}>
          {log?.text || t.noOutput}
        </pre>
      </JobCard>
      {!!job.outputs?.length && (
        <JobCard title={t.declared} className="job-outputs">
          {job.executor && job.executor.kind !== "local" && (
            <p className="job-footnote">{t.outputsOn(job.executor.machineName ?? job.machine.name)}</p>
          )}
          {job.outputs.map((path, index) => (
            <a
              key={path}
              href={`${API_BASE}/api/jobs/${job.id}/outputs/${index}`}
              download
            >
              {path}
            </a>
          ))}
        </JobCard>
      )}
      <ProvenanceCard key={job.id} jobId={job.id} runId={job.run?.id} />
      <details className="job-evidence-details">
        <summary>{t.evidence}</summary>
        <pre className="job-evidence">
          {JSON.stringify(
            job.result || { status: "No terminal evidence yet" },
            null,
            2,
          )}
        </pre>
      </details>
    </>
  );
}

type Draft = {
  agentId: string;
  name: string;
  taskId: string;
  command: string;
  cwd: string;
  cpu: string;
  memory: string;
  swap: string;
  timeout: string;
  env: string;
  inputs: string;
  outputs: string;
  guardGit: boolean;
  exclusive?: boolean;
  /** Empty: no GPU. Devices and count come only from a rerun's original. */
  gpuMemory?: string;
  gpuShared?: boolean;
  gpuDevices?: string[];
  gpuCount?: number;
};

/** What the task's earlier measured runs of the same name or command suggest
 * requesting (T-38 C). */
type Suggestion = {
  memoryMiB: number;
  cpuMillis: number | null;
  memoryPeakMiB: number;
  averageCpuCores: number | null;
  basedOn: { jobId: string }[];
  /** Whose runs it is from: this task's, or (with none of its own) its Project's (YN-6 S2). */
  scope?: "task" | "project";
};
/** The suggestion for the draft, asked again a moment after it changes; null
 * without one. It is only shown: the limits change only if the user says so. */
function useSuggestion(taskId: string, name: string, command: string) {
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  useEffect(() => {
    // A suggestion is for this draft: the last draft's goes at once, before
    // the next one is asked (review 7a85f843).
    setSuggestion(null);
    const task = taskId.trim();
    if (!TASK_KEY.test(task) || (!name.trim() && !command.trim())) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ taskId: task, name: name.trim() });
      if (command.trim()) query.set("argv", JSON.stringify(["/bin/sh", "-c", command]));
      api<{ suggestion?: Suggestion | null }>(`/jobs/suggestion?${query}`, { signal: controller.signal })
        .then((value) => setSuggestion(typeof value?.suggestion?.memoryMiB === "number" ? value.suggestion : null))
        .catch(() => {
          if (!controller.signal.aborted) setSuggestion(null);
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [taskId, name, command]);
  return suggestion;
}

/** A new job: what runs, its limits, then its checks and files. */
function JobForm({
  draft,
  setDraft,
  owners,
  locked,
  busy,
  mac = false,
  onSubmit,
}: {
  draft: Draft;
  setDraft: (draft: Draft) => void;
  owners: Agent[];
  /** An unconfirmed submission keeps its Agent and mode. */
  locked: boolean;
  busy: boolean;
  /** A macOS Core: the job runs on This Mac, its limits declared only. */
  mac?: boolean;
  onSubmit: (event: React.FormEvent) => void;
}) {
  const t = useStrings(jobsText);
  const suggestion = useSuggestion(draft.taskId, draft.name, draft.command);
  return (
    <form className="job-form" onSubmit={onSubmit}>
      <fieldset className="job-form-group">
        <legend>{t.whatRuns}</legend>
        {mac && <p className="job-footnote job-wide job-mac-host">{t.macHost}</p>}
        <label className="job-wide">
          {t.requesting}
          <select
            required
            value={draft.agentId}
            disabled={locked}
            onChange={(e) => setDraft({ ...draft, agentId: e.target.value })}
          >
            <option value="">{t.chooseAgent}</option>
            {owners.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.name}
          <input
            required
            value={draft.name}
            aria-invalid={overLimit(draft.name, coreLimits.jobName) || undefined}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        <FieldLength value={draft.name} limit={coreLimits.jobName} />
        <label>
          {t.existingTask}
          <input
            required
            placeholder="T-47"
            value={draft.taskId}
            onChange={(e) => setDraft({ ...draft, taskId: e.target.value })}
          />
        </label>
        <label className="job-wide">
          {t.cwd}
          <input
            required
            value={draft.cwd}
            onChange={(e) => setDraft({ ...draft, cwd: e.target.value })}
          />
        </label>
        <label className="job-wide">
          {t.command}
          <textarea
            className="job-code"
            required
            rows={3}
            value={draft.command}
            onChange={(e) => setDraft({ ...draft, command: e.target.value })}
            placeholder="python train.py"
          />
        </label>
      </fieldset>
      <fieldset className="job-form-group">
        <legend>{t.limits}</legend>
        <label>
          {t.cpuQuota}
          <input
            type="number"
            min="0.1"
            step="0.1"
            required
            value={draft.cpu}
            onChange={(e) => setDraft({ ...draft, cpu: e.target.value })}
          />
        </label>
        <label>
          {t.ramLimit}
          <input
            type="number"
            min="64"
            required
            value={draft.memory}
            onChange={(e) => setDraft({ ...draft, memory: e.target.value })}
          />
        </label>
        <label>
          {t.swapLimit}
          <input
            type="number"
            min="0"
            required
            value={draft.swap}
            onChange={(e) => setDraft({ ...draft, swap: e.target.value })}
          />
        </label>
        <label>
          {t.timeLimit}
          <input
            type="number"
            min="1"
            max="604800"
            required
            value={draft.timeout}
            onChange={(e) => setDraft({ ...draft, timeout: e.target.value })}
          />
        </label>
        {suggestion && (
          <div className="job-wide job-suggestion" role="note">
            <p>
              {t.suggestion(
                suggestion.basedOn.length,
                memory(suggestion.memoryPeakMiB),
                suggestion.averageCpuCores === null ? null : suggestion.averageCpuCores.toFixed(2),
                memory(suggestion.memoryMiB),
                suggestion.cpuMillis === null ? null : (suggestion.cpuMillis / 1000).toFixed(1),
                suggestion.scope === "project",
              )}
            </p>
            <button
              type="button"
              className="quiet-button"
              onClick={() =>
                setDraft({
                  ...draft,
                  memory: String(suggestion.memoryMiB),
                  ...(suggestion.cpuMillis === null ? {} : { cpu: String(suggestion.cpuMillis / 1000) }),
                })
              }
            >
              {t.useSuggestion}
            </button>
          </div>
        )}
        <div className="job-wide">
          <label className="job-checkbox">
            <input
              type="checkbox"
              checked={draft.exclusive === true}
              disabled={locked}
              onChange={(e) => setDraft({ ...draft, exclusive: e.target.checked })}
            />
            {t.exclusiveRun}
          </label>
          <p className="job-footnote">{t.exclusiveNote}</p>
        </div>
        <label>
          {t.gpuMemory}
          <input
            type="number"
            min="64"
            placeholder={t.noGpu}
            value={draft.gpuMemory || ""}
            disabled={locked}
            onChange={(e) => setDraft({ ...draft, gpuMemory: e.target.value })}
          />
        </label>
        {draft.gpuMemory?.trim() && (
          <div className="job-wide">
            <label className="job-checkbox">
              <input
                type="checkbox"
                checked={draft.gpuShared === true}
                disabled={locked}
                onChange={(e) => setDraft({ ...draft, gpuShared: e.target.checked })}
              />
              {t.sharedGpu}
            </label>
            <p className="job-footnote">{t.sharedNote(draft.gpuDevices?.length ? draft.gpuDevices.join(", ") : null)}</p>
          </div>
        )}
      </fieldset>
      <fieldset className="job-form-group">
        <legend>{t.checksFiles}</legend>
        <details className="job-wide">
          <summary>{t.envChecks}</summary>
          <label>
            {t.env}
            <textarea
              className="job-code"
              rows={3}
              value={draft.env}
              onChange={(e) => setDraft({ ...draft, env: e.target.value })}
            />
          </label>
          <label className="job-checkbox">
            <input
              type="checkbox"
              checked={draft.guardGit}
              onChange={(e) => setDraft({ ...draft, guardGit: e.target.checked })}
            />
            {t.guardGit}
          </label>
          <label>
            {t.inputs}
            <textarea
              className="job-code"
              rows={2}
              value={draft.inputs}
              onChange={(e) => setDraft({ ...draft, inputs: e.target.value })}
            />
          </label>
          <p>{t.captured}</p>
        </details>
        <label className="job-wide">
          {t.outputs}
          <textarea
            className="job-code"
            rows={2}
            value={draft.outputs}
            onChange={(e) => setDraft({ ...draft, outputs: e.target.value })}
            placeholder="reports/result.json"
          />
        </label>
      </fieldset>
      <div className="job-form-footer">
        <small>
          {t.hostNote}
          <br />
          {t.completionNote}
        </small>
        <button className="primary-button" disabled={busy || overLimit(draft.name, coreLimits.jobName)} type="submit">
          {busy ? t.submitting : locked ? t.retry : t.submit}
        </button>
      </div>
    </form>
  );
}
