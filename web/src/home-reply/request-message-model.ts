import { userText, type TextBlock } from "../message-content.ts";
import type { NativeItem, ProjectRequestMark } from "../types";
import { messagePreview } from "./home-reply-model.ts";

const KINDS = new Set(["request", "followUp", "handOff"]);
const counted = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;

/**
 * A request's message, a follow-up's or a route's hand-off (R-73), as Core
 * marked it from its receipt and the words it kept: a user message marked
 * `home`, or Core's preview of one too large for the window (YN-201).
 * Never from its text, which anyone could have typed or pasted. A mark in
 * no shape Core writes is no mark: the message shows as its text.
 */
export function requestMarkOf(item: NativeItem): ProjectRequestMark | null {
  if (item._yuzunoInput !== "home" || (item.type !== "userMessage" && !messagePreview(item))) return null;
  const mark = item._yuzunoRequest;
  if (!mark || typeof mark !== "object" || typeof mark.projectId !== "string" || !counted(mark.request, 1) || !KINDS.has(mark.kind))
    return null;
  if (mark.kind === "followUp" && !counted(mark.followUp, 1)) return null;
  const placed = mark.wordsAt !== undefined || mark.wordsLength !== undefined;
  if (placed ? !counted(mark.wordsAt, 2) || !counted(mark.wordsLength, 0) : mark.kind !== "handOff") return null;
  return mark;
}

/** What a request message shows of the user's words. */
export type RequestWords =
  /** The words, with their pasted blocks; `partial`: a preview's start only. */
  | { kind: "words"; words: string; blocks?: TextBlock[]; partial: boolean }
  /** A hand-off whose words went to its task's description or the front desk's mail. */
  | { kind: "elsewhere" };

/**
 * The user's words in `text`, the message as the conversation has it: where
 * Core's mark places them, after the blank line Core puts after its head,
 * and running to the text's very end. `preview`: `text` is only the start of
 * the message (Core's preview, YN-201), so the words may run past it. A text
 * the mark does not fit (not the message Core sent, as a harness may change
 * it) shows no words: null, and the message is shown as its text.
 */
export function requestWords(mark: ProjectRequestMark, text: string, blocks: readonly TextBlock[] | undefined, preview: boolean): RequestWords | null {
  if (mark.wordsAt === undefined || mark.wordsLength === undefined) return { kind: "elsewhere" };
  const at = mark.wordsAt;
  const end = at + mark.wordsLength;
  if (preview && text.length < at) return { kind: "words", words: "", partial: true };
  if (text.slice(at - 2, at) !== "\n\n") return null;
  if (preview) return text.length < end ? { kind: "words", words: text.slice(at), partial: true } : requestWords(mark, text, blocks, false);
  if (text.length !== end) return null;
  // Pasted blocks within the words, moved back by the head Core put before
  // them. No blocks: none were sent, and the words read as Home shows them.
  const own = blocks?.filter((block) => block.start >= at && block.end <= end).map((block) => ({ ...block, start: block.start - at, end: block.end - at }));
  return { kind: "words", words: text.slice(at), blocks: own, partial: false };
}

/**
 * The user's own words of a request message, with their pasted blocks (YN-260):
 * what the Turn lists, the pin, Copy turn and Send to Agent show of it by
 * default, where every other message shows its text. Null for any other
 * message, for a preview (only its start is here), for a hand-off whose words
 * went elsewhere, and for a text the mark does not fit. The message as sent
 * stays behind the card's Original message.
 */
export function requestOwnWords(item: NativeItem): { words: string; blocks?: TextBlock[] } | null {
  const mark = requestMarkOf(item);
  if (!mark || messagePreview(item)) return null;
  const shown = requestWords(mark, userText(item), item._yuzunoTextBlocks, false);
  return shown?.kind === "words" ? { words: shown.words, blocks: shown.blocks } : null;
}
