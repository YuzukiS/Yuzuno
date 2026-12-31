import { useContext, useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type ReactElement, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, LoaderCircle, MessageSquare, Send } from "lucide-react";
import { strings, useLanguage } from "../i18n";
import { MessageContent } from "../MessageContent";
import { ImageAttachments } from "../ImageAttachments";
import { FileAttachments } from "../FileAttachments";
import { Tip, TipText } from "../Tip";
import { settleWhenLanded } from "../settle";
import { useTimeDisplay } from "../time-preferences";
import type { Agent } from "../types";
import { changedSinceSeen, requestDomId } from "./brief-layout";
import { openTask } from "./CardResponsible";
import { CardAgents, shownResponsible } from "./card-responsible";
import { DeckSizes } from "./card-sizes";
import { absolute, relative } from "./format";
import type { SeenMark } from "./home-api";
import { homeText } from "./home-text";
import { revealWithHead, roomUnder, scrollWithinHome } from "./HomeJumps";
import { foldOf, useBodyFold } from "./disclosure";
import { homeFileUrl, type HomeFile } from "./home-files";
import { homeImageUrl } from "./home-images";
import { conversation, untitledHint } from "./project-talk";
import { readRequestUpdates, type AutoClosed, type Deliverable, type ProjectRequest, type RequestUpdates } from "./project-talk-api";
import { threadEntries, updateEntries, type ThreadUpdate } from "./request-updates";
import { AcceptSuggestions } from "./AcceptSuggestions";
import { DeliverableLine, type OpenDeliveredReport } from "./DeliverableLine";
import { deckCard, deckItems, useDeckPacking } from "./deck-packing";
import { talkText } from "./talk-text";
import {
  askTitle, askUnits, autoClosedOf, authorOf, deckUnits, followMarks, followUpNote, hasDetail, openAsk, passiveConditions, reportOpens, withoutTask, type BlockAction, type BlockFact,
  type BlockFollowUp, type BlockGroup, type ProjectBlock, type RequestBlock, type TaskRow, type Who,
} from "./request-blocks";
import { DeliveredDetail, ReplyDetail } from "./ReplyDetail";
import { SectionCard } from "./SectionCard";
import { withoutFormIds } from "./AskReply";
import { HistoryBodyState } from "./HistoryBodyState";
import { SummaryCard } from "./SummaryCard";
import {
  DetailLists, EvidenceList, NextLine, ProgressBar, ProjectWord, StateMark, progressText, useFollowUpName,
} from "./RequestProgress";
import { LookLines, RelatedLine, lookText } from "./RequestLook";
import { DeliveryRow } from "./RequestDelivery";
import { NoteText } from "./NoteText";
import { ReplyAbout } from "./ReplyAbout";
import type { Section } from "./types";
import { answeredByChoice, designationReplyText } from "./DesignationProposal";
import "./project-talk.css";
import "./request-blocks.css";

