/** A machine's Claude Code login as Yuzuno can tell it (YN-283): its last
 * check's `claude auth status`, the newest Turn that could not use the
 * login, the plan a session reported and the account week Core read for
 * that same login. One view for the Machines list, a machine's page, New
 * agent and a Turn that failed.
 *
 * Every fact says where it came from and when. Nothing here is a live
 * status: an empty value is "not reported", an old one is labelled, a check
 * that couldn't reach the machine is no sign-in state, and an API key, a
 * token or a cloud provider is never shown as a subscription. */
import { strings, type Language } from "./i18n";
import { STALE_AFTER_MS, type HarnessCheck, type MachineCheck } from "./machine-checks";
import { percentText, type Week } from "./account-allowances";
import type { Unavailable } from "./routing-keys";

/** The Turn that could not use the login, as Core keeps it for the login's scope. */
export interface SignInFailure { at: string; agentId: string; agentName: string; turnId: string; message: string }
/** The plan a session of that login reported when it started. */
export interface ReportedPlan { value: string; at: string; agentId: string; agentName: string }
/** The account week Core read for that login: claude-swap's active account
 * on the Core host, the machine's own reading on an SSH machine. */
export interface SignInQuota {
  source: string;
  observedAt: string;
  stale: boolean;
  account?: { number: number; fingerprint: string };
  week?: Week;
  unknown?: Unavailable;
}
/** One login of a machine, by its scope, with what Core holds of it. */
export interface ScopeAuth {
  /** `login`, the machine's own; `contained:<root>`; on the Core host an
   * executor's `cswap:<fingerprint>` or `key:<id>`. */
  scope: string;
  failure: SignInFailure | null;
  plan: ReportedPlan | null;
  quota: SignInQuota | null;
}
/** `/machines`' `claudeAuth` for one machine: the scope its Agents start in
 * now, and its other scopes Core has seen a Turn or session of. */
export interface ClaudeAuth extends ScopeAuth { others: ScopeAuth[] }

/** A Turn's error as Core records it when Claude Code couldn't use its login. */
export interface SignInError { message: string; kind: "claudeSignIn"; machineId: string }
export const signInError = (error: unknown): SignInError | null => {
  const e = error as Partial<SignInError> | null;
  return e && typeof e === "object" && e.kind === "claudeSignIn" && typeof e.message === "string"
    && typeof e.machineId === "string" ? (e as SignInError) : null;
};

const text = (value: unknown): value is string => typeof value === "string";
const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const time = (value: unknown) => (text(value) && !Number.isNaN(Date.parse(value)) ? value : null);

function scopeOf(value: unknown): ScopeAuth | null {
  const r = record(value);
  if (!r || !text(r.scope)) return null;
  const f = record(r.failure);
  const p = record(r.plan);
  const q = record(r.quota);
  const week = record(q?.week);
  const unknown = record(q?.unknown);
  const account = record(q?.account);
  return {
    scope: r.scope,
    failure: f && time(f.at) && text(f.message)
      ? { at: f.at as string, agentId: text(f.agentId) ? f.agentId : "", agentName: text(f.agentName) ? f.agentName : "",
        turnId: text(f.turnId) ? f.turnId : "", message: f.message }
      : null,
    plan: p && text(p.value) && time(p.at)
      ? { value: p.value, at: p.at as string, agentId: text(p.agentId) ? p.agentId : "", agentName: text(p.agentName) ? p.agentName : "" }
      : null,
    quota: q && time(q.observedAt)
      ? {
        source: text(q.source) ? q.source : "",
        observedAt: q.observedAt as string,
        stale: q.stale === true,
        ...(account && typeof account.number === "number" && text(account.fingerprint)
          ? { account: { number: account.number, fingerprint: account.fingerprint } } : {}),
        ...(week ? { week: {
          leftPct: typeof week.leftPct === "number" && Number.isFinite(week.leftPct) ? Math.min(100, Math.max(0, week.leftPct)) : null,
          resetsAt: time(week.resetsAt),
        } } : {}),
        ...(unknown && text(unknown.code) ? { unknown: {
          code: unknown.code,
          message: text(unknown.message) ? unknown.message : unknown.code,
          messageZh: text(unknown.messageZh) ? unknown.messageZh : text(unknown.message) ? unknown.message : unknown.code,
        } } : {}),
      }
      : null,
  };
}

/** Whether anything of a machine's Claude Code login was read: its last check, or a Turn that
 * couldn't sign in there. Until then New agent says only whose login an Agent uses there. */
