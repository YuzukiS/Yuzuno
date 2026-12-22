import type { NeedsYouItem } from "./home/types";
import type { NotificationCategory } from "./notification-prefs";
import type { Agent } from "./types";
import type { RefreshItem } from "./brief-refreshes";

/**
 * What a system notification would say about a change the Workspace read
 * (T-188). Core sends no event that means "needs you", "failed" or
 * "finished": only that an Agent or the Workspace changed, after which the
 * app reads again. So a notice comes from comparing one read with the next,
 * never from the stream of a running Turn (its text arrives a few characters
 * at a time).
 */
export type Notice = {
  kind: NotificationCategory;
  /** The system shows one notification per tag: a later one replaces it,
   * quietly, instead of adding another. */
  tag: string;
  title: string;
  body: string;
  /** Opened on a click: the Agent's conversation, Home for an Ask, a
   * request's block on its project's page (YN-241), or Settings → Backup &
   * restore of this Workspace for a backup. */
  agentId?: string;
  home?: boolean;
  request?: { projectId: string; n: number };
  backup?: { workspaceId: string };
  /** The section a click opens on its Project's page (R-107): the first item
   * of an Ask notice that this device kept. */
  section?: { projectId: string; key: string };
  /** What an Ask notice tells of, item by item (R-107): narrowed to the kinds
   * this device wants (`narrowed`), it is worded again from those it keeps. */
  asked?: Asked;
};

/** One Ask or check of an Ask notice (R-107). */
export type AskPart = {
  kind: "needsYou" | "stageCheck";
  mode: "check" | "decide" | "ask";
  key: string;
  version?: number;
  /** Asked again in a new round while the user had it. */
  again: boolean;
  agentName: string;
  title: string;
};
/** The Asks and checks of one request (or report, or Ask) one read found new. */
export type Asked = { projectId: string; request: number | null; parts: AskPart[]; preview: boolean };

export type AgentState = Pick<Agent, "id" | "name" | "status" | "pendingCount" | "closedAt" | "workSummary" | "error">;

/** A failure or a request before a finished Turn (T-188: failures and approvals first). */
const priority: Record<NotificationCategory, number> = { needsYou: 0, stageCheck: 0, requestAccept: 0, failed: 1, backupFailed: 1, finished: 2 };
const PREVIEW_CHARS = 140;
/** More at once than this become one notification. */
export const BURST = 3;

const clip = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
};
const tag = (kind: NotificationCategory, id: string) => `yuzuno:${kind}:${id}`;

function agentNotice(before: AgentState, after: AgentState, preview: boolean, refreshTurns: ReadonlySet<string>): Notice | null {
  if (after.closedAt) return null;
  const summary = after.workSummary;
  const said = (fallback: string) => (preview && summary?.text ? clip(summary.text) : fallback);
  if (after.pendingCount > before.pendingCount || (after.status === "waiting" && before.status !== "waiting"))
    return { kind: "needsYou", tag: tag("needsYou", after.id), title: `${after.name} needs you`, body: said("Waiting for your response."), agentId: after.id };
  // A Turn's end: from working to anything but working or waiting.
  if (before.status !== "working" || after.status === "working" || after.status === "waiting") return null;
  // A refresh Turn's own notice says how it went (YN-113 R4): its generic end
  // would be a second notice of one event.
  if (summary?.turnId && refreshTurns.has(summary.turnId)) return null;
  if (after.status === "error" || summary?.kind === "error") {
    const why = preview ? clip(after.error || summary?.text || "") : "";
    return { kind: "failed", tag: tag("failed", after.id), title: `${after.name}: the Turn failed`, body: why || "Open the conversation to see why.", agentId: after.id };
  }
  // Stopped by someone, or the Agent went offline: not a result to report.
  if (after.status !== "idle" || summary?.kind === "interrupted") return null;
  return { kind: "finished", tag: tag("finished", after.id), title: `${after.name} finished`, body: said("The Turn finished."), agentId: after.id };
}

/**
 * Notices for what changed between two reads of the Agent list, at most one
 * per Agent. The first read has nothing to compare with, so it gives none;
 * nor does an Agent new to the list.
 */
export function agentNotices(before: AgentState[] | null, after: AgentState[], preview: boolean, refreshTurns: ReadonlySet<string> = new Set()): Notice[] {
  if (!before) return [];
  const earlier = new Map(before.map((agent) => [agent.id, agent]));
  return after.flatMap((agent) => {
    const was = earlier.get(agent.id);
    const notice = was && agentNotice(was, agent, preview, refreshTurns);
    return notice ? [notice] : [];
  });
}

