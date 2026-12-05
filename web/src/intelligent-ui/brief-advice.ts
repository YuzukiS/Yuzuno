// Advice on how a valid Project Brief section reads (T-176): a few
// adjustable hints from lengths and counts, with their thresholds in
// BRIEF_LIMITS.advice. Never a readability score or a limit: nothing is cut,
// refused or rewritten, and an accepted section stays accepted. Only report
// and status sections are advised, never an ask. Each piece names the one
// block it is about, so that Core can keep, for a block edit, only those on
// the blocks it replaced; Core also sends at most three with an answer.
import { BRIEF_ADVICE_CODES, BRIEF_LIMITS, type BriefProblem, type BriefSection } from "./brief-contract.ts";

const A = BRIEF_LIMITS.advice;

/** A stable code, the block it is about, a reason and the guide part to read. */
export type BriefAdvice = BriefProblem;

type Block = { type: string; props: Record<string, unknown>; children?: string[] };

/** Data a reader may need told what it shows. Metrics are labelled values, a summary themselves. */
const DATA = new Set(["Table", "LineChart", "BarChart", "ScatterChart"]);
const CHART_TYPES = new Set(["LineChart", "BarChart", "ScatterChart"]);
/** A file a chart can read (chart_attachment): CSV, TSV, JSON or JSONL. */
const DATA_FILE = /\.(csv|tsv|json|jsonl)$/i;

/** Characters as the guide counts them: Unicode code points. */
export const adviceChars = (text: string) => [...text].length;

/** A wide character: CJK, kana, Hangul and full-width forms, two columns of a step's name. */
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF01-\uFF60\uFFE0-\uFFE6]/u;
/** A step's name as a request's bar sets it (YN-248 ②): a wide character counts 2, any other 1. */
export const stepWidth = (text: string) => [...text].reduce((width, char) => width + (WIDE.test(char) ? 2 : 1), 0);

/** The blocks reached from the root, in body order. */
function reached(section: BriefSection): [string, Block][] {
  const elements = section.body.elements as unknown as Record<string, Block>;
  const found: [string, Block][] = [];
  const seen = new Set<string>();
  const visit = (key: string) => {
    const block = elements[key];
    if (!block || seen.has(key)) return;
    seen.add(key);
    found.push([key, block]);
    for (const child of block.children ?? []) visit(child);
  };
  visit(section.body.root);
  return found;
}

function hint(code: keyof typeof BRIEF_ADVICE_CODES, path: string, reason: string): BriefAdvice {
  return { code, path, reason, guide: "brief_guide content" };
}

