import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { strings, useLanguage, type Language } from "../i18n";
import { ResultUnavailable, ShownResult } from "../intelligent-ui/AgentReply";
import { parseResultSpec, ResultError, type ResultProblem, type ResultSpec } from "../intelligent-ui/contract";
import { Tip, TipText } from "../Tip";
import { useTimeDisplay } from "../time-preferences";
import { BriefMarkdown } from "./brief/Markdown";
import { absolute } from "./format";
import { requestDomId } from "./brief-layout";
import { withoutFormIds } from "./AskReply";
import { answeredByChoice } from "./DesignationProposal";
import type { ProjectRequest, ReplyDetail as Detail, ReplyPoint } from "./project-talk-api";
import { detailAsk, detailIndex, detailKinds, hasDetail, type DetailAsk, type DetailKind, type FollowUpNote } from "./request-blocks";
import { useFollowUpName } from "./RequestProgress";
import type { Section } from "./types";
import "./reply-detail.css";

/**
 * A front desk's whole answer (R-118, design v3 §6), in English and Simplified Chinese. Its words in the user's
 * language; a verdict is said in words beside its mark, never by colour alone.
 */
export const replyDetailText = strings(
  {
    whole: "Full answer",
    points: (n: number) => `${n} ${n === 1 ? "point" : "points"}`,
    holds: (kinds: string[]) => `with ${kinds.join(", ")}`,
    kinds: { Metrics: "metrics", BarChart: "a chart", Table: "a table" } as Record<DetailKind, string>,
    hide: "Hide full answer",
    region: "The project's full answer",
    index: "Points of the full answer",
    groups: { yes: "Recommended", later: "Later", no: "Not recommended", none: "Points" },
    decide: "Needs your decision ↑",
    decideLabel: (title: string) => `Decide: ${title}`,
    decided: (reply: string) => (reply ? `Decided: ${reply} ↑` : "Answered ↑"),
    decidedLabel: (title: string) => `See your answer: ${title}`,
    decidedHere: (reply: string) => (reply ? `Decided: ${reply}` : "Answered"),
    handled: "Question handled",
    info: "For information; nothing to decide",
    stale: "The question it points to has changed; see the current one",
    unsure: "Which question it points to can't be checked yet",
    gone: "The question it points to is no longer on Home",
    repliesTo: (ms: number[]) => `Replies to ${ms.map((m) => `#${m}`).join(", ")}`,
    alsoReplies: (ms: number[]) => `Also replies to ${ms.map((m) => `#${m}`).join(", ")}`,
  },
  {
    whole: "完整答复",
    points: (n) => `${n} 项`,
    holds: (kinds) => `含${kinds.join("、")}`,
    kinds: { Metrics: "指标", BarChart: "图表", Table: "表格" },
    hide: "收起完整答复",
    region: "项目的完整答复",
    index: "完整答复的要点",
    groups: { yes: "建议", later: "暂缓", no: "不建议", none: "要点" },
    decide: "要你决定 ↑",
    decideLabel: (title) => `去决定：${title}`,
    decided: (reply) => (reply ? `已决定：${reply} ↑` : "已回复 ↑"),
    decidedLabel: (title) => `查看你的答复：${title}`,
    decidedHere: (reply) => (reply ? `已决定：${reply}` : "已回复"),
    handled: "提问已处理",
    info: "仅说明，无需你决定",
    stale: "所指提问已更新，请看当前提问",
    unsure: "暂时无法核对所指提问",
    gone: "所指提问已不在 Home",
    repliesTo: (ms) => `回复 ${ms.map((m) => `#${m}`).join("、")}`,
    alsoReplies: (ms) => `同时回复 ${ms.map((m) => `#${m}`).join("、")}`,
  },
);

/**
 * A point's number as the user answers by it, drawn as ① to ⑳ are (design v3 §4) but by the page: a circled digit is in
 * no font Yuzuno ships, and a machine without one shows an empty box where the number should be. Read as "1.".
 */
function PointNumber({ n, className = "" }: { n: number; className?: string }) {
  return (
    <>
      <span className={`reply-n ${className}`.trim()} aria-hidden="true">{n}</span>
      <span className="sr-only">{n}. </span>
    </>
  );
}

