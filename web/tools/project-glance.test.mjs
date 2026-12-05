// Each project at a glance on the whole of Home (YN-86 §2.1, §8 S1b): from
// the same read, its Needs you and new counts are the ones a project's panel
// on Home counted before it gave way to the glance (HomePanel: Core's Needs you
// for the project, and projectUnseen), and its facts are Core's. What it puts
// first follows the project's state (R-54, YN-239 design 10 "按状态选重点").
import test from "node:test";
import assert from "node:assert/strict";
import { GLANCE_DAY_MS, projectGlance } from "../src/home/project-glance.ts";
import { projectUnseen } from "../src/home/unseen.ts";

const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const lead = { agentId: "lead", name: "Dev Lead", state: "active" };
const exec = { agentId: "exec", name: "YN-90 · Design", state: "active" };
const markdown = (text) => ({
  root: "body",
  elements: { body: { type: "BriefBody", props: {}, children: ["text"] }, text: { type: "Markdown", props: { text } } },
});
const section = (key, kind, extra = {}) => ({
  key,
  kind,
  title: `About ${key}`,
  version: 2,
  owner: lead,
  updatedAt: at(30),
  updatedTurnId: "t1",
  body: markdown(`${key} says this.`),
  attachments: [],
  refs: {},
  seen: null,
  history: false,
  ...extra,
});
const ask = (key, state = "open", extra = {}) =>
  section(key, "ask", {
    owner: exec,
    ask: { question: `${key}?`, state, reply: { freeText: true }, ...(state === "replied" ? { repliedAt: at(20), replyText: "yes" } : {}) },
    ...extra,
  });
const status = (key, minutes, extra = {}) =>
  section(key, "status", { updatedAt: at(minutes), status: { asOf: at(minutes), validFor: 86_400, stale: false }, ...extra });
const panel = (id, sections, extra = {}) => ({
  project: { id, name: id.toUpperCase() },
  contentEditors: { version: 1, editorAgentIds: ["lead"] },
  agents: { working: 0, idle: 0, waiting: 0, error: 0, offline: 0, total: 0 },
  errors: [],
  pending: [],
  jobs: [],
  brief: { version: 3, sections, history: [] },
  unseen: 0,
  missing: [],
  ...extra,
});
const need = (kind, projectId, extra = {}) => ({ kind, projectId, agentId: "exec", agentName: "YN-90 · Design", title: kind, since: at(5), ...extra });

// HomePanel's own counts, as it computed them from the same read before S1b (its header's chips).
const panelCounts = (p, needsYou) => ({
  needs: needsYou.filter((item) => item.projectId === p.project.id).length,
  unseen: projectUnseen(p),
});

test("a glance counts what a project's panel counted from the same read: Core's Needs you for it, and its new cards (§8 S1b)", () => {
  const app = panel("app", [
    ask("ship"),
    // Answered at this version and not changed since: not new to the user, though Core counts it.
    ask("plan", "replied", { updatedAt: at(40) }),
    status("dev", 10),
    section("eval", "report", { updatedAt: at(3) }),
    section("old", "report", { seen: { version: 2, at: at(50) } }),
  ], { unseen: 4, pending: [{ id: "r1", agentId: "exec", agentName: "YN-90", method: "item/commandExecution/requestApproval", params: {}, createdAt: at(4) }] });
  const docs = panel("docs", [section("guide", "report", { seen: { version: 2, at: at(60) } })]);
  const needsYou = [
    need("ask", "app", { sectionKey: "ship" }),
    // Core lists an approval in Needs you itself: counted once, not again from the panel's pending.
    need("approval", "app", { requestId: "r1" }),
    need("executor", "app", { state: "delivering", taskId: "YN-90" }),
    need("question", "app", { turnId: "t", itemId: "i" }),
    need("ask", "docs", { sectionKey: "elsewhere" }),
    need("approval", null, { requestId: "r2" }),
  ];
  for (const p of [app, docs]) {
    const glance = projectGlance(p, needsYou, []);
    assert.deepEqual({ needs: glance.needs, unseen: glance.unseen }, panelCounts(p, needsYou), p.project.id);
  }
  assert.deepEqual(panelCounts(app, needsYou), { needs: 4, unseen: 3 }, "the read's own numbers");
  assert.deepEqual(panelCounts(docs, needsYou), { needs: 1, unseen: 0 });
  // Never below zero, as the panel never showed.
  assert.equal(projectGlance(panel("x", [ask("a", "replied"), ask("b", "replied")], { unseen: 1 }), [], []).unseen, 0);
});

