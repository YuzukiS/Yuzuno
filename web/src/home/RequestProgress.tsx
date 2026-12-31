import { useCallback, useContext, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { usePresence } from "./disclosure";
import { RequestProgressMenu } from "./RequestProgressMenu";
import { strings, useLanguage } from "../i18n";
import { Tip, TipText } from "../Tip";
import { CardAgents } from "./card-responsible";
import { relative } from "./format";
import type { RequestPull, RouteAgent } from "./project-talk-api";
import { talkText } from "./talk-text";
import {
  barCells, barColumns, barNow, type BarCell, type BlockNext, type BlockNow, type BlockState, type FollowUpTo, type PullFact, type RequestBlock,
  type Segment, type Who,
} from "./request-blocks";

/**
 * A request block's first look by outcome (R-38 §2.2, §3): its status label, its bar of outcomes (or its task's own
 * progress), its one next step, and the line under them; in English and Simplified Chinese. Every word here is
 * drawn from Core's facts or the author's own Plan; nothing is guessed.
 */
export const progressText = strings(
  {
    state: {
      done: "Done", deliveryFailed: "Not delivered", unconfirmed: "Delivery not confirmed", decide: "Your decision", check: "Your check",
      followUp: "Waiting for a reply", accept: "For you to accept", condition: "Waiting on a condition", team: "Team on it", going: "In progress",
      frontDesk: "With the front desk",
    } as Record<BlockState, string>,
    /** Followed up and replied, nothing delivered since (R-61): not the user's to accept until something new is. */
    redo: "Waiting for a new delivery",
    /** A follow-up's words (R-45 §3.2): the project replies, never an Agent by name (the user's choice on YN-233). */
    follow: {
      resend: "Send again",
      deskTip: (who: string) => `The project's front desk: ${who}`,
      toTip: (names: string) => `Delivered to: ${names}`,
      list: (names: string[]) => names.join(", "),
    },
    segment: {
      available: "usable", done: "done", merged: "merged · install not verified", doing: "in progress", blocked: "waiting on a condition", todo: "not started",
    } as Record<Segment["state"], string>,
    /** A step of its author's Plan not begun (R-55 §4 rule 7): a plan, not counted as done. */
    planned: "planned",
    label: {
      done: (n: number, m: number) => `Done ${n}/${m}`,
      /** Beside a delivery line (YN-274): the outcomes its Agents marked done, apart from delivering them. */
      features: (n: number, m: number) => `Features done ${n}/${m}`,
      usable: (k: number) => `usable ${k}`,
      merged: (k: number) => `${k} merged · install not verified`,
    },
    pull: {
      installed: (n: number) => `#${n} installed`,
      merged: (n: number) => `#${n} merged · install not verified`,
      draft: (n: number) => `#${n} draft`,
      closed: (n: number) => `#${n} closed, not merged`,
      open: (n: number) => `#${n} not merged`,
      unlinked: (n: number) => `#${n} not linked to the task`,
      ambiguous: (n: number) => `#${n} shared by several repositories, not verifiable`,
    },
    bar: (label: string, parts: string[]) => `${label}. ${parts.join("; ")}`,
    part: (name: string, state: string, count: number) => `${name}${count > 1 ? ` and ${count - 1} more` : ""}: ${state}`,
    /** The line under a bar (R-113 §2.1): the others in progress, or, none in progress, what it waits on. */
    current: {
      more: (n: number) => `+${n} in progress`,
      waiting: "Waiting on a condition",
      moreWaiting: (n: number) => `+${n} waiting`,
    },
    detail: (name: string, state: string, detail: string | null) => `${name} — ${state}${detail ? `: ${detail}` : ""}`,
    asking: "has one for you",
    factJoin: "; ",
    next: "Next",
    step: (who: string, step: string) => (who ? `${who}: ${step}` : step),
    nextAccept: "Confirm it done, or follow up",
    nextElsewhere: (task: string, home: number) => `${task} has one for you ↑ under R-${home}`,
    show: "Show →",
    installedRelease: (release: string) => `Installed ${release}`,
    mergedAfter: (n: number) => `${n} merged ${n === 1 ? "PR" : "PRs"} linked to this project ${n === 1 ? "is" : "are"} not in this version`,
    fact: {
      merged: (prs: number[]) => `${prs.map((n) => `#${n}`).join(", ")} merged`,
      result: (task: string) => `${task} reported a result`,
      ended: (task: string) => `${task} ended`,
      followUp: (n: number) => `you followed up ${n === 1 ? "once" : `${n} times`}`,
    },
    followUp: "↩ Follow up",
    details: (got: number, left: number) => `Details: ${got} got · ${left} left`,
    detailsPlain: "Details",
    evidence: (parts: string[]) => `Evidence: ${parts.join(" · ")}`,
    evidencePart: { prs: (n: number) => `PRs ${n}`, delivered: (n: number) => `delivered ${n}`, answered: (n: number) => `answered ${n}` },
    by: (name: string, time: string) => `${name}, ${time}`,
    got: "Got",
    left: "Left",
    relay: "Planned hand-offs after this",
    installed: "Installed (commit verified)",
    pending: "Merged · install not verified",
    open: "Not merged yet",
    updated: "Updated",
  },
  {
    state: {
      done: "已完成", deliveryFailed: "送达失败", unconfirmed: "未确认送达", decide: "等你决定", check: "等你检查", followUp: "等回复", accept: "等你验收", condition: "等条件",
      team: "团队在办", going: "进行中", frontDesk: "前台在看",
    },
    redo: "等新交付",
    follow: {
      resend: "再发一次",
      deskTip: (who) => `项目的前台：${who}`,
      toTip: (names) => `送达：${names}`,
      list: (names) => names.join("、"),
    },
    segment: { available: "可用", done: "完成", merged: "已合入 · 安装待核实", doing: "在做", blocked: "等条件", todo: "未开始" },
    planned: "计划",
    label: {
      done: (n, m) => `完成 ${n}/${m}`,
      features: (n, m) => `功能已完成 ${n}/${m}`,
      usable: (k) => `可用 ${k}`,
      merged: (k) => `${k} 项已合入 · 安装待核实`,
    },
    pull: {
      installed: (n) => `#${n} 已装`,
      merged: (n) => `#${n} 已合入 · 安装待核实`,
      draft: (n) => `#${n} 草稿`,
      closed: (n) => `#${n} 已关闭、未合入`,
      open: (n) => `#${n} 未合入`,
      unlinked: (n) => `#${n} 任务没有关联这个 PR`,
      ambiguous: (n) => `#${n} 有多个仓库同号，无法核实`,
    },
    bar: (label, parts) => `${label}。${parts.join("；")}`,
    part: (name, state, count) => `${name}${count > 1 ? `等 ${count} 项` : ""}：${state}`,
    current: {
      more: (n) => `另 ${n} 项在做`,
      waiting: "等条件",
      moreWaiting: (n) => `另 ${n} 项等条件`,
    },
    detail: (name, state, detail) => `${name} — ${state}${detail ? `：${detail}` : ""}`,
    asking: "有一项等你",
    factJoin: "；",
    next: "下一步",
    step: (who, step) => (who ? `${who}：${step}` : step),
    nextAccept: "你确认完成，或继续跟进",
    nextElsewhere: (task, home) => `${task}有一项等你 ↑ 在 R-${home} 下`,
    show: "查看 →",
    installedRelease: (release) => `已装 ${release}`,
    mergedAfter: (n) => `当前版本未包含本项目关联的 ${n} 个已合并 PR`,
    fact: {
      merged: (prs) => `${prs.map((n) => `#${n}`).join("、")} 合入`,
      result: (task) => `${task} 交了 1 次结果`,
      ended: (task) => `${task} 已结束`,
      followUp: (n) => `你追问了 ${n} 次`,
    },
    followUp: "↩ 追问",
    details: (got, left) => `明细：已得到 ${got} · 还差 ${left}`,
    detailsPlain: "明细",
    evidence: (parts) => `依据：${parts.join(" · ")}`,
    evidencePart: { prs: (n) => `PR ${n}`, delivered: (n) => `交付 ${n}`, answered: (n) => `已答提问 ${n}` },
    by: (name, time) => `${name} 写于 ${time}`,
    got: "已得到",
    left: "还差",
    relay: "之后的接力（计划）",
    installed: "已装（提交已核实）",
    pending: "已合入 · 安装待核实",
    open: "未合入",
    updated: "有更新",
  },
);

/** The status label (§2.3): a state, never the condition's own words. Waiting for the user is the solid mark. `redo`:
 * followed up and replied, nothing delivered since (R-61). */
export function StateMark({ state, redo = false }: { state: BlockState; redo?: boolean }) {
  const t = progressText(useLanguage());
  return <span className="request-state" data-state={state}>{redo ? t.redo : t.state[state]}</span>;
}

/**
 * The label beside a bar: done n of m, whatever kind of work, and apart from it what Core verified usable in the
 * release and what merged with its install not verified (the lead's rule on YN-227, comment 12387). An Agent's Plan
 * above a delivery line counts its features done (YN-274, R-88), the line below saying what delivering them lacks.
 */
function barLabel(now: BlockNow & { kind: "bar" }, t: ReturnType<typeof progressText>, features: boolean) {
  return [(features ? t.label.features : t.label.done)(now.done, now.total), now.available ? t.label.usable(now.available) : null,
    now.merged ? t.label.merged(now.merged) : null]
    .filter(Boolean)
    .join(" · ");
}

/** A segment's state in words: a step of its author's Plan not begun is planned (R-55 §4 rule 7). */
const stateWord = (state: Segment["state"], plan: boolean | undefined, t: ReturnType<typeof progressText>) =>
  state === "todo" && plan ? t.planned : t.segment[state];

/** What is known of one PR a step names. */
function pullFact(fact: PullFact, t: ReturnType<typeof progressText>) {
  if (fact.kind !== "linked") return t.pull[fact.kind](fact.number);
  const { pr } = fact;
  if (pr.state === "merged") return pr.installed === true ? t.pull.installed(fact.number) : t.pull.merged(fact.number);
  return t.pull[pr.state === "draft" ? "draft" : pr.state === "closed" ? "closed" : "open"](fact.number);
}

/** A step's detail and the facts of its PRs, as one line's tail. */
function detailOf(segment: Pick<Segment, "detail" | "facts">, t: ReturnType<typeof progressText>) {
  const parts = [segment.detail, ...segment.facts.map((fact) => pullFact(fact, t))].filter(Boolean);
  return parts.length ? parts.join(t.factJoin) : null;
}

/**
 * One compact trigger (R-113 §2.2): the bar and, under it, the step it is on, one button and one tab stop, its popup
 * anchored under both. The popup lists the outcomes in plan order even when the bar groups segments, the ones the line
 * names lit, and leads to the request's progress in its conversation (`onHistory`).
 */
export function ProgressBar({ now, dim, features = false, onHistory }: {
  now: BlockNow & { kind: "bar" }; dim: boolean; features?: boolean; onHistory: () => void;
}) {
  const t = progressText(useLanguage());
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  // In over small, out over exit-small before it goes (R-126 M-08).
  const popup = usePresence(open);
  const anchor = useRef<HTMLButtonElement>(null);
  const id = useId();
  const cells = barCells(now.segments);
  const label = barLabel(now, t, features);
  const current = barNow(now);
  const stateOf = (cell: BarCell) => `${stateWord(cell.state, cell.segments[0].plan, t)}${cell.segments.some((s) => s.asking) ? ` · ${t.asking}` : ""}`;
  const parts = cells.map((cell) => t.part(cell.segments[0].name, stateOf(cell), cell.segments.length));
  return (
    <>
      <button type="button" ref={anchor} className="request-progress" data-dim={dim ? "" : undefined}
        aria-label={t.bar(label, parts)} aria-expanded={open} aria-controls={open ? id : undefined} aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          }
        }}>
        <span className="request-bar">
          <span className="request-bar-label">{(features ? t.label.features : t.label.done)(now.done, now.total)}</span>
          <span className="request-bar-cells" style={{ "--bar-columns": barColumns(cells.length) } as CSSProperties} aria-hidden="true">
            {cells.map((cell) => (
              <span key={cell.key} className="request-bar-seg" data-state={cell.state}
                data-asking={cell.segments.some((s) => s.asking) ? "" : undefined} />
            ))}
          </span>
          <ChevronDown size={15} aria-hidden="true" />
        </span>
        {current && (
          <span className="request-bar-now" data-state={current.state}>
            <span className="request-bar-seg" data-state={current.state} aria-hidden="true" />
            {current.state === "blocked" && <span className="request-bar-now-state">{t.current.waiting} ·</span>}
            <span className="request-bar-now-title">{current.segment.name}</span>
            {current.more > 0 && (
              <span className="request-bar-now-more">
                · {current.state === "doing" ? t.current.more(current.more) : t.current.moreWaiting(current.more)}
              </span>
            )}
          </span>
        )}
        {/* Every step at a glance, in place of the line above, where a wide card's side has the room (R-133,
            request-blocks.css); the button's label says them, and its popup lists them to read. */}
        <span className="request-bar-steps" aria-hidden="true">
          {now.segments.map((s) => (
            <span key={s.id} className="request-bar-step" data-state={s.state} data-now={current?.segment === s ? "" : undefined}>
              <span className="request-bar-seg" data-state={s.state} data-asking={s.asking ? "" : undefined} />
              <span className="request-bar-step-name">{s.name}</span>
              <span className="request-bar-step-state">{stateWord(s.state, s.plan, t)}{s.asking && ` · ${t.asking}`}</span>
            </span>
          ))}
        </span>
      </button>
      {popup.drawn && (
        <RequestProgressMenu anchor={anchor} id={id} label={label} leaving={popup.leaving} onClose={close} onHistory={() => {
          close();
          onHistory();
        }}>
          <ol className="request-outcomes">
            {now.segments.map((s) => (
              <li key={s.id} data-state={s.state} data-now={current && s.plan && s.state === current.state ? "" : undefined}
                aria-current={current?.segment === s ? "step" : undefined}>
                <span className="request-bar-seg" data-state={s.state} aria-hidden="true" />
                <div>
                  <strong>{s.name}</strong>
                  <span>{stateWord(s.state, s.plan, t)}{s.asking && ` · ${t.asking}`}</span>
                  {s.detail && <p>{s.detail}</p>}
                  {s.facts.map((fact) => (
                    <p key={fact.number}>{fact.kind === "linked" && fact.pr.url
                      ? <a href={fact.pr.url} target="_blank" rel="noopener noreferrer">{pullFact(fact, t)}</a>
                      : pullFact(fact, t)}</p>
                  ))}
                </div>
              </li>
            ))}
          </ol>
        </RequestProgressMenu>
      )}
    </>
  );
}

