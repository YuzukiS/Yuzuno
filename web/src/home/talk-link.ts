import { createContext } from "react";
import type { ProjectRequest } from "./project-talk-api";
import type { ShowCard } from "./RoutingEvents";

/**
 * What a Project's page shares between "Talk to the project" and its cards
 * (YN-86 §4.3, §4.5): the requests it read, so a card knows the other cards
 * its request went to, and a way back to a request's words in the
 * conversation, and a way to a card on the page (its task, where it is no
 * longer there), and to a request's block, which an R-n in the front desk's
 * words opens (R-70). Absent off the Project's page (the whole of Home), where a
 * card's "See words" opens the Project's page at the card instead.
 */
export type TalkLink = {
  requests: readonly ProjectRequest[];
  reveal: (n: number) => void;
  showCard: ShowCard;
  /** Request R-n's block, read first where the page has not read it: "missing" where the Project has no R-n; a read
   * that fails rejects. Nothing is shown in either case. */
  showRequest: (n: number) => Promise<"shown" | "missing">;
};
export const ProjectTalkLink = createContext<TalkLink | null>(null);
