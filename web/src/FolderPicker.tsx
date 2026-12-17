import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ChevronDown, ChevronRight, CircleAlert, Folder, House, Link2, LoaderCircle, Lock, RefreshCw, WifiOff } from "lucide-react";
import { HttpError, api, errorText } from "./api";
import { Modal } from "./components";
import { langTag, type Language } from "./i18n";
import { folderText } from "./new-agent-text";
import { Tip, TipText } from "./Tip";

/**
 * R-102 follow-up #2 (YN-284): choose the working folder by browsing the
 * machine the Agent will run on, instead of remembering its path.
 *
 * Core lists the folder there, as the account the Agent runs as: the Core
 * host's own process, or the machine's SSH account through its helper
 * (POST /api/machines/{id}/folders, core/src/folder_list.rs). Only folders
 * come back, never files; nothing is created or changed. The folder you are
 * in is the one chosen; Cancel leaves the field as it was.
 *
 * A folder is read a page at a time, by name: Show more reads the next page
 * and adds it below, so every folder can be reached without its path.
 */
export type FolderEntry = {
  name: string;
  /** A name starting with a dot: listed only when asked for. */
  hidden?: boolean;
  /** A link to a folder; entering it shows where it leads. */
  link?: boolean;
  /** false: this account may not open it. */
  readable?: boolean;
};
export type FolderListing = {
  machineId: string;
  /** The folder listed, as the machine resolves it (links followed). */
  path: string;
  /** Its parent; null at the top. */
  parent: string | null;
  /** That account's home folder there. */
  home: string | null;
  /** path, from the top down, each step with its own full path. */
  crumbs: { name: string; path: string }[];
  /** This answer's folders, by name (case folded): one page from the start
   * or after `after`, or from the start through `through`. */
  entries: FolderEntry[];
  /** The folders here, hidden ones only when asked for. */
  total: number;
  /** Folders here whose name starts with a dot, listed or not. */
  hiddenCount: number;
  /** More after this answer: the name to ask after; null at the end. */
  next: string | null;
  /** Names the machine could not decode; left out. */
  unreadableNames?: number;
  /** For an opening: which candidate it listed, and those it passed over and why. */
  startedFrom?: "path" | "fallback" | "home";
  skipped?: { path: string; reason: "missing" | "denied" | "notFolder" }[];
};
type Ask = { path?: string; fallbacks?: string[]; child?: string; after?: string; through?: string; hidden?: boolean };
type Problem = { code: string; message: string; path: string };
/** Why a read failed, as Core names it (folder_list.rs `Refusal`), else its status; "network" when Core wasn't reached. */
const failure = (e: unknown) => (e instanceof HttpError ? e.code || String(e.status) : "network");
/** A folder inside `path`, as a problem names it. */
const inside = (path: string, name: string) => `${path.replace(/\/$/, "")}/${name}`;

