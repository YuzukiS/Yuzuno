import { useRef, useState } from "react";
import { Check, FileText, GitPullRequest, LoaderCircle, Send, Tag } from "lucide-react";
import { errorText, HttpError } from "../api";
import { useMessageLinks } from "../deep-link";
import { strings, useLanguage } from "../i18n";
import { relative } from "./format";
import { confirmRequest } from "./project-talk-api";
import { deliverableHref, deliverableName, resultLine } from "./request-accept";
import { AcceptSuggestions } from "./AcceptSuggestions";
import { StateMark } from "./RequestProgress";
import type { HomeData, NeedsYouItem, NeedsYouResult } from "./types";
import "./request-blocks.css";

const text = strings(
  {
    untitled: (hint: string) => `Waiting for a title · ${hint}`,
    open: (n: number, title: string) => `Open R-${n} “${title}” on its project’s page`,
    kinds: { report: "Report", answer: "Answer", pr: "PR", release: "Release", note: "Answer" } as Record<NeedsYouResult["kind"], string>,
    none: "Its tasks have all ended: open it to see what they delivered.",
    confirm: "Confirm done",
    confirmed: "Confirmed",
    follow: "Follow up",
    action: (action: string, n: number) => `${action}: R-${n}`,
    failed: (error: string) => `Not confirmed: ${error}`,
    openReport: (title: string) => `Open the report “${title}”`,
    openPr: (title: string) => `Open the PR “${title}” on GitHub`,
    openRelease: (title: string) => `Open the release “${title}” on GitHub`,
  },
  {
    untitled: (hint) => `等待标题 · ${hint}`,
    open: (n, title) => `在项目页打开 R-${n}「${title}」`,
    kinds: { report: "报告", answer: "答复", pr: "PR", release: "发布", note: "答复" },
    none: "它的任务都已结束：打开看交付了什么。",
    confirm: "确认完成",
    confirmed: "已确认",
    follow: "继续跟进",
    action: (action, n) => `${action}：R-${n}`,
    failed: (error) => `没能确认：${error}`,
    openReport: (title) => `打开报告「${title}」`,
    openPr: (title) => `在 GitHub 打开 PR「${title}」`,
    openRelease: (title) => `在 GitHub 打开发布「${title}」`,
  },
);

/**
 * A request that waits for the user to accept it, in Home's Needs you (YN-241): its number, its title and what it
 * delivered in a line, with the same two ways as its block on its project's page: Confirm done, here, and Follow up,
 * which opens it there with the composer following it up. Its title opens it there too. What it delivered is named, and
 * the name opens it (R-70): a report over Home at the version delivered, Back returning here; a PR or a release on
 * GitHub. So the user can look at it, then confirm or follow up, without going to the project's page first. Under them,
 * the follow-ups its delivery suggests (R-72), the same as its block shows.
 *
 * Confirm done says at once that it is asking Core, and asks once (R-81): Core's answer marks it confirmed until Core's
 * next read no longer lists it, and Needs you lets it leave then (`onConfirm`). A refusal says why and takes the press
 * back (`onRefused`): that read keeps it where Core still lists it, to confirm again or follow up, and where Core no
 * longer does (followed up from another window) it simply goes. An answer lost on the way leaves Core's read to say.
 */
