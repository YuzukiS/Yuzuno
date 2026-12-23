// T-34 S1, YN-2 S2: Settings → Executor templates, the Workspace's only list;
// a project has no templates and no executors number of its own (YN-2 S5: each machine has). A save sends the whole list as
// this client writes it, against the version read; a conflict says so and
// offers a reload. Fixture HTTP only; no Core.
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
const fixture = await mkdtemp(path.join(cache, "executor-templates-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  const src = (file) => JSON.stringify(path.join(root, "src", file));
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import * as Templates from ${src("ExecutorTemplates.tsx")};
const root=createRoot(document.getElementById('root'));
window.renderTemplates=()=>root.render(<Templates.ExecutorTemplates active/>);
// A project's page (YN-2 S2). Before it, the page held the editor with a projectId: a red there fails at an assertion.
window.renderProjectExecutors=(id,disabled=false)=>root.render(Templates.ProjectExecutors
  ? <Templates.ProjectExecutors projectId={id} disabled={disabled}/>
  : <Templates.ExecutorTemplates active projectId={id} disabled={disabled}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    plugins: [react()],
    build: { write: false, lib: { entry, name: "ExecutorTemplatesUI", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
async function until(check, what, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
// As Core answers (executor_templates::view): the Workspace's list only (YN-2 S2).
const view = (workspace, opencodeEnabled = false, presets = []) => ({
  workspace,
  available: workspace.templates.map((template) => ({ template, source: "workspace" })),
  presets,
  defaultNamePattern: "{task} · {label}",
  limits: { templates: 50, instructionsBytes: 8192, maxConcurrent: 64 },
  opencodeEnabled,
});

// As Core answers /api/executor-slots (executor_slots.rs `executor_slots_view`, YN-2 S5: each machine's limit only).
const machineRow = (id, name, slots, saved) => ({ id, name, version: saved ? 1 : 0, slots, saved, default: 3, executors: 0 });
const slotsView = ({ version = 0, inUse = { waiting: 0, starting: 0, running: 0 }, startLimitSeconds = 300,
  machines = [machineRow("local", "this Core host", 3, false)] } = {}) => ({
  workspace: { version, startLimitSeconds },
  limits: { min: 1, max: 64, default: 3, urgentExtra: 1, startLimitSeconds: { min: 30, max: 3600, default: 300 } },
  inUse,
  machines,
  total: machines.reduce((sum, m) => sum + m.slots, 0),
});
const isSlots = (url) => /\/executor-slots(\?|$)/.test(url);

/** `route` answers the templates; `slots`, if given, the executor slots (T-35). */
function mount(route, slots = () => [200, slotsView()]) {
  const calls = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.fetch = async (url, init = {}) => {
    const body = init.body && JSON.parse(init.body);
    const method = init.method || "GET";
    calls.push({ url, method, body });
    // A route may answer later (a promise), as Core can.
    const [status, value] = await (isSlots(url) ? slots : route)(url, method, body);
    return { ok: status < 400, status, json: async () => value, text: async () => JSON.stringify(value) };
  };
  window.eval(bundle);
  return { window, document: window.document, calls, errors };
}
const field = (page, label) => page.document.querySelector(`[aria-label="${label}"]`);
async function type(page, label, value) {
  const node = field(page, label);
  const proto = node.tagName === "TEXTAREA" ? page.window.HTMLTextAreaElement.prototype
    : node.tagName === "SELECT" ? page.window.HTMLSelectElement.prototype : page.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(node, value);
  node.dispatchEvent(new page.window.Event(node.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  await tick();
}
const button = (page, text) => [...page.document.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
const puts = (page) => page.calls.filter((c) => c.method === "PUT" && !isSlots(c.url));
// The list of templates, and each one's page (YN-8 S5b).
const rows = (page) => [...page.document.querySelectorAll(".executor-template-row")];
const rowTitles = (page) => rows(page).map((r) => r.querySelector(".settings-list-title").textContent.trim());
const row = (page, title) => rows(page).find((r) => r.querySelector(".settings-list-title").textContent.trim() === title);
async function openTemplate(page, title) {
  await until(() => row(page, title), `the row of ${title}`);
  row(page, title).click();
  await until(() => page.document.querySelector(".executor-template"), `the page of ${title}`);
}
async function back(page) {
  page.document.querySelector(".settings-crumb").click();
  await until(() => !page.document.querySelector(".executor-template"), "the list again");
}
const slotPuts = (page) => page.calls.filter((c) => c.method === "PUT" && isSlots(c.url));

test("Executor templates: a new template is added, said as written and saved as a whole list against the version read", async () => {
  let workspace = { version: 0, templates: [] };
  let conflict = false;
  const page = mount((url, method, body) => {
    if (method === "PUT") {
      if (conflict || body.expectedVersion !== workspace.version) return [400, { error: "version_conflict: these executor templates changed; reload before saving" }];
      workspace = { version: workspace.version + 1, templates: body.templates };
    }
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  const section = () => page.document.querySelector("#settings-executor-templates");
  await until(() => /No template yet: a dispatch makes a general executor\./.test(section()?.textContent ?? ""), "the empty list");
  assert.equal(button(page, "Save templates").disabled, true, "nothing to save yet");
  assert.doesNotMatch(section().textContent, /Executors run on this Core host\./, "the host-only line is gone: each template says where it runs (T-35 S3)");

  button(page, "Add template").click();
  await tick();
  assert.ok(page.document.querySelector(".executor-template"), "a new template opens on its own page");
  // A label with no Latin letter or digit still gives an id (R2 70093e91).
  await type(page, "Label", "代码审查");
  assert.equal(field(page, "Id").value, "template-1", "a label in another script gives a numbered id");
  await type(page, "Label", "Code reviewer");
  assert.equal(field(page, "Id").value, "code-reviewer", "a new template's id follows its label");
  assert.equal(field(page, "Runs with").value, "", "a new template follows routing (YN-56)");
  assert.equal(field(page, "Model"), null, "and names no model");
  await type(page, "Runs with", "claude");
  assert.equal(field(page, "Reasoning effort"), null, "Claude Code keeps each Agent's own effort");
  await type(page, "Permissions", "auto");
  await type(page, "Instructions", "Read the acceptance first.");
  assert.match(section().textContent, /26 of 8192 bytes/);
  assert.match(section().textContent, /Unsaved changes/);
  button(page, "Save templates").click();
  await until(() => /Saved\./.test(section().textContent), "the saved list");
  assert.deepEqual(puts(page)[0], { url: "/api/executor-templates", method: "PUT", body: { expectedVersion: 0, templates: [
    { id: "code-reviewer", label: "Code reviewer", harness: "claude", routing: "fixed", permissionLevel: "auto", instructions: "Read the acceptance first." },
  ] } });
  assert.equal(button(page, "Save templates").disabled, true, "what was saved is what is shown");
  assert.equal(page.document.querySelector(".executor-template").getAttribute("aria-label"), "Code reviewer", "its page stays open across the save");

  // A level is the same on every tool (YN-56); a Codex effort needs its model.
  await type(page, "Runs with", "codex");
  assert.equal(field(page, "Permissions").value, "auto", "a level stays with another tool");
  assert.equal(field(page, "Reasoning effort").disabled, true);
  await type(page, "Model", "gpt-test");
  assert.equal(field(page, "Reasoning effort").disabled, false);
  await type(page, "Reasoning effort", "high");
  await type(page, "Model", "");
  assert.equal(field(page, "Reasoning effort").value, "", "clearing the model clears its effort");
  await type(page, "Label", "Lead reviewer");
  assert.equal(field(page, "Id").value, "code-reviewer", "a saved template's id stays when its label changes");

  conflict = true;
  button(page, "Save templates").click();
  await until(() => page.document.querySelector('[role="alert"]'), "the refusal");
  assert.deepEqual(puts(page).at(-1).body.templates[0],
    { id: "code-reviewer", label: "Lead reviewer", harness: "codex", routing: "fixed", permissionLevel: "auto", instructions: "Read the acceptance first." },
    "an effort is sent only with its model");
  assert.match(page.document.querySelector('[role="alert"]').textContent, /version_conflict: these executor templates changed/);
  conflict = false;
  button(page, "Reload saved templates").click();
  await until(() => field(page, "Runs with")?.value === "claude", "the saved list again");
  assert.equal(page.document.querySelector('[role="alert"]'), null);
  assert.deepEqual(page.errors, []);
});

test("a template needs only a label, and follows routing; its row says what it is, a copied one says where it came from (YN-2 S2)", async () => {
  const copied = { id: "reviewer-2", label: "Reviewer (Lab)", harness: "claude", routing: "fixed", instructions: "Lab's way.",
    origin: { projectId: "p1", projectName: "Lab", id: "reviewer" } };
  let workspace = { version: 2, templates: [copied] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  const section = () => page.document.querySelector("#settings-executor-templates");
  await until(() => row(page, "Reviewer (Lab)"), "the list");
  assert.equal(row(page, "Reviewer (Lab)").querySelector(".settings-list-sub").textContent, "Claude Code · Pull request · This Core host");
  assert.equal(row(page, "Reviewer (Lab)").querySelector(".settings-tag.is-mono").textContent, "reviewer-2");
  await openTemplate(page, "Reviewer (Lab)");
  assert.match(section().textContent, /Copied from the project Lab, where its id was reviewer\./);
  await back(page);
  button(page, "Add template").click();
  await tick();
  assert.equal(button(page, "Save templates").disabled, true, "a template needs a label");
  assert.match(section().textContent, /A template needs a label\./);
  await back(page);
  assert.equal(row(page, "New template").querySelector(".settings-tag.is-error").textContent, "Needs a fix", "its row says it needs a fix");
  await openTemplate(page, "New template");
  await type(page, "Label", "Builder");
  assert.equal(button(page, "Save templates").disabled, false, "a label is enough");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body, { expectedVersion: 2, templates: [copied, { id: "builder", label: "Builder" }] },
    "the copy keeps where it came from; the new one is a label, following routing");
  await until(() => /Saved\./.test(section()?.textContent ?? ""), "saved");
  await back(page);
  assert.equal(row(page, "Builder").querySelector(".settings-list-sub").textContent, "Follows routing · Pull request · This Core host");
  assert.deepEqual(page.errors, []);
});

test("YN-56: a template that follows routing has a level on every tool; a fixed tool that doesn't keep it needs a fix; Codex may follow its own configuration", async () => {
  let workspace = { version: 1, templates: [] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, { ...view(workspace, true), general: { label: "Executor", harness: "codex", harnessSource: "builtin" } }];
  });
  page.window.renderTemplates();
  const section = () => page.document.querySelector("#settings-executor-templates").textContent;
  await until(() => button(page, "Add template"), "the list");
  button(page, "Add template").click();
  await tick();
  await type(page, "Label", "Router");
  assert.match(section(), /Routing on: routing's order chooses the tool, model and account\. Routing off: the default for new Agents \(here: Codex; a project can have its own\)\./);
  assert.deepEqual([...field(page, "Permissions").options].map((o) => o.value), ["", "ask", "auto", "full"], "no Codex configuration unless fixed to Codex");
  assert.match(section(), /Each tool starts with its own default for new Agents/);
  await type(page, "Permissions", "full");
  assert.equal(page.document.querySelector(".executor-level-on").textContent,
    "On each tool: Codex: Full access · Claude Code: doesn't keep it · OpenCode: doesn't keep it");
  assert.match(section(), /Routing passes over Claude Code, OpenCode for this template\./);
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body.templates, [{ id: "router", label: "Router", permissionLevel: "full" }], "no tool, model or routing: a level");
  await until(() => /Saved\./.test(section()), "saved");

  await type(page, "Runs with", "claude");
  assert.match(section(), /Fixed: always Claude Code on this host's login, whatever routing says\./);
  assert.match(section(), /Claude Code doesn't keep this level: choose another\./);
  assert.equal(field(page, "Permissions").getAttribute("aria-invalid"), "true");
  assert.equal(field(page, "Permissions").querySelector('option[value="full"]').textContent, "Full access (not kept)");
  assert.equal(button(page, "Save templates").disabled, true, "a level its tool doesn't keep is not saved");
  await type(page, "Runs with", "codex");
  assert.equal(button(page, "Save templates").disabled, false, "Codex keeps it");
  await type(page, "Permissions", "config");
  await type(page, "Model", "gpt-test");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 2, "the second save");
  assert.deepEqual(puts(page)[1].body.templates, [{ id: "router", label: "Router", harness: "codex", routing: "fixed", model: "gpt-test", permissionPreset: "config" }]);
  await until(() => /Saved\./.test(section()), "saved");
  await back(page);
  assert.equal(row(page, "Router").querySelector(".settings-list-sub").textContent, "Codex · Follow Codex config · Pull request · This Core host");
  await openTemplate(page, "Router");
  await type(page, "Runs with", "");
  assert.deepEqual([field(page, "Permissions").value, field(page, "Model")], ["", null], "following routing again: no Codex configuration, no model");
  assert.deepEqual(page.errors, []);
});

test("YN-56 S3: where Core says OpenCode keeps a level, its line says its own rules, and Auto-approve says what OpenCode lacks", async () => {
  const levels = [
    { level: "ask", label: "Ask you first", labelZh: "先问你", codex: { permissionPreset: "ask" }, claude: { permissionMode: "default" }, opencode: { permission: { "*": "ask" } } },
    { level: "auto", label: "Auto-approve", labelZh: "自动审批", codex: { permissionPreset: "auto" }, claude: { permissionMode: "auto" }, opencode: { permission: { "*": "allow" } } },
    { level: "full", label: "Full access", labelZh: "完全放开", codex: { permissionPreset: "full" }, claude: null, opencode: { permission: { "*": "allow" } } },
  ];
  const page = mount(() => [200, { ...view({ version: 1, templates: [{ id: "r", label: "Router", permissionLevel: "auto" }] }, true), levels }]);
  page.window.renderTemplates();
  await openTemplate(page, "Router");
  assert.equal(page.document.querySelector(".executor-level-on").textContent,
    "On each tool: Codex: Approve for me · Claude Code: Auto mode · OpenCode: its own rules");
  assert.match(page.document.querySelector(".executor-level-opencode").textContent, /^On OpenCode nothing reviews an action/);
  await type(page, "Permissions", "ask");
  assert.equal(page.document.querySelector(".executor-level-opencode"), null, "only for Auto-approve");
  assert.match(page.document.querySelector(".executor-level-on").textContent, /OpenCode: its own rules$/);
  await type(page, "Runs with", "opencode");
  assert.deepEqual([...field(page, "Permissions").options].map((o) => o.disabled), [false, false, false, false], "OpenCode keeps each level");
  await type(page, "Permissions", "auto");
  assert.ok(page.document.querySelector(".executor-level-opencode"), "a template fixed to OpenCode says it too");
  assert.deepEqual(page.errors, []);
});

test("#824 R1: a template the default tool can't start is flagged before a dispatch is refused, with its way back; fixing it clears both", async () => {
  for (const enabled of [false, true]) {
    let workspace = { version: 1, templates: [{ id: "old", label: "Old full", permissionLevel: "full", formerHarness: "codex" },
      { id: "fine", label: "Fine", permissionLevel: "auto" }] };
    const page = mount((url, method, body) => {
      if (url.endsWith("/routing/policy")) return [200, { version: 3, policy: { enabled, candidates: [], whenNone: "wait" } }];
      if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
      return [200, { ...view(workspace), general: { label: "Executor", harness: "claude", harnessSource: "workspace" } }];
    });
    page.window.renderTemplates();
    const section = () => page.document.querySelector("#settings-executor-templates").textContent;
    await until(() => row(page, "Old full"), "the list");
    const tag = (title) => [...row(page, title).querySelectorAll(".settings-tag.is-error")].map((t) => t.textContent);
    await until(() => !enabled ? tag("Old full").length === 1 : true, "the tag");
    assert.deepEqual([tag("Old full"), tag("Fine")], [enabled ? [] : ["Refused with routing off"], []], `routing ${enabled}`);
    await openTemplate(page, "Old full");
    await until(() => page.document.querySelector(".executor-template-refused"), "the warning");
    assert.equal(page.document.querySelector(".executor-template-refused").textContent,
      (enabled ? "Refused when routing gives no tool that keeps it: " : "Refused while routing is off: ")
      + "the default tool for new Agents here, Claude Code, doesn't keep Full access. "
      + "It named Codex before core.29: choose Codex in Runs with to fix it there, or change the default tool for new Agents.");
    await type(page, "Runs with", "codex");
    assert.equal(page.document.querySelector(".executor-template-refused"), null, "fixed to Codex, which keeps it");
    button(page, "Save templates").click();
    await until(() => puts(page).length === 1, "the save");
    assert.deepEqual(puts(page)[0].body.templates[0], { id: "old", label: "Old full", harness: "codex", routing: "fixed", permissionLevel: "full" },
      "fixed: the way back is no longer kept");
    assert.deepEqual(puts(page)[0].body.templates[1], { id: "fine", label: "Fine", permissionLevel: "auto" });
    await until(() => /Saved\./.test(section()), "saved");
    assert.deepEqual(page.errors, []);
  }
});

// As Core serves presets (executor_templates.rs `presets`, YN-23): each in each language, with no harness.
const presetPair = (id, en, zh, extra = {}) => [
  { id, language: "en", label: en, whenToChoose: `When ${en}`, modelHint: "A strong model.", instructions: `Do ${en}.`, deliveryMode: "pr", ...extra },
  { id, language: "zh-Hans", label: zh, whenToChoose: `何时${zh}`, modelHint: "强模型。", instructions: `做${zh}。`, deliveryMode: "pr", ...extra },
];
const presetList = [
  ...presetPair("design-first", "Design first", "设计先行", { steps: [{ kind: "materials" }, { kind: "work", label: "Design note" },
    { kind: "gate", approver: "either" }, { kind: "pr" }, { kind: "review" }, { kind: "ci" }, { kind: "merge" }] }),
  ...presetPair("investigation", "Read-only investigation", "只读调查", { deliveryMode: "none", steps: [{ kind: "materials" }, { kind: "work" }, { kind: "result", label: "Memo" }] }),
  ...presetPair("runbook", "Gated runbook", "人工把关的运行手册", { deliveryMode: "none", permissionLevel: "ask" }),
];
const choices = (page) => [...page.document.querySelectorAll(".executor-preset-choice")];
const choose = async (page, label) => {
  choices(page).find((c) => c.querySelector(".theme-choice-name").textContent.trim() === label).querySelector("input").click();
  await tick();
};

test("presets (YN-23): the user picks which to add, each an unsaved template in the page's language, saved only by Save", async () => {
  let workspace = { version: 1, templates: [{ id: "design-first", label: "Design first", harness: "codex", routing: "fixed" }] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, { ...view(workspace, false, presetList), general: { label: "Executor", harness: "claude", routing: "fixed", harnessSource: "workspace" } }];
  });
  page.window.renderTemplates();
  await until(() => button(page, "Add presets"), "the presets button");
  assert.equal(choices(page).length, 0, "the presets are offered on request");
  button(page, "Add presets").click();
  await tick();
  assert.deepEqual(choices(page).map((c) => c.querySelector(".theme-choice-name").textContent.trim()),
    ["Design first", "Read-only investigation", "Gated runbook"], "the presets in English only");
  const picker = page.document.querySelector(".executor-presets");
  assert.match(picker.textContent, /an unsaved template that follows routing/);
  assert.match(choices(page)[1].textContent, /When Read-only investigation.*No repository change · Read the materials → Work → Submit a result/);
  assert.match(choices(page)[0].textContent, /One with this id is in the list/, "a preset whose id is taken says so");
  assert.equal(button(page, "Add 0 presets").disabled, true, "nothing chosen, nothing to add");
  await choose(page, "Design first");
  await choose(page, "Gated runbook");
  button(page, "Add 2 presets").click();
  await tick();
  assert.deepEqual(rowTitles(page), ["Design first", "Design first", "Gated runbook"], "two drafts from the presets");
  assert.equal(page.document.querySelector(".executor-presets"), null, "the picker closes");
  assert.deepEqual(puts(page), [], "nothing is saved by adding");
  rows(page)[1].click();
  await until(() => page.document.querySelector(".executor-template"), "the preset's page");
  assert.match(page.document.querySelector(".executor-template").textContent, /The preset suggests: A strong model\./);
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body.templates.slice(1), [
    { id: "design-first-2", label: "Design first", instructions: "Do Design first.", deliveryMode: "pr",
      steps: [{ kind: "materials" }, { kind: "work", label: "Design note" }, { kind: "gate", approver: "either" },
        { kind: "pr" }, { kind: "review" }, { kind: "ci" }, { kind: "merge" }], whenToChoose: "When Design first" },
    { id: "runbook", label: "Gated runbook", permissionLevel: "ask", instructions: "Do Gated runbook.",
      deliveryMode: "none", whenToChoose: "When Gated runbook" },
  ], "a free id, following routing, the preset's level, and none of its hint");
  assert.deepEqual(page.errors, []);
});

test("tiers (YN-70): a saved template's tier and an added preset's are kept by a save", async () => {
  let workspace = { version: 1, templates: [{ id: "build", label: "Build", tier: "fast" }, { id: "plain", label: "Plain" }] };
  const presets = presetPair("design", "Design", "设计", { deliveryMode: "none", tier: "strong" });
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace, false, presets)];
  });
  page.window.renderTemplates();
  await until(() => button(page, "Add presets"), "the presets button");
  await openTemplate(page, "Build");
  await type(page, "Label", "Build it");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the first save");
  assert.deepEqual(puts(page)[0].body.templates, [{ id: "build", label: "Build it", tier: "fast" }, { id: "plain", label: "Plain" }],
    "an edit keeps the tier it was saved with, and no tier is added where none was");
  await back(page);
  await until(() => button(page, "Add presets"), "the presets button again");
  button(page, "Add presets").click();
  await tick();
  await choose(page, "Design");
  button(page, "Add 1 preset").click();
  await tick();
  button(page, "Save templates").click();
  await until(() => puts(page).length === 2, "the second save");
  assert.deepEqual(puts(page)[1].body.templates[2], { id: "design", label: "Design", instructions: "Do Design.", deliveryMode: "none",
    whenToChoose: "When Design", tier: "strong" }, "a preset's tier goes with its template");
  assert.deepEqual(page.errors, []);
});

test("tiers (YN-70): a template's Kind of work is chosen under How it runs, said in its help, saved, and shown on a preset's card", async () => {
  let workspace = { version: 1, templates: [{ id: "plain", label: "Plain" }, { id: "fixed", label: "Fixed", harness: "claude", routing: "fixed", tier: "strong" }] };
  const presets = presetPair("design", "Design", "设计", { deliveryMode: "none", tier: "strong" });
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace, false, presets)];
  });
  page.window.renderTemplates();
  await until(() => button(page, "Add presets"), "the presets button");
  button(page, "Add presets").click();
  await tick();
  assert.match(choices(page)[0].querySelector(".executor-preset-meta").textContent, /^Strong work · No repository change · /, "the preset's tier on its card");
  button(page, "Cancel").click();
  await tick();
  await openTemplate(page, "Plain");
  const help = () => page.document.querySelector(".executor-template-tier .settings-row-help").textContent;
  assert.equal(field(page, "Kind of work").value, "", "Any, by default");
  assert.equal(help(), "Routing may give its executors any candidate.");
  await type(page, "Kind of work", "fast");
  assert.match(help(), /^Routing gives its executors only a candidate that takes fast work/);
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body.templates[0], { id: "plain", label: "Plain", tier: "fast" });
  assert.deepEqual(puts(page)[0].body.templates[1], { id: "fixed", label: "Fixed", harness: "claude", routing: "fixed", tier: "strong" }, "another template kept as saved");
  // The answer resets the drafts from what was saved: edit again only once it is in.
  await until(() => /Saved\./.test(page.document.querySelector("#settings-executor-templates")?.textContent ?? ""), "saved");
  await until(() => field(page, "Kind of work")?.value === "fast", "the saved tier shown");
  await type(page, "Kind of work", "");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 2, "the second save");
  assert.deepEqual(puts(page)[1].body.templates[0], { id: "plain", label: "Plain" }, "Any saves no tier");
  await back(page);
  await openTemplate(page, "Fixed");
  assert.equal(help(), "Fixed to a tool, so routing isn't used; its executors are still told this kind of work.");
  assert.deepEqual(page.errors, []);
});

