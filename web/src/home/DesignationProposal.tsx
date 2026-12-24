// A lead's proposal to designate one routing candidate, one model, for one dispatch of a task (R-112 M9), shown whole
// on its Ask: the task, the candidate with its tool and model, why, the mode and what it leads to when the candidate
// can't be given, until when it can be approved and used, and the routing policy's version it names. Only the user's
// "approve" on this version approves it, for one executor; their words, a note or a message never do. Core checked
// it as it was written and checks it all again when the lead dispatches; nothing here decides anything.
import { useEffect, useState } from "react";
import { strings, useLanguage, type Language } from "../i18n";
import { useTimeDisplay } from "../time-preferences";
import { proposalExpired, proposalOf, relabelAnswer, type DesignationMode, type DesignationProposal as Proposal, type DesignationReplyId } from "../designation";
import { repliedThenUpdated } from "./brief-layout";
import { absolute, relative } from "./format";
import type { Section } from "./types";

const harnessNames: Record<string, string> = { codex: "Codex", claude: "Claude Code", opencode: "OpenCode", dsh: "DeepSeek Harness" };

export const proposalText = strings({
  head: "A lead proposes a model for one dispatch",
  task: "Task",
  candidate: "Model",
  defaultModel: "its default model",
  candidateId: (id: string) => `candidate ${id}`,
  mode: "Mode",
  modes: { preferred: "Preferred: if unavailable, choose automatically", required: "Required: if unavailable, stop the dispatch" } as Record<DesignationMode, string>,
  unavailable: "If this model is unavailable",
  leads: {
    preferred: "Routing chooses as it would without one. Where it chooses another, the task names it and why; an executor made without routing in the end keeps the designation only in its dispatch materials.",
    required: "The dispatch is stopped and the approval isn't used. An executor queued for it that can't have it any more doesn't start: Core rebuilds it once, then blocks the task.",
  } as Record<DesignationMode, string>,
  why: "Why",
  until: "Valid until",
  expiresIn: (when: string, rel: string) => `${when} (${rel})`,
  expired: (when: string) => `${when} (expired)`,
  policy: "Routing policy",
  version: (n: number) => `version ${n}`,
  once: "Only choosing Approve approves it, for one executor of the lead's next dispatch of this task. Your words, a note or a message approve nothing. Routing's order stays as it is, and Core checks it all again when the lead dispatches.",
  expiredNote: "Its time is up: an approval now couldn't be used. The lead can propose it again.",
  // The two replies, by their ids, in Core's meaning (whatever the lead labelled them).
  approve: "Approve this designation",
  // A reply's choice and the user's words on one line.
  join: ": ",
  approveDetail: "The lead's next dispatch of this task may use it, once.",
  decline: "Decline: no designation",
  declineDetail: "The lead dispatches as routing chooses, or proposes another.",
  wordsWithChoice: "Words go with your choice; alone they approve nothing. To ask first, use “Wait, what?”.",
  lapsed: "Its time ran out while it was open here: your approval wasn't sent, and can't be now. You can still decline, or ask the lead with “Wait, what?” to propose it again.",
  answered: "Your answer is to the proposal as it was when you answered. If the lead edits it after that, an approval of the earlier version can't be used: it needs a new answer.",
  editedAfter: "Edited after your answer: an approval of the earlier version can't be used. Read it again and answer the new version if it still asks.",
}, {
  head: "负责人提议：为一次派发指定模型",
  task: "任务",
  candidate: "模型",
  defaultModel: "它的默认模型",
  candidateId: (id) => `候选 ${id}`,
  mode: "模式",
  modes: { preferred: "优先：不可用时自动选择", required: "必须：不可用时停止派发" },
  unavailable: "模型不可用时",
  leads: {
    preferred: "按没有指定时的路由自动选择。路由改选别的候选时，任务上会写明改选了谁、为什么；最终未经路由创建的执行者，这条指定只记在它的派发材料里。",
    required: "停止派发，批准也不消耗。已排队的执行者之后不可用，就不启动：Core 重建一次，仍不行就把任务标为受阻。",
  },
  why: "理由",
  until: "有效至",
  expiresIn: (when, rel) => `${when}（${rel}）`,
  expired: (when) => `${when}（已过期）`,
  policy: "路由策略",
  version: (n) => `第 ${n} 版`,
  once: "只有选「批准」才算批准，并且只用于负责人下一次派发这个任务时的一个执行者。你写的文字、备注或消息都不算批准。路由顺序不变；负责人派发时，Core 会再全部核对一遍。",
  expiredNote: "已过有效期：现在批准也用不了。负责人可以重新提议。",
  approve: "批准这次指定",
  join: "：",
  approveDetail: "负责人下一次派发这个任务时可以用它一次。",
  decline: "拒绝：不指定",
  declineDetail: "负责人按路由照常派发，或另提一个。",
  wordsWithChoice: "文字只随选项一起发送，单独发送不算批准；想先问清楚，用「Wait, what?」。",
  lapsed: "停留期间已过有效期：你的批准没有发送，现在也不能再发送。仍可以拒绝，或用「Wait, what?」请负责人重新提议。",
  answered: "你的答复只对应你答复时的这一版提议。负责人若在那之后修改了它，对旧版的批准就不能再用，需要重新答复。",
  editedAfter: "你答复后负责人修改过它：对旧版的批准不能再用。请重新阅读；若它仍在询问，就答复新版。",
});

