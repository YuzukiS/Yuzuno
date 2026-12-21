import { useEffect, useRef, useState } from "react";
import { ArrowRight, Newspaper } from "lucide-react";
import { langTag, useLanguage } from "../i18n";
import { issueDate, type IssueNotice } from "../issue-notices";
import { Tip, TipText } from "../Tip";
import { attachmentUrl } from "./brief/brief-catalog";
import { homeText } from "./home-text";
import "./issue-strip.css";

/**
 * New issues on Home's main page (YN-289 A, design r3 §4): between Needs you and the projects, one row for each card
 * whose newest published issue the user has not read. "Read this issue" opens that very issue's report page; the row
 * leaves once Core says it was read (the page shown whole, or Seen), never on the press. "Later" folds it to one line
 * on this device until the card's next issue; "Past issues" opens the newest earlier issue's page, where its past
 * issues are listed, and reads nothing. Nothing here takes focus on its own or touches a draft.
 */
export function IssueStrip({
  notices,
  later,
  onLater,
  onOpen,
}: {
  notices: IssueNotice[];
  /** The issues this device folded, by their laterKey. */
  later: ReadonlySet<string>;
  onLater: (notice: IssueNotice) => void;
  /** Opens this card's version `version` on its report page; `from` is where focus goes back to. */
  onOpen: (notice: IssueNotice, version: number, from: HTMLElement) => void;
}) {
  if (!notices.length) return null;
  return (
    <div className="home-issues">
      {notices.map((notice) => (
        <IssueRow key={notice.laterKey} notice={notice} slim={later.has(notice.laterKey)} onLater={onLater} onOpen={onOpen} />
      ))}
    </div>
  );
}

function IssueRow({
  notice,
  slim,
  onLater,
  onOpen,
}: {
  notice: IssueNotice;
  slim: boolean;
  onLater: (notice: IssueNotice) => void;
  onOpen: (notice: IssueNotice, version: number, from: HTMLElement) => void;
}) {
  const language = useLanguage();
  const t = homeText(language);
  const { issue, name } = notice;
  const date = issueDate(issue.id, language);
  const headline = issue.title?.trim() || issue.lead?.trim() || name;
  const lead = issue.lead?.trim() && issue.lead.trim() !== headline ? issue.lead.trim() : null;
  const read = useRef<HTMLButtonElement>(null);
  // Folded by its own Later, the row's Read button takes the focus Later had: the user's press, not the row, moved it.
  const [folding, setFolding] = useState(false);
  useEffect(() => {
    if (slim && folding) read.current?.focus({ preventScroll: true });
    if (slim) setFolding(false);
  }, [slim, folding]);
  const open = (version: number) => (event: React.MouseEvent<HTMLButtonElement>) => onOpen(notice, version, event.currentTarget);
  return (
    <section
      className={`home-issue${slim ? " is-slim" : ""}`}
      aria-label={t.issueLabel(name, date)}
      data-issue={notice.laterKey}
    >
      <Cover notice={notice} />
      <div className="home-issue-body" lang={langTag(language)}>
        {slim ? (
          // One line: the date and its unread mark stay whole; the headline gives way first, then the name, each
          // ending in an ellipsis. An ellipsis cuts only what is drawn: the line's text stays whole for assistive
          // technology, and the app's tip shows it whole while it is cut.
          <Tip content={<TipText title={name} status={t.issueUnread(date)} body={headline} />} size="wide" describe={false} cut>
            <p className="home-issue-line">
              <span className="home-issue-dot" aria-hidden="true" />
              <span className="home-issue-name">{name}</span>
              <span className="home-issue-when"> · {t.issueUnread(date)}</span>
              <span className="home-issue-headline"> · {headline}</span>
            </p>
          </Tip>
        ) : (
          <>
            <p className="home-issue-kicker">
              <Newspaper size={14} aria-hidden="true" />
              <span className="home-issue-name">{name}</span>{" "}
              <b>
                · {date} · {t.issueNew}
              </b>
            </p>
            <p className="home-issue-headline">{headline}</p>
            {lead && <p className="home-issue-lead">{lead}</p>}
          </>
        )}
      </div>
      <div className="home-issue-actions">
        <button ref={read} type="button" className="primary-button home-issue-read" onClick={open(issue.version)}>
          {t.issueRead}
          {!slim && <ArrowRight size={14} aria-hidden="true" />}
        </button>
        {!slim && (
          <button
            type="button"
            className="quiet-button home-issue-quiet"
            onClick={() => {
              setFolding(true);
              onLater(notice);
            }}
          >
            {t.issueLater}
          </button>
        )}
        {!slim && issue.past !== null && (
          <button type="button" className="quiet-button home-issue-quiet" onClick={open(issue.past)}>
            {t.issuePast}
          </button>
        )}
      </div>
    </section>
  );
}

/** The issue's cover, from the card's own kept image in that version; without one, or when it does not load, the
 * card's first letter. */
function Cover({ notice }: { notice: IssueNotice }) {
  const { issue } = notice;
  const [failed, setFailed] = useState<string | null>(null);
  const source = issue.cover ? attachmentUrl(notice.projectId, notice.key, issue.cover, issue.version) : null;
  if (source && failed !== source)
    return <img className="home-issue-cover" src={source} alt="" loading="lazy" decoding="async" onError={() => setFailed(source)} />;
  return (
    <span className="home-issue-cover is-letter" aria-hidden="true">
      {[...notice.name][0] ?? "·"}
    </span>
  );
}
