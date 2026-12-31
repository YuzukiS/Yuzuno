import { DataAsOf } from "./DataAsOf";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Activity, ChevronRight, CornerDownRight, Files } from "lucide-react";
import { strings, useLanguage } from "../i18n";
import { Tip, TipText } from "../Tip";
import { useTimeDisplay } from "../time-preferences";
import { absolute, relative } from "./format";
import { useReportOpen } from "./report/report-open";
import type { Agent } from "../types";
import { CardFileChip } from "./SummaryCard";
import type { Section } from "./types";
import { cardContent, type CardFile } from "./card-preview";
import { NoteText } from "./NoteText";
import type { Deliverable, ProjectRequest } from "./project-talk-api";
import {
  reportOpens, sameWords, withoutTask, type BlockFollowUp, type DeliveryItem, type FollowUpItem, type FollowUpNote, type LookDelivery, type RequestBlock,
  type StaleFact,
} from "./request-blocks";
import { ProjectWord, progressText, useFollowUpName } from "./RequestProgress";
import { hasDetail } from "./request-blocks";
import { DeliveredDetail, ReplyDetail, replyDetailText } from "./ReplyDetail";

/**
 * A request's first look (YN-237 ②; R-55, design A "正文直出"; R-87 §3.2), in English and Simplified Chinese: its newest
 * follow-up and the project's reply to it, what goes on now and who wrote it, what needs the user, and its newest
 * delivery, who delivered it and what. A status's or a report's lead is written into the request as it is, with one
 * step to the whole of it; the words are Core's facts or the author's own. "Replied" and "Delivered" are said apart, as
 * the user asked: a reply is not the work done, and a promise in a status is followed by Core's fact that nothing is
 * delivered yet, never rewritten.
 */
