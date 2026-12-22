// R-107 (YN-290): stage checks and decisions on a report, in the real page. Run through
// request-conversation-check.mjs --stage-checks, so the project page, Home, touch and the mocked API are the same as the
// conversation and R-105 card checks. Synthetic data only: request R-107 with one task, whose report is at version 5
// with two decisions on it (one asked on version 4), a second report waiting on a check, and an Ask of no request laid
// out as a report. At 1360, 390 and 320 px, in Chinese and English, light and dark:
//  - the request block draws each decision inside the report it rests on, its options' consequences and the
//    recommended one above Send; the check is its own state, apart from a decision and from accepting;
//  - a decision opens the version it rests on: the page says so, that reading is no reply, offers no Seen and Go answer
//    lands on the decision; nothing is sent;
//  - a decision of the task's on a lead's report under Other is drawn apart from it, in R-107's block: it says the
//    report's version now (asked on version 2, now 3) and opens it, the one it was asked on from its head (review
//    aaffb82d P3);
//  - Home's Needs you is one entry for R-107, its marks counted, the first item whole and the rest folded;
//  - nothing is wider than the page.
import assert from "node:assert/strict";

export const stageRuns = [1360, 390, 320].flatMap((width) =>
  ["zh-Hans", "en"].flatMap((language) => ["light", "dark"].map((theme) => ({
    name: `r107-${language === "en" ? "en" : "zh"}-${width}-${theme}`, language, theme, phone: width < 400,
    viewport: { width, height: width === 320 ? 720 : 900 },
  }))));

const REPORT = "yn-290/local";
const PICK = "yn-290/local-pick";
const FOLD = "yn-290/local-fold";
const RAIL = "yn-290/rail";
const WEEKLY = "weekly-fold";
const PLAN = "paging-plan";
const SIZE = "yn-290/page-size";

/** The executor answering for YN-290 (synthetic), added once to the fixture's Agents. */
export function stageAgents(agents, base) {
  if (!agents.some((a) => a.id === "e290"))
    agents.push({ ...base, id: "e290", name: "YN-290 · Build", kind: "executor", status: "working",
      executor: { state: "running", task: { id: "YN-290", title: "Stage checks", shortName: "Stage checks" } } });
}

