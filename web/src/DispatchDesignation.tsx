// One dispatch's designated routing candidate (R-112 M9) where the user dispatches a task to a new executor, and what
// became of it on the executor's route. The user's own designation needs no Ask (Core records it `by: user`); a lead's
// is proposed on Home and approved there (DesignationProposal). Shown only where a dispatch can carry one: through
// routing, while it is on, for a template that follows it. Core checks the candidate as it checks any.
import { harnessName as harnessNames, nameOf } from "./executor-routing-text";
import { modelShort, tiersOf, type Candidate, type Harness, type Policy } from "./executor-routing";
import type { ExecutorTemplate, ModelTier } from "./executor-templates";
import { DESIGNATION_MODES, designationOf, notDesignatable, type DesignationInput, type DesignationMode } from "./designation";
import { useId } from "react";
import { strings, useLanguage, type Language } from "./i18n";

export const designationText = strings({
  field: "Model for this dispatch",
  automatic: "Automatic: routing's order",
  notTaking: (kind: string) => `doesn't take ${kind} work`,
  modeLegend: "If this model is unavailable",
  modes: {
    preferred: ["Preferred: if unavailable, choose automatically", "If it's unavailable now, routing chooses as it would without one. Where routing chooses another, the task names it and why; an executor made without routing in the end keeps the designation only in its dispatch materials."],
    required: ["Required: if unavailable, stop the dispatch", "If it's unavailable now, nothing is dispatched and you're told why. An executor queued for it that can't have it any more doesn't start: Core rebuilds it once, then blocks the task."],
  } as Record<DesignationMode, [string, string]>,
  once: "For this dispatch only: routing's order and every other dispatch stay as they are. Core checks it as any candidate: its key or account, quota, time window, machine and permission level.",
  tierMismatch: (kind: string) => `This template asks for ${kind} work, which this candidate doesn't take, so routing won't give it: preferred chooses automatically, required stops the dispatch.`,
  routingOff: "Routing is off, so this dispatch can't be given a model of its own: new executors start with their templates' own settings.",
  fixed: (label: string, harness: string) => `${label} is fixed to ${harness} and isn't routed, so no model can be designated for it.`,
  noCandidate: "Routing has no enabled candidate to designate.",
  unread: (error: string) => `Couldn't read routing, so no model can be designated here: ${error}`,
  tierKind: { strong: "strong", fast: "fast" } as Record<ModelTier, string>,
  // What became of it (the route's `designation`).
  outcomeTitle: "Designated model",
  defaultModel: "its default model",
  modeWord: { preferred: "preferred", required: "required" } as Record<DesignationMode, string>,
  byUser: "by you",
  byLead: (key: string) => `proposed by a lead, approved by you on Home${key ? ` (${key})` : ""}`,
  designated: "Given to this executor.",
  fellChosen: (why: string, name: string) => `Unavailable now (${why}): routing chose ${name} instead.`,
  fellWaiting: (why: string) => `Unavailable now (${why}): the executor waits for a candidate, this one first.`,
  fellRouted: (why: string) => `Unavailable now (${why}): routing chose as it would without one.`,
  stopped: (why: string) => `Unavailable now (${why}). A required model takes no other, so the executor doesn't start: Core rebuilds it once, and if that fails too, blocks the task and tells its dispatcher.`,
  unreadYet: "Routing hasn't read it yet.",
}, {
  field: "本次派发的模型",
  automatic: "自动：按路由顺序",
  notTaking: (kind) => `不接${kind}`,
  modeLegend: "模型不可用时",
  modes: {
    preferred: ["优先：不可用时自动选择", "此刻不可用，就按没有指定时的路由自动选择。路由改选别的候选时，任务上会写明改选了谁、为什么；最终未经路由创建的执行者，这条指定只记在它的派发材料里。"],
    required: ["必须：不可用时停止派发", "此刻不可用，就不派发，并告诉你原因。已排队的执行者之后不可用，就不启动：Core 重建一次，仍不行就把任务标为受阻。"],
  },
  once: "只用于这次派发：路由顺序和其他派发都不变。Core 会像核对其他候选一样核对它：密钥或账号、额度、时段、机器和权限。",
  tierMismatch: (kind) => `这个模板要${kind}，这个候选不接，路由不会给它：优先会自动选择别的，必须则停止派发。`,
  routingOff: "路由关着，这次派发不能单独指定模型：新执行者按模板自己的设置启动。",
  fixed: (label, harness) => `「${label}」固定用 ${harness}，不经过路由，所以不能为它指定模型。`,
  noCandidate: "路由里没有启用的候选可以指定。",
  unread: (error) => `无法读取路由，这里不能指定模型：${error}`,
  tierKind: { strong: "强档", fast: "快档" },
  outcomeTitle: "指定模型",
  defaultModel: "它的默认模型",
  modeWord: { preferred: "优先", required: "必须" },
  byUser: "由你指定",
  byLead: (key) => `负责人提议、你在 Home 批准${key ? `（${key}）` : ""}`,
  designated: "已给这个执行者。",
  fellChosen: (why, name) => `此刻不可用（${why}）：已自动选择 ${name}。`,
  fellWaiting: (why) => `此刻不可用（${why}）：执行者在等候选，先看这个。`,
  fellRouted: (why) => `此刻不可用（${why}）：已按没有指定时的路由自动选择。`,
  stopped: (why) => `此刻不可用（${why}）。必须这个模型，不换别的候选，所以执行者不启动：Core 重建一次，仍不行就把任务标为受阻并告诉派发者。`,
  unreadYet: "路由还没读到它。",
});