export const lookText = strings(
  {
    now: "Work progress",
    projectReply: "Project reply",
    previews: "Previews",
    earlierPreviews: "Earlier previews",
    attachments: "Your uploads",
    original: "Original request",
    allItems: (n: number) => `All ${n}`,
    inputs: (message: string, n: number) => `${message} (${n})`,
    asOf: (time: string) => `as of ${time}`,
    later: (facts: string) => `since then ${facts}`,
    beforeFollow: "Written before your follow-up",
    notYet: "Not delivered yet",
    notYetTip: "Its task has reported no result yet",
    openStatus: (title: string) => `Open the status “${title}”`,
    taskLine: (task: string, who: string | null, state: string) => `${task}${who ? ` ${who}` : ""} · ${state}`,
    /** No record says who wrote what goes on now (R-87 §3.2 rule 3): never its owner or who answers for it now. */
    unknownWriter: (task: string, state: string) => `Task progress · ${task} · ${state}`,
    alsoGoing: (n: number) => `${n} more in progress`,
    taskState: { todo: "not started", doing: "in progress", blocked: "blocked", review: "in review", done: "done", cancelled: "cancelled",
      archived: "archived" } as Record<string, string>,
    needs: "Needs you",
    answered: "Answered",
    more: (n: number) => ` (+${n} more)`,
    elsewhere: (n: number) => `under R-${n}`,
    decide: "Decide",
    decideLabel: (title: string) => `Decide: ${title}`,
    /** A report's check (R-107): looked at, never decided. */
    check: "Check",
    checkLabel: (title: string) => `Check: ${title}`,
    /** R-87 §3.2 rule 4: what the newest result delivered, after the newest follow-up (or with none), else before it. */
    delivered: "Delivered",
    deliveredBefore: "Delivered before",
    deliveredBy: (who: string) => who,
    kind: { report: "Report", pr: "PR", release: "Release", answer: "Short answer" } as Record<Deliverable["kind"], string>,
    version: (n: number) => `version ${n}`,
    before: "Delivered before your follow-up",
    fresh: "New",
    sameAsReply: "Same as the project's reply",
    whole: "Full text",
    preview: "Open preview",
    wholeLabel: (title: string) => `Open the full text of “${title}”`,
    follow: (m: number) => `Follow-up #${m}`,
    state: { answered: "Replied", waiting: "Waiting for the project's reply", unsent: "Not confirmed delivered" } as Record<FollowUpItem["state"], string>,
    repliesTo: (m: number) => `Replies to #${m}`,
    showMore: "More",
    showLess: "Less",
    failed: "Not delivered",
    undelivered: "Not delivered yet",
    /** Replied, and nothing delivered since the follow-up (R-61): what came before it is taken back. */
    redo: "Nothing new delivered yet",
    project1: "Project",
    /** The newest follow-up took images (R-87 §3.1 rule 7): the conversation opens at it. */
    figures: (n: number) => (n === 1 ? "1 image ↓" : `${n} images ↓`),
    figuresLabel: (n: number, m: number) => `Show the ${n === 1 ? "image" : `${n} images`} of follow-up #${m} in the conversation`,
    related: "Related",
    openedFrom: (n: number) => `Opened from a proposal in R-${n}`,
    openedHere: (n: number) => `R-${n}, opened from a proposal here`,
    splitFrom: (n: number, m: number) => `Opened from follow-up #${m} of R-${n}`,
    splitHere: (m: number, n: number) => `Follow-up #${m}, opened as R-${n}`,
    showRequest: (n: number) => `Show R-${n}`,
    /** A task it only joined (YN-249): its whole progress is under the request it is shown under. */
    source: "Progress",
    joined: (task: string, title: string, home: number) => `Joined ${task} “${title}” · its whole progress is under R-${home}`,
    showSource: (task: string, home: number) => `Show R-${home}, where ${task}'s progress is`,
  },
  {
    now: "工作进展",
    projectReply: "项目回复",
    previews: "预览",
    earlierPreviews: "早前预览",
    attachments: "你提供的附件",
    original: "原请求",
    allItems: (n) => `全部 ${n}`,
    inputs: (message, n) => `${message}（${n}）`,
    asOf: (time) => `截至 ${time}`,
    later: (facts) => `之后${facts}`,
    beforeFollow: "写于你追问之前",
    notYet: "未交付",
    notYetTip: "这项任务还没有交结果",
    openStatus: (title) => `打开状态「${title}」`,
    taskLine: (task, who, state) => `${task}${who ? ` ${who}` : ""} · ${state}`,
    unknownWriter: (task, state) => `任务进展 · ${task} · ${state}`,
    alsoGoing: (n) => `另 ${n} 项进行中`,
    taskState: { todo: "未开始", doing: "进行中", blocked: "受阻", review: "待审", done: "已完成", cancelled: "已取消", archived: "已归档" },
    needs: "需要你",
    answered: "已回答",
    more: (n) => `（另 ${n} 项）`,
    elsewhere: (n) => `在 R-${n} 下`,
    decide: "去决定",
    decideLabel: (title) => `去决定：${title}`,
    check: "去检查",
    checkLabel: (title) => `去检查：${title}`,
    delivered: "交付",
    deliveredBefore: "上次交付",
    deliveredBy: (who) => who,
    kind: { report: "报告", pr: "PR", release: "发布", answer: "短答" },
    version: (n) => `第 ${n} 版`,
    before: "追问前已交",
    fresh: "新",
    sameAsReply: "短答同项目回复",
    whole: "全文",
    preview: "打开预览",
    wholeLabel: (title) => `打开「${title}」全文`,
    follow: (m) => `追问 #${m}`,
    state: { answered: "已回复", waiting: "等项目回复", unsent: "没确认送达" },
    repliesTo: (m) => `回复 #${m}`,
    showMore: "展开",
    showLess: "收起",
    failed: "送达失败",
    undelivered: "未交付",
    redo: "还没有新交付",
    project1: "项目",
    figures: (n) => `附图 ${n} ↓`,
    figuresLabel: (n, m) => `在对话里查看追问 #${m} 的 ${n} 张附图`,
    related: "相关",
    openedFrom: (n) => `从 R-${n} 的提议拆出`,
    openedHere: (n) => `R-${n} 从这里的提议拆出`,
    splitFrom: (n, m) => `从 R-${n} 的追问 #${m} 另开`,
    splitHere: (m, n) => `追问 #${m} 另开为 R-${n}`,
    showRequest: (n) => `查看 R-${n}`,
    source: "进度",
    joined: (task, title, home) => `并入 ${task}「${title}」· 整份进度在 R-${home} 下`,
    showSource: (task, home) => `查看 R-${home}，${task} 的进度在那里`,
  },
);

/** A time as the first look says it: how long ago, the exact time in its tip. */
function Ago({ at }: { at: string | null | undefined }) {
  const language = useLanguage();
  const time = useTimeDisplay();
  if (!at) return null;
  return (
    <Tip content={<TipText title={absolute(at, time)} />} describe={false}>
      <time dateTime={at}>{relative(at, language)}</time>
    </Tip>
  );
}