test("presets (YN-23) are offered in Chinese on a Chinese page, follow routing, and keep their level on a fixed tool (YN-56)", async () => {
  const page = mount(() => [200, view({ version: 0, templates: [] }, false, presetList)]);
  page.window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: "zh-Hans" }));
  page.window.renderTemplates();
  await until(() => button(page, "添加预设"), "the presets button");
  button(page, "添加预设").click();
  await tick();
  assert.deepEqual(choices(page).map((c) => c.querySelector(".theme-choice-name").textContent.trim()), ["设计先行", "只读调查", "人工把关的运行手册"]);
  await choose(page, "人工把关的运行手册");
  button(page, "添加 1 个预设").click();
  await tick();
  await openTemplate(page, "人工把关的运行手册");
  assert.equal(field(page, "标签").value, "人工把关的运行手册");
  assert.equal(field(page, "运行环境").value, "", "it follows routing");
  assert.equal(field(page, "权限").value, "ask");
  assert.match(page.document.querySelector(".executor-level-on").textContent, /^在各运行环境上：Codex：请求批准 · Claude Code：操作前询问$/);
  await type(page, "运行环境", "claude");
  assert.equal(field(page, "权限").value, "ask", "the same level on Claude Code");
  assert.deepEqual(page.errors, []);
});

