// Advice on how a valid Brief section reads (T-176): adjustable hints that
// refuse nothing. Pure module, no DOM.
import test from "node:test";
import assert from "node:assert/strict";
import {
  BRIEF_ADVICE_CODES, BRIEF_EXAMPLES, BRIEF_LIMITS, BRIEF_TOOL_DESCRIPTIONS, briefGuide, checkBriefSection,
} from "../src/intelligent-ui/brief-contract.ts";
import { adviceChars, adviseBriefSection, stepWidth } from "../src/intelligent-ui/brief-advice.ts";

const A = BRIEF_LIMITS.advice;

/** A checked report with these blocks, the root's children (by default all of them) in order. */
const section = (blocks, extra = {}, children = Object.keys(blocks)) =>
  checkBriefSection({
    key: "notes", kind: "report", title: "Notes", ...extra,
    body: { root: "body", elements: { body: { type: "BriefBody", props: {}, children }, ...blocks } },
  });
const advise = (blocks, extra, children) => adviseBriefSection(section(blocks, extra, children));
const codes = (advice) => advice.map((one) => one.code);
const markdown = (text) => ({ type: "Markdown", props: { text } });
const table = { type: "Table", props: { id: "runs", title: "Runs", columns: [{ key: "run", label: "Run" }], rows: [{ id: "r1", cells: { run: "1" } }] } };
const refs = (...ids) => ({ type: "LiveRefs", props: { items: ids.map((id) => ({ kind: "task", id })) } });
const tasks = (from, count) => Array.from({ length: count }, (_, n) => `T-${from + n}`);

test("the guide's examples get no advice", () => {
  for (const [name, example] of Object.entries(BRIEF_EXAMPLES))
    assert.deepEqual(adviseBriefSection(checkBriefSection(example)), [], name);
});

test("every piece has a known code, names one block and points to the guide", () => {
  const advice = advise({ long: markdown("x".repeat(A.markdownChars + 1)), runs: table, refs: refs("T-1", "T-1") });
  assert.ok(advice.length >= 2);
  for (const one of advice) {
    assert.ok(one.code in BRIEF_ADVICE_CODES, one.code);
    assert.match(one.path, /^body\.elements\.[A-Za-z][\w-]*(\.|$)/);
    assert.equal(one.guide, "brief_guide content");
    assert.ok(one.reason.length > 0);
  }
});

test("an ask is never advised", () => {
  const ask = { question: "Which way?", reply: { options: [{ id: "l", label: "Left" }, { id: "r", label: "Right" }] } };
  assert.deepEqual(advise({ long: markdown("x".repeat(A.markdownChars + 1)), runs: table }, { kind: "ask", ask }), []);
});

test("long Markdown is counted in code points, per block and then in all", () => {
  assert.deepEqual(advise({ note: markdown("x".repeat(A.markdownChars)) }), []);
  // Each emoji is one character, two UTF-16 units and four bytes.
  assert.equal(adviceChars("😀".repeat(A.markdownChars)), A.markdownChars);
  assert.deepEqual(advise({ note: markdown("😀".repeat(A.markdownChars)) }), []);
  assert.deepEqual(advise({ note: markdown("字".repeat(A.markdownChars)) }), []);
  const long = advise({ note: markdown("字".repeat(A.markdownChars + 1)) });
  assert.deepEqual(long.map((one) => [one.code, one.path]), [["long_markdown", "body.elements.note.props.text"]]);
  assert.ok(long[0].reason.includes(String(A.markdownChars + 1)));
  // No block is long, but all of them are: the longest is named.
  const a = Math.floor(A.sectionMarkdownChars / 3);
  const even = { a: markdown("x".repeat(a)), b: markdown("x".repeat(a)), c: markdown("x".repeat(A.sectionMarkdownChars - 2 * a)) };
  assert.deepEqual(advise(even), []);
  const over = advise({ a: markdown("x".repeat(a)), b: markdown("x".repeat(a + 1)), c: markdown("x".repeat(A.sectionMarkdownChars - 2 * a)) });
  assert.deepEqual(over.map((one) => one.path), ["body.elements.b.props.text"]);
  // A long block is named once, not again for the section.
  const both = advise({ a: markdown("x".repeat(A.markdownChars + 1)), b: markdown("x".repeat(A.sectionMarkdownChars)) });
  assert.deepEqual(both.map((one) => one.path), ["body.elements.a.props.text", "body.elements.b.props.text"]);
});

