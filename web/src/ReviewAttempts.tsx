import { strings, useLanguage } from "./i18n";
import { reviewerWords, type ReviewAttempt } from "./review-order";
import { recoveryClass, recoveryText } from "./review-recovery";

// A review's attempts (YN-291 §2.8) in the interface language. Labels, harness and model names, failure codes and
// Core's own error stay as they are.
const text = strings({
  trail: "Attempts",
  summary: (n: number, source: string) => `${n === 1 ? "1 attempt" : `${n} attempts`}${source ? ` · chosen by ${source}` : ""}`,
  source: { workspace: "the Workspace's review order", project: "the project's review order", builtin: "the review order" } as Record<string, string>,
  attempt: (n: number) => `Attempt ${n}`,
  outcome: { completed: "Completed", failed: "Failed", cancelled: "Cancelled", unknown: "Outcome unknown" } as Record<string, string>,
  failure: {
    before_prompt: "Failed before the prompt",
    auth_rejected: "Sign-in or subscription refused",
    quota_rejected: "Quota refused",
    codex_after_prompt: "Codex error after the prompt",
    unclassified: "Unclassified failure",
  } as Record<string, string>,
  stage: { before_prompt: "before the prompt was sent", after_prompt: "after the prompt was sent" } as Record<string, string>,
  login: "this host's login",
  codexHome: (id: string) => `Codex account ${id}`,
  reads: (n: number) => (n === 1 ? "1 read" : `${n} reads`),
  cost: (usd: string) => `$${usd} as the harness reported it`,
  notShutDown: "its process wasn't confirmed to have exited",
  taken: (next: string) => `Handed this round to ${next}.`,
  takenNext: "Handed this round to the next reviewer.",
  notTaken: (why: string) => `Not handed over: ${why}.`,
  notHandedOn: "Not handed on.",
  why: {
    off: "“On a launch failure, try the next one” is off",
    notFullRound: "only a new full round hands over, not a continuation, an incremental or a delivery round",
    notFirst: "this was already the second attempt",
    notEligible: "only a proven start failure hands over, and this one isn't",
    report: "the reviewer gave a report",
    sourceRead: "source had already been read",
    notShutDown: "the process wasn't confirmed to have exited",
    cancelled: "the round was cancelled",
    snapshotMoved: "the PR's base or head changed",
    noNext: "no other reviewer in the order could review now",
    notSaved: "Core couldn't save the handover, so no other reviewer started",
    deadline: "the round ran out of time or ended for a reason no rule names",
    restart: "Core restarted during the round, and a round is never retried",
  } as Record<string, string>,
  recoveryTitle: "What to do:",
  /** Between sentences: none in Chinese. */
  gap: " ",
}, {
  trail: "尝试轨迹",
  summary: (n, source) => `共 ${n} 次尝试${source ? ` · ${source}选人` : ""}`,
  source: { workspace: "按 Workspace 的审查顺序", project: "按项目的审查顺序", builtin: "按审查顺序" },
  attempt: (n) => `第 ${n} 次`,
  outcome: { completed: "完成", failed: "失败", cancelled: "已取消", unknown: "结果未知" },
  failure: {
    before_prompt: "发提示前失败",
    auth_rejected: "登录或订阅被拒",
    quota_rejected: "额度被拒",
    codex_after_prompt: "Codex 在发出提示后出错",
    unclassified: "未归类的故障",
  },
  stage: { before_prompt: "发出提示之前", after_prompt: "发出提示之后" },
  login: "本机登录",
  codexHome: (id) => `Codex 账号 ${id}`,
  reads: (n) => `读取 ${n} 次`,
  cost: (usd) => `$${usd}（harness 自报）`,
  notShutDown: "进程未确认退出",
  taken: (next) => `已把这一轮交给 ${next}。`,
  takenNext: "已把这一轮交给下一位审查者。",
  notTaken: (why) => `没有换人：${why}。`,
  notHandedOn: "没有换人。",
  why: {
    off: "「启动失败时换下一位」关着",
    notFullRound: "只有新的完整轮次会换人，续审、增量和交付流程的轮次不换",
    notFirst: "这已经是第 2 次尝试",
    notEligible: "只有已证实的启动故障才换人，这次不是",
    report: "审查者已给出报告",
    sourceRead: "已经读过源码",
    notShutDown: "进程未确认退出",
    cancelled: "这一轮已取消",
    snapshotMoved: "PR 的 base 或 head 变了",
    noNext: "顺序里没有别的审查者此刻能审查",
    notSaved: "Core 没能保存接替记录，所以没有启动下一位审查者",
    deadline: "这一轮时间用完了，或因规则之外的原因结束",
    restart: "这一轮中途 Core 重启了，轮次从不重试",
  },
  recoveryTitle: "怎么办：",
  gap: "",
});