const harnessWord = (harness: string) => harnessNames[harness as Harness] ?? harness;

/** The model a dispatch to a new executor may designate, and how (R-112 M9): a select whose first choice, the default,
 * is routing's order, then each enabled candidate; with one chosen, the two modes and what each leads to. Where the
 * dispatch can't carry one (routing off or unread, a fixed template, no enabled candidate) only a line says why, and
 * nothing is sent. */
export function DesignationField({ policy, error, template, generalLabel, value, onChange, disabled = false }: {
  /** The routing policy as read, or null while unread. */
  policy: Policy | null;
  /** Why it couldn't be read. */
  error?: string;
  /** The chosen template; null for a general executor, which follows routing. */
  template: ExecutorTemplate | null;
  generalLabel: string;
  value: DesignationInput | null;
  onChange: (next: DesignationInput | null) => void;
  disabled?: boolean;
}) {
  const language = useLanguage();
  const t = designationText(language);
  // The two modes' radio group, this field's own: a fixed name made one group of every field on the page (two dispatch
  // forms open, say), so a choice in one unchecked the other's and the arrow keys crossed between them. Before any
  // return below, as every hook.
  const group = `designation-mode-${useId()}`;
  const why = notDesignatable(policy, template);
  if (why === "unread") return error ? <p className="collab-hint collab-designation-none" data-designation="unread">{t.unread(error)}</p> : null;
  if (why === "routingOff") return <p className="collab-hint collab-designation-none" data-designation="routingOff">{t.routingOff}</p>;
  if (why === "fixed") {
    return (
      <p className="collab-hint collab-designation-none" data-designation="fixed">
        {t.fixed(template?.label || generalLabel, harnessWord(template?.harness ?? ""))}
      </p>
    );
  }
  if (why === "noCandidate") return <p className="collab-hint collab-designation-none" data-designation="noCandidate">{t.noCandidate}</p>;
  const candidates = policy!.candidates.filter((c) => c.enabled === true);
  const tier = template?.tier;
  const takes = (c: Candidate) => !tier || tiersOf(c).includes(tier);
  const chosen = value ? candidates.find((c) => c.id === value.candidateId) ?? null : null;
  const optionName = (c: Candidate) => {
    const name = nameOf(c);
    const model = c.model && !name.includes(modelShort(c.model)) ? ` · ${c.model}` : "";
    const tierNote = takes(c) ? "" : language === "zh-Hans" ? `（${t.notTaking(t.tierKind[tier!])}）` : ` (${t.notTaking(t.tierKind[tier!])})`;
    return `${name}${model}${tierNote}`;
  };
  return (
    <div className="collab-designation" data-designation="open">
      <label className="collab-field">
        <span>{t.field}</span>
        <select
          value={chosen?.id ?? ""}
          disabled={disabled}
          onChange={(event) => {
            const id = event.target.value;
            onChange(id ? { candidateId: id, mode: value?.mode ?? "preferred" } : null);
          }}
        >
          <option value="">{t.automatic}</option>
          {candidates.map((c) => <option key={c.id} value={c.id}>{optionName(c)}</option>)}
        </select>
      </label>
      {chosen && (
        <>
          <fieldset className="collab-designation-modes">
            <legend>{t.modeLegend}</legend>
            {DESIGNATION_MODES.map((mode) => (
              <label key={mode} className="collab-designation-mode" data-mode={mode}>
                <input
                  type="radio"
                  name={group}
                  value={mode}
                  checked={value?.mode === mode}
                  disabled={disabled}
                  onChange={() => onChange({ candidateId: chosen.id, mode })}
                />
                <span>
                  <strong>{t.modes[mode][0]}</strong>
                  <small>{t.modes[mode][1]}</small>
                </span>
              </label>
            ))}
          </fieldset>
          {!takes(chosen) && <p className="collab-hint collab-designation-warning" role="note">{t.tierMismatch(t.tierKind[tier!])}</p>}
          <p className="collab-hint">{t.once}</p>
        </>
      )}
    </div>
  );
}