/** The later facts after the now line, as the summary's stale line says them (R-38 §2.5). */
function laterText(facts: readonly StaleFact[], p: ReturnType<typeof progressText>) {
  return facts.map((fact) => {
    switch (fact.kind) {
      case "merged":
        return p.fact.merged(fact.prs);
      case "result":
        return p.fact.result(fact.task);
      case "ended":
        return p.fact.ended(fact.task);
      case "followUp":
        return p.fact.followUp(fact.count);
    }
  }).join(p.factJoin);
}

/**
 * Words as the first look says them, cut to their lines (three, or `lines`); `expand`: once they are longer, More opens
 * them in place and Less cuts them again (R-87 §3.2 rule 2). Whether they are longer is measured where they are drawn.
 */
function Said({ children, lines, expand = false, whole = false }: { children: ReactNode; lines?: 1 | 2; expand?: boolean; whole?: boolean }) {
  const t = lookText(useLanguage());
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!expand || whole || !el || open) return;
    const measure = () => setOver(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expand, whole, open, children]);
  return (
    <>
      <span ref={ref} className="request-look-said" data-lines={lines} data-open={open || whole ? "" : undefined}>{children}</span>
      {expand && !whole && (over || open) && (
        <button type="button" className="talk-link request-look-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t.showLess : t.showMore}
        </button>
      )}
    </>
  );
}

/** One line of the first look: its label, what it says, its facts and its one step; `sub`, a quiet row under them. */
function Line({ kind, label, children, meta, action, dim, sub, expand, whole, below }: {
  kind: string; label: ReactNode; children: ReactNode; meta?: ReactNode; action?: ReactNode; dim?: boolean; sub?: ReactNode; expand?: boolean;
  /** Its words whole, never cut (a note with its whole answer under it, R-118). */
  whole?: boolean;
  /** Under its words at their whole width: a note's whole answer (R-118). */
  below?: ReactNode;
}) {
  return (
    <div className="request-look-line" data-look={kind} data-dim={dim ? "" : undefined}>
      <span className="request-look-label">{label}</span>
      <div className="request-look-text">
        <Said expand={expand} whole={whole}>{children}</Said>
        {meta && <span className="request-look-meta">{meta}</span>}
        {sub && <div className="request-look-sub">{sub}</div>}
        {below}
      </div>
      {action}
    </div>
  );
}

/** A line's one step: a quiet link with its arrow, named for what it opens. */
function Step({ label, aria, onClick, data }: { label: string; aria: string; onClick: (from: HTMLElement) => void; data: string }) {
  return (
    <button type="button" className="request-look-step" data-step={data} aria-label={aria} onClick={(event) => onClick(event.currentTarget)}>
      {label}
      <ChevronRight size={12} aria-hidden="true" />
    </button>
  );
}

/** Core's fact that nothing is delivered yet, after the author's own words (R-55 §4 rule 7). */
function NotYet() {
  const t = lookText(useLanguage());
  return (
    <Tip content={<TipText title={t.notYetTip} />}>
      <span className="request-look-tag" data-state="undelivered">{t.notYet}</span>
    </Tip>
  );
}

/**
 * The first look (YN-237 ②; R-55, design A; R-87 §3.2), shown folded and unfolded alike, its lines by what they are,
 * never by their times: its newest follow-up and what came of it; the project's reply to it, the newest note whose
 * replyTo names it, whole up to three lines, never folded and never moved by a delivery; what goes on now, the lead of
 * its newest status or its task's progress written into the request up to three lines, with when, its task once (its
 * key, who wrote it, its state) and, while its task has delivered nothing, Core's "not delivered yet"; once a delivery
 * came after it, the delivery in its place. What needs the user: an Ask simple enough to answer here (`askCard`) is the
 * Ask card itself, else its question and Decide. Its newest delivery: who delivered it and when, its short answer and
 * this round's report lead, each report, PR and release with when it was delivered and one step to it; then Confirm
 * done. With no task of its own, each task it joined, one step to the request whose block has its whole progress
 * (YN-249). `fact`: the block's own fact line, said as its now when no status or progress of its tasks says it
 * (FactLines), or null where another line says the same; `reply`: the front desk's newest note said with it while no
 * task wrote anything (R-43). `onDecide` lands on an open Ask, opening the block; `onElsewhere` shows the block of the
 * request a joined task's Ask is under; `onResult` opens a deliverable that is no report Home has (its own way).
 */