const nameOf = (a: ReviewAttempt) => a.label ?? reviewerWords(a.harness, a.model);
/** To whom a round was handed: the attempt that took it (by `to`, else the next one), else the candidate's id. */
function takerOf(attempts: ReviewAttempt[], i: number): string | null {
  const to = attempts[i].takeover?.to;
  const taker = to ? attempts.slice(i + 1).find((a) => a.candidateId === to) : attempts[i + 1];
  return taker ? nameOf(taker) : to ?? null;
}

/**
 * Who reviewed a round and how (YN-291): each attempt's reviewer, harness and model, account, outcome, failure class
 * and code, reads, cost, and whether the round was handed to the next reviewer and why not; and, when the round
 * stopped without a report, what to do for its failure's class. A round recorded without attempts shows none.
 */
export function AttemptTrail({ attempts, source, finished }: { attempts: ReviewAttempt[]; source?: string; finished: boolean }) {
  const language = useLanguage();
  const t = text(language);
  const r = recoveryText(language);
  if (!attempts.length) return null;
  const last = attempts.at(-1)!;
  const stopped = finished && (last.outcome === "failed" || last.outcome === "unknown");
  const cls = recoveryClass(last.failure?.class ?? "unclassified");
  return (
    <section className="pr-review-attempts" aria-label={t.trail}>
      <p className="pr-review-attempts-head">{t.summary(attempts.length, source ? t.source[source] ?? t.source.builtin : "")}</p>
      <ol>
        {attempts.map((a, i) => {
          const taker = a.takeover?.allowed ? takerOf(attempts, i) : null;
          const why = a.takeover?.why ? t.why[a.takeover.why] : undefined;
          const facts = [
            a.label ? reviewerWords(a.harness, a.model) : null,
            a.account ? (a.account.kind === "codexHome" ? t.codexHome(a.account.id) : t.login) : null,
            t.reads(a.reads),
            a.totalCostUsd != null ? t.cost(a.totalCostUsd.toFixed(2)) : null,
            a.outcome !== "completed" && !a.shutDown ? t.notShutDown : null,
          ].filter(Boolean);
          return (
            <li key={`${a.n}-${i}`} className="pr-review-attempt" data-outcome={a.outcome}>
              <div className="pr-review-attempt-head">
                <strong>{t.attempt(a.n)} · {nameOf(a)}</strong>
                <span className={`pr-review-tag is-${a.outcome}`}>{t.outcome[a.outcome]}</span>
                {a.failure && <span className="pr-review-tag is-failure">{t.failure[a.failure.class] ?? a.failure.class}</span>}
              </div>
              <p className="pr-review-attempt-facts">{facts.join(" · ")}</p>
              {a.failure && (
                <p className="pr-review-attempt-code">
                  {t.stage[a.failure.stage] ?? a.failure.stage}{a.failure.code && <> · <code>{a.failure.code}</code></>}
                </p>
              )}
              {a.takeover && (
                <p className={`pr-review-takeover${a.takeover.allowed ? " is-taken" : ""}`} data-why={a.takeover.why}>
                  {a.takeover.allowed ? (taker ? t.taken(taker) : t.takenNext) : why ? t.notTaken(why) : t.notHandedOn}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {stopped && (
        <p className="pr-review-recovery" data-class={cls}>
          <strong>{t.recoveryTitle}</strong>{t.gap}{r.sentence(r.recovery[cls])}{t.gap}{r.newRound}
        </p>
      )}
    </section>
  );
}
