/** A machine's Claude Code or Codex sign-in, started by the user (YN-283;
 * Core's sign_in_launch.rs). Core runs the machine's own CLI. What it asks of
 * the user is shown only to the page that started it: Claude Code's link to
 * Anthropic's page, which comes back to that CLI by itself, or a Codex device
 * sign-in's official page and short code. That page's key is kept here, in
 * memory, and sent back to read them. A Core that takes the code Anthropic's
 * page shows (`takesCode`; only tests and the isolated preview do) has this
 * page pass it on once, for that launch. No password or token is taken. */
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
  /** Claude Code's link to Anthropic's sign-in page, once it asks for the code that page shows;
   * only from a Core that takes that code. */
  authorize?: { url: string };
  /** Claude Code's link for a browser on the Core host: once signed in there, Anthropic's page
   * returns to that CLI by itself, with no code. Core gives it only once this browser opened
   * `reach`, so only to a browser that is where that return goes. */
  returnPage?: { url: string };
  /** Until then, where this browser goes first (`reachCore`): a one-time address on the Core host's
   * loopback that only Core answers, for this launch. */
  reach?: { url: string };
  /** Why it ended; while it waits again, why (`claudeCodeIncomplete`). */
  reason?: string;
  message?: string;
  exitCode?: number;
  /** The host of a page the CLI gave that isn't the service's own: it isn't shown. */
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

/** This machine's launch of `harness`, with its device code when this page started it; and whether
 * a Claude sign-in there takes the code Anthropic's page shows (Core's `takesCode`: not in a build
 * users run). */
export async function readLaunch(machineId: string, harness: SignInHarness, launchId?: string): Promise<{ launch: Launch | null; takesCode: boolean }> {
  const key = launchId ? keys.get(launchId) : undefined;
  const answer = await api<{ launches?: Launch[]; takesCode?: boolean }>(path(machineId), key ? { headers: { "X-Yuzuno-Sign-In-Key": key } } : undefined);
  return { launch: (answer.launches || []).find((launch) => launch.harness === harness) ?? null, takesCode: answer.takesCode === true };
}

/** Starts one on the user's consent; one already running is answered instead. */
export async function startLaunch(machineId: string, harness: SignInHarness): Promise<{ launch: Launch; already: boolean }> {
  try {
    const answer = await api<{ launch: Launch; key: string }>(path(machineId), { method: "POST", body: JSON.stringify({ harness }) });
    keys.set(answer.launch.id, answer.key);
    return { launch: answer.launch, already: false };
  } catch (error) {
    if (error instanceof HttpError && error.code === "sign_in_running") {
      const { launch } = await readLaunch(machineId, harness);
      if (launch) return { launch, already: true };
    }
    throw error;
  }
}

export async function cancelLaunch(machineId: string, launchId: string): Promise<Launch> {
  return (await api<{ launch: Launch }>(`${path(machineId)}/${encodeURIComponent(launchId)}`, { method: "DELETE" })).launch;
}

/** Whether this page started that launch (and so sees what it asks for). */
export const holds = (launchId: string | undefined) => !!launchId && keys.has(launchId);

/** A code as Anthropic's page shows it, `<code>#<state>`: one line of printable ASCII with one `#`
 * inside (Core's claude_code_ok). */
export function wholeCode(code: string) {
  return code.length >= 8 && code.length <= 1024 && /^[!-~]+$/.test(code)
    && code.split("#").length === 2 && !code.startsWith("#") && !code.endsWith("#");
}

/** Gives the Claude sign-in this page started the code Anthropic's page showed. Core types it into
 * that launch's Claude Code, on its machine, and keeps it nowhere. */
export async function sendCode(machineId: string, launchId: string, code: string): Promise<Launch> {
  const key = keys.get(launchId);
  const headers: Record<string, string> = key ? { "X-Yuzuno-Sign-In-Key": key } : {};
  return (await api<{ launch: Launch }>(`${path(machineId)}/${encodeURIComponent(launchId)}/code`,
    { method: "POST", headers, body: JSON.stringify({ code }) })).launch;
}

