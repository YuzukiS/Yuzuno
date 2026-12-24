/** New agent's status of the chosen machine (YN-293 §2): one area for the
 * Core host and SSH machines, saying what the newest check found for the
 * harness chosen there, from the first layer that has a problem
 * (connection, the CLI, its sign-in, its allowance), with every layer under
 * Details. Nothing here sends anything: it reads the check as stored or as
 * this page's own check answered, and what became of this opening's requests.
 *
 * Sign-in is offered only on reliable evidence that it is needed: a check
 * this opening asked for answered, no check of the machine is running, and
 * that check is under an hour old and found the CLI signed out (or, for
 * Claude Code, a Turn could not sign in after it). Unknown, not read, out of
 * date, unreachable, a request that failed and a Core that doesn't check by
 * itself each say what they are and offer none. */
import { claudeAuthOf, moment, signInView, signInWords } from "./claude-sign-in";
import { codexView, codexWords } from "./codex-account";
import type { Language } from "./i18n";
import { checkAge, harnessLabel, harnessName, harnessTip, STALE_AFTER_MS, type MachineCheck } from "./machine-checks";
import { newAgentText } from "./new-agent-text";
import type { WorkspaceMachine } from "./RemoteCreateAgent";
import { launchWords, type SignInHarness } from "./sign-in-launch";

/** How this opening's latest request for a machine's check ended. */
export type Outcome = { kind: "ok" } | { kind: "failed"; error: string } | { kind: "unsupported" };
/** Who asked for a check: the page by itself, or the user. */
export type Trigger = "auto" | "manual";
export type Tone = "ok" | "warn" | "fail" | "muted";
export type StatusHarness = "codex" | "claude" | "opencode" | "dsh";

/** One line of the status, the part said first in bold. */
export interface StatusLine { strong?: string; text: string }
/** One row of Details: a layer as far as the check got. */
export interface StatusFact {
  label: string;
  value: string;
  /** A reason as Core or SSH gave it, shown as written. */
  reason?: string;
  note?: string;
  /** The other harnesses the check found or didn't, as the Machines page names them. */
  chips?: { label: string; state: "found" | "missing" | "unsupported"; tip: string }[];
}
export interface MachineStatusView {
  tone: Tone;
  /** A short name for the state, for styles and tests. */
  state: string;
  tool: string;
  machine: string;
  checking: boolean;
  /** Checking with nothing stored yet: the mark turns, and nothing is dimmed. */
  first: boolean;
  time: { label: string; full: string; at: string; stale: boolean } | null;
  lines: StatusLine[];
  reasons: string[];
  /** This opening's request that failed, or a Core that doesn't check by itself. */
  note: string;
  offerSignIn: boolean;
  /** The CLI whose sign-in is shown here (a running one always is); null for none. */
  signIn: SignInHarness | null;
  /** Who a sign-in there runs as: the machine, its system user and, for Claude Code, its folder. */
  who: string;
  facts: StatusFact[] | null;
}

/** What a check of a machine is of: the fields that, once changed, make Core
 * refuse a check running meanwhile and forget the stored one. */
export const checkKey = (m: Pick<WorkspaceMachine, "id" | "target" | "codex" | "defaultCwd" | "contained">) =>
  JSON.stringify([m.id, m.target ?? "", m.codex ?? "", m.defaultCwd ?? "", !!m.contained]);

/** Of two checks of the same machine, the one started later; at the same
 * start, the one that arrived later. */
export function mergeCheck(held: MachineCheck | null | undefined, arrived: MachineCheck | null | undefined): MachineCheck | null {
  if (!arrived) return held ?? null;
  if (!held) return arrived;
  const was = Date.parse(held.startedAt);
  const now = Date.parse(arrived.startedAt);
  return !Number.isNaN(was) && !Number.isNaN(now) && now < was ? held : arrived;
}

/** A list of machines read again, over the one held: each machine as read,
 * but a newer check held for it as it is now is kept. */