test("presets (YN-23, #742 R1 3ec18555): no more can be chosen than the list has room for, and the picker says so", async () => {
  const workspace = { version: 1, templates: [{ id: "dev", label: "Dev", harness: "codex", routing: "fixed" }] };
  const page = mount(() => [200, { ...view(workspace, false, presetList), limits: { templates: 3, instructionsBytes: 8192 } }]);
  page.window.renderTemplates();
  await until(() => button(page, "Add presets"), "the presets button");
  button(page, "Add presets").click();
  await tick();
  assert.match(page.document.querySelector(".executor-presets-room").textContent, /^Room for 2 more templates: the list holds at most 3\.$/);
  await choose(page, "Design first");
  await choose(page, "Read-only investigation");
  const runbook = choices(page).find((c) => /Gated runbook/.test(c.textContent)).querySelector("input");
  assert.equal(runbook.disabled, true, "a third can't be chosen");
  await choose(page, "Read-only investigation");
  assert.equal(runbook.disabled, false, "one unchosen makes room again");
  await choose(page, "Gated runbook");
  button(page, "Add 2 presets").click();
  await tick();
  assert.deepEqual(rowTitles(page), ["Dev", "Design first", "Gated runbook"], "both chosen were added, none left out");
  assert.equal(button(page, "Add presets").disabled, true, "the list is full");
  assert.deepEqual(page.errors, []);
});

