import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { BadgeCheck, Bell, CircleAlert, ClipboardCheck, MessageCircleQuestionMark, MessagesSquare, OctagonPause, ShieldCheck } from "lucide-react";
import { PendingCard } from "../components";
import { useLanguage } from "../i18n";
import { projectColour } from "../project-groups";
import { useTimeDisplay } from "../time-preferences";
import type { Agent, PendingRequest } from "../types";
import { requestDomId } from "./brief-layout";
import { absolute, relative } from "./format";
import type { SeenMark } from "./home-api";
import type { HomeTarget } from "./home-navigation";
import { useLeaveOut, writingIn } from "./confirm-leave";
import { RequestAccept } from "./RequestAccept";
import { SectionCard } from "./SectionCard";
import type { HomeData, NeedsYouItem, Section } from "./types";
import { FoldButton, useCardFold } from "./card-fold";
import { homeText } from "./home-text";
import { Tip, TipText } from "../Tip";

export const needsYouKey = (item: NeedsYouItem) =>
  item.kind === "approval"
    ? `approval:${item.requestId}`
    : item.kind === "question"
      ? `question:${item.agentId}:${item.turnId}:${item.itemId}`
      : item.kind === "executor"
          ? `executor:${item.agentId}:${item.state}`
          : item.kind === "request"
            ? `request:${item.projectId}:${item.n}`
            : `ask:${item.projectId}:${item.sectionKey}`;

/**
 * The keys Needs you shows, in order: Core's now, and, each where it stood,
 * the ones it showed earlier in this visit that `keep` still holds. A card
 * answered here stays where it was until the next visit, as the project's
 * page holds its cards (YN-86 §2.2), rather than going from under the reader.
 */
export function heldOrder(previous: readonly string[], now: readonly string[], keep: (key: string) => boolean): string[] {
  const current = new Set(now);
  const out: string[] = [];
  let next = 0;
  const flush = (to: number) => {
    for (; next < to; next++) if (!current.has(previous[next]) && keep(previous[next])) out.push(previous[next]);
  };
  for (const key of now) {
    const at = previous.indexOf(key, next);
    if (at >= 0) {
      flush(at);
      next = at + 1;
    }
    out.push(key);
  }
  flush(previous.length);
  return out;
}

type Shown =
  | { kind: "ask"; key: string; item: NeedsYouItem; projectId: string; section: Section }
  | { kind: "approval"; key: string; item: NeedsYouItem; projectId: string; request: PendingRequest & { agentName: string } }
  | { kind: "accept"; key: string; item: NeedsYouItem; projectId: string }
  | { kind: "row"; key: string; item: NeedsYouItem };

/**
 * What waits for the user's decision across projects (YN-86 §2.1, the
 * user's A), in Core's order (Project Priority, then wait time): each open
 * Ask as its own card and each approval as its own request, answered here,
 * named by its project; the same section its project's page shows, never a
 * copy. A request that waits for the user to accept it (YN-241) is its own card
 * too, once however much it delivered, confirmed here or followed up on its
 * project's page; confirmed here, it stays in its place until Core no longer
 * lists it, then leaves, what is below moving up into its place (R-81). A
 * question is answered in its conversation and an executor's matter
 * in its session, so each stays a row that goes there. An Ask answered here
 * keeps its card in its place until the next visit. Only what waits for the
 * user (YN-3): a Turn that ended unseen, a CI run or a Job that finished, is
 * its Agent's to follow, marked on the Agent list (unseenEnd), not here.
 * With nothing to show it draws nothing (R-70): Home says no "nothing needs
 * you".
 */