/** Whether this page is served from the Core host's own loopback. Only such a page asks Core
 * whether this browser is there (`reachCore`): it needs no permission to reach `localhost`, and a
 * phone or another computer is never served so. Being served so proves nothing (a page through a
 * tunnel is too): only Core's answer to `reach` gives the link that returns by itself. */
export function onCoreHost(hostname = window.location.hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** Opens the address Core gave this page (`Launch.reach`), as `GET` with nothing else: no
 * credentials, referrer or cache, and nothing read from the answer. Core answers it only on its own
 * host's loopback and only for this launch; whether this browser got there is what Core says next,
 * by giving the return link or not. Never Claude Code's own address. Given up after `wait` ms. */
export async function reachCore(url: string, wait = 3000) {
  if (!/^http:\/\/localhost:\d{1,5}\/yuzuno-reach\/[0-9a-f]{64}$/.test(url)) return;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), wait);
  try {
    await fetch(url, { mode: "no-cors", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: stop.signal });
  } catch {
    /* not reached from here: Core gives no link */
  } finally {
    clearTimeout(timer);
  }
}

/** The host a sign-in link opens, as shown beside it. */
export function pageHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** The fixed command each sign-in runs, as the consent shows it. */
export const COMMANDS: Record<SignInHarness, string> = {
  claude: "claude auth login --claudeai",
  codex: "codex app-server  →  account/login/start { type: \"chatgptDeviceCode\" }",
};

