// R-112 M9 and M7 where the user gives a task to a new executor: the dispatch form may designate one routing
// candidate for this dispatch only (default: none, routing's order, the payload as before), says what each mode leads
// to, and shows no designation where one can't be sent (routing off or unread, a fixed template, no enabled
// candidate). The chosen template's line says what Core holds and what is only told. The task then says what became of
// a designation. The real CollaborationBoard, with Core answered here from fixtures: no Core, routing, key or account.
import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "dispatch-designation-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {CollaborationBoard} from ${JSON.stringify(path.join(root, "src/CollaborationBoard.tsx"))};
import {DesignationField} from ${JSON.stringify(path.join(root, "src/DispatchDesignation.tsx"))};
const root=createRoot(document.getElementById('root'));
window.renderBoard=(props)=>root.render(<CollaborationBoard {...props}/>);
// Two fields in one form, each with its own value, as two dispatch forms open on one page would be.
function Pair({policy}){
  const [a,setA]=React.useState(null);
  const [b,setB]=React.useState(null);
  return <form>{[['a',a,setA],['b',b,setB]].map(([key,value,set])=>(
    <div key={key} data-pair={key} data-value={value?value.candidateId+':'+value.mode:''}>
      <DesignationField policy={policy} template={null} generalLabel="Executor" value={value} onChange={set}/>
    </div>))}</form>;
}
window.renderPair=(props)=>root.render(<Pair {...props}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "DispatchDesignation", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 35) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(read, description) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(10);
  }
  assert.fail(`Timed out waiting for ${description}`);
}
const user = { kind: "user", id: "user", name: "You" };
const agents = [{
  id: "dev-1", name: "Dev 1", harness: "codex", color: "sage", status: "idle", cwd: "/work", goal: "", model: "",
  createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z", unreadCount: 0, pendingCount: 0, lastSeq: 0, reviewedSeq: 0,
}];
const task = (patch = {}) => ({
  id: "YN-9", title: "Export settings", description: "Export the settings as one file.", status: "todo",
  assigneeAgentId: null, assignee: null, progress: "", blocker: "", result: null, version: 1, projectId: "p-app",
  createdBy: user, updatedBy: user, createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z", ...patch,
});

// Synthetic routing candidates: one by login that takes strong work only, one that takes both, one switched off.
const candidate = (id, harness, model, extra = {}) => ({
  id, enabled: true, harness, model, credential: { kind: "login" }, conditions: [], unknown: "skip", ...extra,
});
const candidates = [
  candidate("c-opus", "claude", "opus", { tiers: ["strong"] }),
  candidate("c-codex", "codex", "gpt-5.5"),
  candidate("c-off", "opencode", "zai/glm-5", { enabled: false }),
];
const policy = (patch = {}) => ({ version: 7, policy: { enabled: true, candidates, whenNone: "wait", ...patch }, limits: { candidates: 8 } });
const levels = [
  { level: "read-only", label: "Read only", labelZh: "只读", codex: { permissionPreset: "read-only" }, claude: { permissionMode: "plan" }, opencode: null },
  { level: "ask", label: "Ask you first", labelZh: "先问你", codex: { permissionPreset: "ask" }, claude: { permissionMode: "default" }, opencode: null },
  { level: "auto", label: "Auto-approve", labelZh: "自动审批", codex: { permissionPreset: "auto" }, claude: { permissionMode: "auto" }, opencode: null },
];
const templates = [
  { id: "builder", label: "Builder", tier: "fast", deliveryMode: "pr", whenToChoose: "Building what was decided." },
  { id: "fixed", label: "Fixed reviewer", harness: "claude", routing: "fixed", deliveryMode: "none" },
  { id: "survey", label: "只读调查", whenToChoose: "只读调查代码，不改仓库。", permissionLevel: "auto", deliveryMode: "none" },
  { id: "reader", label: "Reader", permissionLevel: "read-only", deliveryMode: "none" },
];
const templatesView = {
  workspace: { version: 1, templates: [] }, available: templates.map((template) => ({ template, source: "workspace" })),
  defaultNamePattern: "{task} · {label}", limits: { templates: 50, instructionsBytes: 8192, maxConcurrent: 64 },
  opencodeEnabled: false, general: { label: "Executor", harness: "codex", harnessSource: "builtin" }, levels,
};