export function NeedsYou({
  items,
  data,
  workspaceId,
  visit,
  agentsOf,
  readOnly,
  projectName,
  onJump,
  onSeen,
  onChanged,
  onNavigate,
  onOpenRequest,
}: {
  items: NeedsYouItem[];
  /** Home's read: where each Ask's section and each approval's request is. */
  data: HomeData;
  workspaceId: string;
  /** Each explicit way to Home: a card held for the visit goes at the next. */
  visit: number;
  /** A project's open Agents, the ones a reply can go to. */
  agentsOf: (projectId: string) => Agent[];
  readOnly: boolean;
  projectName: (id: string | null) => string;
  /** A row's way to where it is answered. */
  onJump: (item: NeedsYouItem) => void;
  onSeen: (projectId: string, marks: SeenMark[]) => Promise<void>;
  onChanged: () => void;
  onNavigate: (target: HomeTarget) => void;
  /** A request's block on its project's page (YN-241); `follow`: with the composer following it up, `words` written
   * there (R-72). */
  onOpenRequest?: (projectId: string, n: number, follow?: boolean, words?: string) => void;
}) {
  const time = useTimeDisplay();
  const language = useLanguage();
  const t = homeText(language);
  // Collapsed, the count still shows (T-115); nothing is answered by it.
  const [collapsed, toggleFold] = useCardFold("needs-you");
  // Each project's Seen, the same function from read to read, so its cards are not drawn again for nothing.
  const seenOf = useMemo(() => {
    const made = new Map<string, (marks: SeenMark[]) => Promise<void>>();
    return (projectId: string) => {
      let seen = made.get(projectId);
      if (!seen) made.set(projectId, (seen = (marks) => onSeen(projectId, marks)));
      return seen;
    };
  }, [onSeen]);
  const panelOf = (projectId: string | null) => (projectId ? data.projects.find((panel) => panel.project.id === projectId) : undefined);
  const askOf = (item: NeedsYouItem) =>
    item.kind === "ask" && item.sectionKey ? panelOf(item.projectId)?.brief.sections.find((s) => s.key === item.sectionKey && s.kind === "ask") : undefined;
  // What this visit has shown, so a card answered here keeps its place until the next visit.
  const visitKey = `${workspaceId}\n${visit}`;
  const held = useRef<{ visit: string; order: string[]; items: Map<string, NeedsYouItem> }>({ visit: visitKey, order: [], items: new Map() });
  const before = held.current.visit === visitKey ? held.current : { visit: visitKey, order: [], items: new Map<string, NeedsYouItem>() };
  const byKey = new Map(items.map((item) => [needsYouKey(item), item] as const));
  // The requests the user pressed Confirm done on here (R-81), each with the delivery it was pressed for: one Core no
  // longer lists is held in its place, as last drawn, only to leave (useLeaveOut), and let go once it has left. Core's
  // refusal takes the press back; a confirmation whose answer was lost stays, for Core's read to say.
  const [confirmedHere, setConfirmedHere] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const confirmedFor = (key: string, item: NeedsYouItem | undefined) =>
    item?.kind === "request" && confirmedHere.has(key) && confirmedHere.get(key) === (item.deliveredAt ?? null);
  // An Ask answered in this visit (R-84 ①): Core lists it no more, so it counts no more; it stays in its place,
  // answered, only to leave (useLeaveOut), unless the user still writes in it, and is let go once it has left.
  const answeredOut = useRef(new Set<string>());
  for (const key of byKey.keys()) answeredOut.current.delete(key);
  const [, setAnsweredLeft] = useState(0);
  const answeredHere = (key: string) => {
    const item = before.items.get(key);
    return !!item && !byKey.has(key) && !answeredOut.current.has(key) && askOf(item)?.ask?.state === "replied";
  };
  const kept = (key: string) => {
    const item = before.items.get(key);
    return !!item && (answeredHere(key) || confirmedFor(key, item));
  };
  const order = heldOrder(before.order, [...byKey.keys()], kept);
  const shown: Shown[] = order.map((key) => {
    const item = byKey.get(key) ?? before.items.get(key)!;
    const section = askOf(item);
    if (section && item.projectId) return { kind: "ask", key, item, projectId: item.projectId, section };
    const request = item.kind === "approval" ? panelOf(item.projectId)?.pending.find((r) => r.id === item.requestId) : undefined;
    if (request && item.projectId) return { kind: "approval", key, item, projectId: item.projectId, request };
    if (item.kind === "request" && item.projectId && item.n !== undefined) return { kind: "accept", key, item, projectId: item.projectId };
    return { kind: "row", key, item };
  });
  useLayoutEffect(() => {
    held.current = { visit: visitKey, order, items: new Map(order.map((key) => [key, byKey.get(key) ?? before.items.get(key)!])) };
  });
  const cards = shown.filter((entry) => entry.kind !== "row");
  const rows = shown.filter((entry): entry is Extract<Shown, { kind: "row" }> => entry.kind === "row");
  const leaving = order.filter((key) => !byKey.has(key) && (confirmedFor(key, before.items.get(key)) || answeredHere(key)));
  const section = useRef<HTMLElement>(null);
  useLeaveOut(leaving, {
    find: (key) => [...(section.current?.querySelectorAll<HTMLElement>(".home-needs-card") ?? [])].find((card) => card.dataset.needsYou === key) ?? null,
    // The last card goes with the section, which Home draws no more once nothing waits for the user (R-70).
    whole: () => (rows.length === 0 && cards.every((entry) => leaving.includes(entry.key)) ? section.current : null),
    pick: (card) => (card.matches(".home-needs-card") ? card : null),
    // A row of Needs you's own, else, as the section goes and Home hides its empty place, what follows it on Home (the
    // first project), else that place.
    fallback: () => {
      const area = section.current?.parentElement ?? null;
      return (
        section.current?.querySelector<HTMLElement>(".home-needs-item") ??
        area?.nextElementSibling?.querySelector<HTMLElement>("button:not(:disabled), a[href]") ??
        area?.closest<HTMLElement>("[tabindex]") ??
        null
      );
    },
    left: (keys) => {
      for (const key of keys) if (!confirmedHere.has(key)) answeredOut.current.add(key);
      setAnsweredLeft((n) => n + 1);
      setConfirmedHere((was) => {
        const next = new Map(was);
        for (const key of keys) next.delete(key);
        return next;
      });
    },
    // An answered Ask waits while the user still writes in it (another answer, a note).
    hold: (card) => !confirmedHere.has(card.dataset.needsYou ?? "") && writingIn(card),
  });
  const from = (entry: Exclude<Shown, { kind: "row" }>) => (
    <span className="home-needs-from">
      <span className="project-dot" style={{ background: projectColour(entry.projectId) }} aria-hidden />
      {projectName(entry.projectId)} · {entry.kind === "accept" ? t.requestFrom : entry.item.agentName}
    </span>
  );
  const viewChanges = (request: PendingRequest) => () =>
    onNavigate({
      kind: "changes",
      agentId: request.agentId,
      requestId: request.id,
      turnId: typeof request.params.turnId === "string" ? request.params.turnId : undefined,
      itemId: typeof request.params.itemId === "string" ? request.params.itemId : undefined,
    });
  // Nothing waits for the user: no section and no empty state, so the projects come first (R-70).
  if (shown.length === 0) return null;
  return (
    <section ref={section} className={`home-needs-you${collapsed ? " is-collapsed" : ""}`} aria-labelledby="home-needs-title">
      <h2 id="home-needs-title">
        <FoldButton collapsed={collapsed} onToggle={toggleFold} label={t.needsYou} controls="home-needs-you-body" />
        <Bell size={14} />
        {t.needsYou}
        <span className={`nav-count${items.length ? " attention" : ""}`}>{items.length}</span>
        {cards.length > 0 && <span className="home-needs-note">{t.needsAnswerHere}</span>}
      </h2>
      <div className="home-card-body" id="home-needs-you-body" hidden={collapsed}>
        {cards.length > 0 && (
          <div className="home-needs-cards">
            {cards.map((entry) =>
              entry.kind === "accept" ? (
                <div key={entry.key} className="home-needs-card" data-needs-you={entry.key} tabIndex={-1}>
                  {from(entry)}
                  <RequestAccept
                    item={entry.item}
                    data={data}
                    workspaceId={workspaceId}
                    readOnly={readOnly}
                    onOpen={(n, follow, words) => onOpenRequest?.(entry.projectId, n, follow, words)}
                    onChanged={onChanged}
                    onConfirm={(delivery) => setConfirmedHere((was) => new Map(was).set(entry.key, delivery))}
                    onRefused={(delivery) =>
                      setConfirmedHere((was) => {
                        if (!was.has(entry.key) || was.get(entry.key) !== delivery) return was;
                        const next = new Map(was);
                        next.delete(entry.key);
                        return next;
                      })
                    }
                  />
                </div>
              ) : entry.kind === "ask" ? (
                <div key={entry.key} className="home-needs-card" data-needs-you={entry.key} tabIndex={-1}>
                  {from(entry)}
                  <SectionCard
                    section={entry.section}
                    projectId={entry.projectId}
                    workspaceId={workspaceId}
                    agents={agentsOf(entry.projectId)}
                    readOnly={readOnly}
                    onSeen={seenOf(entry.projectId)}
                    onChanged={onChanged}
                  />
                </div>
              ) : (
                <div
                  key={entry.key}
                  className="home-needs-card home-approval"
                  id={requestDomId(entry.request.id)}
                  data-needs-you={entry.key}
                  tabIndex={-1}
                >
                  {from(entry)}
                  <PendingCard request={entry.request} refresh={onChanged} disabled={readOnly} onViewChanges={viewChanges(entry.request)} />
                </div>
              ),
            )}
          </div>
        )}
        {rows.length > 0 && (
          <ol className="home-needs-list">
            {rows.map(({ key, item }) => (
              <li key={key}>
                <Tip content={<TipText title={t.waitingSince(item.kind === "executor" ? [item.agentName, item.title, item.reason].filter(Boolean).join(" · ") : item.title, absolute(item.since, time))} />} size="wide">
                  <button
                    type="button"
                    className={`home-needs-item kind-${item.kind}`}
                    data-needs-you={key}
                    onClick={() => onJump(item)}
                  >
                    <NeedsIcon item={item} />
                    <span className="home-needs-text">
                      {/* An executor you dispatched (T-36 S3): what it waits for,
                          then its task; its name repeats its task's number. */}
                      <span className="home-needs-source">
                        {projectName(item.projectId)} · {item.kind === "executor" && item.state ? t.executorNeeds[item.state] : item.agentName}
                      </span>
                      <strong>{needsTitle(item)}</strong>
                      {/* Why (T-43 S4a): why its start failed, what blocks its task. */}
                      {item.kind === "executor" && item.reason && <span className="home-needs-reason">{item.reason}</span>}
                    </span>
                    <span className="home-needs-since">{relative(item.since, language)}</span>
                  </button>
                </Tip>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}

/** An item of Needs you by its kind, as Needs you and a project's glance draw it. */
export function NeedsIcon({ item, size = 14 }: { item: NeedsYouItem; size?: number }) {
  return item.kind === "approval" ? (
    <ShieldCheck size={size} />
  ) : item.kind === "question" ? (
    <MessagesSquare size={size} />
  ) : item.kind === "executor" ? (
    item.state === "delivering" ? <BadgeCheck size={size} /> : item.state === "failed" ? <CircleAlert size={size} /> : <OctagonPause size={size} />
  ) : item.kind === "request" ? (
    <ClipboardCheck size={size} />
  ) : (
    <MessageCircleQuestionMark size={size} />
  );
}

/**
 * What an item of Needs you is about: an executor you dispatched (T-36 S3) by its task, a request waiting for acceptance
 * (YN-241) by its number, as its block names it, else its title.
 */
export const needsTitle = (item: NeedsYouItem) =>
  item.kind === "executor" && item.taskId
    ? `${item.taskId} · ${item.title}`
    : item.kind === "request" && item.n !== undefined
      ? `R-${item.n} · ${item.title}`
      : item.title;