export function LookLines({
  block, projectId, agents, fact, reply = false, askCard = null, askAnswered = false, askMore = null, onDecide, onElsewhere, onResult, onShowBlock, onResend,
  resending = false, readOnly = false, acceptActions, onShowFollowUp, bar, track, deliveryState, next,
}: {
  block: RequestBlock;
  projectId: string;
  agents: Agent[];
  fact: ReactNode | null;
  bar: ReactNode;
  track: boolean;
  deliveryState: ReactNode;
  next: ReactNode;
  /** Says the front desk's newest note (`block.reply`) as the project's line. */
  reply?: boolean;
  /** The Ask answered here, drawn whole in its place (R-55 §4: a few options, no form). */
  askCard?: ReactNode | null;
  /** `askCard` is answered: its line says so, in whichever group its block now is (R-84 ①), not that it needs you. */
  askAnswered?: boolean;
  /** The open Asks of its own besides `askCard`: how many, and the first, which Decide lands on. */
  askMore?: { count: number; key: string; title: string; check?: true } | null;
  onDecide: (key: string) => void;
  /** Shows another request's block: one this was opened from, or one opened from it (YN-237 ④). */
  onShowBlock: (n: number) => void;
  onElsewhere: (home: number, key: string) => void;
  onResult: (item: Deliverable, from: HTMLElement) => void;
  onResend?: (m: number) => void;
  resending?: boolean;
  readOnly?: boolean;
  acceptActions?: ReactNode;
  /** Open the original request (null) or the follow-up that carried these attachments. */
  onShowFollowUp?: (m: number | null) => void;
}) {
  const language = useLanguage();
  const t = lookText(language);
  const p = progressText(language);
  const openReport = useReportOpen();
  const nameOf = useFollowUpName();
  const { now, later, ask, delivery, reply: answer, source } = block.look;
  const follow = block.follow;
  // Ordering follows the user's next action. Timestamps only describe the freshness of a status.
  const before = !!follow && now.kind !== "fact" && !!now.at && Date.parse(now.at) < Date.parse(follow.latest.at);
  const after = before ? later.filter((fact) => fact.kind !== "followUp") : later;
  const rows = [...block.tasks, ...block.joined];
  const row = now.kind !== "fact" ? rows.find((r) => r.task.id === now.task) : undefined;
  const others = row ? rows.filter((r) => r !== row && !r.task.archived && r.task.status !== "done" && r.task.status !== "cancelled").length : 0;
  // Who wrote it, as Core recorded it (R-87 §3.2 rule 3); none recorded, said so, never who answers for it now.
  const writer = now.kind !== "fact" && now.by ? withoutTask(now.by.name, now.task) : null;
  const accepting = block.action === "confirm";
  // What goes on now in the same words as what its task delivered is said once, by the delivery: while the user is to
  // accept it, and once it is done, the user's confirmation or Core's own closing alike (R-124: never told apart by
  // autoClosed, only by the words).
  const covered = (accepting || block.request.state === "done") && delivery && now.kind !== "fact" && now.task === delivery.task &&
    (sameWords(now.body, delivery.lead) || sameWords(now.body, delivery.answer?.text));
  const taskState = row ? t.taskState[row.task.archived ? "archived" : row.task.status] ?? row.task.status : "";
  const preview = now.kind === "status" ? now.section : row?.card?.kind === "status" && !row.card.history ? row.card : null;
  const showAge = now.kind !== "fact" && now.at && (Date.parse(now.at) !== block.last || (now.kind === "status" && now.stale));
  // The block's own fact line (its settled mark among it) stands where the now line does not.
  const factLine = fact ? (
    <div className="request-look-line" data-look="fact">
      <span className="request-look-label"><Activity size={14} aria-hidden="true" />{t.now}</span>
      <span className="request-look-text">{fact}</span>
    </div>
  ) : null;
  const headline = covered ? factLine : now.kind !== "fact" ? (
        <Line
          kind="now" expand
          label={<><Activity size={14} aria-hidden="true" />{t.now}</>}
          dim={now.kind === "status" && now.stale || after.length > 0}
          meta={
            <>
              {now.undelivered && !answer && <NotYet />}
              {before && <span className="request-look-before">{t.beforeFollow}</span>}
              {showAge && (now.kind === "status" ? <DataAsOf at={now.at} stale={now.stale} formatLabel={t.asOf} /> : <span>{t.asOf("")}<Ago at={now.at} /></span>)}
              {after.length > 0 && <span className="request-look-later">{t.later(laterText(after, p))}</span>}
            </>
          }
          sub={row && (
            <>
              <span className="request-look-task" data-writer={writer ? undefined : "unknown"}>
                {writer ? t.taskLine(row.task.id, writer, taskState) : t.unknownWriter(row.task.id, taskState)}
              </span>
              {others > 0 && <span>{t.alsoGoing(others)}</span>}
            </>
          )}
          action={now.kind === "status" && openReport ? (
            <Step label={t.whole} aria={t.openStatus(now.section.title)} data="status" onClick={(from) => openReport(projectId, now.section, from)} />
          ) : undefined}
        >
          {now.body}
        </Line>
      ) : factLine;
  const hasWork = !!bar || !!deliveryState || !!next;
  const inputs = onShowFollowUp ? [block.request, ...block.request.replies].flatMap((message) => {
    const count = (message.images?.length ?? 0) + (message.files?.length ?? 0);
    return count ? [{ m: message === block.request ? null : message.n, count }] : [];
  }) : [];
  const files = preview?.attachments?.length ? previewFiles(preview) : [];
  const hasExchange = follow || (reply && block.reply) || delivery || files.length > 0 || inputs.length > 0;
  return (
    <div className="request-look" data-accepting={accepting ? "" : undefined}>
      {hasWork ? (
        <div className="request-block-now" data-track={track ? "" : undefined}>
          <div className="request-headline">
            {headline}
            {next}
            {deliveryState}
          </div>
          {bar}
        </div>
      ) : headline}
      {source.map((joined) => (
        <Line
          key={joined.task}
          kind="source"
          label={t.source}
          action={<Step label={t.showRequest(joined.home)} aria={t.showSource(joined.task, joined.home)} data="source"
            onClick={() => onShowBlock(joined.home)} />}
        >
          {t.joined(joined.task, joined.title, joined.home)}
        </Line>
      ))}
      {askCard ? (
        <div className="request-look-line" data-look="ask" data-inline="">
          <span className="request-look-label">{askAnswered ? t.answered : t.needs}</span>
          <div className="request-look-card">{askCard}</div>
        </div>
      ) : null}
      {ask && (!askCard || ask.home !== null) && (
        <Line
          kind="ask"
          label={t.needs}
          meta={ask.home !== null ? t.elsewhere(ask.home) : undefined}
          action={<Step label={ask.check ? t.check : t.decide} aria={ask.check ? t.checkLabel(ask.title) : t.decideLabel(ask.title)} data={ask.check ? "check" : "decide"}
            onClick={() => (ask.home === null ? onDecide(ask.key) : onElsewhere(ask.home, ask.key))} />}
        >
          {ask.title}
          {ask.count > 1 ? t.more(ask.count - 1) : ""}
        </Line>
      )}
      {askCard && askMore && (
        <Line kind="ask" label="" action={<Step label={askMore.check ? t.check : t.decide} aria={askMore.check ? t.checkLabel(askMore.title) : t.decideLabel(askMore.title)}
          data={askMore.check ? "check" : "decide"} onClick={() => onDecide(askMore.key)} />}>
          {askMore.title}
          {askMore.count > 1 ? t.more(askMore.count - 1) : ""}
        </Line>
      )}
      {hasExchange ? (
        <div className="request-exchange">
          {follow && (
            <FollowLine key={follow.latest.n} follow={follow} block={block} onResend={onResend} resending={resending} readOnly={readOnly}
              onShowFollowUp={onShowFollowUp} />
          )}
          {follow && answer && <ReplyLine note={answer} m={follow.latest.n} block={block} onDecide={onDecide} />}
          {reply && block.reply && (
            <Line kind="reply" label={<ProjectWord tip={p.follow.deskTip(nameOf(block.reply.by))}>{t.project1}</ProjectWord>} meta={<Ago at={block.reply.at} />}
              whole={hasDetail(block.reply.note.detail)}
              below={hasDetail(block.reply.note.detail) && (
                <ReplyDetail key={`${block.request.id}:${block.reply.note.n}`} request={block.request} note={block.reply.note} place="look"
                  asks={block.asks} onDecide={onDecide} />
              )}>
              {block.reply.text}
            </Line>
          )}
          <RequestOutputs key={JSON.stringify([delivery?.task, delivery?.at, preview?.id, preview?.version, follow?.latest.n])}
            delivery={delivery} projectId={projectId} onResult={onResult} agents={agents} preview={preview} files={files}
            inputs={inputs} onShowFollowUp={onShowFollowUp} follow={follow} request={block.request} />
          {acceptActions}
        </div>
      ) : acceptActions}
      <RelatedLine block={block} onShowBlock={onShowBlock} />
    </div>
  );
}