/** `answers.policy`: the routing policy's answer (a function may throw, as an unreadable one). */
function mount({ current = task(), routing = () => policy(), language } = {}) {
  const calls = [];
  const errors = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: console,
  });
  const { window } = dom;
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const state = { current };
  window.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const operation = String(url).split("/").at(-1);
    calls.push({ url: String(url), operation, body, method: init.method || "GET" });
    let data;
    if (operation === "task_list") data = { tasks: [state.current], hasMore: false };
    else if (operation === "task_get") data = { task: state.current, activities: [], executions: [], hasMore: false };
    else if (operation.startsWith("executor-templates")) data = templatesView;
    else if (operation === "policy") data = await routing();
    else if (operation === "task_dispatch") {
      state.current = { ...state.current, version: state.current.version + 1 };
      data = { task: state.current, agentId: "executor-1" };
    } else if (operation.startsWith("pr-operations")) data = { operations: [], repositories: [], hasMore: false, nextBefore: null };
    else if (operation.startsWith("pr-reviews")) data = { reviews: [], hasMore: false };
    else data = {};
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  window.eval(bundle);
  window.renderBoard({ open: true, onOpenChange() {}, agents, initialAgentId: "dev-1", onOpenAgent() {} });
  return { window, document: window.document, calls, errors, state, close: () => window.close() };
}
const button = (page, text) => [...page.document.querySelectorAll("button")].find((node) => node.textContent.trim() === text);
const labelled = (page, label) => [...page.document.querySelectorAll("label")]
  .find((node) => node.querySelector("span")?.textContent.trim() === label)?.querySelector("select");
async function choose(page, element, value) {
  assert.ok(element, `a select for ${value}`);
  Object.getOwnPropertyDescriptor(page.window.HTMLSelectElement.prototype, "value").set.call(element, value);
  element.dispatchEvent(new page.window.Event("change", { bubbles: true }));
  await tick();
}
const madeAs = (page) => [...page.document.querySelectorAll(".collab-inset select")]
  .find((select) => [...select.options].some((option) => option.value === "builder"));
/** Opens the task, then the dispatch form's new-executor choice, and waits for its templates and routing. */
async function openNewExecutor(page) {
  (await waitFor(() => page.document.querySelector(".collab-task-card"), "task card")).click();
  await tick();
  button(page, "Give to agent").click();
  await tick();
  page.document.querySelectorAll(".collab-dispatch-from input")[1].click();
  await waitFor(() => madeAs(page) && !madeAs(page).disabled, "templates read");
  await waitFor(() => page.calls.some((call) => call.operation === "policy"), "routing read");
  await tick();
}
const designationSelect = (page) => page.document.querySelector(".collab-designation select");
const lastDispatch = (page) => page.calls.filter((call) => call.operation === "task_dispatch").at(-1);

