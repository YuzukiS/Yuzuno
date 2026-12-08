import { DataAsOf } from "./DataAsOf";
import { useContext, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { strings, useLanguage } from "../i18n";
import { Tip, TipText } from "../Tip";
import { useTimeDisplay } from "../time-preferences";
import { absolute, relative } from "./format";
import { useReportOpen } from "./report/report-open";
import { cardContent } from "./card-preview";
import { CardAgents } from "./card-responsible";
import { NoteText } from "./NoteText";
import { reportOpens, withoutTask, type BlockFollowUp, type FollowUpItem, type LookResult, type RequestBlock, type StaleFact } from "./request-blocks";
import { ProjectWord, progressText, useFollowUpName } from "./RequestProgress";

/**
 * A request's first look (YN-237 ②; R-55, design A "正文直出"), in English and Simplified Chinese: what goes on now and
 * since when, what needs the user, its newest result, and its newest follow-up with what came of it. A status's or a
 * report's lead is written into the request as it is, up to three lines, with one step to the whole of it; the words
 * are Core's facts or the author's own. "Replied" and "Delivered" are said apart, as the user asked: a reply is not the
 * work done, and a promise in a status is followed by Core's fact that nothing is delivered yet, never rewritten.
 */
export const lookText = strings(
  {
    now: "Now",
    asOf: (time: string) => `as of ${time}`,
    later: (facts: string) => `since then ${facts}`,
    beforeFollow: "Written before your follow-up",
    notYet: "Not delivered yet",
    notYetTip: "Its task has reported no result yet",
    openStatus: (title: string) => `Open the status “${title}”`,
    taskLine: (task: string, who: string | null, state: string) => `${task}${who ? ` ${who}` : ""} · ${state}`,
    alsoGoing: (n: number) => `${n} more in progress`,
    taskState: { todo: "not started", doing: "in progress", blocked: "blocked", review: "in review", done: "done", cancelled: "cancelled",
      archived: "archived" } as Record<string, string>,
    needs: "Needs you",
    more: (n: number) => ` (+${n} more)`,
    elsewhere: (n: number) => `under R-${n}`,
    decide: "Decide",
    decideLabel: (title: string) => `Decide: ${title}`,
    result: "Result",
    previousResult: "Previous result",
    whole: "Full text",
    preview: "Open preview",
    wholeLabel: (title: string) => `Open the full text of “${title}”`,
    follow: (m: number) => `Follow-up #${m}`,
    project: { answered: "Project reply", later: "The project's later note" },
    state: { answered: "Replied", later: "Later note", waiting: "Waiting for the project's reply", unsent: "Not confirmed delivered" } as Record<
      FollowUpItem["state"], string>,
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
    now: "现在",
    asOf: (time) => `截至 ${time}`,
    later: (facts) => `之后${facts}`,
    beforeFollow: "写于你追问之前",
    notYet: "未交付",
    notYetTip: "这项任务还没有交结果",
    openStatus: (title) => `打开状态「${title}」`,
    taskLine: (task, who, state) => `${task}${who ? ` ${who}` : ""} · ${state}`,
    alsoGoing: (n) => `另 ${n} 项进行中`,
    taskState: { todo: "未开始", doing: "进行中", blocked: "受阻", review: "待审", done: "已完成", cancelled: "已取消", archived: "已归档" },
    needs: "需要你",
    more: (n) => `（另 ${n} 项）`,
    elsewhere: (n) => `在 R-${n} 下`,
    decide: "去决定",
    decideLabel: (title) => `去决定：${title}`,
    result: "结果",
    previousResult: "上次结果",
    whole: "全文",
    preview: "打开预览",
    wholeLabel: (title) => `打开「${title}」全文`,
    follow: (m) => `追问 #${m}`,
    project: { answered: "项目回复", later: "项目后续留言" },
    state: { answered: "已回复", later: "后续留言", waiting: "等项目回复", unsent: "没确认送达" },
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

/** One line of the first look: its label, what it says, its facts and its one step; `sub`, a quiet row under them. */
function Line({ kind, label, children, meta, action, dim, sub }: {
  kind: string; label: ReactNode; children: ReactNode; meta?: ReactNode; action?: ReactNode; dim?: boolean; sub?: ReactNode;
}) {
  return (
    <div className="request-look-line" data-look={kind} data-dim={dim ? "" : undefined}>
      <span className="request-look-label">{label}</span>
      <div className="request-look-text">
        <span className="request-look-said">{children}</span>
        {meta && <span className="request-look-meta">{meta}</span>}
        {sub && <div className="request-look-sub">{sub}</div>}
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
 * The first look (YN-237 ②; R-55, design A), shown folded and unfolded alike: what goes on now, the lead of its newest
 * status or its task's progress written into the request up to three lines, with when, its task once (its key, who
 * answers for it, its state) and, while its task has delivered nothing, Core's "not delivered yet"; once a result came
 * after it, the result in its place. What needs the user: an Ask simple enough to answer here (`askCard`) is the Ask
 * card itself, else its question and Decide. Its newest result, its lead up to three lines. Its newest follow-up and what
 * came of it, above what goes on now when that was written before it. With no task of its own, each task it joined,
 * one step to the request whose block has its whole progress (YN-249). `fact`: the block's own fact line, said as its
 * now when no status or progress of its tasks says it (FactLines), or null where another line says the same; `reply`:
 * the front desk's newest note said with it while no task wrote anything (R-43). `onDecide` lands on an open Ask,
 * opening the block; `onElsewhere` shows the block of the request a joined task's Ask is under; `onResult` opens a
 * result that is no report Home has (its deliverable's own way). The conversation has one way in, the block's foot
 * (R-55, design A §4 rule 3): no line links to it.
 */
export function LookLines({
  block, projectId, fact, reply = false, askCard = null, askMore = null, onDecide, onElsewhere, onResult, onShowBlock, onResend, resending = false,
  readOnly = false, acceptActions, onShowFollowUp,
}: {
  block: RequestBlock;
  projectId: string;
  fact: ReactNode | null;
  /** Says the front desk's newest note (`block.reply`) as the project's line. */
  reply?: boolean;
  /** The Ask answered here, drawn whole in its place (R-55 §4: a few options, no form). */
  askCard?: ReactNode | null;
  /** The open Asks of its own besides `askCard`: how many, and the first, which Decide lands on. */
  askMore?: { count: number; key: string; title: string } | null;
  onDecide: (key: string) => void;
  /** Shows another request's block: one this was opened from, or one opened from it (YN-237 ④). */
  onShowBlock: (n: number) => void;
  onElsewhere: (home: number, key: string) => void;
  onResult: (result: LookResult, from: HTMLElement) => void;
  onResend?: (m: number) => void;
  resending?: boolean;
  readOnly?: boolean;
  acceptActions?: ReactNode;
  /** Opens its conversation at follow-up `m`, for the images it took (R-87 §3.1 rule 7). */
  onShowFollowUp?: (m: number) => void;
}) {
  const language = useLanguage();
  const t = lookText(language);
  const p = progressText(language);
  const openReport = useReportOpen();
  const agents = useContext(CardAgents);
  const nameOf = useFollowUpName();
  const { now, later, ask, result, source } = block.look;
  const follow = block.follow;
  // Ordering follows the user's next action. Timestamps only describe the freshness of a status.
  const before = !!follow && now.kind !== "fact" && !!now.at && Date.parse(now.at) < Date.parse(follow.latest.at);
  const after = before ? later.filter((fact) => fact.kind !== "followUp") : later;
  const rows = [...block.tasks, ...block.joined];
  const row = now.kind !== "fact" ? rows.find((r) => r.task.id === now.task) : undefined;
  const others = row ? rows.filter((r) => r !== row && !r.task.archived && r.task.status !== "done" && r.task.status !== "cancelled").length : 0;
  const who = row?.responsible ? withoutTask(agents.get(row.responsible.agentId)?.name || row.responsible.name, row.task.id) : null;
  const accepting = block.action === "confirm";
  const latest = follow?.latest;
  const followFirst = accepting || latest?.state !== "answered";
  const resultAt = result ? Date.parse(result.at) : NaN;
  const questionAt = latest ? Date.parse(latest.at) : NaN;
  // An earlier progress reply is still in Conversation. Keep later notes on the face
  // as they may qualify the delivery. A shared task alone cannot settle this exchange.
  const replyInConversation = latest?.state === "answered" && result && resultAt > questionAt &&
    (accepting || block.state === "done") && block.request.reopenedBy == null &&
    block.tasks.some((row) => row.task.id === result.task) &&
    (Date.parse(latest.note.at) <= resultAt || latest.note.note.trim() === result.body.trim());
  const followLine = follow && (
    <FollowLine key={follow.latest.n} follow={follow} block={block} replyInConversation={!!replyInConversation}
      onResend={onResend} resending={resending} readOnly={readOnly} onShowFollowUp={onShowFollowUp} />
  );
  const covered = accepting && result && now.kind !== "fact" && now.task === result.task &&
    (now.body.trim() === result.body.trim() || (now.kind === "progress" && row?.task.status === "done"));
  const preview = result?.section && cardContent(result.section).figure?.kind === "page";
  const resultLine = result && (
    <Line
      kind="result"
      label={resultAt < questionAt ? t.previousResult : t.result}
      meta={<Ago at={result.at} />}
      action={
        result.section && openReport ? (
          <Step label={preview ? t.preview : t.whole} aria={preview ? t.preview + " · " + result.title : t.wholeLabel(result.title)} data="report" onClick={(from) => openReport(projectId, result.section!, from)} />
        ) : result.item && result.item.kind !== "answer" && !(result.item.kind === "report" && reportOpens(result.item) === null) ? (
          <Step label={t.whole} aria={t.wholeLabel(result.title)} data="deliverable" onClick={(from) => onResult(result, from)} />
        ) : undefined
      }
    >
      {result.body}
    </Line>
  );
  return (
    <div className="request-look" data-accepting={accepting ? "" : undefined}>
      {followFirst && followLine}
      {accepting && resultLine}
      {acceptActions}
      {covered ? null : now.kind !== "fact" ? (
        <Line
          kind="now"
          label={t.now}
          dim={now.kind === "status" && now.stale || after.length > 0}
          meta={
            <>
              {now.undelivered && <NotYet />}
              {before && <span className="request-look-before">{t.beforeFollow}</span>}
              {now.at && (now.kind === "status" ? <DataAsOf at={now.at} stale={now.stale} formatLabel={t.asOf} /> : <span>{t.asOf("")}<Ago at={now.at} /></span>)}
              {after.length > 0 && <span className="request-look-later">{t.later(laterText(after, p))}</span>}
            </>
          }
          sub={row && (
            <>
              <span className="request-look-task">{t.taskLine(row.task.id, who, t.taskState[row.task.archived ? "archived" : row.task.status] ?? row.task.status)}</span>
              {others > 0 && <span>{t.alsoGoing(others)}</span>}
            </>
          )}
          action={now.kind === "status" && openReport ? (
            <Step label={t.whole} aria={t.openStatus(now.section.title)} data="status" onClick={(from) => openReport(projectId, now.section, from)} />
          ) : undefined}
        >
          {now.body}
        </Line>
      ) : fact ? (
        <div className="request-look-line" data-look="fact">
          <span className="request-look-label">{t.now}</span>
          <span className="request-look-text">{fact}</span>
        </div>
      ) : null}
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
      {reply && block.reply && (
        <Line kind="reply" label={<ProjectWord tip={p.follow.deskTip(nameOf(block.reply.by))}>{t.project1}</ProjectWord>} meta={<Ago at={block.reply.at} />}>
          {block.reply.text}
        </Line>
      )}
      {askCard ? (
        <div className="request-look-line" data-look="ask" data-inline="">
          <span className="request-look-label">{t.needs}</span>
          <div className="request-look-card">{askCard}</div>
        </div>
      ) : null}
      {ask && (!askCard || ask.home !== null) && (
        <Line
          kind="ask"
          label={t.needs}
          meta={ask.home !== null ? t.elsewhere(ask.home) : undefined}
          action={<Step label={t.decide} aria={t.decideLabel(ask.title)} data="decide"
            onClick={() => (ask.home === null ? onDecide(ask.key) : onElsewhere(ask.home, ask.key))} />}
        >
          {ask.title}
          {ask.count > 1 ? t.more(ask.count - 1) : ""}
        </Line>
      )}
      {askCard && askMore && (
        <Line kind="ask" label="" action={<Step label={t.decide} aria={t.decideLabel(askMore.title)} data="decide" onClick={() => onDecide(askMore.key)} />}>
          {askMore.title}
          {askMore.count > 1 ? t.more(askMore.count - 1) : ""}
        </Line>
      )}
      {!followFirst && followLine}
      {!accepting && resultLine}
      <RelatedLine block={block} onShowBlock={onShowBlock} />
    </div>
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
 * The newest follow-up's line (YN-237 ②; R-55, design A "有答复"): its number, the user's words and when, then what came
 * of it: the project's reply (or later note) in its own words, up to three lines, said replied, and, while the work goes
 * on, not delivered yet: a reply is not the delivery; or that it waits for the project, or is not delivered, with Send
 * again. Only "the project" speaks; who that was, in its tip. The foot's "Conversation" opens it there, at that
 * follow-up, marked as R-45 marks it.
 */
function FollowLine({ follow, block, replyInConversation, onResend, resending, readOnly, onShowFollowUp }: {
  follow: BlockFollowUp; block: RequestBlock; replyInConversation: boolean; onResend?: (m: number) => void; resending: boolean; readOnly: boolean;
  onShowFollowUp?: (m: number) => void;
}) {
  const language = useLanguage();
  const t = lookText(language);
  const p = progressText(language);
  const nameOf = useFollowUpName();
  const { latest } = follow;
  // Its own images only, as Core keeps them with it; the request's own are under its words in the conversation.
  const figures = block.request.replies.find((reply) => reply.n === latest.n)?.images?.length ?? 0;
  const note = latest.state === "answered" || latest.state === "later" ? latest.note : null;
  // Followed up and replied, nothing delivered since (R-61): said as such, not as settled.
  const redo = block.state === "followUp" && note !== null;
  const settled = block.group === "done" || block.request.state === "done" || block.state === "accept" || (block.state === "followUp" && !redo);
  const state = latest.state === "unsent" && latest.failed ? t.failed : t.state[latest.state];
  const delivery = !settled && note && (
    <span className="request-look-tag" data-state={redo ? "redo" : "undelivered"}>{redo ? t.redo : t.undelivered}</span>
  );
  return (
    <Line
      kind="follow"
      label={t.follow(latest.n)}
      meta={
        <>
          <Ago at={latest.at} />
          {latest.state === "answered" && delivery}
          {!note && <span className="request-look-tag" data-state={latest.state}>{state}</span>}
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
      sub={latest.state === "answered" && !replyInConversation ? (
        <details className="request-follow-disclosure">
          {/* Who at the front desk replied, as the app's one tooltip (YN-44), on hover and keyboard focus. */}
          <Tip content={<TipText title={p.follow.deskTip(nameOf(latest.note.by))} />}>
            <summary>{t.project.answered}</summary>
          </Tip>
          <div className="request-look-reply"><NoteText text={latest.note.note} own={block.request.n} /></div>
        </details>
      ) : latest.state === "later" && (
        <span className="request-look-answer" data-state="later">
          <ProjectWord tip={p.follow.deskTip(nameOf(latest.note.by))}>{t.project.later}</ProjectWord>
          <span className="request-look-reply"><NoteText text={latest.note.note} own={block.request.n} /></span>
          <span className="request-look-meta">
            <span className="request-look-tag" data-state="later">{state}</span>
            {delivery}
          </span>
        </span>
      )}
    >
      {latest.text}
    </Line>
  );
}
