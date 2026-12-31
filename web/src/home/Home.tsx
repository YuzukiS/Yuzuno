import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { House, LayoutGrid, ListOrdered, LoaderCircle } from "lucide-react";
import { animates, motionMs } from "../motion";
import { errorText } from "../api";
import { langTag, useLanguage } from "../i18n";
import { shellText } from "../shell-text";
import type { Agent, HomeReplyOrigin, Project } from "../types";
import { reportLinkHref, type MessageLink, type ReportLink } from "../deep-link";
import { arrivalOf, sameSectionLive } from "../home-reply/home-reply-model";
import { ReplyArrival } from "../home-reply/ReplyArrival";
import { rememberSeenBlocks } from "./brief/block-changes";
import { keepUnchanged, projectDomId, sectionDomId, widgetsDomId } from "./brief-layout";
import { useHistoryBodies, withBodies } from "./history-bodies";
import { historyRevision, useHistoryPages } from "./history-pages";
import { readCompactHome } from "./compact-home";
import { homeRecoveryVersion, onHomeRecovery, signalHomeRecovery, transientReadError } from "./read-recovery";
import { markOpened, markSeen, readHome, saveHomeOrder, type SeenMark } from "./home-api";
import { usePhone } from "../phone-layout";
import { useDelayedPresence, useSurfaceIn } from "../surface";
import { useSelectionHold } from "./selection-hold";
import { ProjectHome } from "./ProjectHome";
import { ProjectTalk, type TalkArrival, type TalkCommand } from "./ProjectTalk";
import { RefreshHome } from "./home-tools";
import { HomeNavigation, type HomeTarget } from "./home-navigation";
import { HomeReadContext, type HomeRead } from "./home-read";
import { arrangeWidgets, HomeWidgets, type HomeWidget } from "./HomeWidgets";
import { askKey, HomeJumps, nextAsk, scrollWithinHome, waitingAsks } from "./HomeJumps";
import { MachineWidget } from "./MachineWidget";
import { holdsNeed, NeedsYou, needsYouKey } from "./NeedsYou";
import { ProjectList } from "./ProjectList";
import { PinNotes, PinnedSection } from "./PinnedSection";
import { previewHome, previewProjectAgents } from "./preview-home";
import type { HomeData, NeedsYouItem, Section } from "./types";
import { chosenLayout, PinsContext, pinSource, pinWidgetId, resolvePin, useWidgetLayout, visiblePinKeys, type PinControl, type WidgetLayout } from "./widget-layout";
import { DeckSizes, sizable, useHeldSizes } from "./card-sizes";
import { cardContent, shownSize, type CardSize } from "./card-preview";
import { SummaryCard } from "./SummaryCard";
import { replyableIn } from "./CardReply";
import { CardAgents } from "./card-responsible";
import "./home.css";
import "./project-dock.css";
import { CardFoldWorkspace, unfoldAround } from "./card-fold";
import { homeText } from "./home-text";
import { IssueStrip } from "./IssueStrip";
import { readRefreshes, type RefreshItem } from "../brief-refreshes";
import { readLater, saveLater, unreadIssues, type IssueNotice } from "../issue-notices";
import { ReportPage } from "./report/ReportPage";
import { linkTo, type ReportReading } from "./report/report-model";
import { ReportOpen, type ReportOpener } from "./report/report-open";
import { RefreshChangedContext } from "./refresh-changed";
import { settleWhenLanded } from "../settle";
import { BackgroundWidgetCard, backgroundWidgetId } from "./widgets/BackgroundWidget";
import { useBackgroundWidgets, useMinute } from "./widgets/use-background-widgets";
import { widgetText } from "./widgets/widget-text";

export type { HomeTarget } from "./home-navigation";

type HomeError = { kind: "unavailable" | "order" | "read"; reason: string };

/** Brief changes have no event of their own yet; this catches what the
 * Agent and Job events do not. */
const SAFETY_NET_MS = 30_000;
/** The design preview's widgets: Machines put on show, with its sample machines; it has no pins. */
const PREVIEW_LAYOUT: WidgetLayout = { order: ["machines"], hidden: [], pins: [] };

/** Core's order, with any project it did not place kept after, in its list order. */
function displayOrder(data: HomeData, local: string[] | null) {
  const present = new Set(data.projects.map((p) => p.project.id));
  const order = (local || data.order).filter((id) => present.has(id));
  const placed = new Set(order);
  return [...order, ...data.projects.map((p) => p.project.id).filter((id) => !placed.has(id))];
}

/**
 * A report open over Home (T-18): where Back goes, and its history entry.
 * `push`: opened here, in an entry of its own, which Back leaves. `replace`:
 * opened from the address (a link, a reload, the browser's Forward), in the
 * entry it came in, which closing turns back into Home's.
 */
/** `at`: when the open was acted on (performance.now()), which its page's entrance is timed from (R-126 M-04). */
type OpenReport = { link: ReportLink; back: MessageLink | null; from: HTMLElement | null; entry: number; mode: "push" | "replace"; at: number };
/** Each project's open Agents; in the design specimen, whose Agents belong to no project, the ones it names. */
function agentsByProject(agents: readonly Agent[], readOnly: boolean) {
  const map = new Map<string, Agent[]>();
  for (const agent of agents)
    if (agent.projectId && !agent.closedAt) map.set(agent.projectId, [...(map.get(agent.projectId) || []), agent]);
  if (readOnly)
    for (const [projectId, ids] of Object.entries(previewProjectAgents))
      map.set(projectId, agents.filter((agent) => ids.includes(agent.id)));
  return map;
}

const REPORT_STATE = "yuzunoReport";
const historyState = (): Record<string, unknown> =>
  history.state && typeof history.state === "object" ? { ...history.state } : {};
const reportEntryOnTop = (open: OpenReport | null) => !!open && historyState()[REPORT_STATE] === open.entry;
const here = () => window.location.pathname + window.location.search;
/** The entry a report was in, as Home's again: no report state, no report link. */
function leaveReportEntry(open: OpenReport | null) {
  if (!reportEntryOnTop(open)) return;
  const { [REPORT_STATE]: _entry, ...rest } = historyState();
  history.replaceState(Object.keys(rest).length ? rest : null, "", here());
}

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A report's way out (R-126 M-04): from what it shows now to nothing over --motion-exit-medium on the exit curve,
 * counted from the press, not from the frame after Home has drawn itself again; it holds its end until it is gone.
 * Taken over from its way in, it goes the rest of the way at the same pace.
 */
function leaveReport(box: HTMLElement): Animation | null {
  const ms = motionMs("--motion-exit-medium");
  const from = Number(getComputedStyle(box).opacity);
  if (!ms || !(from > 0.02)) return null;
  const easing = getComputedStyle(document.documentElement).getPropertyValue("--ease-exit").trim() || "ease-in";
  const played = box.animate([{ opacity: from }, { opacity: 0, transform: "translateY(4px)" }], { duration: ms * from, easing, fill: "forwards" });
  played.startTime = performance.now();
  return played;
}

/**
 * Home: what needs you across projects, answered in place and only while
 * something does, then the projects in Project Priority, each the way to its
 * page (R-70), then My widgets (this machine's load and the sections the user
 * pinned); or one Project's page (YN-86). It reads Core's facts and the
 * Agents' Briefs; it never mounts a conversation.
 */