/**
 * The project's reply to the newest follow-up (R-87 §3.2 rule 2): the newest note whose replyTo names it, right under
 * it, in its words up to three lines with More in place; who wrote it and which follow-up it replies to, in the tip of
 * "the project". While the work goes on, Core's "not delivered yet"; replied with nothing delivered since (R-61), that
 * nothing new is delivered yet.
 */
function ReplyLine({ note, m, block, onDecide }: { note: FollowUpNote; m: number; block: RequestBlock; onDecide: (key: string) => void }) {
  const language = useLanguage();
  const t = lookText(language);
  const p = progressText(language);
  const d = replyDetailText(language);
  const nameOf = useFollowUpName();
  // With its whole answer (R-118, design v3 §6.4): its words whole, the answer under them, and the other follow-ups it
  // replies to said beside it. Without one, as before (R-87 §3.2 rule 2).
  const detail = hasDetail(note.detail);
  const others = detail ? (note.replyTo ?? []).filter((one) => one !== m) : [];
  // Followed up and replied, nothing delivered since (R-61): said as such, not as settled.
  const redo = block.state === "followUp";
  const settled = block.group === "done" || block.request.state === "done" || block.state === "accept";
  return (
    <Line
      kind="project"
      label={<ProjectWord tip={`${p.follow.deskTip(nameOf(note.by))} · ${t.repliesTo(m)}`}><CornerDownRight size={14} aria-hidden="true" />{t.projectReply}</ProjectWord>}
      meta={
        <>
          <Ago at={note.at} />
          {others.length > 0 && <span className="request-look-also">{d.alsoReplies(others)}</span>}
          {!settled && <span className="request-look-tag" data-state={redo ? "redo" : "undelivered"}>{redo ? t.redo : t.undelivered}</span>}
        </>
      }
      expand
      whole={detail}
      below={detail && <ReplyDetail key={`${block.request.id}:${note.n}`} request={block.request} note={note} place="look" asks={block.asks} onDecide={onDecide} />}
    >
      <NoteText text={note.note} own={block.request.n} />
    </Line>
  );
}

