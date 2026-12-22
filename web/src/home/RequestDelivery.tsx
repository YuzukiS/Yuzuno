import { Fragment } from "react";
import { strings, useLanguage } from "../i18n";
import { useTimeDisplay } from "../time-preferences";
import { Tip, TipText } from "../Tip";
import { recoveryClass, recoveryText } from "../review-recovery";
import { absolute, relative } from "./format";
import type { BlockDelivery, DeliveryItem, DeliveryLine, DeliveryStage } from "./request-delivery";

/**
 * A request's delivery line (YN-274, R-88), under the bar of what its Agents marked done: each PR once, its stage in
 * Yuzuno's words and, for an open one, when Yuzuno read it; in English and Simplified Chinese. Nothing here is an
 * Agent's words.
 */
export const deliveryText = strings(
  {
    label: "Delivery",
    list: "Delivery, as Yuzuno read it",
    stage: {
      checksFailed: (names: string[]) => (names.length ? `Checks failed: ${names.join(", ")}; needs a fix` : "Checks failed; needs a fix"),
      checksCancelled: () => "Checks were cancelled",
      checksRunning: () => "Checks running",
      checksUnknown: () => "No check results for this commit yet",
      reviewWaiting: () => "Checks passed; waiting for review",
      reviewRunning: () => "Checks passed; review in progress",
      reviewChanges: () => "Review asked for changes; needs a fix",
      reviewUnfinished: () => "Review did not finish",
      mergeReady: () => "Checks and review passed; waiting to merge",
      queued: () => "In the merge queue",
      queuePaused: () => "In the merge queue; the queue is paused",
      queueStopped: () => "The merge queue stopped",
      open: () => "Not merged",
      merged: () => "Merged; install not verified",
      notInstalled: () => "Merged; not in the version you run",
      installed: () => "Installed",
    } as Record<DeliveryStage, (names: string[]) => string>,
    draft: "Draft",
    findings: (parts: string[]) => ` (${parts.join(", ")})`,
    reason: (reason: string) => ` (${reason})`,
    earlier: " · the last review was of an earlier commit",
    olderCore: " · this Core does not report checks or review",
    checked: (ago: string) => `Yuzuno read it ${ago}`,
    stale: "may be out of date",
    readFailed: "the last read failed",
    join: ", ",
  },
  {
    label: "交付",
    list: "交付，由 Yuzuno 核对",
    stage: {
      checksFailed: (names) => (names.length ? `自动检查没过：${names.join("、")} 失败，待修复` : "自动检查没过，待修复"),
      checksCancelled: () => "自动检查被取消",
      checksRunning: () => "自动检查在跑",
      checksUnknown: () => "这个提交的检查结果还没拿到",
      reviewWaiting: () => "检查已过，等待审查",
      reviewRunning: () => "检查已过，审查进行中",
      reviewChanges: () => "审查要求修改，待修复",
      reviewUnfinished: () => "审查没有完成",
      mergeReady: () => "检查和审查已过，等合入",
      queued: () => "在合并队列中",
      queuePaused: () => "在合并队列中，队列已暂停",
      queueStopped: () => "合并队列停下",
      open: () => "未合入",
      merged: () => "已合入，安装待核实",
      notInstalled: () => "已合入，你运行的版本还没有",
      installed: () => "已装",
    },
    draft: "草稿",
    findings: (parts) => `（${parts.join("、")}）`,
    reason: (reason) => `（${reason}）`,
    earlier: " · 上一轮审查针对旧提交",
    olderCore: " · 这个 Core 版本不提供检查和审查",
    checked: (ago) => `Yuzuno 核对于 ${ago}`,
    stale: "可能已过期",
    readFailed: "上次读取失败",
    join: "、",
  },
);

/** How a stage reads at a glance: a fix needed, something running, waiting on someone, or delivered. */
const TONE: Record<DeliveryStage, "fix" | "run" | "wait" | "done"> = {
  checksFailed: "fix", reviewChanges: "fix", queueStopped: "fix", reviewUnfinished: "fix", checksCancelled: "fix",
  checksRunning: "run", reviewRunning: "run", queued: "run",
  checksUnknown: "wait", reviewWaiting: "wait", queuePaused: "wait", mergeReady: "wait", open: "wait", merged: "wait", notInstalled: "wait",
  installed: "done",
};

type Text = ReturnType<typeof deliveryText>;

/** An open PR's stage in words, with what the facts add: the failed checks, the blocking findings, why the queue stopped. */
export function stageWords(item: DeliveryItem, t: Text, r: ReturnType<typeof recoveryText> = recoveryText("en")) {
  let words = t.stage[item.stage](item.failed);
  // YN-291: a review that stopped on a known failure says why, and what to do.
  if (item.stage === "reviewUnfinished" && item.stopped) {
    const cls = recoveryClass(item.stopped.class);
    words = r.stopped(r.reason[cls], r.recovery[cls]);
  }
  if (item.stage === "reviewChanges" && item.blocking.length) words += t.findings(item.blocking.map(([p, n]) => `${p}×${n}`));
  if (item.stage === "queueStopped" && item.reason) words += t.reason(item.reason);
  if (item.stage === "reviewWaiting" && item.earlierReview) words += t.earlier;
  if (item.stage === "open" && !item.pr.delivery) words += t.olderCore;
  return item.draft ? `${t.draft} · ${words}` : words;
}

/** When Yuzuno read an open PR, its absolute time in the tip, and whether that may be out of date. */
function Checked({ item, t }: { item: DeliveryItem; t: Text }) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const ago = relative(item.at, language);
  if (!ago) return null;
  const notes = [item.readFailed ? t.readFailed : null, item.stale ? t.stale : null].filter(Boolean);
  return (
    <Tip content={<TipText title={absolute(item.at, time)} />} describe={false}>
      <span className="request-delivery-at" data-stale={item.stale ? "" : undefined}>
        <time dateTime={item.at!}>{t.checked(ago)}</time>
        {notes.length > 0 && ` · ${notes.join(" · ")}`}
      </span>
    </Tip>
  );
}

function Line({ line, t }: { line: DeliveryLine; t: Text }) {
  const first = line.items[0];
  const r = recoveryText(useLanguage());
  return (
    <li data-stage={line.stage} data-tone={TONE[line.stage]}>
      <span className="request-delivery-mark" aria-hidden="true" />
      <span className="request-delivery-text">
        {line.items.map((item, i) => (
          <Fragment key={item.key}>
            {i > 0 && t.join}
            <Tip content={item.pr.title ? <TipText title={item.pr.title} /> : null}>
              <a href={item.pr.url} target="_blank" rel="noreferrer">#{item.pr.number}</a>
            </Tip>
          </Fragment>
        ))}{" "}
        {stageWords(first, t, r)}
      </span>
      {line.items.length === 1 && first.at && <Checked item={first} t={t} />}
    </li>
  );
}

/** The delivery line: its label, as the bar's beside it, then one row per open PR and per stage of merged ones. */
export function DeliveryRow({ delivery }: { delivery: BlockDelivery }) {
  const t = deliveryText(useLanguage());
  return (
    <div className="request-delivery">
      <span className="request-delivery-label">{t.label}</span>
      <ul aria-label={t.list}>
        {delivery.lines.map((line) => <Line key={`${line.stage}:${line.items[0].key}`} line={line} t={t} />)}
      </ul>
    </div>
  );
}