/** Whether a proposal's time is up, said again the moment it is (R-112 M9): a page left open past it shows its approve
 * as one that can't be used, rather than as it was when drawn. `recheck` reads the clock again at once, for a send. */
export function useProposalExpired(p: Proposal | null, now?: number): { expired: boolean; recheck: () => boolean } {
  const [tick, setTick] = useState(0);
  const expired = !!p && proposalExpired(p, now ?? Date.now());
  const at = p ? Date.parse(p.expiresAt) : NaN;
  useEffect(() => {
    if (!p || expired || !Number.isFinite(at)) return;
    // Just after it, as a timer may fire a little early; a far one in steps a timer can hold.
    const wait = Math.min(Math.max(at - Date.now(), 0) + 25, 2 ** 31 - 1);
    const timer = window.setTimeout(() => setTick((n) => n + 1), wait);
    return () => window.clearTimeout(timer);
    // The proposal by its time: a new object for the same one each render changes nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, expired, tick]);
  return {
    expired,
    recheck: () => {
      const now = !!p && proposalExpired(p, Date.now());
      if (now !== expired) setTick((n) => n + 1);
      return now;
    },
  };
}

/** An answered designation Ask with its two replies said as Core took them, by id, in `language`: for every place that
 * shows the reply (its line, record, other options and copied text). Any other Ask is as it was. */
export const answeredByChoice = <A extends NonNullable<Section["ask"]>>(ask: A, language: Language): A => {
  const t = proposalText(language);
  return relabelAnswer(ask, { approve: t.approve, decline: t.decline }, t.join);
};

/** Such a reply as one line, as Core writes a reply's text (`label: words`), with the label by the id chosen. */
export const designationReplyText = (said: { choice: DesignationReplyId; text: string | null }, language: Language) =>
  [proposalText(language)[said.choice], said.text].filter(Boolean).join(proposalText(language).join);

/** The proposal's facts, above its reply; nothing for an ask that is none. */
export function DesignationProposal({ section, now = Date.now() }: { section: Section; now?: number }) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const t = proposalText(language);
  const p = proposalOf(section.ask);
  const { expired } = useProposalExpired(p, now);
  if (!p) return null;
  const when = absolute(p.expiresAt, time) || p.expiresAt;
  const rows: [string, string, string][] = [
    ["task", t.task, p.taskId],
    ["candidate", t.candidate, `${harnessNames[p.harness] ?? p.harness} · ${p.model ?? t.defaultModel} · ${t.candidateId(p.candidateId)}`],
    ["mode", t.mode, t.modes[p.mode]],
    ["unavailable", t.unavailable, t.leads[p.mode]],
    ["why", t.why, p.reason],
    ["until", t.until, expired ? t.expired(when) : t.expiresIn(when, relative(p.expiresAt, language, now))],
    ["policy", t.policy, t.version(p.policyVersion)],
  ];
  return (
    <div className="home-designation" data-designation-mode={p.mode} data-expired={expired || undefined}>
      <p className="home-designation-head">{t.head}</p>
      <dl className="home-designation-facts">
        {rows.map(([id, label, value]) => (
          <div key={id} data-fact={id}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className="home-note home-designation-once">{t.once}</p>
      {expired && section.ask?.state === "open" && <p className="home-note home-designation-expired" role="status">{t.expiredNote}</p>}
      {/* Answered: to that version only. Edited since, an approval of it can't be used (Core asks the version answered). */}
      {section.ask && section.ask.state !== "open" && (
        repliedThenUpdated(section)
          ? <p className="home-note home-designation-edited" role="note">{t.editedAfter}</p>
          : <p className="home-note home-designation-answered">{t.answered}</p>
      )}
    </div>
  );
}