test("a table or chart without a summary may need one; with any, nothing is said", () => {
  const alone = advise({ runs: table });
  assert.deepEqual(alone.map((one) => [one.code, one.path]), [["summary_may_be_missing", "body.elements.runs"]]);
  assert.match(alone[0].reason, /^This section shows Table "runs"/);
  assert.match(alone[0].reason, /If its title and captions do not yet say/);
  assert.deepEqual(codes(advise({ runs: table, note: markdown("   ") })), ["summary_may_be_missing"]);
  assert.deepEqual(advise({ runs: table, note: markdown("Run 1 is the baseline.") }), []);
  assert.deepEqual(advise({ runs: table, found: { type: "Findings", props: { items: [{ id: "f", source: "run 1", severity: "info", text: "Run 1 is fastest." }] } } }), []);
  assert.deepEqual(advise({ runs: table, values: { type: "Metrics", props: { items: [{ label: "Runs", value: 1 }] } } }), []);
  // Inside a Group, as from the root.
  const grouped = advise({ box: { type: "Group", props: { title: "Runs" }, children: ["runs"] }, runs: table }, {}, ["box"]);
  assert.deepEqual(grouped.map((one) => one.path), ["body.elements.runs"]);
  // Pictures and references alone are not data.
  assert.deepEqual(advise({ refs: refs("T-1") }), []);
});

test("a summary with no size is advised at the root's summary; one with a size, or no summary, is not (T-18, Lead 2473)", () => {
  const named = (summary) => adviseBriefSection(checkBriefSection({
    key: "eval", kind: "report", title: "Eval",
    body: { root: "body", elements: { body: { type: "BriefBody", props: { summary }, children: ["answer", "runs"] }, answer: markdown("B lowers loss."), runs: table } },
  }));
  const [advice] = named({ lead: "answer", visual: "runs" });
  assert.equal(advice.code, "summary_size_missing");
  assert.equal(advice.path, "body.elements.body.props.summary");
  assert.match(advice.reason, /"small" \(one column\), "wide" \(two columns, the figure beside the text\) or "large" \(two columns, two rows\)/);
  assert.deepEqual(codes(named({ lead: "answer", visual: "runs", size: "wide" })), []);
  assert.ok(!codes(advise({ answer: markdown("No summary named.") })).includes("summary_size_missing"));
  // An Ask is never advised, summary or not.
  assert.deepEqual(adviseBriefSection(checkBriefSection({ key: "q", kind: "ask", title: "Q", ask: { question: "Which?", reply: { freeText: true } },
    body: { root: "body", elements: { body: { type: "BriefBody", props: { summary: { lead: "answer" } }, children: ["answer"] }, answer: markdown("Pick one.") } } })), []);
});

test("a summary's missing size is advised last, so the advice an answer carries is first the advice on what the section says (review 247a9c8b)", () => {
  const long = (word) => markdown(`${word} `.repeat(A.markdownChars));
  const advice = adviseBriefSection(checkBriefSection({
    key: "eval", kind: "report", title: "Eval",
    body: { root: "body", elements: {
      body: { type: "BriefBody", props: { summary: { lead: "lead" } }, children: ["lead", "a", "b", "c"] },
      lead: markdown("B lowers loss."), a: long("a"), b: long("b"), c: long("c"),
    } },
  }));
  assert.deepEqual(codes(advice), ["long_markdown", "long_markdown", "long_markdown", "summary_size_missing"]);
  // Core passes on at most limits.advice.items of them: those are the content's.
  assert.equal(BRIEF_LIMITS.advice.items, 3);
  assert.deepEqual(codes(advice.slice(0, BRIEF_LIMITS.advice.items)), ["long_markdown", "long_markdown", "long_markdown"]);
});

