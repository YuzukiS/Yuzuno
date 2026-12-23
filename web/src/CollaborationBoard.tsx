import { TaskOutcome, TaskOutcomeEditor, firstBlankReport, outcomeTooLong, reportFieldId } from "./TaskOutcome";
import { TaskResearch, type ResearchRecord } from "./TaskResearch";
import { isStepResult, outcomeInput, type OutcomeReport, type OutcomeResult } from "./task-outcome";
import { DeliveryFlow, type DeliveryCandidate } from "./DeliveryFlow";
import { openJobs } from "./Jobs";
import { SendToAgentButton, startHandoffDrag } from "./SendToAgent";
import type { HandoffSource } from "./handoff";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  CircleAlert,
  History,
  ClipboardList,
  Inbox,
  Leaf,
  LoaderCircle,
  MessageCircle,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  X,
} from "lucide-react";
import { api, errorText, post } from "./api";
import { Avatar, Modal, Prose } from "./components";
import type { Agent, Project } from "./types";
import {
  ALL_PROJECTS,
  NO_PROJECT,
  activeProjects,
  inScope,
  projectName,
  projectScope,
  scopeProjectId,
  type ProjectScope,
} from "./projects";
import "./collaboration.css";
import { GitHubLinks, GitHubSummary, type GitHubLink } from "./GitHubLinks";
import { TaskWorkspaces } from "./TaskWorkspaces";
import { relative } from "./home/format";
import { settleWhenLanded } from "./settle";
import { useLanguage, useStrings } from "./i18n";
import { boardText } from "./collaboration-text";
import { DEFAULT_LEVELS, readExecutorTemplates, type ExecutorTemplatesView, type LevelInfo } from "./executor-templates";
import { readPolicy, type Policy } from "./executor-routing";
import { executorInput, notDesignatable, type DesignationInput } from "./designation";
import { DesignationField, DesignationOutcome } from "./DispatchDesignation";
import { TemplateFactsLine } from "./TemplateFacts";
import { harnessNames } from "./storage-overview";
import { executorChoiceText, type ExecutorChoice } from "./executor-choice";
import { lifecycleText, stateDetail, stateLabel, type ExecutorLifecycle } from "./executor-lifecycle";
import { randomId } from "./random-id";
import { Tip, TipLines, TipText } from "./Tip";
import { LongTextField } from "./LongTextField";
import { FieldLength } from "./FieldLength";
import { coreLimits, overLimit } from "./core-limits";

type BoardText = ReturnType<typeof boardText>;

type TaskStatus =
  | "todo"
  | "doing"
  | "blocked"
  | "review"
  | "done"
  | "cancelled";
type ResultStatus = "review" | "done";
type Person = { kind: "user" | "agent" | "system"; id: string; name: string };
type ExecutionSource = {
  agentId: string;
  turnId?: string | null;
  sessionId?: string | null;
};
type ResultLink = { label: string; url: string };
export type ExecutorSlot = {
  agentId: string;
  state: "waiting" | "starting" | "running";
  machine: string;
  position?: number | null;
  reason?: string | null;
  /** Its dispatch was urgent (YN-137): first in the queue, one slot over its machine's limit. Absent otherwise. */
  urgent?: boolean;
  /** How `auto` chose its machine, when it did (T-35 S3b). */
  choice?: ExecutorChoice | null;
  /** Why routing chose its candidate (YN-34 S3b2), with a designated one's outcome (R-112 M9); absent from older Cores. */
  route?: unknown;
};
export interface SharedTask {
  github?: GitHubLink[];
  id: string;
  title: string;
  /** What it is about in plain words, at most 16 characters (T-43); the
   * sidebar names its executor by it. Absent when none is set. */
  shortName?: string | null;
  description: string;
  status: TaskStatus;
  assigneeAgentId?: string | null;
  assignee?: Person | null;
  progress?: string | null;
  blocker?: string | null;
  result?: OutcomeResult | null;
  archivedAt?: string | null;
  /** Project membership; null or absent means no project. */
  projectId?: string | null;
  /** Registered work materials (full view only); paths are information. */
  materials?: { worktree?: string | null; acceptance?: string | null } | null;
  /** Its executor's slot (T-35), when one holds or waits for one: waiting
   * with its place in the queue (1 first), starting, or running. */
  executorSlot?: ExecutorSlot | null;
  /** Its executor's lifecycle (T-36 S3), when its newest dispatch made one. */
  executor?: ExecutorLifecycle | null;
  version: number;
  createdAt: string;
  createdBy: Person;
  updatedAt: string;
  updatedBy: Person;
}
interface Activity {
  seq: number;
  taskId: string;
  kind: "created" | "updated" | "claimed" | "comment" | "result" | "dispatched";
  body?: string;
  actor: Person;
  at: string;
  source?: ExecutionSource | null;
  changes?: Record<string, unknown>;
  /** A comment that is a research record (T-17). */
  research?: ResearchRecord;
}
interface PeerMessage {
  id: string;
  seq: number;
  priority?: "normal" | "urgent";
  body: string;
  sender: Person;
  recipient: Person;
  taskId?: string | null;
  replyTo?: string | null;
  threadId: string;
  createdAt: string;
  firstReadAt?: string | null;
  delivery: { state: string; detail?: Record<string, unknown> | null };
  source?: ExecutionSource | null;
  /** Set by Core on a review's result mail. */
  reviewId?: string | null;
}
interface TaskPage {
  tasks: SharedTask[];
  nextAfterSeq?: number | null;
  hasMore: boolean;
  counts?: Record<TaskStatus, number>;
  /** Pages loaded under the current conditions (client only). */
  pages?: number;
}
interface TaskDetail {
  task: SharedTask;
  activities: Activity[];
  nextAfterSeq?: number | null;
  hasMore: boolean;
  executions: ExecutionSource[];
  /** Its newest mail whose wake-up failed, is tried again or is uncertain (T-50). */
  mailProblems?: MailProblem[];
}
interface MailProblem {
  messageId: string;
  jobId?: string | null;
  status?: string | null;
  problem: string;
}
interface MessagePage {
  messages: PeerMessage[];
  nextAfterSeq?: number | null;
  hasMore: boolean;
}
interface TaskDraft {
  title: string;
  shortName: string;
  description: string;
  status: TaskStatus;
  assigneeAgentId: string;
  progress: string;
  blocker: string;
  projectId: string;
}

const emptyTask: TaskDraft = {
  title: "",
  shortName: "",
  description: "",
  status: "todo",
  assigneeAgentId: "",
  progress: "",
  blocker: "",
  projectId: "",
};
const taskDraft = (task: SharedTask): TaskDraft => ({
  title: task.title,
  shortName: task.shortName || "",
  description: task.description || "",
  status: task.status,
  assigneeAgentId: task.assigneeAgentId || "",
  progress: task.progress || "",
  blocker: task.blocker || "",
  projectId: task.projectId || "",
});
const actorName = (actor: { kind: string; name: string } | null | undefined, t: BoardText) =>
  actor?.name || (actor?.kind === "user" ? t.you : t.agent);
const activeAgents = (agents: Agent[]) =>
  agents.filter((agent) => !agent.closedAt);
const timeLabel = (value?: string) =>
  value && !Number.isNaN(Date.parse(value))
    ? new Date(value).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "";

/** The most characters a task's short name has, as Core counts them (T-43). */
const SHORT_NAME_CHARS = 16;

/** A task's short name (T-43): what it is about in plain words; the
 * sidebar names its executor by it. One line; empty clears it. */
function ShortNameField({ value, onChange, t }: { value: string; onChange: (value: string) => void; t: BoardText }) {
  const hint = useId();
  return (
    <>
      <label className="collab-field">
        <span>
          {t.shortName} <small>{t.optional}</small>
        </span>
        <input
          maxLength={SHORT_NAME_CHARS}
          placeholder={t.shortNamePlaceholder}
          aria-describedby={hint}
          value={value}
          onChange={(event) => onChange(event.target.value.replace(/[\r\n]/g, ""))}
        />
      </label>
      <p id={hint} className="collab-hint">{t.shortNameHint}</p>
    </>
  );
}

/** A task's long fields as Core counts them (YN-106): over, the form sends nothing. */
const draftTooLong = (draft: Pick<TaskDraft, "title" | "description" | "progress" | "blocker">) =>
  overLimit(draft.title, coreLimits.taskTitle) ||
  overLimit(draft.description, coreLimits.taskDescription) ||
  overLimit(draft.progress, coreLimits.taskProgress) ||
  overLimit(draft.blocker, coreLimits.taskBlocker);

