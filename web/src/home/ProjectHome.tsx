import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, Eye, LoaderCircle, Settings } from "lucide-react";
import { errorText } from "../api";
import { PendingCard } from "../components";
import { useMessageLinks } from "../deep-link";
import { useLanguage } from "../i18n";
import { projectColour } from "../project-groups";
import type { Agent, PendingRequest } from "../types";
import { changedSinceSeen, requestDomId, sectionDomId } from "./brief-layout";
import { settleWhenLanded } from "../settle";
import { arriveIn, glideTo } from "../surface";
import { inSight, markArrived, whenInSight } from "./request-arrival";
import { unfoldAround } from "./card-fold";
import { DeckSizes } from "./card-sizes";
import { relative } from "./format";
import { historyRevision, useHistoryPages } from "./history-pages";
import { homeText } from "./home-text";
import type { HomeTarget } from "./home-navigation";
import type { SeenMark } from "./home-api";
import { askKey, HomeJumps, nextAsk, scrollWithinHome, waitingAsks } from "./HomeJumps";
import { RefreshHome } from "./home-tools";
import { History30, ProjectJobs, RepoBlock } from "./HomePanel";
import { ProjectSchedules } from "./ProjectSchedules";
import { ProjectTalk, type InstalledFacts, type TalkArrival, type TalkBusy, type TalkCommand, type TalkFetch, type TalkOlder } from "./ProjectTalk";
import { savedView, saveView, type TalkView } from "./project-talk";
import type { ProjectRequest } from "./project-talk-api";
import { ProjectTalkLink, type TalkLink } from "./talk-link";
import { talkText } from "./talk-text";
import { openTask } from "./CardResponsible";
import { KeptCardReplies, referableHistory } from "./CardReply";
import {
  askUpFront, blockCounts, blockOfSection, decidedReport, openAsk, pageBlocks, type BlockAction, type BlockGroup, type RequestBlock,
} from "./request-blocks";
import { blockText, ProjectAsks, RequestBlockView, useAsksUpFront, type BlockCommon, type BlockView, type ThreadFocus } from "./RequestBlocks";
import type { ReportReading } from "./report/report-model";
import { useLeaveOut, writingIn } from "./confirm-leave";
import { useDetailsFolds } from "./disclosure";
import { ProjectOthers } from "./ProjectOthers";
import type { OpenDeliveredReport } from "./DeliverableLine";
import { projectUnseen } from "./unseen";
import type { NeedsYouItem, ProjectPanel, Section } from "./types";
import "./project-home.css";
import { Tip, TipText } from "../Tip";

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Keep the activity panel below the requests when the page is narrow. */
const TEAM_BESIDE = 1250;

/**
 * Where each request's block stands in this visit (YN-212 §3.1), as the cards' places were held (card-sizes.ts): its
 * place in its group as first shown, and its group as it is now but where the user just answered it, so a block the
 * user just answered does not move from under their finger. One that needs the user now is in Needs you, and one
 * the user confirms goes to Done; one done already when first shown, in Needs you for a lead's proposal (YN-237 ④),
 * stays there once answered, until the next visit. One in Needs you when first shown that is in progress now stays
 * there only while an Ask the user answered in this visit holds it (`answeredHere`, its answer in its place, as
 * useAsksUpFront keeps it); one that waited only for the user to accept it, taken on again with no Ask open, goes to
 * In progress at once and comes back once it waits for them again (YN-241, the lead's comment 12964), as Home's Needs
 * you lists it. One the user confirmed done here stays in Needs you while it leaves (`leaving`, R-81), then goes to
 * Done. One shown later comes in at the top of its group when it is newer
 * than every request shown so far, in the page's own order; older ones read from the pages before (Read older
 * requests) come after those shown, newest first (PR 1093 R1). The Project's own block is in no group (R-27): its
 * Asks keep their places in Needs you by themselves (useAsksUpFront).
 *
 * Nothing is held until the page has read both its sections and its requests (ready): before the requests, the
 * Project's own block holds every card, a request's open Ask among them, so the groups shown then are not the
 * page's. A new visit holds them afresh, as it does the groups.
 */
function useHeldBlocks(
  projectId: string,
  blocks: readonly RequestBlock[],
  ready: boolean,
  answeredHere: (block: RequestBlock) => boolean,
  leaving: (block: RequestBlock) => boolean,
) {
  const sizes = useContext(DeckSizes);
  const visit = sizes?.visit ?? 0;
  const order = useRef({ visit, place: new Map<string, number>(), newest: 0, doneFirst: new Set<string>() });
  if (order.current.visit !== visit) order.current = { visit, place: new Map(), newest: 0, doneFirst: new Set() };
  if (!ready) {
    const now = (group: BlockGroup) => blocks.filter((block) => block.group === group);
    return { needs: now("needs"), doing: now("doing"), done: now("done") };
  }
  const now = blocks.map((block) => [block.key, block.group] as const);
  const held = sizes ? sizes.groups(`${projectId}#requests`, now) : new Map(now);
  const groupOf = (block: RequestBlock): BlockGroup => {
    if (block.group !== "needs" && leaving(block)) return "needs";
    const first = held.get(block.key) ?? block.group;
    if (block.group === "done") return first === "needs" && order.current.doneFirst.has(block.key) ? first : "done";
    if (block.group === "needs") return "needs";
    return first === "needs" && answeredHere(block) ? "needs" : block.group;
  };
  const { place, doneFirst } = order.current;
  const fresh = place.size === 0;
  let top = Math.min(0, ...place.values());
  let bottom = Math.max(0, ...place.values());
  const unseen = blocks.filter((block) => !place.has(block.key));
  for (const block of unseen) if (block.request.state === "done") doneFirst.add(block.key);
  const newer = unseen.filter((block) => !fresh && block.request.n > order.current.newest);
  // The newer ones above all, the newest first: placed from the oldest up.
  for (const block of [...newer].reverse()) place.set(block.key, --top);
  unseen.forEach((block, index) => {
    if (!place.has(block.key)) place.set(block.key, fresh ? index : ++bottom);
  });
  order.current.newest = Math.max(order.current.newest, ...blocks.map((block) => block.request.n));
  const sorted = (group: BlockGroup) =>
    blocks.filter((block) => groupOf(block) === group).sort((a, b) => place.get(a.key)! - place.get(b.key)!);
  return {
    needs: sorted("needs"),
    doing: sorted("doing"),
    done: sorted("done"),
  };
}

