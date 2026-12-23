// What an executor template holds its executors to (R-112 M7; docs/executor-model.md and executor-routing.md), said
// where a template is set and where one is chosen: what Core enforces (its permission level, a fixed harness, where it
// runs), what applies only under a condition (routing's choice and the kind of work, while routing is on and the
// template follows it), and what is only told to its executors (when to choose it, delivery, steps, instructions; a
// gate step, whose Ask Core checks without stopping the executor going past it). A template whose words say
// read only but whose level isn't Read only is said to be one nothing holds to that.
import type { DeliveryMode, ExecutorTemplate, LevelInfo, ModelTier, TemplateStep } from "./executor-templates";
import { defaultSteps } from "./executor-templates";
import { strings, useLanguage, type Language } from "./i18n";

const harnessNames: Record<string, string> = { codex: "Codex", claude: "Claude Code", opencode: "OpenCode", dsh: "DeepSeek Harness" };
const harnessWord = (h: string) => harnessNames[h] ?? h;

export const factsText = strings({
  // The chooser's line.
  follows: "Follows routing",
  followsOff: "Follows routing (off now: the default for new Agents)",
  fixed: (harness: string) => `Fixed: ${harness}`,
  tier: { strong: "Strong work", fast: "Fast work" } as Record<ModelTier, string>,
  toldOnly: (what: string) => `${what} (told only)`,
  delivery: { pr: "Pull request", "direct-commit": "Direct commit", none: "No repository change" } as Record<DeliveryMode, string>,
  readOnlyHeld: (level: string) => `${level}, held by Core`,
  chooserTold: "Delivery and steps are what its executor is told; Core doesn't check them.",
  // The template's page.
  holdsTitle: "What its executors are held to",
  held: "Held by Core",
  conditional: "Only when it applies",
  told: "Told, not checked",
  levelDefault: "Permissions: each tool's own default for new Agents.",
  levelReadOnly: (level: string) => `Permissions: ${level}. Core lists it only a fixed set of Yuzuno tools (its task, Home, mail, reading Jobs) and refuses any other call, and each tool keeps it too (not DeepSeek Harness): it writes no file, results/ included, starts no Job and has no network.`,
  levelOther: (level: string) => `Permissions: ${level}, which Core gives each tool as its own setting.`,
  fixedHolds: (harness: string) => `Runs with: always ${harness}, on this host's login.`,
  runsOn: (where: string) => `Runs on: ${where}.`,
  routed: (on: boolean | null) => `Tool, model and account: routing's order, while routing is on${on === true ? " (it is now)" : on === false ? " (it is off now: the default for new Agents)" : ""}.`,
  tierRouted: (kind: string) => `Kind of work (${kind}): routing gives only a candidate that takes it, while routing is on.`,
  tierFixed: (kind: string) => `Kind of work (${kind}): told only, as a fixed template isn't routed.`,
  whenTold: "When to choose it: for a lead choosing a template, and in its executors' dispatch materials.",
  deliveryTold: (delivery: string) => `Delivery (${delivery}) and steps: in its executors' materials. Core doesn't track or check them.`,
  instructionsTold: "Instructions: given to its executors with their task's materials.",
  gateTold: "A gate step: Core checks only that its approval Ask is from this task's executor and names a gate step. It doesn't stop the executor going past it.",
  readOnlyWords: (level: string) => `Its words say read only, but its permission isn't ${level}: that is only a request, and nothing holds its executors to it. For Core to hold it, choose ${level} under Permissions; its executors then can't write files, results/ included, or start Jobs.`,
}, {
  follows: "跟随路由",
  followsOff: "跟随路由（路由现关：用新 Agent 的默认）",
  fixed: (harness) => `固定：${harness}`,
  tier: { strong: "强活", fast: "快活" },
  toldOnly: (what) => `${what}（只是告知）`,
  delivery: { pr: "通过 PR", "direct-commit": "直接提交", none: "不改仓库" },
  readOnlyHeld: (level) => `${level}，由 Core 强制`,
  chooserTold: "交付方式和步骤是告诉执行者的约定，Core 不检查。",
  holdsTitle: "执行者实际受什么约束",
  held: "系统执行",
  conditional: "按条件生效",
  told: "文字约定，不检查",
  levelDefault: "权限：各运行环境自己的新 Agent 默认。",
  levelReadOnly: (level) => `权限：${level}。Core 只给它一组固定的 Yuzuno 工具（任务、Home、邮件、读 Job），其他调用一律拒绝，各运行环境也各自执行（DeepSeek Harness 不支持）：它不能写任何文件（包括 results/），不能提交 Job，也不能联网。`,
  levelOther: (level) => `权限：${level}，由 Core 换成各运行环境自己的设置。`,
  fixedHolds: (harness) => `运行环境：固定用 ${harness} 和这台主机的登录。`,
  runsOn: (where) => `运行于：${where}。`,
  routed: (on) => `运行环境、模型和账号：路由开着时按路由顺序选${on === true ? "（现在开着）" : on === false ? "（现在关着：用新 Agent 的默认）" : ""}。`,
  tierRouted: (kind) => `活的种类（${kind}）：路由开着时，只给接这类活的候选。`,
  tierFixed: (kind) => `活的种类（${kind}）：固定模板不经过路由，只是告知执行者。`,
  whenTold: "何时选它：给负责人选模板用，也写进执行者的派发材料。",
  deliveryTold: (delivery) => `交付方式（${delivery}）和步骤：写在执行者的材料里，Core 不跟踪也不检查。`,
  instructionsTold: "说明：随任务材料交给执行者。",
  gateTold: "等批准的步骤：Core 只核对批准提问是否来自本任务的执行者、是否指向等批准的步骤，不阻止执行者越过它。",
  readOnlyWords: (level) => `它的文字写着「只读」，但权限不是「${level}」：这只是请求，没有任何机制约束执行者。要由 Core 强制，请在「权限」里选「${level}」；那样执行者就不能写文件（包括 results/），也不能提交 Job。`,
});