test("delivery and steps (YN-23): chosen on the card, a step its delivery can't have is shown at its row, the default steps restored", async () => {
  let workspace = { version: 1, templates: [{ id: "probe", label: "Probe", harness: "codex", routing: "fixed" }] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  await openTemplate(page, "Probe");
  const card = () => page.document.querySelector(".executor-template");
  const radio = (value) => card().querySelector(`.executor-delivery-choice input[value="${value}"]`);
  assert.equal(radio("pr").checked, true, "unset delivery is a pull request");
  assert.match(card().textContent, /default steps: Read the materials → Work → Run a Job → Pull request → Review → CI → Merge/);
  button(page, "Change the steps").click();
  await tick();
  assert.equal(card().querySelectorAll(".executor-step").length, 7, "the default steps to change");
  assert.equal(button(page, "Save templates").disabled, false, "the steps are now its own");
  radio("none").click();
  await tick();
  const errors = () => [...card().querySelectorAll(".executor-step")].map((row, i) => row.querySelector(".executor-step-error") ? i + 1 : 0).filter(Boolean);
  assert.deepEqual(errors(), [4, 5, 6, 7], "pr, review, ci and merge are refused at their rows under no repository change");
  assert.equal(field(page, "Step 4: kind").getAttribute("aria-invalid"), "true");
  assert.equal(button(page, "Save templates").disabled, true, "nothing invalid is saved");
  for (let n = 0; n < 4; n++) {
    field(page, "Remove step 4").click();
    await tick();
  }
  assert.deepEqual(errors(), []);
  await type(page, "Step 3: kind", "result");
  await type(page, "Step 3: label", "Memo");
  button(page, "Add a step").click();
  await tick();
  await type(page, "Step 4: kind", "gate");
  await type(page, "Step 4: approver", "lead");
  field(page, "Move step 4 up").click();
  await tick();
  await type(page, "When to choose it", "A read-only question");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body.templates, [{ id: "probe", label: "Probe", harness: "codex", routing: "fixed", deliveryMode: "none",
    steps: [{ kind: "materials" }, { kind: "work" }, { kind: "gate", approver: "lead" }, { kind: "result", label: "Memo" }],
    whenToChoose: "A read-only question" }], "the delivery, the steps in their order and when to choose it");
  await until(() => /Saved\./.test(page.document.querySelector("#settings-executor-templates").textContent), "saved");
  button(page, "Use the default steps").click();
  await tick();
  assert.match(card().textContent, /default steps: Read the materials → Work → Submit a result/, "the default for no repository change");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 2, "the second save");
  assert.deepEqual(puts(page)[1].body.templates[0].steps, undefined, "the default steps are sent as unset");
  assert.deepEqual(page.errors, []);
});