/** The Turns Home cards' refreshes ran in, as the last read of them names
 * them (YN-113 R4): their Agent's generic Turn end is not notified. */
export function refreshTurns(refreshes: readonly RefreshItem[]): Set<string> {
  return new Set(refreshes.flatMap((refresh) => (refresh.run?.turnId ? [refresh.run.turnId] : [])));
}

/** A refresh's notices (YN-113 design §4): one when its run ends as
 * refreshed, failed or skipped, and one when Core pauses it for a reason of
 * its own. A pause by the user or the owner tells of nothing, and the failed
 * run that reached the failure limit and the pause it caused are one notice.
 * The first read tells of nothing, and a run read again tells of nothing. A
 * card with a published issue is not told of as refreshed (YN-289 R6): Home
 * shows the issue itself, as Core's Web Push does. */
export function refreshNotices(before: RefreshItem[] | null, after: RefreshItem[], preview: boolean): Notice[] {
  if (!before) return [];
  const earlier = new Map(before.map((refresh) => [`${refresh.projectId}/${refresh.identity}`, refresh]));
  return after.flatMap((refresh) => {
    const was = earlier.get(`${refresh.projectId}/${refresh.identity}`);
    const named = refresh.title?.trim() || refresh.key;
    const project = refresh.projectName?.trim() || "Home";
    const found: Notice[] = [];
    const run = refresh.run;
    let reported = false;
    if (run && ["refreshed", "failed", "skipped"].includes(run.state) && !(run.state === "refreshed" && refresh.issue)) {
      const same = was?.run?.state === run.state && was?.run?.slot === run.slot;
      if (!same) {
        const refreshed = run.state === "refreshed";
        const why = run.reason ? (preview ? clip(run.reason.message) : "") : "";
        found.push({
          kind: refreshed ? "finished" : "failed",
          tag: tag(refreshed ? "finished" : "failed", `refresh:${refresh.projectId}:${refresh.identity}`),
          title: refreshed ? `“${named}” refreshed` : `“${named}” didn’t refresh`,
          body: refreshed
            ? `${project}${run.missed > 0 ? ` · caught up, ${run.missed} missed` : ""}`
            : `${project} · ${why || "Open Settings → Home → Refreshes to see why."}`,
          home: true,
        });
        reported = true;
      }
    }
    const paused = refresh.pausedReason?.code;
    const chosen = paused === "paused" || paused === "paused_by_owner" || paused === "restored";
    if (paused && !chosen && was?.pausedReason?.code !== paused && !(paused === "failures" && reported)) {
      found.push({
        kind: "failed",
        tag: tag("failed", `refresh-paused:${refresh.projectId}:${refresh.identity}`),
        title: `“${named}” paused`,
        body: `${project} · ${preview ? clip(refresh.pausedReason!.message) : "It stopped refreshing itself."}`,
        home: true,
      });
    }
    return found;
  });
}

const counted = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** An Ask notice worded from the items it tells of, as Core's push words it
 * (core/src/web_push/notices.rs); none when it keeps none. One Ask alone, of
 * no request, is told of as before R-107. */
function worded(asked: Asked, tagged: string): Notice | null {
  const first = asked.parts[0];
  if (!first) return null;
  // Decisions and Asks come first (askNotices): a notice with any is a needsYou.
  const kind = first.kind;
  const section = { projectId: asked.projectId, key: first.key };
  const said = asked.preview && first.title ? clip(first.title) : "";
  if (asked.parts.length === 1 && first.mode === "ask" && asked.request === null && !first.again)
    return { kind: "needsYou", tag: tagged, title: `${first.agentName} asks you`, body: said || "An Ask is waiting for your answer on Home.",
      home: true, section, asked };
  const count = (mode: AskPart["mode"]) => asked.parts.filter((part) => part.mode === mode).length;
  const checks = asked.parts.filter((part) => part.mode === "check");
  const what = [
    count("decide") ? `decide ${counted(count("decide"), "item", "items")}` : "",
    count("ask") ? `answer ${counted(count("ask"), "Ask", "Asks")}` : "",
    checks.length === 1 ? (checks[0].version ? `check version ${checks[0].version}` : "check a report") : checks.length ? `check ${checks.length} reports` : "",
  ].filter(Boolean).join(", ");
  const words = asked.parts.every((part) => part.again) ? `Updated: ${what} again` : what.charAt(0).toUpperCase() + what.slice(1);
  const lead = asked.request === null ? first.agentName : `R-${asked.request}`;
  return { kind, tag: tagged, title: `${lead} · ${words}`, body: said || "Waiting for you on Home.", home: true, section, asked };
}