export function claudeSignInRead(machine: { lastCheck?: MachineCheck | null; claudeAuth?: unknown }) {
  return !!machine.lastCheck || !!claudeAuthOf(machine.claudeAuth)?.failure;
}

/** Core's `claudeAuth`, each field checked; null when it isn't one. */
export function claudeAuthOf(value: unknown): ClaudeAuth | null {
  const main = scopeOf(value);
  if (!main) return null;
  const others = (value as { others?: unknown }).others;
  return { ...main, others: Array.isArray(others) ? others.map(scopeOf).filter((o): o is ScopeAuth => !!o) : [] };
}

/** The scope a failed Turn's login was in, when Core still holds its failure. */
export const failedScope = (auth: ClaudeAuth | null | undefined, turnId: string) =>
  auth ? [auth, ...auth.others].find((s) => s.failure?.turnId === turnId) ?? null : null;

const words = strings({
  title: "Claude sign-in",
  checkedAt: (at: string) => `Checked ${at}`,
  // The badge: how it signs in.
  subscription: "Claude subscription",
  needsSignIn: "Needs sign-in",
  apiKey: "API key",
  keyHelper: "API key (helper)",
  oauthToken: "OAuth token",
  cloud: (provider: string) => `Cloud · ${provider}`,
  unknown: "Unknown",
  notChecked: "Not checked",
  notFound: "Not installed",
  notUsable: "Not usable",
  // What it says now.
  failedTurn: (at: string) => `A Turn could not sign in (${at})`,
  foundAfterFailure: "Sign-in found after the failed Turn · not yet confirmed by a Turn",
  signedOut: "Not signed in at the last check",
  notSetUp: "Claude Code is installed; Yuzuno’s folders for it there aren’t set up yet. Signing in sets them up.",
  signedIn: "Signed in at the last check",
  subscriptionIn: "Subscription sign-in found at the last check",
  tokenIn: "Uses a long-lived OAuth token; its plan can’t be read from here",
  keyIn: (source?: string) => `Uses API billing${source ? ` (${source})` : ""}`,
  cloudIn: (provider: string) => `Billed through ${provider}`,
  methodUnknown: (method?: string) => `Signed in by a method Yuzuno doesn’t know${method ? ` (${method})` : ""}`,
  cantTell: (detail?: string) => `Couldn’t tell whether it is signed in${detail ? `: ${detail}` : ""}`,
  unreachable: "Couldn’t reach it at the last check; its sign-in is not known",
  noCli: "Claude Code wasn’t found at the last check",
  cliNotUsable: "Claude Code was found at the last check but can’t be used yet; the check says why",
  noSignInCheck: "That check didn’t ask about its sign-in",
  neverChecked: "Test the connection to see its Claude Code sign-in",
  old: "may be out of date",
  // Where it came from.
  local: "Core host",
  ssh: "SSH",
  weekRead: (at: string) => `account week read ${at}`,
  weekOld: (left: string, at: string) => `last read ${left} left (${at}); that reading is old`,
  noWeek: "no week reading for this login",
  notApplicable: "API billing",
  // The facts.
  more: "Subscription details",
  user: "Runs as",
  folder: "Claude config",
  account: "Account",
  plan: "Plan",
  weekLeft: "Account week left",
  reset: "Week resets",
  reading: "Week reading",
  notReported: "Not reported",
  na: "Not applicable",
  noMatch: "No matching reading",
  expired: (at: string) => `${at} · out of date`,
  localAccount: (n: number, fingerprint: string) => `claude-swap account #${n} · ${fingerprint}`,
  planBy: (plan: string, name: string, at: string) => `${plan} (reported by ${name || "a session"}, ${at})`,
  pastReset: "Reset since that reading",
  expires: "Login ends",
  // A Turn that failed.
  chatTitle: "Claude Code couldn’t sign in",
  checkAgain: "Check sign-in again",
  checking: "Checking…",
  stillOut: "Still not signed in at this check.",
  foundNow: "This environment has a sign-in now. The next Turn you send confirms it works.",
  putBack: "Put the failed message back in the composer",
  putBackFiles: "Its text only: add its files again yourself.",
  putBackDone: "Added to the composer. Nothing was sent.",
  thisPc: "Core host",
  // A machine's other logins.
  othersTitle: "Other logins Agents used here",
  scopeLogin: "This machine’s own login",
  scopeContained: (root: string) => `Contained folders under ${root}`,
  scopeSwap: (label: string) => `claude-swap account ${label}`,
  scopeKey: (id: string) => `Routing key ${id}`,
  otherFailed: (at: string) => `a Turn could not sign in (${at})`,
  otherPlan: (plan: string, at: string) => `a session reported ${plan} (${at})`,
  otherWeek: (left: string) => `${left} of the account week left`,
  notMachineLogin: (scope: string) => `This Agent signs in with ${scope}, not this machine’s own login: checking the machine doesn’t check it.`,
}, {
  title: "Claude 认证",
  checkedAt: (at) => `检查于 ${at}`,
  subscription: "Claude 订阅",
  needsSignIn: "需登录",
  apiKey: "API Key",
  keyHelper: "API Key（helper）",
  oauthToken: "OAuth 令牌",
  cloud: (provider) => `云平台 · ${provider}`,
  unknown: "未知",
  notChecked: "未检查",
  notFound: "未安装",
  notUsable: "不可用",
  failedTurn: (at) => `上次回合认证失败（${at}）`,
  foundAfterFailure: "失败后已找到登录 · 待回合验证",
  signedOut: "上次检查时未登录",
  notSetUp: "已安装 Claude Code；Yuzuno 在那里为它准备的目录还没建立，登录时会一并建立。",
  signedIn: "上次检查时已登录",
  subscriptionIn: "上次检查找到订阅登录",
  tokenIn: "使用长期 OAuth 令牌；无法在此核实套餐",
  keyIn: (source) => `使用 API 计费${source ? `（${source}）` : ""}`,
  cloudIn: (provider) => `通过 ${provider} 计费`,
  methodUnknown: (method) => `以 Yuzuno 未知的方式登录${method ? `（${method}）` : ""}`,
  cantTell: (detail) => `无法确认是否已登录${detail ? `：${detail}` : ""}`,
  unreachable: "上次检查无法连通；登录状态未知",
  noCli: "上次检查未找到 Claude Code",
  cliNotUsable: "上次检查找到了 Claude Code，但还不能使用；原因见检查结果",
  noSignInCheck: "那次检查没有查询登录",
  neverChecked: "测试连接后显示 Claude Code 登录",
  old: "可能已过时",
  local: "本机",
  ssh: "SSH",
  weekRead: (at) => `账户周额度读于 ${at}`,
  weekOld: (left, at) => `上次观测剩余 ${left}（${at}）；读数已过期`,
  noWeek: "尚无此登录的匹配额度读数",
  notApplicable: "使用 API 计费",
  more: "订阅明细",
  user: "执行用户",
  folder: "Claude 配置",
  account: "账号标识",
  plan: "套餐",
  weekLeft: "账户周剩余",
  reset: "额度重置",
  reading: "额度读数",
  notReported: "未报告",
  na: "不适用",
  noMatch: "暂无匹配读数",
  expired: (at) => `${at} · 已过期`,
  localAccount: (n, fingerprint) => `claude-swap 账户 #${n} · ${fingerprint}`,
  planBy: (plan, name, at) => `${plan}（${name || "会话"} 于 ${at} 报告）`,
  pastReset: "读数后已重置",
  expires: "登录到期",
  chatTitle: "Claude Code 登录失效",
  checkAgain: "重新检查登录",
  checking: "正在检查…",
  stillOut: "本次检查仍未登录。",
  foundNow: "此环境已找到登录，下一次手动发送成功后可确认实际可用。",
  putBack: "把失败消息放回输入框",
  putBackFiles: "只放回文字；附件需重新添加。",
  putBackDone: "已放入输入框，没有发送。",
  thisPc: "Core 本机",
  othersTitle: "Agent 在此用过的其他登录",
  scopeLogin: "本机自身登录",
  scopeContained: (root) => `隔离目录 ${root}`,
  scopeSwap: (label) => `claude-swap 账户 ${label}`,
  scopeKey: (id) => `路由密钥 ${id}`,
  otherFailed: (at) => `回合认证失败（${at}）`,
  otherPlan: (plan, at) => `会话报告 ${plan}（${at}）`,
  otherWeek: (left) => `账户周剩余 ${left}`,
  notMachineLogin: (scope) => `此 Agent 使用${scope}登录，不是本机自身登录：检查机器不会检查它。`,
});
export const signInWords = words;

