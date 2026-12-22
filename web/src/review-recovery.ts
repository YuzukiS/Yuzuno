/** Why a review round stopped without a report, by its failure's class
 * (YN-291 §2.6), and what the user can do: one set of words for a review's
 * attempt trail and for Home's PR row, in English and Simplified Chinese. A
 * new round is a new request; the PR and its commit stay as they are. */
import { strings } from "./i18n";

type Words = Record<string, string>;
export const recoveryText = strings({
  reason: {
    before_prompt: "the reviewer couldn't start",
    auth_rejected: "the reviewer's sign-in or subscription was refused",
    quota_rejected: "the reviewer's quota was refused",
    codex_after_prompt: "Codex stopped with an error",
    unclassified: "it stopped with an error",
  } as Words,
  recovery: {
    before_prompt: "fix the reviewer's sign-in, Codex home or model, or reorder the review order, then request a new round",
    auth_rejected: "restore the subscription or sign in again, or put another reviewer first, then request a new round",
    quota_rejected: "wait for the quota to reset, or put another reviewer first, then request a new round",
    codex_after_prompt: "read the round's error, and request a new round once it's fixed",
    unclassified: "read the round's error, and request a new round once it's fixed",
  } as Words,
  /** Home's PR row: the stage, why and what to do, in one line. */
  stopped: (reason: string, recovery: string) => `Review did not finish: ${reason}; ${recovery}`,
  sentence: (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`,
  newRound: "A new round is a new request: the PR and its commit stay as they are.",
}, {
  reason: {
    before_prompt: "审查者没能启动",
    auth_rejected: "审查者的登录或订阅被拒",
    quota_rejected: "审查者的额度被拒",
    codex_after_prompt: "Codex 出错停下",
    unclassified: "出错停下",
  },
  recovery: {
    before_prompt: "修好审查者的登录、Codex 目录或模型，或调整审查顺序，再请求新一轮审查",
    auth_rejected: "恢复订阅或重新登录，或把另一位审查者排到前面，再请求新一轮审查",
    quota_rejected: "等额度重置，或把另一位审查者排到前面，再请求新一轮审查",
    codex_after_prompt: "先看这一轮的报错，处理好后再请求新一轮审查",
    unclassified: "先看这一轮的报错，处理好后再请求新一轮审查",
  },
  stopped: (reason, recovery) => `审查没有完成：${reason}；${recovery}`,
  sentence: (words) => `${words}。`,
  newRound: "新一轮是一次新的请求：PR 和提交保持不变。",
});
/** A class this version doesn't know reads as unclassified. */
export const recoveryClass = (cls: string) => (cls in recoveryText("en").reason ? cls : "unclassified");