/** Advice on a section checkBriefSection returned, in rule then body order; a summary's missing size last. */
export function adviseBriefSection(section: BriefSection): BriefAdvice[] {
  if (section.kind !== "report" && section.kind !== "status") return [];
  const blocks = reached(section);
  const at = (key: string, tail = "") => `body.elements.${key}${tail}`;
  const advice: BriefAdvice[] = [];

  // Long Markdown: each long block; otherwise, when all of it is long, the longest.
  const markdown = blocks.filter(([, block]) => block.type === "Markdown")
    .map(([key, block]) => [key, adviceChars(String(block.props.text ?? ""))] as const);
  const long = markdown.filter(([, chars]) => chars > A.markdownChars);
  for (const [key, chars] of long)
    advice.push(hint("long_markdown", at(key, ".props.text"),
      `Markdown "${key}" is ${chars} characters (advice starts above ${A.markdownChars}). Home shows a block this long from its headings and first paragraph, the rest behind Show all, so the point belongs there; a reader finds it sooner still when the detail stays on its Task.`));
  const total = markdown.reduce((sum, [, chars]) => sum + chars, 0);
  if (!long.length && total > A.sectionMarkdownChars) {
    const [key] = markdown.reduce((most, one) => (one[1] > most[1] ? one : most));
    advice.push(hint("long_markdown", at(key, ".props.text"),
      `The section's Markdown is ${total} characters in all (advice starts above ${A.sectionMarkdownChars}), the most in "${key}". A reader finds the point sooner when it comes first and the detail stays on its Task.`));
  }

  // Data with no summary beside it: maybe its title and captions already say it.
  const data = blocks.find(([, block]) => DATA.has(block.type));
  const summary = blocks.some(([, block]) =>
    (block.type === "Markdown" && String(block.props.text ?? "").trim() !== "")
    || ((block.type === "Findings" || block.type === "Metrics") && Array.isArray(block.props.items) && block.props.items.length > 0));
  if (data && !summary)
    advice.push(hint("summary_may_be_missing", at(data[0]),
      `This section shows ${data[1].type} "${data[0]}" with no Markdown, Findings or Metrics block. If its title and captions do not yet say what the data shows and any important limit, a short conclusion would; if they do, it is fine as it is.`));

  // References: a target twice in one block; over the threshold in all,
  // each target counted once per block, so that a duplicate in one block is
  // not counted again. The same target in two blocks counts in each: citing
  // it beside two conclusions is not a duplicate.
  let refs = 0;
  let most: [string, number] | undefined;
  for (const [key, block] of blocks) {
    if (block.type !== "LiveRefs" && block.type !== "Sources") continue;
    const items = (Array.isArray(block.props.items) ? block.props.items : []) as { kind?: string; id?: string; href?: string }[];
    const targets = items.map((item) => (block.type === "LiveRefs" ? `${item.kind} ${item.id}` : String(item.href)));
    const again = targets.findIndex((target, index) => targets.indexOf(target) !== index);
    if (again >= 0) {
      const first = targets.indexOf(targets[again]);
      const what = block.type === "LiveRefs" ? targets[again] : "the same href";
      advice.push(hint("duplicate_ref", at(key, `.props.items.${again}`),
        `${block.type} "${key}" items ${first} and ${again} are both ${what}; one is enough.`));
    }
    const different = new Set(targets).size;
    refs += different;
    if (!most || different > most[1]) most = [key, different];
  }
  if (refs > A.refs && most)
    advice.push(hint("many_refs", at(most[0], ".props.items"),
      `The section has ${refs} reference entries, each target counted once per block (advice starts above ${A.refs}), the most in "${most[0]}". Those that support its conclusion are easier to find when the rest stay on its Task.`));

  // Data attached that no chart reads (YN-237 ③, a hint, never a rule): where it holds a comparison worth seeing, a
  // chart of it is read at a glance; where it is only evidence, it may stay on its Task. Named by the block that shows
  // it, else by its registration.
  const charted = new Set(blocks.filter(([, block]) => CHART_TYPES.has(block.type))
    .map(([, block]) => (block.props.data as { attachment?: unknown } | undefined)?.attachment)
    .filter((name): name is string => typeof name === "string"));
  (section.attachments ?? []).forEach((file, index) => {
    if (!DATA_FILE.test(file.name) || charted.has(file.name)) return;
    const shown = blocks.find(([, block]) => block.type === "Attachments" && Array.isArray(block.props.items)
      && (block.props.items as { name?: unknown }[]).some((item) => item?.name === file.name));
    advice.push(hint("data_not_charted", shown ? at(shown[0]) : `attachments.${index}`,
      `"${file.name}" is data no chart in this section reads. If it holds a comparison worth seeing, a LineChart, BarChart or ScatterChart with data {attachment: "${file.name}"} shows it at a glance, with its unit and conditions beside it; if it is only evidence, it can stay on its Task.`));
  });

  // A Task's card and its steps (YN-248 ②): its request's bar is the Plan summary.progress names, a cell per
  // step with the step's name in one line, five to a row, cut on a narrow screen (the whole name on focus or tap).
  const root = section.body.elements[section.body.root] as unknown as Block | undefined;
  const named = root?.props?.summary as { size?: unknown; progress?: unknown; relay?: unknown } | undefined;
  // A Task's card by the task its put names. A key alone says nothing: round-12 is shaped like yn-90 (review
  // 87a8b9f6). An edit never replaces the root this advice names, so Core keeps none of it for an edit.
  const card = typeof section.task === "string";
  // A summary slot names one of the root's own blocks, so only those are offered for progress.
  const own = new Set(root?.children ?? []);
  const plans = blocks.filter(([key, block]) => block.type === "Plan" && own.has(key));
  const unnamed = plans.find(([key]) => named?.progress !== key && named?.relay !== key);
  if (card && unnamed && named?.progress === undefined)
    advice.push(hint("plan_not_progress", at(section.body.root, ".props.summary"),
      `Plan "${unnamed[0]}" is in no summary slot, so this Task's request shows no progress bar from it. If it is the Task's steps, name it in summary {lead, progress: "${unnamed[0]}"}; a Plan of the hand-offs after them is summary.relay.`));
  const progress = plans.find(([key]) => named?.progress === key);
  const steps = ((progress?.[1].props.steps ?? []) as { id?: string; text?: string }[])
    .map((step, index) => [index, step, stepWidth(String(step.text ?? ""))] as const);
  const wide = steps.filter(([, , width]) => width > A.stepWidth);
  if (progress && wide.length) {
    const [index, step, width] = wide.reduce((most, one) => (one[2] > most[2] ? one : most));
    advice.push(hint("long_step_name", at(progress[0], `.props.steps.${index}.text`),
      `${wide.length === 1 ? "Step" : `${wide.length} steps are over ${A.stepWidth} wide; the widest, step`} "${step.id}" of Plan "${progress[0]}" is ${width} wide (a CJK character counts 2; advice starts above ${A.stepWidth}, about ${A.stepWidth / 2} Chinese characters). The request's bar shows each step's name in one line, five to a row, cut on a narrow screen (the whole name on focus or tap): name the action and its object, e.g. "定位过时提示的来源", and keep the detail in Markdown.`));
  }

  // A summary whose author named no size: Home can only guess its card's (T-18, Lead 2473). Last, so that
  // under the three an answer carries (limits.advice.items) it never takes the place of advice on what the
  // section says (review 247a9c8b).
  if (named && typeof named === "object" && named.size === undefined)
    advice.push(hint("summary_size_missing", at(section.body.root, ".props.summary"),
      `The summary names no size, so Home guesses its card's size from its figure. Name the room it takes: "small" (one column), "wide" (two columns, the figure beside the text) or "large" (two columns, two rows), for what the summary shows.`));
  return advice;
}
