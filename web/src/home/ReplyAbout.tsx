import { ArrowUpRight } from "lucide-react";
import { useMessageLinks } from "../deep-link";
import { useLanguage } from "../i18n";
import type { RequestAbout } from "./project-talk-api";
import { talkText } from "./talk-text";

/**
 * The report version a follow-up was written beside (YN-269, R-82 §2.6), under the follow-up: "Written while reading
 * “title” vN". Pressed, that very version opens (its key, version and identity on Home), even once a newer one is out.
 * Where reports are not opened from here, it is only said.
 */
export function ReplyAbout({ about, workspaceId, projectId, className }: {
  about: RequestAbout;
  workspaceId: string;
  projectId: string;
  className: string;
}) {
  const t = talkText(useLanguage());
  const links = useMessageLinks();
  const title = about.title || about.key;
  const text = t.writtenWhileReading(title, about.version);
  if (!links) return <span className={className} data-about={about.version}>{text}</span>;
  return (
    <button
      type="button"
      className={className}
      data-about={about.version}
      aria-label={t.openAboutLabel(title, about.version)}
      onClick={() => links.openReport({ workspaceId, projectId, key: about.key, version: about.version, sectionId: about.sectionId })}
    >
      {text}
      <ArrowUpRight size={11} aria-hidden="true" />
    </button>
  );
}