export const launchWords = strings({
  open: { claude: "Sign in to Claude subscription", codex: "Sign in to Codex with ChatGPT" } as Record<SignInHarness, string>,
  /** A machine's page (YN-293): signed in already, or not known to need it. */
  switchAccount: "Switch account…",
  signInAnyway: "Sign in anyway…",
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
    claude: (machine: string, returns: boolean, takesCode: boolean) => !returns
      ? `Claude Code on ${machine} gives a link to Anthropic's sign-in page. Open it on this device and sign in; Anthropic's page then shows a code. Paste it here and Yuzuno types it once into that same Claude Code, which finishes the sign-in and keeps it. Yuzuno doesn't keep the code.`
      : takesCode
        ? `Claude Code on ${machine} gives a link to Anthropic's sign-in page. Open it on this computer and sign in: the page comes back to that same Claude Code, which finishes the sign-in and keeps it. If it can't come back, Anthropic's page shows a code to paste here instead.`
        : `Claude Code on ${machine} gives a link to Anthropic's sign-in page. Open it in a browser on this computer and sign in: the page comes back to that same Claude Code, which finishes the sign-in and keeps it. No code passes through Yuzuno.`,
    codex: "Codex gives an official OpenAI page and a short device code. You enter the code on OpenAI's page; Codex keeps the sign-in itself. If this Codex is signed in already, the new sign-in replaces it.",
  },
  notHere: (machine: string) => `Claude Code on ${machine} can't be signed in from this device yet. After you sign in, Anthropic's page sends the browser back to Claude Code at localhost on the computer Yuzuno Core runs on, and only a browser on that computer gets there. Open Yuzuno in a browser on that computer and sign in there; this page shows the result once ${machine} is checked again.`,
  notHereNote: "This version of Yuzuno doesn't take the code Anthropic's page can show instead.",
  showCommand: "Show command",
  authorize: "Authorize and start",
  starting: "Starting the official CLI…",
  gettingLink: "Starting Claude Code and getting its sign-in link…",
  checkingReach: "Checking that this browser is on the computer Yuzuno Core runs on…",
  unreachable: (machine: string) => `Yuzuno Core couldn't confirm that this browser is on the computer it runs on (a page opened through a tunnel, say), so the sign-in can't come back to Claude Code on ${machine} by itself from here, and no link is given. Signing in this way isn't supported here yet. Cancel this sign-in and start it in a browser on the computer Yuzuno Core runs on.`,
  linkStep: "1. Open Anthropic's sign-in page and sign in.",
  openPage: "Open Anthropic's sign-in page",
  codeStep: (until: string) => `2. Paste the code Anthropic's page shows, before ${until}.`,
  claudeCodeLabel: "Code from Anthropic's page",
  finish: "Finish sign-in",
  codeKept: (machine: string) => `The code goes once to Claude Code on ${machine}; Yuzuno doesn't keep it.`,
  noCodeThere: "Opened from Yuzuno on the computer Core runs on, the sign-in comes back by itself, with no code.",
  returnStep: (machine: string) => `Open Anthropic's sign-in page and sign in. It comes back to Claude Code on ${machine} by itself, and Yuzuno checks ${machine} again.`,
  returnNote: (machine: string) => `No code passes through Yuzuno: Claude Code on ${machine} finishes the sign-in with Anthropic and keeps it.`,
  useCode: "The page didn't come back? Use a code instead",
  notWhole: "That isn't the whole code: copy all of it, including the # in the middle.",
  askedAgain: "Claude Code asked for the whole code again: copy all of it, including the # in the middle.",
  elsewhere: "This sign-in was started on another page, or before this page reloaded, so what it asks for shows only there. Cancel it to start again here.",
  codeRefused: {
    sign_in_not_a_code: "That isn't the whole code: copy all of it, including the # in the middle.",
    sign_in_not_asking: "This sign-in isn't waiting for a code any more.",
    sign_in_not_yours: "This sign-in was started on another page, so it takes its code only there.",
    sign_in_not_found: "This sign-in has ended.",
    sign_in_no_code: "This Yuzuno doesn't take a code for a sign-in.",
  } as Record<string, string>,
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
    claudeLoginFailed: (machine: string) => `Anthropic didn't accept that code, so Claude Code on ${machine} isn't signed in. Start again for a new link and code.`,
    claudeReturnFailed: (machine: string) => `Anthropic's page came back, but Claude Code on ${machine} couldn't finish the sign-in, so it isn't signed in. Start again for a new link.`,
    claudeNoReturn: (machine: string) => `Claude Code on ${machine} gave no link that comes back to it by itself, so this sign-in was stopped. This version of Yuzuno doesn't take the code Anthropic's page shows instead.`,
    claudeReturnPortTaken: (machine: string) => `The port Claude Code on ${machine} comes back to is already in use on the computer Yuzuno Core runs on, so this sign-in was stopped. Starting again gives Claude Code a new port.`,
    claudeReturnPortUnknown: (machine: string) => `Yuzuno couldn't tell whether the port Claude Code on ${machine} comes back to is free on the computer Yuzuno Core runs on, so this sign-in was stopped. Start again.`,
    claudeReturnForwardFailed: (machine: string) => `Yuzuno couldn't keep the address the sign-in comes back to forwarded from ${machine} to the computer Yuzuno Core runs on over SSH, so this sign-in was stopped. Check that ${machine} allows SSH port forwarding (AllowTcpForwarding).`,
    foldersRefused: (machine: string, _code?: number, _host?: string, why?: string) =>
      `The folders Yuzuno keeps for Claude's sessions on ${machine} can't be used, so Claude Code wasn't started and nothing was signed in.${why ? ` Why: ${why.replace(/[.。]\s*$/, "")}.` : ""} Fix that folder on ${machine}, check the machine again, then sign in.`,
    claudeUnverifiedPage: (machine: string, _code?: number, host?: string) =>
      `Claude Code on ${machine} gave a sign-in link ${host ? `on ${host}` : "that couldn't be read"}, not Anthropic's own page (claude.ai). Yuzuno didn't show it, and stopped this sign-in. That Claude Code may be set to another sign-in server.`,
    claudeUnreadable: (machine: string) => `Claude Code on ${machine} asked for a code without a sign-in link Yuzuno could read, so nothing was shown and the sign-in was stopped.`,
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
  } as Record<string, (machine: string, code?: number, host?: string, why?: string) => string>,
  replaced: "A new sign-in started elsewhere replaced this one.",
  codexTitle: "Codex sign-in",
  codexContained: "Codex doesn't run on this contained machine, so it isn't signed in here.",
}, {
  open: { claude: "登录 Claude 订阅", codex: "用 ChatGPT 登录 Codex" },
  switchAccount: "切换账号…",
  signInAnyway: "仍要登录…",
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
    claude: (machine: string, returns: boolean, takesCode: boolean) => !returns
      ? `${machine} 上的 Claude Code 会给出 Anthropic 登录页的链接。在这台设备上打开并登录后，Anthropic 页面会显示一段代码。把它粘贴到这里，Yuzuno 会把它输入同一个 Claude Code 一次，由它完成登录并自行保存。Yuzuno 不保存这段代码。`
      : takesCode
        ? `${machine} 上的 Claude Code 会给出 Anthropic 登录页的链接。在这台电脑上打开并登录后，页面会自动回到同一个 Claude Code，由它完成登录并自行保存。若不能自动返回，Anthropic 页面会显示一段代码，改为粘贴到这里即可。`
        : `${machine} 上的 Claude Code 会给出 Anthropic 登录页的链接。在这台电脑的浏览器中打开并登录后，页面会自动回到同一个 Claude Code，由它完成登录并自行保存。Yuzuno 不经手任何代码。`,
    codex: "Codex 会给出 OpenAI 官方网址和一次性设备码。你在 OpenAI 页面输入设备码，登录由 Codex 自行保存。若这台机器的 Codex 已登录，新的登录会替换它。",
  },
  notHere: (machine: string) => `暂时无法在这台设备上为 ${machine} 的 Claude Code 登录。登录后，Anthropic 页面会把浏览器送回运行 Yuzuno Core 那台电脑上 localhost 的 Claude Code，只有那台电脑上的浏览器能到达。请在那台电脑的浏览器中打开 Yuzuno 登录；重新检查 ${machine} 后，这里会显示结果。`,
  notHereNote: "这一版 Yuzuno 不接收 Anthropic 页面可能显示的代码。",
  showCommand: "查看命令",
  authorize: "授权并开始登录",
  starting: "正在启动官方 CLI…",
  gettingLink: "正在启动 Claude Code 并获取登录链接…",
  checkingReach: "正在确认这个浏览器是否在运行 Yuzuno Core 的电脑上…",
  unreachable: (machine: string) => `Yuzuno Core 无法确认这个浏览器在它所在的电脑上（例如经隧道打开的页面），登录无法从这里自动回到 ${machine} 上的 Claude Code，因此不给出链接。这种方式暂不支持在这里登录。请取消此次登录，并在运行 Yuzuno Core 的那台电脑的浏览器中重新开始。`,
  linkStep: "1. 打开 Anthropic 登录页并登录。",
  openPage: "打开 Anthropic 登录页",
  codeStep: (until: string) => `2. 在 ${until} 前粘贴 Anthropic 页面显示的代码。`,
  claudeCodeLabel: "Anthropic 页面上的代码",
  finish: "完成登录",
  codeKept: (machine: string) => `代码只交给 ${machine} 上的 Claude Code 一次，Yuzuno 不保存。`,
  noCodeThere: "在运行 Core 的那台电脑上用 Yuzuno 打开登录，会自动返回，无需代码。",
  returnStep: (machine: string) => `打开 Anthropic 登录页并登录。页面会自动回到 ${machine} 上的 Claude Code，Yuzuno 随后重新检查 ${machine}。`,
  returnNote: (machine: string) => `Yuzuno 不经手任何代码：由 ${machine} 上的 Claude Code 向 Anthropic 完成并保存登录。`,
  useCode: "页面没有自动返回？改用代码",
  notWhole: "这不是完整的代码：请完整复制，包括中间的 #。",
  askedAgain: "Claude Code 要求输入完整代码：请完整复制，包括中间的 #。",
  elsewhere: "这次登录是在另一个页面（或本页刷新前）开始的，它要求的内容只在那里显示。取消后可在这里重新开始。",
  codeRefused: {
    sign_in_not_a_code: "这不是完整的代码：请完整复制，包括中间的 #。",
    sign_in_not_asking: "这次登录已不在等待代码。",
    sign_in_not_yours: "这次登录是在另一个页面开始的，只能在那里输入代码。",
    sign_in_not_found: "这次登录已结束。",
    sign_in_no_code: "这个 Yuzuno 不接收登录代码。",
  },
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
    claudeLoginFailed: (machine: string) => `Anthropic 没有接受这段代码，${machine} 上的 Claude Code 未登录。重新开始可获得新的链接和代码。`,
    claudeReturnFailed: (machine: string) => `Anthropic 页面已返回，但 ${machine} 上的 Claude Code 没能完成登录，所以仍未登录。重新开始可获得新的链接。`,
    claudeNoReturn: (machine: string) => `${machine} 上的 Claude Code 没有给出能自动返回的链接，此次登录已停止。这一版 Yuzuno 不接收 Anthropic 页面显示的代码。`,
    claudeReturnPortTaken: (machine: string) => `${machine} 上的 Claude Code 返回所用的端口在运行 Yuzuno Core 的电脑上已被占用，此次登录已停止。重新开始时 Claude Code 会换一个端口。`,
    claudeReturnPortUnknown: (machine: string) => `Yuzuno 无法确认 ${machine} 上的 Claude Code 返回所用的端口在运行 Yuzuno Core 的电脑上是否空闲，此次登录已停止。请重新开始。`,
    claudeReturnForwardFailed: (machine: string) => `Yuzuno 无法通过 SSH 把 ${machine} 上登录返回的地址持续转发到运行 Yuzuno Core 的电脑，此次登录已停止。请确认 ${machine} 允许 SSH 端口转发（AllowTcpForwarding）。`,
    foldersRefused: (machine: string, _code?: number, _host?: string, why?: string) =>
      `Yuzuno 在 ${machine} 上为 Claude 会话保留的目录无法使用，因此没有启动 Claude Code，也没有登录。${why ? `原因：${why.replace(/[.。]\s*$/, "")}。` : ""}请在 ${machine} 上修正该目录，重新检查这台机器后再登录。`,
    claudeUnverifiedPage: (machine: string, _code?: number, host?: string) =>
      `${machine} 的 Claude Code 给出的登录链接${host ? `位于 ${host}` : "无法解析"}，不是 Anthropic 官方页面（claude.ai）。Yuzuno 没有显示它，并已停止此次登录。那台机器的 Claude Code 可能被设为其他登录服务器。`,
    claudeUnreadable: (machine: string) => `${machine} 的 Claude Code 要求输入代码，但给出的登录链接无法读取，因此没有显示任何内容，登录已停止。`,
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
  codexContained: "这台隔离机器不运行 Codex，因此不在这里登录。",
});

/** Why a launch ended, in words. */
export function reasonText(launch: Launch, machine: string, language: Language) {
  const reasons = launchWords(language).reasons;
  return (reasons[launch.reason ?? ""] ?? reasons.other)(machine, launch.exitCode, launch.unverifiedHost, launch.message);
}

/** A deadline as a time of day. */
export function untilText(deadline: string, language: Language) {
  const at = new Date(deadline);
  return Number.isNaN(at.getTime()) ? deadline
    : at.toLocaleTimeString(language === "zh-Hans" ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit" });
}
