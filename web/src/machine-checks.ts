import { HttpError, post } from "./api";
import { DSH_NAME } from "./dsh";
import { strings, type Language } from "./i18n";
import type { CodexAccount } from "./codex-account";
import type { FirstRunItem } from "./machine-first-run";

/** Whether a Harness CLI answered `--version`, and for Claude Code what its
 * sign-in check said (`signIn`). */
export interface HarnessCheck {
  harness: "codex" | "claude" | string;
  supported: boolean;
  found: boolean;
  executable?: string;
  version?: string;
  error?: string;
  /** Claude Code: what its `claude auth status` said, on the Core host as Core
   * runs it, on an SSH machine as SSH runs it there. A clear signed-out answer
   * also makes it unavailable, with `error` saying where to sign in; unknown
   * leaves it found and keeps the reason here. Absent where it wasn't asked or
   * didn't say. */
  signIn?: {
    /** notSetUp: on a contained SSH machine before its first Claude start,
     * the CLI runs but Yuzuno's folders for its sessions aren't made yet
     * (`folder` names the one it will use); a sign-in's start makes them. */
    state: "signedIn" | "signedOut" | "unknown" | "notSetUp";
    method?: string;
    folder?: string;
    detail?: string;
    /** `apiProvider`: firstParty, or the cloud platform it runs on (YN-283). */
    provider?: string;
    /** Where an API key login's key comes from, by name; never the key. */
    keySource?: string;
    /** A stored login's latest expected end, as Claude Code reported it. */
    expiresAt?: string;
  };
  /** Codex (YN-283): its login as the check read it there; absent where it
   * wasn't read (not found, a contained machine, or a check from before). */
  account?: CodexAccount;
}

// A check's harness words, in the interface language where a page passes it
// (T-189). Harness names, versions, methods and Core's reasons stay as written.
const harnessWords = strings({
  signedIn: (method?: string) => `The CLI answered --version and reports it is signed in${method ? ` (${method})` : ""}.`,
  signedOut: "The CLI answered --version and reports it is not signed in.",
  signInUnknown: (detail?: string) => `The CLI answered --version. Whether it is signed in could not be checked: ${detail ?? "no reason given"}`,
  signInUnchecked: "The CLI answered --version. Sign-in is not checked.",
  notSetUp: "The CLI answered --version. Yuzuno’s folders for its sessions here aren’t set up yet; signing in sets them up.",
  coreHostOnly: (name: string) => `${name} · Core host only`,
  found: (name: string, version?: string) => `${name} found${version ? ` · ${version}` : ""}`,
  unavailable: (name: string) => `${name} unavailable`,
}, {
  signedIn: (method) => `CLI 响应了 --version，并报告已登录${method ? `（${method}）` : ""}。`,
  signedOut: "CLI 响应了 --version，并报告未登录。",
  signInUnknown: (detail) => `CLI 响应了 --version。无法检查是否已登录：${detail ?? "未说明原因"}`,
  signInUnchecked: "CLI 响应了 --version。未检查登录状态。",
  notSetUp: "CLI 响应了 --version。Yuzuno 在这里为它准备的会话目录还没建立，登录时会一并建立。",
  coreHostOnly: (name) => `${name} · 仅限 Core 主机`,
  found: (name, version) => `已找到 ${name}${version ? ` · ${version}` : ""}`,
  unavailable: (name) => `${name} 不可用`,
});

/** The found chip's tip: what was checked, sign-in included where it was. */
export function harnessTip(check: HarnessCheck, language: Language = "en") {
  const t = harnessWords(language);
  if (check.signIn?.state === "signedIn") return t.signedIn(check.signIn.method);
  if (check.signIn?.state === "unknown") return t.signInUnknown(check.signIn.detail);
  if (check.signIn?.state === "signedOut") return t.signedOut;
  if (check.signIn?.state === "notSetUp") return t.notSetUp;
  return t.signInUnchecked;
}
/** What Core could reach and run at one moment. Never a live status. */
export interface MachineCheck {
  machineId: string;
  startedAt: string;
  checkedAt: string;
  durationMs: number;
  reachable: boolean;
  error?: string;
  /** `user`: the system user the check ran as there (YN-283). */
  host?: { hostname: string; platform: string; home: string; user?: string };
  harnesses: HarnessCheck[];
  defaultFolder?: { path: string; resolved?: string; error?: string };
  /** An SSH machine's first-run items (YN-280); absent for the Core host and
   * for a check from before them. */
  firstRun?: FirstRunItem[];
}