test("each saved template says who changed it last, when and why (YN-24's lastModified); a new one says nothing", async () => {
  const workspace = { version: 4, templates: [{ id: "dev", label: "Dev", harness: "codex", routing: "fixed" }, { id: "plain", label: "Plain", harness: "claude", routing: "fixed" }] };
  const lastModified = {
    dev: { version: 4, at: "2026-11-07T20:30:00Z", reason: "Say how to test", by: { kind: "agent", id: "lead", name: "Agent lead" } },
    plain: { version: 3, at: "2026-11-07T19:00:00Z", reason: null, by: { kind: "user", id: null, name: "You" } },
  };
  const page = mount(() => [200, { ...view(workspace), lastModified }]);
  page.window.renderTemplates();
  const line = () => page.document.querySelector(".executor-template-changed");
  await openTemplate(page, "Dev");
  assert.match(line().textContent, /^Last changed: Agent lead · .*2026.* · Say how to test$/, line().textContent);
  assert.equal(line().querySelector("time").getAttribute("datetime"), "2026-11-07T20:30:00.000Z");
  await back(page);
  await openTemplate(page, "Plain");
  assert.match(line().textContent, /^Last changed: You · .*2026[^·]*$/, "your save: no reason");
  await back(page);
  button(page, "Add template").click();
  await tick();
  assert.ok(page.document.querySelector(".executor-template"));
  assert.equal(line(), null, "a new template has no last change");
  assert.deepEqual(page.errors, []);
});

test("OpenCode is offered only where this Core creates OpenCode Agents, keeping only the levels Core says it keeps", async () => {
  for (const enabled of [false, true]) {
    const page = mount(() => [200, view({ version: 1, templates: [{ id: "a", label: "A", harness: "codex", routing: "fixed" }], laterTemplates: 1 }, enabled)]);
    page.window.renderTemplates();
    await until(() => row(page, "A"), "the list");
    assert.match(page.document.querySelector(".executor-templates-settings").textContent,
      /This list also holds 1 template saved by a newer Core\. This Core can’t show it; saving here keeps it as it is\./);
    await openTemplate(page, "A");
    const options = [...field(page, "Runs with").options].map((o) => o.value);
    assert.deepEqual(options, enabled ? ["", "claude", "codex", "opencode"] : ["", "claude", "codex"], String(enabled));
    if (enabled) {
      assert.equal(field(page, "Runs with").querySelector('option[value="opencode"]').textContent, "OpenCode (stops at 2.2.5, experimental)", "marked experimental (YN-27), with where its support stops (YN-127)");
      await type(page, "Runs with", "opencode");
      assert.equal(field(page, "Model").placeholder, "Its own configuration’s model", "a model is its own unless named (YN-34 S1c)");
      // OpenCode keeps no level here: only the defaults, its own configuration, can be chosen.
      assert.deepEqual([...field(page, "Permissions").options].map((o) => [o.value, o.disabled]),
        [["", false], ["ask", true], ["auto", true], ["full", true]]);
      assert.equal(field(page, "Permissions").options[1].textContent, "Ask you first (not kept)");
      assert.match(page.document.querySelector(".executor-templates-settings").textContent, /As OpenCode names it, provider\/model, such as deepseek\/deepseek-flash/);
    }
    assert.deepEqual(page.errors, []);
  }
});

test("An OpenCode template keeps the model it names, and a harness change does not carry a model to or from OpenCode (YN-34 S1c)", async () => {
  let workspace = { version: 1, templates: [{ id: "a", label: "A", harness: "opencode", routing: "fixed", model: "deepseek/deepseek-flash" }] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace, true)];
  });
  page.window.renderTemplates();
  await openTemplate(page, "A");
  assert.equal(field(page, "Model").value, "deepseek/deepseek-flash", "shown as saved");
  assert.equal(button(page, "Save templates").disabled, true, "nothing to save as read");
  await type(page, "Instructions", "Keep it short.");
  button(page, "Save templates").click();
  await until(() => /Saved\./.test(page.document.querySelector("#settings-executor-templates").textContent), "the saved list");
  assert.deepEqual(puts(page)[0].body.templates, [{ id: "a", label: "A", harness: "opencode", routing: "fixed", model: "deepseek/deepseek-flash", instructions: "Keep it short." }],
    "an edit keeps its model");
  await type(page, "Runs with", "codex");
  assert.equal(field(page, "Model").value, "", "an OpenCode model is not a Codex one");
  await type(page, "Model", "gpt-test");
  await type(page, "Runs with", "opencode");
  assert.equal(field(page, "Model").value, "", "nor a Codex model an OpenCode one");
  assert.deepEqual(page.errors, []);
});

test("OpenCode is marked experimental in a Chinese page's harness choice too (YN-27)", async () => {
  const page = mount(() => [200, view({ version: 1, templates: [{ id: "a", label: "A", harness: "codex", routing: "fixed" }] }, true)]);
  page.window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: "zh-Hans" }));
  page.window.renderTemplates();
  await openTemplate(page, "A");
  assert.equal(field(page, "运行环境").querySelector('option[value="opencode"]').textContent, "OpenCode（停在 2.2.5，实验性）");
  assert.deepEqual(page.errors, []);
});