test("a dispatch designates nothing unless the user chooses a model; with none, its executor is sent as before", async () => {
  const page = mount();
  try {
    await openNewExecutor(page);
    const select = await waitFor(() => designationSelect(page), "the designation select");
    assert.equal(select.value, "", "routing's order unless a model is chosen");
    assert.deepEqual([...select.options].map((option) => option.textContent),
      ["Automatic: routing's order", "Claude Code · opus", "Codex · gpt-5.5"],
      "routing's order first, then each enabled candidate; a switched-off one isn't offered");
    assert.equal(page.document.querySelector(".collab-designation-modes"), null, "no modes until a model is chosen");
    // A general executor follows routing; its payload stays {} with nothing chosen.
    assert.match(page.document.querySelector(".collab-template-facts-line").textContent, /^Follows routing$/);
    button(page, "Create and send").click();
    await waitFor(() => lastDispatch(page), "the dispatch");
    assert.deepEqual(lastDispatch(page).body.executor, {}, "a general executor names no template and no designation");

    await waitFor(() => !page.document.querySelector(".collab-dispatch-from"), "form closed");
    button(page, "Give to agent").click();
    await tick();
    page.document.querySelectorAll(".collab-dispatch-from input")[1].click();
    await waitFor(() => madeAs(page) && !madeAs(page).disabled, "templates read again");
    await choose(page, madeAs(page), "builder");
    await waitFor(() => designationSelect(page), "the select for a routed template");
    button(page, "Create and send").click();
    await waitFor(() => page.calls.filter((call) => call.operation === "task_dispatch").length === 2, "second dispatch");
    assert.deepEqual(lastDispatch(page).body.executor, { templateId: "builder" }, "a template's payload as before");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a chosen model goes with this dispatch only, preferred unless required is chosen, each saying what it leads to", async () => {
  const page = mount();
  try {
    await openNewExecutor(page);
    await choose(page, madeAs(page), "builder");
    await choose(page, await waitFor(() => designationSelect(page), "designation select"), "c-codex");
    const modes = [...page.document.querySelectorAll(".collab-designation-modes input[type=radio]")];
    assert.deepEqual(modes.map((input) => [input.value, input.checked]), [["preferred", true], ["required", false]], "preferred by default");
    assert.ok(modes[0].name && modes[0].name === modes[1].name, "its two modes are one radio group");
    const box = page.document.querySelector(".collab-designation").textContent;
    assert.match(box, /If this model is unavailable/);
    assert.match(box, /Preferred: if unavailable, choose automatically/);
    // Where it went is on the task only through routing (Core's route): one made without it has no route to say so.
    assert.match(box, /routing chooses as it would without one\. Where routing chooses another, the task names it and why; an executor made without routing in the end keeps the designation only in its dispatch materials\./);
    assert.doesNotMatch(box, /The task shows where the executor went/);
    assert.match(box, /Required: if unavailable, stop the dispatch/);
    assert.match(box, /nothing is dispatched and you're told why/);
    assert.match(box, /Core rebuilds it once, then blocks the task/);
    assert.match(box, /For this dispatch only: routing's order and every other dispatch stay as they are\./);
    assert.equal(page.document.querySelector(".collab-designation-warning"), null, "a candidate taking both kinds takes fast work");
    modes[1].click();
    await tick();
    assert.equal(page.document.querySelector(".collab-designation-mode[data-mode=required] input").checked, true);
    assert.deepEqual(page.calls.filter((call) => call.method === "POST" && call.operation === "task_dispatch"), [], "choosing sends nothing");
    button(page, "Create and send").click();
    await waitFor(() => lastDispatch(page), "the dispatch");
    assert.deepEqual(lastDispatch(page).body.executor,
      { templateId: "builder", designation: { candidateId: "c-codex", mode: "required" } },
      "the user's own designation names no askKey");
    assert.equal(lastDispatch(page).body.toAgentId, undefined);
    // Sent, the next dispatch starts again from routing's order.
    await waitFor(() => !page.document.querySelector(".collab-dispatch-from"), "form closed");
    button(page, "Give to agent").click();
    await tick();
    page.document.querySelectorAll(".collab-dispatch-from input")[1].click();
    await waitFor(() => designationSelect(page), "the select again");
    assert.equal(designationSelect(page).value, "", "a designation is for one dispatch");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a candidate that doesn't take the template's kind of work says so, and what each mode then does", async () => {
  const page = mount();
  try {
    await openNewExecutor(page);
    await choose(page, madeAs(page), "builder");
    const select = await waitFor(() => designationSelect(page), "designation select");
    assert.equal([...select.options].find((option) => option.value === "c-opus").textContent, "Claude Code · opus (doesn't take fast work)");
    await choose(page, select, "c-opus");
    assert.match(page.document.querySelector(".collab-designation-warning").textContent,
      /This template asks for fast work, which this candidate doesn't take, so routing won't give it: preferred chooses automatically, required stops the dispatch\./);
    // The template's line: routed, its kind of work, delivery, when to choose it, and what is only told.
    const facts = page.document.querySelector(".collab-template-facts");
    assert.equal(facts.querySelector(".collab-template-facts-line").textContent, "Follows routing · Fast work · Pull request");
    assert.match(facts.textContent, /Building what was decided\./);
    assert.match(facts.textContent, /Delivery and steps are what its executor is told; Core doesn't check them\./);
    button(page, "Create and send").click();
    await waitFor(() => lastDispatch(page), "dispatch");
    assert.deepEqual(lastDispatch(page).body.executor, { templateId: "builder", designation: { candidateId: "c-opus", mode: "preferred" } },
      "Core decides; the form doesn't refuse it");
  } finally {
    page.close();
  }
});

test("where a dispatch can't carry a designation, no control is offered and none is sent", async (t) => {
  await t.test("a fixed template", async () => {
    const page = mount();
    try {
      await openNewExecutor(page);
      // Chosen for a general executor, then the template changes to a fixed one: the designation goes with nothing.
      await choose(page, await waitFor(() => designationSelect(page), "select"), "c-codex");
      await choose(page, madeAs(page), "fixed");
      await waitFor(() => page.document.querySelector("[data-designation=fixed]"), "the fixed hint");
      assert.equal(designationSelect(page), null, "no select for a fixed template");
      assert.match(page.document.querySelector("[data-designation=fixed]").textContent,
        /Fixed reviewer is fixed to Claude Code and isn't routed, so no model can be designated for it\./);
      assert.equal(page.document.querySelector(".collab-template-facts-line").textContent, "Fixed: Claude Code · No repository change");
      button(page, "Create and send").click();
      await waitFor(() => lastDispatch(page), "dispatch");
      assert.deepEqual(lastDispatch(page).body.executor, { templateId: "fixed" });
    } finally {
      page.close();
    }
  });
  await t.test("routing off", async () => {
    const page = mount({ routing: () => policy({ enabled: false }) });
    try {
      await openNewExecutor(page);
      const hint = await waitFor(() => page.document.querySelector("[data-designation=routingOff]"), "the routing-off hint");
      assert.match(hint.textContent, /Routing is off, so this dispatch can't be given a model of its own/);
      assert.equal(designationSelect(page), null);
      assert.equal(page.document.querySelector(".collab-template-facts-line").textContent, "Follows routing (off now: the default for new Agents)");
      await choose(page, madeAs(page), "builder");
      assert.equal(page.document.querySelector(".collab-template-facts-line").textContent,
        "Follows routing (off now: the default for new Agents) · Fast work (told only) · Pull request", "a tier is only told while routing is off");
      button(page, "Create and send").click();
      await waitFor(() => lastDispatch(page), "dispatch");
      assert.deepEqual(lastDispatch(page).body.executor, { templateId: "builder" });
    } finally {
      page.close();
    }
  });
  await t.test("no enabled candidate", async () => {
    const page = mount({ routing: () => policy({ candidates: [candidate("c-x", "codex", "gpt-5.5", { enabled: false })] }) });
    try {
      await openNewExecutor(page);
      await waitFor(() => page.document.querySelector("[data-designation=noCandidate]"), "the no-candidate hint");
      assert.equal(designationSelect(page), null);
    } finally {
      page.close();
    }
  });
  await t.test("routing unreadable", async () => {
    const page = mount({ routing: () => { throw new Error("routing unreachable"); } });
    try {
      await openNewExecutor(page);
      const hint = await waitFor(() => page.document.querySelector("[data-designation=unread]"), "the unread hint");
      assert.match(hint.textContent, /Couldn't read routing, so no model can be designated here/);
      assert.equal(designationSelect(page), null);
      button(page, "Create and send").click();
      await waitFor(() => lastDispatch(page), "dispatch");
      assert.deepEqual(lastDispatch(page).body.executor, {}, "the dispatch itself still goes");
    } finally {
      page.close();
    }
  });
});

test("the chosen template's line tells Core's Read only apart from words that only say read only", async () => {
  const page = mount();
  try {
    await openNewExecutor(page);
    await choose(page, madeAs(page), "survey");
    const words = await waitFor(() => page.document.querySelector(".collab-template-words"), "the words warning");
    assert.match(words.textContent, /Its words say read only, but its permission isn't Read only: that is only a request, and nothing holds its executors to it\./);
    assert.equal(page.document.querySelector(".collab-template-facts-line").textContent, "Follows routing · No repository change · Auto-approve");
    await choose(page, madeAs(page), "reader");
    assert.equal(page.document.querySelector(".collab-template-words"), null, "a Read only template is held to it");
    assert.equal(page.document.querySelector(".collab-template-facts-line").textContent, "Follows routing · No repository change · Read only, held by Core");
  } finally {
    page.close();
  }
});

const route = (designation, extra = {}) => ({
  version: 7, chosen: "c-codex", candidates: [
    { id: "c-opus", label: "", harness: "claude", model: "opus" },
    { id: "c-codex", label: "Codex nightly", harness: "codex", model: "gpt-5.5" },
  ], designation, ...extra,
});
const slot = (routeValue) => ({ state: "running", agentId: "executor-1", templateId: "builder", label: "Builder", route: routeValue });
const designation = (patch) => ({ candidate: "c-opus", harness: "claude", model: "opus", mode: "preferred", by: "user", approval: null, ...patch });

test("the task says what became of its designation: given, fell back and where, or stopped and why; an older route shows nothing", async () => {
  const cases = [
    [route(designation({ outcome: "designated", mode: "required" })), "designated",
      "Designated model: Claude Code · opus (required, by you). Given to this executor."],
    [route(designation({ outcome: "fellBack", reason: "its weekly quota is below 10%", chosen: "c-codex" })), "fellBack",
      "Designated model: Claude Code · opus (preferred, by you). Unavailable now (its weekly quota is below 10%): routing chose Codex nightly instead."],
    [route(designation({ outcome: "fellBack", reason: "outside its time window", waiting: true }), { chosen: null, waiting: true }), "fellBack",
      "Designated model: Claude Code · opus (preferred, by you). Unavailable now (outside its time window): the executor waits for a candidate, this one first."],
    [route(designation({ outcome: "stopped", mode: "required", by: "lead", reason: "its key was removed",
      approval: { askKey: "yn-9/model", askVersion: 2 } })), "stopped",
      "Designated model: Claude Code · opus (required, proposed by a lead, approved by you on Home (yn-9/model)). Unavailable now (its key was removed). A required model takes no other, so the executor doesn't start: Core rebuilds it once, and if that fails too, blocks the task and tells its dispatcher."],
  ];
  for (const [value, outcome, line] of cases) {
    const page = mount({ current: task({ status: "doing", assigneeAgentId: "executor-1",
      assignee: { kind: "agent", id: "executor-1", name: "Export settings · Builder" }, executorSlot: slot(value) }) });
    try {
      (await waitFor(() => page.document.querySelector(".collab-task-card"), "task card")).click();
      const shown = await waitFor(() => page.document.querySelector(".collab-designation-outcome"), `the ${outcome} line`);
      assert.equal(shown.dataset.outcome, outcome);
      assert.equal(shown.textContent, line);
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  }
  // A route from before designations, a slot with no route, and a task with no slot show no line.
  for (const executorSlot of [slot(route(undefined)), slot(undefined), undefined]) {
    const page = mount({ current: task({ status: "doing", assigneeAgentId: "executor-1",
      assignee: { kind: "agent", id: "executor-1", name: "Export settings · Builder" }, ...(executorSlot ? { executorSlot } : {}) }) });
    try {
      (await waitFor(() => page.document.querySelector(".collab-task-card"), "task card")).click();
      await waitFor(() => page.document.querySelector(".collab-detail"), "the task's detail");
      await tick();
      assert.equal(page.document.querySelector(".collab-designation-outcome"), null);
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  }
});

test("in Chinese: the select, the modes, the hints and the outcome", async () => {
  const page = mount({ language: "zh-Hans" });
  try {
    (await waitFor(() => page.document.querySelector(".collab-task-card"), "task card")).click();
    await tick();
    const give = await waitFor(() => [...page.document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Give to agent" || node.textContent.trim() === "交给 Agent"), "give button");
    give.click();
    await tick();
    page.document.querySelectorAll(".collab-dispatch-from input")[1].click();
    await waitFor(() => madeAs(page) && !madeAs(page).disabled, "templates read");
    await choose(page, madeAs(page), "builder");
    const select = await waitFor(() => labelled(page, "本次派发的模型"), "the zh select");
    assert.equal(select.options[0].textContent, "自动：按路由顺序");
    assert.equal([...select.options].find((option) => option.value === "c-opus").textContent, "Claude Code · opus（不接快档）");
    await choose(page, select, "c-opus");
    const box = page.document.querySelector(".collab-designation").textContent;
    assert.match(box, /模型不可用时/);
    assert.match(box, /优先：不可用时自动选择/);
    assert.match(box, /必须：不可用时停止派发/);
    assert.match(box, /最终未经路由创建的执行者，这条指定只记在它的派发材料里。/);
    assert.doesNotMatch(box, /给不了|快活|强活/);
    assert.match(box, /只用于这次派发：路由顺序和其他派发都不变。/);
    assert.match(page.document.querySelector(".collab-designation-warning").textContent, /^这个模板要快档，这个候选不接，路由不会给它：优先会自动选择别的，必须则停止派发。$/);
    assert.equal(page.document.querySelector(".collab-template-facts-line").textContent, "跟随路由 · 快档 · 通过 PR");
    await choose(page, madeAs(page), "survey");
    assert.match(page.document.querySelector(".collab-template-words").textContent, /它的文字写着「只读」，但权限不是「只读」：这只是请求，没有任何机制约束执行者。/);
    await choose(page, madeAs(page), "fixed");
    assert.match(page.document.querySelector("[data-designation=fixed]").textContent, /「Fixed reviewer」固定用 Claude Code，不经过路由，所以不能为它指定模型。/);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
  const done = mount({ language: "zh-Hans", current: task({ status: "doing", assigneeAgentId: "executor-1",
    assignee: { kind: "agent", id: "executor-1", name: "Export settings · Builder" },
    executorSlot: slot(route(designation({ outcome: "fellBack", reason: "outside its time window", chosen: "c-codex" }))) }) });
  try {
    (await waitFor(() => done.document.querySelector(".collab-task-card"), "task card")).click();
    const line = await waitFor(() => done.document.querySelector(".collab-designation-outcome"), "zh outcome");
    assert.equal(line.textContent, "指定模型：Claude Code · opus（优先，由你指定）。此刻不可用（outside its time window）：已自动选择 Codex nightly。");
  } finally {
    done.close();
  }
});

/** Two designation fields in one form (two dispatch forms on one page), nothing else: no Core is read. */
function mountPair() {
  const errors = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: console,
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.fetch = async () => { throw new Error("no Core here"); };
  window.eval(bundle);
  window.renderPair({ policy: policy().policy });
  return { window, document: window.document, errors, close: () => window.close() };
}

test("two designation fields in one form keep their own mode: a choice in one leaves the other's as it was", async () => {
  const page = mountPair();
  try {
    const field = (key) => page.document.querySelector(`[data-pair="${key}"]`);
    await choose(page, await waitFor(() => field("a")?.querySelector(".collab-designation select"), "field a"), "c-codex");
    await choose(page, field("b").querySelector(".collab-designation select"), "c-opus");
    const modes = (key) => [...field(key).querySelectorAll(".collab-designation-modes input[type=radio]")];
    const seen = () => ["a", "b"].map((key) => [key, field(key).dataset.value, modes(key).map((input) => `${input.value}:${input.checked}`)]);
    assert.deepEqual(seen(), [
      ["a", "c-codex:preferred", ["preferred:true", "required:false"]],
      ["b", "c-opus:preferred", ["preferred:true", "required:false"]],
    ], "each preferred by default");

    modes("a")[1].click();
    await tick();
    assert.deepEqual(seen(), [
      ["a", "c-codex:required", ["preferred:false", "required:true"]],
      ["b", "c-opus:preferred", ["preferred:true", "required:false"]],
    ], "required in a: b keeps preferred");

    modes("b")[1].click();
    await tick();
    modes("a")[0].click();
    await tick();
    assert.deepEqual(seen(), [
      ["a", "c-codex:preferred", ["preferred:true", "required:false"]],
      ["b", "c-opus:required", ["preferred:false", "required:true"]],
    ], "required in b, then preferred in a: each as chosen");

    // Each field's two modes one group, the two fields' groups apart, each name the same across renders.
    const names = (key) => [...new Set(modes(key).map((input) => input.name))];
    const before = [names("a"), names("b")];
    assert.ok(before.every((list) => list.length === 1 && list[0]), `one group a field: ${JSON.stringify(before)}`);
    assert.notEqual(before[0][0], before[1][0], "the two fields' groups apart");
    await choose(page, field("a").querySelector(".collab-designation select"), "c-opus");
    assert.deepEqual([names("a"), names("b")], before, "a field's group name stays as it re-renders");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});
