// R-102 follow-up #2 (YN-284): Browse… beside the working folder lists the
// chosen machine's folders, a page at a time, and fills in the one chosen.
// Show more adds the next page below; Up and the path bar come back to the
// folder just left, past the first page if need be; a failed read keeps what
// is listed and tries again; Cancel and Escape change nothing in the form.
// Fixture HTTP only, following Core's answer (core/src/folder_list.rs):
// pages of 500 by name, `after` and `through` by name. No Core.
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
const fixture = await mkdtemp(path.join(cache, "folder-picker-ui-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {RemoteCreateAgent} from ${JSON.stringify(path.join(root, "src/RemoteCreateAgent.tsx"))};
const root=createRoot(document.getElementById('root'));
window.renderCreate=(props)=>root.render(<RemoteCreateAgent {...props}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    plugins: [react()],
    build: { write: false, lib: { entry, name: "FolderPickerUI", formats: ["iife"] } },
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
const local = { id: "local", name: "Core host", kind: "local", defaultCwd: "/home/me/work" };
const lab = { id: "lab", name: "Lab box", kind: "ssh", target: "lab-box", codex: "codex", defaultCwd: "/srv/me" };
const defaults = {
  saved: {},
  builtIn: { harness: "codex", codexPermissionPreset: null, claudePermissionMode: "default" },
  effective: {
    harness: { value: "codex", source: "builtin" },
    codexPermissionPreset: { value: null, source: "builtin" },
    claudePermissionMode: { value: "default", source: "builtin" },
  },
};
const projects = [
  { id: "p1", name: "App", defaultDirs: { local: "/home/me/work/app" }, archivedAt: null },
  { id: "p2", name: "Notes", defaultDirs: {}, archivedAt: null },
];

// Two machines' folders. A folder's subfolders by name; `readable: false`
// is listed with No access; `denied` is refused when read (it changed since).
const big = Array.from({ length: 1240 }, (_, i) => ({ name: `f${String(i).padStart(4, "0")}` }));
const trees = {
  local: {
    home: "/home/me",
    dirs: {
      "/": [{ name: "home" }, { name: "srv" }],
      "/home": [{ name: "me" }],
      "/home/me": [{ name: "work" }, { name: "big" }, { name: ".config" }],
      "/home/me/.config": [],
      "/home/me/big": big,
      "/home/me/work": [
        { name: "app" }, { name: "Archive" }, { name: "docs" }, { name: "locked", readable: false },
        { name: "guarded" }, { name: "gone" }, { name: "app-link", link: true },
      ],
      "/home/me/work/app": [{ name: "src" }],
      "/home/me/work/app/src": [],
      "/home/me/work/Archive": [],
      "/home/me/work/docs": [],
      "/home/me/work/guarded": "denied",
    },
  },
  lab: {
    home: "/srv/me",
    dirs: {
      "/": [{ name: "srv" }],
      "/srv": [{ name: "me" }],
      "/srv/me": [{ name: "site" }, { name: ".venv" }, { name: "data" }],
      "/srv/me/site": [],
      "/srv/me/data": [],
      "/srv/me/.venv": [],
    },
  },
};
// Core's order: case folded, then as written.
const before = (a, b) => a.toLowerCase() < b.toLowerCase() || (a.toLowerCase() === b.toLowerCase() && a < b);
const refuse = (status, code, error) => ({ status, value: { error, code } });

function listFolders(machineId, ask, page) {
  if (page.offline.has(machineId))
    return refuse(502, "unreachable", "ssh: connect to host lab-box port 22: No route to host");
  const tree = trees[machineId];
  if (!tree) return refuse(404, "unknownMachine", "No such machine");
  const resolve = (given) => {
    const full = given === "~" ? tree.home : given.startsWith("~/") ? `${tree.home}${given.slice(1)}` : given;
    const at = full.length > 1 ? full.replace(/\/+$/, "") : full;
    // Each of big's folders is there, and empty.
    const dirs = tree.dirs[at] ?? (tree.dirs[at.replace(/\/[^/]+$/, "")] === big && big.some((d) => at.endsWith(`/${d.name}`)) ? [] : undefined);
    if (dirs === undefined) return { reason: "missing", path: at };
    if (dirs === "denied") return { reason: "denied", path: at };
    return { path: at, dirs };
  };
  const answer = (found) => {
    let all = found.dirs.map((d) => ({ ...d, ...(d.name.startsWith(".") ? { hidden: true } : {}) }));
    const hiddenCount = all.filter((d) => d.hidden).length;
    if (!ask.hidden) all = all.filter((d) => !d.hidden);
    all.sort((a, b) => (before(a.name, b.name) ? -1 : 1));
    const from = ask.after ? all.findIndex((d) => before(ask.after, d.name)) : 0;
    const start = from < 0 ? all.length : from;
    let end = Math.min(all.length, start + 500);
    const at = ask.through ? all.findIndex((d) => d.name === ask.through) : -1;
    if (at >= end) end = at + 1;
    const parts = found.path.split("/").filter(Boolean);
    const crumbs = [{ name: "/", path: "/" }, ...parts.map((name, i) => ({ name, path: `/${parts.slice(0, i + 1).join("/")}` }))];
    return {
      machineId,
      path: found.path,
      parent: crumbs.length > 1 ? crumbs.at(-2).path : null,
      home: tree.home,
      crumbs,
      entries: all.slice(start, end),
      total: all.length,
      hiddenCount,
      next: end < all.length && end > start ? all[end - 1].name : null,
      readAt: "2026-12-17T00:00:00Z",
    };
  };
  if (ask.fallbacks !== undefined || (!ask.path && !ask.child && !ask.after && !ask.through)) {
    const skipped = [];
    const tries = [...(ask.path ? [[ask.path, "path"]] : []), ...(ask.fallbacks ?? []).map((p) => [p, "fallback"]), [tree.home, "home"]];
    for (const [given, startedFrom] of tries) {
      const found = resolve(given);
      if (found.dirs) return { status: 200, value: { ...answer(found), startedFrom, skipped } };
      skipped.push({ path: given, reason: found.reason });
    }
  }
  const found = resolve(ask.child ? `${ask.path.replace(/\/$/, "")}/${ask.child}` : ask.path);
  if (found.reason === "missing") return refuse(404, "missing", `${found.path} is not there`);
  if (found.reason === "denied") return refuse(403, "denied", `Permission denied: ${found.path}`);
  return { status: 200, value: answer(found) };
}

function mount() {
  const calls = [];
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://isolated.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  const page = { window, document: window.document, calls, errors, created: [], closed: 0, offline: new Set(), failNext: null };
  window.fetch = async (url, init = {}) => {
    const body = init.body && JSON.parse(init.body);
    calls.push({ url, method: init.method || "GET", body });
    const answer = (status, value) => ({ ok: status < 400, status, headers: new window.Headers(), json: async () => value, text: async () => JSON.stringify(value) });
    const folders = url.match(/\/machines\/([^/]+)\/folders$/);
    if (folders) {
      if (page.failNext) {
        const { status, code, error } = page.failNext;
        page.failNext = null;
        return answer(status, { error, code });
      }
      const result = listFolders(decodeURIComponent(folders[1]), body, page);
      return answer(result.status, result.value);
    }
    if (url.includes("/agent-defaults")) return answer(200, defaults);
    if (url.endsWith("/machines")) return answer(200, { machines: [local, lab] });
    if (url.endsWith("/models")) return answer(200, { models: [{ id: "gpt", model: "gpt", displayName: "GPT" }] });
    if (url.endsWith("/agents") && init.method === "POST") return answer(200, { id: "new", ...body });
    return answer(200, {});
  };
  window.eval(bundle);
  page.render = async (extra = {}) => {
    window.renderCreate({
      open: true, close() { page.closed += 1; }, defaultCwd: "/home/me/work", disabled: false, projects,
      onCreated: (agent) => page.created.push(agent), ...extra,
    });
    await tick();
    await tick();
  };
  page.close = () => window.close();
  return page;
}
const q = (page, selector) => page.document.querySelector(selector);
const shown = (node) => !!node && !node.closest("[hidden]");
const group = (page, label) => page.document.querySelector(`[role="radiogroup"][aria-label="${label}"]`);
const picked = (page, label) => group(page, label)?.querySelector("input:checked")?.value;
async function pick(page, label, choice) {
  group(page, label).querySelector(`input[value="${choice}"]`).click();
  await tick();
}
const field = (page, label) => [...page.document.querySelectorAll("label")].find((l) => shown(l) && l.textContent.trim().startsWith(label))?.querySelector("input");
const folderField = (page) => field(page, "Working folder");
async function type(page, input, text) {
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value").set.call(input, text);
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  await tick();
}
async function click(node) {
  node.click();
  await tick();
}
const browse = (page) => q(page, ".create-browse");
const picker = (page) => q(page, ".folder-picker");
const rows = (page) => [...page.document.querySelectorAll(".folder-picker .folder-row")];
const row = (page, name) => q(page, `.folder-picker .folder-row[data-name="${name}"]`);
const more = (page) => q(page, ".folder-picker .folder-more-button");
const choose = (page) => q(page, ".folder-picker .folder-choose");
const pickerButton = (page, text) => [...page.document.querySelectorAll(".folder-picker button")].find((b) => b.textContent.trim() === text);
const asks = (page) => page.calls.filter((c) => /\/folders$/.test(c.url)).map((c) => c.body);
const lastAsk = (page) => asks(page).at(-1);
const listed = (page) => !!picker(page) && q(page, ".folder-region")?.dataset.state !== "loading" && !q(page, ".folder-picker .folder-loading");
async function open(page) {
  await click(browse(page));
  await until(() => listed(page), "the first folders");
}
async function key(page, node, name, extra = {}) {
  node.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...extra }));
  await tick();
}