/** A time as the page shows it: the time today, else the date and time. */
export function moment(at: string, now = Date.now()) {
  const date = new Date(at);
  const today = new Date(now);
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString([], { dateStyle: "short", timeStyle: "short" });
}

/** `subscriptionType` as a plan's name: "max" is Max. */
const planName = (value: string) => value.length ? value[0].toUpperCase() + value.slice(1) : value;

/** A login's scope in words: which login of the machine it is. */
export function scopeName(entry: Pick<ScopeAuth, "scope" | "quota">, language: Language) {
  const t = words(language);
  const [kind, ...rest] = entry.scope.split(":");
  const value = rest.join(":");
  if (kind === "contained") return t.scopeContained(value);
  if (kind === "cswap") return t.scopeSwap(entry.quota?.account ? `#${entry.quota.account.number} · ${value}` : value);
  if (kind === "key") return t.scopeKey(value);
  return t.scopeLogin;
}

/** One other login of a machine in a line: what Core saw of it last. */
function otherLine(entry: ScopeAuth, language: Language, now: number) {
  const t = words(language);
  const week = entry.quota?.week;
  const fresh = !!entry.quota && !entry.quota.stale && week?.leftPct != null && !(week.resetsAt && Date.parse(week.resetsAt) <= now);
  return [
    entry.failure ? t.otherFailed(moment(entry.failure.at, now)) : entry.plan ? t.otherPlan(planName(entry.plan.value), moment(entry.plan.at, now)) : "",
    fresh ? t.otherWeek(percentText(week!.leftPct!)) : "",
  ].filter(Boolean).join(" · ");
}

