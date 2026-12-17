/** A machine's Claude Code or Codex sign-in, started by the user (YN-283;
 * Core's sign_in_launch.rs). Core runs the machine's own CLI; this page takes
 * in no code, password or token. A Codex device sign-in's official page and
 * short code are shown only to the page that started it: its key is kept
 * here, in memory, and sent back to read them. */
import { api, HttpError } from "./api";
import { strings, type Language } from "./i18n";

export type SignInHarness = "claude" | "codex";
export type LaunchPhase =
  | "starting" | "waiting" | "verifying" | "signedIn" | "failed" | "disabled" | "expired" | "cancelled" | "timedOut";

export type Launch = {
  id: string;
  machineId: string;
  harness: SignInHarness;
  phase: LaunchPhase;
  startedAt: string;
  deadline: string;
  endedAt?: string;
  device?: { verificationUrl: string; userCode: string };
  reason?: string;
  message?: string;
  exitCode?: number;
  /** The host of a page Codex gave that isn't OpenAI's: neither it nor its code is shown. */
  unverifiedHost?: string;
  account?: { signedIn: boolean; method?: string; provider?: string; plan?: string };
  checked?: boolean;
};

const WAITING: LaunchPhase[] = ["starting", "waiting", "verifying"];
/** Still going: until Core marks it ended (after a sign-in, once the machine was checked again). */
export const running = (launch: Launch | null | undefined) => !!launch && !launch.endedAt;
/** The CLI hasn't finished yet. */
export const waiting = (launch: Launch | null | undefined) => !!launch && WAITING.includes(launch.phase) && !launch.endedAt;

// The key of each launch this page started, by launch: never stored.
const keys = new Map<string, string>();

const path = (machineId: string) => `/machines/${encodeURIComponent(machineId)}/sign-in`;

/** This machine's launch of `harness`, with its device code when this page started it. */
export async function readLaunch(machineId: string, harness: SignInHarness, launchId?: string): Promise<Launch | null> {
  const key = launchId ? keys.get(launchId) : undefined;
  const answer = await api<{ launches?: Launch[] }>(path(machineId), key ? { headers: { "X-Yuzuno-Sign-In-Key": key } } : undefined);
  return (answer.launches || []).find((launch) => launch.harness === harness) ?? null;
}

/** Starts one on the user's consent; one already running is answered instead. */
export async function startLaunch(machineId: string, harness: SignInHarness): Promise<{ launch: Launch; already: boolean }> {
  try {
    const answer = await api<{ launch: Launch; key: string }>(path(machineId), { method: "POST", body: JSON.stringify({ harness }) });
    keys.set(answer.launch.id, answer.key);
    return { launch: answer.launch, already: false };
  } catch (error) {
    if (error instanceof HttpError && error.code === "sign_in_running") {
      const launch = await readLaunch(machineId, harness);
      if (launch) return { launch, already: true };
    }
    throw error;
  }
}

export async function cancelLaunch(machineId: string, launchId: string): Promise<Launch> {
  return (await api<{ launch: Launch }>(`${path(machineId)}/${encodeURIComponent(launchId)}`, { method: "DELETE" })).launch;
}

/** The fixed command each sign-in runs, as the consent shows it. */
export const COMMANDS: Record<SignInHarness, string> = {
  claude: "claude auth login --claudeai",
  codex: "codex app-server  →  account/login/start { type: \"chatgptDeviceCode\" }",
};

