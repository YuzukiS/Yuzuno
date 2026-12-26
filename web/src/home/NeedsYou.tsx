import { Fragment, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { useDetailsFolds } from "./disclosure";
import { RequestAccept } from "./RequestAccept";
import { SectionCard } from "./SectionCard";
import type { HomeData, NeedsYouItem, Section } from "./types";
import { FoldButton, useCardFold } from "./card-fold";
import { homeText } from "./home-text";
import { markCounts, needsEntries, type NeedsEntry } from "./needs-entries";
import { decidedReport } from "./request-blocks";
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

/** One thing drawn in Needs you: an Ask's card (a report with its check, or with the decisions on it, R-107), an
 * approval, a request to accept, or a row. `also`: the keys of the other items it holds (decisions on one report). */
type Shown =
  | {
      kind: "ask"; key: string; item: NeedsYouItem; projectId: string; section: Section; decisions: Section[]; also: string[];
      /** A decision drawn apart from its report, which is its team's (R-107): that report, read for its version only. */
      apart?: Section;
    }
  | { kind: "approval"; key: string; item: NeedsYouItem; projectId: string; request: PendingRequest & { agentName: string } }
  | { kind: "accept"; key: string; item: NeedsYouItem; projectId: string }
  | { kind: "row"; key: string; item: NeedsYouItem };

/** Whether an element of Needs you holds the item `key` (R-107: a card may hold several decisions on one report). */
export const holdsNeed = (element: HTMLElement, key: string) =>
  element.dataset.needsYou === key || (element.dataset.needsAlso ?? "").split(" ").includes(key);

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
  // An Ask, or a report asking for a check of its version (R-107), whose key the item names.
  const askOf = (item: NeedsYouItem) =>
    item.kind === "ask" && item.sectionKey
      ? panelOf(item.projectId)?.brief.sections.find((s) => s.key === item.sectionKey && (s.kind === "ask" || !!s.ask?.check))
      : undefined;
  // The report a decision is on (R-107), live on Home: the decision is drawn in its card, after what it rests on.
  const reportOf = (item: NeedsYouItem, section: Section) => decidedReport(panelOf(item.projectId)?.brief.sections ?? [], section);
  // One Home keeps among its team's cards, which it draws nowhere here: the decision stands apart, the report's version
  // said on it and sent with its reply.
  const apartOf = (item: NeedsYouItem, section: Section) => decidedReport(panelOf(item.projectId)?.brief.teamSections ?? [], section);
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
  // Grouped by request (R-107 §2.5): one entry for all one request asks of the user, in Core's order.
  const entries = needsEntries(order.map((key) => byKey.get(key) ?? before.items.get(key)!), needsYouKey);
  const shownOf = (entry: NeedsEntry): Shown[] => {
    const out: Shown[] = [];
    for (const item of entry.items) {
      const key = needsYouKey(item);
      const section = askOf(item);
      if (section && item.projectId) {
        const report = reportOf(item, section);
        // Decisions on one report are drawn once, in its card, where the first of them stands.
        const held = report && out.find((one): one is Extract<Shown, { kind: "ask" }> => one.kind === "ask" && one.section === report);
        if (held) {
          held.decisions.push(section);
          held.also.push(key);
        } else if (report) out.push({ kind: "ask", key, item, projectId: item.projectId, section: report, decisions: [section], also: [] });
        else out.push({ kind: "ask", key, item, projectId: item.projectId, section, decisions: [], also: [], apart: apartOf(item, section) });
        continue;
      }
      const request = item.kind === "approval" ? panelOf(item.projectId)?.pending.find((r) => r.id === item.requestId) : undefined;
      if (request && item.projectId) out.push({ kind: "approval", key, item, projectId: item.projectId, request });
      else if (item.kind === "request" && item.projectId && item.n !== undefined) out.push({ kind: "accept", key, item, projectId: item.projectId });
      else out.push({ kind: "row", key, item });
    }
    return out;
  };
  const grouped = entries.map((entry) => ({ entry, shown: shownOf(entry) }));
  const shown = grouped.flatMap((group) => group.shown);
  useLayoutEffect(() => {
    held.current = { visit: visitKey, order, items: new Map(order.map((key) => [key, byKey.get(key) ?? before.items.get(key)!])) };
  });
  const cards = grouped.filter((group) => group.shown.some((one) => one.kind !== "row"));
  const rows = shown.filter((entry): entry is Extract<Shown, { kind: "row" }> => entry.kind === "row");
  // Counted by entry (R-107 §2.5): one for each request, and one for each item that is no request's.
  const counted = needsEntries(items, needsYouKey).length;
  const marked = items.filter((item) => item.kind === "ask" || item.kind === "request");
  const marks = markCounts(marked);
  // What the marks leave out, said with them only while they show (R-126 H-02).
  const unmarked = marks.length > 1 ? items.length - marked.length : 0;
  const rule = t.needsRule(counted, items.length, unmarked);
  const leaving = order.filter((key) => !byKey.has(key) && (confirmedFor(key, before.items.get(key)) || answeredHere(key)));
  const section = useRef<HTMLElement>(null);
  // A request's other lines open and close as a fold (R-126 M-03).
  useDetailsFolds(section, "details.home-needs-more");
  useLeaveOut(leaving, {
    find: (key) => [...(section.current?.querySelectorAll<HTMLElement>(".home-needs-card, .home-needs-unit") ?? [])].find((card) => holdsNeed(card, key)) ?? null,
    // The last card goes with the section, which Home draws no more once nothing waits for the user (R-70).
    whole: () => (rows.length === 0 && shown.every((entry) => entry.kind === "row" || [entry.key, ...(entry.kind === "ask" ? entry.also : [])].every((key) => leaving.includes(key)))
      ? section.current : null),
    pick: (card) => (card.matches(".home-needs-card, .home-needs-unit") ? card : null),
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
  // Its project, the request it is part of (R-107), and who asked.
  const from = (entry: Exclude<Shown, { kind: "row" }>, group?: NeedsEntry) => (
    <span className="home-needs-from">
      <span className="project-dot" style={{ background: projectColour(entry.projectId) }} aria-hidden />
      {projectName(entry.projectId)}
      {group?.request != null && entry.kind !== "accept" && ` · ${requestName(group)}`} · {entry.kind === "accept" ? t.requestFrom : entry.item.agentName}
    </span>
  );
  const requestName = (group: NeedsEntry) => (group.title ? `R-${group.request} · ${group.title}` : `R-${group.request}`);
  // What one thing asks, said on its line in a request's entry: a check, a decision, an acceptance.
  const unitTitle = (one: Exclude<Shown, { kind: "row" }>) =>
    one.kind === "ask"
      ? one.decisions.length
        ? one.decisions.map((d) => d.ask?.question || d.title).join(t.listJoin)
        : one.section.ask?.check ? `${one.section.title} · ${t.checkAsk(one.section.version)}` : one.section.ask?.question || one.section.title
      : needsTitle(one.item);
  const unitMark = (one: Exclude<Shown, { kind: "row" }>) =>
    one.kind === "accept" ? "accept" : one.kind === "ask" && one.section.ask?.check ? "check" : "decide";
  const drawn = (one: Exclude<Shown, { kind: "row" }>) =>
    one.kind === "accept" ? (
      <RequestAccept
        item={one.item}
        data={data}
        workspaceId={workspaceId}
        readOnly={readOnly}
        onOpen={(n, follow, words) => onOpenRequest?.(one.projectId, n, follow, words)}
        onChanged={onChanged}
        onConfirm={(delivery) => setConfirmedHere((was) => new Map(was).set(one.key, delivery))}
        onRefused={(delivery) =>
          setConfirmedHere((was) => {
            if (!was.has(one.key) || was.get(one.key) !== delivery) return was;
            const next = new Map(was);
            next.delete(one.key);
            return next;
          })
        }
      />
    ) : one.kind === "ask" ? (
      <SectionCard
        section={one.section}
        decisions={one.decisions.length ? one.decisions : undefined}
        report={one.apart}
        projectId={one.projectId}
        workspaceId={workspaceId}
        agents={agentsOf(one.projectId)}
        readOnly={readOnly}
        onSeen={seenOf(one.projectId)}
        onChanged={onChanged}
      />
    ) : (
      <PendingCard request={one.request} refresh={onChanged} disabled={readOnly} onViewChanges={viewChanges(one.request)} />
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
    <section ref={section} className={`home-needs-you${collapsed ? " is-collapsed" : ""}`} aria-labelledby="home-needs-name">
      <h2 id="home-needs-title">
        <FoldButton collapsed={collapsed} onToggle={toggleFold} label={t.needsYou} controls="home-needs-you-body" />
        <Bell size={14} />
        <span id="home-needs-name">{t.needsYou}</span>
        {/* Each number with its unit (R-126 H-02): entries here, a request's asks as one; items in the marks. Read
            out, the count says how they are merged. */}
        <span className={`nav-count${items.length ? " attention" : ""}`} aria-hidden>{counted}</span>
        <span className="home-count-unit" aria-hidden>{t.needsUnit(counted)}</span>
        <span className="sr-only">{t.needsCountName(counted, items.length, unmarked)}</span>
        {/* Each kind of thing asked, counted (R-107 §2.5): not a filter. */}
        {marks.length > 1 && (
          <span className="home-needs-marks">
            {marks.map(([mark, n]) => (
              <span key={mark} className={`home-mark is-${mark}`}>{t.needsMarks[mark]} {t.needsMarkCount(n)}</span>
            ))}
          </span>
        )}
        {cards.length > 0 && <span className="home-needs-note">{t.needsAnswerHere}</span>}
      </h2>
      {rule && !collapsed && <p className="home-needs-rule" aria-hidden>{rule}</p>}
      <div className="home-card-body" id="home-needs-you-body" hidden={collapsed}>
        {cards.length > 0 && (
          <div className="home-needs-cards">
            {cards.map(({ entry, shown: parts }) => {
              const own = parts.filter((one): one is Exclude<Shown, { kind: "row" }> => one.kind !== "row");
              const [first, ...rest] = own;
              // One request's entry (R-107 §2.5): its name and what it asks, counted; the first thing whole, answered
              // there, the others a line each that opens in place.
              if (entry.request != null && own.length > 1)
                return (
                  <div key={entry.key} className="home-needs-card home-needs-group" data-needs-request={entry.key} tabIndex={-1}>
                    <span className="home-needs-from">
                      <span className="project-dot" style={{ background: projectColour(entry.projectId ?? "") }} aria-hidden />
                      {projectName(entry.projectId)}
                    </span>
                    <p className="home-needs-group-head">
                      <strong>{requestName(entry)}</strong>
                      <span className="home-needs-marks">
                        {markCounts(entry.items).map(([mark, n]) => (
                          <span key={mark} className={`home-mark is-${mark}`}>{t.needsMarks[mark]} {t.needsMarkCount(n)}</span>
                        ))}
                      </span>
                    </p>
                    <div className="home-needs-unit" data-needs-you={first.key} data-needs-also={first.kind === "ask" ? first.also.join(" ") || undefined : undefined}>
                      {drawn(first)}
                    </div>
                    {rest.map((one) => (
                      <details key={one.key} className="home-needs-unit home-needs-more" data-needs-you={one.key}
                        data-needs-also={one.kind === "ask" ? one.also.join(" ") || undefined : undefined}>
                        <summary>
                          <span className={`home-mark is-${unitMark(one)}`}>{t.needsMarks[unitMark(one)]}</span>
                          <span className="home-needs-more-title">{unitTitle(one)}</span>
                        </summary>
                        {drawn(one)}
                      </details>
                    ))}
                  </div>
                );
              // Keyed by entry: an entry leaving never draws the cards after it anew, so the focus handed on stays.
              return (
                <Fragment key={entry.key}>
                  {own.map((one) => (
                <div
                  key={one.key}
                  className={`home-needs-card${one.kind === "approval" ? " home-approval" : ""}`}
                  id={one.kind === "approval" ? requestDomId(one.request.id) : undefined}
                  data-needs-you={one.key}
                  data-needs-also={one.kind === "ask" ? one.also.join(" ") || undefined : undefined}
                  tabIndex={-1}
                >
                  {from(one, entry)}
                  {drawn(one)}
                </div>
                  ))}
                </Fragment>
              );
            })}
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
