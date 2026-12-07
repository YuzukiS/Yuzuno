import { Fragment, useContext, useState } from "react";
import { errorText } from "../api";
import { strings, useLanguage } from "../i18n";
import { mentions } from "./note-mentions";
import { ProjectTalkLink, type TalkLink } from "./talk-link";

const text = strings(
  {
    show: (n: number) => `Show R-${n}`,
    reading: (n: number) => `Reading R-${n}…`,
    missing: (n: number) => `This project has no R-${n}.`,
    failed: (n: number, error: string) => `R-${n} could not be read: ${error}. Press R-${n} to try again.`,
  },
  {
    show: (n) => `查看 R-${n}`,
    reading: (n) => `正在读取 R-${n}…`,
    missing: (n) => `本项目没有 R-${n}。`,
    failed: (n, error) => `R-${n} 读取失败：${error}。点 R-${n} 重试。`,
  },
);

/**
 * A front desk's words to the user (R-70): on a Project's page, each R-n in them that names another of its requests
 * opens that request's block, so what a recap rests on is one step from what it says, one request or several. One the
 * page has not read yet (an older request, past the pages read) is read when pressed, on its own. The request the words
 * are on, a number above the Project's newest, and the words anywhere else stay words.
 */
export function NoteText({ text: words, own }: {
  text: string;
  /** The request these words are on. */
  own?: number;
}) {
  const link = useContext(ProjectTalkLink);
  // Core numbers a Project's requests in order: none is above the newest the page has read.
  const newest = link?.requests.reduce((most, request) => Math.max(most, request.n), 0) ?? 0;
  const found = link ? mentions(words).filter((m) => m.n !== own && m.n <= newest) : [];
  if (!link || !found.length) return <>{words}</>;
  let from = 0;
  return (
    <>
      {found.map((m, i) => {
        const before = words.slice(from, m.at);
        from = m.end;
        return (
          <Fragment key={i}>
            {before}
            <Mention n={m.n} link={link} />
          </Fragment>
        );
      })}
      {words.slice(from)}
    </>
  );
}

type Reading = { kind: "reading" } | { kind: "missing" } | { kind: "failed"; error: string };

/** One R-n: its block at once when the page has it; else read, saying so, and why nothing opened when nothing did. */
function Mention({ n, link }: { n: number; link: TalkLink }) {
  const t = text(useLanguage());
  const [reading, setReading] = useState<Reading | null>(null);
  const press = () => {
    if (reading?.kind === "reading") return;
    if (link.requests.some((request) => request.n === n)) {
      setReading(null);
      void link.showRequest(n);
      return;
    }
    setReading({ kind: "reading" });
    link.showRequest(n).then(
      (shown) => setReading(shown === "missing" ? { kind: "missing" } : null),
      (e) => setReading({ kind: "failed", error: errorText(e) }),
    );
  };
  return (
    <>
      <button type="button" className="request-mention" data-mention={n} aria-label={t.show(n)}
        aria-busy={reading?.kind === "reading" || undefined} onClick={press}>
        R-{n}
      </button>
      {reading && (
        <span className={`request-mention-note is-${reading.kind}`} data-mention-note={n} role={reading.kind === "failed" ? "alert" : "status"}>
          {" "}
          {reading.kind === "reading" ? t.reading(n) : reading.kind === "missing" ? t.missing(n) : t.failed(n, reading.error)}
        </span>
      )}
    </>
  );
}