export function RequestAccept({
  item,
  data,
  workspaceId,
  readOnly,
  onOpen,
  onChanged,
  onConfirm,
  onRefused,
}: {
  item: NeedsYouItem;
  data: HomeData | null;
  workspaceId: string;
  readOnly: boolean;
  /** Its block on its project's page; `follow`: with the composer following it up, `words` written there (R-72). */
  onOpen: (n: number, follow?: boolean, words?: string) => void;
  onChanged: () => void;
  /** Confirm done was pressed for `delivery`: once Core no longer lists it, it leaves in its place (R-81). */
  onConfirm?: (delivery: string | null) => void;
  /** Core refused that confirmation: an answer of Core's, not one lost on the way, which leaves Core's read to say. */
  onRefused?: (delivery: string | null) => void;
}) {
  const language = useLanguage();
  const t = text(language);
  // The user's confirmation (R-81): asked of Core, or accepted by it, for the delivery the card showed then.
  const [confirmation, setConfirmation] = useState<{ delivery: string | null; accepted: boolean } | null>(null);
  const confirmed = !!confirmation?.accepted && confirmation.delivery === (item.deliveredAt ?? null);
  const busy = (!!confirmation && !confirmation.accepted) || confirmed;
  const [error, setError] = useState<string | null>(null);
  const n = item.n ?? 0;
  const title = item.untitled ? t.untitled(item.title) : item.title;
  const result = item.result ?? null;
  const line = resultLine(result, data, item.projectId);
  const name = deliverableName(result);
  const links = useMessageLinks();
  // Asked and not yet answered, at once: a second press before the card is drawn again asks nothing.
  const asking = useRef(false);
  async function confirm() {
    if (!item.projectId || busy || asking.current) return;
    asking.current = true;
    const delivery = item.deliveredAt ?? null;
    setConfirmation({ delivery, accepted: false });
    setError(null);
    onConfirm?.(delivery);
    try {
      await confirmRequest(item.projectId, n, workspaceId, item.deliveredAt);
      setConfirmation({ delivery, accepted: true });
    } catch (e) {
      setConfirmation(null);
      setError(errorText(e));
      if (e instanceof HttpError && e.status >= 400 && e.status < 500) onRefused?.(delivery);
    } finally {
      asking.current = false;
    }
    // Core's next read, after its answer or its refusal alike: one it no longer lists leaves, one it still lists stays.
    onChanged();
  }
  /** The name of what it delivered, the way to it where there is one; else the name alone. A call, not a component of
   * its own, so a new read of Home keeps the button (and the focus Back returns to). */
  function deliverable() {
    if (!result || !name) return null;
    if (result.kind === "report") {
      const projectId = item.projectId;
      if (!projectId || !links) return <span className="home-request-accept-name">{name}</span>;
      return (
        <button type="button" className="home-request-accept-open" data-result="report" aria-label={t.openReport(name)}
          onClick={(event) => {
            // Focus first, where a browser does not focus a clicked button (Safari): Back from the report returns here.
            event.currentTarget.focus({ preventScroll: true });
            links.openReport({ workspaceId, projectId, key: result.key, version: result.version, sectionId: result.sectionId });
          }}>
          <FileText size={12} aria-hidden="true" />
          <span>{name}</span>
        </button>
      );
    }
    if (result.kind !== "pr" && result.kind !== "release") return null;
    const href = deliverableHref(result.url);
    if (!href) return <span className="home-request-accept-name">{name}</span>;
    return (
      <a className="home-request-accept-open" data-result={result.kind} href={href} target="_blank" rel="noopener noreferrer"
        aria-label={result.kind === "pr" ? t.openPr(name) : t.openRelease(name)}>
        {result.kind === "pr" ? <GitPullRequest size={12} aria-hidden="true" /> : <Tag size={12} aria-hidden="true" />}
        <span>{name}</span>
      </a>
    );
  }
  return (
    <article className="home-request-accept" data-request-accept={n}>
      <header className="home-request-accept-head">
        <span className="request-block-n">R-{n}</span>
        <button type="button" className="home-request-accept-title" data-untitled={item.untitled ? "" : undefined} aria-label={t.open(n, title)}
          onClick={() => onOpen(n)}>
          {title}
        </button>
        <StateMark state="accept" />
        <span className="home-request-accept-time">{relative(item.since, language)}</span>
      </header>
      <p className="home-request-accept-result">
        {result && (name || line) ? (
          <>
            <span className="home-request-accept-kind">{t.kinds[result.kind]}</span>
            {name && deliverable()}
            {line && line !== name && <span className="home-request-accept-line">{line}</span>}
          </>
        ) : (
          <span className="home-request-accept-line">{t.none}</span>
        )}
      </p>
      {!readOnly && (
        <div className="request-block-actions home-request-accept-actions">
          <button type="button" className="request-block-action is-primary" data-action="confirm" data-confirmed={confirmed ? "" : undefined}
            aria-label={t.action(confirmed ? t.confirmed : t.confirm, n)} disabled={busy} onClick={() => void confirm()}>
            {confirmed ? <Check size={12} aria-hidden="true" /> : busy ? <LoaderCircle size={12} className="spin" aria-hidden="true" /> : null}
            {confirmed ? t.confirmed : t.confirm}
          </button>
          <button type="button" className="request-block-action" data-action="follow" aria-label={t.action(t.follow, n)} disabled={busy}
            onClick={() => onOpen(n, true)}>
            <Send size={12} aria-hidden="true" />
            {t.follow}
          </button>
        </div>
      )}
      {/* What its delivery suggests following up (R-72): picked, its follow-up on its project's page, those words in
          the composer and nothing sent, as Follow up does with none. */}
      {!readOnly && <AcceptSuggestions n={n} suggested={item.suggestedFollowUps} disabled={busy} onPick={(words) => onOpen(n, true, words)} />}
      {error && (
        <p className="inline-error home-request-accept-error" role="alert">
          {t.failed(error)}
        </p>
      )}
    </article>
  );
}