/** Only files the status actually shows, including its main figure. */
function previewFiles(section: Section): CardFile[] {
  const { figure, files } = cardContent(section);
  if (figure?.kind !== "image" && figure?.kind !== "page") return files;
  return [{ kind: figure.kind, name: figure.name, kept: figure.kind === "page" || figure.kept }, ...files];
}

/** What a panel shows before All items: four at most, of which CSS shows two but on a card with room (R-133). */
const SHOWN_ITEMS = 4;

/** One independent panel per request. A working preview never replaces a delivery or counts as one. */
function RequestOutputs({ projectId, agents, preview, files, delivery, onResult, inputs, onShowFollowUp, follow, request }: {
  request: ProjectRequest;
  projectId: string;
  agents: Agent[];
  preview: Section | null;
  files: CardFile[];
  delivery: LookDelivery | null;
  onResult: (item: Deliverable, from: HTMLElement) => void;
  inputs: { m: number | null; count: number }[];
  onShowFollowUp?: (m: number | null) => void;
  follow: BlockFollowUp | null;
}) {
  const t = lookText(useLanguage());
  const openReport = useReportOpen();
  const [all, setAll] = useState(false);
  const count = files.length + (delivery?.items.length ?? 0) + Number(!!delivery?.answer);
  if (!count && !inputs.length) return null;
  const previous = preview && follow && Date.parse(preview.updatedAt) <= Date.parse(follow.latest.at);
  const previewLabel = previous ? t.earlierPreviews : t.previews;
  const deliveryLabel = delivery?.round === "before" ? t.deliveredBefore : t.delivered;
  const previewFirst = files.length > 0 && (!delivery || (delivery.round === "before" && !previous));
  const label = previewFirst ? previewLabel : delivery ? deliveryLabel : t.attachments;
  const uploads = inputs.reduce((n, input) => n + input.count, 0);
  return (
    <div className={delivery ? "request-look-line request-output" : "request-output"} data-look={delivery ? "delivery" : undefined}
      data-round={delivery?.round} data-previews={files.length || undefined} data-expanded={all || undefined}>
      <span className="request-look-label"><Files size={15} aria-hidden="true" />{label}</span>
      <button type="button" className="talk-link request-output-toggle" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? t.showLess : t.allItems(count || uploads)}<ChevronRight size={13} aria-hidden="true" />
      </button>
      {preview && files.length > 0 && (previewFirst || all) && (
        <div className="request-preview-files">
          {!previewFirst && <strong>{previewLabel}</strong>}
          {/* Up to four, of which a card's side shows four only where it has the room (R-133, request-blocks.css), two
              otherwise, as before. */}
          {files.slice(0, all ? files.length : SHOWN_ITEMS).map((file) => (
            <CardFileChip thumbnail key={file.name} projectId={projectId} section={preview} file={file} agents={agents}
              onReport={openReport ? (from) => openReport(projectId, preview, from) : null} />
          ))}
        </div>
      )}
      {delivery && (!previewFirst || all) && (
        <>
          {previewFirst && <strong>{deliveryLabel}</strong>}
          <DeliveryItems delivery={delivery} projectId={projectId} onResult={onResult} all={all} request={request} />
          <span className="request-look-meta request-look-by">
            <span>{delivery.by ? t.deliveredBy(delivery.by.name) : delivery.task}</span>
            <span aria-hidden="true"> · </span>
            <Ago at={delivery.at} />
          </span>
        </>
      )}
      {all && uploads > 0 && (
        <div className="request-output-input">
          {count > 0 && <strong>{t.attachments}</strong>}
          {inputs.map(({ m, count }) => (
            <button className="talk-link" type="button" key={m ?? "request"} onClick={() => onShowFollowUp?.(m)}>
              {t.inputs(m === null ? t.original : t.follow(m), count)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Keep each title, version, delivery round and its own action together, including older report versions. */
function DeliveryItems({ delivery, projectId, onResult, all, request }: {
  delivery: LookDelivery; projectId: string; onResult: (item: Deliverable, from: HTMLElement) => void; all: boolean; request: ProjectRequest;
}) {
  const t = lookText(useLanguage());
  const openReport = useReportOpen();
  const { answer, round } = delivery;
  const fresh = round === "this";
  const named = (title: string | null) => (title ? <span className="request-look-item-title">{title}</span> : null);
  const step = (one: DeliveryItem) => {
    const { item, section, title } = one;
    if (section && openReport && (!item || item.kind === "report")) {
      const preview = cardContent(section).figure?.kind === "page";
      return <Step label={preview ? t.preview : t.whole} aria={preview ? `${t.preview} · ${section.title}` : t.wholeLabel(section.title)} data="report"
        onClick={(from) => openReport(projectId, section, from)} />;
    }
    if (!item || item.kind === "answer" || (item.kind === "report" && reportOpens(item) === null) || (item.kind !== "report" && !item.url)) return null;
    return <Step label={t.whole} aria={t.wholeLabel(title)} data="deliverable" onClick={(from) => onResult(item, from)} />;
  };
  return (
    <ul className="request-look-items">
      {answer && (
        <li className="request-look-item" data-item="answer" data-same={fresh && answer.same ? "" : undefined}>
          <span className="request-look-kind">{t.kind.answer}</span>
          <div className="request-look-item-body">
            {(fresh || all) && !(fresh && answer.same) ? (
              <Said lines={2}>{answer.title && <>{named(answer.title)} </>}{answer.text}</Said>
            ) : fresh && answer.same && !answer.title ? null : (
              // The same words as the project's reply, above it, are not said again (R-124): only its title, if any.
              <span className="request-look-said" data-lines={1}>{answer.title ?? answer.text}</span>
            )}
            {fresh && answer.same && <span className="request-look-tag" data-state="same">{t.sameAsReply}</span>}
          </div>
          {/* Its whole answer, in place, in every round it is shown (R-134); one the reply above shows is not said again. */}
          <DeliveredDetail key={delivery.id} request={request} detail={answer.detail} id={delivery.id} place="look"
            by={delivery.by?.name ?? delivery.task} at={delivery.at} />
        </li>
      )}
      {delivery.items.map((one, index) => {
        const kind = one.item?.kind ?? "report";
        const lead = fresh && one.section && one.before !== true && index === delivery.items.findIndex((other) => other.section && other.before !== true)
          ? delivery.lead : null;
        return (
          <li key={index} className="request-look-item" data-item={kind} hidden={!all && index + Number(!!answer) >= SHOWN_ITEMS}>
            <span className="request-look-kind">{t.kind[kind]}</span>
            <div className="request-look-item-body">
              {/* A PR's number before its title, never cut with it (R-126 P-03); the title whole in its tip while it is cut. */}
              {one.item?.kind === "pr" && <span className="request-look-number">#{one.item.number}</span>}
              <Tip content={one.title ? <TipText title={one.title} /> : null} cut describe={false}>
                <span className="request-look-said" data-lines={1}>
                  {named(one.title)}
                  {one.version !== null && <span className="request-look-version"> · {t.version(one.version)}</span>}
                  {one.item?.kind === "release" && <span className="request-look-version"> · {one.item.tag}</span>}
                </span>
              </Tip>
              {one.before !== null && (
                <span className="request-look-tag" data-state={one.before ? "before" : "new"}>{one.before ? t.before : t.fresh}</span>
              )}
            </div>
            {step(one)}
            {lead && <span className="request-look-lead"><Said lines={2}>{lead}</Said></span>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The requests a proposal or a follow-up links this one to (YN-237 ④, the design's "相关"; YN-248 ③): the one it was
 * opened from, and those opened from proposals or follow-ups here, each one step to its block. Nothing for a request
 * with none.
 */
export function RelatedLine({ block, onShowBlock }: { block: RequestBlock; onShowBlock: (n: number) => void }) {
  const t = lookText(useLanguage());
  const from = block.request.from ?? null;
  const opened = block.request.proposals ?? [];
  const splitFrom = block.request.splitFrom ?? null;
  const split = block.request.replies.flatMap((reply) => (reply.splitTo ? [reply.splitTo] : []));
  if (!from && !opened.length && !splitFrom && !split.length) return null;
  return (
    <div className="request-look-line" data-look="related">
      <span className="request-look-label">{t.related}</span>
      <span className="request-look-text">
        {from && (
          <button type="button" className="talk-link request-look-related" data-related={from.n} aria-label={t.showRequest(from.n)}
            onClick={() => onShowBlock(from.n)}>
            {t.openedFrom(from.n)}
          </button>
        )}
        {opened.map((link) => (
          <button key={link.n} type="button" className="talk-link request-look-related" data-related={link.n} aria-label={t.showRequest(link.n)}
            onClick={() => onShowBlock(link.n)}>
            {t.openedHere(link.n)}
          </button>
        ))}
        {splitFrom && (
          <button type="button" className="talk-link request-look-related" data-related={splitFrom.n} data-split="from"
            aria-label={t.showRequest(splitFrom.n)} onClick={() => onShowBlock(splitFrom.n)}>
            {t.splitFrom(splitFrom.n, splitFrom.followUp)}
          </button>
        )}
        {split.map((link) => (
          <button key={`split-${link.n}`} type="button" className="talk-link request-look-related" data-related={link.n} data-split="to"
            aria-label={t.showRequest(link.n)} onClick={() => onShowBlock(link.n)}>
            {t.splitHere(link.followUp, link.n)}
          </button>
        ))}
      </span>
    </div>
  );
}

/**
 * The newest follow-up's line (YN-237 ②; R-87 §3.2 rule 1): its number, the user's words and when, then what came of it:
 * replied (a note whose replyTo names it, said on the next line), waiting for the project's reply, or not delivered,
 * with Send again; with the images it took, one step to them in the conversation (R-87 §3.1 rule 7). A note naming no
 * follow-up replies to none, whenever it came.
 */
function FollowLine({ follow, block, onResend, resending, readOnly, onShowFollowUp }: {
  follow: BlockFollowUp; block: RequestBlock; onResend?: (m: number) => void; resending: boolean; readOnly: boolean;
  onShowFollowUp?: (m: number) => void;
}) {
  const language = useLanguage();
  const t = lookText(language);
  const p = progressText(language);
  const { latest } = follow;
  // Its own images only, as Core keeps them with it; the request's own are under its words in the conversation.
  const figures = block.request.replies.find((reply) => reply.n === latest.n)?.images?.length ?? 0;
  const state = latest.state === "unsent" && latest.failed ? t.failed : t.state[latest.state];
  return (
    <Line
      kind="follow"
      label={t.follow(latest.n)}
      meta={
        <>
          <Ago at={latest.at} />
          <span className="request-look-tag" data-state={latest.state}>{state}</span>
          {latest.state === "unsent" && onResend && !readOnly && (
            <button type="button" className="talk-link" disabled={resending} onClick={() => onResend(latest.n)}>
              {p.follow.resend}
            </button>
          )}
          {figures > 0 && onShowFollowUp && (
            <button type="button" className="talk-link request-look-figures" data-figures={figures} aria-label={t.figuresLabel(figures, latest.n)}
              onClick={() => onShowFollowUp(latest.n)}>
              {t.figures(figures)}
            </button>
          )}
        </>
      }
    >
      {latest.text}
    </Line>
  );
}