test("Executors at once (YN-2 S5): each machine's number is shown, with their sum; there is no Workspace number to save", async () => {
  const machines = [machineRow("local", "this Core host", 6, true), machineRow("mini", "Mac mini", 3, false)];
  const page = mount(() => [200, view({ version: 0, templates: [] })],
    () => [200, slotsView({ machines, inUse: { waiting: 2, starting: 1, running: 3 } })]);
  page.window.renderTemplates();
  const group = () => page.document.querySelector('[role="group"][aria-label="How many executors run at once"]');
  await until(() => group() && field(page, "Start time limit (seconds)"), "executors at once");
  assert.match(group().textContent, /Executors at once is set for each machine: this Core host 6, Mac mini 3 \(default\); 9 in all\./,
    "each machine's number, the default marked, and their sum");
  assert.match(group().textContent, /Change a machine's number in Settings → Machines\./);
  assert.match(group().textContent, /An urgent dispatch \(a release, say\) may start one more when a machine is full\./,
    "YN-137: Core's urgentExtra, as a sentence");
  assert.match(group().textContent, /In this Workspace now: 3 running, 1 starting, 2 waiting\./);
  assert.equal(Boolean(field(page, "Executors at once")), false, "no Workspace number to set: it is each machine's");
  assert.equal(page.calls.find((c) => isSlots(c.url)).url, "/api/executor-slots");
  assert.deepEqual(page.errors, []);
});

test("Executors at once (T-35): an answer without its fields reads as Core's defaults", async () => {
  const page = mount(() => [200, view({ version: 0, templates: [] })], () => [200, {}]);
  page.window.renderTemplates();
  await until(() => field(page, "Start time limit (seconds)"), "the start time limit");
  assert.equal(field(page, "Start time limit (seconds)").value, "300");
  const group = page.document.querySelector('[role="group"][aria-label="How many executors run at once"]');
  assert.match(group.textContent, /0 running, 0 starting, 0 waiting/);
  assert.match(group.textContent, /; 0 in all\./, "no machine listed: none counted");
  assert.doesNotMatch(group.textContent, /urgent/, "an older Core's answer has no urgentExtra: nothing said of it");
  assert.deepEqual(page.errors, []);
});

test("Start time limit (T-35 S2): the Workspace's, a whole number of seconds from 30 to 3600, saved alone (YN-2 S5)", async () => {
  let current = { version: 0, startLimitSeconds: 300 };
  const page = mount(() => [200, view({ version: 0, templates: [] })], (url, method, body) => {
    if (method === "PUT") current = { ...current, version: current.version + 1, startLimitSeconds: body.startLimitSeconds };
    return [200, slotsView(current)];
  });
  page.window.renderTemplates();
  await until(() => field(page, "Start time limit (seconds)"), "the start time limit");
  const group = () => page.document.querySelector('[role="group"][aria-label="How many executors run at once"]');
  assert.equal(field(page, "Start time limit (seconds)").value, "300");
  assert.match(group().textContent, /How long an executor’s start may take before Core cuts it off\. A start that fails is rebuilt once; a second failure blocks its task\. 300 unless you change it\./);
  const save = () => button(page, "Save start time limit");
  assert.equal(save().disabled, true, "nothing to save yet");
  for (const bad of ["29", "3601", "30.5", ""]) {
    await type(page, "Start time limit (seconds)", bad);
    assert.match(group().textContent, /A whole number of seconds from 30 to 3600\./, `${JSON.stringify(bad)} says the range`);
    assert.equal(field(page, "Start time limit (seconds)").getAttribute("aria-invalid"), "true");
    assert.equal(save().disabled, true, `${JSON.stringify(bad)} is not saved`);
  }
  await type(page, "Start time limit (seconds)", "45");
  save().click();
  await until(() => slotPuts(page).length === 1, "the save");
  assert.deepEqual(slotPuts(page)[0], { url: "/api/executor-slots", method: "PUT", body: { expectedVersion: 0, startLimitSeconds: 45 } },
    "the start time limit alone: no Workspace number");
  await until(() => /Saved\./.test(group().textContent), "saved");
  assert.equal(field(page, "Start time limit (seconds)").value, "45");
  assert.deepEqual(page.errors, []);
});

test("a template has no limit of its own (T-43: one limit per machine); one saved before is dropped at the next save", async () => {
  let workspace = { version: 1, templates: [{ id: "reviewer", label: "Reviewer", harness: "claude", routing: "fixed", maxConcurrent: 3 }] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  await openTemplate(page, "Reviewer");
  const section = () => page.document.querySelector("#settings-executor-templates");
  assert.equal(field(page, "At most at once"), null, "no At most at once field");
  assert.doesNotMatch(section().textContent, /At most at once|no limit of its own/);
  assert.equal(button(page, "Save templates").disabled, true, "an old limit alone is nothing to save");
  await type(page, "Name", "{task} · review");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body.templates, [{ id: "reviewer", label: "Reviewer", harness: "claude", routing: "fixed", namePattern: "{task} · review" }], "saved without its old limit");
  assert.deepEqual(page.errors, []);
});

test("a template's delivery, steps and when to choose it are kept by a save of another edit (YN-23)", async () => {
  const workflow = { deliveryMode: "none", whenToChoose: "A read-only question", routing: "fixed",
    steps: [{ kind: "materials" }, { kind: "work", label: "调查" }, { kind: "gate", approver: "either" }] };
  let workspace = { version: 1, templates: [{ id: "probe", label: "Probe", harness: "codex", routing: "fixed", ...workflow }] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  await openTemplate(page, "Probe");
  assert.equal(button(page, "Save templates").disabled, true, "nothing to save as read");
  await type(page, "Name", "{task} · probe");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body.templates, [{ id: "probe", label: "Probe", harness: "codex", routing: "fixed", namePattern: "{task} · probe", ...workflow }],
    "sent as read, with the edit");
  assert.deepEqual(page.errors, []);
});

// T-35 S3: where a template's executors run: this Core host, a registered
// machine, or auto. The options are read from one rendering of the select,
// so what is left out is checked in the same list as what is offered.
const machineList = { machines: [
  { id: "local", name: "Core host", kind: "local", defaultCwd: "/home/me" },
  { id: "lab", name: "Lab box", kind: "ssh", target: "lab", defaultCwd: "/srv/lab" },
  { id: "boxed", name: "Boxed", kind: "ssh", target: "boxed", defaultCwd: "/srv/boxed", contained: true },
] };
const runsOn = (page, label = "Runs on") => field(page, label);
const offered = (page, label) => [...runsOn(page, label).options].map((o) => o.value);
const shown = (page, label) => [...runsOn(page, label).options].map((o) => o.textContent);

test("Runs on (T-35 S3): a template names this Core host, a registered machine or auto, by harness, and a save keeps it", async () => {
  let workspace = { version: 1, templates: [{ id: "r", label: "Reviewer", harness: "claude", routing: "fixed", machineId: "lab" }] };
  const page = mount((url, method, body) => {
    if (url.endsWith("/machines")) return [200, machineList];
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace, true)];
  });
  page.window.renderTemplates();
  const section = () => page.document.querySelector("#settings-executor-templates").textContent;
  await until(() => row(page, "Reviewer")?.querySelector(".settings-list-sub").textContent === "Claude Code · Pull request · Lab box", "its row names the machine");
  await openTemplate(page, "Reviewer");
  await until(() => runsOn(page)?.value === "lab" && offered(page).length === 4, "the saved machine, with the machines read");
  assert.deepEqual(offered(page), ["", "lab", "boxed", "auto"], "Claude Code: this Core host, each registered machine, and auto");
  assert.deepEqual(shown(page), ["This Core host", "Lab box", "Boxed", "Choose automatically"]);
  assert.match(section(), /Where its executors run\. A dispatch may name another machine\./);

  await type(page, "Runs with", "codex");
  assert.deepEqual(offered(page), ["", "lab", "auto"], "Codex: no machine that keeps its Agents contained");
  assert.equal(runsOn(page).value, "lab", "a machine Codex may run on stays chosen");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1 && /Saved\./.test(section()), "the save");
  assert.equal(puts(page)[0].body.templates[0].machineId, "lab", "a save keeps the machine it names");

  await type(page, "Runs on", "auto");
  assert.match(section(), /Core chooses at each dispatch: a machine with a free executor slot first, then the most spare Jobs memory, then CPU\. The task shows which it chose and why\./);
  button(page, "Save templates").click();
  await until(() => puts(page).length === 2 && /Saved\./.test(section()), "the second save");
  assert.equal(puts(page)[1].body.templates[0].machineId, "auto", "auto is saved as auto");

  await type(page, "Runs with", "opencode");
  assert.deepEqual(offered(page), [""], "OpenCode: this Core host only, no machine and no auto");
  assert.equal(runsOn(page).disabled, true);
  assert.match(section(), /OpenCode executors run on this Core host\./);
  button(page, "Save templates").click();
  await until(() => puts(page).length === 3, "the third save");
  assert.equal("machineId" in puts(page)[2].body.templates[0], false, "an OpenCode template names no machine");
  assert.deepEqual(page.errors, []);
});