/** A notice as this device shows it (R-107): an Ask notice keeps only the
 * items of the kinds `wants` takes, and is none when it keeps none; any other
 * is shown when its kind is wanted. */
export function narrowed(notice: Notice, wants: (kind: NotificationCategory) => boolean): Notice | null {
  if (!notice.asked) return wants(notice.kind) ? notice : null;
  return worded({ ...notice.asked, parts: notice.asked.parts.filter((part) => wants(part.kind)) }, notice.tag);
}

/** The rounds of Asks this page has read (R-107), by Project, key and round:
 * an Ask back from Later in the same round is no news. Bounded. */
export class AskRounds {
  static readonly KEPT = 512;
  private order: string[] = [];
  private known = new Set<string>();
  has(id: string) {
    return this.known.has(id);
  }
  add(id: string) {
    if (this.known.has(id)) return;
    this.known.add(id);
    this.order.push(id);
    while (this.order.length > AskRounds.KEPT) this.known.delete(this.order.shift()!);
  }
}

/**
 * Notices for Asks and checks that are new in Home's Needs you (R-107): one
 * per request (or report they are on, or Ask) with items in a round the read
 * before did not have, worded from what it asks and opening its first item;
 * a new round of an Ask the user had is asked again. An Ask back from Later
 * in a round this page read before (`rounds`) is no news, nor is answering
 * one. And for executors you dispatched that are new there (T-43 S4a: a
 * result waiting for your release, a start that failed, a task blocked).
 * Approvals there are the Agents' requests, which the Agent list already
 * gives. Each opens Home.
 */