/** What became of a dispatch's designation, from its executor's route: which model and how, whose, and whether it was
 * given, fell back (and where the executor went) or stopped, with why. Nothing for a route without one, which is also
 * what an executor made without routing has: its designation is only in its dispatch materials (Core's
 * `route.designation` needs a route), so nothing here says where it went. */
export function DesignationOutcome({ route }: { route: unknown }) {
  const language = useLanguage();
  const d = designationOf(route);
  if (!d) return null;
  return <p className="collab-designation-outcome" data-outcome={d.outcome ?? "unread"}>{designationLine(route, language)}</p>;
}

/** That line's words, for a chip's title too. */
export function designationLine(route: unknown, language: Language): string {
  const d = designationOf(route);
  if (!d) return "";
  const t = designationText(language);
  const model = d.model ?? t.defaultModel;
  const by = d.by === "lead" ? t.byLead(d.approval?.askKey ?? "") : t.byUser;
  const what = language === "zh-Hans"
    ? `${t.outcomeTitle}：${harnessWord(d.harness)} · ${model}（${t.modeWord[d.mode]}，${by}）。`
    : `${t.outcomeTitle}: ${harnessWord(d.harness)} · ${model} (${t.modeWord[d.mode]}, ${by}).`;
  const why = d.reason ?? "";
  const candidates = (route as { candidates?: { id?: string; label?: string; harness?: string; model?: string }[] })?.candidates ?? [];
  const nameOfChosen = (id: string) => {
    const c = Array.isArray(candidates) ? candidates.find((x) => x?.id === id) : undefined;
    return c?.label?.trim() || [c?.harness && harnessWord(c.harness), c?.model && modelShort(c.model)].filter(Boolean).join(" · ") || id;
  };
  const became = d.outcome === "designated" ? t.designated
    : d.outcome === "stopped" ? t.stopped(why)
    : d.outcome === "fellBack" ? d.chosen ? t.fellChosen(why, nameOfChosen(d.chosen)) : d.waiting ? t.fellWaiting(why) : t.fellRouted(why)
    : t.unreadYet;
  return `${what}${language === "zh-Hans" ? "" : " "}${became}`;
}