/** How many characters (code points) of the user's reply the decided entry says (design v3 §6.3). */
const REPLY_CHARS = 24;

const firstLine = (text: string) => {
  const line = text.split(/\r?\n/).map((one) => one.trim()).find(Boolean) ?? "";
  const chars = [...line];
  return chars.length > REPLY_CHARS ? `${chars.slice(0, REPLY_CHARS).join("").trimEnd()}…` : line;
};

/** The user's reply to `section`, as its answered line says it (AnsweredAsk): without a form's IDs, a designation by its choice. */
const replyOf = (section: Section, language: Language) =>
  firstLine(withoutFormIds((section.ask ? answeredByChoice(section.ask, language) : section.ask)?.replyText ?? ""));

/** The nearest box that scrolls `el`, else Home's, else the page. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let at = el.parentElement; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === "auto" || overflowY === "scroll") && at.scrollHeight > at.clientHeight) return at;
  }
  return el.closest<HTMLElement>(".home-view") ?? (document.scrollingElement as HTMLElement | null);
}

/** A ui block as the reply's whole answer shows it: checked again as a reply's block is, and never anything to select. */
type ShownUi = { spec: ResultSpec; raw: () => string } | { problem: ResultProblem; raw: string };

function readUi(raw: string): ShownUi {
  try {
    const { spec } = parseResultSpec(raw);
    // Nothing in a reply is chosen (design v3 §5: Core drops `selectable`); one kept anyway is drawn as a plain table.
    const elements = Object.fromEntries(Object.entries(spec.elements).map(([id, element]) =>
      [id, element.type === "Table" && element.props && typeof element.props === "object" && "selectable" in element.props
        ? { ...element, props: { ...element.props, selectable: false } } : element]));
    const shown = { ...spec, elements } as ResultSpec;
    return { spec: shown, raw: () => JSON.stringify(shown, null, 2) };
  } catch (error) {
    const problem: ResultProblem = error instanceof ResultError
      ? { code: error.code, reason: error.reason, ...(error.path ? { path: error.path } : {}) }
      : { code: "invalid_result", reason: error instanceof Error ? error.message : String(error) };
    return { problem, raw };
  }
}

/**
 * The points by what they advise (design v3 §6.3 `ReplyIndex`): one row a group, its name and then each point's number
 * and title on one line, cut with an ellipsis when long.
 */