export function Home({
  revision,
  refreshRevision = 0,
  widgetsRevision = 0,
  historyChanges = 0,
  jobsRevision,
  workspaceId,
  agents,
  projects,
  readOnly,
  onNavigate,
  onChanged,
  onNeedsYou,
  jumpTo = null,
  arrival = null,
  onBackToReply,
  report: incomingReport = null,
  visit = 0,
  project = null,
  onOpenProject,
  onOpenRequest,
  onCloseProject,
}: {
  /** Bumped (debounced) on Agent changes and anything else Home shows. */
  revision: number;
  /** Bumped when Core says a Home card's scheduled refresh may have changed (YN-113 R4): a Project's page reads its
   * scheduled tasks again (YN-264). */
  refreshRevision?: number;
  /** Bumped when Core says a background widget changed (YN-296, `workspace.changed` scope `widgets`): My widgets reads
   * them again, and nothing else on Home does. */
  widgetsRevision?: number;
  historyChanges?: number;
  jobsRevision: number;
  workspaceId: string;
  agents: Agent[];
  projects: Project[];
  readOnly: boolean;
  onNavigate: (target: HomeTarget) => void;
  /** After the user's own action here (an approval, a reply): refresh the rest. */
  onChanged: () => void;
  /** Each read's Needs you, for the Home tab's count. */
  onNeedsYou?: (items: NeedsYouItem[]) => void;
  /** An Ask "next needs you" goes to, or an Agent whose ring in the Agent
   * list asked for its place here (T-43 v10.2); another jump is another `n`. */
  jumpTo?: { projectId: string | null; sectionKey?: string; agentId?: string; request?: number; follow?: boolean; words?: string; reply?: number; n: number } | null;
  /** "Open on Home" on a reply from Home (T-9): the section and version it
   * answered, and the message to go back to; another opening is another `n`. */
  arrival?: { origin: HomeReplyOrigin; back: MessageLink; n: number } | null;
  onBackToReply?: (link: MessageLink) => void;
  /** A report link opened elsewhere (T-18): the report, the message it was
   * opened from if any, for Back, and whether it came from the address;
   * another opening is another `n`. */
  report?: { link: ReportLink; back: MessageLink | null; fromAddress: boolean; n: number } | null;
  /** Bumped on each explicit way to Home (the toolbar, a notification, a
   * Home link, a reply's Open on Home): an open report closes (T-18 R3). */
  visit?: number;
  /** The Project whose page is shown (YN-86): its pane instead of all of Home. */
  project?: string | null;
  /** Opens a Project's page, at one of its cards when named (YN-86). */
  onOpenProject?: (projectId: string, sectionKey?: string) => void;
  /** Opens a request's block on its Project's page (YN-241); `follow`: with the composer following it up; `reply`: its
   * conversation at that follow-up (R-82). */
  onOpenRequest?: (projectId: string, n: number, follow?: boolean, words?: string, reply?: number) => void;
  /** Back to the whole of Home from a Project's page. */
  onCloseProject?: () => void;
}) {
  const language = useLanguage();
  const t = homeText(language);
  // A late read from a previous Workspace must never seed the new
  // Workspace's overview (or its cards). Abort is checked before writes.
  const [reading, setReading] = useState<{ workspaceId: string; value: HomeData; historyEpoch: string } | null>(null);
  // Under Home's scroller, where a Project's page keeps its composer on screen (YN-212 §4.1).
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  // The cards' issues for the main page's new-issue strip (YN-289 A): read with the refreshes Core lists, again when
  // Core says a Brief or a refresh changed (an issue read, a new one), only on the main page and never in the preview.
  // A read that fails keeps the last one; another Workspace's is never shown.
  const [refreshList, setRefreshList] = useState<{ workspaceId: string; items: RefreshItem[] } | null>(null);
  useEffect(() => {
    if (readOnly || project) return;
    const controller = new AbortController();
    readRefreshes(controller.signal).then(
      (list) => {
        if (!controller.signal.aborted) setRefreshList({ workspaceId, items: list.items });
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [workspaceId, readOnly, project, refreshRevision, visit]);
  const refreshItems = refreshList?.workspaceId === workspaceId ? refreshList.items : null;
  const issues = useMemo(() => (refreshItems ? unreadIssues(refreshItems) : []), [refreshItems]);
  // "Later" on this device (design R3): kept for the issues still shown, so a card's next issue starts unfolded.
  const [later, setLater] = useState<ReadonlySet<string>>(() => readLater());
  useEffect(() => {
    if (!refreshItems) return;
    const projects = new Set(refreshItems.map((item) => item.projectId));
    const shown = new Set(issues.map((notice) => notice.laterKey));
    const kept = [...later].filter((key) => shown.has(key) || !projects.has(key.split("/")[0]));
    if (kept.length !== later.size) {
      setLater(new Set(kept));
      saveLater(kept);
    }
  }, [refreshItems, issues, later]);
  const foldIssue = (notice: IssueNotice) => {
    const next = new Set(later).add(notice.laterKey);
    setLater(next);
    saveLater(next);
  };
  const read = readOnly ? previewHome : reading?.workspaceId === workspaceId ? reading.value : null;
  // Each history entry read whole where it is shown, in place of its index row (YN-221 S2): every part of Home has
  // the same section for it.
  const bodies = useHistoryBodies();
  const data = useMemo(() => withBodies(read, bodies), [read, bodies]);
  // An Ask "next needs you" chose: shown as its own row's click shows it.
  const jumpToItem = useRef<(item: NeedsYouItem) => void>(() => {});
  const jumped = useRef(0);
  useEffect(() => {
    if (!jumpTo || !data || jumped.current === jumpTo.n) return;
    // A Project's page takes its own jump, to the card it names (ProjectHome).
    if (jumpTo.projectId && jumpTo.projectId === project) {
      jumped.current = jumpTo.n;
      return;
    }
    if (jumpTo.agentId) {
      // An Agent's ring: its item in Needs you, else Needs you itself.
      jumped.current = jumpTo.n;
      const item = data.needsYou.find((n) => n.agentId === jumpTo.agentId);
      showNeeds.current(item ? needsYouKey(item) : null);
      return;
    }
    const item = data.needsYou.find((n) => n.projectId === jumpTo.projectId && n.kind === "ask" && n.sectionKey === jumpTo.sectionKey);
    if (!item) return;
    jumped.current = jumpTo.n;
    jumpToItem.current(item);
  }, [jumpTo, data]);
  // What went wrong, worded when shown so it follows the language (T-189):
  // a reply Home can't use, an order not saved, or Core's reason as it came.
  const activeWorkspace = useRef(workspaceId);
  activeWorkspace.current = workspaceId;
  // Home fades in as it opens, over medium (T-19 M6: SH:M10, R27); not on a
  // phone, where what is open comes in by its own motion (M8, later).
  const view = useRef<HTMLDivElement>(null);
  // A Project's page width and whether its team stands beside its requests, as the page measures them (R-133): set
  // on the stage, for the page's columns and for the dock under the scroller, which cannot measure the page itself
  // (project-home.css). Written to the element, not kept as state, so a resize does not render Home again.
  const stage = useRef<HTMLDivElement>(null);
  const placeColumns = useCallback((width: number | null, beside: boolean) => {
    const element = stage.current;
    if (!element) return;
    if (width === null) element.style.removeProperty("--home-width");
    else element.style.setProperty("--home-width", `${width}px`);
    element.toggleAttribute("data-team-beside", width !== null && beside);
  }, []);
  const phone = usePhone();
  useSurfaceIn(view, "home", "medium", !phone);
  // A selecting drag's words stay under the pointer while Home lays out again (YN-299).
  useSelectionHold();
  const [errorState, setErrorState] = useState<(HomeError & { workspaceId: string }) | null>(null);
  const error = errorState?.workspaceId === workspaceId ? errorState : null;
  // The error floats over the top of what is below it, which stays where it was as it comes and goes; it fades in
  // over small and out over exit-small, saying what it said, and goes at once with its Workspace (T-19 HM:H2).
  const banner = useDelayedPresence(!!error, 0);
  const lastError = useRef(errorState);
  if (error) lastError.current = errorState;
  // While the banner is shown, the error it says stays: when the next read answers, the same banner takes its way
  // out (is-leaving, set after that render), never unmounted and put back as a second alert (#620 R1).
  const bannerError = error ?? (banner.shown && lastError.current?.workspaceId === workspaceId ? lastError.current : null);
  const setError = useCallback((value: HomeError | null) => {
    if (activeWorkspace.current === workspaceId) setErrorState(value ? { workspaceId, ...value } : null);
  }, [workspaceId]);
  // A read's age and failure belong to the same Workspace as its data,
  // including while a new Workspace's first response is still pending.
  const [readState, setReadState] = useState<(HomeRead & { workspaceId: string }) | null>(null);
  const homeRead = useMemo<HomeRead>(() => readState?.workspaceId === workspaceId
    ? { at: readState.at, failed: readState.failed }
    : { at: null, failed: false }, [readState, workspaceId]);
  const readFailed = homeRead.failed;
  const [tick, setTick] = useState(0);
  const [reordering, setReordering] = useState(false);
  // Organize My widgets: opened from its column, or from the header while no widget is on show (R-70).
  const [organizing, setOrganizing] = useState(false);
  const [localOrder, setLocalOrder] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  // Each jump Home makes to a place on itself, numbered: the effect below takes the newest.
  const [reveal, setReveal] = useState(0);
  // Where Needs you's last jump landed (T-19): its mark, until the next.
  const needsSettled = useRef<(() => void) | null>(null);
  useEffect(() => () => needsSettled.current?.(), []);
  /** Needs you, or one of its items (an Ask's card, an approval, a row),
   * scrolled to, focused and marked once it has landed; a folded card opens
   * to show it (T-115). `within`: a jump from Home's own bar (YN-86), which
   * scrolls Home's scroller only, clear of the bar. */
  const showNeeds = useRef((key: string | null, within = false) => {
    const area = document.getElementById("home-current-needs");
    const item = key ? [...(area?.querySelectorAll<HTMLElement>("[data-needs-you]") ?? [])].find((el) => holdsNeed(el, key)) : null;
    // An Ask is its card, as on its project's page; a decision, its own place in its report's card (R-107).
    const sectionKey = key?.startsWith("ask:") ? key.slice(key.lastIndexOf(":") + 1) : null;
    // By its data, not a selector: a key may hold any character, and CSS.escape is not everywhere.
    const target = (sectionKey ? [...(item?.querySelectorAll<HTMLElement>("[data-section-key]") ?? [])].find((el) => el.dataset.sectionKey === sectionKey) : null)
      ?? item?.querySelector<HTMLElement>(":scope > [data-section-key]") ?? item ?? area;
    if (!target) return;
    const smooth = !reducedMotion();
    const show = () => {
      if (within) scrollWithinHome(target, "center", smooth);
      else target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "center", inline: "center" });
      target.focus({ preventScroll: true });
      needsSettled.current?.();
      needsSettled.current = settleWhenLanded(target, "data-home-highlight", smooth);
    };
    if (unfoldAround(target)) requestAnimationFrame(show);
    else show();
  });
  // The Ask the bar last went to, so the next press goes to the next (YN-86).
  const lastAsk = useRef<string | null>(null);
  // `within`: a jump from Home's own bar (YN-86), which scrolls Home's scroller only, clear of the bar.
  const pendingJump = useRef<{ target: () => HTMLElement | null; n: number; block?: ScrollLogicalPosition; within?: boolean } | null>(null);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  // Refresh asked for and not yet answered (T-19 HM:H3): its icon turns and it says it is busy. The reads Home makes
  // on its own (a revision, the safety net) show nothing.
  const [refreshing, setRefreshing] = useState(false);
  const historyEvents = useRef(historyChanges);
  historyEvents.current = historyChanges;
  const manualReads = useRef(0);
  // The same presses, for the projects' cards: each reads every project's requests again (R-115).
  const [refreshes, setRefreshes] = useState(0);
  const explicitRefresh = () => {
    manualReads.current++;
    setRefreshes((n) => n + 1);
    setRefreshing(true);
    reload();
  };
  // One read of Home at a time (YN-221): a change while one is on its way
  // asks for one more after it and never aborts it, since Core would build
  // the aborted answer whole anyway. Only leaving, or another Workspace,
  // drops the read on its way; one Core does not answer ends at the snapshot
  // deadline (readHomeSnapshot), and the read asked for after it goes next.
  const widgetLayout = useWidgetLayout(workspaceId);
  const layout = widgetLayout.layout;
  const pinKeys = visiblePinKeys(layout);
  const recovery = useRef({ pending: false, retried: false });
  const homeWasUnavailable = useRef(false);
  useEffect(() => {
    if (readOnly) return;
    return onHomeRecovery(() => {
      if (recovery.current.pending && !recovery.current.retried) {
        recovery.current = { pending: false, retried: true };
        reload();
      }
    });
  }, [readOnly, workspaceId, reload]);
  const readInFlight = useRef<{ controller: AbortController | null; again: boolean }>({ controller: null, again: false });
  useEffect(() => {
    if (readOnly) return;
    const state = readInFlight.current;
    if (state.controller) {
      state.again = true;
      return;
    }
    const failed = () => setReadState((previous) => ({
      workspaceId,
      at: previous?.workspaceId === workspaceId ? previous.at : null,
      failed: true,
    }));
    const read = () => {
      const controller = new AbortController();
      state.controller = controller;
      state.again = false;
      recovery.current.pending = false;
      const before = homeRecoveryVersion();
      const historyEpoch = `${historyEvents.current}:${manualReads.current}`;
      // Home can answer before the workspace bootstrap. Keep that first view independent of
      // local pins and cached deltas; the workspace change aborts it and starts a scoped read.
      const snapshot = workspaceId
        ? readCompactHome(workspaceId, pinKeys, controller.signal)
        : readHome(controller.signal);
      snapshot.then((value) => {
          if (controller.signal.aborted || activeWorkspace.current !== workspaceId) return;
          // Busy until the read a Refresh asked for has answered, not an older one.
          if (!state.again) setRefreshing(false);
          if (!value || !Array.isArray(value.projects) || !Array.isArray(value.needsYou)) {
            setError({ kind: "unavailable", reason: "" });
            failed();
            return;
          }
          setReading((previous) => ({
            workspaceId, historyEpoch,
            value: "token" in value ? value : keepUnchanged(previous?.workspaceId === workspaceId ? previous.value : null, value),
          }));
          recovery.current = { pending: false, retried: false };
          // Concurrent Home reads can succeed throughout a history endpoint outage. Only a failed
          // snapshot becoming readable again is evidence that HTTP connectivity recovered.
          if (homeWasUnavailable.current) signalHomeRecovery();
          homeWasUnavailable.current = false;
          onNeedsYou?.(value.needsYou);
          setError(null);
          setReadState({ workspaceId, at: new Date().toISOString(), failed: false });
        })
        .catch((e) => {
          // The last read stays on screen; nothing is blanked while retrying.
          if (controller.signal.aborted || activeWorkspace.current !== workspaceId) return;
          if (!state.again) setRefreshing(false);
          recovery.current.pending = transientReadError(e);
          homeWasUnavailable.current = recovery.current.pending;
          if (recovery.current.pending && !recovery.current.retried && before !== homeRecoveryVersion() && document.visibilityState !== "hidden") {
            recovery.current = { pending: false, retried: true };
            state.again = true;
          }
          setError({ kind: "read", reason: errorText(e) });
          failed();
        })
        .finally(() => {
          if (state.controller !== controller) return;
          state.controller = null;
          if (state.again) read();
        });
    };
    read();
    // A new report callback is not a reason to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly, workspaceId, revision, jobsRevision, tick, pinKeys]);
  useEffect(() => () => {
    const state = readInFlight.current;
    state.controller?.abort();
    state.controller = null;
    state.again = false;
    recovery.current = { pending: false, retried: false };
    homeWasUnavailable.current = false;
  }, [readOnly, workspaceId, pinKeys]);
  useEffect(() => {
    if (readOnly) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") reload();
    }, SAFETY_NET_MS);
    return () => clearInterval(timer);
  }, [readOnly, reload]);
  const changed = useCallback(() => {
    reload();
    onChanged();
  }, [reload, onChanged]);
  const shown = useRef(data);
  shown.current = data;
  const seen = useCallback(
    async (projectId: string, marks: SeenMark[]) => {
      if (!marks.length) return;
      await markSeen(projectId, marks);
      // What was on screen is what was seen, should a newer version come
      // with the next read.
      const brief = shown.current?.projects.find((p) => p.project.id === projectId)?.brief;
      const sections = [...(brief?.sections ?? []), ...(brief?.teamSections ?? [])];
      for (const mark of marks) {
        const section = sections.find((s) => s.key === mark.key && s.version === mark.version);
        if (section) rememberSeenBlocks(workspaceId, projectId, section, mark.version);
      }
      reload();
    },
    [reload, workspaceId],
  );
  /** Records that the report page showed this very version of a live report whole (ReportPage says when). */
  const opened = useCallback(
    async (projectId: string, section: Section) => {
      if (typeof section.id !== "number") return;
      const sectionId = section.id;
      const record = await markOpened(projectId, { workspaceId, sectionId, key: section.key, version: section.version });
      // A late answer for a Workspace no longer shown changes nothing here.
      if (activeWorkspace.current !== workspaceId) return;
      // Its blocks as shown are the read version's only once Core has that very version.
      if (record.sectionId === sectionId && record.version === section.version)
        rememberSeenBlocks(workspaceId, projectId, section, section.version);
      reload();
    },
    [reload, workspaceId],
  );
  const panels = useMemo(() => {
    if (!data) return [];
    const byId = new Map(data.projects.map((p) => [p.project.id, p] as const));
    return displayOrder(data, localOrder).map((id) => byId.get(id)!);
  }, [data, localOrder]);
  /** The Project whose page is shown, when Core's read has it (YN-86). */
  const projectPanel = project ? data?.projects.find((panel) => panel.project.id === project) : undefined;
  /** A Project's page takes the jump that opened or named it (YN-86). */
  const projectFocus = project && jumpTo?.projectId === project && !jumpTo.agentId
    ? { key: jumpTo.sectionKey, n: jumpTo.n, request: jumpTo.request, follow: jumpTo.follow, words: jumpTo.words, reply: jumpTo.reply }
    : null;
  useEffect(() => {
    // A saved order shows as soon as Core reports it.
    if (localOrder && data && !saving && data.order.join("\n") === localOrder.join("\n")) setLocalOrder(null);
  }, [data, localOrder, saving]);
  // The arrow just pressed keeps the focus as its panel moves, and as a refused order puts it back (T-19 HM:H7).
  // The panels change places at once, as Home's layout does (no motion: HM:H7 and H8's moves are not animated).
  const movedArrow = useRef<{ id: string; by: -1 | 1 } | null>(null);
  useLayoutEffect(() => {
    const moved = movedArrow.current;
    if (!moved) return;
    movedArrow.current = null;
    const arrow = document.getElementById(projectDomId(moved.id))
      ?.querySelector<HTMLElement>(`.home-reorder [data-move="${moved.by < 0 ? "up" : "down"}"]`);
    if (arrow && document.activeElement !== arrow) arrow.focus();
  }, [panels]);
  // Reorder pressed (R-126 H-01): the projects it reorders come into view at once, under their note, with the focus
  // on the first card's arrow, rather than a button that only changed its words above a list far below. Done leaves
  // the page where it is.
  const projectsBox = useRef<HTMLDivElement>(null);
  const reorderAsked = useRef(false);
  useLayoutEffect(() => {
    if (!reordering || !reorderAsked.current) return;
    reorderAsked.current = false;
    const box = projectsBox.current;
    if (!box) return;
    scrollWithinHome(box, "start", false);
    const first = box.querySelector<HTMLElement>(`.home-reorder [data-move="${panels.length > 1 ? "down" : "up"}"]`);
    first?.focus({ preventScroll: true });
    // Only as reordering begins.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reordering]);
  async function move(index: number, by: -1 | 1) {
    const ids = panels.map((p) => p.project.id);
    const target = index + by;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    const previous = localOrder;
    const moved = { id: ids[target], by };
    movedArrow.current = moved;
    setLocalOrder(ids);
    setSaving(true);
    setError(null);
    try {
      await saveHomeOrder(ids);
      reload();
    } catch (e) {
      movedArrow.current = moved;
      setLocalOrder(previous);
      setError({ kind: "order", reason: errorText(e) });
    } finally {
      setSaving(false);
    }
  }
  const projectName = (id: string | null) =>
    id
      ? data?.projects.find((p) => p.project.id === id)?.project.name ||
        projects.find((p) => p.id === id)?.name ||
        shellText(language).unknownProject
      : shellText(language).noProject;
  /** Scrolls Home (or the Project page on it) to a target, once, and focuses it. */
  function jumpToEl(target: () => HTMLElement | null, block: ScrollLogicalPosition = "center", within = false) {
    const n = reveal + 1;
    pendingJump.current = { target, n, block, within };
    setReveal(n);
  }
  // A Project's page replaces Home's panes in the same scroller: entering it starts at its top, and coming
  // back returns to where the reader was in the whole of Home (YN-86).
  const shownProject = useRef<string | null>(null);
  const homeScroll = useRef(0);
  useLayoutEffect(() => {
    const element = view.current;
    if (!element || shownProject.current === project) return;
    const from = shownProject.current;
    shownProject.current = project;
    if (!project) {
      if (from) element.scrollTo({ top: homeScroll.current });
      return;
    }
    if (!from) homeScroll.current = element.scrollTop;
    element.scrollTo({ top: 0 });
    // Only entering or leaving a Project's page moves the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);
  // A reply's "Open on Home" (T-9): once Home has read, to its project's page
  // (YN-86), at the section it answered while Home shows that very section,
  // else at the page's top; once per opening. What has become of that
  // version is said there, from what Home reads now, never decided before,
  // and never of another section.
  const arrived = useRef(0);
  const visibleHistoryEpoch = reading?.workspaceId === workspaceId ? reading.historyEpoch : "";
  const replyPanel = arrival && data ? data.projects.find((p) => p.project.id === arrival.origin.projectId) : undefined;
  const initialArrival = arrival && data ? arrivalOf(arrival.origin, replyPanel) : null;
  const origin = arrival?.origin;
  const lookupArrival = !!replyPanel?.brief.historyCount && initialArrival?.kind === "unknown" && !!origin?.key &&
    (origin.sectionId != null || origin.version != null);
  // A section's report, over Home (T-18). Home stays mounted and laid out
  // below it, so its scroll place, folds and drafts are as they were. The
  // report link is in the address while the page is open, so a reload opens
  // it again; the browser's Back closes it as the page's Back and Escape do,
  // and focus returns to what opened it. Nothing here marks seen or touches
  // a draft; the page records a live report it showed whole as opened
  // (YN-86), which leaves it on Home where it is.
  const [openedReport, setReport] = useState<OpenReport | null>(null);
  // A report belongs to the Workspace its link names: from the first frame
  // after the Workspace changes (Core at this address answering as another),
  // it is neither drawn nor acted on, and nothing of it reaches the other
  // Workspace's Home (T-18 R2).
  const report = openedReport && openedReport.link.workspaceId === workspaceId ? openedReport : null;
  // A report the user closes goes from the press itself (R-126 M-04), not from its entry's Back, which comes later: Home
  // is itself again under it at once, and it fades out over exit-medium, drawn as it was and taking no input, then is
  // gone; under reduced motion it is gone at once. Once closed, its entry is never drawn again, however late that Back.
  const [closedEntry, setClosedEntry] = useState(0);
  const [fading, setFading] = useState<OpenReport | null>(null);
  // Its way out, played from the press itself: the frames Home takes to draw itself again already show it going.
  const fadeOut = useRef<{ entry: number; played: Animation | null } | null>(null);
  useEffect(() => {
    if (!fading) return;
    let live = true;
    const gone = () => {
      if (!live) return;
      fadeOut.current = null;
      setFading((was) => (was === fading ? null : was));
    };
    const played = fadeOut.current?.entry === fading.entry ? fadeOut.current.played : null;
    if (played) {
      void played.finished.then(gone, gone);
      return () => {
        live = false;
      };
    }
    const timer = setTimeout(gone, motionMs("--motion-exit-medium"));
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [fading]);
  const closedNow = (open: OpenReport | null) => {
    if (!open) return;
    setClosedEntry(open.entry);
    // Already on its way out (its entry's Back after the press): it goes on as it was.
    if (fadeOut.current?.entry === open.entry) return;
    const box = animates() ? document.querySelector<HTMLElement>("section.home-report:not([data-leaving])") : null;
    fadeOut.current = box ? { entry: open.entry, played: leaveReport(box) } : null;
    setFading(box ? open : null);
  };
  const shownLive = report && report.entry !== closedEntry ? report : null;
  const fadingHere = fading?.link.workspaceId === workspaceId ? fading : null;
  // Closed, and its entry not yet left (its Back's popstate comes after the press): still drawn, as it fades or, with
  // no way out to play, unseen at once, and keeping the focus where it was, so it is never on nothing while Home waits
  // under it (Home is in reach again only once the entry has left). Then the focus goes back where the report was
  // opened from (below).
  const drawnReport = shownLive ?? fadingHere ?? report;
  const leavingAs = shownLive ? false : fadingHere ? "fade" : "hidden";
  // The page's own dock stays usable under a report of its project (R-82 S1): the report takes the first row only.
  // As drawn, so a report on its way out keeps its place over Home and its dock until it is gone (R-126 M-04).
  const ownDock = !!project && !!drawnReport && drawnReport.link.projectId === project;
  // A report opened where its project's page is not (the whole of Home, another project's page) has its project's
  // composer in the dock instead (R-82 S3): the same draft as that page's, never the page's own. Not in the preview.
  const reportTalk = !!drawnReport && !readOnly && !ownDock;
  const dockLive = ownDock || reportTalk;
  // What the report shows and what the composer below follows up (R-82 S2): the report's Follow up is the block's,
  // run in the composer; its version and requests are what the composer offers.
  const [reportReading, setReportReading] = useState<ReportReading | null>(null);
  // What the report's own composer just sent (S3), said above it while that report is open: no page here shows where
  // it went.
  const [talkNotice, setTalkNotice] = useState<TalkArrival | null>(null);
  useEffect(() => setTalkNotice(null), [report?.entry]);
  // Each project's draft's target, as its composer says (a page's and a report's composer may both be mounted).
  const [draftTargets, setDraftTargets] = useState<ReadonlyMap<string, number | null>>(new Map());
  const draftTargetOf = useMemo(() => {
    const tellers = new Map<string, (n: number | null) => void>();
    return (projectId: string) => {
      let tell = tellers.get(projectId);
      if (!tell) tellers.set(projectId, (tell = (n) => setDraftTargets((was) => (was.get(projectId) === n ? was : new Map(was).set(projectId, n)))));
      return tell;
    };
  }, []);
  const dismissTalkNotice = useCallback(() => setTalkNotice(null), []);
  const [reportFollow, setReportFollow] = useState<{ n: number; seq: number; entry: number } | null>(null);
  const shownReading = report && dockLive && reportReading?.projectId === report.link.projectId ? reportReading : null;
  const arrivalRows = useHistoryPages(workspaceId, origin?.projectId ?? "", historyRevision(replyPanel, visibleHistoryEpoch),
    lookupArrival ? new URLSearchParams({ key: origin.key!, limit: "1", ...(origin.sectionId != null
      ? { sectionId: String(origin.sectionId) } : { version: String(origin.version) }) }).toString() : null, false, !report && (arrived.current !== arrival?.n || project === origin?.projectId));
  const landed = lookupArrival && origin && replyPanel
    ? arrivalRows.reading || arrivalRows.failed ? null : arrivalOf(origin, { ...replyPanel, brief: { ...replyPanel.brief, history: arrivalRows.entries } })
    : initialArrival;
  const landedNote = (ask: boolean) =>
    arrival && landed && (
      <ReplyArrival
        arrival={landed}
        version={arrival.origin.version}
        ask={ask}
        onBack={onBackToReply ? () => onBackToReply(arrival.back) : undefined}
      />
    );
  jumpToItem.current = (item) => jump(item);
  /** Where an item of Needs you is answered: its card in Needs you, its conversation, or its project's page. */
  function jump(item: NeedsYouItem, within = false) {
    // A question is answered in its conversation (T-42), and an executor's
    // result is released from its own (T-36 S3).
    if (item.kind === "question" || item.kind === "executor") {
      onNavigate({ kind: "agent", agentId: item.agentId });
      return;
    }
    // A request to accept is its block on its project's page (YN-241).
    if (item.kind === "request") {
      if (item.projectId && item.n !== undefined) onOpenRequest?.(item.projectId, item.n);
      return;
    }
    const panel = item.projectId ? data?.projects.find((p) => p.project.id === item.projectId) : undefined;
    const onCard =
      item.kind === "approval"
        ? !!panel?.pending.some((request) => request.id === item.requestId)
        : !!panel?.brief.sections.some((section) => (section.kind === "ask" || !!section.ask?.check) && section.key === item.sectionKey);
    if (onCard) {
      showNeeds.current(needsYouKey(item), within);
      return;
    }
    // An approval from an Agent outside any project lives in its conversation.
    if (item.kind === "approval" && item.requestId) onNavigate({ kind: "request", agentId: item.agentId, requestId: item.requestId });
    // An Ask Home's read does not have on any card: its project's page, at it.
    else if (panel && item.sectionKey) onOpenProject?.(panel.project.id, item.sectionKey);
  }
  useEffect(() => {
    const jumpTo = pendingJump.current;
    if (!jumpTo || jumpTo.n !== reveal) return;
    pendingJump.current = null;
    const target = jumpTo.target();
    if (!target) return;
    let frame = 0;
    let settled: (() => void) | undefined;
    const show = () => {
      // Only the user's click scrolls Home; new content never does.
      const smooth = !reducedMotion();
      if (jumpTo.within) scrollWithinHome(target, jumpTo.block ?? "center", smooth);
      else target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: jumpTo.block ?? "center" });
      target.focus({ preventScroll: true });
      // Where it landed, once the scroll has (T-19): kept until the next press.
      settled = settleWhenLanded(target, "data-home-highlight", smooth);
    };
    // A card the user collapsed opens to show what the jump is to (T-115).
    if (unfoldAround(target)) frame = requestAnimationFrame(show);
    else show();
    return () => {
      cancelAnimationFrame(frame);
      settled?.();
    };
  }, [reveal]);
  // While a report is still closing over Home, Home is out of reach: the
  // arrival lands once the page has gone (T-18 R3).
  useEffect(() => {
    if (!arrival || !landed || report || arrived.current === arrival.n) return;
    arrived.current = arrival.n;
    const { projectId, key } = arrival.origin;
    if (landed.kind === "gone") {
      // No page to go to: the note saying so, above the projects and often out of view, is brought into view
      // (nearest) and settles (T-19 HM:H15).
      jumpToEl(() => document.querySelector<HTMLElement>(".home-projects > .home-reply-arrival"), "nearest");
      return;
    }
    // Its project's page, at the very section answered, else at its top; the page says what became of it.
    onOpenProject?.(projectId, key !== null && sameSectionLive(landed) ? key : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arrival, data, report, landed]);
  const shownReport = useRef(report);
  shownReport.current = report;
  const reportEntry = useRef(0);
  const returnTo = useRef<{ from: HTMLElement | null; projectId: string } | null>(null);
  const afterReport = useRef<(() => void) | null>(null);
  // Between the browser's Back and its popstate: another Back is not another step.
  const closing = useRef(false);
  function openReport(link: ReportLink, back: MessageLink | null, from: HTMLElement | null, mode: "push" | "replace" = "push") {
    const open = shownReport.current;
    closing.current = false;
    const entry = ++reportEntry.current;
    const state = { ...historyState(), [REPORT_STATE]: entry };
    const address = reportLinkHref(here(), link);
    // A report opened from a report (another version, a link in it) takes
    // its entry and keeps where Back returns to.
    const over = reportEntryOnTop(open) ? open : null;
    if (over || mode === "replace") history.replaceState(state, "", address);
    else history.pushState(state, "", address);
    setFading(null);
    setReport({ link, back: over ? over.back : back, from: over ? over.from : from, entry, mode: over ? over.mode : mode, at: performance.now() });
  }
  const openReportNow = useRef(openReport);
  openReportNow.current = openReport;
  function finishReport() {
    const open = shownReport.current;
    if (!open) return;
    closing.current = false;
    closedNow(open);
    setReport(null);
    const then = afterReport.current;
    afterReport.current = null;
    if (then) then();
    else if (open.back && onBackToReply) onBackToReply(open.back);
    else returnTo.current = { from: open.from, projectId: open.link.projectId };
  }
  const finishReportNow = useRef(finishReport);
  finishReportNow.current = finishReport;
  function closeReport(then?: () => void) {
    if (closing.current) {
      // The browser's Back is under way: a later explicit way out (Home)
      // decides where it ends, without asking the browser to go back again.
      if (then) afterReport.current = then;
      return;
    }
    const open = shownReport.current;
    afterReport.current = then ?? null;
    closedNow(open);
    if (open?.mode === "push" && reportEntryOnTop(open)) {
      closing.current = true;
      history.back();
      return;
    }
    // Opened from the address: the entry becomes Home's; Back never leaves Yuzuno.
    leaveReportEntry(open);
    finishReport();
  }
  const closeReportNow = useRef(closeReport);
  closeReportNow.current = closeReport;
  useEffect(() => {
    if (!report) return;
    const popped = (event: PopStateEvent) => {
      const state = event.state && typeof event.state === "object" ? (event.state as Record<string, unknown>) : {};
      if (state[REPORT_STATE] !== report.entry) finishReportNow.current();
    };
    window.addEventListener("popstate", popped);
    return () => window.removeEventListener("popstate", popped);
  }, [report]);
  // Leaving Home with a report open leaves its entry as an ordinary one.
  useEffect(() => () => leaveReportEntry(shownReport.current), []);
  // Another Workspace's report is closed for good, with its entry, where Back
  // would go and what it would focus.
  useEffect(() => {
    if (!openedReport || openedReport.link.workspaceId === workspaceId) return;
    leaveReportEntry(openedReport);
    setReport(null);
    returnTo.current = null;
    afterReport.current = null;
    closing.current = false;
  }, [openedReport, workspaceId]);
  // An explicit way to Home: the report closes as its Back closes it (its own
  // history entry left, or that entry made Home's again), and then goes
  // nowhere else: not to the message it came from, not back to its card.
  // Home itself stays mounted, with its drafts, folds and scroll.
  const visited = useRef(visit);
  useEffect(() => {
    if (visited.current === visit) return;
    visited.current = visit;
    if (shownReport.current) closeReportNow.current(() => {});
  }, [visit]);
  const incoming = useRef(0);
  useEffect(() => {
    if (!incomingReport || incoming.current === incomingReport.n) return;
    incoming.current = incomingReport.n;
    const active = document.activeElement;
    openReportNow.current(
      incomingReport.link,
      incomingReport.back,
      active instanceof HTMLElement && active.closest(".home-view") ? active : null,
      incomingReport.fromAddress ? "replace" : "push",
    );
  }, [incomingReport]);
  // Back on Home: focus where the report was opened from (a card), with a
  // short ring; when that is gone (the card marked seen, say), its project:
  // its row on the whole of Home, the heading of its page. Before the frame
  // is drawn, so the report's own control, which held the focus until now,
  // hands it straight over (R-126 M-04).
  useLayoutEffect(() => {
    if (report) return;
    const back = returnTo.current;
    returnTo.current = null;
    if (!back) return;
    const target = back.from?.isConnected
      ? back.from
      : (document.getElementById(projectDomId(back.projectId))?.querySelector<HTMLElement>(".project-list-open") ??
        [...document.querySelectorAll<HTMLElement>(".project-home")].find((page) => page.dataset.projectHome === back.projectId)
          ?.querySelector<HTMLElement>(".project-home-head h1"));
    if (!target) return;
    if (!back.from?.isConnected) target.scrollIntoView({ block: "center" });
    target.focus({ preventScroll: true });
    const card = target.closest<HTMLElement>(".home-section, .project-list-row") ?? target;
    card.setAttribute("data-report-return", "");
    const timer = setTimeout(() => card.removeAttribute("data-report-return"), 1200);
    return () => {
      clearTimeout(timer);
      card.removeAttribute("data-report-return");
    };
  }, [report]);
  const cardReport = useCallback<ReportOpener>(
    (projectId, section, from) => openReportNow.current({ workspaceId, ...linkTo(projectId, section) }, null, from),
    [workspaceId],
  );
  // The open Agents of each project, the same arrays while they do not change,
  // so section cards are not drawn again for unrelated workspace reads.
  const agentsKey = agents
    .map((a) => (a.closedAt || !a.projectId ? "" : `${a.projectId}\t${a.id}\t${a.name}`))
    .join("\n");
  const byProject = useMemo(
    () => agentsByProject(agents, readOnly),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentsKey, readOnly],
  );
  const noAgents = useMemo<Agent[]>(() => [], []);
  // Every Agent by id, closed and archived ones too (YN-86 S2b): who answers for a card, in the Agent list's
  // words, and the executor an archived card was done by. The same map while what a card shows of them is unchanged.
  const cardAgentsKey = agents
    .map((a) => [a.id, a.name, a.kind, a.status, a.closedAt, a.disconnectedAt, a.pendingCount, a.createdAt,
      a.executor?.state, a.executor?.task?.id, a.executor?.dispatchedAt, a.executor?.position, a.executor?.route?.kind,
      a.executor?.reason, a.executor?.blocked].join("\t"))
    .join("\n");
  const cardAgents = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [cardAgentsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // The sizes the deck's cards are shown at in this visit (T-18).
  const deckSizes = useHeldSizes(readOnly ? "" : workspaceId, visit);
  // How each pinned card is shown, fixed for the visit by its pin (Lead 2604): as its summary card, or
  // whole as before. A newer version that adds or drops the summary changes it only at the next visit,
  // so the widget, its reply and its focus stay; a pin the user sized is always its card.
  const pinPaths = useRef({ workspaceId, visit, paths: new Map<string, "card" | "full">() });
  if (pinPaths.current.workspaceId !== workspaceId || pinPaths.current.visit !== visit)
    pinPaths.current = { workspaceId, visit, paths: new Map() };
  const { pin, unpin, resize, resetSizes } = widgetLayout;
  // A section pinned here (T-19 HM:W5): what was pressed keeps its place
  // while the widget column above it grows, and the new widget comes in over
  // small (opacity, 4 px up) and settles once; under reduced motion it is
  // there at once. Only a widget this press added does so: not one already
  // pinned (a pin that changed nothing, or Pin the new section for one pinned
  // already), not one past the limit, a layout read again or another
  // window's pin. It is this Workspace's: another one opened drops it.
  const [pinnedHere, setPinnedHere] = useState<{ workspace: string; id: string; n: number; had: boolean } | null>(null);
  const pinAnchor = useRef<{ element: HTMLElement; top: number } | null>(null);
  const pinnedWidget = useRef<HTMLElement | null>(null);
  const layoutNow = useRef(layout);
  layoutNow.current = layout;
  useLayoutEffect(() => {
    pinnedWidget.current = null;
    const anchor = pinAnchor.current;
    pinAnchor.current = null;
    if (!pinnedHere || pinnedHere.workspace !== workspaceId) return;
    // Held now, and for two more frames until the reader scrolls, presses a
    // key or touches: so whatever the browser's own scroll anchoring did or
    // does, the pressed control ends where it was, and what the reader then
    // does stands.
    const view = anchor?.element.isConnected ? anchor.element.closest<HTMLElement>(".home-view") : null;
    const hold = () => {
      if (!anchor || !view || !anchor.element.isConnected) return;
      const moved = anchor.element.getBoundingClientRect().top - anchor.top;
      if (Math.abs(moved) >= 1) view.scrollTop += moved;
    };
    hold();
    let frame = requestAnimationFrame(() => {
      hold();
      frame = requestAnimationFrame(hold);
    });
    const inputs = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    const yield_ = () => {
      cancelAnimationFrame(frame);
      for (const kind of inputs) window.removeEventListener(kind, yield_, true);
    };
    for (const kind of inputs) window.addEventListener(kind, yield_, { capture: true, passive: true });
    const added = !pinnedHere.had && !!layout?.pins.some((p) => pinWidgetId(p) === pinnedHere.id);
    const widget = added ? [...document.querySelectorAll<HTMLElement>(".home-widget-slot")].find((slot) => slot.dataset.widget === pinnedHere.id) : undefined;
    pinnedWidget.current = widget ?? null;
    // The tint paints the widget's own card: the card's background would
    // hide one painted behind it.
    const card = widget?.firstElementChild instanceof HTMLElement ? widget.firstElementChild : widget;
    const settled = card ? settleWhenLanded(card, "data-settle", false, "animation") : null;
    return () => {
      yield_();
      settled?.();
    };
    // `layout` is read as this pin committed it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinnedHere, workspaceId]);
  useSurfaceIn(pinnedWidget, pinnedHere?.n ?? 0, "small", !!pinnedHere, "translateY(4px)");
  /** Every pin is made here, and only of a section pinSource allows. */
  const pinIfAllowed = useCallback(
    (projectId: string, section: Section, pressed?: HTMLElement) => {
      const source = pinSource(data, projectId, section);
      if (!source) return;
      // The control the press was on (the Pin button, or Pin the current
      // version) holds its place, read now, before the pin. It is the one
      // the press named, not whatever has focus: a click does not focus a
      // button in every browser (Safari), and focus may be elsewhere.
      pinAnchor.current = pressed?.closest(".home-view")
        ? { element: pressed, top: pressed.getBoundingClientRect().top }
        : null;
      const id = pinWidgetId({ projectId, key: source.section.key, id: source.section.id! });
      // Pinned already before this press, as the layout was last drawn.
      const had = !!layoutNow.current?.pins.some((p) => pinWidgetId(p) === id);
      pin(projectId, source.projectName, source.section);
      setPinnedHere((last) => ({ workspace: workspaceId, id, n: (last?.n ?? 0) + 1, had }));
    },
    [data, pin, workspaceId],
  );
  // Read only where My widgets is drawn: Home itself, not a Project's page or the design preview.
  const backgroundWidgets = useBackgroundWidgets(widgetsRevision, !readOnly && !project && !!workspaceId);
  const minute = useMinute(backgroundWidgets.read.status === "ready" && backgroundWidgets.read.widgets.length > 0);
  const widgetWords = widgetText(language);
  const authorName = useCallback(
    (author: string) => (author === "user" ? widgetWords.user : agents.find((agent) => agent.id === author)?.name ?? widgetWords.anAgent),
    [agents, widgetWords],
  );
  const pins = useMemo<PinControl | null>(
    () =>
      readOnly || !layout
        ? null
        : {
            isPinned: (projectId: string, section: Section) =>
              layout.pins.some((p) => p.projectId === projectId && p.id === section.id),
            canPin: (projectId: string, section: Section) => !!pinSource(data, projectId, section),
            toggle: (projectId: string, section: Section, pressed?: HTMLElement) => {
              const pinned = layout.pins.find((p) => p.projectId === projectId && p.id === section.id);
              if (pinned) unpin(pinned);
              else pinIfAllowed(projectId, section, pressed);
            },
          },
    [readOnly, layout, unpin, data, pinIfAllowed],
  );
  const widgets: HomeWidget[] = [
    {
      id: "machines",
      name: t.machines,
      // Built in: the whole row at its content's height, no size to choose (Dev 7's v19).
      full: "builtin",
      body: <MachineWidget projectName={projectName} readOnly={readOnly} />,
    },
    // The widgets Core reads in the background (YN-296), each at its definition's size, a draft as a small card that
    // reads nothing. Their place is the user's, as every widget's; none on a Core without them.
    ...(backgroundWidgets.read.status === "ready" ? backgroundWidgets.read.widgets : []).map((widget): HomeWidget => ({
      id: backgroundWidgetId(widget.id),
      name: widget.title || widget.id,
      fixedSize: widget.state === "draft" ? "small" : widget.size ?? "small",
      body: (
        <BackgroundWidgetCard
          widget={widget}
          keys={backgroundWidgets.read.status === "ready" ? backgroundWidgets.read.keys : null}
          capabilities={backgroundWidgets.read.status === "ready" ? backgroundWidgets.read.capabilities : null}
          now={minute}
          authorName={authorName}
          onChanged={backgroundWidgets.reload}
        />
      ),
    })),
    // The design preview has no pins: its sections are not this workspace's.
    ...(readOnly || !layout ? [] : layout.pins).map((p): HomeWidget => {
      const source = resolvePin(p, data, readFailed);
      const id = pinWidgetId(p);
      const name = source.state === "shown" ? source.section.title : p.title;
      const onResize = (size: CardSize | null) => resize(p, size);
      // A pinned card with a summary is the same card as in its project, at the size the user gave the widget,
      // else its Agent's, held for the visit (T-18, Lead 2457, 2473; Dev 7's v19). Nothing is written to the card.
      // Its summary gone in a later version, it says so on the same card (Lead 2604), never the old body.
      let path = pinPaths.current.paths.get(id);
      // A report kept in the history index is drawn once it is read whole: how it shows is fixed by its body.
      const whole = source.state !== "shown" || !source.section.bodyOmitted;
      if (source.state === "shown" && whole && !path) {
        path = p.size || cardContent(source.section).kind === "named" ? "card" : "full";
        pinPaths.current.paths.set(id, path);
      }
      if (source.state === "shown" && whole && (path === "card" || p.size)) {
        const section = source.section;
        const { size, own } = shownSize(section, cardContent(section), p.size ?? null,
          sizable(section) ? (computed) => deckSizes.held(p.projectId, section.id!, computed) : undefined);
        return {
          id,
          name,
          size: { shown: size, own, chosen: p.size ?? null, onChange: onResize },
          onUnpin: () => unpin(p),
          body: (
            <SummaryCard
              section={section}
              projectId={p.projectId}
              workspaceId={workspaceId}
              agents={byProject.get(p.projectId) || noAgents}
              readOnly={readOnly}
              onSeen={(marks) => seen(p.projectId, marks)}
              widget={{ id, chosen: p.size ?? null, onResize, onUnpin: () => unpin(p) }}
              // Marked seen, it keeps its Reply and the reply being written, as History does (T-174, Lead 2655).
              referable={replyableIn(data?.projects.find((panel) => panel.project.id === p.projectId), section)}
              notice={<PinNotes source={source} />}
            />
          ),
        };
      }
      // Any other pin as before: its whole body, or why it can't show it, across the row (Dev 7's v19).
      return {
        id,
        name,
        full: "legacy",
        onUnpin: () => unpin(p),
        body: (
          <PinnedSection
            pin={p}
            source={source}
            onOpen={() => onOpenProject?.(p.projectId, p.key)}
            onUnpin={() => unpin(p)}
            reply={readOnly ? undefined : { workspaceId, agents: byProject.get(p.projectId) || noAgents }}
            onPinCurrent={
              source.state === "replaced" && pinSource(data, p.projectId, source.section)
                ? (pressed: HTMLElement) => {
                    unpin(p);
                    pinIfAllowed(p.projectId, source.section, pressed);
                  }
                : undefined
            }
          />
        ),
      };
    }),
  ];
  // Home's own jumps (YN-86): the open Asks Needs you lists, and My widgets as arranged (none it hides). Only while an
  // Ask waits (R-70): with nothing for the user, Home has no bar to say so.
  const asks = data ? waitingAsks(data.needsYou) : [];
  // Machines shows once the user puts it on show (R-70); the design preview shows it as one put on show, with its
  // sample machines.
  const arranged = readOnly ? (layout ?? PREVIEW_LAYOUT) : layout && chosenLayout(layout);
  const widgetsOnShow = arranged ? arrangeWidgets(widgets, arranged).shown.length : 0;
  const toAsk = () => {
    const item = nextAsk(asks, lastAsk.current);
    if (!item) return;
    lastAsk.current = askKey(item);
    jump(item, true);
  };
  const toWidgets = () => jumpToEl(() => document.getElementById(widgetsDomId), "start", true);
  const projectAgents = (id: string) => byProject.get(id) || noAgents;
  // The report's project, for its composer when its page is not the one shown (R-82 S3).
  const reportPanel = drawnReport ? data?.projects.find((panel) => panel.project.id === drawnReport.link.projectId) : undefined;
  const reportCommand = useMemo<TalkCommand | null>(
    () => (reportFollow && report && reportFollow.entry === report.entry ? { kind: "follow", n: reportFollow.n, seq: reportFollow.seq } : null),
    [reportFollow, report],
  );
  // A Project's page takes its jump once no report is open over it, so the card it names is shown and focused, never
  // under the report; Core's next read or the browser's Back clearing the jump leaves the one already taken.
  const pageFocus = useRef<{ project: string; focus: { key?: string; n: number } } | null>(null);
  if (project && projectFocus) pageFocus.current = { project, focus: projectFocus };
  else if (pageFocus.current?.project !== project) pageFocus.current = null;
  // The page shown named again (its name on the rail pressed once more, S1a's P3): a report open over it closes,
  // as its Back closes it, and the jump lands once it has gone. Entering another page is not this.
  const focusAsked = useRef({ project, n: projectFocus?.n });
  useEffect(() => {
    const was = focusAsked.current;
    focusAsked.current = { project, n: projectFocus?.n };
    if (!projectFocus || was.project !== project || was.n === projectFocus.n || !shownReport.current) return;
    closeReportNow.current(() => {});
    // Only a new jump for the same page asks this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, projectFocus?.n]);
  return (
    <HomeNavigation.Provider value={onNavigate}>
    <CardAgents.Provider value={cardAgents}>
    {/* Which cards are collapsed is kept per Workspace; the preview keeps none (T-115). */}
    <CardFoldWorkspace.Provider value={readOnly ? "" : workspaceId}>
    <PinsContext.Provider value={pins}>
    <DeckSizes.Provider value={deckSizes}>
    <HomeReadContext.Provider value={readOnly ? null : homeRead}>
    <RefreshChangedContext.Provider value={readOnly ? null : changed}>
    <ReportOpen.Provider value={cardReport}>
    <div ref={stage} className="home-stage" data-report={shownLive ? "" : undefined} data-dock-live={dockLive ? "" : undefined}>
    <div
      ref={view}
      className={`home-view${shownLive ? " is-under-report" : ""}`}
      lang={langTag(language)}
      inert={report ? true : undefined}
    >
      {!project && (
        <header className="home-header">
          <h1>
            <House size={18} />
            {t.home}
          </h1>
          <span className="home-header-tools">
            {data && panels.length > 1 && !readOnly && (
              <button
                type="button"
                className={`quiet-button${reordering ? " is-active" : ""}`}
                aria-pressed={reordering}
                onClick={() => {
                  if (!reordering) reorderAsked.current = true;
                  setReordering(!reordering);
                }}
              >
                <ListOrdered size={13} />
                {reordering ? t.reorderDone : t.reorder}
              </button>
            )}
            {/* With no widget on show My widgets is not drawn (R-70): Organize opens from here, to show one again. */}
            {data && !readOnly && layout && widgetsOnShow === 0 && (
              <button type="button" className="quiet-button home-widgets-open" aria-haspopup="dialog" onClick={() => setOrganizing(true)}>
                <LayoutGrid size={13} />
                {t.widgets}
              </button>
            )}
            {!readOnly && <RefreshHome busy={refreshing} onRefresh={explicitRefresh} />}
          </span>
        </header>
      )}
      {!project && data && asks.length > 0 && (
        <HomeJumps asks={asks.length} widgets={widgetsOnShow || undefined} onAsk={toAsk} onWidgets={toWidgets} />
      )}
      {/* A row of its own, never over the titles, counts and Refresh below it (S-01, R-126). */}
      {banner.shown && bannerError && (
        <div className={`home-error-slot${banner.leaving ? " is-leaving" : ""}`}>
          <p className={`inline-error home-error-banner${banner.leaving ? " is-leaving" : ""}`} role="alert">
            <span>
              {bannerError.kind === "unavailable" ? t.unavailable : bannerError.kind === "order" ? t.orderNotSaved(bannerError.reason) : bannerError.reason}
              {data && t.lastReading}
            </span>
            {!readOnly && bannerError.kind !== "order" && (
              <button type="button" className="quiet-button home-error-retry" disabled={refreshing} onClick={explicitRefresh}>
                {t.historyBody.retry}
              </button>
            )}
          </p>
        </div>
      )}
      {lookupArrival && (arrivalRows.reading || arrivalRows.failed) && (
        <p className="home-note" role={arrivalRows.failed ? "alert" : "status"}>
          {arrivalRows.failed ? <>{t.historyBody.failed} <button className="quiet-button" onClick={arrivalRows.retry}>{t.historyBody.retry}</button></> : t.historyBody.reading}
        </p>
      )}
      {!data ? (
        !error && (
          <div className="loading-state">
            <LoaderCircle className="spin" size={19} />
            {t.reading}
          </div>
        )
      ) : project ? (
        <ProjectHome
          key={project}
          dock={reportTalk ? null : dock}
          projectId={project}
          panel={projectPanel ?? null}
          covered={!!report}
          onUncover={(then) => closeReport(then)}
          reading={ownDock ? shownReading : null}
          followUp={ownDock && report && reportFollow?.entry === report.entry ? reportFollow : null}
          onDraftTarget={draftTargetOf(project)}
          onColumns={placeColumns}
          historyEpoch={visibleHistoryEpoch}
          workspaceId={workspaceId}
          agents={projectAgents(project)}
          needsYou={data.needsYou.filter((item) => item.projectId === project)}
          readOnly={readOnly}
          refreshing={refreshing}
          onRefresh={explicitRefresh}
          onNavigate={onNavigate}
          onChanged={changed}
          onSeen={seen}
          revision={revision}
          refreshRevision={refreshRevision}
          focus={report ? null : (pageFocus.current?.focus ?? null)}
          arrival={
            arrival && landed && project === arrival.origin.projectId && arrival.origin.key !== null
              ? {
                  key: arrival.origin.key,
                  inCard: landed.kind === "changed",
                  note: landedNote(
                    (arrival.origin.snapshot?.sectionKind ??
                      [...(projectPanel?.brief.sections ?? []), ...(projectPanel?.brief.teamSections ?? [])].find((s) => s.key === arrival.origin.key)?.kind) === "ask",
                  ),
                }
              : null
          }
          onExit={() => onCloseProject?.()}
        />
      ) : (
        // What needs you, answered here, while anything does; then the projects; then My widgets, while the user keeps
        // one on show (YN-86 §2.1, R-70).
        <div className={`home-layout${issues.length ? " has-issues" : ""}`}>
          <div className="home-needs-area" id="home-current-needs" tabIndex={-1}>
            <NeedsYou
              items={data.needsYou}
              data={data}
              workspaceId={workspaceId}
              visit={visit}
              agentsOf={projectAgents}
              readOnly={readOnly}
              projectName={projectName}
              onJump={jump}
              onSeen={seen}
              onChanged={changed}
              onNavigate={onNavigate}
              onOpenRequest={onOpenRequest}
            />
          </div>
          <IssueStrip
            notices={issues}
            later={later}
            onLater={foldIssue}
            onOpen={(notice, version, from) =>
              openReport({ workspaceId, projectId: notice.projectId, key: notice.key, version, sectionId: notice.identity }, null, from)
            }
          />
          <div className="home-projects" ref={projectsBox}>
            {landed?.kind === "gone" && landedNote(false)}
            {reordering && <p className="home-note home-reorder-note">{t.reorderNote}</p>}
            <ProjectList
              panels={panels}
              reorder={reordering ? { busy: saving, move: (index, by) => void move(index, by) } : null}
              onOpen={(projectId) => onOpenProject?.(projectId)}
              workspaceId={workspaceId}
              summaries={!readOnly && !!workspaceId}
              refreshes={refreshes}
            />
          </div>
          {/* The design preview has no workspace: its own default layout, not changed. */}
          <HomeWidgets
            widgets={widgets}
            layout={arranged}
            onChange={layout ? widgetLayout.change : undefined}
            onResetSizes={layout ? resetSizes : undefined}
            organizing={organizing}
            onOrganizing={setOrganizing}
          />
        </div>
      )}
    </div>
    {drawnReport && (
      <ReportPage
        key={drawnReport.entry}
        leaving={leavingAs}
        held={!!report}
        openedAt={drawnReport.at}
        link={drawnReport.link}
        historyEpoch={visibleHistoryEpoch}
        back={!!drawnReport.back}
        data={data}
        readFailed={readFailed}
        workspaceId={workspaceId}
        agents={projectAgents(drawnReport.link.projectId)}
        readOnly={readOnly}
        onBack={() => closeReport()}
        onOpenVersion={(link) => openReport(link, null, null)}
        onShowProject={(projectId) =>
          // On Home, its page; on the project's own page, that card (YN-86 §2.4).
          closeReport(() => {
            if (projectId === project) {
              jumpToEl(() => document.getElementById(sectionDomId(projectId, drawnReport.link.key)), "center", true);
              return;
            }
            onOpenProject?.(projectId, drawnReport.link.key);
          })
        }
        onSeen={seen}
        onOpened={opened}
        onRefreshChanged={changed}
        readError={error?.kind === "read" || error?.kind === "unavailable" ? error : null}
        onRetry={explicitRefresh}
        draftTarget={dockLive ? draftTargets.get(drawnReport.link.projectId) ?? null : null}
        onReading={setReportReading}
        onFollowUp={(n) => {
          // The composer below takes it; with none for this project (yet), its page, following it up (YN-241).
          if (dockLive) setReportFollow((was) => ({ n, seq: (was?.seq ?? 0) + 1, entry: drawnReport.entry }));
          else {
            const projectId = drawnReport.link.projectId;
            closeReport(() => onOpenRequest?.(projectId, n, true));
          }
        }}
        onShowRequest={(n) => {
          const projectId = drawnReport.link.projectId;
          closeReport(() => onOpenRequest?.(projectId, n));
        }}
        onAnswer={(key) => {
          // Back where it is answered (R-107): its card on the project's page, its entry in Needs you, else that page.
          const projectId = drawnReport.link.projectId;
          closeReport(() => {
            if (projectId === project) {
              jumpToEl(() => document.getElementById(sectionDomId(projectId, key)), "center", true);
              return;
            }
            const item = data?.needsYou.find((n) => n.projectId === projectId && n.kind === "ask" && n.sectionKey === key);
            if (item) jumpToItem.current(item);
            else onOpenProject?.(projectId, key);
          });
        }}
      />
    )}
    {/* The stage's second row (YN-212 §4.1): its scroller ends where the dock begins, so nothing is under it. A report
        of this page's project leaves it to the dock (R-82): the one place to write while reading, the report's own
        layer above everything of Home's. Another project's report covers both rows and the dock, out of reach and
        not drawn. After the report in the DOM, as on screen, so Tab goes from the report to the field; each slot
        keeps its place, so the dock is never mounted again. */}
    {/* A report's own composer goes with it: out of reach as soon as the report closes, gone once it has. */}
    {(project || reportTalk) && <div className="home-dock" ref={setDock} lang={langTag(language)} inert={(drawnReport && !dockLive) || (reportTalk && !shownLive) ? true : undefined} />}
    {drawnReport && reportTalk && dock && (
      <ProjectTalk
        key={drawnReport.link.projectId}
        projectId={drawnReport.link.projectId}
        projectName={reportPanel?.project.name ?? ""}
        workspaceId={workspaceId}
        readOnly={false}
        revision={revision}
        leadCount={reportPanel?.contentEditors?.editorAgentIds?.length ?? 0}
        onNavigate={onNavigate}
        dock={dock}
        mode="none"
        command={reportCommand}
        reading={shownReading}
        onDraftTarget={draftTargetOf(drawnReport.link.projectId)}
        onArrival={setTalkNotice}
        notice={talkNotice}
        onDismissNotice={dismissTalkNotice}
        onShowRequest={(n) => {
          const projectId = drawnReport.link.projectId;
          closeReport(() => onOpenRequest?.(projectId, n));
        }}
        onShowFollowUp={(n, reply) => {
          const projectId = drawnReport.link.projectId;
          closeReport(() => onOpenRequest?.(projectId, n, false, undefined, reply));
        }}
      />
    )}
    </div>
    </ReportOpen.Provider>
    </RefreshChangedContext.Provider>
    </HomeReadContext.Provider>
    </DeckSizes.Provider>
    </PinsContext.Provider>
    </CardFoldWorkspace.Provider>
    </CardAgents.Provider>
    </HomeNavigation.Provider>
  );
}