/** A Project's page by request (YN-212 §3), in English and Simplified Chinese. */
export const blockText = strings(
  {
    groups: { needs: "Needs you", doing: "In progress", done: "Done" } as Record<BlockGroup, string>,
    views: "Show",
    requestsTab: "Requests",
    chatTab: "Conversation",
    project: "Project",
    projectCards: "Project cards",
    projectNote: "Not part of a request",
    nowLabel: "Where the project stands",
    now: "Now",
    nowStale: "Past its validity",
    nowOpen: (title: string | null) => `for you${title ? ` · ${title}` : ""}`,
    nowMore: (n: number) => `${n} more · on the status page`,
    nowCards: (n: number) => `Project cards ${n}`,
    untitled: (hint: string) => `Waiting for a title · ${hint}`,
    newMark: "New",
    /** The head's time (R-55, design A §4 rule 5): when it last changed; when it was made, in its tip. */
    updatedAgo: (ago: string) => `updated ${ago}`,
    updatedAt: (time: string) => `Updated ${time}`,
    createdAt: (time: string) => `Created ${time}`,
    actions: { answer: "Answer", resend: "Send again", confirm: "Confirm done", follow: "Follow up" } as Record<BlockAction, string>,
    /** Beside Confirm done (R-30): not done enough, add to the same request. */
    followOn: "Follow up",
    /** Confirm done once Core accepted it, until its next read moves the block (R-81). */
    confirmed: "Confirmed",
    /** Its Ask answered here, while it leaves Needs you for its group (R-84 ①). */
    answered: "Answered",
    actionLabel: (action: string, n: number) => `${action}: R-${n}`,
    /** The foot's way to the block's details (R-55): how many things it lists. */
    detailsCount: (n: number) => (n ? `Details ${n}` : "Details"),
    proposal: "On “new”, Core opens this request:",
    opened: (title: string) => `What goes on in “${title}”`,
    details: "Details",
    decisions: "Your decisions",
    card: "Card",
    openCard: (title: string) => `Open the card “${title}”`,
    taskState: (status: string, archived: boolean) =>
      archived ? "archived" : ({ todo: "not started", doing: "in progress", blocked: "blocked", review: "in review", done: "done", cancelled: "cancelled" } as
        Record<string, string>)[status] ?? status,
    blockViews: (title: string) => `Details of “${title}”`,
    fact: {
      unconfirmed: "Not confirmed delivered",
      ask: (title: string, n: number) => `Waiting for you: ${title}${n > 1 ? ` (+${n - 1} more)` : ""}`,
      askElsewhere: (title: string, n: number, home: number) => `Waiting for you under R-${home}: ${title}${n > 1 ? ` (+${n - 1} more)` : ""}`,
      result: (task: string, done: boolean, n: number) => `${task} ${done ? "is done · " : ""}delivered ${n} ${n === 1 ? "item" : "items"}`,
      going: (n: number) => ` · ${n} more in progress`,
      ended: (task: string, cancelled: boolean) => `${task} ${cancelled ? "was cancelled" : "ended"} with nothing to open`,
      answered: (text: ReactNode) => <>The project answered: {text}</>,
      replied: (reply: string) => `You replied “${reply}”`,
      repliedNext: (who: string) => `${who} acts on it next`,
      taken: (who: string) => `${who} has taken your reply`,
      /** Its receipt says it is not with the Agent yet, or may never have been (R-84 ②); the answer card names whom. */
      repliedQueued: "queued, not delivered yet",
      repliedUnknown: "not confirmed delivered",
      repliedFailed: "not delivered",
      working: (who: string) => `With ${who}; no progress written yet`,
      waiting: "Delivered · the project is looking at it",
      by: (name: string) => `by ${name}`,
      settle: { waiting: "Waiting for you to confirm", confirmed: "Confirmed by you", closed: "Closed on its own" } as Record<Settle, string>,
      /** Why Core closed it on its own (R-124), in the mark's tip: never the user's confirmation. */
      closedWhy: (task: string | null) =>
        task
          ? `${task} saved the setting you asked for and read it back, so nothing was yours to confirm. A follow-up reopens it.`
          : "Answered as a question, so nothing was yours to confirm. A follow-up reopens it.",
    },
    alsoFor: (ns: number[]) => `Also for ${ns.map((n) => `R-${n}`).join(", ")}`,
    joined: (task: string, title: string, home: number) => `Joined ${task} “${title}” · its card is under R-${home}`,
    asks: (title: string) => `Questions for you in “${title}”`,
    show: "Show →",
    noCardYet: (who: string) => `No card yet · with ${who}`,
    cardGone: "Its card is no longer on Home",
    earlier: (n: number) => `Earlier ${n === 1 ? "card" : "cards"} ${n}`,
    beforeReply: "Written before your reply",
    versions: (n: number) => `Earlier ${n === 1 ? "version" : "versions"} ${n}`,
    version: (version: number) => `Version ${version}`,
    openVersion: (title: string, version: number) => `Open version ${version} of “${title}”`,
    answeredAsk: (title: string, reply: string) => `Answered: ${title} → ${reply}`,
    thread: (n: number) => `Conversation ${n}`,
    you: "You",
    proposed: (n: number) => `The proposal from R-${n}, which you made a request`,
    followUp: (n: number) => `Your follow-up #${n}`,
    projectSaid: "Project",
    /** What each line of the conversation is, as to the follow-ups (R-45 §3.4); who, only in a tip. */
    tag: {
      delivered: "Delivered",
      waiting: "Waiting for a reply",
      answered: "Replied ↓",
      unsent: "Not confirmed delivered",
      failed: "Not delivered",
      answers: (ns: number[]) => `Replies to ${ns.map((n) => `#${n}`).join(", ")}`,
      unlinked: "Doesn't say which it replies to",
      answerOnly: "Judged a question only · earlier delivery restored",
      core: "Core's record · not a reply",
      splitTo: (n: number) => `Opened as R-${n}`,
    },
    line: { ask: (title: string) => `Asked: ${title}`, done: (title: string) => `Done: ${title}` },
    /** R-87 §3.3: what its tasks said and delivered on the way, each by who the record names. */
    update: {
      progress: (who: string) => `Progress · ${who}`,
      result: (who: string) => `Result · ${who}`,
      unknown: "Task progress",
      cancelled: (title: string) => `Cancelled: ${title}`,
      reopened: (title: string) => `Reopened: ${title}`,
      answer: "Short answer",
      report: (title: string, version: number) => `Report “${title}” version ${version}`,
      pr: (title: string, number: number) => `PR #${number} ${title}`,
      release: (title: string, tag: string) => (title === tag ? `Release ${tag}` : `Release ${tag} ${title}`),
      none: (task: string) => `Result given, see ${task}`,
      reusedReport: (version: number) => `Version ${version} again`,
      reusedPr: (number: number) => `PR #${number} again`,
      reusedRelease: (tag: string) => `${tag} again`,
      sameAsReply: (ns: number[]) => `Short answer same as the reply to ${ns.map((n) => `#${n}`).join(", ")}`,
      sameAsNote: "Same as the note above",
      taskDone: "Task done",
      taskReopened: "Task reopened",
      now: "Now",
      fold: (n: number) => (n === 1 ? "1 earlier progress update" : `${n} earlier progress updates`),
      more: (task: string) => `Earlier ones are on ${task}`,
      whole: "Full text",
      wholeLabel: (title: string, version: number) => `Open “${title}” version ${version}`,
    },
    delivered: (title: string) => `What “${title}” delivered`,
    olderRequests: "Read older requests",
    needsNone: "Needs you · none",
    needsUnknown: "Needs you · requests could not be read",
    // The requests not read yet, or not read at all: their count is not 0 (S-02, S-04, R-126).
    requestsReading: "Reading requests…",
    requestsCountReading: "Requests: reading",
    requestsFailed: "The requests could not be read, so their count is not known.",
    requestsCountFailed: "Requests: could not be read",
    requestsRetry: "Try again",
  },
  {
    groups: { needs: "等你", doing: "进行中", done: "已完成" },
    views: "显示",
    requestsTab: "请求",
    chatTab: "对话",
    project: "项目",
    projectCards: "项目卡",
    projectNote: "不属于任何请求",
    nowLabel: "项目近况",
    now: "近况",
    nowStale: "已过有效期",
    nowOpen: (title) => `项待你${title ? ` · ${title}` : ""}`,
    nowMore: (n) => `另 ${n} 项 · 在状态页`,
    nowCards: (n) => `项目卡 ${n}`,
    untitled: (hint) => `等待标题 · ${hint}`,
    newMark: "新",
    updatedAgo: (ago) => `${ago}更新`,
    updatedAt: (time) => `更新于 ${time}`,
    createdAt: (time) => `创建于 ${time}`,
    actions: { answer: "回答", resend: "再发一次", confirm: "确认完成", follow: "追问" },
    followOn: "继续跟进",
    confirmed: "已确认",
    answered: "已回答",
    actionLabel: (action, n) => `${action}：R-${n}`,
    detailsCount: (n) => (n ? `详情 ${n}` : "详情"),
    proposal: "选「新建」时，Core 会新建这个请求：",
    opened: (title) => `「${title}」的进展`,
    details: "详情",
    decisions: "你的决定",
    card: "卡片",
    openCard: (title) => `打开卡片「${title}」`,
    taskState: (status, archived) =>
      archived ? "已归档" : ({ todo: "未开始", doing: "进行中", blocked: "受阻", review: "待审", done: "已完成", cancelled: "已取消" } as Record<string, string>)[status]
        ?? status,
    blockViews: (title) => `「${title}」的详情`,
    fact: {
      unconfirmed: "没确认送达",
      ask: (title, n) => `等你决定：${title}${n > 1 ? `（另 ${n - 1} 项）` : ""}`,
      askElsewhere: (title, n, home) => `在 R-${home} 下等你决定：${title}${n > 1 ? `（另 ${n - 1} 项）` : ""}`,
      result: (task, done, n) => `${task} ${done ? "已完成 · " : ""}交付 ${n} 项`,
      going: (n) => ` · 另 ${n} 项进行中`,
      ended: (task, cancelled) => `${task} 已${cancelled ? "取消" : "结束"}，没有可打开的结果`,
      answered: (text) => <>项目答复：{text}</>,
      replied: (reply) => `你已答复「${reply}」`,
      repliedNext: (who) => `等 ${who} 接着做`,
      taken: (who) => `${who} 已接手你的答复`,
      repliedQueued: "已排队，尚未送达",
      repliedUnknown: "未确认送达",
      repliedFailed: "没有送达",
      working: (who) => `已交给 ${who}，还没写进展`,
      waiting: "已送达 · 项目在看",
      by: (name) => `${name} 写`,
      settle: { waiting: "等你确认", confirmed: "你已确认", closed: "已自动结束" },
      closedWhy: (task) => (task ? `${task} 已保存你要的这项设置并读回核实，无需你确认；追问会重新打开。` : "这是直接答复的问题，无需你确认；追问会重新打开。"),
    },
    alsoFor: (ns) => `也服务于 ${ns.map((n) => `R-${n}`).join("、")}`,
    joined: (task, title, home) => `并入 ${task}「${title}」· 卡片在 R-${home} 下`,
    asks: (title) => `「${title}」里等你回答的问题`,
    show: "查看 →",
    noCardYet: (who) => `还没有卡 · 交给 ${who}`,
    cardGone: "卡片已不在 Home",
    earlier: (n) => `更早的卡 ${n}`,
    beforeReply: "写于你答复之前",
    versions: (n) => `旧版本 ${n}`,
    version: (version) => `第 ${version} 版`,
    openVersion: (title, version) => `打开「${title}」第 ${version} 版`,
    answeredAsk: (title, reply) => `已答：${title} → ${reply}`,
    thread: (n) => `对话 ${n}`,
    you: "你",
    proposed: (n) => `R-${n} 的提议，你选了新建`,
    followUp: (n) => `你追问 #${n}`,
    projectSaid: "项目",
    tag: {
      delivered: "已送达",
      waiting: "等回复",
      answered: "已回复 ↓",
      unsent: "没确认送达",
      failed: "送达失败",
      answers: (ns) => `回复追问 ${ns.map((n) => `#${n}`).join("、")}`,
      unlinked: "未标明回复哪条",
      answerOnly: "前台判断为答疑 · 已恢复原交付",
      core: "Core 记录 · 不是回复",
      splitTo: (n) => `已另开为 R-${n}`,
    },
    line: { ask: (title) => `提问：${title}`, done: (title) => `完成：${title}` },
    update: {
      progress: (who) => `进展 · ${who}`,
      result: (who) => `结果 · ${who}`,
      unknown: "任务进展",
      cancelled: (title) => `取消：${title}`,
      reopened: (title) => `重开：${title}`,
      answer: "短答",
      report: (title, version) => `报告「${title}」第 ${version} 版`,
      pr: (title, number) => `PR #${number} ${title}`,
      release: (title, tag) => (title === tag ? `发布 ${tag}` : `发布 ${tag} ${title}`),
      none: (task) => `交了结果，见 ${task}`,
      reusedReport: (version) => `沿用第 ${version} 版`,
      reusedPr: (number) => `沿用 PR #${number}`,
      reusedRelease: (tag) => `沿用 ${tag}`,
      sameAsReply: (ns) => `短答同回复 ${ns.map((n) => `#${n}`).join("、")}`,
      sameAsNote: "同上方留言",
      taskDone: "任务完成",
      taskReopened: "任务重开",
      now: "现在",
      fold: (n) => `更早 ${n} 条进展`,
      more: (task) => `更早的在 ${task} 上`,
      whole: "全文",
      wholeLabel: (title, version) => `打开「${title}」第 ${version} 版`,
    },
    delivered: (title) => `「${title}」交付的结果`,
    olderRequests: "读更早的请求",
    needsNone: "等你 · 无",
    needsUnknown: "等你 · 请求暂时读不到",
    requestsReading: "正在读取请求…",
    requestsCountReading: "请求：读取中",
    requestsFailed: "请求读取失败，暂时不知道有几项。",
    requestsCountFailed: "请求：读取失败",
    requestsRetry: "再试一次",
  },
);

/**
 * Whether the user has settled a request (R-30): delivered and waiting for the user's confirmation, or confirmed by
 * them (YN-184); a task being done is neither.
 */
/** Waiting for the user's Confirm done, confirmed by them, or closed on its own by Core (R-124), never said as theirs. */
type Settle = "waiting" | "confirmed" | "closed";

/** What every block's cards need from the page. */
export type BlockCommon = {
  projectId: string;
  workspaceId: string;
  agents: Agent[];
  readOnly: boolean;
  onSeen: (marks: SeenMark[]) => Promise<void>;
  onChanged: () => void;
  onReport: OpenDeliveredReport;
  /** A note to show in a card (a reply's "Open on Home" landed there, T-9). */
  notice?: (section: Section) => ReactNode;
  /**
   * Whether an Ask is shown in its block's first look (W5): while it is open, and, once the user answered it in
   * this visit, where it was until the next visit. Each Ask is drawn there only, never again in the folded part.
   */
  upFront: (section: Section) => boolean;
  /**
   * The live report a decision is on (R-107), wherever Home keeps it (the Project's cards or its team's), for a decision
   * drawn apart from that report: only its version and what its blocks were are read, never drawn here.
   */
  reportOf?: (decision: Section) => Section | undefined;
};

/**
 * What a request's block shows unfolded (R-45 §3.4), one view at a time: its cards and what they delivered (R-38's
 * unfolded part, as it was), or its own conversation, unfolded. A request with no task has only its conversation.
 */
export type BlockView = "cards" | "thread";

/**
 * A jump into a request's conversation (R-45 §3.4): the follow-up `reply` (null for the original message), and the other
 * lines it marks with it (`with`, by `threadItem`); `seq` is the jump, so the same one again is another. The marks
 * stay until the block folds or the next jump. `progress` (R-113 §2.3): to its newest progress instead, the one its
 * first look shows, else the last there, once its tasks' updates are read.
 */
export type ThreadFocus = { reply: number | null; with?: readonly string[]; progress?: true; seq: number };

/** A line of a request's conversation, as a jump names it: its words, a follow-up by its number, a note by its place. */
export const threadItem = {
  mine: "mine",
  reply: (n: number) => `reply:${n}`,
  /** The front desk's notes are numbered from 1 in the order Core lists them (progress.rs `notes`, by its n). */
  note: (n: number) => `note:${n}`,
  line: (index: number) => `line:${index}`,
};

/** A request's title, else the first of its words while the front desk has given none (§4.1). */
export const requestTitle = (request: ProjectRequest, untitled: (hint: string) => string) =>
  request.title?.trim() || untitled(untitledHint(request.text));