/** A Task's card (YN-248 ②): a Plan of these steps, and the summary given, at key yn-90 bound to YN-90 unless extra says otherwise. */
const card = (texts, summary, extra = {}, children = ["lead", "plan"]) => adviseBriefSection(checkBriefSection({
  key: "yn-90", kind: "report", title: "Card", task: "YN-90", ...extra,
  body: { root: "body", elements: {
    body: { type: "BriefBody", props: summary === undefined ? {} : { summary }, children },
    lead: markdown("Two of three steps are done."),
    plan: { type: "Plan", props: { steps: texts.map((text, n) => ({ id: `s${n + 1}`, text, state: "todo" })) } },
  } },
}));

test("a step's width counts a CJK character as 2 and any other as 1", () => {
  assert.equal(stepWidth("定位过时提示的来源"), 18);
  assert.equal(stepWidth("Measure the bar at 390 px"), 25);
  assert.equal(stepWidth("测 390 px 的条"), 14);
  assert.equal(stepWidth("（全角）"), 8);
  assert.equal(stepWidth(""), 0);
});

test("a Task's card with a Plan no summary slot names is advised to name it in summary.progress (YN-248 ②)", () => {
  const short = ["定位过时提示的来源"];
  const [advice, ...rest] = card(short, { lead: "lead", size: "small" });
  assert.deepEqual(rest, []);
  assert.equal(advice.code, "plan_not_progress");
  assert.equal(advice.path, "body.elements.body.props.summary");
  assert.match(advice.reason, /Plan "plan" is in no summary slot, so this Task's request shows no progress bar from it\./);
  assert.match(advice.reason, /summary \{lead, progress: "plan"\}/);
  // No summary at all, and a card known by its key alone (an edit sends no task): the same.
  assert.ok(codes(card(short)).includes("plan_not_progress"));
  assert.deepEqual(codes(card(short, { lead: "lead", size: "small" }, { task: undefined })), ["plan_not_progress"]);
  // Named as progress, or as relay with no progress: nothing to say.
  assert.deepEqual(card(short, { lead: "lead", progress: "plan", size: "small" }), []);
  assert.deepEqual(card(short, { lead: "lead", relay: "plan", size: "small" }), []);
  // A Plan inside a Group cannot fill a summary slot, so it is not offered.
  assert.deepEqual(adviseBriefSection(checkBriefSection({
    key: "yn-90", kind: "report", title: "Card", task: "YN-90",
    body: { root: "body", elements: {
      body: { type: "BriefBody", props: { summary: { lead: "lead", size: "small" } }, children: ["lead", "more"] },
      lead: markdown("Done."), more: { type: "Group", props: { title: "Steps" }, children: ["plan"] },
      plan: { type: "Plan", props: { steps: [{ id: "a", text: "Step", state: "done" }] } },
    } },
  })), []);
  // Not a Task's card: another key with no task, or a key unbound with task null.
  assert.deepEqual(card(short, { lead: "lead", size: "small" }, { key: "overview", task: undefined }), []);
  assert.deepEqual(card(short, { lead: "lead", size: "small" }, { task: null }), []);
});

test("a step of summary.progress over limits.advice.stepWidth is advised at the widest, once (YN-248 ②)", () => {
  const named = { lead: "lead", progress: "plan", size: "small" };
  assert.equal(A.stepWidth, 40);
  // Twenty Chinese characters are 40 wide: at the limit, no advice.
  assert.deepEqual(card(["一".repeat(20), "x".repeat(A.stepWidth)], named), []);
  const [one, ...rest] = card(["定位过时提示的来源", "一".repeat(21)], named);
  assert.deepEqual(rest, []);
  assert.equal(one.code, "long_step_name");
  assert.equal(one.path, "body.elements.plan.props.steps.1.text");
  assert.match(one.reason, /^Step "s2" of Plan "plan" is 42 wide \(a CJK character counts 2; advice starts above 40, about 20 Chinese characters\)\./);
  assert.match(one.reason, /five to a row, cut on a narrow screen \(the whole name on focus or tap\)/);
  const [most] = card(["x".repeat(41), "一".repeat(30), "y".repeat(50)], named);
  assert.equal(most.path, "body.elements.plan.props.steps.1.text");
  assert.match(most.reason, /^3 steps are over 40 wide; the widest, step "s2" of Plan "plan" is 60 wide/);
  // Only the Plan summary.progress names: a relay's steps and a Plan no slot names are not measured.
  assert.deepEqual(card(["一".repeat(30)], { lead: "lead", relay: "plan", size: "small" }), []);
  // A section that is not a Task's card is measured the same once it names progress.
  assert.deepEqual(codes(card(["一".repeat(30)], named, { key: "overview", task: undefined })), ["long_step_name"]);
});

test("the guide says how to name a card's Plan and its steps (YN-248 ②)", () => {
  const content = briefGuide("content");
  assert.match(content, /Name it in summary\.progress when the Task starts: it is the request's progress bar, one cell per step, five to a row/);
  assert.match(content, /name each step by its action and its object or outcome, in about 10-20 Chinese characters/);
  assert.match(BRIEF_TOOL_DESCRIPTIONS.brief_update, /A Task card names its Plan in summary\.progress from the start, each step its action and object in about 10-20 Chinese characters\./);
  assert.match(briefGuide("sections"), /asOf is when you checked the facts, never later than now \(more than 5 minutes ahead is refused, invalid_field\)/);
  assert.match(BRIEF_TOOL_DESCRIPTIONS.brief_update, /status \{asOf: when you checked, never later than now; validFor\}/);
  for (const [name, text] of Object.entries(BRIEF_TOOL_DESCRIPTIONS))
    assert.ok(text.length <= 2048, `${name}: ${text.length} UTF-16 units`);
});

test("a target twice is advised only within one block", () => {
  const twice = advise({ note: markdown("See below."), refs: refs("T-1", "T-2", "T-1") });
  assert.deepEqual(twice.map((one) => [one.code, one.path]), [["duplicate_ref", "body.elements.refs.props.items.2"]]);
  assert.match(twice[0].reason, /items 0 and 2 are both task T-1/);
  // Citing the same task near two conclusions is fine.
  assert.deepEqual(advise({ note: markdown("See below."), a: refs("T-1"), b: refs("T-1") }), []);
  const sources = { type: "Sources", props: { items: [{ id: "a", label: "Paper", href: "https://example.com/p" }, { id: "b", label: "Same", href: "https://example.com/p" }] } };
  assert.deepEqual(codes(advise({ note: markdown("See below."), sources })), ["duplicate_ref"]);
});

test("reference entries count each target once per block, so a duplicate is said once", () => {
  assert.deepEqual(advise({ note: markdown("See below."), a: refs(...tasks(1, 8)), b: refs(...tasks(9, A.refs - 8)) }), []);
  const many = advise({ note: markdown("See below."), a: refs(...tasks(1, 8)), b: refs(...tasks(9, A.refs - 7)) });
  assert.deepEqual(many.map((one) => [one.code, one.path]), [["many_refs", "body.elements.a.props.items"]]);
  assert.ok(many[0].reason.includes(String(A.refs + 1)));
  assert.match(many[0].reason, /reference entries, each target counted once per block/);
  // The same targets in two blocks count in each, and are no duplicate.
  const near = advise({ note: markdown("See below."), a: refs(...tasks(1, 8)), b: refs(...tasks(1, A.refs - 7)) });
  assert.deepEqual(codes(near), ["many_refs"]);
  // Thirteen items in one block, twelve targets: the duplicate only.
  assert.deepEqual(codes(advise({ note: markdown("See below."), a: refs(...tasks(1, A.refs), "T-1") })), ["duplicate_ref"]);
});

test("advice never changes the checked section", () => {
  const blocks = { long: markdown("x".repeat(A.markdownChars + 1)), runs: table };
  const checked = section(blocks);
  const before = structuredClone(checked);
  adviseBriefSection(checked);
  assert.deepEqual(checked, before);
});

test("the tools and the guide say what a check writes, what advice is and both problem limits", () => {
  assert.match(BRIEF_TOOL_DESCRIPTIONS.brief_update, /validateOnly:true pre-checks without writing\./);
  // T-175's hint and preference, for Home editors (a Project's leads, YN-2 S4) only; the preference grants nothing.
  assert.match(BRIEF_TOOL_DESCRIPTIONS.brief_get, /for a lead \(a Home editor\) homeHint, and homePreference once the user set one: .*granting nothing\}/);
  const sections = briefGuide("sections");
  assert.match(sections, /validateOnly:true pre-checks a brief_update: it runs the checks made before the write.* writes nothing: no requestId kept, no version or space reserved, and it is not your update\./);
  assert.match(sections, /valid, whether the pre-check passed, and checkedAll, only whether it ran all its steps\..*false means later steps did not run and the problems listed may not be all\./);
  // A passing pre-check is no promise: the write checks again and can refuse.
  assert.match(sections, /Checks made only on writing are outside it: sending the update checks version, Turn and permissions again .*can still be refused, e\.g\. with snapshot_limit/);
  assert.doesNotMatch(sections, /the same problems|ran to the end|checks everything again/);
  assert.match(briefGuide("errors"), new RegExp(`at most ${BRIEF_LIMITS.problems} for each section's format and at most ${BRIEF_LIMITS.callProblems} in all\\. moreProblems says how many more Core found past ${BRIEF_LIMITS.callProblems}`));
  const content = briefGuide("content");
  assert.match(content, new RegExp(`Advice: .*up to ${BRIEF_LIMITS.advice.items} advice .*not a score or a limit: nothing is cut, refused or rewritten`));
  assert.match(content, /Characters are Unicode code points\./);
  for (const code of Object.keys(BRIEF_ADVICE_CODES)) assert.match(content, new RegExp(`^- ${code}: `, "m"));
});

// YN-237 ③: a data file no chart reads is advised, by the block that shows it; one a chart reads, or a file that is no
// data, is not. A hint only: the section is accepted as it is.
test("data attached that no chart reads is advised; charted data or another file is not", () => {
  const files = [{ name: "runs.csv", path: "/w/runs.csv" }, { name: "shot.png", path: "/w/shot.png" }, { name: "cpu.json", path: "/w/cpu.json" }];
  const shown = { type: "Attachments", props: { items: [{ name: "runs.csv" }, { name: "shot.png" }] } };
  const chart = { type: "BarChart", props: { id: "cpu", title: "CPU", x: { label: "Run" }, y: { label: "CPU", unit: "%" },
    data: { attachment: "cpu.json", x: "run", series: [{ name: "CPU", column: "cpu" }] } } };
  const one = advise({ a: markdown("Two runs."), f: shown, c: chart }, { attachments: files });
  assert.deepEqual(one.filter((x) => x.code === "data_not_charted").map((x) => x.path), ["body.elements.f"], "runs.csv, by its block; cpu.json is charted");
  assert.match(one.find((x) => x.code === "data_not_charted").reason, /"runs\.csv" is data no chart in this section reads/);
  // Every data file charted: nothing said.
  const all = advise({ a: markdown("CPU per run."), c: chart }, { attachments: [files[2]] });
  assert.deepEqual(all.filter((x) => x.code === "data_not_charted"), []);
  assert.equal(BRIEF_ADVICE_CODES.data_not_charted.length > 0, true);
  assert.equal(BRIEF_ADVICE_CODES.ask_grows_after_reply.length > 0, true, "Core's advice on an ask is listed with the rest");
});
