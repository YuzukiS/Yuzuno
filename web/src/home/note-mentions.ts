/**
 * Each R-n in a front desk's words (R-70), where it starts and ends and its number: "R-12" alone, before punctuation or
 * in Chinese text, never inside a word ("PR-12", "R-12a") or as R-0, nor a number past 15 digits.
 */
export function mentions(text: string): { at: number; end: number; n: number }[] {
  return [...text.matchAll(/(?<![\w-])R-([1-9][0-9]{0,14})(?![\w-])/g)].flatMap((match) => {
    const n = Number(match[1]);
    const at = match.index ?? 0;
    return Number.isSafeInteger(n) ? [{ at, end: at + match[0].length, n }] : [];
  });
}
