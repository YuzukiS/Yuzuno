/** A machine's Codex login as its last check read it (YN-283; Core's
 * machines.rs `CodexAccount`): Codex's own `account/read` and, for a ChatGPT
 * login, its week, read in that machine's environment as routing reads it.
 * A read, never a sign-in. Said apart: not signed in, an API key (no plan or
 * week), ChatGPT with its plan and week, and whatever could not be read, with
 * why. */
import { percentText } from "./account-allowances";
import { moment } from "./claude-sign-in";
import { strings, type Language } from "./i18n";
import type { MachineCheck } from "./machine-checks";

export type CodexAccount = {
  state: "signedIn" | "signedOut" | "unknown";
  method?: string;
  plan?: string;
  week?: { leftPct?: number | null; resetsAt?: string | null };
  detail?: string;
};

type Tone = "ok" | "warn" | "muted";

const words = strings({
  checkedAt: (at: string) => `Checked ${at}`,
  chatgpt: "ChatGPT subscription",
  apiKey: "API key",
  signedOut: "Not signed in",
  unknown: "Unknown",
  notRead: "Not read",
  signedInAs: (method: string) => `Signed in (${method})`,
  lineChatgpt: (plan: string, week: string) => `Signed in with ChatGPT · ${plan} · ${week}`,
  lineApiKey: (machine: string) => `Codex on ${machine} is signed in with an API key, not a ChatGPT subscription: Turns there are billed to that key, with no plan or week.`,
  lineOther: (machine: string, method: string) => `Codex on ${machine} is signed in as Codex calls it "${method}": no ChatGPT plan or week to show.`,
  lineNoMethod: (machine: string) => `Codex on ${machine} is signed in, but didn't say how: no plan or week to show.`,
  lineOut: (machine: string) => `Codex on ${machine} is not signed in.`,
  lineUnknown: (machine: string, why: string) => `Whether Codex on ${machine} is signed in couldn't be read: ${why}.`,
  lineNotRead: (machine: string) => `This check of ${machine} didn't read Codex's sign-in. Check the machine again to read it.`,
  weekLeft: (left: string) => `${left} of the week left`,
  weekUnknown: (why: string) => `week unknown (${why})`,
  weekPast: "the week has reset since this check",
  planUnknown: "plan unknown",
  reasons: {
    codexTimeout: "Codex didn't answer in time",
    codexUnreadable: "Codex couldn't be asked for its account",
    codexMissing: "Codex wasn't found there",
    limitsUnreadable: "Codex didn't give its limits",
    machineUnreachable: "the machine didn't answer the read",
  } as Record<string, string>,
  noReason: "no reason given",
  more: "Sign-in details",
  user: "Runs as",
  version: "Codex",
  method: "Signed in with",
  plan: "Plan",
  week: "Week left",
  reset: "Week resets",
  read: "Read",
  na: "Not applicable",
  notReported: "Not reported",
  readAt: (at: string) => `${at}, by the machine check`,
}, {
  checkedAt: (at) => `检查于 ${at}`,
  chatgpt: "ChatGPT 订阅",
  apiKey: "API key",
  signedOut: "未登录",
  unknown: "未知",
  notRead: "未读取",
  signedInAs: (method) => `已登录（${method}）`,
  lineChatgpt: (plan, week) => `已用 ChatGPT 登录 · ${plan} · ${week}`,
  lineApiKey: (machine) => `${machine} 的 Codex 已用 API key 登录，不是 ChatGPT 订阅：那里的回合按该 key 计费，没有套餐和周额度。`,
  lineOther: (machine, method) => `${machine} 的 Codex 已登录，Codex 称其方式为「${method}」：没有可显示的 ChatGPT 套餐和周额度。`,
  lineNoMethod: (machine) => `${machine} 的 Codex 已登录，但没有说明方式：没有可显示的套餐和周额度。`,
  lineOut: (machine) => `${machine} 的 Codex 未登录。`,
  lineUnknown: (machine, why) => `读不到 ${machine} 的 Codex 是否已登录：${why}。`,
  lineNotRead: (machine) => `这次检查没有读取 ${machine} 的 Codex 登录。重新检查这台机器即可读取。`,
  weekLeft: (left) => `本周剩余 ${left}`,
  weekUnknown: (why) => `周额度未知（${why}）`,
  weekPast: "本周额度在这次检查后已重置",
  planUnknown: "套餐未知",
  reasons: {
    codexTimeout: "Codex 没有及时回答",
    codexUnreadable: "无法向 Codex 读取账号",
    codexMissing: "那里找不到 Codex",
    limitsUnreadable: "Codex 没有给出额度",
    machineUnreachable: "那台机器没有回应这次读取",
  },
  noReason: "未说明原因",
  more: "登录明细",
  user: "运行用户",
  version: "Codex",
  method: "登录方式",
  plan: "套餐",
  week: "本周剩余",
  reset: "周额度重置",
  read: "读取",
  na: "不适用",
  notReported: "未报告",
  readAt: (at) => `${at}，由机器检查读取`,
});
export const codexWords = words;