const job = (id, status, extra = {}) => ({ id, name: `job ${id}`, status, agentId: "exec", agentName: "YN-90 · Design", ...extra });
const executor = (state, task, name = `${task} · Design`) => ({ name, executor: { state, task: { id: task, title: `Title of ${task}`, shortName: null } } });
const card = (task, kind, minutes, extra = {}) =>
  section(task.toLowerCase(), kind, { owner: exec, updatedAt: at(minutes), card: { task: { id: task, title: task, status: "doing", archived: false }, responsible: null }, ...extra });

test("what needs the user comes first: this project's items of Core's Needs you, in Core's order, even with work going on", () => {
  const p = panel("app", [status("dev", 10)], { jobs: [job("j1", "running")] });
  const needsYou = [
    need("approval", "app", { requestId: "r1", title: "Run tests" }),
    need("ask", "docs", { sectionKey: "x" }),
    need("ask", "app", { sectionKey: "ship", title: "Ship today?" }),
    // A request waiting for the user to accept it, as #1148 (YN-241) adds it to Core's Needs you: listed the same way.
    need("request", "app", { n: 7, projectName: "APP", title: "Export page", result: { kind: "note", text: "Done." }, deliveredAt: at(3) }),
  ];
  const glance = projectGlance(p, needsYou, [executor("running", "YN-90")]);
  assert.equal(glance.focus.kind, "needs");
  assert.deepEqual(glance.focus.items.map((item) => item.title), ["Run tests", "Ship today?", "Export page"]);
  assert.equal(glance.needs, glance.focus.items.length, "the same count as its chip");
  assert.deepEqual([glance.facts.running, glance.facts.jobs], [1, 1], "its work is still counted");
});

test("work going on: the card of the task it is for says what it is, with its expected time and the newest unread report", () => {
  const sections = [
    status("dev", 30, { body: markdown("Round 38 runs two experiments. Each takes a night.") }),
    card("YN-90", "status", 5, { body: markdown("**Cross-sport re-check started**, ping-pong first."), time: { eta: new Date(Date.now() + 3_600_000).toISOString() } }),
    // A sub-topic of the same card, newer: the card at the task's own key says it.
    section("yn-90/notes", "report", { owner: exec, updatedAt: at(2), card: { task: { id: "YN-90", title: "YN-90", status: "doing", archived: false }, responsible: null } }),
    card("YN-91", "status", 1),
    section("eval", "report", { updatedAt: at(3), body: markdown("Spike memory beats GRU. Details follow.") }),
    section("seen", "report", { updatedAt: at(1), seen: { version: 2, at: at(1) } }),
  ];
  const p = panel("app", sections, { jobs: [job("j2", "queued", { taskRef: "YN-91" }), job("j1", "running", { agentName: null })] });
  const glance = projectGlance(p, [], [executor("queued", "YN-91"), executor("running", "YN-90"), executor("archived", "YN-92")]);
  const { focus } = glance;
  assert.equal(focus.kind, "working");
  // Running work before queued work: YN-90's card, at its own key.
  assert.equal(focus.basis.key, "yn-90");
  assert.equal(focus.headline, "Cross-sport re-check started");
  // Said by that card, which is its source: the glance shows it once.
  assert.equal(focus.source, focus.basis);
  assert.equal(focus.eta, sections[1].time.eta);
  // The newest unread report of the last day that is not the basis; a read one is not new.
  assert.equal(focus.result.key, "yn-90/notes");
  // Running before queued, executors before Jobs.
  assert.deepEqual(focus.work, [
    { kind: "executor", name: "YN-90 · Design", task: "YN-90 · Title of YN-90", taskId: "YN-90", running: true },
    { kind: "job", name: "job j1", agent: null, taskId: null, running: true },
    { kind: "executor", name: "YN-91 · Design", task: "YN-91 · Title of YN-91", taskId: "YN-91", running: false },
    { kind: "job", name: "job j2", agent: "YN-90 · Design", taskId: "YN-91", running: false },
  ]);
  assert.deepEqual(glance.facts, { running: 1, queued: 1, jobs: 1, jobsWaiting: 1, errors: 0 });
  // A time already passed is not expected any more.
  sections[1].time = { eta: at(5) };
  assert.equal(projectGlance(p, [], [executor("running", "YN-90")]).focus.eta, null);
  // Only a Job, for a task with a card: that card. A Job for no task: the project's own status is its basis, never its
  // headline: the Job says what runs.
  assert.equal(projectGlance(p, [], []).focus.basis.key, "yn-91");
  const lone = panel("app", [status("dev", 30, { body: markdown("Round 38 runs two experiments. Each takes a night.") })], { jobs: [job("j1", "running")] });
  assert.deepEqual([projectGlance(lone, [], []).focus.basis.key, projectGlance(lone, [], []).focus.headline], ["dev", "job j1"]);
  assert.equal(projectGlance(lone, [], []).focus.source, null, "the Job, not a card, says what runs");
  // No card at all: the task an executor runs, else a Job with the task it is for.
  const bare = panel("app", []);
  assert.equal(projectGlance(bare, [], [executor("starting", "YN-7")]).focus.headline, "YN-7 · Title of YN-7");
  assert.equal(projectGlance(panel("app", [], { jobs: [job("j", "paused", { taskRef: "YN-8" })] }), [], []).focus.headline, "YN-8 · job j");
});

