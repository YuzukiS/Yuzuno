import { memo, useRef } from "react";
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
export const ProjectOthers = memo(function ProjectOthers({ others, open, onOpen, common }: OthersProps) {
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
}, sameOthers);

type OthersProps = {
  /** The Project's cards of no request, and its Asks answered before this visit. */
  others: readonly Section[];
  /** Whether it is open: the user's, or a jump's to one of its cards. */
  open: boolean;
  /** Told its new state as it opens or closes; the page's, and the same in effect from one draw of the page to the next. */
  onOpen: (open: boolean) => void;
  common: BlockCommon;
};

/**
 * Whether Other would be drawn as it was (R-126 M-04): open as it was, the same cards, and its cards given the same to
 * act with. The page draws again as a report opens over it, as it is read or as its talk changes, and its deck lays
 * itself out each time it is drawn; with nothing of its own changed, it is not. Its list and its `common` are made anew
 * each time the page is drawn, so they are compared by what they hold. `onOpen` is too, and only ever tells the page
 * which way it went, so it is not compared.
 */
function sameOthers(before: OthersProps, now: OthersProps) {
  if (before.open !== now.open || before.others.length !== now.others.length) return false;
  if (before.others.some((section, at) => section !== now.others[at])) return false;
  const was = before.common as Record<string, unknown>;
  const is = now.common as Record<string, unknown>;
  const keys = Object.keys(is);
  return keys.length === Object.keys(was).length && keys.every((key) => was[key] === is[key]);
}