/** Followed up and that follow-up replied, with nothing delivered since (R-61): it waits for the new delivery, not for a
 * reply, and is not the user's to accept. */
const redone = (block: RequestBlock) =>
  block.state === "followUp" && block.follow?.latest.state === "answered";

/**
 * The states a block's head says (R-55, design A §4 rule 6): what the user needs to know. Its group says the rest (In
 * progress, Done), so its team being on it, going on or with the front desk is no mark of its own.
 */
const SAID_STATES: ReadonlySet<RequestBlock["state"]> = new Set(["deliveryFailed", "unconfirmed", "decide", "check", "followUp", "accept", "condition"]);

/** When a request last changed, as its head says it; when that was exactly, and when it was made, in its tip. */
function Updated({ at, created, children }: { at: string; created: string; children?: ReactElement }) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const t = blockText(language);
  return (
    <Tip content={<TipText title={t.updatedAt(absolute(at, time))} meta={t.createdAt(absolute(created, time))} />} describe={false}>
      {children ?? <time dateTime={at}>{t.updatedAgo(relative(at, language))}</time>}
    </Tip>
  );
}

/** A time as the page says it, the exact one in its tip. */

export function When({ at, stale = false }: { at: string | null | undefined; stale?: boolean }) {
  const language = useLanguage();
  const time = useTimeDisplay();
  if (!at) return null;
  const age = relative(at, language);
  return (
    <Tip content={<TipText title={absolute(at, time)} />} describe={false}>
      <time dateTime={at} className={stale ? "home-stale" : undefined} aria-label={stale ? homeText(language).expiredAge(age) : undefined}>{age}</time>
    </Tip>
  );
}

/**
 * The fact's line and the line under it (§3.2). A settled request's line under it says so first (R-30): waiting for
 * the user's confirmation, or confirmed by them, then when they confirmed it; or closed on its own (R-124), then when,
 * with why in its tip. `settledAt` is that time: the user's confirmation, or Core's closing, never one for the other.
 */
function FactLines({ fact, own, settle, settledAt, closed, reply }: {
  fact: BlockFact; own: number; settle: Settle | null; settledAt?: string | null;
  /** How Core closed it on its own, for the mark's tip. */
  closed?: AutoClosed | null;
  /** Where the front desk's answer's whole answer is drawn under it (R-118): its request, the Asks shown under it, and a step to one. */
  reply?: { request: ProjectRequest; asks: readonly Section[]; onDecide: (key: string) => void };
}) {
  const language = useLanguage();
  const t = blockText(language);
  const agents = useContext(CardAgents);
  const name = (who: Who | null, fallback: string) => (who ? agents.get(who.agentId)?.name || who.name : "") || fallback;
  let text: ReactNode;
  let meta: ReactNode = null;
  switch (fact.kind) {
    case "unconfirmed":
      text = t.fact.unconfirmed;
      break;
    case "ask":
      text = fact.home === null ? t.fact.ask(fact.title, fact.count) : t.fact.askElsewhere(fact.title, fact.count, fact.home);
      meta = <>{fact.task} · <When at={fact.at} /></>;
      break;
    case "answered":
      // The front desk's words: an R-n in them opens that request (R-70).
      text = t.fact.answered(<NoteText text={fact.text} own={own} />);
      meta = <When at={fact.at} />;
      break;
    case "result":
      text = <>{t.fact.result(fact.task, fact.ended, fact.count)}{fact.going ? t.fact.going(fact.going) : ""}</>;
      meta = <When at={fact.at} />;
      break;
    case "ended":
      text = t.fact.ended(fact.task, fact.status === "cancelled");
      meta = <When at={fact.at} />;
      break;
    case "waiting":
      text = fact.note ? <NoteText text={fact.note} own={own} /> : t.fact.waiting;
      meta = <When at={fact.at} />;
      break;
    case "replied":
      text = t.fact.replied(fact.designation ? designationReplyText(fact.designation, language) : fact.reply);
      {
        const who = name(fact.who, fact.task);
        // What comes next, once the reply is with its Agent; until then, where it is (R-84 ②).
        const next = fact.taken
          ? t.fact.taken(who)
          : fact.delivery === "queued"
            ? t.fact.repliedQueued
            : fact.delivery === "unknown"
              ? t.fact.repliedUnknown
              : fact.delivery === "failed"
                ? t.fact.repliedFailed
                : t.fact.repliedNext(who);
        const trouble = fact.delivery === "unknown" || fact.delivery === "failed";
        meta = <>{trouble ? <span className="request-fact-trouble">{next}</span> : next} · <When at={fact.at} /></>;
      }
      break;
    case "card":
      // Who wrote it says which task (an executor is named for its task); a lead's card names its task too.
      text = fact.title;
      meta = (
        <>
          {fact.author.startsWith(`${fact.task} `) ? "" : `${fact.task} · `}
          {t.fact.by(fact.author)} · <When at={fact.at} stale={fact.stale} />
        </>
      );
      break;
    case "working":
      text = t.fact.working(name(fact.who, fact.task));
      meta = <When at={fact.at} />;
      break;
  }
  if (settle) {
    const said = <span className="request-block-settle" data-confirmation={settle}>{t.fact.settle[settle]}</span>;
    const mark = settle === "closed" ? (
      <Tip content={<TipText title={t.fact.settle.closed} body={t.fact.closedWhy(closed?.kind === "setting" ? closed.task ?? null : null)} />}>{said}</Tip>
    ) : said;
    // Closed on its own: when Core closed it, never a confirmation of an earlier round's (R-124).
    meta = settle !== "waiting" && settledAt ? <>{mark} · <When at={settledAt} /></> : settle === "closed" ? mark : meta ? <>{mark} · {meta}</> : mark;
  }
  const line = (
    <p className="request-block-fact-text">
      <span className="request-block-fact-line">{text}</span>
      {meta && <span className="request-block-fact-meta">{meta}</span>}
    </p>
  );
  // The front desk's answer with its whole answer (R-118, design v3 §6.2): drawn under its words, in place.
  const note = fact.kind === "answered" ? fact.note : null;
  if (!reply || !note || !hasDetail(note.detail)) return line;
  return (
    <>
      {line}
      <ReplyDetail key={`${reply.request.id}:${note.n}`} request={reply.request} note={note} place="fact" asks={reply.asks} onDecide={reply.onDecide} />
    </>
  );
}

/**
 * Whether an Ask is shown in its block's first look (W5, R-20 follow-up): while it is open; and one the page showed
 * open in this visit stays there once answered, the answer in its place (SectionCard's short reply), until the next
 * visit, as a block keeps its group (useHeldBlocks). A new visit starts afresh.
 *
 * Under each key only the newest Ask seen open in this visit is held, by Home's identity for the section, which an
 * answer's new version keeps and a new section under the same key does not (PR 1098 R1, R2): an Ask the Agent
 * resolved and asked again under its key gives way to the new one and is an Answered line again, never a second
 * card beside it. `asks` are every Ask on the page, read first so that this holds whichever block is drawn first.
 * An older Core names no identity: then only a live entry is held, by its key.
 *
 * The answer is one function for the whole visit, as what it reads is the visit's, so that what it is given to (a
 * card's memo, Other's) sees no change when nothing did (R-126 M-04).
 */
export function useAsksUpFront(asks: readonly Section[]) {
  const sizes = useContext(DeckSizes);
  const visit = sizes?.visit ?? 0;
  const shown = useRef({ visit, latest: new Map<string, string>() });
  if (shown.current.visit !== visit) shown.current = { visit, latest: new Map() };
  const { latest } = shown.current;
  for (const ask of asks) if (openAsk(ask)) latest.set(ask.key, askIdentity(ask));
  return useMemo(
    () => (section: Section) => {
      // An Ask, or a report's check (R-107).
      if (section.kind !== "ask" && !section.ask?.check) return false;
      if (openAsk(section)) {
        latest.set(section.key, askIdentity(section));
        return true;
      }
      return latest.get(section.key) === askIdentity(section) && (section.id !== undefined || !section.history);
    },
    [latest],
  );
}

/** Home's identity for an Ask (useAsksUpFront): its section's id, or its key where an older Core names none. */
const askIdentity = (section: Section) => (section.id === undefined ? `k:${section.key}` : `i:${section.id}`);

/**
 * An Ask of the task answered before this visit (YN-223): one compact line, the question and the reply; opened, by
 * pointer or keyboard, R-29's answer card in its place, so the question, the answer and the user's words can be read
 * whole when the user comes back to the request. Its card is the answer card whatever it waits for: read only when
 * Home is, and once its owner resolved it (History), when nothing more can be sent from it. One the block's first
 * look shows is never drawn here (useAsksUpFront).
 */