test("the original screenshot's conflict: nothing in Needs you, a Job running, the project's status still saying it waits for you", () => {
  const waiting = status("dev", 300, {
    status: { asOf: at(300), validFor: 14_400, stale: true },
    body: markdown("Two questions wait for your decision. The re-check waits for them."),
    time: { eta: new Date(Date.now() + 3_600_000).toISOString() },
  });
  const p = panel("app", [waiting, section("tt-7", "report", { updatedAt: at(40), body: markdown("Output only above 0.46. Details follow.") })], {
    jobs: [job("j1", "running", { taskRef: "YN-7" }), job("j2", "queued", { taskRef: "YN-7" })],
  });
  const glance = projectGlance(p, [], [executor("running", "YN-7")]);
  const { focus } = glance;
  assert.equal(focus.kind, "working", "Core's Needs you is empty: nothing waits");
  // What runs says what goes on; the old status is only its basis, with its own date, and gives no expected time.
  assert.equal(focus.headline, "YN-7 · Title of YN-7");
  assert.equal(focus.eta, null);
  assert.equal(focus.source, null);
  assert.equal(focus.basis.key, "dev");
  assert.equal(focus.result.key, "tt-7");
  assert.deepEqual([glance.facts.running, glance.facts.jobs, glance.facts.jobsWaiting], [1, 1, 1]);
  // The task's own card out of date too: still its basis, still not what the work is.
  const old = card("YN-7", "status", 300, { status: { asOf: at(300), validFor: 3600, stale: true }, body: markdown("Waiting for your answer."), time: { eta: new Date(Date.now() + 3_600_000).toISOString() } });
  const withCard = projectGlance({ ...p, brief: { ...p.brief, sections: [...p.brief.sections, old] } }, [], [executor("running", "YN-7")]).focus;
  assert.deepEqual([withCard.basis.key, withCard.headline, withCard.source, withCard.eta], ["yn-7", "YN-7 · Title of YN-7", null, null]);
  // Once nothing runs and its report is read, the old status is the project's word, out of date and said so (stale:
  // dated on the glance).
  const read = p.brief.sections.map((s) => (s.kind === "report" ? { ...s, seen: { version: 2, at: at(1) } } : s));
  const settled = projectGlance({ ...p, jobs: [], brief: { ...p.brief, sections: read } }, [], []).focus;
  assert.deepEqual([settled.kind, settled.line.section.key, settled.line.stale], ["updated", "dev", true]);
});