/** The one next step (§2.3); an open Ask is the first look itself, so it has no line. */
export function NextLine({ next, onShowBlock, showLabel = true }: { next: BlockNext; onShowBlock: (n: number) => void; showLabel?: boolean }) {
  const t = progressText(useLanguage());
  const agents = useContext(CardAgents);
  const name = (who: Who | null) => (who ? agents.get(who.agentId)?.name || who.name : "");
  if (next.kind === "ask") return null;
  let text: string;
  switch (next.kind) {
    case "accept":
      text = t.nextAccept;
      break;
    case "elsewhere":
      text = t.nextElsewhere(next.task, next.home);
      break;
    case "condition":
      text = next.text;
      break;
    case "step":
      text = t.step(name(next.who), next.text);
      break;
  }
  return (
    <p className="request-next" data-kind={next.kind}>
      {showLabel && <span className="request-next-label">{t.next}</span>}
      <span className="request-next-text">{text}</span>
      {next.kind === "elsewhere" && (
        <button type="button" className="talk-link" onClick={() => onShowBlock(next.home)}>
          {t.show}
        </button>
      )}
    </p>
  );
}

/** One PR of the evidence: its number and title, linked, and when it merged. */
function PullLine({ pr }: { pr: RequestPull }) {
  const language = useLanguage();
  return (
    <li>
      <a href={pr.url} target="_blank" rel="noreferrer">#{pr.number}</a> {pr.title ?? ""}
      {pr.mergedAt && <span className="request-evidence-at"> · {relative(pr.mergedAt, language)}</span>}
    </li>
  );
}