export function FolderPicker({
  open,
  machineId,
  machineName,
  remote,
  start,
  language,
  returnFocus,
  onChoose,
  onCancel,
}: {
  open: boolean;
  machineId: string;
  /** The machine as the form names it: "Core 主机", "Mac mini". */
  machineName: string;
  remote: boolean;
  /** Where to open, in order: the field's folder, the project's default
   * there, the machine's default, each with what it is (for the note when
   * an earlier one is passed over). Home comes last by itself. */
  start: { path: string; label: string }[];
  language: Language;
  /** Where focus goes once it closes, chosen or not: Browse… beside the field. */
  returnFocus?: React.RefObject<HTMLElement | null>;
  onChoose: (path: string) => void;
  onCancel: () => void;
}) {
  const f = folderText(language);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [busy, setBusy] = useState<{ ask: Ask; row?: string } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // Show more: its own reading and its own failure; the folders listed stay.
  const [more, setMore] = useState<{ busy: boolean; problem: Problem | null }>({ busy: false, problem: null });
  const [notice, setNotice] = useState("");
  const [said, setSaid] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const lastAsk = useRef<Ask | null>(null);
  const request = useRef<AbortController | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const region = useRef<HTMLDivElement>(null);
  // The path bar keeps its last step in view: on a phone a deep path scrolls from its end.
  const crumbBar = useRef<HTMLElement>(null);
  // Where focus goes once the next folders show: the first row, the row of
  // the folder just left when going up (as file managers do), or the first
  // row Show more added.
  const focusNext = useRef<{ row?: string; first?: boolean } | null>(null);
  // A Show more that failed takes the button's place: focus goes to its Try
  // again, and the line is brought into view whole.
  const moreRetry = useRef<HTMLButtonElement>(null);
  const url = `/machines/${encodeURIComponent(machineId)}/folders`;

  async function ask(next: Ask, opts: { row?: string; opening?: boolean; focus?: { row?: string; first?: boolean } } = {}) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    lastAsk.current = next;
    setBusy({ ask: next, row: opts.row });
    // Asking again (Try again, or another folder) clears what the last answer said.
    setProblem(null);
    setMore({ busy: false, problem: null });
    try {
      const answer = await api<FolderListing>(url, { method: "POST", body: JSON.stringify(next), signal: controller.signal });
      if (controller.signal.aborted) return;
      setListing(answer);
      setProblem(null);
      if (opts.opening) setNotice(openingNotice(answer));
      else setNotice("");
      setSaid(f.announce(answer.path, answer.total));
      focusNext.current = opts.focus ?? null;
    } catch (e) {
      if (controller.signal.aborted) return;
      setProblem({ code: failure(e), message: errorText(e), path: next.child && next.path ? inside(next.path, next.child) : next.path || "" });
    } finally {
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  // The next page of the folder shown, added below what is listed. Entering
  // another folder meanwhile drops it.
  async function showMore() {
    const at = listing;
    if (!at?.next) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setMore({ busy: true, problem: null });
    try {
      const answer = await api<FolderListing>(url, {
        method: "POST",
        body: JSON.stringify({ path: at.path, after: at.next, hidden: showHidden }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const entries = [...at.entries, ...answer.entries];
      setListing({ ...answer, entries });
      setMore({ busy: false, problem: null });
      setSaid(f.announceMore(answer.entries.length, entries.length, answer.total));
      focusNext.current = answer.entries[0] ? { row: answer.entries[0].name } : null;
    } catch (e) {
      if (controller.signal.aborted) return;
      setMore({ busy: false, problem: { code: failure(e), message: errorText(e), path: at.path } });
    }
  }

  // Up a level, or a step of the path bar: read through the folder this came
  // from, so it is listed (past the first page if need be) and focused. Coming
  // from a hidden folder lists hidden ones, so it is there to return to.
  function jump(path: string, from?: string) {
    const hidden = showHidden || !!from?.startsWith(".");
    setShowHidden(hidden);
    void ask({ path, ...(from ? { through: from } : {}), hidden }, { focus: from ? { row: from } : { first: true } });
  }

  // Said only when the field's own folder was passed over: where it began instead, and why.
  const candidates = useRef<{ path: string; label: string }[]>([]);
  function openingNotice(answer: FolderListing) {
    const skipped = answer.skipped ?? [];
    const first = skipped[0];
    if (!first || first.path !== candidates.current[0]?.path) return "";
    const from = answer.startedFrom === "home" ? f.fromHome : candidates.current[skipped.length]?.label ?? f.fromHome;
    return f.skipped(first.reason, first.path, from);
  }

  // Each opening starts again from the field: a folder chosen or typed since is where it begins.
  useEffect(() => {
    if (!open) {
      request.current?.abort();
      return;
    }
    setListing(null);
    setProblem(null);
    setMore({ busy: false, problem: null });
    setNotice("");
    setSaid("");
    setShowHidden(false);
    candidates.current = start.filter((c, i, all) => c.path.trim() && all.findIndex((o) => o.path === c.path) === i);
    const [path, ...fallbacks] = candidates.current.map((c) => c.path);
    void ask(path ? { path, fallbacks, hidden: false } : { hidden: false }, { opening: true, focus: { first: true } });
    return () => request.current?.abort();
  }, [open, machineId]);

  useLayoutEffect(() => {
    if (crumbBar.current) crumbBar.current.scrollLeft = crumbBar.current.scrollWidth;
  }, [listing?.path]);

  useLayoutEffect(() => {
    if (!more.problem) return;
    moreRetry.current?.focus();
    moreRetry.current?.closest("li")?.scrollIntoView?.({ block: "nearest" });
  }, [more.problem]);

  const navigable = () => [
    ...(list.current?.querySelectorAll<HTMLButtonElement>("button.folder-row:not(:disabled), button.folder-more-button:not(:disabled)") ?? []),
  ];

  useLayoutEffect(() => {
    const target = focusNext.current;
    if (!target || !listing) return;
    focusNext.current = null;
    const rows = navigable().filter((r) => r.classList.contains("folder-row"));
    const row = (target.row && rows.find((r) => r.dataset.name === target.row)) || rows[0];
    (row ?? region.current)?.focus();
  }, [listing]);

  const shown = listing?.entries ?? [];
  const hiddenCount = listing?.hiddenCount ?? 0;
  const remaining = listing ? Math.max(0, listing.total - listing.entries.length) : 0;
  const home = listing?.home ?? null;
  // The path bar: from home as ~ when the folder is under it, otherwise from the top.
  const crumbs = (() => {
    if (!listing) return [];
    const at = home ? listing.crumbs.findIndex((c) => c.path === home) : -1;
    return at >= 0 ? [{ name: "~", path: home!, home: true }, ...listing.crumbs.slice(at + 1)] : listing.crumbs;
  })();
  const loading = !!busy;
  const canChoose = !!listing && !problem && !loading;
  const leaving = listing?.crumbs.at(-1)?.name;

  // On the list's region, so Backspace goes up from an empty folder too.
  function onListKey(event: React.KeyboardEvent) {
    const rows = navigable();
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const move = (i: number) => rows[Math.max(0, Math.min(rows.length - 1, i))]?.focus();
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp" && !event.altKey) move(at < 0 ? 0 : at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(rows.length - 1);
    else if ((event.key === "Backspace" || (event.key === "ArrowUp" && event.altKey)) && listing?.parent && !loading && !problem)
      jump(listing.parent, leaving);
    else return;
    event.preventDefault();
  }

  const stateLine = (() => {
    if (problem) return null;
    if (!listing) return f.reading(machineName);
    if (loading) return f.readingPath(busy?.row ? inside(listing.path, busy.row) : busy?.ask.path || listing.path);
    return null;
  })();

  return (
    <Modal
      open={open}
      onOpenChange={(value) => !value && onCancel()}
      title={f.title(machineName)}
      description={remote ? f.descriptionSsh : f.descriptionLocal}
      lang={langTag(language)}
      closeLabel={f.close}
      className="folder-picker"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        region.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        if (!returnFocus?.current) return;
        event.preventDefault();
        returnFocus.current.focus();
      }}
    >
      <div className="folder-bar">
        <Tip content={<TipText title={f.up} />} describe={false} hold>
          <button
            type="button"
            className="quiet-button folder-up"
            disabled={!listing?.parent || loading}
            onClick={() => listing?.parent && jump(listing.parent, leaving)}
            aria-label={f.up}
          >
            <ArrowUp size={15} aria-hidden="true" />
          </button>
        </Tip>
        <nav className="folder-crumbs" aria-label={f.pathLabel} ref={crumbBar}>
          {crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            return (
              <span key={c.path} className="folder-crumb">
                {/* The top is "/" itself: no second slash after it. */}
                {i > 0 && crumbs[i - 1].name !== "/" && <span className="folder-crumb-sep" aria-hidden="true">/</span>}
                {/* Each step's whole path, on hover or keyboard focus. */}
                <Tip content={<TipText value={c.path} />} describe={false} hold>
                  <button
                    type="button"
                    className="folder-crumb-button"
                    aria-current={last ? "location" : undefined}
                    disabled={last || loading}
                    onClick={() => jump(c.path, crumbs[i + 1]?.name)}
                  >
                    {"home" in c && c.home ? (
                      <>
                        <House size={13} aria-hidden="true" />
                        <span className="sr-only">{f.home}</span>
                      </>
                    ) : (
                      c.name
                    )}
                  </button>
                </Tip>
              </span>
            );
          })}
          {!listing && <span className="folder-crumb folder-crumb-pending">…</span>}
        </nav>
      </div>
      {notice && (
        <p className="folder-notice" role="status">
          <CircleAlert size={13} aria-hidden="true" />
          <span>{notice}</span>
        </p>
      )}
      <div
        ref={region}
        className="folder-region"
        tabIndex={-1}
        onKeyDown={onListKey}
        aria-label={f.listLabel(machineName)}
        aria-busy={loading || more.busy || undefined}
        data-state={problem ? problem.code : !listing ? "loading" : shown.length ? "ready" : "empty"}
      >
        {problem ? (
          <FolderProblem
            problem={problem}
            machineName={machineName}
            remote={remote}
            language={language}
            back={listing ? () => setProblem(null) : undefined}
            backLabel={listing ? f.backTo(listing.path) : ""}
            retry={() => lastAsk.current && void ask(lastAsk.current, { opening: !listing, focus: { first: true } })}
          />
        ) : (
          <>
            {stateLine && (
              <p className="folder-loading" role="status">
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                <span>{stateLine}</span>
              </p>
            )}
            {listing && shown.length === 0 && !loading && <p className="folder-empty">{f.empty(showHidden ? 0 : hiddenCount)}</p>}
            {listing && shown.length > 0 && (
              <ul ref={list} className="folder-list" data-dim={loading || undefined}>
                {shown.map((entry) => {
                  const locked = entry.readable === false;
                  return (
                    <li key={entry.name}>
                      <button
                        type="button"
                        className="folder-row"
                        data-name={entry.name}
                        data-hidden={entry.hidden || undefined}
                        disabled={locked || loading}
                        aria-description={locked ? f.noAccess : entry.link ? f.link : undefined}
                        onClick={() => void ask({ path: listing.path, child: entry.name, hidden: showHidden }, { row: entry.name, focus: { first: true } })}
                      >
                        {locked ? <Lock size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />}
                        <span className="folder-name">{entry.name}</span>
                        {entry.link && !locked && <Link2 size={13} className="folder-tag-icon" aria-hidden="true" />}
                        {locked ? (
                          <small className="folder-tag">{f.noAccess}</small>
                        ) : busy?.row === entry.name ? (
                          <LoaderCircle size={14} className="spin folder-chevron" aria-hidden="true" />
                        ) : (
                          <ChevronRight size={15} className="folder-chevron" aria-hidden="true" />
                        )}
                      </button>
                    </li>
                  );
                })}
                {listing.next && (
                  <li className="folder-more">
                    {more.problem ? (
                      <div className="folder-more-problem" role="alert">
                        <CircleAlert size={14} aria-hidden="true" />
                        <span>
                          {f.moreFailed} <small>{more.problem.message}</small>
                        </span>
                        <button ref={moreRetry} type="button" className="quiet-button folder-more-button" disabled={loading} onClick={() => void showMore()}>
                          <RefreshCw size={13} aria-hidden="true" /> {f.retry}
                        </button>
                      </div>
                    ) : (
                      <button type="button" className="folder-more-button" disabled={loading || more.busy} aria-busy={more.busy || undefined} onClick={() => void showMore()}>
                        {more.busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
                        <span>{more.busy ? f.readingMore : f.showMore(remaining)}</span>
                      </button>
                    )}
                  </li>
                )}
              </ul>
            )}
          </>
        )}
      </div>
      <div className="folder-options">
        {(hiddenCount > 0 || showHidden) && listing && !problem && (
          <label className="folder-hidden-toggle">
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(e) => {
                const hidden = e.target.checked;
                setShowHidden(hidden);
                void ask({ path: listing.path, hidden });
              }}
            />
            {f.showHidden(hiddenCount)}
          </label>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        {listing && !loading && !problem ? said : ""}
      </p>
      <div className="folder-actions">
        <p className="folder-chosen">
          {canChoose ? (
            <>
              <span>{f.willFill}</span> <code>{listing!.path}</code>
            </>
          ) : (
            <span>{f.nothingYet}</span>
          )}
        </p>
        <div className="modal-actions">
          <button type="button" className="secondary-button" onClick={onCancel}>
            {f.cancel}
          </button>
          <button type="button" className="primary-button folder-choose" disabled={!canChoose} onClick={() => listing && onChoose(listing.path)}>
            {f.choose}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function FolderProblem({
  problem,
  machineName,
  remote,
  language,
  back,
  backLabel,
  retry,
}: {
  problem: Problem;
  machineName: string;
  remote: boolean;
  language: Language;
  back?: () => void;
  backLabel: string;
  retry: () => void;
}) {
  const f = folderText(language);
  const offline = problem.code === "unreachable" || problem.code === "timeout" || problem.code === "network";
  const title =
    problem.code === "denied"
      ? f.denied(problem.path)
      : problem.code === "missing"
        ? f.missing(problem.path)
        : offline
          ? f.unreachable(machineName)
          : f.failed;
  return (
    <div className="folder-problem" role="alert" data-code={problem.code}>
      {offline ? <WifiOff size={18} aria-hidden="true" /> : problem.code === "denied" ? <Lock size={18} aria-hidden="true" /> : <CircleAlert size={18} aria-hidden="true" />}
      <div>
        <p className="folder-problem-title">{title}</p>
        {(offline || !["denied", "missing"].includes(problem.code)) && <p className="folder-problem-detail">{problem.message}</p>}
        {offline && <p className="folder-problem-detail">{remote ? f.unreachableHint : f.coreHint}</p>}
        <div className="folder-problem-actions">
          {back && (
            <button type="button" className="quiet-button" onClick={back}>
              {backLabel}
            </button>
          )}
          {(offline || !back) && (
            <button type="button" className="quiet-button" onClick={retry}>
              <RefreshCw size={13} aria-hidden="true" /> {f.retry}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