export function addStageCases(data, { section, request, node, desk, bind, who, ownerOf, at }) {
  const by = ownerOf("e290");
  // Core binds every section the task's executor writes to its task (cards.rs `binding`), so each is the task's here too.
  const task = () => bind("YN-290", "Stage checks", "e290");
  const card = section("yn-290", "status", "Stage checks", 3, by, "Report 5 is up: two decisions wait, the sidebar needs your check.", {
    status: { asOf: at(3), validFor: 3600, stale: false }, card: task() });
  // The report the decisions rest on: its conclusion, what it holds under and a figure, as its author named them.
  const report = section(REPORT, "report", "Local review of the request card", 6, by, "", { version: 5, card: task() });
  report.body = { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", conditions: "holds", visual: "gap", size: "wide" } }, ["lead", "holds", "gap", "notes"]),
    lead: node("Markdown", { text: "Layout B keeps the progress row on one line at 320 px; layout A wraps it." }),
    holds: node("Checklist", { items: [{ id: "w", text: "Checked at 1360, 390 and 320 px", done: true }, { id: "d", text: "Dark theme not re-shot after the last edit", done: false }] }),
    gap: node("Metrics", { items: [{ label: "Wrapped rows at 320 px", value: 0, previous: 3 }] }),
    notes: node("Markdown", { text: "Version 5 adds the dark screenshots; version 4 had the layouts only." }),
  } };
  const decision = (key, minutes, question, about, options, recommend, text) => section(key, "ask", question, minutes, by, text, {
    version: 1, card: task(), ask: { question, state: "open", reply: { options, freeText: true }, about, ...(recommend ? { recommend } : {}), round: 41 } });
  const pick = decision(PICK, 6, "Keep layout B?", { key: REPORT, version: 4, evidence: ["gap"] }, [
    { id: "keep", label: "Keep B, no PR yet", detail: "The request goes on; the next item starts from B." },
    { id: "tune", label: "Tune B further", detail: "One more round of screenshots before anything else." },
    { id: "ship", label: "Open one PR now", detail: "B goes to review as it is; later items wait for it." },
  ], "keep", "Version 4 compared the two layouts.");
  const fold = decision(FOLD, 5, "Progress popup: folded or open by default?", { key: REPORT, version: 5 }, [
    { id: "folded", label: "Folded", detail: "One line until tapped." },
    { id: "open", label: "Open", detail: "Every step shown; taller cards." },
  ], null, "Either works at every width.");
  // A second report of the same request, waiting on the user's check of version 1.
  const rail = section(RAIL, "report", "Sidebar request count", 4, by, "The sidebar counts open requests per project.", {
    version: 1, card: task(), check: {}, ask: { question: "Please check version 1 of this report.", state: "open", check: true,
      reply: { options: [{ id: "ok", label: "Looks fine" }], freeText: true }, round: 41 } });
  // An Ask of no request, written as a report: its summary named, so it has a report's face.
  const weekly = section(WEEKLY, "ask", "Weekly card: folded or open?", 20, ownerOf("l"), "", {
    version: 2, ask: { question: "Should the weekly card start folded?", state: "open", reply: { options: [
      { id: "fold", label: "Folded", detail: "Its title and conclusion only." }, { id: "open", label: "Open", detail: "The whole issue at once." }], freeText: true } } });
  weekly.body = { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead" } }, ["lead", "why"]),
    lead: node("Markdown", { text: "Folded keeps Home short; open saves a tap each Monday." }),
    why: node("Markdown", { text: "Asked once; the choice applies to every issue." }),
  } };
  // A lead's report under Other, at version 3, and a decision of the task's on it asked on version 2: drawn apart from it.
  const plan = section(PLAN, "report", "Paging plan", 12, ownerOf("l"), "Fifty rows fit one phone screen; twenty draw sooner.", { version: 3 });
  const size = decision(SIZE, 7, "Fifty rows per page?", { key: PLAN, version: 2, evidence: [] }, [
    { id: "fifty", label: "Fifty", detail: "One page on a phone." },
    { id: "twenty", label: "Twenty", detail: "A faster first draw." },
  ], null, "The plan's version 2 measured both.");
  data.sections.push(card, report, pick, fold, rail, weekly, plan, size);
  const cardOf = { sectionId: card.id, key: card.key, title: card.title, live: true, responsible: who("e290"), prs: { items: [] },
    task: { id: "YN-290", status: "doing", archived: false, progress: "Report 5 up; waiting on two decisions and a check.", progressAt: at(3), progressBy: desk, blocker: null } };
  data.requests.requests.unshift(request(107, 90, "Stage checks and decisions", [cardOf], {
    notes: [{ n: 1, note: "Routed to YN-290.", by: desk, at: at(89), replyTo: null }] }));
  const item = (key, mode, title, minutes, extra = {}) => ({ kind: "ask", projectId: "p-dev", agentId: "e290", agentName: "YN-290 · Build",
    sectionKey: key, title, since: at(minutes), mode, round: 41, request: 107, requestTitle: "Stage checks and decisions", ...extra });
  data.needsYou = [
    item(PICK, "decide", "Keep layout B?", 6, { version: 1, about: { key: REPORT, version: 4 } }),
    item(FOLD, "decide", "Progress popup: folded or open by default?", 5, { version: 1, about: { key: REPORT, version: 5 } }),
    item(RAIL, "check", "Sidebar request count", 4, { version: 1 }),
    { kind: "ask", projectId: "p-dev", agentId: "l", agentName: "Dev Lead", sectionKey: WEEKLY, title: "Weekly card: folded or open?",
      since: at(20), mode: "ask", version: 2, request: null },
  ];
  data.versions = { [`${report.id}/4`]: { ...report, version: 4, updatedAt: at(30), body: { ...report.body, elements: {
    ...report.body.elements, lead: node("Markdown", { text: "Version 4: layout B wraps once at 320 px; layout A three times." }) } } } };
}