/** A level's name in `language`, as Core serves it. */
const levelName = (levels: LevelInfo[], level: string, language: Language) => {
  const info = levels.find((l) => l.level === level);
  return info ? (language === "zh-Hans" ? info.labelZh : info.label) : level;
};

/** Read only, as its words say it. */
const READ_ONLY_WORDS = /read[\s-]?only|只读/i;
/** A template whose words (label, when to choose it, instructions) say read only, while its level isn't Read only. */
export const saysReadOnly = (t: ExecutorTemplate) =>
  t.permissionLevel !== "read-only" && READ_ONLY_WORDS.test([t.label, t.whenToChoose, t.instructions].filter(Boolean).join("\n"));
/** The steps its executors are given: its own, or its delivery's default. */
const stepsOf = (t: ExecutorTemplate): TemplateStep[] => t.steps ?? defaultSteps(t.deliveryMode ?? "pr");
export const hasGate = (t: ExecutorTemplate) => stepsOf(t).some((s) => s.kind === "gate");

/** The chooser's one line of a template (or, with none, a general executor): routing or fixed, its kind of work, its
 * delivery and its level, then when to choose it. */
export function TemplateFactsLine({ template, routingOn, levels }: {
  template: ExecutorTemplate | null; routingOn: boolean | null; levels: LevelInfo[];
}) {
  const language = useLanguage();
  const t = factsText(language);
  const fixed = template?.routing === "fixed";
  const routed = !fixed && routingOn !== false;
  const parts = [
    fixed ? t.fixed(harnessWord(template?.harness ?? "")) : routingOn === false ? t.followsOff : t.follows,
    template?.tier && (routed ? t.tier[template.tier] : t.toldOnly(t.tier[template.tier])),
    template && t.delivery[template.deliveryMode ?? "pr"],
    template?.permissionLevel && (template.permissionLevel === "read-only"
      ? t.readOnlyHeld(levelName(levels, "read-only", language)) : levelName(levels, template.permissionLevel, language)),
  ].filter(Boolean);
  return (
    <div className="collab-template-facts" data-template-facts={template?.id ?? ""}>
      <p className="collab-template-facts-line">{parts.join(" · ")}</p>
      {template?.whenToChoose && <p className="collab-hint">{template.whenToChoose}</p>}
      {template && saysReadOnly(template) && (
        <p className="collab-hint collab-template-words" role="note">{t.readOnlyWords(levelName(levels, "read-only", language))}</p>
      )}
      {template && <p className="collab-hint">{t.chooserTold}</p>}
    </div>
  );
}

/** A template's page's summary of what holds its executors (M7): three short lists, each line one fact. */
export function TemplateHolds({ template, routingOn, levels, runsOn }: {
  template: ExecutorTemplate; routingOn: boolean | null; levels: LevelInfo[]; runsOn: string;
}) {
  const language = useLanguage();
  const t = factsText(language);
  const fixed = template.routing === "fixed";
  const level = template.permissionLevel;
  const readOnly = levelName(levels, "read-only", language);
  const held = [
    !level ? t.levelDefault : level === "read-only" ? t.levelReadOnly(readOnly) : t.levelOther(levelName(levels, level, language)),
    fixed && t.fixedHolds(harnessWord(template.harness ?? "")),
    t.runsOn(runsOn),
  ].filter(Boolean) as string[];
  const kind = template.tier ? t.tier[template.tier] : "";
  const conditional = [
    !fixed && t.routed(routingOn),
    !fixed && template.tier && t.tierRouted(kind),
  ].filter(Boolean) as string[];
  const told = [
    t.whenTold,
    t.deliveryTold(t.delivery[template.deliveryMode ?? "pr"]),
    t.instructionsTold,
    hasGate(template) && t.gateTold,
    fixed && template.tier && t.tierFixed(kind),
  ].filter(Boolean) as string[];
  const groups: [string, string, string[]][] = [["held", t.held, held], ["conditional", t.conditional, conditional], ["told", t.told, told]];
  return (
    <section className="settings-group appearance-group executor-template-holds" aria-label={t.holdsTitle}>
      <h4 className="executor-template-holds-title">{t.holdsTitle}</h4>
      {saysReadOnly(template) && <p className="inline-error executor-template-words" role="note">{t.readOnlyWords(readOnly)}</p>}
      <dl className="executor-template-holds-list">
        {groups.filter(([, , lines]) => lines.length).map(([id, title, lines]) => (
          <div key={id} data-holds={id}>
            <dt>{title}</dt>
            {lines.map((line) => <dd key={line}>{line}</dd>)}
          </div>
        ))}
      </dl>
    </section>
  );
}