test("Runs on (T-35 S3): a machine the list no longer has is shown as unknown and kept until changed", async () => {
  const workspace = { version: 1, templates: [{ id: "r", label: "Reviewer", harness: "claude", routing: "fixed", machineId: "gone" }] };
  const page = mount((url, method) => {
    if (url.endsWith("/machines")) return [200, machineList];
    if (method === "PUT") return [200, view(workspace)];
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  await openTemplate(page, "Reviewer");
  await until(() => runsOn(page)?.value === "gone" && offered(page).length === 5, "the unknown machine, with the machines read");
  assert.equal(runsOn(page).selectedOptions[0].textContent, "gone (not in the Machines list)");
  await type(page, "Label", "Lead reviewer");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.equal(puts(page)[0].body.templates[0].machineId, "gone", "kept until changed");
});

// #645 R1 1342ccdd: a machine still in the list that this harness cannot use
// is named, with why, rather than called unknown; a save keeps it.
test("Runs on (T-35 S3): a Codex template saved with a machine that keeps its Agents contained names that machine and why, and keeps it until changed", async () => {
  const workspace = { version: 1, templates: [{ id: "c", label: "Coder", harness: "codex", routing: "fixed", machineId: "boxed" }] };
  const page = mount((url, method) => {
    if (url.endsWith("/machines")) return [200, machineList];
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  await openTemplate(page, "Coder");
  await until(() => runsOn(page)?.value === "boxed" && offered(page).length === 4, "the saved machine, with the machines read");
  assert.deepEqual(offered(page), ["", "lab", "boxed", "auto"]);
  assert.equal(runsOn(page).selectedOptions[0].textContent, "Boxed (keeps Agents contained: no Codex)", "the machine is named with why Codex cannot run there");
  assert.ok(!shown(page).some((text) => /not in the Machines list/.test(text)), "it is not called unknown");
  await type(page, "Label", "Lead coder");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.equal(puts(page)[0].body.templates[0].machineId, "boxed", "kept until changed");
  assert.deepEqual(page.errors, []);
});

// #645 R1 e4931a53: the Machines list is read beside the templates. Until it
// is read a saved machine is just its id; a failed read says the list is
// unavailable; only a list that was read and lacks it calls it missing.
test("Runs on (T-35 S3): a saved machine reads as its id until the Machines list is read, by name once it is, and as unavailable when the read fails", async () => {
  const workspace = { version: 1, templates: [{ id: "r", label: "Reviewer", harness: "claude", routing: "fixed", machineId: "lab" }] };
  let answer;
  const later = new Promise((resolve) => { answer = resolve; });
  const page = mount((url) => (url.endsWith("/machines") ? later : [200, view(workspace)]));
  page.window.renderTemplates();
  await openTemplate(page, "Reviewer");
  await until(() => runsOn(page)?.value === "lab", "the saved machine, before the list");
  await tick();
  assert.deepEqual(shown(page), ["This Core host", "lab", "Choose automatically"], "before the list is read, the saved machine is named without saying it is missing");
  answer([200, machineList]);
  await until(() => offered(page).length === 4, "the machines read");
  assert.equal(runsOn(page).selectedOptions[0].textContent, "Lab box", "once the list is read, it is named");
  assert.deepEqual(page.errors, []);

  const failing = mount((url) => (url.endsWith("/machines") ? [503, { error: "machines are not available right now" }] : [200, view(workspace)]));
  failing.window.renderTemplates();
  await openTemplate(failing, "Reviewer");
  await until(() => runsOn(failing)?.value === "lab" && failing.calls.some((c) => c.url.endsWith("/machines")), "the saved machine, with the list asked for");
  await tick();
  await tick();
  assert.equal(runsOn(failing).selectedOptions[0].textContent, "lab (Machines list unavailable)", "a failed read says the list is unavailable");
  assert.deepEqual(failing.errors, []);
});

test("Runs on (T-35 S3) reads in Chinese (T-189)", async () => {
  const workspace = { version: 1, templates: [{ id: "r", label: "Reviewer", harness: "claude", routing: "fixed", machineId: "auto" }] };
  const page = mount((url) => [200, url.endsWith("/machines") ? machineList : view(workspace)]);
  page.window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: "zh-Hans" }));
  page.window.renderTemplates();
  await openTemplate(page, "Reviewer");
  await until(() => runsOn(page, "运行于")?.value === "auto" && offered(page, "运行于").length === 4, "the select, in Chinese");
  assert.deepEqual(shown(page, "运行于"), ["此 Core 主机", "Lab box", "Boxed", "自动选择"]);
  assert.match(page.document.querySelector("#settings-executor-templates").textContent, /Core 在每次派发时选择：先选有空闲执行者槽位的机器/);
  assert.deepEqual(page.errors, []);
});

test("each template has a page of its own (YN-8 S5b): opened from its row, an edit kept across pages, removed from its last card, saved as one list", async () => {
  let workspace = { version: 3, templates: [{ id: "dev", label: "Dev", harness: "codex", routing: "fixed" }, { id: "probe", label: "Probe", harness: "claude", routing: "fixed", deliveryMode: "none" }] };
  const page = mount((url, method, body) => {
    if (method === "PUT") workspace = { version: workspace.version + 1, templates: body.templates };
    return [200, view(workspace)];
  });
  page.window.renderTemplates();
  const section = () => page.document.querySelector("#settings-executor-templates");
  await until(() => rows(page).length === 2, "the list");
  assert.deepEqual(rowTitles(page), ["Dev", "Probe"]);
  assert.equal(row(page, "Probe").querySelector(".settings-list-sub").textContent, "Claude Code · No repository change · This Core host");
  assert.equal(field(page, "Label"), null, "the list shows no template's fields");
  assert.ok(field(page, "Start time limit (seconds)"), "the list keeps the start time limit");
  await openTemplate(page, "Dev");
  assert.equal(section().querySelector("h3").textContent, "Dev", "the page is titled by its template");
  assert.equal(field(page, "Start time limit (seconds)"), null, "the start time limit stays on the list");
  const legends = [...section().querySelectorAll(".executor-template legend")].map((l) => l.textContent);
  assert.deepEqual(legends, ["Name and purpose", "How it runs", "Delivery", "Steps", "Where it runs", "Instructions"], "the page's blocks in the design's order");
  const cards = [...section().querySelectorAll(".executor-template > .settings-group")];
  assert.match(cards.at(-1).textContent, /Remove this template/, "removing is on the last card");
  await type(page, "Label", "Developer");
  await back(page);
  assert.deepEqual(rowTitles(page), ["Developer", "Probe"], "the edit is kept on the list");
  assert.match(section().textContent, /Unsaved changes/);
  await openTemplate(page, "Probe");
  button(page, "Remove Probe").click();
  await until(() => rows(page).length === 1, "back on the list without it");
  assert.deepEqual(puts(page), [], "nothing saved by removing");
  button(page, "Save templates").click();
  await until(() => puts(page).length === 1, "the save");
  assert.deepEqual(puts(page)[0].body, { expectedVersion: 3, templates: [{ id: "dev", label: "Developer", harness: "codex", routing: "fixed" }] }, "the whole list, as edited");
  await until(() => /Saved\./.test(section().textContent), "saved");
  assert.deepEqual(page.errors, []);
});

// R-112 M7: a template's page says what Core holds its executors to, what applies only while routing does, and what is
// only told to them; words that say read only without the Read only level are said to hold nothing.
const readOnlyLevels = [
  { level: "read-only", label: "Read only", labelZh: "只读", codex: { permissionPreset: "read-only" }, claude: { permissionMode: "plan" }, opencode: null },
  { level: "ask", label: "Ask you first", labelZh: "先问你", codex: { permissionPreset: "ask" }, claude: { permissionMode: "default" }, opencode: null },
  { level: "auto", label: "Auto-approve", labelZh: "自动审批", codex: { permissionPreset: "auto" }, claude: { permissionMode: "auto" }, opencode: null },
];
const holdsOf = (page) => Object.fromEntries([...page.document.querySelectorAll(".executor-template-holds [data-holds]")]
  .map((group) => [group.dataset.holds, [...group.querySelectorAll("dd")].map((dd) => dd.textContent)]));
/** Templates answered with Core's levels, and routing `on` (a policy) or off. */
const holdsMount = (templates, on = true) => mount((url) => {
  if (url.includes("/routing/policy")) return [200, { version: 3, policy: { enabled: on, candidates: [], whenNone: "wait" }, limits: { candidates: 8 } }];
  return [200, { ...view({ version: 1, templates }), levels: readOnlyLevels }];
});

test("R-112 M7: a template's page sorts what Core holds, what applies with routing, and what is only told", async () => {
  const page = holdsMount([
    { id: "survey", label: "只读调查", whenToChoose: "Read-only survey of the code.", permissionLevel: "auto", tier: "strong", deliveryMode: "none",
      steps: [{ kind: "materials" }, { kind: "work" }, { kind: "gate", approver: "user" }, { kind: "result" }] },
    { id: "reader", label: "Reader", permissionLevel: "read-only", deliveryMode: "none" },
    { id: "fixed", label: "Fixed", harness: "claude", routing: "fixed", tier: "fast" },
  ]);
  page.window.renderTemplates();
  await until(() => rows(page).length === 3, "the list");
  assert.equal(row(page, "只读调查").querySelector(".settings-list-sub").textContent,
    "Follows routing · Strong work · Auto-approve · No repository change · This Core host", "a row names its kind of work");
  await openTemplate(page, "只读调查");
  await until(() => holdsOf(page).conditional?.[0]?.includes("(it is now)"), "routing read");
  assert.deepEqual(holdsOf(page), {
    held: ["Permissions: Auto-approve, which Core gives each tool as its own setting.", "Runs on: This Core host."],
    conditional: ["Tool, model and account: routing's order, while routing is on (it is now).",
      "Kind of work (Strong work): routing gives only a candidate that takes it, while routing is on."],
    told: ["When to choose it: for a lead choosing a template, and in its executors' dispatch materials.",
      "Delivery (No repository change) and steps: in its executors' materials. Core doesn't track or check them.",
      "Instructions: given to its executors with their task's materials.",
      "A gate step: Core checks only that its approval Ask is from this task's executor and names a gate step. It doesn't stop the executor going past it."],
  });
  assert.equal(page.document.querySelector(".executor-template-holds-title").textContent, "What its executors are held to");
  assert.match(page.document.querySelector(".executor-template-words").textContent,
    /^Its words say read only, but its permission isn't Read only: that is only a request, and nothing holds its executors to it\. For Core to hold it, choose Read only under Permissions/);
  assert.match(page.document.querySelector(".executor-steps-gate").textContent, /^A gate step: Core checks only that its approval Ask/, "said at its steps too");
  assert.match(page.document.querySelector(".executor-template").textContent,
    /One line a lead reads to choose this template\. Its executors find it in their dispatch materials too, not in their assignment mail\. Nothing checks it\./);
  assert.doesNotMatch(page.document.querySelector(".executor-template").textContent, /Not sent to the executor/);

  await back(page);
  await openTemplate(page, "Reader");
  assert.match(holdsOf(page).held[0], /^Permissions: Read only\. Core lists it only a fixed set of Yuzuno tools \(its task, Home, mail, reading Jobs\) and refuses any other call/);
  assert.match(holdsOf(page).held[0], /it writes no file, results\/ included, starts no Job and has no network\.$/);
  assert.equal(page.document.querySelector(".executor-template-words"), null, "Read only is held");
  assert.equal(page.document.querySelector(".executor-steps-gate"), null, "no gate in its default steps");

  await back(page);
  await openTemplate(page, "Fixed");
  assert.deepEqual(holdsOf(page), {
    held: ["Permissions: each tool's own default for new Agents.", "Runs with: always Claude Code, on this host's login.", "Runs on: This Core host."],
    told: ["When to choose it: for a lead choosing a template, and in its executors' dispatch materials.",
      "Delivery (Pull request) and steps: in its executors' materials. Core doesn't track or check them.",
      "Instructions: given to its executors with their task's materials.",
      "Kind of work (Fast work): told only, as a fixed template isn't routed."],
  }, "a fixed template has nothing conditional");
  assert.deepEqual(puts(page), [], "reading the pages saves nothing");
  assert.deepEqual(page.errors, []);
});

test("R-112 M7 in Chinese: routing off, and words that say 只读", async () => {
  const page = holdsMount([{ id: "survey", label: "只读调查", permissionLevel: "auto", tier: "strong", deliveryMode: "none" }], false);
  page.window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: "zh-Hans" }));
  page.window.renderTemplates();
  await until(() => rows(page).length === 1, "the list");
  assert.match(row(page, "只读调查").querySelector(".settings-list-sub").textContent, /^跟随路由 · 强活 · 自动审批 · /);
  await openTemplate(page, "只读调查");
  await until(() => holdsOf(page).conditional?.[0]?.includes("现在关着"), "routing read");
  const titles = [...page.document.querySelectorAll(".executor-template-holds dt")].map((dt) => dt.textContent);
  assert.deepEqual(titles, ["系统执行", "按条件生效", "文字约定，不检查"]);
  assert.equal(holdsOf(page).conditional[0], "运行环境、模型和账号：路由开着时按路由顺序选（现在关着：用新 Agent 的默认）。");
  assert.equal(holdsOf(page).conditional[1], "活的种类（强活）：路由开着时，只给接这类活的候选。");
  assert.match(page.document.querySelector(".executor-template-words").textContent, /^它的文字写着「只读」，但权限不是「只读」：这只是请求，没有任何机制约束执行者。/);
  assert.match(page.document.querySelector(".executor-template").textContent, /一行字，负责人据此选模板。执行者的派发材料里也有它，派发邮件正文里没有。Core 不据此检查什么。/);
  assert.deepEqual(page.errors, []);
});