/** Core's answer to a GET this module's data holds (an earlier version, read by the report's identity), or null. */
export function stageRoute(path, data) {
  const kept = path.match(/^\/api\/projects\/p-dev\/brief\/refreshes\/(\d+)\/versions\/(\d+)$/);
  if (kept) return data.versions?.[`${kept[1]}/${kept[2]}`] ?? null;
  return null;
}

export async function checkStages({ run, page, block, tap, shot, result, pass, writes }) {
  const zh = run.language === "zh-Hans";
  const w = (en, cn) => (zh ? cn : en);
  const text = (locator) => locator.evaluate((el) => el.textContent.replace(/\s+/g, " ").trim());
  const wider = (scope) => scope.evaluate((root) => {
    const view = document.querySelector(".home-view").getBoundingClientRect();
    return [root, ...root.querySelectorAll("*")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > view.right + 1 || r.left < view.left - 1); })
      .map((el) => el.className || el.tagName).slice(0, 10);
  });
  const written = () => writes().filter((x) => /\/(reply|seen|defer)/.test(x.path)).map((x) => `${x.method} ${x.path}`);

  // ---- The request block: decisions inside the report they rest on, the check its own state ----
  const r107 = block(107);
  await r107.waitFor({ timeout: 10_000 });
  await r107.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  const decision = page.locator(`.home-decision[data-section-key="${PICK}"]`).first();
  await decision.waitFor({ timeout: 10_000 });
  const report = decision.locator(`xpath=ancestor::*[@data-section-key="${REPORT}"][1]`);
  assert.equal(await report.count(), 1, "the decision is drawn inside its report's card");
  assert.match(await text(report.locator(".home-question, .home-section-body").first()), /Layout B|Keep layout B/);
  const head = await text(decision.locator(".home-decision-head"));
  assert.match(head, zh ? /需要决定.*第 4 版/ : /Decide.*version 4/, head);
  assert.ok(await decision.locator(".home-ask-recommend").count() >= 1, "the recommended option is marked");
  assert.match(await text(decision), /The request goes on; the next item starts from B\./, "each option says what follows");
  assert.equal(await report.locator(":scope > header .home-seen").count(), 0, "no Seen while decisions on it wait");
  assert.deepEqual(await wider(r107), [], "nothing in R-107's block is wider than the page");
  await shot("block", r107);
  pass("R-107's block draws both decisions inside the report they rest on, the consequences and the recommendation above Send");

  // The check is the block's next item: its line names the report and says Check, not Decide; it opens to the card.
  const more = r107.locator('.request-look [data-step="check"]');
  assert.equal(await more.count(), 1, "the check's line in the first look");
  assert.equal(await text(more), w("Check", "去检查"));
  assert.match(await text(more.locator("xpath=ancestor::*[contains(@class,'request-look-line')][1]")), /Sidebar request count/);
  await tap(more);
  const check = page.locator(`[data-section-key="${RAIL}"]`).first();
  await check.waitFor({ timeout: 10_000 });
  await check.evaluate((el) => el.scrollIntoView({ block: "center" }));
  assert.match(await text(check), zh ? /请检查/ : /Check/);
  assert.match(await text(check), zh ? /没问题/ : /Looks fine/);
  await shot("check", check);
  pass("the sidebar report waits on a check, its own mark and fixed replies, apart from the decisions");

  // ---- The version a decision rests on, read only; Go answer back to the decision ----
  const opener = decision.locator(".home-decision-open");
  assert.equal(await text(opener), w("Open version 4", "打开第 4 版"));
  await tap(opener);
  const page4 = page.locator(".home-report");
  await page4.waitFor({ timeout: 10_000 });
  await page4.locator(".report-lead").filter({ hasText: "Version 4" }).waitFor({ timeout: 10_000 });
  const notices = await page4.locator(".report-notice p").evaluateAll((all) => all.map((p) => p.textContent.trim()));
  assert.ok(notices.some((n) => n.includes(w("the one your decision rests on", "即你的决定所依据的一版"))), notices.join(" | "));
  assert.ok(notices.some((n) => n.includes(w("Reading it is not a reply.", "读过不算答复。"))), notices.join(" | "));
  assert.equal(await page4.locator(".home-seen").count(), 0, "no Seen on the page while decisions wait");
  await shot("version-4");
  const answer = page4.getByRole("button", { name: w("Go answer", "去回答") });
  await tap(answer);
  await page4.waitFor({ state: "detached", timeout: 10_000 });
  await page.waitForFunction((key) => document.activeElement?.getAttribute("data-section-key") === key, PICK, { timeout: 10_000 });
  assert.deepEqual(written(), [], "reading a version and Go answer send nothing");
  pass("Open version 4 reads that version by the report's identity, says reading is no reply, and Go answer lands on the decision");

  // ---- A decision apart from its report (review aaffb82d P3): the report's version now said, and opened from there ----
  // In R-107's cards, which the block folds: unfolded as a reader would.
  const unfold = r107.locator('.request-block-more[data-view="cards"][aria-expanded="false"]');
  if (await unfold.count()) await tap(unfold.first());
  const apart = page.locator(`[data-section-key="${SIZE}"]:visible`).first();
  await apart.waitFor({ timeout: 10_000 });
  assert.equal(await apart.locator(`xpath=ancestor::*[@data-section-key="${PLAN}"]`).count(), 0, "apart from its report");
  await apart.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(200);
  const now = apart.locator(".home-ask-apart");
  const said = await text(now);
  assert.match(said, zh ? /这个决定按报告第 2 版提出，报告现为第 3 版。按第 3 版发送之前不会发出任何内容。/
    : /Asked on version 2 of the report, which is now version 3\. Nothing goes until you send for version 3\./, said);
  assert.equal(await text(now.locator(".talk-link")), w("Open version 3", "打开第 3 版"));
  assert.ok(await apart.locator("button").filter({ hasText: w("Open version 2", "打开第 2 版") }).count() >= 1, "the version it was asked on");
  assert.deepEqual(await wider(apart), [], "nothing in the decision is wider than the page");
  await shot("apart", apart);
  result.facts.apart = said.slice(0, 160);
  assert.deepEqual(written(), [], "nothing was sent");
  pass("a decision apart from its report says it was asked on version 2, the report is now version 3, and opens either");

  // ---- The standalone Ask, as a report ----
  const weekly = page.locator(`[data-section-key="${WEEKLY}"]`).first();
  if (await weekly.count()) {
    await weekly.evaluate((el) => el.scrollIntoView({ block: "center" }));
    assert.ok(await weekly.locator(".home-report-open").count() >= 1, "an Ask written as a report opens as one");
    await shot("standalone", weekly);
    pass("the Ask of no request, written as a report, has Open report and Copy");
  }

  // ---- Home's Needs you: one entry for R-107 ----
  await page.goto(page.url().replace(/#.*$/, "#/home?w=ws-273"));
  const needs = page.locator("#home-current-needs");
  await needs.waitFor({ timeout: 10_000 });
  const group = needs.locator(".home-needs-group");
  await group.first().waitFor({ timeout: 10_000 });
  assert.equal(await group.count(), 1, "one entry for the request");
  const groupText = await text(group);
  assert.match(groupText, /Stage checks and decisions/);
  assert.match(groupText, zh ? /需要决定.*2/ : /Decide.*2/, groupText);
  assert.match(groupText, zh ? /请检查.*1/ : /Check.*1/, groupText);
  assert.ok(await group.locator(".home-needs-more").count() >= 1, "the rest of the request folded");
  assert.deepEqual(await wider(needs), [], "nothing in Needs you is wider than the page");
  result.facts.needsYou = groupText.slice(0, 160);
  await shot("needs-you", needs);
  pass("Needs you: R-107 is one entry, its decisions and check counted, the first whole and the rest folded");
  assert.deepEqual(written(), [], "nothing was sent");
}
