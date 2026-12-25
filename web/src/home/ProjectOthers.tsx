import { useRef } from "react";
import { strings, useLanguage } from "../i18n";
import { changedSinceSeen } from "./brief-layout";
import { useDetailsFolds } from "./disclosure";
import { ProjectDeck, type BlockCommon } from "./RequestBlocks";
import type { Section } from "./types";

/** "Other" on a Project's page, in English and Simplified Chinese. */
export const othersText = strings(
  {
    others: "Other",
    othersNote: "The project's own cards and reports, of no request",
    newMark: "New",
  },
  {
    others: "其他",
    othersNote: "项目自己的卡片和报告，不属于任何请求",
    newMark: "新",
  },
);

/**
 * "Other" on a Project's page (YN-237 ①; R-70): the Project's cards that belong to no request, its lead's own status and
 * reports among them, and its Asks answered before this visit, as their answer cards. One row folded after the
 * requests in progress, a way in to the project's own reports; opened, its deck of cards (their Reply, Seen and Pin).
 * Nothing is drawn while it is folded. No card of it leads the page: the page is its requests (R-70).
 */
export function ProjectOthers({ others, open, onOpen, common }: {
  /** The Project's cards of no request, and its Asks answered before this visit. */
  others: readonly Section[];
  /** Whether it is open: the user's, or a jump's to one of its cards. */
  open: boolean;
  onOpen: (open: boolean) => void;
  common: BlockCommon;
}) {
  const t = othersText(useLanguage());
  // Opened and closed as a fold (R-126 M-03): its deck drawn before it opens, and no more once it has closed.
  const box = useRef<HTMLDetailsElement>(null);
  useDetailsFolds(box, "details.project-cards", (_, open) => onOpen(open));
  if (!others.length) return null;
  const unread = others.some(changedSinceSeen);
  return (
    <details ref={box} className="project-others request-group project-cards" data-group="project" data-project-block="" data-block-key="project"
      data-open={open ? "" : undefined}
      open={open} onToggle={(event) => onOpen(event.currentTarget.open)}>
      <summary className="request-group-title">
        {t.others} <span>{others.length}</span>
        {unread && <span className="home-chip is-new">{t.newMark}</span>}
        <small className="request-group-note">{t.othersNote}</small>
      </summary>
      {open && <ProjectDeck sections={others} common={common} />}
    </details>
  );
}