/** The evidence, unfolded (§2.6): the PRs by whether the release has them, by commit only. */
export function EvidenceList({ block }: { block: RequestBlock }) {
  const t = progressText(useLanguage());
  const groups = [
    ["installed", t.installed, block.evidence.installed],
    ["pending", t.pending, block.evidence.pending],
    ["open", t.open, block.evidence.open],
  ] as const;
  return (
    <div className="request-evidence">
      {groups.filter(([, , prs]) => prs.length).map(([key, title, prs]) => (
        <section key={key} data-evidence={key}>
          <h4>{title} {prs.length}</h4>
          <ul>{prs.map((pr) => <PullLine key={`${pr.repository}#${pr.number}`} pr={pr} />)}</ul>
        </section>
      ))}
    </div>
  );
}

/** What a block has and still lacks, by outcome, unfolded under Details. */
export function DetailLists({ block }: { block: RequestBlock }) {
  const t = progressText(useLanguage());
  if (!block.details) return null;
  const list = (title: string, items: NonNullable<RequestBlock["details"]>["got"]) =>
    items.length > 0 && (
      <section>
        <h4>{title} {items.length}</h4>
        <ul>{items.map((item) => <li key={`${item.task}:${item.name}`} data-state={item.state} data-plan={item.plan ? "" : undefined}>
          {t.detail(item.name, stateWord(item.state, item.plan, t), detailOf(item, t))}</li>)}</ul>
      </section>
    );
  const relay = block.details.relay;
  return (
    <div className="request-details">
      {list(t.got, block.details.got)}
      {list(t.left, block.details.left)}
      {/* R-38 §2.2: what its lead plans after these, in order; words only, nothing here is the user's to do now. */}
      {relay.length > 0 && (
        <section data-relay="">
          <h4>{t.relay}</h4>
          <ol className="request-relay">{relay.map((step, i) => <li key={`${step.task}:${i}`} data-state={step.state}>{step.text}</li>)}</ol>
        </section>
      )}
    </div>
  );
}

/**
 * An Agent's name as the page knows it, else as Core named it, else "an Agent" (R-45 §3.2). The words name only the
 * project, which replies to the user (the user's choice on YN-233): a name is said in the tip of "the project" only.
 */
export function useFollowUpName() {
  const agents = useContext(CardAgents);
  const someone = talkText(useLanguage()).someone;
  return (who: FollowUpTo | RouteAgent) => agents.get(who.agentId)?.name || who.name || someone;
}

/** "The project" in the words, its tip saying who that is (R-45 §3.2): the front desk, or whom a follow-up went to. */
export function ProjectWord({ tip, children }: { tip: string; children: ReactNode }) {
  return (
    <Tip content={<TipText title={tip} />}>
      <b className="request-follow-project">{children}</b>
    </Tip>
  );
}