/** Older results are labelled; age alone never means a machine is offline. */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/** The user's own check: Core stores it, and it may end a stop of the
 * machine's remote session (an SSH machine whose host changed, say). */
export function runMachineCheck(machineId: string) {
  return post<MachineCheck>(`/machines/${encodeURIComponent(machineId)}/check`);
}

/** A check a page makes by itself (YN-293): stored as the user's own is, it
 * joins one of the machine as stored that is already running and never ends
 * a stop of its remote session. A Core from before it has no such route:
 * its answer there (404, or 405 from the page fallback) is `unsupported`,
 * and no check of the user's own is made in its place. */
export async function runAutoCheck(machineId: string): Promise<MachineCheck | { unsupported: true }> {
  try {
    return await post<MachineCheck>(`/machines/${encodeURIComponent(machineId)}/auto-check`);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 405)) return { unsupported: true };
    throw error;
  }
}

/** Core's answer to a check, if it is one; anything else is not taken for a result. */
export function asMachineCheck(value: unknown): MachineCheck {
  const v = value as Partial<MachineCheck> | null;
  if (v && typeof v === "object" && typeof v.machineId === "string" && typeof v.startedAt === "string"
    && typeof v.checkedAt === "string" && typeof v.reachable === "boolean" && Array.isArray(v.harnesses))
    return v as MachineCheck;
  throw new Error("Core’s answer was not a check");
}

// How long ago, in the interface language where a page passes it (T-189).
const ages = strings({
  unknown: "at an unknown time",
  justNow: "just now",
  minutes: (n: number) => `${n} min ago`,
  hours: (n: number) => `${n} h ago`,
  days: (n: number) => `${n} d ago`,
}, {
  unknown: "时间未知",
  justNow: "刚刚",
  minutes: (n) => `${n} 分钟前`,
  hours: (n) => `${n} 小时前`,
  days: (n) => `${n} 天前`,
});

export function checkAge(check: MachineCheck, now = Date.now(), language: Language = "en") {
  const t = ages(language);
  const at = Date.parse(check.checkedAt);
  if (Number.isNaN(at)) return { label: t.unknown, stale: true };
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  const label =
    seconds < 45
      ? t.justNow
      : seconds < 3600
        ? t.minutes(Math.max(1, Math.round(seconds / 60)))
        : seconds < 86400
          ? t.hours(Math.round(seconds / 3600))
          : t.days(Math.round(seconds / 86400));
  return { label, stale: now - at > STALE_AFTER_MS };
}

export const harnessName = (harness: string) =>
  harness === "claude"
    ? "Claude Code"
    : harness === "codex"
      ? "Codex"
      : harness === "opencode"
        ? "OpenCode"
        : harness === "dsh"
          ? DSH_NAME
          : harness;

/** The harness an Agent runs; Agents from before harnesses were named ran Codex. */
export const agentHarnessName = (agent: { harness?: string }) => harnessName(agent.harness || "codex");

/** The native session an Agent continues, once its harness has one. */
export const nativeSession = (agent: { harness?: string; claudeSessionId?: string; opencodeSessionId?: string; dshSessionId?: string; threadId?: string }) =>
  agent.harness === "claude" ? agent.claudeSessionId : agent.harness === "opencode" ? agent.opencodeSessionId
    : agent.harness === "dsh" ? agent.dshSessionId : agent.threadId;

export function harnessLabel(check: HarnessCheck, language: Language = "en") {
  const t = harnessWords(language);
  const name = harnessName(check.harness);
  if (!check.supported) return t.coreHostOnly(name);
  if (check.found) return t.found(name, check.version);
  // Missing, failing and timing out all mean it cannot be used; the reason
  // is shown beside it.
  return t.unavailable(name);
}
