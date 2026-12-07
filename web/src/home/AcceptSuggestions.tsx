import { CornerDownRight } from "lucide-react";
import { strings, useLanguage } from "../i18n";
import { suggestedItems } from "./request-accept";
import type { SuggestedFollowUps } from "./types";
import "./accept-suggestions.css";

const text = strings(
  {
    label: "Suggested follow-ups",
    group: (n: number) => `Suggested follow-ups for R-${n}`,
    pick: (n: number, words: string) => `Follow up R-${n} with “${words}”: fills the follow-up, sends nothing`,
  },
  {
    label: "建议追问",
    group: (n) => `R-${n} 的建议追问`,
    pick: (n, words) => `用「${words}」追问 R-${n}：只填进追问框，不发送`,
  },
);

/**
 * What a request's newest delivery suggests the user may follow up (R-72), under its Confirm done and Follow up, in
 * Needs you and on its block alike: at most two of its author's concrete next steps. Picking one opens the request's
 * follow-up in the composer with those words, which the user may change before sending, or not send; it sends
 * nothing, confirms nothing and leaves the request waiting for them. Nothing is drawn when there is none.
 */
export function AcceptSuggestions({
  n,
  suggested,
  disabled = false,
  onPick,
}: {
  n: number;
  suggested: SuggestedFollowUps | null | undefined;
  disabled?: boolean;
  onPick: (words: string) => void;
}) {
  const t = text(useLanguage());
  const items = suggestedItems(suggested);
  if (!items.length) return null;
  return (
    <div className="accept-suggestions" role="group" aria-label={t.group(n)} data-suggestions={items.length}>
      <span className="accept-suggestions-label" aria-hidden="true">{t.label}</span>
      {items.map((words, index) => (
        <button
          key={`${index}:${words}`}
          type="button"
          className="accept-suggestion"
          data-suggestion={index}
          aria-label={t.pick(n, words)}
          disabled={disabled}
          onClick={() => onPick(words)}
        >
          <CornerDownRight size={12} aria-hidden="true" />
          <span>{words}</span>
        </button>
      ))}
    </div>
  );
}