export type Tone = "ok" | "warn" | "muted";
/** A machine's Claude Code login as each place shows it. */
export interface SignInView {
  tone: Tone;
  /** The badge: how it signs in, or that it needs to. */
  method: string;
  /** What is known now, first. */
  state: string;
  /** Where that came from. */
  source: string;
  /** Core's words for a signed-out login, shown once, here. */
  hint?: string;
  checkedAt?: string;
  /** Its list row, or null where the list says nothing of it. */
  row: string | null;
  /** Signed out, or a Turn failed after the last check. */
  needsSignIn: boolean;
  /** The check found a login after the last Turn that failed. */
  foundAfterFailure: boolean;
  /** A Turn could not sign in after the last check: newer than what it said. */
  failedSince: boolean;
  /** A subscription login's plan as a session reported it, and its account
   * week's share left while that reading is fresh (New agent's status, YN-293). */
  plan?: string;
  weekLeft?: string;
  facts: [string, string][];
  /** The machine's other logins Core saw an Agent use: each by name, what was seen, and whether a Turn failed. */
  others: { scope: string; name: string; line: string; failed: boolean }[];
}

const claudeOf = (check?: MachineCheck | null): HarnessCheck | undefined =>
  check?.harnesses.find((h) => h.harness === "claude");

/** What one machine's Claude Code login is, as far as Yuzuno can tell. */
export function signInView(
  machine: { kind: "local" | "ssh"; lastCheck?: MachineCheck | null; claudeAuth?: unknown },
  language: Language,
  now = Date.now(),
): SignInView {
  const t = words(language);
  const check = machine.lastCheck ?? null;
  const auth = claudeAuthOf(machine.claudeAuth);
  const claude = claudeOf(check);
  const signIn = claude?.signIn;
  const failure = auth?.failure ?? null;
  const checkedAt = check ? Date.parse(check.checkedAt) : NaN;
  const failedAt = failure ? Date.parse(failure.at) : NaN;
  // A Turn that failed after the check is newer than what the check said.
  const failedSince = !!failure && (Number.isNaN(checkedAt) || failedAt > checkedAt);
  const stale = !!check && (Number.isNaN(checkedAt) || now - checkedAt > STALE_AFTER_MS);
  const where = machine.kind === "ssh" ? t.ssh : t.local;
  const firstParty = !signIn?.provider || signIn.provider === "firstParty";
  const method = signIn?.state === "signedIn" ? signIn.method : undefined;
  const subscription = signIn?.state === "signedIn" && method === "claude.ai" && firstParty;
  const billed = signIn?.state === "signedIn" && (!firstParty || method === "api_key" || method === "api_key_helper" || method === "third_party");

  let tone: Tone = "muted";
  let badge = t.unknown;
  let state: string;
  let hint: string | undefined;
  if (failedSince) {
    tone = "warn";
    badge = t.needsSignIn;
    state = t.failedTurn(moment(failure!.at, now));
  } else if (!check) {
    badge = t.notChecked;
    state = t.neverChecked;
  } else if (!check.reachable) {
    state = t.unreachable;
  } else if (!claude || !claude.supported || (!claude.found && !signIn && !claude.executable)) {
    badge = t.notFound;
    state = t.noCli;
  } else if (!claude.found && !signIn) {
    // Found where it looked, but something keeps it from running there (its
    // folders, say, or no Node): the check's own reason is shown beside it.
    badge = t.notUsable;
    state = t.cliNotUsable;
  } else if (!signIn) {
    state = t.noSignInCheck;
  } else if (signIn.state === "signedOut") {
    tone = "warn";
    badge = t.needsSignIn;
    state = t.signedOut;
    hint = claude.error;
  } else if (signIn.state === "notSetUp") {
    // A contained SSH machine before its first Claude start: the CLI runs
    // there, and signing in makes the folders its sessions use.
    tone = "warn";
    badge = t.needsSignIn;
    state = t.notSetUp;
  } else if (signIn.state === "unknown") {
    state = t.cantTell(signIn.detail);
  } else if (subscription) {
    tone = "ok";
    badge = t.subscription;
    state = failure ? t.foundAfterFailure : t.subscriptionIn;
  } else if (!firstParty) {
    badge = t.cloud(signIn.provider!);
    state = t.cloudIn(signIn.provider!);
  } else if (method === "api_key" || method === "api_key_helper") {
    badge = method === "api_key" ? t.apiKey : t.keyHelper;
    state = t.keyIn(signIn.keySource);
  } else if (method === "oauth_token") {
    badge = t.oauthToken;
    state = t.tokenIn;
  } else if (method === "third_party") {
    badge = t.cloud("third_party");
    state = t.cloudIn("third_party");
  } else {
    state = t.methodUnknown(method);
  }
  if (stale && !failedSince && check) state = `${state} · ${t.old}`;

  // The account week, only for a subscription login: never for API billing.
  const quota = auth?.quota ?? null;
  const week = quota?.week;
  const left = week?.leftPct;
  const reset = !!week?.resetsAt && Date.parse(week.resetsAt) <= now;
  const fresh = !!quota && !quota.stale;
  let source: string;
  if (billed) source = `${where} · ${t.notApplicable}`;
  else if (quota && left != null && !reset)
    source = fresh ? `${where} · ${t.weekRead(moment(quota.observedAt, now))}`
      : `${where} · ${t.weekOld(percentText(left), moment(quota.observedAt, now))}`;
  else if (quota?.unknown) source = `${where} · ${language === "zh-Hans" ? quota.unknown.messageZh : quota.unknown.message}`;
  else source = `${where} · ${t.noWeek}`;

  const plan = auth?.plan;
  const facts: [string, string][] = [
    [t.user, check?.host?.user || t.notReported],
    [t.folder, signIn?.folder || t.notReported],
    [t.account, billed ? t.na : quota?.account ? t.localAccount(quota.account.number, quota.account.fingerprint) : t.notReported],
    [t.plan, billed ? t.na : subscription && plan ? t.planBy(planName(plan.value), plan.agentName, moment(plan.at, now)) : t.notReported],
    [t.weekLeft, billed ? t.na : left != null && !reset ? percentText(left) : reset ? t.pastReset : t.unknown],
    [t.reset, billed ? t.na : week?.resetsAt ? moment(week.resetsAt, now) : t.unknown],
    [t.reading, billed ? t.na : !quota ? t.noMatch : fresh ? moment(quota.observedAt, now) : t.expired(moment(quota.observedAt, now))],
  ];
  if (signIn?.expiresAt) facts.push([t.expires, moment(signIn.expiresAt, now)]);

  // The list's line: only what is known, a week share only while its reading is fresh.
  const needsSignIn = failedSince || signIn?.state === "signedOut" || signIn?.state === "notSetUp";
  const row = needsSignIn ? `Claude · ${t.needsSignIn}`
    : subscription ? [t.subscription, plan ? planName(plan.value) : "", fresh && left != null && !reset
      ? (language === "zh-Hans" ? `本周剩余 ${percentText(left)}` : `${percentText(left)} of the week left`) : ""]
      .filter(Boolean).join(" · ")
    : check?.reachable && claude?.supported && (claude.found || signIn) ? `Claude · ${badge}` : null;
  return {
    tone, method: badge, state, source, hint, row,
    checkedAt: check?.checkedAt,
    needsSignIn,
    foundAfterFailure: !!failure && !failedSince && signIn?.state === "signedIn",
    failedSince,
    plan: subscription && plan ? planName(plan.value) : undefined,
    weekLeft: subscription && fresh && left != null && !reset ? percentText(left) : undefined,
    facts,
    others: (auth?.others ?? []).map((o) => ({ scope: o.scope, name: scopeName(o, language), line: otherLine(o, language, now), failed: !!o.failure })),
  };
}