export const launchWords = strings({
  open: { claude: "Sign in to Claude subscription", codex: "Sign in to Codex with ChatGPT" } as Record<SignInHarness, string>,
  inProgress: "Sign-in in progress",
  view: "View",
  cancel: "Cancel",
  close: "Close",
  done: "Back to the page",
  restart: "Start again",
  stop: "Cancel sign-in",
  closeKeeps: "Close (the sign-in goes on)",
  title: {
    claude: (machine: string) => `Sign in to Claude subscription on ${machine}`,
    codex: (machine: string) => `Sign in to Codex with ChatGPT on ${machine}`,
  },
  ask: {
    claude: "Let Yuzuno start one official Claude Code sign-in on this machine for you?",
    codex: "Let Yuzuno start one official Codex device sign-in on this machine for you?",
  },
  how: {
    claude: (machine: string) => `Claude Code opens its sign-in page in a browser on ${machine}, and the sign-in completes there. Yuzuno never takes or passes on a sign-in code, and entering one from another device is not offered.`,
    codex: "Codex gives an official OpenAI page and a short device code. You enter the code on OpenAI's page; Codex keeps the sign-in itself. If this Codex is signed in already, the new sign-in replaces it.",
  },
  showCommand: "Show command",
  authorize: "Authorize and start",
  starting: "Starting the official CLI…",
  waitingClaude: (machine: string, until: string) => `The official CLI is running. Finish the sign-in in the browser it opened on ${machine} (before ${until}).`,
  browserNote: (machine: string) => `The sign-in page opens on ${machine}. If that machine has no desktop browser open to you, this sign-in will time out.`,
  waitingCodex: (until: string) => `Open OpenAI's page and enter this code before ${until}. This updates by itself once you confirm there.`,
  codeLabel: "Device code",
  copy: "Copy",
  copied: "Copied",
  deviceNote: "Device sign-in may need to be turned on in your ChatGPT security settings, or by your workspace's admin.",
  verifying: "Checking that the CLI is signed in…",
  doneTitle: "Sign-in found",
  doneClaude: (machine: string, method: string) => `Claude Code on ${machine} reports it is signed in (${method}). The next message you send yourself confirms it works.`,
  notSubscriptionClaude: (method: string) => `This environment uses ${method}, not a Claude subscription, so Turns here are billed that way.`,
  doneCodex: (machine: string, plan: string) => `Codex on ${machine} is signed in with ChatGPT${plan ? ` · ${plan}` : ""}. The next message you send yourself confirms it works.`,
  notSubscriptionCodex: (kind: string) => `Codex reports a ${kind} sign-in, not a ChatGPT subscription.`,
  checkedNote: "The machine was checked again.",
  checkingNote: "Checking the machine again…",
  failedTitle: "Not signed in",
  disabledTitle: "Device sign-in is turned off",
  disabled: "This account, workspace or Codex server doesn't allow device sign-in. Turn it on in your ChatGPT security settings, or ask your workspace's admin.",
  expiredTitle: "This sign-in expired",
  expired: "The code is no longer valid. A new sign-in needs your authorization again.",
  cancelledTitle: "Sign-in cancelled",
  cancelled: "The sign-in was cancelled; nothing was changed by Yuzuno.",
  timedOutTitle: "Sign-in timed out",
  timedOut: "The sign-in was not finished in time and was stopped. A new sign-in needs your authorization again.",
  cliWords: "The CLI said",
  reasons: {
    claudeMissing: (machine: string) => `Claude Code was not found on ${machine}.`,
    codexMissing: (machine: string) => `Codex was not found on ${machine}.`,
    noBrowser: (machine: string) => `${machine} has no display or BROWSER for this session, so Claude Code's sign-in page can't open there. Sign in at that machine's own desktop instead.`,
    cswap: () => "claude-swap manages Claude Code's logins on this computer: add or switch the account in claude-swap.",
    contained: () => "Codex doesn't run on contained machines, so it isn't signed in there.",
    exit: (_machine: string, code?: number) => `The CLI's sign-in ended without signing in${code == null ? "" : ` (exit ${code})`}.`,
    stillSignedOut: () => "The CLI finished but still reports it is not signed in.",
    statusUnreadable: () => "The CLI finished, but whether it is signed in couldn't be read. Check the machine again.",
    denied: () => "The sign-in was denied on OpenAI's page.",
    codexUnverifiedPage: (machine: string, _code?: number, host?: string) =>
      `Codex on ${machine} gave a sign-in page ${host ? `on ${host}` : "that couldn't be read"}, not OpenAI's own (auth.openai.com/codex/device). Yuzuno didn't show it or its code, and stopped this sign-in. That Codex may be set to another sign-in server (CODEX_APP_SERVER_LOGIN_ISSUER).`,
    codexUnreadable: (machine: string) => `Codex on ${machine} answered the device sign-in in a way Yuzuno couldn't read, so nothing was shown.`,
    codexTimedOut: () => "Codex ended the device sign-in after 15 minutes.",
    unsupported: () => "Signing in from Yuzuno isn't available on this computer.",
    other: (machine: string) => `The sign-in on ${machine} stopped before it finished.`,
  } as Record<string, (machine: string, code?: number, host?: string) => string>,
  replaced: "A new sign-in started elsewhere replaced this one.",
  codexTitle: "Codex sign-in",
  codexLine: (version: string) => `Codex ${version}. The machine check doesn't read Codex's sign-in; a sign-in here reports it when it ends.`,
  codexContained: "Codex doesn't run on this contained machine, so it isn't signed in here.",
}, {
  open: { claude: "登录 Claude 订阅", codex: "用 ChatGPT 登录 Codex" },
  inProgress: "登录进行中",
  view: "查看",
  cancel: "取消",
  close: "关闭",
  done: "返回原页面",
  restart: "重新开始",
  stop: "取消登录",
  closeKeeps: "关闭（登录继续）",
  title: {
    claude: (machine: string) => `在 ${machine} 登录 Claude 订阅`,
    codex: (machine: string) => `在 ${machine} 用 ChatGPT 登录 Codex`,
  },
  ask: {
    claude: "允许 Yuzuno 在这台机器上为你启动一次官方 Claude Code 登录？",
    codex: "允许 Yuzuno 在这台机器上为你启动一次官方 Codex 设备码登录？",
  },
  how: {
    claude: (machine: string) => `Claude Code 会在 ${machine} 的浏览器里打开登录页，并在那里完成登录。Yuzuno 不接收也不转交登录码，不提供从其他设备输入登录码。`,
    codex: "Codex 会给出 OpenAI 官方网址和一次性设备码。你在 OpenAI 页面输入设备码，登录由 Codex 自行保存。若这台机器的 Codex 已登录，新的登录会替换它。",
  },
  showCommand: "查看命令",
  authorize: "授权并开始登录",
  starting: "正在启动官方 CLI…",
  waitingClaude: (machine: string, until: string) => `官方 CLI 已启动。请在它于 ${machine} 打开的浏览器里完成授权（${until} 前）。`,
  browserNote: (machine: string) => `登录页在 ${machine} 上打开。若你用不到那台机器上的桌面浏览器，此次登录会超时。`,
  waitingCodex: (until: string) => `打开 OpenAI 页面，在 ${until} 前输入此设备码。你在那里确认后，这里会自动更新。`,
  codeLabel: "设备码",
  copy: "复制",
  copied: "已复制",
  deviceNote: "设备码登录可能需要在 ChatGPT 安全设置中开启，或由工作区管理员开启。",
  verifying: "正在确认 CLI 已登录…",
  doneTitle: "已找到登录",
  doneClaude: (machine: string, method: string) => `${machine} 的 Claude Code 报告已登录（${method}）。下一次手动发送成功后可确认实际可用。`,
  notSubscriptionClaude: (method: string) => `这个环境使用 ${method}，不是 Claude 订阅；这里的回合按其计费。`,
  doneCodex: (machine: string, plan: string) => `${machine} 的 Codex 已用 ChatGPT 登录${plan ? ` · ${plan}` : ""}。下一次手动发送成功后可确认实际可用。`,
  notSubscriptionCodex: (kind: string) => `Codex 报告的是 ${kind} 登录，不是 ChatGPT 订阅。`,
  checkedNote: "已重新检查这台机器。",
  checkingNote: "正在重新检查这台机器…",
  failedTitle: "未登录",
  disabledTitle: "设备码登录未开启",
  disabled: "此账户、工作区或 Codex 服务器不允许设备码登录。可在 ChatGPT 安全设置中开启，或请工作区管理员开启。",
  expiredTitle: "本次授权已过期",
  expired: "旧码已失效。新的登录需要再次授权。",
  cancelledTitle: "已取消登录",
  cancelled: "登录已取消；Yuzuno 没有做任何更改。",
  timedOutTitle: "登录超时",
  timedOut: "未在时限内完成授权，登录已停止。新的登录需要再次授权。",
  cliWords: "CLI 的原话",
  reasons: {
    claudeMissing: (machine: string) => `${machine} 上找不到 Claude Code。`,
    codexMissing: (machine: string) => `${machine} 上找不到 Codex。`,
    noBrowser: (machine: string) => `${machine} 的这个会话没有显示器或 BROWSER，Claude Code 的登录页无法在那里打开。请在那台机器自己的桌面上登录。`,
    cswap: () => "这台电脑的 Claude Code 登录由 claude-swap 管理：请在 claude-swap 中添加或切换账号。",
    contained: () => "隔离机器不运行 Codex，因此不在那里登录。",
    exit: (_machine: string, code?: number) => `CLI 的登录未完成就结束了${code == null ? "" : `（退出码 ${code}）`}。`,
    stillSignedOut: () => "CLI 已结束，但仍报告未登录。",
    statusUnreadable: () => "CLI 已结束，但读不到它是否已登录。请重新检查这台机器。",
    denied: () => "登录在 OpenAI 页面被拒绝。",
    codexUnverifiedPage: (machine: string, _code?: number, host?: string) =>
      `${machine} 的 Codex 给出的登录页${host ? `位于 ${host}` : "无法解析"}，不是 OpenAI 官方页面（auth.openai.com/codex/device）。Yuzuno 没有显示该页面和设备码，并已停止此次登录。那台机器的 Codex 可能被设为其他登录服务器（CODEX_APP_SERVER_LOGIN_ISSUER）。`,
    codexUnreadable: (machine: string) => `${machine} 的 Codex 对设备码登录的回答无法读取，因此没有显示任何内容。`,
    codexTimedOut: () => "Codex 在 15 分钟后结束了设备码登录。",
    unsupported: () => "这台电脑不支持从 Yuzuno 登录。",
    other: (machine: string) => `${machine} 上的登录在完成前停止了。`,
  },
  replaced: "另一个新开始的登录取代了这一个。",
  codexTitle: "Codex 登录",
  codexLine: (version: string) => `Codex ${version}。机器检查不读取 Codex 的登录状态；在此登录结束时会报告结果。`,
  codexContained: "这台隔离机器不运行 Codex，因此不在这里登录。",
});

/** Why a launch ended, in words. */
export function reasonText(launch: Launch, machine: string, language: Language) {
  const reasons = launchWords(language).reasons;
  return (reasons[launch.reason ?? ""] ?? reasons.other)(machine, launch.exitCode, launch.unverifiedHost);
}

/** A deadline as a time of day. */
export function untilText(deadline: string, language: Language) {
  const at = new Date(deadline);
  return Number.isNaN(at.getTime()) ? deadline
    : at.toLocaleTimeString(language === "zh-Hans" ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit" });
}