export function mergeMachines(held: WorkspaceMachine[], read: WorkspaceMachine[]): WorkspaceMachine[] {
  const byKey = new Map(held.map((m) => [checkKey(m), m]));
  return read.map((m) => {
    const before = byKey.get(checkKey(m));
    const lastCheck = mergeCheck(before?.lastCheck, m.lastCheck);
    return lastCheck === (m.lastCheck ?? null) ? m : { ...m, lastCheck };
  });
}

/** "Checked 5 min ago", coarse as the Machines page says it. */
function checkedAgo(check: MachineCheck, now: number, language: Language) {
  const t = newAgentText(language).status;
  const at = Date.parse(check.checkedAt);
  if (Number.isNaN(at)) return checkAge(check, now, language).label;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return t.age(0, "now");
  if (seconds < 3600) return t.age(Math.max(1, Math.round(seconds / 60)), "min");
  if (seconds < 86400) return t.age(Math.round(seconds / 3600), "h");
  return t.age(Math.round(seconds / 86400), "d");
}

const fullTime = (at: string) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export function machineStatus({
  machine,
  name,
  harness,
  running,
  outcome,
  trigger,
  dshKey,
  language,
  now = Date.now(),
}: {
  machine: WorkspaceMachine;
  /** The machine's name as the form shows it. */
  name: string;
  harness: StatusHarness;
  /** A check of this machine (as it is listed) runs now. */
  running: boolean;
  outcome?: Outcome;
  /** How the check shown was made, when this page made it. */
  trigger?: Trigger;
  /** DeepSeek Harness: the key it runs with, by its id. */
  dshKey?: string | null;
  language: Language;
  now?: number;
}): MachineStatusView {
  const nt = newAgentText(language);
  const t = nt.status;
  const zh = language === "zh-Hans";
  const check = machine.lastCheck ?? null;
  const tool = harnessName(harness);
  // Only once no check of it runs: until then a request's end is not this machine's state.
  const failed = !running && outcome?.kind === "failed" ? outcome.error : "";
  const unsupported = !running && outcome?.kind === "unsupported";
  const unconfirmed = !!failed || unsupported;
  const confirmed = !running && outcome?.kind === "ok";
  const at = check ? Date.parse(check.checkedAt) : NaN;
  const stale = !!check && (Number.isNaN(at) || now - at > STALE_AFTER_MS);
  const age = check ? checkAge(check, now, language).label : "";
  const own = check?.harnesses.find((h) => h.harness === harness);
  const lines: StatusLine[] = [];
  const reasons: string[] = [];
  let tone: Tone = "muted";
  let state = "";
  let offer = false;
  let account = "—";
  let allowance = "—";
  let switchable = false;
  // Signed out at the check: said as it is only while that is current and confirmed.
  const signedOut = (out: StatusLine, needs = true) => {
    if (unconfirmed) {
      state = "outUnconfirmed";
      tone = "warn";
      lines.push({ text: t.outPrev(tool, age) });
    } else if (stale) {
      state = "outStale";
      lines.push({ text: t.outStale(tool, age) });
    } else {
      state = "out";
      tone = "warn";
      lines.push(out);
      offer = needs && confirmed;
    }
    account = t.outShort;
  };
  const toolMissing = (reason: string) => {
    state = "toolMissing";
    tone = "fail";
    lines.push({ strong: t.toolMissing(tool, name), text: zh ? "：" : ":" });
    if (reason) reasons.push(reason);
  };
  const notRead = () => {
    state = "notRead";
    lines.push({ text: t.notRead(tool) });
    account = t.notReadShort;
  };
  // OpenCode and DeepSeek Harness sign in their own ways, said as before.
  const hostLine: StatusLine | null =
    harness === "opencode" ? { text: nt.openCodeLogin } : harness === "dsh" && dshKey ? { text: nt.dshKeyRow(dshKey) } : null;

  if (!check) {
    state = running ? "first" : failed ? "failed" : unsupported ? "unsupported" : "none";
    if (running) lines.push({ text: t.firstCheck(name, tool) });
    else if (failed) {
      tone = "warn";
      lines.push({ text: t.firstFailed(failed) });
    } else if (unsupported) lines.push({ text: t.unsupportedFirst(name) });
    else lines.push({ text: t.notChecked(name) });
    if (hostLine) lines.push(hostLine);
  } else if (!check.reachable) {
    state = "unreachable";
    tone = "fail";
    lines.push({ strong: t.unreachable(name), text: t.unreachableRest });
    if (check.error) reasons.push(check.error);
  } else if (harness === "opencode" || harness === "dsh") {
    state = "host";
    if (harness === "dsh" && dshKey) tone = "ok";
    if (hostLine) lines.push(hostLine);
  } else if (harness === "codex") {
    const v = codexView(check, name, language, now);
    const method = own?.account?.method;
    if (machine.contained) {
      state = "contained";
      lines.push({ text: launchWords(language).codexContained });
    } else if (!own) notRead();
    else if (!own.supported || !own.found) toolMissing(own.error || harnessLabel(own, language));
    else if (!v.state) notRead();
    else if (v.signedOut) signedOut({ strong: t.out(tool), text: t.outRest(name) });
    else if (v.state === "unknown") {
      state = "unknown";
      lines.push({ strong: t.unknown(tool), text: t.unknownRest(v.why) });
      account = t.unknownShort(v.why);
    } else if (v.chatgpt) {
      state = "chatgpt";
      tone = "ok";
      lines.push({ strong: t.chatgpt, text: ` · ${v.plan} · ${v.week}` });
      account = `ChatGPT · ${v.plan} · ${t.ownLogin}`;
      allowance = [v.week, v.resetsAt && t.weekResets(moment(v.resetsAt, now))].filter(Boolean).join(" · ");
      switchable = true;
    } else {
      state = method === "apiKey" ? "apiKey" : "signedIn";
      lines.push(method === "apiKey" ? { strong: t.apiKey, text: ` · ${t.apiKeyRest}` } : { text: v.line });
      account = `${v.label} · ${t.ownLogin}`;
      allowance = t.notApplicable;
      switchable = true;
    }
  } else {
    const v = signInView(machine, language, now);
    const w = signInWords(language);
    const signIn = own?.signIn;
    const there = !!own?.version;
    const firstParty = !signIn?.provider || signIn.provider === "firstParty";
    if (v.failedSince) {
      // A Turn that failed after the check is newer than what the check said.
      state = "failedTurn";
      tone = "warn";
      lines.push({ text: v.state });
      offer = confirmed && there;
      account = v.state;
    } else if (!own) notRead();
    else if (!own.supported || (!own.found && !signIn)) toolMissing(own.error || harnessLabel(own, language));
    else if (!signIn) notRead();
    else if (signIn.state === "signedOut") {
      signedOut({ strong: t.out(tool), text: t.outRest(name) }, there);
      // Core's words for where to sign in, once, here.
      if (state === "out" && own.error) reasons.push(own.error);
    } else if (signIn.state === "notSetUp") signedOut({ text: w.notSetUp }, there);
    else if (signIn.state === "unknown") {
      const why = signIn.detail || codexWords(language).noReason;
      state = "unknown";
      lines.push({ strong: t.unknown(tool), text: t.unknownRest(why) });
      account = t.unknownShort(why);
    } else if (signIn.method === "claude.ai" && firstParty) {
      state = "subscription";
      tone = "ok";
      const parts = [v.plan, v.weekLeft && t.claudeWeek(v.weekLeft)].filter(Boolean);
      lines.push({ strong: t.claudeSub, text: parts.map((p) => ` · ${p}`).join("") });
      account = [t.claudeSub, v.plan, t.ownLogin].filter(Boolean).join(" · ");
      const resets = claudeAuthOf(machine.claudeAuth)?.quota?.week?.resetsAt;
      allowance = v.weekLeft
        ? [t.claudeWeek(v.weekLeft), resets && Date.parse(resets) > now && t.weekResets(moment(resets, now))].filter(Boolean).join(" · ")
        : v.source;
      switchable = true;
    } else {
      // Signed in some other way: billed to a key, a token or a cloud, said as what it is.
      const key = signIn.method === "api_key" || signIn.method === "api_key_helper";
      state = key ? "apiKey" : "signedIn";
      const how = !firstParty ? w.cloudIn(signIn.provider!) : key ? w.keyIn(signIn.keySource)
        : signIn.method === "oauth_token" ? w.tokenIn : signIn.method === "third_party" ? w.cloudIn("third_party") : w.methodUnknown(signIn.method);
      lines.push({ strong: key ? t.apiKey : v.method, text: ` · ${how}` });
      account = `${v.method} · ${t.ownLogin}`;
      allowance = signIn.method === "oauth_token" ? "—" : t.notApplicable;
      switchable = true;
    }
  }

  let note = "";
  if (check && failed) {
    note = t.thisFailed(failed);
    if (tone === "ok" || tone === "muted") tone = "warn";
  } else if (check && unsupported) note = t.unsupported;
  // Where a new Agent starts: its reason is never folded away.
  if (check?.reachable && check.defaultFolder?.error) reasons.push(t.folderError(check.defaultFolder.path, check.defaultFolder.error));

  let facts: StatusFact[] | null = null;
  if (check) {
    const host = check.host;
    const connection: StatusFact = !check.reachable
      ? { label: t.connection, value: `${machine.kind === "ssh" ? machine.target || name : nt.coreHostName} · ${t.notReached}`, reason: check.error }
      : {
          label: t.connection,
          value: machine.kind === "local"
            ? t.connLocal([host?.hostname, host?.platform, host?.user && t.runsAs(host.user)].filter(Boolean).join(" · "))
            : [host?.hostname, host?.platform, machine.target && t.via(machine.target)].filter(Boolean).join(" · ") || name,
        };
    const made = trigger === "auto" ? t.byItself : trigger === "manual" ? t.byYou : "";
    facts = [
      connection,
      { label: t.check, value: [fullTime(check.checkedAt), t.took((check.durationMs / 1000).toFixed(1)), made].filter(Boolean).join(" · ") },
    ];
    if (!check.reachable) {
      facts.push({ label: t.tool, value: t.untilReached });
      if (harness === "codex" || harness === "claude") facts.push({ label: t.account, value: t.untilReached });
    } else {
      const others = check.harnesses.filter((h) => h.harness !== harness);
      facts.push({
        label: t.tool,
        value: own ? own.version || harnessLabel(own, language) : harness === "opencode" || harness === "dsh" ? tool : "—",
        chips: others.map((h) => ({
          label: harnessLabel(h, language),
          state: h.supported ? (h.found ? "found" : "missing") : "unsupported",
          tip: h.error || (h.found ? harnessTip(h, language) : ""),
        })),
      });
      if ((harness === "codex" && !machine.contained) || harness === "claude") {
        facts.push({ label: t.account, value: account, note: switchable ? t.switchHint : undefined });
        facts.push({ label: t.allowance, value: allowance });
      }
    }
  }

  const who = [name, check?.host?.user, harness === "claude" ? own?.signIn?.folder : undefined].filter(Boolean).join(" · ");
  return {
    tone,
    state,
    tool,
    machine: name,
    checking: running,
    first: running && !check,
    time: check ? { label: checkedAgo(check, now, language), full: t.checkedAt(fullTime(check.checkedAt)), at: check.checkedAt, stale } : null,
    lines,
    reasons,
    note,
    offerSignIn: offer,
    signIn: harness === "codex" ? (machine.contained ? null : "codex") : harness === "claude" ? "claude" : null,
    who,
    facts,
  };
}