function ReplyIndex({ points }: { points: readonly ReplyPoint[] | undefined }) {
  const t = replyDetailText(useLanguage());
  const groups = detailIndex(points);
  if (!groups.length) return null;
  return (
    <div className="reply-index" role="list" aria-label={t.index}>
      {groups.map((group) => (
        <div key={group.verdict ?? "none"} className="reply-index-group" role="listitem" data-verdict={group.verdict ?? "none"}>
          <span className="reply-index-name">{t.groups[group.verdict ?? "none"]}</span>
          {group.points.map((point) => (
            // The whole title, when the row's ellipsis cuts it; the row's own words already say it.
            <Tip key={point.n} content={<TipText body={`${point.n}. ${point.title}`} />} cut describe={false}>
              <span className="reply-index-item">
                <PointNumber n={point.n} />
                {point.title}
              </span>
            </Tip>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Where the linked Ask stands (design v3 §6.3; `detailAsk`): a step to it only in its own round, else said only. */
function AskEntry({ ask, onDecide }: { ask: DetailAsk; onDecide?: (key: string) => void }) {
  const language = useLanguage();
  const t = replyDetailText(language);
  switch (ask.kind) {
    case "none":
      return <span className="reply-ask" data-ask="none">{t.info}</span>;
    case "unlinked":
      return null;
    case "decide":
      return onDecide ? (
        <button type="button" className="talk-link reply-ask" data-ask="decide" aria-label={t.decideLabel(ask.title)} onClick={() => onDecide(ask.key)}>
          {t.decide}
        </button>
      ) : <span className="reply-ask" data-ask="decide">{t.decide}</span>;
    case "decided": {
      const reply = replyOf(ask.section, language);
      return onDecide && ask.jump ? (
        <button type="button" className="talk-link reply-ask" data-ask="decided" aria-label={t.decidedLabel(ask.title)} onClick={() => onDecide(ask.key)}>
          {t.decided(reply)}
        </button>
      ) : <span className="reply-ask" data-ask="decided">{t.decidedHere(reply)}</span>;
    }
    case "handled":
      return <span className="reply-ask" data-ask="handled">{t.handled}</span>;
    case "stale":
      return <span className="reply-ask" data-ask="stale">{t.stale}</span>;
    case "unsure":
      return <span className="reply-ask" data-ask="unsure">{t.unsure}</span>;
    case "gone":
      return <span className="reply-ask" data-ask="gone">{t.gone}</span>;
  }
}

/**
 * The whole answer under a front desk's note (R-118, design v3 §6.3): its points by verdict, then one line with its
 * toggle and where its Ask stands; opened, in place, its text, its ui block (display only) and its points, each its
 * own number, with who wrote it and when, and Hide at its foot. Opened here only, for as long as it is drawn: nothing
 * keeps it open, so drawing it anew shows it folded. Hidden from its foot or with Escape, the toggle comes back where it
 * was when opened, with the focus; from the toggle itself nothing moves. `place` tells apart the same note drawn in the
 * first look and in the conversation, whose parts each have their own IDs. A note with no whole answer draws nothing.
 */
export function ReplyDetail({ request, note, place, asks, onDecide }: {
  request: ProjectRequest;
  note: FollowUpNote;
  place: "look" | "fact" | "thread";
  /** The Asks Home shows under this request (RequestBlock `asks`): the one a step lands on is one of them. */
  asks: readonly Section[];
  /** Lands on the Ask under `key` in this request's block. */
  onDecide?: (key: string) => void;
}) {
  const nameOf = useFollowUpName();
  if (!hasDetail(note.detail)) return null;
  const ask = detailAsk(request, note.detail.ask, asks);
  return (
    <WholeAnswer detail={note.detail} base={`${requestDomId(request.id)}-reply-${note.n}-${place}`} data={{ "data-reply-detail": note.n, "data-place": place }}
      by={nameOf(note.by)} at={note.at} replyTo={(note.replyTo ?? []).filter((m) => Number.isInteger(m))}
      aside={<AskEntry ask={ask} onDecide={onDecide} />} />
  );
}

/**
 * The whole answer a task delivered with its short answer (R-134), drawn as a note's is (`ReplyDetail`): the same
 * toggle, opened in place and folded again. It says nothing of deciding: a decision is the request's own Ask, and
 * Confirm done is said beside the delivery. `id` tells this delivery's from another's, and `place` the first look's from
 * the conversation's. A delivery with no whole answer draws nothing.
 */
export function DeliveredDetail({ request, detail, id, place, by, at }: {
  request: ProjectRequest;
  detail: Pick<Detail, "text"> | null | undefined;
  id: string;
  place: "look" | "thread";
  /** Who delivered it, as its record names them; the task's key where none. */
  by: string;
  at: string;
}) {
  const text = typeof detail?.text === "string" && detail.text.trim() ? detail.text : null;
  if (!text) return null;
  const safe = id.replace(/[^A-Za-z0-9_-]/g, "-");
  return (
    <WholeAnswer detail={{ text }} base={`${requestDomId(request.id)}-answer-${safe}-${place}`}
      data={{ "data-answer-detail": id, "data-place": place }} by={by} at={at} replyTo={[]} aside={null} />
  );
}

/** A whole answer's index, toggle and body (`ReplyDetail`, `DeliveredDetail`); `aside` beside its toggle. */
function WholeAnswer({ detail, base, data, by, at, replyTo, aside }: {
  detail: Detail;
  base: string;
  data: Record<string, string | number>;
  by: string;
  at: string;
  replyTo: number[];
  aside: ReactNode;
}) {
  const language = useLanguage();
  const t = replyDetailText(language);
  const timeDisplay = useTimeDisplay();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const openedAt = useRef<number | null>(null);
  const restore = useRef<{ scroller: HTMLElement | null; top: number } | null>(null);
  const uid = useId();
  // Read once for each text, so that drawing it again with the same words keeps it, and a selection in it (YN-299).
  let rawUi: string | null = null;
  if (detail.ui && typeof detail.ui === "object") {
    try {
      rawUi = JSON.stringify(detail.ui);
    } catch {
      rawUi = null;
    }
  }
  const ui = useMemo(() => (rawUi === null ? null : readUi(rawUi)), [rawUi]);
  useLayoutEffect(() => {
    const was = restore.current;
    const button = toggle.current;
    if (open || !was || !button) return;
    restore.current = null;
    const moved = button.getBoundingClientRect().top - was.top;
    if (was.scroller && Math.abs(moved) > 0.5) was.scroller.scrollTop += moved;
    button.focus({ preventScroll: true });
  }, [open]);
  const points = (Array.isArray(detail.points) ? detail.points : []).filter((point) => Number.isInteger(point?.n) && typeof point.title === "string")
    .sort((a, b) => a.n - b.n);
  const kinds = detailKinds(ui && "spec" in ui ? ui.spec : null);
  const bodyId = `${base}-body${uid.replace(/:/g, "")}`;
  const label = [t.whole, points.length ? t.points(points.length) : "", kinds.length ? t.holds(kinds.map((kind) => t.kinds[kind])) : ""]
    .filter(Boolean).join(" · ");
  const show = () => {
    openedAt.current = toggle.current?.getBoundingClientRect().top ?? null;
    setOpen(true);
  };
  // From its foot or with Escape: back where the toggle was as it opened. From the toggle: where the reader is.
  const hide = (back: boolean) => {
    const button = toggle.current;
    restore.current = back && button ? { scroller: scrollerOf(button), top: openedAt.current ?? button.getBoundingClientRect().top } : null;
    setOpen(false);
  };
  const escape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    hide(true);
  };
  return (
    <div className="reply-detail" {...data} data-open={open ? "" : undefined}>
      <ReplyIndex points={points} />
      <div className="reply-tools">
        <button ref={toggle} type="button" className="talk-link reply-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined}
          onClick={() => (open ? hide(false) : show())}>
          <ChevronRight size={12} className="chev" aria-hidden="true" />
          {open ? t.hide : label}
        </button>
        {aside}
      </div>
      {open && (
        <section id={bodyId} className="reply-body" role="region" aria-label={t.region} tabIndex={-1} onKeyDown={escape}>
          {typeof detail.text === "string" && detail.text.trim() && <BriefMarkdown text={detail.text} />}
          {ui && ("spec" in ui ? (
            <div className="reply-ui">
              <ShownResult spec={ui.spec} raw={ui.raw} identity={`${base}-ui`} selectable={false} onEscape={() => hide(true)} />
            </div>
          ) : (
            <div className="reply-ui">
              <ResultUnavailable kind={ui.problem.code === "display_only" ? "acts" : "format"} raw={ui.raw} problem={ui.problem} />
            </div>
          ))}
          {points.length > 0 && (
            <ol className="reply-points">
              {points.map((point) => {
                const verdict = point.verdict === "yes" || point.verdict === "later" || point.verdict === "no" ? point.verdict : null;
                return (
                  <li key={point.n} id={`${base}-${point.n}`} className="reply-point" data-verdict={verdict ?? "none"}>
                    <h4 className="reply-point-title">
                      <PointNumber n={point.n} className="reply-point-n" />
                      <span className="reply-point-words">
                        {point.title}
                        {verdict && <span className="reply-verdict" data-verdict={verdict}>{t.groups[verdict]}</span>}
                      </span>
                    </h4>
                    {typeof point.text === "string" && <BriefMarkdown text={point.text} />}
                  </li>
                );
              })}
            </ol>
          )}
          <footer className="reply-foot">
            <span>
              {replyTo.length ? `${t.repliesTo(replyTo)} · ` : ""}
              {by} · <time dateTime={at}>{absolute(at, timeDisplay)}</time>
            </span>
            <button type="button" className="talk-link reply-hide" onClick={() => hide(true)}>
              {t.hide}
            </button>
          </footer>
        </section>
      )}
    </div>
  );
}
