import { strings, type Language } from "./i18n";
import type { CallPermission, NativeItem, NativeTurn, UnrunCall } from "./types";

/**
 * Calls Claude Code did not run (YN-267), as Core records them
 * (core/src/claude_permissions.rs): on each call's Item its `permission`,
 * and on the Turn its `unrun`, by the result's own list. Who decided and
 * why are worded here; the decider's or the user's own words are shown as
 * plain text, never as markup or an action. A call that did not run is not
 * one that failed: it never started.
 */
export const unrunWords = strings({
  notRun: "not run",
  why: "Why",
  reason: "Reason",
  code: "Code",
  byUser: "You declined it",
  byRule: "Denied by a permission rule",
  unchecked: "Auto mode couldn't check it (not a judgment that it is unsafe)",
  byClassifier: "Blocked by auto mode",
  byMode: "Not allowed in this permission mode",
  withReason: (source: string, reason: string) => `${source}: ${reason}`,
  noReason: "Not run (no reason given)",
  otherReason: (reason: string) => `Not run: ${reason}`,
  replied: (count: number) => `Replied · ${count} ${count === 1 ? "action" : "actions"} not run`,
  notRunCount: (count: number) => `${count} ${count === 1 ? "action" : "actions"} not run`,
  repliedNote: "Claude replied in this Turn. The actions below did not run; the reply doesn't mean they did.",
  stoppedNote: "The actions below did not run.",
  finalReply: "This Turn's reply",
  list: "Actions that did not run",
  showCall: (name: string) => `Show ${name} in this Turn`,
  switchHint: "To let actions like these run, switch to Ask before actions, then ask Claude to try again. Switching doesn't run or approve them.",
  switchToAsk: "Switch to Ask before actions",
  switching: "Switching…",
  switched: "Now Ask before actions. These actions still didn't run: ask Claude again when you want them.",
}, {
  notRun: "未运行",
  why: "原因来源",
  reason: "原因",
  code: "代码",
  byUser: "你已拒绝",
  byRule: "权限规则拒绝",
  unchecked: "自动模式未能检查（不是判定为不安全）",
  byClassifier: "自动模式阻止",
  byMode: "当前权限模式不允许",
  withReason: (source, reason) => `${source}：${reason}`,
  noReason: "未运行（未提供原因）",
  otherReason: (reason) => `未运行：${reason}`,
  replied: (count) => `已回复 · ${count} 项操作未执行`,
  notRunCount: (count) => `${count} 项操作未执行`,
  repliedNote: "Claude 已在本轮回复。下面的操作没有执行，回复也不表示它们已执行。",
  stoppedNote: "下面的操作没有执行。",
  finalReply: "本轮的回复",
  list: "未执行的操作",
  showCall: (name) => `在本轮中查看 ${name}`,
  switchHint: "要让这类操作运行，可改为「操作前询问」，再让 Claude 重试。切换不会运行或批准这些操作。",
  switchToAsk: "切换到操作前询问",
  switching: "正在切换…",
  switched: "已改为操作前询问。这些操作仍未执行，需要时请再让 Claude 去做。",
});
export type UnrunWords = ReturnType<typeof unrunWords>;

/** The call's record that it did not run, if Core has one. */
export function deniedPermission(item: NativeItem): CallPermission | null {
  const permission = item.permission;
  return permission && typeof permission === "object" && permission.outcome === "denied" ? permission : null;
}

/** Auto mode refused it without a verdict: its check could not run. */
export function notChecked(permission: Omit<CallPermission, "outcome">): boolean {
  return !!permission.unchecked || (permission.by === "classifier" && !!permission.code?.startsWith("auto_mode_"));
}

/** Auto mode decided it, by a verdict or for want of one. */
export function byAutoMode(permission: Omit<CallPermission, "outcome">): boolean {
  return notChecked(permission) || permission.by === "classifier";
}

/** Who decided and why, in a line: the user's or the decider's own reason
 * where one was given, and honestly none where none was. */
export function unrunSource(permission: Omit<CallPermission, "outcome">, t: UnrunWords): string {
  const reason = permission.reason?.trim();
  const source = permission.by === "user" ? t.byUser
    : notChecked(permission) ? t.unchecked
    : permission.by === "rule" ? t.byRule
    : permission.by === "classifier" ? t.byClassifier
    : permission.by === "mode" ? t.byMode
    : null;
  if (!source) return reason ? t.otherReason(reason) : t.noReason;
  return reason ? t.withReason(source, reason) : source;
}

/** What a call was to act on, in a line: its command, file, path, address
 * or pattern, cut at `max` characters. */
export function callTarget(item: NativeItem | undefined, max = 120): string | null {
  const input = item?.input;
  if (!input || typeof input !== "object") return null;
  const fields = input as Record<string, unknown>;
  for (const key of ["command", "file_path", "notebook_path", "path", "url", "pattern"]) {
    const value = fields[key];
    if (typeof value !== "string" || !value.trim()) continue;
    const line = value.trim().split("\n")[0];
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  }
  return null;
}

/** The Turn's calls that did not run, each with its Item where the Turn holds it. */
export function unrunCalls(turn: NativeTurn): { call: UnrunCall; item?: NativeItem }[] {
  const calls = Array.isArray(turn.unrun) ? turn.unrun.filter((call) => call && typeof call.toolUseId === "string") : [];
  return calls.map((call) => ({ call, item: turn.items.find((item) => item.id === call.toolUseId) }));
}

/** The words of the heading over a Turn's calls that did not run: "Replied"
 * only beside a reply Core marked as the Turn's final one. */
export function unrunHeading(turn: NativeTurn, count: number, language: Language): string {
  const t = unrunWords(language);
  return finalReply(turn) && turn.status !== "interrupted" ? t.replied(count) : t.notRunCount(count);
}

/** The reply Core marked as the Turn's final one. */
export function finalReply(turn: NativeTurn): NativeItem | undefined {
  return [...turn.items].reverse().find((item) => item.type === "agentMessage" && item.phase === "final_answer");
}