test("with nothing waiting or at work: the unread reports of the last day, newest first; else the cards changed in it", () => {
  const sections = [
    status("dev", 60, { body: markdown("Release 4 is out. Next is 5.") }),
    section("a", "report", { updatedAt: at(120) }),
    section("b", "report", { updatedAt: at(20) }),
    section("old", "report", { updatedAt: new Date(Date.now() - GLANCE_DAY_MS - 60_000).toISOString() }),
    section("read", "report", { updatedAt: at(5), seen: { version: 2, at: at(4) } }),
  ];
  const reports = projectGlance(panel("app", sections), [], []).focus;
  assert.equal(reports.kind, "reports");
  assert.deepEqual(reports.reports.map((s) => s.key), ["b", "a"]);
  // Every report read: what changed in the last day, after what the project says now.
  const read = sections.map((s) => (s.kind === "report" ? { ...s, seen: { version: 2, at: at(1) } } : s));
  const updated = projectGlance(panel("app", read), [], []).focus;
  assert.equal(updated.kind, "updated");
  assert.deepEqual([updated.line.section.key, updated.line.text], ["dev", "Release 4 is out."]);
  assert.deepEqual(updated.changed.map((s) => s.key), ["read", "b", "dev", "a"]);
});

test("a settled project says what it said last, dated by its facts: its lead's status, stale or not, else its newest report, else its newest card", () => {
  const long = (days) => new Date(Date.now() - days * GLANCE_DAY_MS).toISOString();
  const said = status("dev", 0, { updatedAt: long(7), status: { asOf: long(8), validFor: 3600, stale: true }, body: markdown("The workspace runs core.40. Install core.41 next.") });
  const sections = [
    said,
    // A task's card and a member's status are not the project's own word.
    card("YN-9", "status", 0, { updatedAt: long(2), owner: lead }),
    status("member", 0, { updatedAt: long(3), owner: exec }),
    section("r", "report", { updatedAt: long(5), body: markdown("Three layers repeat across four families. Shuffled residuals vary.") }),
  ];
  const settled = projectGlance(panel("app", sections), [], []).focus;
  assert.equal(settled.kind, "settled");
  assert.deepEqual([settled.line.section.key, settled.line.text, settled.line.at], ["dev", "The workspace runs core.40.", said.status.asOf]);
  const report = projectGlance(panel("app", sections.slice(1)), [], []).focus.line;
  assert.deepEqual([report.section.key, report.text, report.at], ["r", "Three layers repeat across four families.", sections[3].updatedAt]);
  const askOnly = projectGlance(panel("app", [ask("plan", "resolved", { updatedAt: long(4) })]), [], []).focus.line;
  assert.deepEqual([askOnly.section.key, askOnly.text], ["plan", "plan says this."]);
  assert.equal(projectGlance(panel("empty", []), [], []).focus.line, null, "no card: nothing made up");
  // A seen report kept in History is no card of the project's now.
  assert.equal(projectGlance(panel("gone", [section("h", "report", { history: true, updatedAt: long(9) })]), [], []).focus.line, null);
});

test("one project in its place from waiting to running to settled: only what its glance puts first changes", () => {
  const sections = [status("dev", 0, { updatedAt: new Date(Date.now() - 3 * GLANCE_DAY_MS).toISOString() })];
  const p = panel("app", sections);
  const asked = [need("ask", "app", { sectionKey: "route", title: "Which route?" })];
  assert.equal(projectGlance(p, asked, []).focus.kind, "needs");
  const running = { ...p, jobs: [job("j1", "running")] };
  assert.equal(projectGlance(running, [], [executor("running", "YN-90")]).focus.kind, "working");
  assert.equal(projectGlance(p, [], [executor("archived", "YN-90")]).focus.kind, "settled", "an executor done with its work is not at work");
});

test("an Agent's error is always counted on the glance, whatever it puts first (PR 915 R1)", () => {
  const crashed = { errors: [{ agentId: "a", agentName: "Mori", message: "exited", at: at(1) }] };
  const read = section("guide", "report", { seen: { version: 2, at: at(60) }, updatedAt: at(3 * 24 * 60) });
  const glance = projectGlance(panel("docs", [read], crashed), [], []);
  assert.deepEqual([glance.focus.kind, glance.facts.errors], ["settled", 1]);
});