/**
 * One Project's page on Home (YN-212 §3, by request; YN-86 §2.2): its header
 * and tools, its own jumps with "Requests | Conversation" beside them in one
 * bar (R-36), then each request once in three groups (needs you, in
 * progress, done, folded), what belongs to no request (its Asks in Needs you,
 * its cards and reports under Other after In progress, R-27), and the
 * project's Jobs and GitHub activity (R-68) and its scheduled tasks (YN-264), with the release this Core runs
 * folded under Run details, beside them where the page is wide enough; or the
 * conversation with the project. No summary of the project leads the page
 * (R-70): what needs the user, the requests and what they delivered come
 * first. Its composer stays in Home's dock (§4). It shows the same Brief
 * sections as its panel on Home, never a copy; every card is read on its own
 * page and answered in place.
 */
export function ProjectHome({
  projectId,
  panel,
  workspaceId,
  agents,
  needsYou,
  readOnly,
  covered = false,
  onUncover,
  historyEpoch = "",
  refreshing,
  onRefresh,
  onNavigate,
  onChanged,
  onSeen,
  focus = null,
  arrival = null,
  revision = 0,
  refreshRevision = 0,
  onExit,
  dock,
  reading = null,
  followUp = null,
  onDraftTarget,
  onColumns,
}: {
  projectId: string;
  /** The project's facts as read; null when Core no longer lists it. */
  panel: ProjectPanel | null;
  workspaceId: string;
  /** The project's open Agents, the ones a reply can go to. */
  agents: Agent[];
  /** Core's Needs you, for this project only. */
  needsYou: NeedsYouItem[];
  readOnly: boolean;
  /** Under a report (Home.tsx): the page is out of sight, its composer in the dock below the report (R-82). */
  covered?: boolean;
  /** Closes the report over the page, then `then` once it has gone: what the composer shows is on the page. */
  onUncover?: (then: () => void) => void;
  historyEpoch?: string;
  refreshing: boolean;
  onRefresh: () => void;
  onNavigate: (target: HomeTarget) => void;
  onChanged: () => void;
  onSeen: (projectId: string, marks: SeenMark[]) => Promise<void>;
  /** A card to show, or the top of the page: another jump is another `n`. */
  /** A jump to the page (`n`, each its own): to a card (`key`), or to request `request`'s block (YN-241), `follow`
   * with the composer following it up, `words` (a suggested follow-up, R-72) written there. */
  focus?: { key?: string; n: number; request?: number; follow?: boolean; words?: string; reply?: number } | null;
  /** Where a reply's "Open on Home" landed on this page (T-9): the note in the card it answered, or above the
   * requests when that card is gone. */
  arrival?: { key: string; inCard: boolean; note: ReactNode } | null;
  /** Home's reads: "Talk to the project" reads its requests again with each. */
  revision?: number;
  /** Bumped when Core says a Home card's scheduled refresh may have changed: its scheduled tasks read again. */
  refreshRevision?: number;
  /** Back to the whole of Home. */
  onExit: () => void;
  /** Home's dock under its scroller (YN-212 §4.1), where "Talk to the project" keeps its composer; null until it is
   * laid out. Without one the composer stays in the conversation. */
  dock?: HTMLElement | null;
  /** The report of this project open above the dock, if any (R-82): its version and the requests it came from. */
  reading?: ReportReading | null;
  /** The report's Follow up of request `n` (R-82 §2.2): R-72's Follow up in the composer; another `seq` is another. */
  followUp?: { n: number; seq: number } | null;
  /** The request the draft follows up, each time it changes. */
  onDraftTarget?: (n: number | null) => void;
  /** The page's width as laid out and whether the team stands beside the requests (R-133), each time either changes;
   * null once the page is gone. */
  onColumns?: (width: number | null, beside: boolean) => void;
}) {
  const language = useLanguage();
  const t = homeText(language);
  const tb = blockText(language);
  const tt = talkText(language);
  const root = useRef<HTMLDivElement>(null);
  // Done opens and closes as a fold (R-126 M-03).
  useDetailsFolds(root, "details.request-done");
  const [wide, setWide] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [seeingAll, setSeeingAll] = useState(false);
  const [seenError, setSeenError] = useState("");
  const lastAsk = useRef<string | null>(null);
  const id = panel?.project.id ?? projectId;
  // The requests "Talk to the project" reads, for the blocks and the cards' "See words" (YN-86 §4.5).
  // null until "Talk to the project" has read them once.
  const [talkRequests, setTalkRequests] = useState<readonly ProjectRequest[] | null>(null);
  // Whether they were read: none read because the read failed is not none to read (R-38 §2.1, the lead's 12534).
  const [requestsKnown, setRequestsKnown] = useState(false);
  const takeRequests = useCallback((read: readonly ProjectRequest[], known: boolean) => {
    setTalkRequests(read);
    setRequestsKnown(known);
  }, []);
  // The front desk as its conversation reads it: its error is said under the project's name (S-03, R-126).
  const [deskId, setDeskId] = useState<string | null>(null);
  // How to read them again, for Try again where their read failed (S-02, R-126).
  const reloadRequests = useRef<(() => void) | null>(null);
  const takeReload = useCallback((reload: () => void) => {
    reloadRequests.current = reload;
  }, []);
  const [installed, setInstalled] = useState<InstalledFacts | null>(null);
  const requests = useMemo(() => talkRequests ?? [], [talkRequests]);
  const [reveal, setReveal] = useState<{ n: number; seq: number } | null>(null);
  const [older, setOlder] = useState<TalkOlder | null>(null);
  const [busy, setBusy] = useState<TalkBusy | null>(null);
  const [command, setCommand] = useState<TalkCommand | null>(null);
  // What the user just sent (YN-226), and, while its block is not in sight, where it went, said above the composer.
  const [justSent, setJustSent] = useState<TalkArrival | null>(null);
  const [sentNotice, setSentNotice] = useState<TalkArrival | null>(null);
  // Requests or Conversation (§3.1), this device's choice for the project; "both" from before reads as Requests.
  const [view, setView] = useState<TalkView>(() => savedView(workspaceId, projectId));
  const chooseView = (next: TalkView) => {
    setView(next);
    saveView(workspaceId, projectId, next);
  };
  // A request's block, by the page as it is when asked (its view may have changed since talkLink was made).
  const findRequestNow = useRef<TalkLink["showRequest"]>(async () => "missing");
  // How "Talk to the project" reads an older request on its own (R-70), and the one read for that, shown once its block
  // is drawn.
  const fetchRequest = useRef<TalkFetch | null>(null);
  const takeFetch = useCallback((fetch: TalkFetch) => {
    fetchRequest.current = fetch;
  }, []);
  const [arriving, setArriving] = useState<number | null>(null);
  const talkLink = useMemo<TalkLink>(
    () => ({ requests, reveal: (n) => setReveal((was) => ({ n, seq: (was?.seq ?? 0) + 1 })), showCard,
      showRequest: (n) => findRequestNow.current(n) }),
    // showCard reads the page when called.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [requests, id],
  );
  const sections = panel?.brief.sections ?? [];
  const team = panel?.brief.teamSections;
  const compact = typeof panel?.brief.historyCount === "number";
  const generation = historyRevision(panel, historyEpoch);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRequested, setHistoryRequested] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const requestsShown = !covered && view === "requests";
  const taskKeys = [...new Set(requests.flatMap((r) => r.cards.map((c) => c.task.id)))].sort();
  // With more than the endpoint's 50 named tasks, read the project's bound rows through the same cursor.
  const filter = new URLSearchParams({ bound: "true" });
  if (taskKeys.length <= 50) filter.set("tasks", taskKeys.join(","));
  const bound = useHistoryPages(workspaceId, id, generation,
    compact && panel?.brief.historyCount && taskKeys.length ? filter.toString() : null, true, requestsShown);
  const pages = useHistoryPages(workspaceId, id, generation, compact && historyRequested ? "" : null, false, requestsShown && doneOpen && historyOpen);
  const history = useMemo(() => {
    if (!compact) return panel?.brief.history ?? [];
    const seen = new Set<string>();
    // The ordinary pages form a prefix in Core's order. The remaining rows are references for
    // cards of this project's tasks and its pins, even before the user unfolds History.
    return [...pages.entries, ...bound.entries, ...(panel?.brief.history ?? [])].filter((s) => {
      const ref = JSON.stringify([s.id, s.key, s.version]);
      if (seen.has(ref)) return false;
      seen.add(ref);
      return true;
    });
  }, [compact, panel?.brief.history, bound.entries, pages.entries]);
  // Every section the requests' tasks may have: the leads', the team's, and History's (a card archived with its task).
  const all = useMemo(() => [...sections, ...(team ?? []), ...(history ?? [])], [sections, team, history]);
  const { blocks, project: projectBlock } = useMemo(() => pageBlocks(requests, all), [requests, all]);
  const upFront = useAsksUpFront([...blocks.flatMap((block) => block.asks), ...(projectBlock?.asks ?? [])]);
  // A request the user confirmed done here (R-81): its confirmation under way, or accepted by Core for the delivery its
  // block shows.
  const confirmedHere = (block: RequestBlock) => {
    const n = block.request.n;
    if (busy?.confirming.has(n)) return true;
    const delivery = busy?.confirmed.get(n);
    return delivery !== undefined && delivery === (block.request.deliveredAt ?? null);
  };
  // Such a block, once Core's read moves it on, stays in Needs you as Needs you last drew it, only to leave
  // (useLeaveOut); it is in Done once it has left.
  const lastNeeds = useRef(new Map<string, RequestBlock>());
  const leaving = useRef(new Map<string, RequestBlock>());
  const [, setLeft] = useState(0);
  // R-84 ①: a block this visit held in Needs you only because the user answered an Ask in it here, which Core no longer
  // lists there (no other Ask of it open, nothing to accept), counts no more, says it is answered in its place and
  // leaves for its group as a confirmed one does (useLeaveOut), unless the user still writes in it. Once it has left,
  // it is drawn in its group (`answeredOut`).
  const answeredOut = useRef(new Set<string>());
  // One Core lists in Needs you again meanwhile (delivered again, from another window) is no longer leaving: drawn as
  // Core has it, its Confirm done for that delivery. So is one asked again: answered again, it leaves again.
  for (const block of blocks) {
    if (block.group !== "needs") continue;
    leaving.current.delete(block.key);
    answeredOut.current.delete(block.key);
  }
  const leavingHere = (block: RequestBlock) => {
    if (leaving.current.has(block.key)) return true;
    const was = lastNeeds.current.get(block.key);
    if (!was || !confirmedHere(was)) return false;
    leaving.current.set(block.key, was);
    return true;
  };
  // A block held in Needs you by an Ask the user answered in this visit, shown in its place with the answer, until it
  // has left.
  const answeredHere = (block: RequestBlock) => !answeredOut.current.has(block.key) && block.asks.some((ask) => upFront(ask) && !openAsk(ask));
  const groups = useHeldBlocks(id, blocks, panel !== null && talkRequests !== null, answeredHere, leavingHere);
  const needsBlocks = groups.needs.map((block) => leaving.current.get(block.key) ?? block);
  // Held only by its answer: Core has it in progress, and it is not leaving as one confirmed done.
  const answeredHeld = (block: RequestBlock) => block.group === "doing" && !leaving.current.has(block.key);
  useLayoutEffect(() => {
    lastNeeds.current = new Map(needsBlocks.map((block) => [block.key, block]));
  });
  useLeaveOut(needsBlocks.filter((block) => leaving.current.has(block.key) || answeredHeld(block)).map((block) => block.key), {
    find: (key) => root.current?.querySelector<HTMLElement>(`.request-group[data-group="needs"] [data-block-key="${key}"]`) ?? null,
    // A block by its title, which shows the focus; an approval or an executor's matter as it is.
    pick: (near) =>
      near.matches(".request-block")
        ? near.querySelector<HTMLElement>(".request-block-title")
        : near.matches("button, a[href], [tabindex]")
          ? near
          : near.querySelector<HTMLElement>("button:not(:disabled), a[href]"),
    fallback: () => root.current?.querySelector<HTMLElement>(".project-home-head h1") ?? null,
    left: (keys) => {
      // Nor taken back from what Needs you drew last, which still holds it until the next draw.
      for (const key of keys) {
        if (!leaving.current.has(key)) answeredOut.current.add(key);
        leaving.current.delete(key);
        lastNeeds.current.delete(key);
      }
      setLeft((n) => n + 1);
    },
    // An answered one waits while the user still writes in it (another answer, a note).
    hold: (element) => !leaving.current.has(element.dataset.blockKey ?? "") && writingIn(element),
  });
  // Requests only (R-27 §3.7): the Project's own Asks are counted on their own, its cards not at all.
  const counts = blockCounts(blocks);
  const projectAsks = projectBlock?.asks ?? [];
  // The Project's own Asks the user answered in this visit leave Needs you for Other the same way (R-84 ①), unless
  // the user still writes in them; asked again, one is up front again.
  const askedOut = useRef(new Set<string>());
  const [, setAskLeft] = useState(0);
  for (const ask of projectAsks) if (openAsk(ask)) askedOut.current.delete(ask.key);
  const projectUpFront = (section: Section) => upFront(section) && !askedOut.current.has(section.key);
  useLeaveOut(projectAsks.filter((ask) => projectUpFront(ask) && !openAsk(ask)).map((ask) => ask.key), {
    find: (key) => [...(root.current?.querySelectorAll<HTMLElement>("[data-project-ask]") ?? [])].find((card) => card.dataset.projectAsk === key) ?? null,
    pick: (near) =>
      near.matches(".request-block")
        ? near.querySelector<HTMLElement>(".request-block-title")
        : near.querySelector<HTMLElement>("button:not(:disabled), a[href]"),
    fallback: () => root.current?.querySelector<HTMLElement>(".project-home-head h1") ?? null,
    left: (keys) => {
      for (const key of keys) askedOut.current.add(key);
      setAskLeft((n) => n + 1);
    },
    hold: writingIn,
  });
  // With no request on the page, the Project's cards are all of it: Other starts open, as its cards were. A block the
  // user opened or closed, or a jump opened, stays as it was left.
  const alone = talkRequests !== null && blocks.length === 0;
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const isOpen = (key: string) => chosen.get(key) ?? (key === "project" && alone);
  const choose = (key: string, open: boolean) =>
    setChosen((was) => {
      if (was.get(key) === open) return was;
      const next = new Map(was);
      next.set(key, open);
      return next;
    });
  const openBlock = (key: string) => choose(key, true);
  // What each request's block shows unfolded (R-45 §3.4), as the user or a jump last chose it; its cards at first.
  const [views, setViews] = useState<ReadonlyMap<string, BlockView>>(() => new Map());
  const showView = (key: string, to: BlockView) => {
    setViews((was) => (was.get(key) === to ? was : new Map(was).set(key, to)));
    openBlock(key);
  };
  // The jump that landed in a request's conversation: its lines stay marked until that block folds or the next jump.
  const [thread, setThread] = useState<(ThreadFocus & { block: string }) | null>(null);
  // Each jump its own number, also after a fold cleared the last one: a block lands each once (RequestThread).
  const jumps = useRef(0);
  const toggleBlock = (key: string) => {
    if (isOpen(key)) setThread((was) => (was?.block === key ? null : was));
    choose(key, !isOpen(key));
  };
  const editorIds = panel?.contentEditors?.editorAgentIds ?? null;
  // "Other" (YN-237 ①, R-70): the Project's cards of no request, its lead's own among them, with its Asks answered
  // before this visit. The lead's card across requests leads nothing.
  const others = [...(projectBlock?.sections ?? []), ...projectAsks.filter((ask) => !projectUpFront(ask))];
  const executors = needsYou.filter((item) => item.kind === "executor");
  const pending = panel?.pending ?? [];
  // What needs the user (§3.4): the blocks in Needs you, the approvals, the executors' matters and the Project's
  // own open Asks (R-27 §3.7).
  const needsCount = counts.needs + pending.length + executors.length + projectAsks.filter(openAsk).length;
  // What the Needs you group holds on the page: its blocks as this visit holds them (useHeldBlocks), the approvals,
  // the executors' matters and the Project's own Asks shown up front. A block or an Ask the user just answered stays
  // there only to leave, said answered (R-84 ①): it is drawn, but counted neither here nor in the chip above, which
  // counts what needs the user now (needsCount).
  const needsShown = groups.needs.filter((block) => !answeredHeld(block)).length + pending.length + executors.length +
    projectAsks.filter((ask) => projectUpFront(ask) && openAsk(ask)).length;
  const needsDrawn = needsShown > 0 || groups.needs.length > 0 || projectAsks.some(projectUpFront);
  const unseen = panel ? projectUnseen(panel) : 0;
  const changed = sections.filter(changedSinceSeen).length;
  const asks = waitingAsks(needsYou);
  // Live sections, shown or kept out of view, and the History entries a reply may still refer to (T-174).
  const live = useMemo(() => [...sections, ...(team ?? [])], [sections, team]);
  const referable = useMemo(() => referableHistory(history ?? [], live.map((s) => s.key)), [history, live]);
  // History the blocks do not show: a report seen, a section removed, an Ask resolved, bound to no request's task.
  const shownKeys = useMemo(
    () => new Set(blocks.flatMap((block) => block.tasks.flatMap((row) => [row.card, ...row.asks, ...row.earlier]).map((s) => s?.key))),
    [blocks],
  );
  const restOfHistory = useMemo(() => (compact ? pages.entries : history).filter((s) => !shownKeys.has(s.key)), [compact, history, pages.entries, shownKeys]);
  const historyCount = compact
    ? Math.max(restOfHistory.length, panel!.brief.historyCount! - history.filter((s) => shownKeys.has(s.key)).length)
    : restOfHistory.length;
  // The live report updated last on this project, as Home's jump goes to it.
  const latest = useMemo(() => {
    let found: { section: Section; at: number } | null = null;
    for (const section of sections) {
      if (section.kind !== "report" || section.history) continue;
      const at = Date.parse(section.updatedAt);
      if (!Number.isFinite(at) || (found && at <= found.at)) continue;
      found = { section, at };
    }
    return found?.section ?? null;
  }, [sections]);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    // Its width inside Home's gutters and scrollbar (R-133): the request column's, with the team beside it or not.
    // A page not laid out (no width) keeps the columns it had.
    const read = () => {
      const width = element.clientWidth;
      setWide(width >= TEAM_BESIDE);
      if (width > 0) onColumns?.(width, width >= TEAM_BESIDE);
    };
    read();
    if (typeof ResizeObserver === "undefined") return () => onColumns?.(null, false);
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => {
      observer.disconnect();
      onColumns?.(null, false);
    };
  }, [onColumns]);
  /**
   * Scrolls to `target`, opens the card or fold that holds it, and settles once it has landed. `keepFolded`: the
   * user folded it while this landing waited, and it stays as they left it (YN-227, the lead's comment 12405); a
   * request's Details have no fold of their own (R-55): its block shows them unfolded.
   */
  function jumpTo(target: HTMLElement | null, block: ScrollLogicalPosition = "center", keepFolded = false) {
    if (!target) return;
    const smooth = !reducedMotion();
    const show = () => {
      scrollWithinHome(target, block, smooth);
      target.focus({ preventScroll: true });
      settleWhenLanded(target, "data-home-highlight", smooth);
    };
    if (!keepFolded && unfoldAround(target)) requestAnimationFrame(show);
    else show();
  }
  /**
   * Lands on section `key` (R-45 §3.4, YN-237 ②): its card, by its stable id. An answered Ask of a request's task is
   * a line under its Details whose card is drawn once the line is opened (YN-223): the line opens, and the landing is
   * on that card once drawn (review 4324938d).
   */
  function landOn(key: string, block: ScrollLogicalPosition = "center", keepFolded = false) {
    const card = document.getElementById(sectionDomId(id, key));
    if (card) return jumpTo(card, block, keepFolded);
    const line = [...(root.current?.querySelectorAll<HTMLElement>("[data-answered]") ?? [])].find((el) => el.dataset.answered === key);
    if (!line) return;
    line.querySelector<HTMLButtonElement>(":scope > .request-task-answered[aria-expanded='false']")?.click();
    requestAnimationFrame(() => jumpTo(document.getElementById(sectionDomId(id, key)), block, keepFolded));
  }
  // A jump into a block (§3.4): the requests shown, the block opened, then the jump once it is drawn.
  const [landing, setLanding] = useState<{ key: string | null; block: string; seq: number; keepFolded?: boolean } | null>(null);
  const landed = useRef(0);
  useEffect(() => {
    if (!landing || landed.current === landing.seq) return;
    landed.current = landing.seq;
    if (landing.key) landOn(landing.key, "center", landing.keepFolded);
    else jumpTo(root.current?.querySelector<HTMLElement>(`[data-block-key="${landing.block}"]`) ?? null, "start", landing.keepFolded);
    // Run once the block it opened is drawn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landing, chosen, view]);
  /**
   * Shows the block a section is in, opened, and lands on the section; false when no block holds it. An open Ask is
   * in its block's first look (W5): the jump lands on it and opens nothing.
   */
  function showSection(key: string, keepFolded = false) {
    const block = blockOfSection(key, blocks, projectBlock);
    if (!block) return false;
    if (view !== "requests") setView("requests");
    // A card or an Ask of a request's task is in its unfolded block (R-45 §3.4, YN-237 ②); the Project's cards are
    // under "Other", opened, and its open Ask is in Needs you, where the jump lands opening nothing (review 4d93b1ad).
    if (block === "project") {
      if (!askUpFront(key, blocks, projectBlock)) openBlock(block);
    } else if (!askUpFront(key, blocks, projectBlock)) showView(block, "cards");
    setLanding((was) => ({ key, block, seq: (was?.seq ?? 0) + 1, keepFolded }));
    return true;
  }
  /** Shows request `n`'s block, opened at its cards, at the top of the page. */
  function showBlock(n: number) {
    if (view !== "requests") setView("requests");
    showView(`r${n}`, "cards");
    setLanding((was) => ({ key: null, block: `r${n}`, seq: (was?.seq ?? 0) + 1 }));
  }
  /**
   * Request `n`'s block, for an R-n in a front desk's words (R-70): shown at once when the page has it; else the request
   * is read on its own (nothing older is read ahead) and shown once its block is drawn, in its group, Done opened.
   * "missing" where the Project has no R-n, nothing shown; a read that fails rejects, nothing shown.
   */
  async function findRequest(n: number): Promise<"shown" | "missing"> {
    if (blocks.some((block) => block.key === `r${n}`)) {
      showBlock(n);
      return "shown";
    }
    const fetch = fetchRequest.current;
    if (!fetch || !(await fetch(n))) return "missing";
    setArriving(n);
    return "shown";
  }
  findRequestNow.current = findRequest;
  useEffect(() => {
    if (arriving === null || !blocks.some((block) => block.key === `r${arriving}`)) return;
    setArriving(null);
    showBlock(arriving);
    // Once the block of the request read is drawn; showBlock reads the page as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arriving, blocks]);
  /**
   * Shows request `n`'s conversation (R-45 §3.4): the requests shown, its block opened at its conversation; with
   * `focus`, landed on that follow-up (RequestThread), it and the lines named with it marked.
   */
  function showThread(n: number, focus?: Omit<ThreadFocus, "seq">) {
    if (view !== "requests") setView("requests");
    showView(`r${n}`, "thread");
    if (focus) setThread({ ...focus, block: `r${n}`, seq: ++jumps.current });
  }
  /** A card a request went to: shown in its block; where it is no longer here, its task, which keeps its result. */
  function showCard(key: string | null, task?: string | null) {
    if (key && showSection(key)) return;
    const card = key ? document.getElementById(sectionDomId(id, key)) : null;
    if (card) jumpTo(card);
    else if (task) openTask(task);
  }
  // A block's action (§3.2): Answer goes to its Ask; the rest run where the draft and Core's answers are kept. A
  // follow-up may come with `words`, a suggestion picked (R-72), for the composer.
  function blockAction(action: BlockAction, n: number, focusKey?: string, words?: string) {
    if (action === "answer" && focusKey && showSection(focusKey)) return;
    if (action === "answer") return showBlock(n);
    setCommand((was) => ({ kind: action, n, ...(action === "follow" && words ? { words } : {}), seq: (was?.seq ?? 0) + 1 }));
  }
  // The report's Follow up (R-82): the block's Follow up, run where the draft is kept, once for each press.
  const followed = useRef(followUp?.seq ?? 0);
  useEffect(() => {
    if (!followUp || followed.current === followUp.seq) return;
    followed.current = followUp.seq;
    setCommand((was) => ({ kind: "follow", n: followUp.n, seq: (was?.seq ?? 0) + 1 }));
  }, [followUp]);
  /** A follow-up just added (R-82 §2.7): its request's conversation, landed on it; under a report, once it has gone. */
  const showFollowUp = (n: number, reply: number) => {
    const go = () => showThread(n, { reply });
    if (covered && onUncover) onUncover(() => requestAnimationFrame(go));
    else go();
  };
  /** The composer took focus following up request `n` (§4.4): its block stays in view above the dock and keyboard.
   * Not under a report (R-82 §2.9): the page is out of sight, and the report is what is read. */
  const coveredNow = useRef(covered);
  coveredNow.current = covered;
  const keepTarget = useCallback((n: number) => {
    if (coveredNow.current) return;
    window.setTimeout(() => {
      if (coveredNow.current) return;
      const element = document.querySelector<HTMLElement>(`[data-request-block="${n}"]`);
      if (element) scrollWithinHome(element, "nearest", !reducedMotion());
    }, 320);
  }, []);
  // What the user just sent lands (YN-226), once its block is drawn: a new request's block arrives in its place, from
  // a little below, its gap opening; one already on the page before the send (the same words sent again) or the one
  // followed up is only marked. Not in sight (scrolled past, under the keyboard, or the conversation shown), the page
  // says where it went above the composer, without moving or taking the focus, and marks the block once it comes
  // into sight. Nothing else arrives this way: what a read brings is drawn as it is.
  const shownSent = useRef(0);
  const watching = useRef<(() => void) | null>(null);
  const dismissNotice = useCallback(() => {
    watching.current?.();
    watching.current = null;
    setSentNotice(null);
  }, []);
  useEffect(() => () => watching.current?.(), []);
  useLayoutEffect(() => {
    if (!justSent || shownSent.current === justSent.seq) return;
    const block = root.current?.querySelector<HTMLElement>(`[data-request-block="${justSent.n}"]`) ?? null;
    // Not drawn yet (in either view; the conversation's page keeps the blocks, hidden): its requests are read next,
    // and this runs again. Read and still not drawn: shown nowhere here.
    if (!block && !requests.some((request) => request.n === justSent.n)) return;
    shownSent.current = justSent.seq;
    watching.current?.();
    watching.current = null;
    if (!block || view === "chat" || !inSight(block)) {
      setSentNotice(justSent);
      if (block)
        watching.current = whenInSight(block, block.closest<HTMLElement>(".home-view"), () => {
          watching.current = null;
          setSentNotice((was) => (was?.seq === justSent.seq ? null : was));
          markArrived(block);
        });
      return;
    }
    setSentNotice(null);
    if (justSent.kind === "request" && justSent.fresh) arriveIn(block, true);
    markArrived(block);
  }, [justSent, view, requests, blocks]);
  /** The page opened, not a card on it: its top, with the focus on its heading so Tab goes on from there. The page
   * is no card and takes no card's mark (R-23): that mark would frame the whole page. */
  function toTop() {
    const page = root.current;
    if (!page) return;
    // Home's own top, not just the page's: what Home shows above the page there is about it too, a failed read's
    // banner and its Retry (R-126 S-01), which the page's top alone scrolled out of sight under the toolbar.
    const view = page.closest<HTMLElement>(".home-view");
    if (view) glideTo(view, 0, !reducedMotion());
    else scrollWithinHome(page, "start", !reducedMotion());
    page.querySelector<HTMLElement>(".project-home-head h1")?.focus({ preventScroll: true });
  }
  const jumped = useRef(0);
  // A card a landing waits for (the requests not read yet) may already be drawn (W5), and the user may fold it
  // meanwhile: that fold is theirs, and the landing that comes later keeps it (YN-227, the lead's comment 12405).
  // Another "Open on Home" is another landing, and unfolds it.
  const foldedWhileLanding = useRef<{ n: number; key: string } | null>(null);
  useEffect(() => {
    const page = root.current;
    if (!focus?.key || jumped.current === focus.n || !page) return;
    const { n, key } = focus;
    const onFold = (event: Event) => {
      const fold = (event.target as Element | null)?.closest?.(".home-fold");
      const card = document.getElementById(sectionDomId(id, key));
      if (!fold || !card?.contains(fold)) return;
      // The user's last choice counts (review 63e8f668): a fold opened again is no fold to keep.
      foldedWhileLanding.current = fold.getAttribute("aria-expanded") === "true" ? { n, key } : null;
    };
    page.addEventListener("click", onFold, true);
    return () => page.removeEventListener("click", onFold, true);
  }, [focus, id]);
  useEffect(() => {
    if (!focus || jumped.current === focus.n) return;
    // A card is in its request's block: wait until the requests are read to know which. A request's block, too.
    if ((focus.key || focus.request !== undefined) && talkRequests === null) return;
    if (focus.key && !all.some((s) => s.key === focus.key) && (bound.reading || bound.failed)) return;
    jumped.current = focus.n;
    // A request from Home's Needs you (YN-241): its block, opened at its cards; Follow up as its own button does.
    if (focus.request !== undefined) {
      // A follow-up just added, from a report's composer elsewhere (R-82): its conversation, at it.
      if (focus.reply !== undefined) return showThread(focus.request, { reply: focus.reply });
      showBlock(focus.request);
      if (focus.follow) blockAction("follow", focus.request, undefined, focus.words);
      return;
    }
    if (!focus.key) return toTop();
    const keepFolded = foldedWhileLanding.current?.n === focus.n && foldedWhileLanding.current.key === focus.key;
    if (showSection(focus.key, keepFolded)) return;
    landOn(focus.key, "center", keepFolded);
    // The page is drawn by the time this runs, its read or its first render; a card in a block waits for the requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, talkRequests, all, bound.reading, bound.failed]);
  const toAsk = () => {
    const item = nextAsk(asks, lastAsk.current);
    if (!item?.sectionKey) return;
    lastAsk.current = askKey(item);
    if (showSection(item.sectionKey)) return;
    jumpTo(document.getElementById(sectionDomId(id, item.sectionKey)));
  };
  const toReport = () => {
    if (!latest || showSection(latest.key)) return;
    jumpTo(document.getElementById(sectionDomId(id, latest.key)));
  };
  async function seenAll() {
    setSeeingAll(true);
    setSeenError("");
    try {
      await onSeen(id, sections.map((section) => ({ key: section.key, version: section.version })));
    } catch (e) {
      setSeenError(errorText(e));
    } finally {
      setSeeingAll(false);
    }
  }
  const links = useMessageLinks();
  // What the cards are given to act with, the same from one draw of the page to the next while what they act on is,
  // so a card whose section is unchanged is not drawn again when the page is: as a report opens over it (R-126 M-04).
  const onReport = useCallback<OpenDeliveredReport>(
    (link) => links?.openReport({ workspaceId, projectId: id, ...link }),
    [links, workspaceId, id],
  );
  const seenHere = useCallback((marks: SeenMark[]) => onSeen(id, marks), [onSeen, id]);
  const notice = useCallback(
    (section: Section) => (arrival?.inCard && arrival.key === section.key ? arrival.note : undefined),
    [arrival],
  );
  // A decision's report, live among the Project's cards or its team's (R-107): read for its version where the decision
  // is drawn apart from it, never drawn there.
  const reportOf = useCallback((decision: Section) => decidedReport([...sections, ...(team ?? [])], decision), [sections, team]);
  if (!panel) {
    return (
      <div className="project-home" data-project-home={id}>
        <p className="home-note">{t.projectMissing}</p>
        <button type="button" className="quiet-button" onClick={onExit}>
          {t.allProjects}
        </button>
      </div>
    );
  }
  const common: BlockCommon = {
    projectId: id, workspaceId, agents, readOnly, onSeen: seenHere, onChanged, onReport, notice, upFront, reportOf,
  };
  const release = installed?.release ?? null;
  const activity = (
    <>
      <ProjectJobs projectId={id} jobs={panel.jobs} showServices={!readOnly && !refreshing && requestsShown && (wide || activityOpen)} />
      <RepoBlock projectId={id} readOnly={readOnly} onManage={() => onNavigate({ kind: "projectSettings", projectId: id })} />
      <ProjectSchedules projectId={id} workspaceId={workspaceId} revision={refreshRevision} live={live} readOnly={readOnly} onReport={onReport} />
      {/* The release this Core runs, and what waits for the next one (R-38 S5): run details, opened when wanted, never
          on the page's first view (R-70). */}
      {(release || installed?.mergedAfter) && (
        <details className="project-run-details">
          <summary>{t.runDetails}</summary>
          <p className="project-installed">
            {release && (
              <Tip content={<TipText title={`${release.releaseId} · ${release.gitSha.slice(0, 12)}`} />} describe={false}>
                <span className="project-installed-release">{t.runningRelease(release.version || release.releaseId)}</span>
              </Tip>
            )}
            {installed?.mergedAfter ? <span>{t.waitingRelease(installed.mergedAfter)}</span> : null}
          </p>
        </details>
      )}
    </>
  );
  const viewChanges = (request: PendingRequest) => () =>
    onNavigate({
      kind: "changes",
      agentId: request.agentId,
      requestId: request.id,
      turnId: typeof request.params.turnId === "string" ? request.params.turnId : undefined,
      itemId: typeof request.params.itemId === "string" ? request.params.itemId : undefined,
    });
  // Core accepted its confirmation, which the page's next read shows: Confirm done says so, and asks nothing again.
  const accepted = (block: RequestBlock) => block.action === "confirm" && !busy?.confirming.has(block.request.n) && confirmedHere(block);
  // `answered`: drawn in Needs you only to leave it, the Ask the user answered there said answered (R-84 ①).
  const blockView = (block: RequestBlock, answered = false) => (
    <RequestBlockView
      key={block.key}
      block={block}
      justAnswered={answered}
      open={isOpen(block.key)}
      view={views.get(block.key)}
      onToggle={() => toggleBlock(block.key)}
      onView={(to) => showView(block.key, to)}
      focus={thread?.block === block.key ? thread : null}
      onShowThread={showThread}
      onResendFollowUp={(n, m) => setCommand((was) => ({ kind: "resend", n, reply: m, seq: (was?.seq ?? 0) + 1 }))}
      resendingFollowUps={busy?.followUps.get(block.request.n)}
      onAction={blockAction}
      onShowBlock={showBlock}
      onDecide={(key) => showSection(key)}
      busy={(!!busy && (busy.confirming.has(block.request.n) || busy.resending.has(block.request.n))) || accepted(block)}
      confirmed={accepted(block)}
      error={busy?.errors.has(block.request.n) ? tt.confirmFailed(busy.errors.get(block.request.n)!) : undefined}
      common={common}
    />
  );
  // Needs you (§3.1): the approvals and executors' matters, then the blocks waiting for the user, then the Project's
  // own Asks, each on its own (R-27 §3.5).
  const needs = (
    <>
      {pending.map((request) => (
        <div key={request.id} id={requestDomId(request.id)} tabIndex={-1} className="home-approval">
          <span className="home-from">{t.from(request.agentName)}</span>
          <PendingCard request={request} refresh={onChanged} disabled={readOnly} onViewChanges={viewChanges(request)} />
        </div>
      ))}
      {executors.map((item) => (
        <button
          key={`${item.agentId}:${item.state}`}
          type="button"
          className="project-deck-executor"
          onClick={() => onNavigate({ kind: "agent", agentId: item.agentId })}
        >
          <span className="home-needs-source">
            {t.from(item.agentName)} · {item.state ? t.executorNeeds[item.state] : ""}
          </span>
          <strong>{item.taskId ? `${item.taskId} · ${item.title}` : item.title}</strong>
          <small>{relative(item.since, language)}</small>
        </button>
      ))}
      {needsBlocks.map((block) => blockView(block, answeredHeld(block)))}
      {projectBlock && <ProjectAsks block={projectBlock} common={{ ...common, upFront: projectUpFront }} />}
    </>
  );
  // The requests' read failed: neither "none" nor "nothing here" can be said.
  const unread = talkRequests !== null && !requestsKnown;
  const deskFailed = deskId ? agents.find((agent) => agent.id === deskId && agent.status === "error") ?? null : null;
  const empty = !needsDrawn && !groups.doing.length && !groups.done.length && !projectBlock && !historyCount;
  return (
    <ProjectTalkLink.Provider value={talkLink}>
    <div className="project-home" data-project-home={id} data-view={view} ref={root}>
      <header className="home-header project-home-head">
        {/* Where focus returns from a report whose card has left the page (Home.tsx). */}
        <h1 tabIndex={-1}>
          {/* In the error colour while the front desk has an error, so nothing here reads as well (S-03, R-126). */}
          <span className="project-dot" data-state={deskFailed ? "error" : undefined} style={deskFailed ? undefined : { background: projectColour(id) }} aria-hidden />
          {panel.project.name}
          <span className="home-panel-chips">
            {/* Not while the requests are still being read: a count of the rest alone would be too low (S-04, R-126). */}
            {needsCount > 0 && talkRequests !== null && <span className="home-chip is-attention">{t.needCount(needsCount)}</span>}
            {/* R-38 §2.7: updated, never a to-do: a quiet chip, not counted with Needs you. */}
            {unseen > 0 && <span className="home-chip is-new is-quiet">{t.newCount(unseen)}</span>}
          </span>
        </h1>
        <span className="home-header-tools">
          {changed > 0 && !readOnly && (
            <button type="button" className="quiet-button" disabled={seeingAll} onClick={() => void seenAll()}>
              {seeingAll ? <LoaderCircle size={13} className="spin" /> : <Eye size={13} />}
              {t.seenAll}
            </button>
          )}
          <Tip content={<TipText title={t.projectSettings} />} describe={false} side="bottom">
            <button
              type="button"
              className="icon-button"
              aria-label={t.projectSettings}
              onClick={() => onNavigate({ kind: "projectSettings", projectId: id })}
            >
              <Settings size={14} />
            </button>
          </Tip>
          {!readOnly && <RefreshHome busy={refreshing} onRefresh={onRefresh} />}
        </span>
      </header>
      {deskFailed && (
        <p className="project-desk-error" role="status">
          <CircleAlert size={14} aria-hidden="true" />
          <span>{t.deskError(deskFailed.name)}</span>
          <button type="button" className="talk-link" onClick={() => onNavigate({ kind: "agent", agentId: deskFailed.id })}>
            {t.deskErrorOpen} ›
          </button>
        </p>
      )}
      {/* The page's one bar (R-36): the jumps, then Requests or Conversation beside them, stuck together at the top of
          Home's scroller as R-25's tabs were; its measured height is what a jump keeps clear (HomeJumps.tsx). */}
      <HomeJumps
        asks={asks.length}
        report={latest ? { title: latest.title, projectName: panel.project.name } : null}
        onAsk={toAsk}
        onReport={toReport}
        views={
          <div className="project-view-tabs" role="tablist" aria-label={tb.views}>
            {(["requests", "chat"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                data-tab={tab}
                aria-selected={view === tab}
                aria-controls={tab === "chat" ? `project-talk-chat-${id}` : `project-requests-${id}`}
                onClick={() => chooseView(tab)}
              >
                <span className="project-view-label">{tab === "requests" ? tb.requestsTab : tb.chatTab}</span>
                {/* Never 0 for requests not read yet or not read at all: "…" while reading, "—" when the read
                    failed, each said in words to assistive technology (S-02, S-04, R-126). */}
                {tab === "requests" && (
                  <>
                    {" "}
                    {talkRequests === null || unread ? (
                      <span className="project-view-count" data-count={talkRequests === null ? "reading" : "failed"}>
                        <span aria-hidden="true">{talkRequests === null ? "…" : "—"}</span>
                        <span className="sr-only">{talkRequests === null ? tb.requestsCountReading : tb.requestsCountFailed}</span>
                      </span>
                    ) : (
                      <span className="project-view-count">{counts.needs + counts.doing}</span>
                    )}
                  </>
                )}
              </button>
            ))}
          </div>
        }
      />
      {seenError && (
        <p className="inline-error" role="alert">
          {seenError}
        </p>
      )}
      <ProjectTalk
        projectId={id}
        projectName={panel.project.name}
        workspaceId={workspaceId}
        readOnly={readOnly}
        revision={revision}
        leadCount={editorIds?.length ?? 0}
        onNavigate={onNavigate}
        reveal={reveal}
        onRequests={takeRequests}
        onReload={takeReload}
        onDesk={setDeskId}
        onInstalled={setInstalled}
        onOlder={setOlder}
        onFetch={takeFetch}
        onBusy={setBusy}
        dock={dock}
        mode={view === "chat" ? "chat" : "requests"}
        command={command}
        onShowRequest={covered && onUncover ? (n) => onUncover(() => requestAnimationFrame(() => showBlock(n))) : showBlock}
        onShowChat={() => setView("chat")}
        onFocusTarget={keepTarget}
        onArrival={setJustSent}
        notice={sentNotice}
        onDismissNotice={dismissNotice}
        reading={reading}
        onDraftTarget={onDraftTarget}
        onShowFollowUp={showFollowUp}
      />
      <div className="project-home-body" hidden={view === "chat"}>
        <div className="project-home-main" id={`project-requests-${id}`}>
          {arrival && !arrival.inCard && arrival.note}
          {empty && !unread && talkRequests !== null && <p className="home-note home-brief-empty">{t.noContent}</p>}
          <div className="request-blocks">
            {/* Where the requests stand before they are listed: being read, or not read, with Try again (S-02, S-04). */}
            {talkRequests === null && (
              <p className="home-note request-read-state" role="status">
                <LoaderCircle size={12} className="spin" aria-hidden="true" />
                {tb.requestsReading}
              </p>
            )}
            {unread && (
              <p className="inline-error request-read-failed" role="alert">
                <span>{tb.requestsFailed}</span>
                {!readOnly && (
                  <button type="button" className="quiet-button" onClick={() => reloadRequests.current?.()}>
                    {tb.requestsRetry}
                  </button>
                )}
              </p>
            )}
            {bound.failed && <p role="alert">{t.historyPageFailed} <button type="button" className="quiet-button" onClick={bound.retry}>{t.historyBody.retry}</button></p>}
            {needsDrawn ? (
              <section className="request-group" data-group="needs" aria-label={tb.groups.needs}>
                <h2 className="request-group-title">
                  {tb.groups.needs} <span>{needsShown}</span>
                </h2>
                {needs}
              </section>
            ) : unread ? (
              // The requests could not be read: what waits for the user is not known, so never "none" (R-38 §2.1).
              <p className="request-group-none" data-group="needs" data-unknown="">{tb.needsUnknown}</p>
            ) : talkRequests !== null && !empty ? (
              // R-38 §2.1: nothing for the user is said once, quietly; nothing counts it.
              <p className="request-group-none" data-group="needs">{tb.needsNone}</p>
            ) : null}
            {groups.doing.length > 0 ? (
              <section className="request-group" data-group="doing" aria-label={tb.groups.doing}>
                <h2 className="request-group-title">
                  {tb.groups.doing} <span>{groups.doing.length}</span>
                </h2>
                {groups.doing.map((block) => blockView(block))}
              </section>
            ) : null}
            <ProjectOthers others={others} open={isOpen("project")} onOpen={(open) => choose("project", open)} common={common} />
            {(groups.done.length > 0 || historyCount > 0) && (
              <details className="request-group request-done" data-group="done" onToggle={(event) => setDoneOpen(event.currentTarget.open)}>
                <summary className="request-group-title">
                  {tb.groups.done} <span>{groups.done.length}</span>
                </summary>
                {groups.done.map((block) => blockView(block))}
                <History30 sections={restOfHistory} projectId={id} total={historyCount} onToggle={(open) => { setHistoryOpen(open); if (open) setHistoryRequested(true); }} pages={compact ? pages : undefined} reply={readOnly ? undefined : { workspaceId, agents, referable }} />
              </details>
            )}
            {older?.hasMore && (
              <button type="button" className="project-talk-earlier" disabled={older.reading} onClick={older.read}>
                {older.reading && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
                {tb.olderRequests}
              </button>
            )}
          </div>
          {/* Replies begun on cards no longer live here: kept, and sent only to their own card (T-174). */}
          {!readOnly && (
            <KeptCardReplies
              projectId={id}
              workspaceId={workspaceId}
              agents={agents}
              cardKeys={live.filter((s) => s.kind !== "ask").map((s) => s.key)}
              referable={referable}
              liveKeys={live.map((s) => s.key)}
              historyRevision={compact ? generation : undefined}
              visible={requestsShown}
            />
          )}
        </div>
        {wide ? (
          <aside className="project-team" aria-label={t.jobsAndGithub}>
            {activity}
          </aside>
        ) : (
          <details className="project-team" open={activityOpen} onToggle={(event) => setActivityOpen(event.currentTarget.open)}>
            <summary>{t.jobsAndGithub}</summary>
            {activity}
          </details>
        )}
      </div>
    </div>
    </ProjectTalkLink.Provider>
  );
}