export function AnsweredAsk({ section, common }: { section: Section; common: BlockCommon }) {
  const language = useLanguage();
  const t = blockText(language);
  const th = homeText(language);
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="request-task-answered-ask" data-answered={section.key}>
      <button type="button" className="request-task-answered" aria-expanded={open} aria-controls={id} onClick={() => setOpen((was) => !was)}>
        <ChevronRight size={12} className="chev" aria-hidden="true" />
        <MessageSquare size={12} aria-hidden="true" />
        {/* A form's answers without the line of IDs Core reads them by (YN-213). */}
        {/* A check's question in the user's language unless its author wrote one; a decision's version (R-107). */}
        <span>{t.answeredAsk(
          (section.ask?.check ? section.check?.question ?? th.checkAsk(section.version) : section.ask?.question || section.title)
            + (section.ask?.about ? ` · ${th.conclusionOn(section.ask.about.version)}` : ""),
          withoutFormIds((section.ask ? answeredByChoice(section.ask, language) : section.ask)?.replyText ?? "").trim(),
        )}</span>
      </button>
      {open && (
        <div id={id} className="request-task-answered-card">
          {/* In Home's history index, its card is read whole as it is opened (YN-221 S2): until then, that it is read. */}
          {section.bodyOmitted ? (
            <HistoryBodyState projectId={common.projectId} section={section} title />
          ) : (
            <SectionCard
              section={section}
              answer
              // Opened from its line, the record of that answer is what the user asked for (YN-230).
              record
              report={common.reportOf?.(section)}
              projectId={common.projectId}
              workspaceId={common.workspaceId}
              agents={common.agents}
              readOnly={common.readOnly || section.history || section.ask?.state === "resolved"}
              onSeen={common.onSeen}
              onChanged={common.onChanged}
              notice={common.notice?.(section)}
              inRequest
            />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Whether an Ask is answered in its request's first look (R-55, design A "等待选择": the options are the Ask card itself):
 * read whole, no form, three options at most (a choice of two too). Otherwise its question and Decide stand there.
 */
const answerableHere = (section: Section) =>
  !section.bodyOmitted && !section.ask?.reply?.form && (section.ask?.reply?.options?.length ?? 0) <= 3;

/**
 * An Ask as Home draws it, answerable where it stands (W5: the same card the block used to unfold to); `inRequest` in
 * a request's own block, whose task's line says who answers for it (R-55).
 */
function AskCard({ section, common, inRequest = false, decisions }: {
  section: Section; common: BlockCommon; inRequest?: boolean;
  /** A report's decisions (R-107): `section` is then the report, drawn whole with them after what they rest on. */
  decisions?: readonly Section[];
}) {
  if (section.bodyOmitted) return <HistoryBodyState projectId={common.projectId} section={section} title />;
  return (
    <SectionCard
      section={section}
      decisions={decisions?.length ? decisions : undefined}
      // A decision drawn apart from its report (R-107): that report's version goes with the reply, as said on the card.
      report={decisions?.length ? undefined : common.reportOf?.(section)}
      projectId={common.projectId}
      workspaceId={common.workspaceId}
      agents={common.agents}
      readOnly={common.readOnly || section.history}
      onSeen={common.onSeen}
      onChanged={common.onChanged}
      notice={common.notice?.(section)}
      inRequest={inRequest}
    />
  );
}

/**
 * A lead's proposal of a new request (YN-237 ④), where it was made: what Core opens on "new" (its title and words, as
 * the lead wrote them), then the Ask itself, answered there; once the user chose "new", the request Core opened, one
 * step away. "merge" and "later" open nothing: the answered Ask says which the user chose.
 */
function ProposalAsk({ section, request, common, onShowBlock }: {
  section: Section; request: RequestBlock["request"]; common: BlockCommon; onShowBlock: (n: number) => void;
}) {
  const t = blockText(useLanguage());
  const l = lookText(useLanguage());
  const proposal = section.ask!.proposal!;
  const opened = (request.proposals ?? []).find((link) => link.key === section.key && (link.sectionId === null || link.sectionId === section.id));
  return (
    <div className="request-proposal" data-proposal={section.key}>
      <p className="request-proposal-preview">
        <span className="request-proposal-label">{t.proposal}</span>
        <b>{proposal.title}</b>
        <span className="request-proposal-text">{proposal.text}</span>
      </p>
      <AskCard section={section} common={common} inRequest />
      {opened && (
        <p className="request-proposal-opened">
          <button type="button" className="talk-link" data-related={opened.n} onClick={() => onShowBlock(opened.n)}>{l.openedHere(opened.n)}</button>
        </p>
      )}
    </div>
  );
}

/**
 * One request (YN-212 §3.2, YN-237 ②): its number and title, then, folded, four lines that say what goes on now and
 * since when, what needs the user, its newest result and its newest follow-up, each one step from the whole of it
 * (LookLines), its progress and its action. A passive request leads with its conditions and keeps this history in Details. Unfolded:
 * its Asks (answerable there) and, under one Details, everything else, one level deep: what it has and lacks, its
 * tasks one line each, its PRs and deliverables, the decisions the user made and its earlier cards. Its own
 * conversation is the other view (R-45 §3.4).
 */
export function RequestBlockView({
  block,
  open,
  view = "cards",
  onToggle,
  onView,
  focus = null,
  onShowThread,
  onResendFollowUp,
  resendingFollowUps,
  onAction,
  onShowBlock,
  onDecide,
  busy = false,
  confirmed = false,
  justAnswered = false,
  error,
  common,
}: {
  block: RequestBlock;
  open: boolean;
  /** What it shows unfolded; a request with no task shows its conversation whatever this says. */
  view?: BlockView;
  onToggle: () => void;
  /** Unfolds it showing `view`, or shows `view` in it unfolded (its foot, its tabs). */
  onView: (view: BlockView) => void;
  /** The jump that landed in its conversation, whose lines stay marked; none since it folded. */
  focus?: ThreadFocus | null;
  /** Shows request `n`'s conversation, landed on a follow-up (R-45 §3.4): the follow-up line's way there. */
  onShowThread?: (n: number, focus?: Omit<ThreadFocus, "seq">) => void;
  /** Sends the request's follow-up `m` again, as Core keeps it (R-45 §3.2). */
  onResendFollowUp?: (n: number, m: number) => void;
  /** Its follow-ups being sent again, by number. */
  resendingFollowUps?: ReadonlySet<number>;
  /** The block's action; `focusKey` names the Ask an answer goes to; `words`, a suggested follow-up picked (R-72). */
  onAction: (action: BlockAction, n: number, focusKey?: string, words?: string) => void;
  /** A joined task's line: shows the block its card is under. */
  onShowBlock: (n: number) => void;
  /** "Decide": unfolds it and lands on its open Ask `key` (YN-237 ②); without it, the block unfolds. */
  onDecide?: (key: string) => void;
  /** Its action is under way (a confirmation or a send again). */
  busy?: boolean;
  /** Core accepted its confirmation, which the page's next read shows (R-81): Confirm done says so, with `busy`. */
  confirmed?: boolean;
  /** In Needs you only to leave it, the Ask the user answered there (R-84 ①): it says so in its head. */
  justAnswered?: boolean;
  /** Why its action failed last, in Core's words, until the next try. */
  error?: string;
  common: BlockCommon;
}) {
  const language = useLanguage();
  const t = blockText(language);
  const timeDisplay = useTimeDisplay();
  const { request, fact, action } = block;
  const title = requestTitle(request, t.untitled);
  // The lines its conversation view shows, counted once, in its foot (R-45 §3.3).
  const said = conversation([request]).filter((item) => item.kind !== "looking").length;
  const tasks = block.tasks.length + block.joined.length;
  // Its cards view, with its tasks, or a lead's proposal bound to no task asked in it (YN-237 ④, review 4d93b1ad): a
  // request with neither has its conversation only.
  const cards = tasks > 0 || block.asks.length > 0;
  const shown: BlockView = cards ? view : "thread";
  const bodyId = useId();
  // Opened and closed as a fold (R-126 M-01, M-02): drawn while it closes, what is above it staying where it was.
  const body = useRef<HTMLDivElement>(null);
  const fold = useBodyFold(open, body);
  // Its head's height, kept on the block for a short window, where the head stays stuck over it (request-blocks.css,
  // R-126 P-02): what the focus brings into sight stops just below the head, and what is already below it stays put.
  const head = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = head.current;
    const article = element?.parentElement;
    if (!element || !article || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => article.style.setProperty("--request-head-size", `${element.offsetHeight}px`));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // The jump its conversation landed last: once each, however often the view is shown again.
  const landed = useRef(0);
  // Its foot's ways in: each unfolds the block at its view; the one shown folds it again.
  const toView = (to: BlockView) => (open && shown === to ? onToggle() : onView(to));
  // The conversation lands on the newest follow-up and marks what came of it (R-45 §3.4), its one way there: the
  // follow-up line in the first look has no link of its own (R-55, design A §4 rule 3).
  const toThread = () => {
    const latest = block.follow?.latest;
    if ((open && shown === "thread") || !latest || !onShowThread) return toView("thread");
    onShowThread(request.n, { reply: latest.n, with: followMarks(latest) });
  };
  // Links inside a request always open (or refocus) its thread. Only the footer toggles it.
  const showMessage = (m: number | null) => {
    if (!onShowThread) return onView("thread");
    const item = block.follow?.items.find((one) => one.n === m);
    onShowThread(request.n, { reply: m, with: item ? followMarks(item) : [] });
  };
  // The bar's popup leads to its progress as the conversation keeps it, landed on the newest (R-113 §2.3).
  const showProgress = () => (onShowThread ? onShowThread(request.n, { reply: null, progress: true }) : onView("thread"));
  const label = action === "confirm" && confirmed ? t.confirmed : action ? t.actions[action] : "";
  // Its Asks shown up front: open, or answered in this visit where they were (useAsksUpFront). The first, with a few
  // options and no form, is answered in the first look itself (R-55, design A "等待选择"), folded or not; the others
  // are under its way in, Decide landing there.
  const upFront = block.asks.filter(common.upFront);
  // A decision on a report of the request is drawn in that report's card, with the others on it (R-107 §2.5).
  const units = askUnits(upFront, [...block.tasks, ...block.joined].flatMap((row) => [row.card, ...row.earlier]).filter((s): s is Section => !!s));
  const first = units[0];
  const inline = first && answerableHere(first.lead) && first.decisions.every(answerableHere) ? first : null;
  const asks = units.filter((unit) => unit !== inline);
  const more = asks.flatMap((unit) => (unit.decisions.length ? unit.decisions : [unit.lead])).filter(openAsk);
  const { look } = block;
  // Followed up (R-45 §3.3, R-61): not the user's to confirm now, its action Follow up, so nothing says it waits for them.
  // Confirmed done by the request itself: a done request in Needs you for a lead's proposal still says so. Closed on its
  // own by Core (R-124): said so, with when, and never as the user's confirmation, whatever an earlier round's says.
  const closed = autoClosedOf(request);
  const settle: Settle | null = action === "confirm" ? "waiting" : request.state === "done" ? (closed ? "closed" : "confirmed") : null;
  const p = progressText(language);
  // The now line from Core's fact (no status or progress of its tasks says it), unless another line says the same: its
  // own Ask, or its result. Where Core's fact is only whom it went to or a card's title, the front desk's newest reply is
  // what the project said (R-43).
  // Waiting for the user's confirmation is said by its state and its Confirm done; with a result line the fact line
  // would only say it again (R-55, design A "R-54 今天"). Confirmed by them, when, is said.
  const settleSaid = settle === "confirmed" || settle === "closed" || (settle === "waiting" && !look.delivery);
  const factSaid = !(fact.kind === "ask" && fact.home === null) && !(look.delivery && (fact.kind === "result" || fact.kind === "card"));
  const replyNow = !!block.reply && (fact.kind === "card" || fact.kind === "working");
  // Closed on its own (R-124): its result stays in its history, and the user follows it up whenever they like, with the
  // foot's Follow up into the composer as a request still going; nothing to confirm, its group and reminders as they are.
  const follow = (action === "follow" || closed !== null) && !common.readOnly;
  const decide = (key: string) => (onDecide ? onDecide(key) : open ? undefined : onView("cards"));
  const factLine = factSaid || settleSaid ? (
    <FactLines fact={fact} own={request.n} settle={settleSaid ? settle : null} settledAt={closed ? closed.at : request.confirmedAt} closed={closed}
      reply={{ request, asks: block.asks, onDecide: decide }} />
  ) : null;
  const openResult = (item: Deliverable, from: HTMLElement) => {
    if (item.kind === "report") {
      // The version the line says, as its line under Details opens it (reportOpens): one in History is that one, never
      // the current. Focus first, as that line's button does (DeliverableLine): Back from the report returns here.
      const version = reportOpens(item);
      if (version === null) return;
      from.focus({ preventScroll: true });
      common.onReport({ key: item.key, version, sectionId: item.sectionId });
    } else if ((item.kind === "pr" || item.kind === "release") && item.url) window.open(item.url, "_blank", "noopener");
  };
  // Answered Asks under Details, once each: its tasks', then a lead's proposals bound to no task (YN-237 ④, review
  // 4d93b1ad), which no task row holds.
  const ofTasks = block.tasks.flatMap((row) => row.asks);
  const rowAsks = new Set(ofTasks);
  const answered = [...ofTasks, ...block.asks.filter((a) => !rowAsks.has(a))].filter((a) => a.ask?.state !== "open" && !common.upFront(a));
  // What its Details lists, as its way in counts it: its tasks, its PRs, what was delivered besides the first look's
  // delivery (the same report at the same version, current, or its PR or release), and the decisions the user made. A
  // report no longer current (in History, replaced, gone), whose line there says where it stands, and an answer, which
  // the delivery cuts to two lines, stay.
  const shownItems = look.delivery?.items ?? [];
  const opened = (item: Deliverable) =>
    shownItems.some(({ item: one, section }) =>
      item.kind === "report"
        ? item.state === "live" && (one?.kind === "report" ? one.sectionId === item.sectionId && one.version === item.version
          : section?.key === item.key && section.version === item.version)
        : (item.kind === "pr" || item.kind === "release") && one?.kind === item.kind && one.url === item.url);
  const delivered = block.delivered
    .map((group) => ({ ...group, items: group.items.filter((item) => !opened(item)) }))
    .filter((group) => group.items.length > 0);
  const prs = block.evidence.installed.length + block.evidence.pending.length + block.evidence.open.length;
  const detailsCount = tasks + prs + delivered.reduce((sum, group) => sum + group.items.length, 0) + answered.length;
  // The progress headline shows its own Plan or the bar Core draws
  // from its tasks and PRs (YN-237 ③), with its next step. A next step the first look already says has no line here:
  // a joined task's Ask is its Needs you line, a confirmation its state and its Confirm done, and the step in progress
  // the line under its bar (R-113 §2.4), which names that same first step in progress.
  const plan = block.now?.kind === "bar" ? block.now : null;
  const bar = plan ?? block.track;
  const next = block.next && block.next.kind !== "elsewhere" && block.next.kind !== "accept" && block.next.kind !== "step" ? block.next : null;
  const actionRow = action && action !== "follow" && !common.readOnly && (
    <div className="request-block-act">
      <span className="request-block-actions">
        <button
          type="button"
          className={`request-block-action${block.state === "followUp" ? "" : " is-primary"}`}
          data-action={action}
          data-confirmed={action === "confirm" && confirmed ? "" : undefined}
          aria-label={t.actionLabel(label, request.n)}
          disabled={busy}
          onClick={() => onAction(action, request.n, fact.kind === "ask" ? fact.key : undefined)}
        >
          {action === "confirm" && confirmed ? <Check size={12} aria-hidden="true" /> : busy ? <LoaderCircle size={12} className="spin" aria-hidden="true" /> : null}
          {label}
        </button>
        {/* Not done enough (R-30): the same request's follow-up in the composer; it confirms nothing, and the
            request keeps what it delivered and keeps waiting for the confirmation. */}
        {action === "confirm" && (
          <button
            type="button"
            className="request-block-action"
            data-action="follow"
            aria-label={t.actionLabel(t.followOn, request.n)}
            disabled={busy}
            onClick={() => onAction("follow", request.n)}
          >
            <Send size={12} aria-hidden="true" />
            {t.followOn}
          </button>
        )}
      </span>
      {/* What its delivery suggests following up (R-72), as Needs you shows it: picked, the composer follows it up
          with those words, nothing sent. */}
      {action === "confirm" && (
        <AcceptSuggestions n={request.n} suggested={request.suggestedFollowUps} disabled={busy}
          onPick={(words) => onAction("follow", request.n, undefined, words)} />
      )}
      {error && (
        <p className="inline-error request-block-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
  const conditions = passiveConditions(block);
  const passive = conditions.length > 0 && upFront.length === 0;
  // If the latest event already shows its time, keep the exact update and creation times on the request number.
  const dated = !passive && [look.delivery?.at, block.follow?.latest.at, look.reply?.at, replyNow && block.reply?.at]
    .some((at) => at && Date.parse(at) === block.last);
  const updated = new Date(block.last).toISOString();
  const number = <span className="request-block-n">R-{request.n}</span>;
  const firstLook = (
    <LookLines
      block={block}
      projectId={common.projectId}
      agents={common.agents}
      fact={factLine}
      bar={bar && <ProgressBar now={bar} dim={!!plan && !!block.stale} features={!!plan && !!block.delivery} onHistory={showProgress} />}
      track={!!bar && !plan}
      deliveryState={block.delivery && <DeliveryRow delivery={block.delivery} />}
      next={!passive && next && next.kind !== "ask" && <NextLine next={next} onShowBlock={onShowBlock} />}
      acceptActions={action === "confirm" ? actionRow : null}
      reply={replyNow}
      askCard={inline && (inline.lead.ask?.proposal ? (
        <ProposalAsk section={inline.lead} request={request} common={common} onShowBlock={onShowBlock} />
      ) : (
        <AskCard section={inline.lead} decisions={inline.decisions} common={common} inRequest />
      ))}
      askAnswered={!!inline && (inline.decisions.length ? inline.decisions : [inline.lead]).every((ask) => ask.ask?.state !== "open")}
      askMore={inline && more.length
        ? { count: more.length, key: more[0].key, title: askTitle(more[0]), ...(more[0].ask?.check ? { check: true as const } : {}) } : null}
      onDecide={decide}
      onElsewhere={(home, key) => onAction("answer", home, key)}
      onResult={openResult}
      onShowBlock={onShowBlock}
      onResend={onResendFollowUp ? (m) => onResendFollowUp(request.n, m) : undefined}
      resending={!!(block.follow && resendingFollowUps?.has(block.follow.latest.n))}
      readOnly={common.readOnly}
      onShowFollowUp={onShowThread ? showMessage : undefined}
    />
  );
  return (
    <article
      className="request-block"
      id={requestDomId(request.id)}
      data-block-key={block.key}
      data-request-block={request.n}
      data-group={block.group}
      data-fact={fact.kind}
      data-open={open ? "" : undefined}
      tabIndex={-1}
    >
      <header ref={head} className="request-block-head">
        {dated ? <Updated at={updated} created={request.createdAt}>{number}</Updated> : number}
        <button type="button" className="request-block-title" data-untitled={request.title ? undefined : ""} aria-expanded={open} onClick={onToggle}>
          {title}
        </button>
        {block.unread && <span className="request-updated">{p.updated}</span>}
        {justAnswered ? (
          <span className="request-block-answered" role="status">
            <Check size={12} aria-hidden="true" />
            {t.answered}
          </span>
        ) : (
          SAID_STATES.has(block.state) && <StateMark state={block.state} redo={redone(block)} />
        )}
        {!dated && <span className="request-block-time"><Updated at={updated} created={request.createdAt} /></span>}
      </header>
      {passive ? (
        <div className="request-look" data-wait-summary="">
          {conditions.map((condition) => (
            <NextLine key={condition.task} next={condition} onShowBlock={onShowBlock} showLabel={false} />
          ))}
        </div>
      ) : firstLook}
      {action !== "confirm" && actionRow}
      {/* One row of ways in (R-55, design A §4 rule 3): follow up, the conversation and the details, each once, the
          same row folded and unfolded; the one shown folds it again. What it opens comes under the row. */}
      <div className="request-block-foot">
        {follow && (
          <button
            type="button"
            className="request-block-follow"
            data-action="follow"
            aria-label={t.actionLabel(t.actions.follow, request.n)}
            disabled={busy}
            onClick={() => onAction("follow", request.n)}
          >
            {p.followUp}
          </button>
        )}
        <button
          type="button"
          className="request-block-more"
          data-view="thread"
          aria-expanded={open && shown === "thread"}
          aria-controls={open && shown === "thread" ? bodyId : undefined}
          onClick={toThread}
        >
          <ChevronDown size={13} aria-hidden="true" />
          {t.thread(said)}
        </button>
        {cards && (
          <button
            type="button"
            className="request-block-more"
            data-view="cards"
            aria-expanded={open && shown === "cards"}
            aria-controls={open && shown === "cards" ? bodyId : undefined}
            onClick={() => toView("cards")}
          >
            <ChevronDown size={13} aria-hidden="true" />
            {t.detailsCount(detailsCount)}
          </button>
        )}
      </div>
      {fold.drawn && (
        <div ref={body} className="request-block-body" id={bodyId} data-view={shown} inert={fold.closing || undefined}>
          {shown === "cards" ? (
            <>
              {passive && firstLook}
              {asks.length > 0 && (
                <div className="request-block-asks" role="group" aria-label={t.asks(title)}>
                  {asks.map(({ lead: ask, decisions }) => ask.ask?.proposal ? (
                    <ProposalAsk key={ask.key} section={ask} request={request} common={common} onShowBlock={onShowBlock} />
                  ) : (
                    <AskCard key={ask.key} section={ask} decisions={decisions} common={common} inRequest />
                  ))}
                </div>
              )}
              {block.askedElsewhere && (
                <p className="request-block-joined">
                  <span>{t.fact.askElsewhere(block.askedElsewhere.title, block.askedElsewhere.count, block.askedElsewhere.home)}</span>
                  <button type="button" className="talk-link" onClick={() => onAction("answer", block.askedElsewhere!.home, block.askedElsewhere!.key)}>
                    {t.show}
                  </button>
                </p>
              )}
              {/* Details (YN-237 ②), one level: what it has and lacks, its tasks each with its one card, its PRs and
                  deliverables, the decisions the user made and its earlier cards. */}
              <div className="request-block-details" role="group" aria-label={t.blockViews(title)}>
                <DetailLists block={block} />
                {block.tasks.map((row) => (
                  <TaskLine key={row.task.id} row={row} common={common} />
                ))}
                {block.joined.map((row) => (
                  <p key={row.task.id} className="request-block-joined">
                    <span>{t.joined(row.task.id, row.title, row.home)}</span>
                    <button type="button" className="talk-link" onClick={() => onShowBlock(row.home)}>
                      {t.show}
                    </button>
                  </p>
                ))}
                <EvidenceList block={block} />
                {delivered.length > 0 && (
                  <ul className="request-block-delivered" aria-label={t.delivered(title)}>
                    {delivered.flatMap((group) =>
                      group.items.map((item, index) => (
                        <li key={`${group.task}:${index}`} data-task={group.task}>
                          <DeliverableLine
                            item={item}
                            task={group.task}
                            onReport={common.onReport}
                            time={(at) => absolute(at, timeDisplay)}
                            ago={(at) => relative(at, language)}
                          />
                        </li>
                      )),
                    )}
                  </ul>
                )}
                {answered.length > 0 && (
                  <div className="request-details-decisions" role="group" aria-label={t.decisions}>
                    {answered.map((ask) => <AnsweredAsk key={ask.key} section={ask} common={common} />)}
                  </div>
                )}
              </div>
            </>
          ) : (
            <RequestThread request={request} follow={block.follow} now={look.now} stamp={block.last} focus={focus} landed={landed} common={common}
              asks={block.asks} onDecide={decide} />
          )}
        </div>
      )}
      {follow && error && (
        <p className="inline-error request-block-error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

/**
 * One task of a request, under Details (YN-237 ②): one line of its key, its title, who answers for it and its state,
 * with its task; under it its one card whole (who answers for it, Reply, Reassign), then an open Ask not shown above,
 * why it delivered nothing, and its earlier cards, folded. A card in Home's history index is read whole where it shows (YN-221 S2).
 */
function TaskLine({ row, common }: { row: TaskRow; common: BlockCommon }) {
  const language = useLanguage();
  const t = blockText(language);
  const tt = talkText(language);
  const agents = useContext(CardAgents);
  // Its key is said first on its line: who answers for it without the key an executor is named by (R-55 §4 rule 2).
  // Its task over, Core names no one: who did it, as its card's foot would (shownResponsible), which no longer says it.
  const named = row.responsible
    ? agents.get(row.responsible.agentId)?.name || row.responsible.name
    : row.card?.card ? shownResponsible(row.card.card, agents, language)?.name ?? null : null;
  const who = named ? withoutTask(named, row.task.id) : null;
  const over = row.task.archived || row.task.status === "done" || row.task.status === "cancelled";
  const open = row.asks.filter((a) => a.ask?.state === "open" && !common.upFront(a));
  const card = row.card;
  const earlier = row.earlier;
  const whole = (section: Section) =>
    section.bodyOmitted ? (
      <HistoryBodyState key={section.key} projectId={common.projectId} section={section} title />
    ) : (
      <SummaryCard
        key={section.key}
        section={section}
        projectId={common.projectId}
        workspaceId={common.workspaceId}
        agents={common.agents}
        readOnly={common.readOnly || section.history}
        onSeen={common.onSeen}
        notice={common.notice?.(section)}
        inRequest
      />
    );
  return (
    <section className="request-task" data-task={row.task.id}>
      <p className="request-task-line">
        <span className="request-task-id">{row.task.id}</span>
        <span className="request-task-title">{row.title}</span>
        <span className="request-task-meta">
          {[who, t.taskState(row.task.status, row.task.archived)].filter(Boolean).join(" · ")}
          {row.alsoFor.length > 0 && <> · <span className="request-task-also">{t.alsoFor(row.alsoFor)}</span></>}
        </span>
        <button type="button" className="talk-link" aria-label={tt.openTaskLabel(row.task.id)} onClick={() => openTask(row.task.id)}>
          {tt.openTask}
        </button>
      </p>
      {askUnits(open, [card, ...earlier].filter((s): s is Section => !!s)).map(({ lead, decisions }) => (
        <AskCard key={lead.key} section={lead} decisions={decisions} common={common} inRequest />
      ))}
      {card && (
        <div className="request-task-card">
          {/* Older than the user's newest reply on the task while it goes on: what it says may be past (§3.3). */}
          {row.cardBeforeReply && <p className="request-task-before">{t.beforeReply}</p>}
          {whole(card)}
          {card.revisions && card.revisions.length > 0 && <CardVersions section={card} onReport={common.onReport} />}
        </div>
      )}
      {!row.card && !over && <p className="request-task-none">{t.noCardYet(who ?? row.task.id)}</p>}
      {!row.card && over && !row.nothing && <p className="request-task-none">{t.cardGone}</p>}
      {/* Ended with nothing delivered: why (YN-208). */}
      {row.nothing && <p className="request-deliverables-none"><span>{tt[row.nothing === "cancelled" ? "cancelledNone" : row.nothing]}</span></p>}
      {/* The task's other statuses and reports from before one task had one card (YN-212 §3.3), folded. */}
      {earlier.length > 0 && (
        <details className="request-task-earlier">
          <summary>{t.earlier(earlier.length)}</summary>
          {earlier.map(whole)}
        </details>
      )}
    </section>
  );
}

/**
 * A task's card's earlier versions (YN-212 C2), folded under it: each with who wrote it and when, opened on the
 * report page at that version by the card's identity, as a report link opens.
 */
function CardVersions({ section, onReport }: { section: Section; onReport: OpenDeliveredReport }) {
  const t = blockText(useLanguage());
  const revisions = section.revisions ?? [];
  return (
    <details className="request-task-versions">
      <summary>{t.versions(revisions.length)}</summary>
      <ol>
        {revisions.map((revision) => (
          <li key={revision.version}>
            <button
              type="button"
              className="talk-link"
              aria-label={t.openVersion(section.title, revision.version)}
              onClick={() => onReport({ key: section.key, version: revision.version, ...(typeof section.id === "number" ? { sectionId: section.id } : {}) })}
            >
              {t.version(revision.version)}
            </button>
            <span>{t.fact.by(revision.author.name)}</span>
            <When at={revision.at} />
          </li>
        ))}
      </ol>
    </details>
  );
}

const reducedMotion = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A conversation line's marks (R-45 §3.4), on a row of their own under its words; nothing without any. */
function Tags({ tags }: { tags: (ReactNode | null)[] | null }) {
  const shown = tags?.filter(Boolean) ?? [];
  return shown.length ? <span className="request-thread-tags">{shown}</span> : null;
}

/** Read only for an open thread. An older Core may have no history endpoint. */
function useRequestHistory(projectId: string, n: number, stamp: number) {
  const [updates, setUpdates] = useState<RequestUpdates | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    readRequestUpdates(projectId, n, controller.signal).then((read) => {
      if (!controller.signal.aborted) {
        setUpdates(read);
        setFailed(false);
      }
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [projectId, n, stamp]);
  return { updates, failed };
}

/** The least the conversation's box is made for a landing to show it with the block's head: a few lines (R-126 P-02). */
const THREAD_ROOM = 120;
/** The least it is ever made, with only its row of actions over it: two short lines, still a box to scroll. */
const THREAD_LEAST = 64;

/**
 * Where a landing on a block's conversation puts the block, and how tall the conversation's box is for it (R-126
 * P-02): its head at the top and the box in the rest, as long as a few lines fit there; else, in a short window, the
 * block's row of actions at the top under its head (sticky there, request-blocks.css), the first look scrolled under
 * the head and reachable again by scrolling up, and the box in the rest, so the line it lands on is seen with the
 * actions and never under the composer. Null outside Home's scroller.
 */
function landingFor(ol: HTMLElement): { head: HTMLElement; keep: HTMLElement; room: number | null } | null {
  const block = ol.closest(".home-view") ? ol.closest<HTMLElement>(".request-block") : null;
  const head = block?.querySelector<HTMLElement>(":scope > .request-block-head") ?? null;
  if (!block || !head) return null;
  const room = roomUnder(head, ol);
  if (room === null || room >= THREAD_ROOM) return { head, keep: head, room };
  const keep = block.querySelector<HTMLElement>(":scope > .request-block-act") ?? block.querySelector<HTMLElement>(":scope > .request-block-foot");
  const under = keep ? roomUnder(head, ol, keep) : null;
  return keep && under !== null ? { head, keep, room: Math.max(THREAD_LEAST, under) } : { head, keep: head, room };
}

/**
 * The line a conversation landed on stays whole in its box as its images come in (R-126 P-02): an image's height is
 * not known until it has loaded, after the landing, and the newest line ran past the box's end by it. For a few
 * seconds, and until the user scrolls the box: never later, so a late image never moves what the user went on to read.
 */
function keepWholeAsImagesLoad(ol: HTMLElement, target: HTMLElement) {
  const loading = [...target.querySelectorAll("img")].filter((img) => !img.complete);
  if (!loading.length) return;
  const until = performance.now() + 4000;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    for (const way of ways) ol.removeEventListener(way, leave);
  };
  const ways = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
  // Each way of taking over is listened for until one is taken, then none (R-126 P-02).
  for (const way of ways) ol.addEventListener(way, leave, { passive: true });
  setTimeout(leave, until - performance.now());
  const keep = () => {
    if (left || performance.now() > until || !target.isConnected) return;
    const row = target.getBoundingClientRect();
    const inside = ol.getBoundingClientRect().top + ol.clientTop;
    const past = row.bottom - (inside + ol.clientHeight);
    // Its end into view, never its start out of it.
    if (past > 1) ol.scrollTop += Math.min(past, Math.max(0, row.top - inside));
  };
  for (const img of loading) img.addEventListener("load", keep, { once: true });
}

/**
 * A request's own conversation, oldest first, unfolded in its view (R-45 §3.4): its words with the images and files they
 * took, the project's notes, follow-ups and Core's lines; and, once Core gives them (R-87 §3.3, read when it opens and
 * again as the request changes, `stamp`), what its tasks said and delivered on the way, each by who the record names,
 * the one its first look's Now shows (`now`) marked. A Core without them shows the rest as before. A jump (`focus`)
 * lands once on its follow-up, whole in the conversation's box, shown with the block's head (R-126 P-02), with the
 * focus; that line and the ones it names stay marked, and flash once as it lands (not under reduced motion). A
 * follow-up it does not have lands on the conversation itself.
 */
function RequestThread({ request, follow, now, stamp, focus, landed, common, asks, onDecide }: {
  request: ProjectRequest; follow: BlockFollowUp | null; now: RequestBlock["look"]["now"]; stamp: number; focus: ThreadFocus | null;
  landed: MutableRefObject<number>; common: BlockCommon;
  /** The Asks shown under the request, and a step to one: where a note's whole answer leads (R-118). */
  asks: readonly Section[]; onDecide: (key: string) => void;
}) {
  const language = useLanguage();
  const t = blockText(language);
  const u = t.update;
  const { updates, failed } = useRequestHistory(common.projectId, request.n, stamp);
  const p = progressText(language).follow;
  const nameOf = useFollowUpName();
  const tag = (text: string, kind?: "ok" | "wait" | "link" | "now") => <span key={text} className="request-thread-tag" data-tag={kind}>{text}</span>;
  // What each line is, as to the follow-ups (R-45 §3.4): a follow-up's delivery (whom, in its tip) and whether the
  // project replied; a note, which follow-ups it replies to, or a later note naming none; Core's ending after the
  // first follow-up, no reply. Only "the project" speaks; who that was is in its tip.
  const firstFollowUp = Math.min(...request.replies.map((reply) => Date.parse(reply.at)));
  const followTags = (m: number) => {
    const item = follow?.items.find((i) => i.n === m);
    if (!item) return null;
    const delivered = (
      <Tip key="delivered" content={<TipText title={p.toTip(p.list(item.to.map(nameOf)))} />}>
        <span className="request-thread-tag">{t.tag.delivered}</span>
      </Tip>
    );
    return [
      item.state === "unsent" ? tag(item.failed ? t.tag.failed : t.tag.unsent, "wait") : delivered,
      item.state === "waiting" ? tag(t.tag.waiting, "wait") : item.state === "answered" ? tag(t.tag.answered, "ok") : null,
    ];
  };
  // A note the front desk declared an answer only (R-86 ③) says so beside it, so the user can follow up if they disagree.
  const noteTags = (note: ProjectRequest["notes"][number]) =>
    Array.isArray(note.replyTo) && note.replyTo.length
      ? [tag(t.tag.answers(note.replyTo), "ok"), ...(note.answerOnly ? [tag(t.tag.answerOnly, "ok")] : [])]
      : !Array.isArray(note.replyTo) && Date.parse(note.at) > firstFollowUp ? [tag(t.tag.unlinked, "link")]
        : null;
  // The images and files the user's own message took (R-87 §3.1): only its own, in the order Core keeps them, the images
  // whole and numbered as the words name them ("image 1, 2, 3"); nothing for one that took none, or from an older Core.
  const attached = (images: readonly string[] | undefined, files: readonly HomeFile[] | undefined) =>
    images?.length || files?.length ? (
      <div className="request-thread-attached">
        <ImageAttachments layout="whole" images={(images ?? []).map((id) => ({ id }))}
          imageUrl={(id, thumb) => homeImageUrl(common.projectId, id, thumb)} />
        <FileAttachments files={files ?? []} href={(file) => homeFileUrl(common.projectId, file.id, file.name)} projectId={common.projectId} />
      </div>
    ) : null;
  const list = useRef<HTMLOListElement>(null);
  const flash = useRef<(() => void) | null>(null);
  const shownUpdates = updateEntries(updates, request, now);
  // Each ending is an update of its own once Core gives them: Core's line of a task's last ending is not said again.
  const ends = new Set(shownUpdates.flatMap((update) => (update.kind === "state" || (update.kind === "result" && update.done) ? [update.task] : [])));
  const items = conversation([request]).filter((item) => item.kind !== "looking" && !(item.kind === "line" && item.line.kind === "done" && ends.has(item.line.task)));
  const entries = threadEntries(items, shownUpdates);
  const titleOf = (task: string) => request.cards.find((card) => card.task.id === task)?.title || task;
  const who = (update: ThreadUpdate) => (update.kind === "more" ? "" : update.by?.name || u.unknown);
  const openVersion = (key: string, version: number, sectionId: number) => common.onReport({ key, version, sectionId });
  // A jump to its progress (R-113 §2.3) lands on the entry its first look shows, else the newest shown, never a folded one.
  const shownProgress = entries.flatMap((entry) => (entry.kind === "update" && entry.update.kind === "progress" ? [entry.update] : []));
  const progressKey = focus?.progress ? (shownProgress.find((update) => update.now) ?? shownProgress.at(-1))?.id ?? null : null;
  const progressItem = (update: Extract<ThreadUpdate, { kind: "progress" }>) => (
    <li key={update.id} data-who="progress" data-update={update.id} data-now={update.now ? "" : undefined} tabIndex={-1}
      data-focus={progressKey !== null && update.id === progressKey ? "" : undefined}>
      <b>{u.progress(who(update))}</b>
      <span>{update.text}</span>
      <When at={update.at} />
      <Tags tags={[update.reopened ? tag(u.taskReopened, "link") : null, update.now ? tag(u.now, "now") : null,
        update.status ? (
          <button key="whole" type="button" className="talk-link request-thread-step" aria-label={u.wholeLabel(update.status.title, update.status.version)}
            onClick={() => openVersion(update.status!.key, update.status!.version, update.status!.sectionId)}>
            {u.whole}
          </button>
        ) : null]} />
    </li>
  );
  const named = (d: Extract<ThreadUpdate, { kind: "result" }>["listed"][number]) =>
    d.kind === "report" ? u.report(d.title, d.version) : d.kind === "pr" ? u.pr(d.title, d.number) : u.release(d.title, d.tag);
  const resultItem = (update: Extract<ThreadUpdate, { kind: "result" }>) => {
    const report = update.listed.find((d) => d.kind === "report");
    return (
      <li key={update.id} data-who="result" data-update={update.id}>
        <b>{u.result(who(update))}</b>
        <span className="request-thread-result">
          {update.answer && (
            <span className="request-thread-answer" data-same={update.same ? "" : undefined}>
              <span className="request-thread-kind">{u.answer}</span>
              {update.answer.title && <>「{update.answer.title}」</>}
              {!update.same && <> {update.answer.text}</>}
            </span>
          )}
          {update.listed.map((d) => (
            <span key={d.kind === "report" ? `${d.sectionId}:${d.version}` : d.url} className="request-thread-delivered" data-item={d.kind}>
              {d.kind === "report" ? named(d) : <a href={d.url} target="_blank" rel="noreferrer noopener">{named(d)}</a>}
            </span>
          ))}
          {update.none && <span className="request-thread-delivered" data-item="none">{u.none(update.task)}</span>}
          {update.closing && <span className="request-thread-closing">{update.closing}</span>}
        </span>
        <When at={update.at} />
        <Tags tags={[
          update.same ? tag(update.same.replyTo ? u.sameAsReply(update.same.replyTo) : u.sameAsNote, "link") : null,
          ...update.reused.map((d) => tag(d.kind === "report" ? u.reusedReport(d.version) : d.kind === "pr" ? u.reusedPr(d.number) : u.reusedRelease(d.tag), "link")),
          update.done ? tag(u.taskDone) : null,
          report && report.kind === "report" ? (
            <button key="whole" type="button" className="talk-link request-thread-step" aria-label={u.wholeLabel(report.title, report.version)}
              onClick={() => openVersion(report.key, report.version, report.sectionId)}>
              {u.whole}
            </button>
          ) : null,
        ]} />
        {/* Its short answer's whole answer, in place (R-134); one the note in its words shows is said there. */}
        <DeliveredDetail key={update.id} request={request} detail={update.answer?.detail} id={update.id} place="thread"
          by={who(update)} at={update.at} />
      </li>
    );
  };
  const updateItem = (update: ThreadUpdate) => {
    switch (update.kind) {
      case "progress":
        return progressItem(update);
      case "result":
        return resultItem(update);
      case "state": {
        const title = titleOf(update.task);
        const said = update.to === "done" ? t.line.done(title) : update.to === "cancelled" ? u.cancelled(title) : u.reopened(title);
        return (
          <li key={update.id} data-who="core" data-update={update.id}>
            <span>
              {said}
              {update.closing && <> — {update.closing}</>}
              {Date.parse(update.at) > firstFollowUp && <> {tag(t.tag.core, "link")}</>}
            </span>
            <When at={update.at} />
          </li>
        );
      }
      case "more":
        return (
          <li key={update.id} data-who="more" data-update={update.id}>
            <span>{u.more(update.task)}</span>
          </li>
        );
    }
  };
  const focusKey = focus && !focus.progress ? (focus.reply === null ? threadItem.mine : threadItem.reply(focus.reply)) : null;
  const marked = new Set(focusKey ? [focusKey, ...(focus?.with ?? [])] : []);
  const historyLoaded = updates !== null;
  // Each jump lands once; its flash ends with the conversation's view.
  useEffect(() => () => flash.current?.(), []);
  useEffect(() => {
    const ol = list.current;
    if (!focus || !ol) return;
    // Its progress is read with its tasks' updates: it lands once they are read, or could not be (an older Core).
    if (focus.progress && !historyLoaded && !failed) return;
    const landedAlready = landed.current === focus.seq;
    const target = (focus.progress
      ? progressKey && ol.querySelector<HTMLElement>(`:scope > li[data-update="${progressKey}"]`)
      : ol.querySelector<HTMLElement>(`:scope > li[data-thread-item="${focusKey}"]`)) || ol;
    // The initial history read can insert rows above the selected message. Reveal it without taking focus again.
    if (landedAlready && (!historyLoaded || document.activeElement !== target || target === ol)) return;
    const smooth = !reducedMotion();
    // The block's head and the line it lands on are shown together (R-126 P-02): where the view under the head is
    // shorter than the conversation's box, the box is that much shorter for this view (landingFor).
    if (!landedAlready && ol.closest(".home-view")) ol.style.removeProperty("max-block-size");
    const landing = landedAlready ? null : landingFor(ol);
    if (landing?.room != null && landing.room < ol.getBoundingClientRect().height) ol.style.maxBlockSize = `${Math.floor(landing.room)}px`;
    const scrolls = ol.scrollHeight > ol.clientHeight;
    if (scrolls && target !== ol) {
      const row = target.getBoundingClientRect();
      const bounds = ol.getBoundingClientRect();
      const inside = bounds.top + ol.clientTop;
      // Shown whole, not only in part: a line the history read pushed down lands again (R-126 P-02).
      if (landedAlready && row.top >= inside - 1 && row.bottom <= inside + ol.clientHeight + 1) return;
      const offset = row.top - inside;
      ol.scrollTop += offset - Math.max(0, (ol.clientHeight - row.height) / 2);
    }
    if (landedAlready) return;
    landed.current = focus.seq;
    // As the block opens, the page moves with it, once (R-126 M-01).
    if (landing) revealWithHead(landing.head, target, smooth, foldOf(ol.closest<HTMLElement>(".request-block-body")), landing.keep);
    else scrollWithinHome(scrolls ? ol : target, "center", smooth);
    target.focus({ preventScroll: true });
    flash.current = settleWhenLanded(ol, "data-flash", smooth, "animation");
    if (target !== ol) keepWholeAsImagesLoad(ol, target);
  }, [focus, focusKey, progressKey, historyLoaded, failed, landed]);
  // A note by its place among the request's notes, a line by its place among Core's lines: as Core lists them.
  const keyOf = (item: (typeof items)[number]) =>
    item.kind === "reply" ? threadItem.reply(item.reply.n)
      : item.kind === "note" ? threadItem.note(request.notes.indexOf(item.note) + 1)
        : item.kind === "line" ? threadItem.line(request.lines.indexOf(item.line))
          : threadItem.mine;
  return (
    <ol ref={list} className="request-thread" aria-label={t.chatTab} tabIndex={0}>
      {entries.map((entry) => {
        if (entry.kind === "update") return updateItem(entry.update);
        if (entry.kind === "fold") {
          return (
            <li key={`fold:${entry.updates[0].id}`} data-who="fold">
              <details className="request-thread-fold">
                <summary>{u.fold(entry.updates.length)}</summary>
                <ol className="request-thread request-thread-folded">{entry.updates.map(progressItem)}</ol>
              </details>
            </li>
          );
        }
        const item = entry.item;
        const at = new Date(item.at).toISOString();
        // Older progress can arrive after the jump. Keep the focused message mounted as its index changes.
        const key = keyOf(item);
        const mark = { "data-thread-item": key, "data-focus": marked.has(key) ? "" : undefined };
        switch (item.kind) {
          case "mine":
            // Words a proposal opened (YN-237 ④) are the lead's, which the user chose to make a request: said so, never "You".
            return (
              <li key={key} data-who={request.from ? "proposal" : "you"} tabIndex={-1} {...mark}>
                <b>{request.from ? t.proposed(request.from.n) : t.you}</b>
                <MessageContent text={request.text} blocks={request.textBlocks ?? undefined} />
                <When at={at} />
                {attached(request.images, request.files)}
              </li>
            );
          case "reply":
            return (
              <li key={key} data-who="you" data-reply={item.reply.n} tabIndex={-1} {...mark}>
                <b>{t.followUp(item.reply.n)}</b>
                <MessageContent text={item.reply.text} blocks={item.reply.textBlocks ?? undefined} />
                <When at={at} />
                {attached(item.reply.images, item.reply.files)}
                <Tags tags={[...(followTags(item.reply.n) ?? []), item.reply.splitTo ? tag(t.tag.splitTo(item.reply.splitTo.n), "link") : null,
                  // YN-269: the report version it was written beside, which opens as it was.
                  item.reply.about ? <ReplyAbout key="about" about={item.reply.about} workspaceId={common.workspaceId} projectId={common.projectId}
                    className="request-thread-tag request-thread-about" /> : null]} />
              </li>
            );
          case "note":
            return (
              <li key={key} data-who="project" data-note={request.notes.indexOf(item.note) + 1} {...mark}>
                <ProjectWord tip={p.deskTip(nameOf(item.note.by))}>{t.projectSaid}</ProjectWord>
                <span><NoteText text={item.note.note} own={request.n} /></span>
                <When at={at} />
                <Tags tags={noteTags(item.note)} />
                {/* Its whole answer, once, in place (R-118, design v3 §6.5). */}
                {hasDetail(item.note.detail) && (
                  <ReplyDetail key={`${request.id}:${request.notes.indexOf(item.note) + 1}`} request={request} note={followUpNote(request, item.note)}
                    place="thread" asks={asks} onDecide={onDecide} />
                )}
              </li>
            );
          case "line":
            return (
              <li key={key} data-who="core" {...mark}>
                <span>
                  {item.line.kind === "ask" ? t.line.ask(item.line.title) : t.line.done(item.line.title || item.line.task)}
                  {item.line.kind === "done" && item.at > firstFollowUp && <> {tag(t.tag.core, "link")}</>}
                </span>
                <When at={at} />
              </li>
            );
          default:
            return null;
        }
      })}
    </ol>
  );
}

/**
 * The Project's own open Asks in Needs you (R-27 §3.5): each its own entry, as an approval stands, saying it is the
 * Project's and who asked, answerable there. One answered in this visit stays where it was (useAsksUpFront).
 */
export function ProjectAsks({ block, common }: { block: ProjectBlock; common: BlockCommon }) {
  const language = useLanguage();
  const t = blockText(language);
  const th = homeText(language);
  // A decision on one of the Project's reports is drawn in that report's card (R-107 §2.5).
  return askUnits(block.asks.filter(common.upFront), block.sections).map(({ lead: ask, decisions }) => (
    <div key={ask.key} className="home-approval project-ask" data-project-ask={ask.key}>
      <span className="home-from">
        {t.project} · {th.from(authorOf(decisions[0] ?? ask))}
      </span>
      <AskCard section={ask} decisions={decisions} common={common} />
    </div>
  ));
}

/** The Project's cards of no request, opened under "Other" (YN-237 ①, R-70): they keep their authors' sizes and are
 * packed as the Project's deck packed them (YN-3, deck-packing.ts), in a deck of the page's width. An answered Ask is
 * its answer card there. */
export function ProjectDeck({ sections, common }: { sections: readonly Section[]; common: BlockCommon }) {
  const grid = useRef<HTMLDivElement>(null);
  useDeckPacking(grid, deckItems, deckCard);
  return (
    <div className="project-block-cards">
      <div ref={grid} className="home-brief">
        {/* A report with decisions on it is drawn whole, once, with them (R-107), as are a check and any Ask. */}
        {deckUnits(sections).map(({ lead: section, decisions }) =>
          section.kind === "ask" || section.ask?.check || decisions.length ? (
            <AskCard key={section.key} section={section} decisions={decisions} common={common} />
          ) : (
            <SummaryCard
              key={section.key}
              section={section}
              projectId={common.projectId}
              workspaceId={common.workspaceId}
              agents={common.agents}
              deck
              readOnly={common.readOnly}
              onSeen={common.onSeen}
              notice={common.notice?.(section)}
            />
          ),
        )}
      </div>
    </div>
  );
}