/** Only changed fields cross the wire. Comments never participate in this version check. */
export function taskPatch(task: SharedTask, draft: TaskDraft) {
  const before = taskDraft(task);
  const patch: Record<string, string | null> = {};
  for (const key of Object.keys(before) as (keyof TaskDraft)[]) {
    const value = draft[key].trim();
    if (value !== before[key])
      patch[key] =
        (key === "assigneeAgentId" || key === "projectId" || key === "shortName") && !value
          ? null
          : value;
  }
  return patch;
}
export function safeCollaborationLink(value: string): string | null {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}
/** The first paragraph of Markdown text, as one plain line. */
export function plainLine(text: string) {
  const first = text.split(/\n\s*\n/).map((part) => part.trim()).find(Boolean) || "";
  return first
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
/**
 * One line on where a task stands, from the field that describes its current
 * state: a blocked task's reason, a reviewed or finished task's result, work
 * in progress's latest progress, otherwise what the task is. An earlier
 * round's result never stands in for current progress.
 */
/** A task for Send to Agent (T-152): a reference, never an assignment. */
function taskHandoff(task: SharedTask): HandoffSource {
  return {
    kind: "task",
    taskId: task.id,
    title: task.title,
    status: task.status,
    assignee: task.assignee?.name || null,
    version: task.version,
    summary: task.result?.summary || task.progress || task.description || "",
  };
}
export function taskLine(task: SharedTask) {
  const text =
    task.status === "blocked"
      ? task.blocker || task.progress || task.description
      : task.status === "review" || task.status === "done"
        ? task.result?.summary || task.progress || task.description
        : task.status === "doing"
          ? task.progress || task.description
          : task.description;
  return plainLine(text || "");
}
/** A task's result is the current one while it waits for review or is done. */
export const currentResult = (task: SharedTask) =>
  !!task.result && (task.status === "review" || task.status === "done");
const GROUP_ORDER: TaskStatus[] = ["review", "blocked", "doing", "todo", "done", "cancelled"];
/** The list's groups: what waits on someone first, each most recently changed first. */
export function groupTasks(tasks: SharedTask[]) {
  const changed = (task: SharedTask) => Date.parse(task.updatedAt) || 0;
  return GROUP_ORDER.map((status) => ({
    status,
    tasks: tasks
      .filter((task) => task.status === status)
      .sort((a, b) => changed(b) - changed(a)),
  })).filter((group) => group.tasks.length);
}
/** How long the list takes to narrow or widen beside the detail (the CSS
 * grid transition). Leaving ends when that transition does; this much
 * longer is only a fallback for when it reports no end. */
const DETAIL_MOVE_MS = 260;
/** A task's row in the list; ids are compared, never put into a selector. */
const taskRow = (id: string) =>
  [...document.querySelectorAll<HTMLElement>(".collab-task-card")].find((row) => row.dataset.taskId === id);
const DETAIL_LEAVE_FALLBACK_MS = 600;
const quickClose = () =>
  !!window.matchMedia?.("(prefers-reduced-motion: reduce), (max-width: 850px)")
    .matches;
function call<T>(operation: string, body: unknown, signal?: AbortSignal) {
  return api<T>(`/collaboration/${operation}`, {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

/**
 * One read at a time, for a view that each Workspace revision reads again
 * (T-19 F4). A read the reader asks for (the first, Refresh, other
 * conditions, a page, the one after a save) starts at once and supersedes
 * the read in flight, whose answer is then ignored. A revision never
 * cancels a read in flight: it is remembered, and when that read ends one
 * more follows, so the latest revision shows, however slow the answers, with
 * at most one request on its way.
 */
class ReadSlot {
  private generation = 0;
  private busy = false;
  private again = false;
  private controller?: AbortController;
  /** `covers`: it reads what a revision would (not a later page). */
  begin(covers = true) {
    this.controller?.abort();
    this.controller = new AbortController();
    this.again = covers ? false : this.again || this.busy;
    this.busy = true;
    return { generation: ++this.generation, signal: this.controller.signal };
  }
  current(generation: number) {
    return generation === this.generation;
  }
  /** A revision: true when its read may start now; false while one is in flight. */
  revision() {
    if (this.busy) this.again = true;
    return !this.busy;
  }
  /** A read has ended: true when a revision came meanwhile, and one more read is due. */
  end(generation: number) {
    if (generation !== this.generation) return false;
    this.busy = false;
    const again = this.again;
    this.again = false;
    return again;
  }
  /** What is in flight no longer counts: the view closed, or its conditions changed. */
  drop() {
    this.generation++;
    this.controller?.abort();
    this.busy = false;
    this.again = false;
  }
}

/** Keep one request ID after a lost answer; a changed intention gets a new ID. */
function useMutation() {
  const requests = useRef(
    new Map<string, { fingerprint: string; id: string }>(),
  );
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const execute = async <T,>(
    operation: string,
    body: Record<string, unknown>,
  ): Promise<T | null> => {
    if (busy.current) return null;
    const fingerprint = JSON.stringify(body);
    let request = requests.current.get(operation);
    if (!request || request.fingerprint !== fingerprint) {
      request = { fingerprint, id: randomId() };
      requests.current.set(operation, request);
    }
    busy.current = true;
    setPending(true);
    setError("");
    try {
      const answer = await post<T>(`/collaboration/${operation}`, {
        ...body,
        requestId: request.id,
      });
      requests.current.delete(operation);
      return answer;
    } catch (error) {
      setError(errorText(error));
      return null;
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  return { execute, pending, error, clearError: () => setError("") };
}

/** A task's executor and its state (T-36 S3): on its card, and beside its
 * owner in the task's view. Its title says why, and who dispatched it. On a
 * machine `auto` chose, it names that machine, with how in its title, from
 * the same helper as the slot chip (T-35 S3c, agreed with T-36). */
function ExecutorChip({ lifecycle, choice }: { lifecycle: ExecutorLifecycle; choice?: ExecutorChoice | null }) {
  const t = useStrings(lifecycleText);
  const chosen = executorChoiceText(choice, useLanguage());
  const title = [...stateDetail(lifecycle, t), ...(chosen ? [chosen.title] : [])].join("\n");
  return (
    // What the state means, a line each, under the words it shows.
    <Tip content={title ? <TipLines text={`${t.executor} · ${stateLabel(lifecycle, t)}${chosen ? ` · ${chosen.text}` : ""}\n${title}`} /> : null} size="wide">
      <span className="collab-executor-state" data-executor-state={lifecycle.state}>
        {t.executor} · {stateLabel(lifecycle, t)}
        {chosen && ` · ${chosen.text}`}
      </span>
    </Tip>
  );
}

function Status({ status }: { status: TaskStatus }) {
  const t = useStrings(boardText);
  return (
    <span className={`collab-status status-${status}`}>
      <span />
      {t.statuses[status] || status}
    </span>
  );
}
function MutationForm({
  pending,
  children,
  ...props
}: React.ComponentProps<"form"> & { pending: boolean }) {
  return (
    <form {...props} aria-busy={pending}>
      <fieldset className="collab-form-fields" disabled={pending}>
        {children}
      </fieldset>
    </form>
  );
}
function ErrorNote({ text }: { text: string }) {
  return text ? (
    <div className="collab-error" role="alert">
      <CircleAlert size={16} />
      <span>{text}</span>
    </div>
  ) : null;
}
function PersonSelect({
  value,
  onChange,
  agents,
  label,
  empty,
  disabled = false,
}: {
  value: string;
  onChange: (id: string) => void;
  agents: Agent[];
  label: string;
  empty?: string;
  disabled?: boolean;
}) {
  const t = useStrings(boardText);
  return (
    <label className="collab-field">
      <span>{label}</span>
      <select
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{empty ?? t.unassigned}</option>
        {value && !activeAgents(agents).some((agent) => agent.id === value) && (
          <option value={value}>
            {agents.find((agent) => agent.id === value)?.name || t.previousAgent}
            {t.unavailableSuffix}
          </option>
        )}
        {activeAgents(agents).map((agent) => (
          <option key={agent.id} value={agent.id}>
            {agent.name}
            {agent.remote ? ` · ${agent.remote.machine.name}` : ""}
            {agent.status === "offline" ? t.offlineSuffix : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

/** "" means no project. Archived projects stay visible only when already chosen. */
function ProjectSelect({
  value,
  onChange,
  projects,
  label,
}: {
  value: string;
  onChange: (id: string) => void;
  projects: Project[];
  label?: string;
}) {
  const t = useStrings(boardText);
  const current = projects.find((project) => project.id === value);
  return (
    <label className="collab-field">
      <span>{label ?? t.project}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t.noProject}</option>
        {current?.archivedAt && (
          <option value={current.id}>
            {current.name}
            {t.archivedSuffix}
          </option>
        )}
        {activeProjects(projects).map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
    </label>
  );
}
const projectFilterInput = (filter: ProjectScope) =>
  filter === ALL_PROJECTS
    ? {}
    : { projectId: filter === NO_PROJECT ? null : scopeProjectId(filter) };
const OPEN_STATUSES: TaskStatus[] = ["todo", "doing", "blocked", "review"];
/** One set of conditions for the list, its counts and every page, all applied by Core. */
function listConditions(status: string, owner: string, project: ProjectScope) {
  return {
    ...(status === "active"
      ? { statuses: OPEN_STATUSES }
      : status === "all"
        ? {}
        : { status }),
    ...(owner ? { assigneeAgentId: owner } : {}),
    ...projectFilterInput(project),
  };
}
/** Core's conditions, used only to keep loaded pages in step after a save. */
function matchesConditions(
  task: SharedTask,
  status: string,
  owner: string,
  project: ProjectScope,
) {
  if (task.archivedAt || !inScope(task, project)) return false;
  if (owner && task.assigneeAgentId !== owner) return false;
  if (status === "active") return OPEN_STATUSES.includes(task.status);
  return status === "all" || task.status === status;
}

export function CollaborationBoard({
  open,
  onOpenChange,
  agents,
  onOpenAgent,
  disabled = false,
  revision: workspaceRevision = 0,
  projects = [],
  scope = ALL_PROJECTS,
  focus = null,
  workspaceId = "",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: Agent[];
  initialAgentId?: string;
  onOpenAgent: (id: string, turnId?: string) => void;
  disabled?: boolean;
  revision?: number;
  projects?: Project[];
  /** The window's project; the board starts there each time it opens. */
  scope?: ProjectScope;
  /** A link to one task, optionally to one of its reviews. */
  focus?: { taskId: string; reviewId?: string; section?: "workspaces"; at: number } | null;
  /** Which Workspace the board is reading: what is kept per record names it (T-17). */
  workspaceId?: string;
}) {
  const t = useStrings(boardText);
  const language = useLanguage();
  const [tab, setTab] = useState<"tasks" | "messages">("tasks");
  const [page, setPage] = useState<TaskPage | null>(null);
  // The list other filters replace stays, dimmed and busy, until Core answers
  // for them (T-19 CB-03). Kept in a ref as it is set, not as it renders: a
  // read that fails at once answers before the render that marks the list.
  const [stale, setStaleState] = useState(false);
  const staleRef = useRef(stale);
  const setStale = (value: boolean) => {
    staleRef.current = value;
    setStaleState(value);
  };
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // The detail slides in beside the list, and out again before it unmounts;
  // moving to another task only fades its content in.
  const [leaving, setLeaving] = useState(false);
  const [entry, setEntry] = useState<"open" | "switch">("open");
  const leaveTimer = useRef<number | undefined>(undefined);
  const finishLeave = useRef<(() => void) | null>(null);
  const detailOpen = (selected !== null || creating) && !leaving;
  const stay = () => {
    window.clearTimeout(leaveTimer.current);
    finishLeave.current = null;
    setLeaving(false);
  };
  /** The task whose card had focus when it was opened. */
  const followFocus = useRef<string | null>(null);
  const showTask = (id: string) => {
    followFocus.current = document.activeElement === taskRow(id) ? id : null;
    setEntry(detailOpen ? "switch" : "open");
    stay();
    setCreating(false);
    setSelected(id);
  };
  /** Focus returns to the row the detail was opened from (or New task). */
  const returnFocus = (id: string | null) =>
    window.requestAnimationFrame(() => {
      const target = id ? taskRow(id) : document.querySelector<HTMLElement>(".collab-new");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "nearest" });
    });
  const closeDetail = () => {
    window.clearTimeout(leaveTimer.current);
    followFocus.current = null;
    const from = creating ? null : selected;
    const done = () => {
      window.clearTimeout(leaveTimer.current);
      finishLeave.current = null;
      setLeaving(false);
      setSelected(null);
      setCreating(false);
      returnFocus(from);
    };
    if (quickClose()) return done();
    setLeaving(true);
    finishLeave.current = done;
    leaveTimer.current = window.setTimeout(done, DETAIL_LEAVE_FALLBACK_MS);
  };
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);
  // A card opened from becomes its row: focus follows it there. (The dialog
  // takes focus when the card goes, so where focus is now cannot tell.)
  useEffect(() => {
    if (!selected || leaving || followFocus.current !== selected) return;
    const frame = window.requestAnimationFrame(() => {
      followFocus.current = null;
      taskRow(selected)?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selected, leaving]);
  // The narrower list reflows; the open task's row stays in view.
  useEffect(() => {
    if (!selected || leaving) return;
    const timer = window.setTimeout(() => {
      taskRow(selected)?.scrollIntoView?.({ block: "nearest" });
    }, DETAIL_MOVE_MS + 60);
    return () => window.clearTimeout(timer);
  }, [selected, leaving]);
  const [status, setStatus] = useState("active");
  const [owner, setOwner] = useState("");
  const [projectFilter, setProjectFilter] = useState<ProjectScope>(scope);
  useEffect(() => {
    if (open) setProjectFilter(scope);
  }, [open, scope]);
  const [reviewFocus, setReviewFocus] = useState<{
    taskId: string;
    reviewId?: string;
    section?: "workspaces";
  } | null>(null);
  useEffect(() => {
    if (!focus) return;
    setEntry("open");
    stay();
    setSelected(focus.taskId);
    setReviewFocus(focus);
    setCreating(false);
    setTab("tasks");
  }, [focus]);
  useEffect(() => {
    if (!open) setReviewFocus(null);
  }, [open]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  // Later pages are never replaced behind the user's back; they are told.
  const [outdated, setOutdated] = useState(false);
  const conditions = JSON.stringify(
    listConditions(status, owner, projectFilter),
  );
  const [taskReads] = useState(() => new ReadSlot());
  // Reads a revision: at once, or after the read on its way (catchUpAfter).
  const catchUp = useRef(() => {});
  const [catchUpAfter, setCatchUpAfter] = useState<number | null>(null);
  const pageRef = useRef(page);
  pageRef.current = page;
  const loadTasks = useCallback(
    async (afterSeq?: number, quiet = false) => {
      // A newer request (other conditions, or a reload) supersedes this one:
      // its response, error and completion are all ignored.
      const { generation, signal } = taskReads.begin(afterSeq === undefined);
      // A background reload (a Workspace revision) shows nothing: Refresh
      // neither spins nor turns off, and an error stays until an answer
      // replaces it (T-19 CB-04).
      if (!quiet) {
        setLoading(true);
        setError("");
      }
      try {
        const next = await call<TaskPage>(
          "task_list",
          {
            ...JSON.parse(conditions),
            ...(afterSeq === undefined ? {} : { afterSeq }),
            limit: 100,
          },
          signal,
        );
        if (!taskReads.current(generation)) return;
        setPage((previous) =>
          afterSeq === undefined || !previous
            ? { ...next, pages: 1 }
            : {
                ...next,
                pages: (previous.pages || 1) + 1,
                tasks: [
                  ...previous.tasks,
                  ...next.tasks.filter(
                    (task) => !previous.tasks.some((old) => old.id === task.id),
                  ),
                ],
              },
        );
        if (afterSeq === undefined) {
          setOutdated(false);
          setStale(false);
        }
        setError("");
      } catch (error) {
        if (!taskReads.current(generation)) return;
        setError(errorText(error));
        // Other filters could not be read: the list they replace goes too.
        if (afterSeq === undefined && staleRef.current) {
          setPage(null);
          setStale(false);
        }
      } finally {
        if (taskReads.current(generation)) setLoading(false);
        if (taskReads.end(generation)) setCatchUpAfter(generation);
      }
    },
    [conditions, taskReads],
  );
  // Other filters keep the cards shown, dimmed and busy, until Core answers
  // for them, rather than a spinner in their place (T-19 CB-03). An empty
  // list is not kept: nothing says nothing matches before Core has answered.
  // Opening the board or its tab starts from nothing.
  const listedConditions = useRef(conditions);
  useEffect(() => {
    const refiltered = listedConditions.current !== conditions;
    listedConditions.current = conditions;
    if (refiltered && pageRef.current?.tasks.length) setStale(true);
    else {
      setPage(null);
      setStale(false);
    }
    setOutdated(false);
    if (open && tab === "tasks" && !disabled) void loadTasks();
    return () => taskReads.drop();
  }, [open, tab, disabled, conditions, loadTasks, taskReads]);
  /**
   * Workspace revisions arrive every few seconds, changed or not. With only
   * the first page loaded it is simply reloaded. Later pages are kept, and
   * the user is told only when Core's counts or the first 200 matching
   * tasks (Core's largest page, one request) differ from what is loaded.
   * Edits to tasks beyond the first 200 show after Refresh. One read at a
   * time: a revision during one is read once it ends (ReadSlot).
   */
  const checkForChanges = useCallback(async () => {
    if (!taskReads.revision()) return;
    const loaded = pageRef.current;
    if (!loaded) return;
    if ((loaded.pages || 1) <= 1) {
      void loadTasks(undefined, true);
      return;
    }
    const { generation, signal } = taskReads.begin();
    try {
      const first = await call<TaskPage>(
        "task_list",
        { ...JSON.parse(conditions), limit: 200 },
        signal,
      );
      const current = pageRef.current;
      if (!taskReads.current(generation) || !current) return;
      const versions = new Map(current.tasks.map((t) => [t.id, t.version]));
      const changed =
        JSON.stringify(first.counts || {}) !==
          JSON.stringify(current.counts || {}) ||
        first.tasks.some((task) => versions.get(task.id) !== task.version);
      if (changed) setOutdated(true);
    } catch {
      /* A failed background check changes nothing; Refresh is still there. */
    } finally {
      if (taskReads.end(generation)) setCatchUpAfter(generation);
    }
  }, [conditions, loadTasks, taskReads]);
  catchUp.current = () => void checkForChanges();
  // A revision that came during a read is read once that read's answer is on
  // the board: after the render that shows it, so what it reads (pageRef: no
  // page yet, one page or more) is that answer's. Not once the board has
  // closed, turned to other conditions or started another read.
  useEffect(() => {
    if (catchUpAfter === null) return;
    setCatchUpAfter(null);
    if (open && !disabled && taskReads.current(catchUpAfter)) catchUp.current();
  }, [catchUpAfter, open, disabled, taskReads]);
  // Only a Workspace revision is read again: other conditions, opening the
  // board or another tab read for themselves, and once is enough.
  const seenWorkspaceRevision = useRef(workspaceRevision);
  const revisionDue = useRef(false);
  useEffect(() => {
    if (seenWorkspaceRevision.current !== workspaceRevision) {
      seenWorkspaceRevision.current = workspaceRevision;
      revisionDue.current = true;
    }
    if (!open || disabled) {
      revisionDue.current = false;
      return;
    }
    if (!revisionDue.current) return;
    const timer = window.setTimeout(() => {
      revisionDue.current = false;
      setRevision((n) => n + 1);
      if (tab === "tasks") catchUp.current();
    }, 600);
    return () => window.clearTimeout(timer);
  }, [workspaceRevision, open, disabled, tab]);
  const refresh = () => {
    setRevision((n) => n + 1);
    void loadTasks();
  };
  // The user's own save that moves its row: the row is brought into view and
  // settles, once (T-19 CB-12). Nothing for anyone else's change, nor while
  // the list is hidden behind the task (narrow): it lands, as after a smooth
  // jump, only where it shows and holds still.
  const movedBySave = useRef<string | null>(null);
  const saveSettled = useRef<(() => void) | null>(null);
  const saved = (task: SharedTask) => {
    const matches = matchesConditions(task, status, owner, projectFilter);
    const place = (list: SharedTask[]) => {
      const groups = groupTasks(list);
      const group = groups.findIndex((group) => group.tasks.some((existing) => existing.id === task.id));
      return `${group}:${groups.flatMap((group) => group.tasks).findIndex((existing) => existing.id === task.id)}`;
    };
    setPage((previous) => {
      if (!previous) return previous;
      const old = previous.tasks.find((existing) => existing.id === task.id);
      const counts = previous.counts ? { ...previous.counts } : undefined;
      if (counts && old)
        counts[old.status] = Math.max(0, counts[old.status] - 1);
      if (counts && matches)
        counts[task.status] = (counts[task.status] || 0) + 1;
      // A task that no longer matches leaves the list instead of lingering.
      const tasks = old
        ? matches
          ? previous.tasks.map((existing) =>
              existing.id === task.id ? task : existing,
            )
          : previous.tasks.filter((existing) => existing.id !== task.id)
        : matches
          ? [task, ...previous.tasks]
          : previous.tasks;
      movedBySave.current = old && matches && place(previous.tasks) !== place(tasks) ? task.id : null;
      return { ...previous, tasks, counts };
    });
    // With only the first page loaded, Core's own answer replaces the estimate.
    if ((pageRef.current?.pages || 1) <= 1) void loadTasks();
    // A save of the task already open leaves its pane as it is: changing
    // the entry would play the switch again (T-19 CB-13). A task just
    // created takes the place of the New task pane.
    if (creating || selected !== task.id) setEntry("switch");
    stay();
    setCreating(false);
    setSelected(task.id);
  };
  const tasks = page?.tasks || [];
  /** With no task open, one grid of cards (each says its status); beside
   * an open task, and while it leaves, rows under status headings. Both
   * keep the same order: what waits on someone first, newest change first. */
  const groups = groupTasks(tasks);
  const listAsRows = detailOpen || leaving;
  // Cards become rows beside an open task, and come back once it has gone:
  // the list that takes over fades in, rather than swapping under the
  // moving column (T-19 CB-09). Set before the paint that shows it.
  const [listFlip, setListFlip] = useState(false);
  const listMode = useRef(listAsRows);
  useLayoutEffect(() => {
    if (listMode.current === listAsRows) return;
    listMode.current = listAsRows;
    setListFlip(true);
  }, [listAsRows]);
  const flipEnded = (event: React.AnimationEvent) => {
    if (event.target === event.currentTarget) setListFlip(false);
  };
  // Core's answer for other filters takes over from the dimmed list: it fades
  // in as the list does beside a task (T-19 CB-03).
  const wasStale = useRef(stale);
  useLayoutEffect(() => {
    if (wasStale.current && !stale && page) setListFlip(true);
    wasStale.current = stale;
  }, [stale, page]);
  useLayoutEffect(() => {
    const id = movedBySave.current;
    if (!id) return;
    movedBySave.current = null;
    const row = taskRow(id);
    if (!row) return;
    row.scrollIntoView?.({ block: "nearest" });
    saveSettled.current = settleWhenLanded(row, "data-settle", true, "animation");
  }, [page]);
  useEffect(() => () => saveSettled.current?.(), []);
  const taskButton = (task: SharedTask, card: boolean) => {
    const agent = agents.find(
      (agent) => agent.id === task.assigneeAgentId,
    );
    const line = taskLine(task);
    return (
      <button
        className={`collab-task-card ${selected === task.id ? "selected" : ""}`}
        key={task.id}
        onClick={() => showTask(task.id)}
        aria-pressed={selected === task.id}
        data-task-id={task.id}
        data-status={task.status}
        // Dragged onto an Agent, a reference in its draft (T-152).
        draggable
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "copy";
          startHandoffDrag(event, taskHandoff(task));
        }}
      >
        <span className="collab-row-head">
          {card ? (
            <span className="collab-card-top">
              <Status status={task.status} />
              <span className="collab-task-id">{task.id}</span>
            </span>
          ) : (
            <span className="collab-task-id">{task.id}</span>
          )}
          <span className="collab-row-title">{task.title}</span>
        </span>
        <span
          className={`collab-row-line${line ? "" : " is-empty"}`}
        >
          {line || t.emptyLine[task.status]}
        </span>
        <span className="collab-row-meta">
          <span className="collab-row-owner">
            {agent ? (
              <>
                <Avatar agent={agent} small />
                <span>{agent.name}</span>
              </>
            ) : (
              <span>
                {task.assignee?.name || t.notAssigned}
              </span>
            )}
          </span>
          {projectFilter === ALL_PROJECTS &&
            task.projectId && (
              <span className="collab-task-project">
                {projectName(task.projectId, projects)}
              </span>
            )}
          {task.executor ? (
            <ExecutorChip lifecycle={task.executor} choice={task.executorSlot?.choice} />
          ) : task.executorSlot && (() => {
            // The machine `auto` chose, and how, when it did (T-35 S3).
            const choice = executorChoiceText(task.executorSlot.choice, language);
            const help = t.executorSlotHelp(task.executorSlot.state, task.executorSlot.reason);
            const urgent = task.executorSlot.urgent ? ` · ${t.executorSlotUrgent}` : "";
            return (
              <Tip content={<TipLines text={`${t.executorSlot(task.executorSlot.state, task.executorSlot.position, task.executorSlot.reason)}${urgent}${choice ? ` · ${choice.text}` : ""}\n${choice ? `${help}\n${choice.title}` : help}`} />} size="wide">
                <span
                  className="collab-executor-slot"
                  data-slot-state={task.executorSlot.state}
                >
                  {t.executorSlot(task.executorSlot.state, task.executorSlot.position, task.executorSlot.reason)}
                  {urgent}
                  {choice && ` · ${choice.text}`}
                </span>
              </Tip>
            );
          })()}
          <GitHubSummary links={task.github} openOnly />
          {currentResult(task) && (
            <span className="collab-has-result">
              <Check size={13} />
              {t.result}
            </span>
          )}
          <Tip content={<TipText title={t.updatedAt(timeLabel(task.updatedAt))} />}>
            <time
              className="collab-row-time"
              dateTime={task.updatedAt}
            >
              {relative(task.updatedAt, language)}
            </time>
          </Tip>
        </span>
      </button>
    );
  };
  const total = page?.counts
    ? Object.values(page.counts).reduce((n, count) => n + count, 0)
    : tasks.length;
  const filtered =
    status !== "all" || !!owner || projectFilter !== ALL_PROJECTS;
  const openAgent = (id: string, turnId?: string) => {
    onOpenChange(false);
    onOpenAgent(id, turnId);
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={t.title}
      description={t.description}
    >
      <div className="collaboration">
        <div className="collab-tabs" role="tablist" aria-label={t.tabs}>
          <button
            role="tab"
            aria-selected={tab === "tasks"}
            aria-controls="collab-tasks"
            onClick={() => setTab("tasks")}
          >
            <ClipboardList size={17} />
            {t.tasks}
          </button>
          <button
            role="tab"
            aria-selected={tab === "messages"}
            aria-controls="collab-messages"
            onClick={() => setTab("messages")}
          >
            <MessageCircle size={17} />
            {t.messages}
          </button>
        </div>
        {disabled ? (
          <div className="collab-empty">
            <Leaf size={34} />
            <h3>{t.disabledTitle}</h3>
            <p>{t.disabledText}</p>
          </div>
        ) : tab === "tasks" ? (
          <section
            id="collab-tasks"
            role="tabpanel"
            aria-label={t.tasks}
            className={`collab-task-layout ${detailOpen ? "with-detail" : leaving ? "detail-leaving" : ""}`}
            data-entry={entry}
            onTransitionEnd={(event) => {
              // The list is back at full width: the detail has gone.
              if (event.target === event.currentTarget && event.propertyName === "grid-template-columns")
                finishLeave.current?.();
            }}
          >
            <div className={`collab-task-list${stale ? " is-stale" : ""}`}>
              <div className="collab-list-heading">
                <div>
                  <h3>{t.listTitle}</h3>
                  <p>{t.listIntro}</p>
                </div>
                <button
                  className="primary-button collab-new"
                  onClick={() => {
                    setEntry(detailOpen ? "switch" : "open");
                    stay();
                    setSelected(null);
                    setCreating(true);
                  }}
                >
                  <Plus size={16} />
                  {t.newTask}
                </button>
              </div>
              <div className="collab-filters">
                <label className="collab-field">
                  <span>{t.show}</span>
                  <select
                    value={status}
                    onChange={(event) => setStatus(event.target.value)}
                  >
                    <option value="active">{t.openTasks}</option>
                    <option value="all">{t.allTasks}</option>
                    {Object.entries(t.statuses).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="collab-field">
                  <span>{t.project}</span>
                  <select
                    value={projectFilter}
                    onChange={(event) =>
                      setProjectFilter(event.target.value as ProjectScope)
                    }
                  >
                    <option value={ALL_PROJECTS}>{t.allProjects}</option>
                    {activeProjects(projects).map((project) => (
                      <option key={project.id} value={projectScope(project.id)}>
                        {project.name}
                      </option>
                    ))}
                    <option value={NO_PROJECT}>{t.noProject}</option>
                  </select>
                </label>
                <PersonSelect
                  agents={agents}
                  value={owner}
                  onChange={setOwner}
                  label={t.owner}
                  empty={t.everyone}
                />
                <Tip content={<TipText title={loading ? t.refreshingTasks : t.refreshTasks} />} describe={false} hold>
                  <button
                    className="icon-button"
                    disabled={loading}
                    onClick={refresh}
                    aria-label={t.refreshTasks}
                    aria-busy={loading || undefined}
                  >
                    <RefreshCw size={17} className={loading ? "spin" : ""} />
                  </button>
                </Tip>
              </div>
              <ErrorNote text={error} />
              {outdated && (
                <div className="collab-outdated" role="status">
                  <span>{t.outdated}</span>
                  <button
                    className="text-button"
                    disabled={loading}
                    onClick={refresh}
                  >
                    {t.refreshTasks}
                  </button>
                </div>
              )}
              {!page && (loading || !error) ? (
                <div className="collab-loading">
                  <LoaderCircle className="spin" size={20} />
                  {t.gathering}
                </div>
              ) : (
                <>
                  {/* Under other conditions an empty page is never kept, so this never
                      shows before Core answers; a background reload of the same
                      empty answer must not unmount it (focus, flicker). */}
                  {page && !tasks.length && !error && (
                    <div className="collab-empty">
                      <Leaf size={34} />
                      <h3>
                        {filtered ? t.emptyFilteredTitle : t.emptyTitle}
                      </h3>
                      <p>
                        {filtered ? t.emptyFiltered : t.emptyText}
                      </p>
                      <button
                        className="secondary-button"
                        onClick={() => {
                          setEntry("open");
                          stay();
                          setCreating(true);
                        }}
                      >
                        <Plus size={15} />
                        {t.createTask}
                      </button>
                    </div>
                  )}
                  {listAsRows ? (
                    <div className={`collab-groups${listFlip ? " collab-list-flip" : ""}`} aria-busy={stale || undefined} onAnimationEnd={flipEnded}>
                      {groups.map((group) => (
                        <section
                          key={group.status}
                          className={`collab-group group-${group.status}`}
                          aria-label={t.group(t.statuses[group.status], group.tasks.length)}
                        >
                          <h4 className="collab-group-head">
                            <Status status={group.status} />
                            <span className="collab-group-count">
                              {group.tasks.length}
                            </span>
                          </h4>
                          <div className="collab-rows">
                            {group.tasks.map((task) => taskButton(task, false))}
                          </div>
                        </section>
                      ))}
                    </div>
                  ) : (
                    <div className={`collab-cards${listFlip ? " collab-list-flip" : ""}`} aria-busy={stale || undefined} onAnimationEnd={flipEnded}>
                      {groups.flatMap((group) => group.tasks).map((task) => taskButton(task, true))}
                    </div>
                  )}
                  {page && tasks.length > 0 && (
                    <p className="collab-list-count" role="status">
                      {t.showing(tasks.length, total, filtered)}
                    </p>
                  )}
                  {page?.hasMore && (
                    <div className="collab-load-more">
                      <p>{t.moreMatch}</p>
                      <button
                        className="secondary-button"
                        disabled={loading || page.nextAfterSeq == null}
                        onClick={() => void loadTasks(page.nextAfterSeq!)}
                      >
                        {t.loadMore}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
            {creating ? (
              <NewTask
                key="new-task"
                agents={agents}
                projects={projects}
                initialProjectId={scopeProjectId(projectFilter) || ""}
                onClose={closeDetail}
                onSaved={saved}
              />
            ) : (
              selected && (
                <TaskPane
                  // One pane per Workspace and task (T-17): its read, its
                  // generations and its drafts belong to that task. The same
                  // task ID in another Workspace is another task, so turning
                  // to it starts a new pane; the board itself stays.
                  key={`${workspaceId}\n${selected}`}
                  id={selected}
                  workspaceId={workspaceId}
                  agents={agents}
                  projects={projects}
                  revision={revision}
                  onClose={closeDetail}
                  onSaved={saved}
                  onOpenAgent={openAgent}
                  reviewId={
                    reviewFocus?.taskId === selected
                      ? reviewFocus.reviewId
                      : undefined
                  }
                  focusWorkspaces={reviewFocus?.taskId === selected && reviewFocus.section === "workspaces"}
                />
              )
            )}
          </section>
        ) : (
          <Messages
            key="messages"
            agents={agents}
            onOpenAgent={openAgent}
            onOpenTask={(id, reviewId) => {
              setEntry("open");
              stay();
              setSelected(id);
              setReviewFocus(reviewId ? { taskId: id, reviewId } : null);
              setCreating(false);
              setStatus("all");
              setOwner("");
              setTab("tasks");
            }}
            revision={revision}
          />
        )}
      </div>
    </Modal>
  );
}

function NewTask({
  agents,
  projects,
  initialProjectId,
  onClose,
  onSaved,
}: {
  agents: Agent[];
  projects: Project[];
  initialProjectId: string;
  onClose: () => void;
  onSaved: (task: SharedTask) => void;
}) {
  const t = useStrings(boardText);
  const [draft, setDraft] = useState({
    ...emptyTask,
    projectId: initialProjectId,
  });
  const mutation = useMutation();
  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (!draft.title.trim() || draftTooLong(draft)) return;
    const answer = await mutation.execute<{ task: SharedTask }>("task_create", {
      title: draft.title.trim(),
      ...(draft.shortName.trim() ? { shortName: draft.shortName.trim() } : {}),
      description: draft.description.trim(),
      ...(draft.assigneeAgentId
        ? { assigneeAgentId: draft.assigneeAgentId }
        : {}),
      // The GUI always states the project; only agents rely on a default.
      projectId: draft.projectId || null,
    });
    if (answer) onSaved(answer.task);
  }
  return (
    <aside className="collab-detail" aria-label={t.newTask}>
      <div className="collab-detail-top">
        <span className="collab-eyebrow">
          <Leaf size={15} />
          {t.eyebrow}
        </span>
        <button
          className="icon-button"
          onClick={onClose}
          aria-label={t.closeNew}
        >
          <X size={17} />
        </button>
      </div>
      <MutationForm
        pending={mutation.pending}
        onSubmit={create}
        className="collab-form"
      >
        <label className="collab-field">
          <span>{t.taskTitle}</span>
          <input
            autoFocus
            required
            placeholder={t.titlePlaceholder}
            value={draft.title}
            aria-invalid={overLimit(draft.title, coreLimits.taskTitle) || undefined}
            onChange={(event) =>
              setDraft({ ...draft, title: event.target.value })
            }
          />
        </label>
        <FieldLength value={draft.title} limit={coreLimits.taskTitle} />
        <ShortNameField t={t} value={draft.shortName} onChange={(shortName) => setDraft({ ...draft, shortName })} />
        <LongTextField
          slot="task:new:description"
          label={t.descriptionLabel}
          optional={t.optional}
          placeholder={t.descriptionPlaceholder}
          value={draft.description}
          onChange={(description) => setDraft((current) => ({ ...current, description }))}
          limit={coreLimits.taskDescription}
          returnKey="newline"
          readOnly={mutation.pending}
        />
        <PersonSelect
          agents={agents}
          value={draft.assigneeAgentId}
          onChange={(assigneeAgentId) =>
            setDraft({ ...draft, assigneeAgentId })
          }
          label={t.owner}
        />
        <ProjectSelect
          projects={projects}
          value={draft.projectId}
          onChange={(projectId) => setDraft({ ...draft, projectId })}
        />
        <p className="collab-hint">{t.ownerHint}</p>
        <ErrorNote text={mutation.error} />
        <button
          className="primary-button"
          disabled={mutation.pending || !draft.title.trim() || draftTooLong(draft)}
        >
          {mutation.pending ? (
            <LoaderCircle className="spin" size={15} />
          ) : (
            <Plus size={15} />
          )}
          {t.create}
        </button>
      </MutationForm>
    </aside>
  );
}

function TaskPane({
  id,
  workspaceId,
  agents,
  projects,
  revision,
  onClose,
  onSaved,
  onOpenAgent,
  reviewId,
  focusWorkspaces = false,
}: {
  id: string;
  workspaceId: string;
  agents: Agent[];
  projects: Project[];
  revision: number;
  onClose: () => void;
  onSaved: (task: SharedTask) => void;
  onOpenAgent: (id: string, turnId?: string) => void;
  /** Open this review's report among the task's PR reviews. */
  reviewId?: string;
  /** Opened at its Workspace section (from Data & storage, T-193). */
  focusWorkspaces?: boolean;
}) {
  const t = useStrings(boardText);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const [editBase, setEditBase] = useState<SharedTask | null>(null);
  const [editVersion, setEditVersion] = useState(0);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState("");
  const [editing, setEditing] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [toAgentId, setToAgentId] = useState("");
  // Or a new executor Core creates (T-34): a general one ("", YN-2) or from a template.
  const [from, setFrom] = useState<"agent" | "template">("agent");
  const [templateId, setTemplateId] = useState("");
  // The task's short name, which names a new executor in the sidebar (T-43).
  const [shortName, setShortName] = useState("");
  const [templates, setTemplates] = useState<ExecutorTemplatesView["available"] | null>(null);
  const [general, setGeneral] = useState<ExecutorTemplatesView["general"]>(undefined);
  const [templatesError, setTemplatesError] = useState("");
  // What each permission level is, as the templates' view says (for the chosen template's line, R-112 M7).
  const [levels, setLevels] = useState<LevelInfo[]>(DEFAULT_LEVELS);
  // The routing policy, for whether this dispatch can designate a model and which (R-112 M9); null while unread.
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [policyError, setPolicyError] = useState("");
  // The user's own designation for this dispatch: none (routing's order) by default.
  const [designation, setDesignation] = useState<DesignationInput | null>(null);
  const [instruction, setInstruction] = useState("");
  const [urgent, setUrgent] = useState(false);
  const [comment, setComment] = useState("");
  const [result, setResult] = useState("");
  const [resultOutcome, setResultOutcome] = useState<OutcomeReport | undefined>();
  // The criterion whose report was left empty when the result was submitted.
  const [blankReport, setBlankReport] = useState("");
  const [resultStatus, setResultStatus] = useState<ResultStatus>("review");
  const [resultVersion, setResultVersion] = useState(0);
  const [deliveryCandidate, setDeliveryCandidate] = useState<DeliveryCandidate | null>(null);
  const [submitDelivery, setSubmitDelivery] = useState(false);
  useEffect(() => { setSubmitDelivery(false); }, [deliveryCandidate?.flowId, deliveryCandidate?.round]);
  const [links, setLinks] = useState<ResultLink[]>([]);
  const [notice, setNotice] = useState<"" | "sent">("");
  // Linking, PR operations, review and delivery setup: shown on request.
  const [managing, setManaging] = useState(false);
  const mutation = useMutation();
  const [reads] = useState(() => new ReadSlot());
  // A revision that came during a read, read once that read ends.
  const catchUp = useRef(() => {});
  // An answer arriving after this pane closed (another task or Workspace)
  // reports nothing to the board.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      reads.drop();
    };
  }, [reads]);
  const load = useCallback(
    async (afterSeq?: number, quiet = false) => {
      const { generation } = reads.begin(afterSeq === undefined);
      // A background reload (each Workspace revision) shows nothing: Refresh
      // neither spins nor turns off, and an error stays until an answer
      // replaces it (T-19 TD-01). The latest load ends the spin, whichever.
      if (!quiet) {
        setLoading(true);
        setReadError("");
      }
      try {
        const next = await call<TaskDetail>("task_get", {
          taskId: id,
          ...(afterSeq === undefined ? {} : { afterSeq }),
          limit: 50,
        });
        if (reads.current(generation)) setReadError("");
        if (reads.current(generation))
          setDetail((previous) =>
            afterSeq === undefined
              ? next
              : {
                  ...next,
                  activities: [
                    ...(previous?.activities || []),
                    ...next.activities.filter(
                      (activity) =>
                        !previous?.activities.some(
                          (old) => old.seq === activity.seq,
                        ),
                    ),
                  ],
                },
          );
      } catch (error) {
        if (reads.current(generation)) setReadError(errorText(error));
      } finally {
        if (reads.current(generation)) setLoading(false);
        if (reads.end(generation)) catchUp.current();
      }
    },
    [id, reads],
  );
  catchUp.current = () => void load(undefined, true);
  // Its first read is shown; each revision after it is read again quietly,
  // one read at a time (ReadSlot).
  useEffect(() => {
    void load();
  }, [load]);
  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    if (reads.revision()) void load(undefined, true);
  }, [revision, load, reads]);
  const task = detail?.task;
  const owner = agents.find((agent) => agent.id === task?.assigneeAgentId);
  // The templates a dispatch can use (the Workspace's), and the general executor its Project's defaults make.
  const templatesFor = dispatching && from === "template" ? task?.projectId ?? "" : null;
  useEffect(() => {
    if (templatesFor === null) return;
    const read = new AbortController();
    setTemplates(null);
    setGeneral(undefined);
    setTemplatesError("");
    readExecutorTemplates(read.signal, templatesFor || undefined)
      .then((view) => {
        setTemplates(view.available);
        setGeneral(view.general);
        setLevels(view.levels);
      })
      .catch((error) => {
        if (read.signal.aborted) return;
        setTemplates([]);
        setTemplatesError(errorText(error));
      });
    setPolicy(null);
    setPolicyError("");
    readPolicy(read.signal)
      .then((view) => setPolicy(view.policy))
      .catch((error) => {
        if (!read.signal.aborted) setPolicyError(errorText(error));
      });
    return () => read.abort();
  }, [templatesFor]);
  // The template chosen (none: a general executor, which follows routing), and the designation this dispatch carries:
  // only where it can take one, and only a candidate the policy has enabled now.
  const chosenTemplate = templateId ? templates?.find(({ template }) => template.id === templateId)?.template ?? null : null;
  const designated = designation && !notDesignatable(policy, chosenTemplate)
    && policy?.candidates.some((c) => c.enabled === true && c.id === designation.candidateId) ? designation : null;
  const changed = (next: SharedTask) => {
    if (!alive.current) return;
    setDetail((previous) =>
      previous ? { ...previous, task: next } : previous,
    );
    onSaved(next);
    void load();
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!task || !draft || !editBase || draftTooLong(draft)) return;
    const patch = taskPatch(editBase, draft);
    if (!Object.keys(patch).length) {
      setEditing(false);
      return;
    }
    const answer = await mutation.execute<{ task: SharedTask }>("task_update", {
      taskId: id,
      expectedVersion: editVersion,
      patch,
    });
    if (answer) {
      setEditing(false);
      changed(answer.task);
    }
  };
  const dispatch = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!task || (from === "agent" && !toAgentId) || overLimit(instruction, coreLimits.dispatchNote)) return;
    let version = task.version;
    // A new executor goes by its task's short name: a changed one is saved first.
    const short = shortName.trim();
    if (from === "template" && short !== (task.shortName || "")) {
      const named = await mutation.execute<{ task: SharedTask }>("task_update", {
        taskId: id,
        expectedVersion: version,
        patch: { shortName: short || null },
      });
      if (!named) return;
      changed(named.task);
      version = named.task.version;
    }
    const answer = await mutation.execute<{ task: SharedTask }>(
      "task_dispatch",
      {
        taskId: id,
        expectedVersion: version,
        ...(from === "agent" ? { toAgentId } : { executor: executorInput(templateId, designated) }),
        priority: urgent ? "urgent" : "normal",
        ...(instruction.trim() ? { body: instruction.trim() } : {}),
      },
    );
    if (answer) {
      setDispatching(false);
      setInstruction("");
      setUrgent(false);
      setDesignation(null);
      setNotice("sent");
      changed(answer.task);
    }
  };
  const submitResult = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!task || !result.trim()) return;
    if (links.some((link) => !safeCollaborationLink(link.url))) return;
    if (overLimit(result, coreLimits.resultSummary) || outcomeTooLong(resultOutcome)) return;
    // A criterion's report is required, as its field once said to the browser.
    const blank = firstBlankReport(resultOutcome);
    setBlankReport(blank ?? "");
    if (blank) {
      document.getElementById(reportFieldId(blank))?.focus();
      return;
    }
    const answer = await mutation.execute<{ task: SharedTask }>(
      "task_submit_result",
      {
        taskId: id,
        expectedVersion: resultVersion,
        summary: result.trim(),
        ...(resultOutcome ? { outcome: outcomeInput(resultOutcome) } : {}),
        links: links.map((link) => {
          const url = safeCollaborationLink(link.url)!;
          return { label: link.label.trim() || new URL(url).hostname, url };
        }),
        status: resultStatus,
        ...(submitDelivery && deliveryCandidate && resultStatus === "review" ? { delivery: deliveryCandidate } : {}),
      },
    );
    if (answer) {
      setReporting(false);
      setResult("");
      setLinks([]);
      changed(answer.task);
    }
  };
  const addComment = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!comment.trim() || overLimit(comment, coreLimits.taskComment)) return;
    const sent = comment;
    const answer = await mutation.execute<unknown>("task_comment", {
      taskId: id,
      body: sent.trim(),
    });
    if (answer) {
      setComment((current) => (current === sent ? "" : current));
      void load();
    }
  };
  // Outcomes and gaps lead the detail; CRUD and the original result transaction
  // stay alongside them. Older reports keep their historical label.
  const current = task && (task.status === "review" || task.status === "done");
  // An intermediate result is the newest step of work going on (YN-4).
  const earlier = !!task?.result && !current && !isStepResult(task);
  const resultSection = task && (
          <section className="collab-section collab-result">
            <div className="collab-section-heading">
              <h4>
                {earlier ? <History size={16} /> : <Check size={16} />}
                {earlier ? t.earlierResult : task.result && !current ? t.stepResult : t.theResult}
              </h4>
              <button
                className="text-button"
                disabled={mutation.pending}
                onClick={() => {
                  setReporting(!reporting);
                  setResultVersion(task.version);
                  setResultStatus(task.status === "done" ? "done" : "review");
                  setResult(task.result?.summary || "");
                  setResultOutcome(task.result?.outcome || undefined);
                  setBlankReport("");
                  setLinks(task.result?.links || []);
                  mutation.clearError();
                }}
              >
                {task.result ? t.updateResult : t.addResult}
              </button>
            </div>
            <TaskOutcome task={task} onOpenAgent={onOpenAgent} availableAgents={agents.map(agent => agent.id)}
              ownerName={agents.find((agent) => agent.id === task.assigneeAgentId)?.name} />
            {reporting && (
              <MutationForm
                pending={mutation.pending}
                className="collab-form collab-inset"
                onSubmit={submitResult}
              >
                {task.version !== resultVersion && (
                  <div className="collab-conflict" role="status">
                    <p>{t.resultConflict}</p>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setResultVersion(task.version)}
                    >
                      {t.useCurrent}
                    </button>
                  </div>
                )}
                <LongTextField
                  slot={`task:${id}:result`}
                  label={t.resultSummary}
                  placeholder={t.resultPlaceholder}
                  value={result}
                  onChange={setResult}
                  limit={coreLimits.resultSummary}
                  returnKey="newline"
                  readOnly={mutation.pending}
                  required
                />
                <TaskOutcomeEditor
                  value={resultOutcome}
                  onChange={(next) => {
                    setResultOutcome(next);
                    if (blankReport && !next?.criteria.some((c) => c.id === blankReport && !c.report.trim())) setBlankReport("");
                  }}
                  agents={agents.filter(agent => !agent.closedAt)}
                  readOnly={mutation.pending}
                  blankReport={blankReport}
                />
                <label className="collab-field">
                  <span>{t.afterResult}</span>
                  <select
                    value={resultStatus}
                    onChange={(event) =>
                      setResultStatus(
                        event.target.value === "done" ? "done" : "review",
                      )
                    }
                  >
                    <option value="review">{t.readyReview}</option>
                    <option value="done">{t.done}</option>
                  </select>
                </label>
                {deliveryCandidate && resultStatus === "review" && <label className="delivery-submit"><input type="checkbox" checked={submitDelivery} onChange={event => setSubmitDelivery(event.target.checked)} />{t.startDelivery(deliveryCandidate.headSha.slice(0, 8), deliveryCandidate.round)}</label>}
                {links.map((link, index) => (
                  <div className="collab-link-fields" key={index}>
                    <label className="collab-field">
                      <span>{t.linkLabel}</span>
                      <input
                        value={link.label}
                        onChange={(event) =>
                          setLinks(
                            links.map((row, i) =>
                              i === index
                                ? { ...row, label: event.target.value }
                                : row,
                            ),
                          )
                        }
                      />
                    </label>
                    <label className="collab-field">
                      <span>{t.webAddress}</span>
                      <input
                        type="url"
                        required
                        placeholder="https://…"
                        value={link.url}
                        onChange={(event) =>
                          setLinks(
                            links.map((row, i) =>
                              i === index
                                ? { ...row, url: event.target.value }
                                : row,
                            ),
                          )
                        }
                        aria-invalid={
                          !!link.url && !safeCollaborationLink(link.url)
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() =>
                        setLinks(links.filter((_, i) => i !== index))
                      }
                      aria-label={t.removeLink(index + 1)}
                    >
                      <X size={15} />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="text-button"
                  disabled={links.length >= 30}
                  onClick={() => setLinks([...links, { label: "", url: "" }])}
                >
                  <Plus size={14} />
                  {t.addLink}
                </button>
                {links.some(
                  (link) => link.url && !safeCollaborationLink(link.url),
                ) && (
                  <p className="collab-hint">{t.httpHint}</p>
                )}
                <button
                  className="primary-button"
                  disabled={
                    mutation.pending ||
                    !result.trim() ||
                    links.some((link) => !safeCollaborationLink(link.url)) ||
                    overLimit(result, coreLimits.resultSummary) ||
                    outcomeTooLong(resultOutcome)
                  }
                >
                  <Check size={15} />
                  {t.saveResult}
                </button>
              </MutationForm>
            )}
          </section>
  );
  return (
    <aside className="collab-detail" aria-label={t.details}>
      <div className="collab-detail-top">
        {/* Beside the list a close button; alone (narrow), a way back to it. */}
        <button className="collab-back" onClick={onClose}>
          <ArrowLeft size={16} />
          {t.allTasks}
        </button>
        <Tip content={<TipText title={loading ? t.refreshingDetails : t.refreshDetails} />} describe={false} hold>
          <button
            className="icon-button"
            onClick={() => void load()}
            disabled={loading}
            aria-label={t.refreshDetails}
            aria-busy={loading || undefined}
          >
            <RefreshCw size={16} className={loading ? "spin" : ""} />
          </button>
        </Tip>
        <Tip content={<TipText title={t.close} />} describe={false}>
          <button
            className="icon-button collab-close"
            onClick={onClose}
            aria-label={t.closeTask}
          >
            <X size={17} />
          </button>
        </Tip>
      </div>
      <ErrorNote text={readError} />
      {!task ? (
        !readError && (
          <div className="collab-loading">
            <LoaderCircle size={18} className="spin" />
            {t.opening}
          </div>
        )
      ) : (
        <>
          <div className="collab-task-title">
            <div className="collab-card-heading">
              <Status status={task.status} />
              <span className="collab-task-id" data-task-id={task.id}>
                {task.id}
              </span>
              <span className="collab-task-project">
                {projectName(task.projectId, projects) || t.noProject}
              </span>
            </div>
            <h3>{task.title}</h3>
            <div className="collab-owner-line">
              {owner ? (
                <>
                  <Avatar agent={owner} small />
                  <button
                    className="text-button"
                    onClick={() => onOpenAgent(owner.id)}
                  >
                    {owner.name}
                    <ArrowUpRight size={13} />
                  </button>
                  {task.executor && <ExecutorChip lifecycle={task.executor} choice={task.executorSlot?.choice} />}
                </>
              ) : (
                <span>{task.assignee?.name || t.notAssigned}</span>
              )}
            </div>
            {/* A designated model and what became of it: given, fell back and where, or stopped, with why (R-112 M9). */}
            <DesignationOutcome route={task.executorSlot?.route} />
            <div className="collab-task-actions">
              <button className="secondary-button" onClick={() => openJobs({taskId:task.id})}>{t.relatedJobs}</button>
              {/* A reference in an Agent's draft (T-152), unlike Give to agent below. */}
              <SendToAgentButton source={() => taskHandoff(task)} />
              <button
                className="primary-button"
                disabled={mutation.pending}
                onClick={() => {
                  setDispatching(!dispatching);
                  setToAgentId(task.assigneeAgentId || "");
                  setFrom("agent");
                  setTemplateId("");
                  setDesignation(null);
                  setShortName(task.shortName || "");
                  setUrgent(false);
                  mutation.clearError();
                }}
              >
                <Send size={15} />
                {t.give}
              </button>
              <button
                className="secondary-button"
                disabled={mutation.pending}
                onClick={() => {
                  setDraft(taskDraft(task));
                  setEditBase(task);
                  setEditVersion(task.version);
                  setEditing(!editing);
                  mutation.clearError();
                }}
              >
                {t.edit}
              </button>
            </div>
          </div>
          <ErrorNote text={mutation.error} />
          {mutation.error && editing && (
            <p className="collab-hint">{t.editsKept}</p>
          )}
          {notice && (
            <p className="collab-notice" role="status">
              <Check size={15} />
              {notice === "sent" ? t.sent : null}
            </p>
          )}
          {dispatching && (
            <MutationForm
              pending={mutation.pending}
              onSubmit={dispatch}
              className="collab-form collab-inset"
            >
              <h4>{t.sendAlong}</h4>
              <fieldset className="collab-dispatch-from">
                <legend>{t.dispatchFrom}</legend>
                <label>
                  <input type="radio" name="dispatch-from" checked={from === "agent"} onChange={() => setFrom("agent")} />
                  <span>{t.toAgent}</span>
                </label>
                <label>
                  <input type="radio" name="dispatch-from" checked={from === "template"} onChange={() => setFrom("template")} />
                  <span>{t.newExecutor}</span>
                </label>
              </fieldset>
              {from === "agent" ? (
                <PersonSelect
                  agents={agents}
                  value={toAgentId}
                  onChange={setToAgentId}
                  label={t.sendTo}
                  empty={t.chooseAgent}
                />
              ) : (
                <>
                  <label className="collab-field">
                    <span>{t.template}</span>
                    <select value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                      <option value="">{general ? t.generalAs(harnessNames[general.harness] ?? general.harness, general.harnessSource) : t.general}</option>
                      {templates?.map(({ template }) => (
                        <option key={template.id} value={template.id}>{template.label}</option>
                      ))}
                    </select>
                  </label>
                  {templatesError ? <ErrorNote text={t.templatesUnread(templatesError)} />
                    : templates?.length === 0 ? <p className="collab-hint">{t.noTemplates}</p>
                    : <p className="collab-hint">{t.templateHint}</p>}
                  {/* What the chosen one holds its executor to, and what it only tells it (R-112 M7). */}
                  {templates && (templateId === "" || chosenTemplate) && (
                    <TemplateFactsLine template={chosenTemplate} routingOn={policy ? policy.enabled : null} levels={levels} />
                  )}
                  {/* This dispatch's own model, through routing only (R-112 M9). */}
                  {templates && (templateId === "" || chosenTemplate) && (
                    <DesignationField
                      policy={policy}
                      error={policyError}
                      template={chosenTemplate}
                      generalLabel={general?.label ?? t.general}
                      value={designated}
                      onChange={setDesignation}
                      disabled={mutation.pending}
                    />
                  )}
                  <ShortNameField t={t} value={shortName} onChange={setShortName} />
                </>
              )}
              <LongTextField
                slot={`task:${id}:dispatch-note`}
                label={t.note}
                optional={t.optional}
                placeholder={t.notePlaceholder}
                value={instruction}
                onChange={setInstruction}
                limit={coreLimits.dispatchNote}
                returnKey="newline"
                readOnly={mutation.pending}
              />
              <label className="collab-urgent-option">
                <input
                  type="checkbox"
                  checked={urgent}
                  onChange={(event) => setUrgent(event.target.checked)}
                />
                <span>{t.urgent}</span>
              </label>
              <p className="collab-hint">{t.urgencyHint}</p>
              <button
                className="primary-button"
                disabled={
                  mutation.pending ||
                  overLimit(instruction, coreLimits.dispatchNote) ||
                  (from === "agent"
                    ? !toAgentId || !activeAgents(agents).some((agent) => agent.id === toAgentId)
                    : templateId !== "" && !templates?.some(({ template }) => template.id === templateId))
                }
              >
                <Send size={14} />
                {from === "agent" ? t.assignSend : t.createSend}
              </button>
            </MutationForm>
          )}
          {editing && draft && (
            <MutationForm
              pending={mutation.pending}
              className="collab-form collab-inset"
              onSubmit={save}
            >
              {task.version !== editVersion && (
                <div className="collab-conflict" role="status">
                  <p>{t.conflict}</p>
                  <details>
                    <summary>{t.compare}</summary>
                    <dl>
                      {Object.keys(taskPatch(editBase!, draft)).map((key) => (
                        <div key={key}>
                          <dt>{t.fields[key]}</dt>
                          <dd>
                            {key === "projectId"
                              ? projectName(task.projectId, projects) || t.noProject
                              : String(taskDraft(task)[key as keyof TaskDraft] || t.notSet)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setEditVersion(task.version)}
                  >
                    {t.keepFields}
                  </button>
                </div>
              )}
              <label className="collab-field">
                <span>{t.taskTitle}</span>
                <input
                  required
                  value={draft.title}
                  aria-invalid={overLimit(draft.title, coreLimits.taskTitle) || undefined}
                  onChange={(event) =>
                    setDraft({ ...draft, title: event.target.value })
                  }
                />
              </label>
              <FieldLength value={draft.title} limit={coreLimits.taskTitle} />
              <ShortNameField t={t} value={draft.shortName} onChange={(shortName) => setDraft({ ...draft, shortName })} />
              <LongTextField
                slot={`task:${id}:description`}
                label={t.descriptionLabel}
                value={draft.description}
                onChange={(description) => setDraft((current) => current && { ...current, description })}
                limit={coreLimits.taskDescription}
                returnKey="newline"
                readOnly={mutation.pending}
              />
              <div className="collab-form-pair">
                <label className="collab-field">
                  <span>{t.taskStatus}</span>
                  <select
                    value={draft.status}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        status: event.target.value as TaskStatus,
                      })
                    }
                  >
                    {Object.entries(t.statuses).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <PersonSelect
                  agents={agents}
                  value={draft.assigneeAgentId}
                  onChange={(assigneeAgentId) =>
                    setDraft({ ...draft, assigneeAgentId })
                  }
                  label={t.owner}
                />
              </div>
              <ProjectSelect
                projects={projects}
                value={draft.projectId}
                onChange={(projectId) => setDraft({ ...draft, projectId })}
              />
              <LongTextField
                slot={`task:${id}:progress`}
                label={t.latestProgress}
                optional={t.optional}
                value={draft.progress}
                onChange={(progress) => setDraft((current) => current && { ...current, progress })}
                limit={coreLimits.taskProgress}
                returnKey="newline"
                readOnly={mutation.pending}
              />
              <LongTextField
                slot={`task:${id}:blocker`}
                label={t.inTheWay}
                optional={t.optional}
                value={draft.blocker}
                onChange={(blocker) => setDraft((current) => current && { ...current, blocker })}
                limit={coreLimits.taskBlocker}
                returnKey="newline"
                readOnly={mutation.pending}
              />
              <div className="collab-actions">
                <button
                  className="primary-button"
                  disabled={mutation.pending || !draft.title.trim() || draftTooLong(draft)}
                >
                  <Check size={15} />
                  {t.saveChanges}
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={mutation.pending}
                  onClick={() => setEditing(false)}
                >
                  {t.cancel}
                </button>
              </div>
            </MutationForm>
          )}
          {resultSection}
          {task.blocker && (
            <section className="collab-blocker">
              <CircleAlert size={18} />
              <div>
                <h4>{t.waitingOn}</h4>
                <p>{task.blocker}</p>
              </div>
            </section>
          )}
          {!!detail?.mailProblems?.length && (
            <section className="collab-blocker collab-mail-problems">
              <CircleAlert size={18} />
              <div>
                <h4>{t.mailProblems}</h4>
                {detail.mailProblems.map((mail) => (
                  <p key={mail.messageId}>
                    {mail.jobId && t.jobMail(mail.status || "", mail.jobId)}
                    {mail.problem}
                  </p>
                ))}
              </div>
            </section>
          )}
          {task.progress && (
            <section className="collab-section">
              <h4>{t.whereThingsStand}</h4>
              <Prose text={task.progress} />
            </section>
          )}
          {!editing && task.description && (
            <section className="collab-section">
              <h4>{t.theWork}</h4>
              <Prose text={task.description} />
            </section>
          )}
          <section className="collab-section collab-delivery" aria-label={t.delivery}>
            <div className="collab-section-heading">
              <h4>{t.delivery}</h4>
              <button
                type="button"
                className="quiet-button"
                aria-expanded={managing}
                onClick={() => setManaging((value) => !value)}
              >
                <Settings2 size={14} />
                {managing ? t.manageDone : t.manage}
              </button>
            </div>
            <GitHubLinks
              key={task.id}
              taskId={task.id}
              reviewId={reviewId}
              manage={managing}
              onManage={() => setManaging(true)}
            />
            <DeliveryFlow
              key={`delivery-${task.id}`}
              taskId={task.id}
              revision={revision + task.version}
              onCandidate={setDeliveryCandidate}
              manage={managing}
            />
          </section>
          <TaskWorkspaces key={`workspaces-${task.id}`} taskId={task.id} materialsWorktree={task.materials?.worktree} focused={focusWorkspaces} />
          {!!detail.executions?.length && (
            <section className="collab-section">
              <h4>{t.relatedConversations}</h4>
              <div className="collab-executions">
                {detail.executions.map((source, index) => {
                  const agent = agents.find(
                    (agent) => agent.id === source.agentId,
                  );
                  return agent ? (
                    <button
                      key={`${source.agentId}:${source.turnId || index}`}
                      className="secondary-button"
                      onClick={() =>
                        onOpenAgent(agent.id, source.turnId || undefined)
                      }
                    >
                      <MessageCircle size={14} />
                      {agent.name}
                      <ArrowUpRight size={13} />
                    </button>
                  ) : (
                    <span
                      className="collab-hint"
                      key={`${source.agentId}:${source.turnId || index}`}
                    >
                      {t.removedAgent}
                    </span>
                  );
                })}
              </div>
            </section>
          )}
          <section className="collab-section">
            <h4>{t.activity}</h4>
            <div className="collab-activity">
              {detail.activities.map((activity) => (
                <article key={activity.seq}>
                  <div className="collab-activity-heading">
                    <strong>{actorName(activity.actor, t)}</strong>
                    <time>{timeLabel(activity.at)}</time>
                  </div>
                  {activity.body ? (
                    <Prose text={activity.body} />
                  ) : (
                    <p className="collab-hint">{t.activityKinds[activity.kind]}</p>
                  )}
                  {activity.research && (
                    <TaskResearch workspaceId={workspaceId} taskId={detail.task.id} seq={activity.seq} record={activity.research} />
                  )}
                  {activity.source &&
                    agents.some(
                      (agent) => agent.id === activity.source?.agentId,
                    ) && (
                      <button
                        className="text-button"
                        onClick={() =>
                          onOpenAgent(
                            activity.source!.agentId,
                            activity.source!.turnId || undefined,
                          )
                        }
                      >
                        {t.viewConversation}
                        <ArrowUpRight size={13} />
                      </button>
                    )}
                </article>
              ))}
            </div>
            {detail.hasMore && (
              <button
                className="text-button"
                disabled={loading || detail.nextAfterSeq == null}
                onClick={() => void load(detail.nextAfterSeq!)}
              >
                {t.moreUpdates}
              </button>
            )}
            <MutationForm
              pending={mutation.pending}
              className="collab-form collab-comment"
              onSubmit={addComment}
            >
              <LongTextField
                slot={`task:${id}:comment`}
                label={t.addNoteLabel}
                placeholder={t.commentPlaceholder}
                value={comment}
                onChange={setComment}
                limit={coreLimits.taskComment}
                returnKey="send"
                readOnly={mutation.pending}
              />
              <div className="collab-comment-foot">
                <span>{t.sharedOnTask}</span>
                <button
                  className="secondary-button"
                  disabled={mutation.pending || !comment.trim() || overLimit(comment, coreLimits.taskComment)}
                >
                  <MessageCircle size={14} />
                  {t.addNote}
                </button>
              </div>
            </MutationForm>
          </section>
        </>
      )}
    </aside>
  );
}

function Messages({
  agents,
  onOpenAgent,
  onOpenTask,
  revision,
}: {
  agents: Agent[];
  onOpenAgent: (id: string, turnId?: string) => void;
  onOpenTask: (id: string, reviewId?: string) => void;
  revision: number;
}) {
  const t = useStrings(boardText);
  const [mailbox, setMailbox] = useState("");
  const [page, setPage] = useState<MessagePage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reads] = useState(() => new ReadSlot());
  // The message a reply answers, once reached: it settles (T-19 MS-03).
  const replySettled = useRef<(() => void) | null>(null);
  useEffect(() => () => replySettled.current?.(), []);
  // A revision that came during a read, read once that read ends.
  const catchUp = useRef(() => {});
  const load = useCallback(
    async (afterSeq?: number, quiet = false) => {
      const { generation: request } = reads.begin(afterSeq === undefined);
      // As the board's list and a task's detail: a revision's reload shows
      // nothing, and an error stays until an answer replaces it (T-19 MS-01).
      if (!quiet) {
        setLoading(true);
        setError("");
      }
      try {
        const next = await call<MessagePage>("peer_read", {
          ...(mailbox ? { agentId: mailbox } : {}),
          ...(afterSeq === undefined ? {} : { afterSeq }),
          limit: 50,
        });
        if (reads.current(request)) setError("");
        if (reads.current(request))
          setPage((previous) =>
            afterSeq === undefined
              ? next
              : {
                  ...next,
                  messages: [
                    ...(previous?.messages || []),
                    ...next.messages.filter(
                      (message) =>
                        !previous?.messages.some(
                          (old) => old.id === message.id,
                        ),
                    ),
                  ],
                },
          );
      } catch (error) {
        if (reads.current(request)) setError(errorText(error));
      } finally {
        if (reads.current(request)) setLoading(false);
        if (reads.end(request)) catchUp.current();
      }
    },
    [mailbox, reads],
  );
  catchUp.current = () => void load(undefined, true);
  useEffect(() => {
    setPage(null);
    void load();
    return () => reads.drop();
  }, [load, reads]);
  // Each revision is read again quietly, one read at a time (ReadSlot).
  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    if (reads.revision()) void load(undefined, true);
  }, [revision, load, reads]);
  return (
    <section
      id="collab-messages"
      role="tabpanel"
      aria-label={t.messages}
      className="collab-messages"
    >
      <div className="collab-mailbox">
        <div className="collab-list-heading">
          <div>
            <h3>{t.msgTitle}</h3>
            <p>{t.msgIntro}</p>
          </div>
        </div>
        <div className="collab-filters">
          <label className="collab-field">
            <span>{t.mailbox}</span>
            <select
              value={mailbox}
              onChange={(event) => setMailbox(event.target.value)}
            >
              <option value="">{t.allAgents}</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                  {agent.closedAt ? t.closedSuffix : ""}
                </option>
              ))}
            </select>
          </label>
          <Tip content={<TipText title={loading ? t.refreshingMessages : t.refreshMessages} />} describe={false} hold>
            <button
              className="icon-button"
              disabled={loading}
              onClick={() => void load()}
              aria-label={t.refreshMessages}
              aria-busy={loading || undefined}
            >
              <RefreshCw size={17} className={loading ? "spin" : ""} />
            </button>
          </Tip>
        </div>
        <ErrorNote text={error} />
        {!page && loading ? (
          <div className="collab-loading">
            <LoaderCircle size={18} className="spin" />
            {t.openingMailbox}
          </div>
        ) : !page?.messages.length && !error ? (
          <div className="collab-empty">
            <Inbox size={33} />
            <h3>{t.quiet}</h3>
            <p>{mailbox ? t.quietAgent : t.quietAll}</p>
          </div>
        ) : (
          <div className="collab-message-list">
            {page?.messages.map((message) => {
              const sender = message.sender;
              const senderId = sender.kind === "agent" ? sender.id : null;
              const senderAgent = agents.find((agent) => agent.id === senderId);
              return (
                <article
                  className="collab-message"
                  key={message.id}
                  id={`peer-message-${message.id}`}
                  tabIndex={-1}
                >
                  <div className="collab-message-heading">
                    <strong>{senderAgent?.name || actorName(sender, t)}</strong>
                    <span>
                      {t.to(
                        agents.find((agent) => agent.id === message.recipient.id)?.name ||
                          message.recipient.name ||
                          t.previousAgentLower,
                      )}
                    </span>
                    {message.priority === "urgent" && (
                      <span className="collab-urgent-badge">{t.urgentBadge}</span>
                    )}
                    <time>{timeLabel(message.createdAt)}</time>
                  </div>
                  {message.replyTo &&
                    (page?.messages.some(
                      (item) => item.id === message.replyTo,
                    ) ? (
                      <button
                        className="collab-reply-label"
                        onClick={() => {
                          const original = document.getElementById(
                            `peer-message-${message.replyTo}`,
                          );
                          if (!original) return;
                          const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
                          original.scrollIntoView({
                            block: "center",
                            behavior: smooth ? "smooth" : "auto",
                          });
                          original.focus({ preventScroll: true });
                          replySettled.current = settleWhenLanded(original, "data-settle", smooth, "animation");
                        }}
                      >
                        {t.replyEarlier}
                        <ArrowUpRight size={12} />
                      </button>
                    ) : (
                      <span className="collab-reply-label">{t.replyEarlier}</span>
                    ))}
                  {message.taskId && (
                    <button
                      className="collab-message-task"
                      aria-label={t.viewTask(message.taskId)}
                      onClick={() => onOpenTask(message.taskId!)}
                    >
                      <ClipboardList size={13} />
                      <span>{message.taskId}</span>
                      <ArrowUpRight size={12} />
                    </button>
                  )}
                  {message.taskId &&
                    message.sender.kind === "system" &&
                    typeof message.reviewId === "string" && (
                      <button
                        className="collab-message-task"
                        onClick={() =>
                          onOpenTask(message.taskId!, message.reviewId!)
                        }
                      >
                        <span>{t.openReview}</span>
                        <ArrowUpRight size={12} />
                      </button>
                    )}
                  <Prose text={message.body} />
                  <div className="collab-message-footer">
                    <span>
                      {message.firstReadAt
                        ? t.fetched
                        : message.delivery?.state === "sending" &&
                            message.delivery?.detail?.mode === "hook"
                          ? t.awaitingTool
                          : t.deliveryStates[message.delivery?.state] || t.savedInMailbox}
                    </span>
                    {message.delivery?.state === "delivered" &&
                      typeof message.delivery?.detail?.mode === "string" &&
                      ["steer", "start", "hook"].includes(
                        message.delivery.detail.mode,
                      ) && (
                        <span className="collab-delivery-mode">
                          {t.modes[message.delivery.detail.mode as string]}
                        </span>
                      )}
                    {senderAgent && (
                      <button
                        className="text-button"
                        onClick={() =>
                          onOpenAgent(
                            senderAgent.id,
                            message.source?.turnId || undefined,
                          )
                        }
                      >
                        {t.senderConversation}
                        <ArrowUpRight size={12} />
                      </button>
                    )}
                    {typeof message.delivery?.detail?.turnId === "string" &&
                      agents.some(
                        (agent) => agent.id === message.recipient.id,
                      ) && (
                        <button
                          className="text-button"
                          onClick={() =>
                            onOpenAgent(
                              message.recipient.id,
                              message.delivery.detail!.turnId as string,
                            )
                          }
                        >
                          {t.recipientConversation}
                          <ArrowUpRight size={12} />
                        </button>
                      )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {page?.hasMore && (
          <button
            className="secondary-button"
            disabled={loading || page.nextAfterSeq == null}
            onClick={() => void load(page.nextAfterSeq!)}
          >
            {t.loadMoreMessages}
          </button>
        )}
      </div>
    </section>
  );
}
