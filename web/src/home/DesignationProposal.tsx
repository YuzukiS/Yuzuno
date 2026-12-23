// A lead's proposal to designate one routing candidate, one model, for one dispatch of a task (R-112 M9), shown whole
// on its Ask: the task, the candidate with its tool and model, why, the mode and what it leads to when the candidate
// can't be given, until when it can be approved and used, and the routing policy's version it names. Only the user's
// "approve" on this version approves it, for one executor; their words, a note or a message never do. Core checked
// it as it was written and checks it all again when the lead dispatches; nothing here decides anything.
import { strings, useLanguage } from "../i18n";
import { useTimeDisplay } from "../time-preferences";
import { proposalExpired, proposalOf, type DesignationMode } from "../designation";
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
  modes: { preferred: "Preferred", required: "Required" } as Record<DesignationMode, string>,
  unavailable: "If it can't be given",
  leads: {
    preferred: "Routing chooses as it would without one; the task shows where the executor went and why.",
    required: "The dispatch is refused and nothing is used. An executor queued for it that can't be given it any more doesn't start: Core rebuilds it once, then blocks the task.",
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
  approveDetail: "The lead's next dispatch of this task may use it, once.",
  decline: "Decline: no designation",
  declineDetail: "The lead dispatches as routing chooses, or proposes another.",
  wordsWithChoice: "Words go with your choice; alone they approve nothing. To ask first, use “Wait, what?”.",
}, {
  head: "负责人提议：为一次派发指定模型",
  task: "任务",
  candidate: "模型",
  defaultModel: "它的默认模型",
  candidateId: (id) => `候选 ${id}`,
  mode: "模式",
  modes: { preferred: "优先", required: "必须" },
  unavailable: "给不了时",
  leads: {
    preferred: "按没有指定时的路由来选；任务上会显示执行者实际去了哪里、为什么。",
    required: "不派发，批准也不消耗。已排队的执行者之后给不了，就不启动：Core 重建一次，仍不行就把任务标为受阻。",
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
  approveDetail: "负责人下一次派发这个任务时可以用它一次。",
  decline: "拒绝：不指定",
  declineDetail: "负责人按路由照常派发，或另提一个。",
  wordsWithChoice: "文字只随选项一起发送，单独发送不算批准；想先问清楚，用「Wait, what?」。",
});

/** The proposal's facts, above its reply; nothing for an ask that is none. */
export function DesignationProposal({ section, now = Date.now() }: { section: Section; now?: number }) {
  const language = useLanguage();
  const time = useTimeDisplay();
  const t = proposalText(language);
  const p = proposalOf(section.ask);
  if (!p) return null;
  const expired = proposalExpired(p, now);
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
    </div>
  );
}