/** A plan as Codex named it, as a name: "plus" is Plus. */
const planName = (value: string) => (value.length ? value[0].toUpperCase() + value.slice(1) : value);

const codexOf = (check?: MachineCheck | null) => check?.harnesses.find((h) => h.harness === "codex");

/** The machine's Codex login in words: its label, its line and its details. */
export function codexView(check: MachineCheck | null | undefined, machineName: string, language: Language, now = Date.now()) {
  const t = words(language);
  const codex = codexOf(check);
  const account = codex?.account;
  const why = (code?: string) => (code ? t.reasons[code] ?? code : t.noReason);
  const chatgpt = account?.state === "signedIn" && account.method === "chatgpt";
  const week = chatgpt ? account?.week : undefined;
  const left = typeof week?.leftPct === "number" && Number.isFinite(week.leftPct) ? Math.min(100, Math.max(0, week.leftPct)) : null;
  const past = !!week?.resetsAt && Date.parse(week.resetsAt) <= now;
  const plan = chatgpt ? (account?.plan ? planName(account.plan) : null) : null;
  const weekWords = !week ? t.weekUnknown(why(account?.detail)) : past ? t.weekPast
    : left != null ? t.weekLeft(percentText(left)) : t.weekUnknown(why(account?.detail));

  let tone: Tone = "muted";
  let label: string;
  let line: string;
  if (!account) {
    label = t.notRead;
    line = t.lineNotRead(machineName);
  } else if (account.state === "signedOut") {
    tone = "warn";
    label = t.signedOut;
    line = t.lineOut(machineName);
  } else if (account.state === "unknown") {
    label = t.unknown;
    line = t.lineUnknown(machineName, why(account.detail));
  } else if (chatgpt) {
    tone = "ok";
    label = [t.chatgpt, plan].filter(Boolean).join(" · ");
    line = t.lineChatgpt(plan ?? t.planUnknown, weekWords);
  } else if (account.method === "apiKey") {
    // Signed in, billed to the key: nothing to fix, only no plan (YN-293).
    label = t.apiKey;
    line = t.lineApiKey(machineName);
  } else if (account.method) {
    label = t.signedInAs(account.method);
    line = t.lineOther(machineName, account.method);
  } else {
    label = t.signedInAs("?");
    line = t.lineNoMethod(machineName);
  }

  // Nothing to have: signed out, or signed in some other way than ChatGPT.
  const na = account?.state === "signedOut" || (!chatgpt && account?.state === "signedIn");
  const facts: [string, string][] = [
    [t.user, check?.host?.user || t.notReported],
    [t.version, codex?.version || t.notReported],
    [t.method, label],
    [t.plan, na ? t.na : plan ?? t.unknown],
    [t.week, na ? t.na : !chatgpt ? t.unknown : past ? t.weekPast : left != null ? percentText(left) : t.unknown],
    [t.reset, na ? t.na : week?.resetsAt ? moment(week.resetsAt, now) : t.unknown],
    [t.read, check?.checkedAt && account ? t.readAt(moment(check.checkedAt, now)) : t.notRead],
  ];
  // Every line names the machine but ChatGPT's, a line of parts. A ChatGPT
  // login's plan and week are also given apart, as New agent's status says them.
  return {
    tone, label, line, named: !chatgpt, facts, checkedAt: check?.checkedAt, read: !!account,
    state: account?.state ?? null,
    signedOut: account?.state === "signedOut",
    chatgpt,
    plan: plan ?? t.planUnknown,
    week: weekWords,
    resetsAt: week?.resetsAt && !past ? week.resetsAt : null,
    why: why(account?.detail),
  };
}
