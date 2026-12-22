import { useEffect, useRef, useState } from "react";
import { api, isNative } from "./api";
import type { NeedsYouItem } from "./home/types";
import { readRefreshes, type RefreshItem } from "./brief-refreshes";
import { knownDesktopNotifier, readDesktopNotifier, useDesktopNotifier } from "./desktop-notifier";
import { browserHost, notificationAccess, reachesSystem, showSystemNotification } from "./notification-access";
import { agentNotices, AskRounds, askNotices, backupNotice, merged, narrowed, refreshNotices, refreshTurns, requestNotices, type AgentState, type BackupRun, type Notice } from "./notification-events";
import { resultLine } from "./home/request-accept";
import { notifies } from "./notification-prefs";
import { useNotificationPrefs } from "./notification-store";

/** Only while the user is looking elsewhere: in view, the Workspace shows it itself. */
const away = () => document.visibilityState === "hidden" || !document.hasFocus();

/**
 * The daily backup's last run, read when Core says it changed (`revision`),
 * only while a failure of it would be notified on this device (T-196): the
 * kind chosen, not muted, and allowed. Otherwise nothing is read, and
 * `undefined` is returned, so the next read starts afresh.
 */
export function useBackupRun(revision: number, enabled = true): BackupRun | null | undefined {
  const prefs = useNotificationPrefs();
  // In the desktop app, read again once it says whether it can notify (T-188).
  const desktop = useDesktopNotifier();
  const wanted =
    enabled && prefs.enabled && !prefs.muted && prefs.categories.backupFailed && reachesSystem(notificationAccess(browserHost(isNative, desktop)));
  const [run, setRun] = useState<BackupRun | null | undefined>(undefined);
  useEffect(() => {
    if (!wanted) {
      setRun(undefined);
      return;
    }
    let current = true;
    api<{ lastRun: BackupRun | null }>("/workspace/backup/last-run").then(
      (read) => current && setRun(read.lastRun ?? null),
      // A read that fails changes nothing: the next one compares with the last.
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [wanted, revision]);
  return wanted ? run : undefined;
}

/**
 * The refreshes Core lists (`GET /api/brief-refreshes`), read when Core says
 * one changed (`revision`), only while a refresh notice could be notified on
 * this device (YN-113 R4). Otherwise nothing is read and `undefined` is
 * returned, so the next read starts afresh.
 */
export function useRefreshRuns(workspaceId: string, revision: number, enabled = true): RefreshItem[] | undefined {
  const prefs = useNotificationPrefs();
  const desktop = useDesktopNotifier();
  const wanted = enabled && prefs.enabled && !prefs.muted && (prefs.categories.finished || prefs.categories.failed)
    && reachesSystem(notificationAccess(browserHost(isNative, desktop)));
  // The Workspace it was read for: another Workspace's list is no baseline.
  const [read, setRead] = useState<{ workspaceId: string; items: RefreshItem[] } | null>(null);
  useEffect(() => {
    if (!wanted) {
      setRead(null);
      return;
    }
    let current = true;
    readRefreshes().then(
      (list) => current && setRead({ workspaceId, items: list.items }),
      // A read that fails changes nothing: the next one compares with the last.
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [wanted, revision, workspaceId]);
  return wanted && read?.workspaceId === workspaceId ? read.items : undefined;
}

/**
 * Shows this device's system notifications for what changed between the
 * Workspace's reads (T-188): the Agent list, the Asks in Home's Needs you and
 * the requests that came there to be accepted (YN-241),
 * the daily backup's last run (T-196), and Home cards' scheduled refreshes
 * (YN-113 R4). It shows them only where this device chose them and its
 * system allows them, and asks the system nothing; it sends nothing to Core.
 */
export function useSystemNotifications(
  workspaceId: string,
  agents: AgentState[] | undefined,
  asks: NeedsYouItem[] | null,
  open: (notice: Notice) => void,
  backup?: BackupRun | null,
  refreshes?: RefreshItem[],
) {
  const chosen = useNotificationPrefs();
  const prefs = useRef(chosen);
  prefs.current = chosen;
  const opener = useRef(open);
  opener.current = open;
  // The desktop app says once whether it can notify here (T-188).
  useEffect(() => void readDesktopNotifier(), []);
  // The last reads compared with, per Workspace: another one starts afresh.
  // `backup` is undefined until a read; `shown` holds the backup notices
  // this page showed, each once, whatever the reads after. `refreshes` and
  // the Turns they ran in are the last read of Home's scheduled refreshes
  // (YN-113 R4): their Agent's generic Turn end is not notified.
  type Seen = {
    workspaceId: string;
    agents: AgentState[] | null;
    asks: NeedsYouItem[] | null;
    backup: BackupRun | null | undefined;
    refreshes: RefreshItem[] | null;
    refreshTurnIds: Set<string>;
    shown: Set<string>;
    /** The rounds of Asks read on this page (R-107): one back from Later in the same round is no news. */
    rounds: AskRounds;
  };
  const fresh = (): Seen => ({ workspaceId, agents: null, asks: null, backup: undefined, refreshes: null, refreshTurnIds: new Set(), shown: new Set(),
    rounds: new AskRounds() });
  const last = useRef<Seen>(fresh());
  const before = () => {
    if (last.current.workspaceId !== workspaceId) last.current = fresh();
    return last.current;
  };
  /** `inView`: also while the user is looking, for what the Workspace in
   * view does not show itself (a backup's failure shows only in Settings). */
  const show = (notices: Notice[], inView = false) => {
    const now = prefs.current;
    if (!now.enabled || now.muted || !notices.length) return;
    const host = browserHost(isNative, knownDesktopNotifier());
    const access = notificationAccess(host);
    // Each notice narrowed to the kinds this device wants first (R-107), then merged: an Ask notice says only those.
    const wanted = notices.flatMap((notice) => narrowed(notice, (kind) => notifies(now, access, kind)) ?? []);
    // In the desktop app the app decides from its window, given `whenAway`
    // (T-188): the page's own reading was not to be trusted there (until
    // YN-199 a minimized Windows window's page said it was visible).
    const viaApp = host.native && !!host.desktop;
    if (!wanted.length || (!inView && !viaApp && !away())) return;
    for (const notice of merged(wanted))
      void showSystemNotification(notice.title, { body: notice.body, tag: notice.tag }, host, { opened: () => opener.current(notice), whenAway: !inView });
  };
  useEffect(() => {
    const seen = before();
    // No read (notifications off, another Workspace): the next read starts
    // from nothing, as the backup's does, and no run that ended meanwhile
    // notifies.
    if (!refreshes) {
      seen.refreshes = null;
      seen.refreshTurnIds = new Set();
      return;
    }
    const notices = refreshNotices(seen.refreshes, refreshes, prefs.current.preview);
    seen.refreshes = refreshes;
    seen.refreshTurnIds = refreshTurns(refreshes);
    show(notices);
    // Each read of the refreshes, and only that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, refreshes]);
  useEffect(() => {
    if (!agents) return;
    const seen = before();
    const notices = agentNotices(seen.agents, agents, prefs.current.preview, seen.refreshTurnIds);
    seen.agents = agents;
    show(notices);
    // Each read of the list, and only that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, agents]);
  useEffect(() => {
    if (!asks) return;
    const seen = before();
    const preview = prefs.current.preview;
    const notices = [...askNotices(seen.asks, asks, preview, seen.rounds), ...requestNotices(seen.asks, asks, preview, (item) => resultLine(item.result, null, item.projectId))];
    seen.asks = asks;
    show(notices);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, asks]);
  useEffect(() => {
    const seen = before();
    const notice = backup === undefined ? null : backupNotice(workspaceId, seen.backup, backup);
    seen.backup = backup;
    if (!notice || seen.shown.has(notice.tag)) return;
    seen.shown.add(notice.tag);
    show([notice], true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, backup]);
}
