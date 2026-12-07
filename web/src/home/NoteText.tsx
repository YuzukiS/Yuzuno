import { Fragment, useContext } from "react";
import { strings, useLanguage } from "../i18n";
import { mentions } from "./note-mentions";
import { ProjectTalkLink } from "./talk-link";

const text = strings({ show: (n: number) => `Show R-${n}` }, { show: (n) => `查看 R-${n}` });

/**
 * A front desk's words to the user (R-70): on a Project's page, each R-n in them that names another of its requests the
 * page has read opens that request's block, so what a recap rests on is one step from what it says, one request or
 * several. The request the words are on, a number the page has no request of, and the words anywhere else stay words.
 */
export function NoteText({ text: words, own }: {
  text: string;
  /** The request these words are on. */
  own?: number;
}) {
  const t = text(useLanguage());
  const link = useContext(ProjectTalkLink);
  const found = link ? mentions(words).filter((m) => m.n !== own && link.requests.some((request) => request.n === m.n)) : [];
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
            <button type="button" className="request-mention" data-mention={m.n} aria-label={t.show(m.n)}
              onClick={() => link.showRequest(m.n)}>
              R-{m.n}
            </button>
          </Fragment>
        );
      })}
      {words.slice(from)}
    </>
  );
}