export function askNotices(before: NeedsYouItem[] | null, after: NeedsYouItem[], preview: boolean, rounds: AskRounds = new AskRounds()): Notice[] {
  const asked = after.filter((item) => item.kind === "ask" && item.sectionKey);
  const place = (item: NeedsYouItem) => `${item.projectId}/${item.sectionKey}`;
  // An Ask asked before rounds (an older Core) is one round however often it is read.
  const round = (item: NeedsYouItem) => `${place(item)}@${item.round ?? item.since}`;
  const fresh = before ? asked.filter((item) => !rounds.has(round(item)) && !before.some((was) => was.kind === "ask" && round(was) === round(item))) : [];
  for (const item of [...(before ?? []).filter((was) => was.kind === "ask" && was.sectionKey), ...asked]) rounds.add(round(item));
  const had = new Set((before ?? []).filter((item) => item.kind === "ask").map(place));
  const groups = new Map<string, NeedsYouItem[]>();
  for (const item of fresh) {
    const group = `${item.projectId}/${item.request ? `R-${item.request}` : item.about?.key ?? item.sectionKey}`;
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  const asks = [...groups].flatMap(([group, items]) => {
    const parts: AskPart[] = items.map((item) => ({
      kind: item.mode === "check" ? "stageCheck" : "needsYou",
      mode: item.mode ?? "ask",
      key: item.sectionKey!,
      version: item.mode === "check" ? item.version : undefined,
      again: had.has(place(item)),
      agentName: item.agentName,
      title: item.title,
    }));
    // What to decide or answer first, then what to check (a click opens the first).
    parts.sort((a, b) => Number(a.kind === "stageCheck") - Number(b.kind === "stageCheck"));
    const notice = worded({ projectId: items[0].projectId ?? "", request: items[0].request ?? null, parts, preview }, tag("needsYou", `ask:${group}`));
    return notice ? [notice] : [];
  });
  // The first read tells of nothing: it is what later ones are compared with.
  if (!before) return asks;
  // An executor's need is its Agent and state: in that state again, it is the same need.
  const need = (item: NeedsYouItem) => `${item.agentId}:${item.state ?? ""}`;
  const waiting = new Set(before.filter((item) => item.kind === "executor").map(need));
  const executors = after
    .filter((item) => item.kind === "executor" && !waiting.has(need(item)))
    .map((item) => {
      const failed = item.state === "failed";
      const said = item.state === "blocked" ? "Its task is blocked." : failed ? "Open Home to see why." : "Its result is in, waiting for your release.";
      return {
        kind: failed ? "failed" as const : "needsYou" as const,
        tag: tag(failed ? "failed" : "needsYou", `executor:${item.agentId}`),
        title: failed ? `${item.agentName}: its start failed` : `${item.agentName} needs you`,
        // With previews on, what it waits for (its reason, or its task's blocker); otherwise words of our own.
        body: preview && item.reason ? clip(item.reason) : said,
        home: true,
      };
    });
  return [...asks, ...executors];
}

/**
 * Notices for requests that came to wait for the user to accept them since the
 * read before (YN-241): one each time a request comes into Needs you to be
 * accepted, by its Project and number, however many tasks, results or reports
 * it has, and once more for each new delivery Core names (`deliveredAt`,
 * R-61): delivered again after a follow-up, or while it waited, what a
 * confirmation would accept is new. Read again with the same delivery, it
 * tells of nothing. The first read tells
 * of nothing (a reload, a reconnect or another Workspace starts afresh), and a
 * burst is one notification (`merged`). Without a preview it names only its
 * Project and number. Each opens its block on its project's page.
 */
export function requestNotices(before: NeedsYouItem[] | null, after: NeedsYouItem[], preview: boolean, line: (item: NeedsYouItem) => string | null = () => null): Notice[] {
  if (!before) return [];
  const key = (item: NeedsYouItem) => `${item.projectId}:${item.n}`;
  // Each delivery once (R-61), also with no read between where it was gone; from an older Core, which names none, once
  // each time it comes.
  const round = (item: NeedsYouItem) => (item.deliveredAt === undefined ? key(item) : `${key(item)}:${item.deliveredAt ?? ""}`);
  const seen = new Set(before.filter((item) => item.kind === "request").map(round));
  return after
    .filter((item) => item.kind === "request" && item.projectId && item.n !== undefined && !seen.has(round(item)))
    .map((item) => {
      const said = preview ? clip([item.untitled ? null : item.title, line(item)].filter(Boolean).join(" — ")) : "";
      return {
        kind: "requestAccept" as const,
        tag: tag("requestAccept", key(item)),
        title: `${item.projectName || "A project"} · R-${item.n} is ready for you to accept`,
        body: said || "Its work is delivered: confirm it done, or follow it up.",
        request: { projectId: item.projectId!, n: item.n! },
      };
    });
}

/** The daily backup's last run, as Core's Backup status reads it
 * (core/src/workspace_backup/schedule.rs). */
export type BackupRun = {
  slot: string;
  operationId?: string | null;
  /** running, succeeded, failed, stopped, interrupted, or not_started. */
  state: string;
};

/** Ended without a backup, and not because someone stopped it: a backup that
 * failed, was cut off by Core stopping, or could not begin. */
const backupFailures = {
  failed: { title: "The daily backup failed", ended: "did not finish" },
  interrupted: { title: "The daily backup was interrupted", ended: "did not finish" },
  not_started: { title: "The daily backup didn’t start", ended: "could not begin" },
};
const backupFailure = (state: string) =>
  state === "failed" || state === "interrupted" || state === "not_started" ? backupFailures[state] : null;

/**
 * A notice when the daily backup's last run is newly known to have failed
 * (T-196): compared with the read before, as for Agents, so the first read
 * gives none, and a run already failed then gives none again. It names no
 * folder and no error: Settings → Backup & restore shows them.
 */
export function backupNotice(workspaceId: string, before: BackupRun | null | undefined, after: BackupRun | null): Notice | null {
  const failure = after && backupFailure(after.state);
  if (before === undefined || !after || !failure) return null;
  if (before && before.slot === after.slot && backupFailure(before.state)) return null;
  const at = `${after.slot.slice(0, 10)} ${after.slot.slice(11, 16)} UTC`;
  const { title, ended } = failure;
  return {
    kind: "backupFailed",
    tag: tag("backupFailed", `${workspaceId}:${after.operationId || after.slot}`),
    title,
    body: `The backup due at ${at} ${ended}. Open Settings → Backup & restore to see why.`,
    backup: { workspaceId },
  };
}

/**
 * What to show of one read's notices: the most urgent first, and a burst as
 * one notification, so a reconnect that brings many changes at once does not
 * bring as many notifications.
 */
export function merged(notices: Notice[]): Notice[] {
  const ordered = [...notices].sort((a, b) => priority[a.kind] - priority[b.kind]);
  if (ordered.length <= BURST) return ordered;
  const first = ordered[0];
  const names = [...new Set(ordered.map((notice) => notice.title))];
  return [
    {
      kind: first.kind,
      tag: "yuzuno:summary",
      title: `${ordered.length} updates in your Workspace`,
      body: clip(names.join(" · ")),
    },
  ];
}