test("Browse… lists the machine's folders where the field points; Choose fills in the folder you are in, and a project keeps it", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    assert.equal(folderField(page).value, "/home/me/work");
    assert.equal(browse(page).getAttribute("aria-label"), "Browse folders on Core host");
    assert.equal(browse(page).getAttribute("aria-haspopup"), "dialog");
    assert.equal(browse(page).textContent, "Browse…");
    assert.equal(browse(page).parentElement, folderField(page).closest("label").parentElement, "beside the field, on its line");

    await open(page);
    assert.deepEqual(lastAsk(page), { path: "/home/me/work", fallbacks: [], hidden: false }, "one opening, the field's folder first");
    assert.equal(q(page, ".folder-picker h2").textContent, "Choose a folder on Core host");
    assert.match(picker(page).textContent, /Read as the account the Agent runs as on the Core host\. Folders only; nothing is changed\./);
    assert.deepEqual(rows(page).map((r) => r.dataset.name), ["app", "app-link", "Archive", "docs", "gone", "guarded", "locked"], "folders only, by name, case folded");
    assert.equal(page.document.activeElement, rows(page)[0], "focus on the first folder");
    assert.equal(row(page, "locked").disabled, true);
    assert.match(row(page, "locked").textContent, /No access/);
    assert.equal(row(page, "app-link").getAttribute("aria-description"), "Link to a folder");
    assert.equal(q(page, ".folder-picker .folder-chosen code").textContent, "/home/me/work");
    assert.equal(more(page), null, "one page holds them all");

    // In, and the path bar from home.
    await click(row(page, "app"));
    await until(() => listed(page) && row(page, "src"), "app's folders");
    assert.deepEqual(lastAsk(page), { path: "/home/me/work", child: "app", hidden: false });
    assert.equal(page.document.activeElement, row(page, "src"));
    const crumbs = [...page.document.querySelectorAll(".folder-crumb-button")];
    assert.deepEqual(crumbs.map((c) => c.textContent), ["Home folder", "work", "app"], "from home as its icon");
    assert.equal(crumbs.at(-1).disabled, true);
    assert.equal(crumbs.at(-1).getAttribute("aria-current"), "location");

    // An empty folder can be chosen as it is.
    await click(row(page, "src"));
    await until(() => listed(page) && q(page, ".folder-empty"), "an empty folder");
    assert.equal(q(page, ".folder-empty").textContent, "No folders inside. You can choose this one.");
    assert.equal(choose(page).disabled, false);

    // Up comes back to the folder just left, focused.
    await click(q(page, ".folder-up"));
    await until(() => listed(page) && row(page, "src"), "back in app");
    assert.deepEqual(lastAsk(page), { path: "/home/me/work/app", through: "src", hidden: false });
    assert.equal(page.document.activeElement, row(page, "src"));
    // A step of the path bar does the same for the folder it leads back from.
    await click([...page.document.querySelectorAll(".folder-crumb-button")].find((c) => c.textContent === "Home folder"));
    await until(() => listed(page) && row(page, "work"), "home");
    assert.deepEqual(lastAsk(page), { path: "/home/me", through: "work", hidden: false });
    assert.equal(page.document.activeElement, row(page, "work"));
    await click(row(page, "work"));
    await until(() => listed(page) && row(page, "app"), "work again");
    await click(row(page, "app"));
    await until(() => listed(page) && row(page, "src"), "app again");

    await click(choose(page));
    assert.equal(picker(page), null, "closed");
    assert.equal(folderField(page).value, "/home/me/work/app");
    assert.equal(q(page, ".create-folder-source").textContent, "Chosen on Core host.");
    assert.equal(page.document.activeElement, browse(page), "focus back on Browse…");

    // A folder chosen is the user's: a project's default doesn't replace it.
    await pick(page, "Project", "p2");
    assert.equal(folderField(page).value, "/home/me/work/app");
    assert.equal(q(page, ".create-folder-source").textContent, "Chosen on Core host.");
    assert.ok(q(page, ".create-project-default"), "it may become Notes's default");
    await pick(page, "Project", "p1");
    assert.equal(folderField(page).value, "/home/me/work/app");
    assert.equal(q(page, ".create-project-default"), null, "already App's default there");

    await type(page, field(page, "Name"), "Kaze");
    page.document.querySelector("form").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
    await until(() => page.created.length === 1, "the Agent is created");
    assert.equal(page.calls.find((c) => c.method === "POST" && c.url.endsWith("/agents")).body.cwd, "/home/me/work/app");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("past a page, Show more adds the rest below; a folder there opens and is chosen, and Up comes back to it", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    await type(page, folderField(page), "~/big");
    await open(page);
    assert.deepEqual(lastAsk(page), { path: "~/big", fallbacks: ["/home/me/work"], hidden: false });
    assert.equal(rows(page).length, 500);
    assert.equal(more(page).textContent, "Show more (740 more)");

    await click(more(page));
    await until(() => rows(page).length === 1000, "the second page");
    assert.deepEqual(lastAsk(page), { path: "/home/me/big", after: "f0499", hidden: false });
    assert.equal(rows(page)[0].dataset.name, "f0000", "what was listed stays");
    assert.equal(page.document.activeElement, row(page, "f0500"), "focus on the first folder added");
    assert.equal(q(page, ".folder-picker [aria-live]").textContent, "500 more listed, 1000 of 1240");
    assert.equal(more(page).textContent, "Show more (240 more)");

    // A failed read keeps what is listed, says why and tries again.
    page.failNext = { status: 504, code: "timeout", error: "The machine took too long to answer" };
    await click(more(page));
    await until(() => q(page, ".folder-more-problem"), "the failure");
    assert.match(q(page, ".folder-more-problem").textContent, /Couldn’t read more folders\..*took too long/);
    assert.equal(rows(page).length, 1000);
    assert.equal(page.document.activeElement, pickerButton(page, "Try again"), "focus where Show more was");
    assert.equal(choose(page).disabled, false, "the folder shown can still be chosen");
    await click(pickerButton(page, "Try again"));
    await until(() => rows(page).length === 1240, "the last page");
    assert.equal(more(page), null, "all listed");

    // Keys: End reaches the last row, Home the first.
    await key(page, row(page, "f0500"), "End");
    assert.equal(page.document.activeElement, row(page, "f1239"));
    await key(page, page.document.activeElement, "Home");
    assert.equal(page.document.activeElement, row(page, "f0000"));

    await click(row(page, "f0777"));
    await until(() => listed(page) && q(page, ".folder-empty"), "f0777");
    assert.deepEqual(lastAsk(page), { path: "/home/me/big", child: "f0777", hidden: false });
    // Backspace goes up, through the folder just left, past the first page.
    assert.equal(page.document.activeElement, q(page, ".folder-region"), "no folder to focus: the list's region");
    await key(page, q(page, ".folder-region"), "Backspace");
    await until(() => listed(page) && row(page, "f0777"), "back in big");
    assert.deepEqual(lastAsk(page), { path: "/home/me/big", through: "f0777", hidden: false });
    assert.equal(rows(page).length, 778);
    assert.equal(page.document.activeElement, row(page, "f0777"), "focus on the folder just left");
    assert.equal(more(page).textContent, "Show more (462 more)");
    await click(row(page, "f0777"));
    await until(() => listed(page) && q(page, ".folder-empty"), "f0777 again");
    await click(choose(page));
    assert.equal(folderField(page).value, "/home/me/big/f0777");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a folder passed over is said; no access and a folder gone say how back; Cancel and Escape change nothing", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    await type(page, field(page, "Name"), "Mori");
    await type(page, folderField(page), "/nowhere");
    await open(page);
    assert.equal(q(page, ".folder-notice").textContent, "/nowhere isn’t on this machine, so this starts from the machine’s default folder.");
    assert.equal(q(page, ".folder-picker .folder-chosen code").textContent, "/home/me/work");

    await click(row(page, "guarded"));
    await until(() => q(page, ".folder-problem"), "the refusal");
    assert.equal(q(page, ".folder-problem").dataset.code, "denied");
    assert.match(q(page, ".folder-problem").textContent, /No permission to open \/home\/me\/work\/guarded\./);
    assert.equal(choose(page).disabled, true);
    await click(pickerButton(page, "Back to /home/me/work"));
    assert.ok(row(page, "guarded"), "the folder listed is back");
    assert.equal(choose(page).disabled, false);

    await click(row(page, "gone"));
    await until(() => q(page, ".folder-problem"), "a folder gone");
    assert.equal(q(page, ".folder-problem").dataset.code, "missing");
    assert.match(q(page, ".folder-problem").textContent, /\/home\/me\/work\/gone is no longer there\./);
    await click(pickerButton(page, "Back to /home/me/work"));

    await click(pickerButton(page, "Cancel"));
    assert.equal(picker(page), null);
    assert.equal(folderField(page).value, "/nowhere", "the field as it was");
    assert.equal(field(page, "Name").value, "Mori", "and the draft");
    assert.equal(page.document.activeElement, browse(page));

    await open(page);
    await click(row(page, "docs"));
    await until(() => listed(page) && q(page, ".folder-empty"), "docs");
    await key(page, page.document.activeElement, "Escape");
    assert.equal(picker(page), null, "Escape closes the picker");
    assert.ok(q(page, ".create-dialog"), "not the form under it");
    assert.equal(page.closed, 0);
    assert.equal(folderField(page).value, "/nowhere");
    assert.equal(field(page, "Name").value, "Mori");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("on an SSH machine Browse… names it; offline says so and tries again; hidden folders on request; another machine points it there", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    await pick(page, "Where to work", "lab");
    assert.equal(folderField(page).value, "/srv/me");
    assert.equal(browse(page).getAttribute("aria-label"), "Browse folders on Lab box");

    page.offline.add("lab");
    await click(browse(page));
    await until(() => q(page, ".folder-problem"), "the machine unreachable");
    assert.ok(page.calls.filter((c) => /\/folders$/.test(c.url)).every((c) => c.url.endsWith("/machines/lab/folders")));
    assert.equal(q(page, ".folder-problem").dataset.code, "unreachable");
    assert.match(q(page, ".folder-problem").textContent, /Can’t reach Lab box.*No route to host.*Try again, or close this and type the path in the form/);
    assert.match(picker(page).textContent, /Read over SSH as the account the Agent runs as there\./);
    assert.equal(choose(page).disabled, true);
    page.offline.delete("lab");
    await click(pickerButton(page, "Try again"));
    await until(() => listed(page) && row(page, "site"), "the machine's folders");
    assert.deepEqual(rows(page).map((r) => r.dataset.name), ["data", "site"]);

    const toggle = q(page, ".folder-hidden-toggle input");
    assert.equal(q(page, ".folder-hidden-toggle").textContent, "Show hidden folders (1)");
    await click(toggle);
    await until(() => listed(page) && row(page, ".venv"), "hidden folders");
    assert.deepEqual(lastAsk(page), { path: "/srv/me", hidden: true });
    assert.equal(row(page, ".venv").dataset.hidden, "true");
    await click(row(page, "site"));
    await until(() => listed(page) && q(page, ".folder-empty"), "site");
    await click(choose(page));
    assert.equal(folderField(page).value, "/srv/me/site");
    assert.equal(q(page, ".create-folder-source").textContent, "Chosen on Lab box.");

    await pick(page, "Where to work", "local");
    assert.equal(folderField(page).value, "/home/me/work", "another machine fills in its own folder");
    assert.equal(browse(page).getAttribute("aria-label"), "Browse folders on Core host");
    await open(page);
    assert.ok(page.calls.filter((c) => /\/folders$/.test(c.url)).at(-1).url.endsWith("/machines/local/folders"));
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("closing the dialog closes the picker; reopening starts from the field again", async () => {
  const page = mount();
  try {
    await page.render();
    await until(() => picked(page, "Harness") === "codex", "the default harness");
    await open(page);
    await page.render({ open: false });
    assert.equal(picker(page), null);
    await page.render();
    assert.equal(picker(page), null, "the form, not the picker");
    await open(page);
    assert.deepEqual(lastAsk(page), { path: "/home/me/work", fallbacks: [], hidden: false });
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});
