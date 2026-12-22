/** New issues on Home's main page (YN-289, design r3 §4): which card's newest published issue the user has not read,
 * in the reader's words, and the "Later" this device keeps for one. What is read is Core's (each card's `issue` in
 * `GET /api/brief-refreshes`): every device shows the same until the report page has shown the issue whole or the user
 * marked it seen. "Later" only folds the strip to a line, on this device, until the next issue. */
import type { RefreshIssue, RefreshItem } from "./brief-refreshes";
import type { Language } from "./i18n";

/** One card's newest issue, not read yet. */
export type IssueNotice = {
  projectId: string;
  identity: number;
  key: string;
  issue: RefreshIssue;
  /** The card's name without its Project's (" · Code"), as the design's strip names it. */
  name: string;
  /** This device's own key for "Later": a new issue of the same card is a new key. */
  laterKey: string;
};

/** The cards whose newest published issue is unread, in Core's order: one each, never an older issue. One that asks
 * for a check or a decision (R-107 §2.7) is left out: Needs you is its one entry. */
export function unreadIssues(items: readonly RefreshItem[]): IssueNotice[] {
  return items.flatMap((item) => {
    const issue = item.issue;
    if (!issue || issue.read || issue.pending) return [];
    return [{
      projectId: item.projectId,
      identity: item.identity,
      key: item.key,
      issue,
      name: issueName(issue.cardTitle ?? item.title, item.projectName, item.key),
      laterKey: `${item.projectId}/${item.identity}/${issue.id}`,
    }];
  });
}

/** A card's title without " · {its Project}" at its end; its key when it has no title. */
export function issueName(title: string | null | undefined, projectName: string | null | undefined, key: string): string {
  const name = title?.trim() || key;
  const project = projectName?.trim();
  const suffix = project ? ` · ${project}` : "";
  return suffix && name.endsWith(suffix) && name.length > suffix.length ? name.slice(0, -suffix.length).trim() : name;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An issue as its id names it: a date id (2026-12-28) as that day's issue, as written (no time zone moves it);
 * any other id as itself. */
export function issueDate(id: string, language: Language): string {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(id);
  const month = date ? Number(date[2]) : 0;
  const day = date ? Number(date[3]) : 0;
  if (!date || month < 1 || month > 12 || day < 1 || day > 31) return language === "zh-Hans" ? `${id} 期` : `Issue ${id}`;
  return language === "zh-Hans" ? `${month} 月 ${day} 日刊` : `${MONTHS[month - 1]} ${day} issue`;
}

const LATER = "yuzuno.issueNotices";

/** The issues this device folded with "Later", by their `laterKey`. Unreadable storage folds none. */
export function readLater(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(LATER) ?? "null") as unknown;
    return new Set(Array.isArray(raw) ? raw.filter((key): key is string => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

/** Keeps `keys` as the folded issues, those still shown only: an issue read or replaced leaves, so a card's next
 * issue starts unfolded. Storage that refuses keeps them for this page only. */
export function saveLater(keys: Iterable<string>): void {
  try {
    const list = [...new Set(keys)];
    if (list.length) localStorage.setItem(LATER, JSON.stringify(list));
    else localStorage.removeItem(LATER);
  } catch {
    // Private mode or a full quota: "Later" lasts as long as this page.
  }
}
