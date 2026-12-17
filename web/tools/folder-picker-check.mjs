// R-102 follow-up #2 (YN-284) PR 2, in Chromium against a real, isolated
// Core and a local temporary SSH host: Browse… beside the working folder
// lists the chosen machine's real folders, a page at a time, and fills in
// the one chosen. 1,240 folders read page by page with Show more; a folder
// past the first page entered, chosen and come back to with Up; no access,
// a folder passed over, an offline machine; Cancel and Escape leave the form
// as it was; an Agent created in the folder chosen. Desktop 1440×900 and
// phone 390×844.
//
// Real: the Core (YUZUNO_BASE, its own data folder, port and HOME), the Core
// host's file system, and the SSH machine read through sshd with Core's own
// helper (YUZUNO_LAB: .tmp/yn284/lab/run.sh, aliases yn284-lab and
// yn284-gone). One failure is put in by the browser: a Show more that fails
// once (the request aborted), so its Try again can be seen; the retry reads
// the real Core. Screenshots and report.json go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_BASE=http://127.0.0.1:4498 YUZUNO_LAB=… YUZUNO_BROWSER_OUTPUT=… node tools/folder-picker-check.mjs
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchBrowser } from "./browser-engine.mjs";

const base = process.env.YUZUNO_BASE;
assert.ok(base, "YUZUNO_BASE: an isolated Core");
assert.ok(!/:4317\b/.test(base), "not the Core on its usual port");
const lab = process.env.YUZUNO_LAB;
assert.ok(lab, "YUZUNO_LAB: the lab's folders and SSH host");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT || "../target/folder-picker");
await mkdir(output, { recursive: true });
const report = { base, checks: [], failures: [], errors: [], screenshots: [], created: [], api: {} };
const ok = (name, cond, detail) => {
  (cond ? report.checks : report.failures).push(detail === undefined ? name : { name, detail });
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};

async function call(path, body, headers = {}, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(base + "/api" + path, {
    method,
    headers: { "content-type": "application/json", "x-yuzuno-client": "desktop", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let value = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    value = text;
  }
  return { status: response.status, value };
}
async function api(path, body) {
  const { status, value } = await call(path, body);
  if (status >= 400) throw new Error(`${path}: ${status} ${JSON.stringify(value)}`);
  return value;
}

// The lab's folders, in this order, whatever else Core may have put there.
const inOrder = (names, want) => want.every((n, i) => names.indexOf(n) >= 0 && (i === 0 || names.indexOf(n) > names.indexOf(want[i - 1])));
const work = join(lab, "work");
const remote = join(lab, "remote");
const stub = join(lab, "bin/codex");
// ---- The Workspace: an SSH machine through the lab's sshd, one that can't be reached, a project ----
const machines = (await api("/machines")).machines;
const sshMachine = machines.find((m) => m.name === "Lab SSH") ??
  (await api("/machines", { name: "Lab SSH", target: "yn284-lab", codex: stub, defaultCwd: join(remote, "work") }));
const goneMachine = machines.find((m) => m.name === "Gone box") ??
  (await api("/machines", { name: "Gone box", target: "yn284-gone", codex: stub, defaultCwd: "/srv/gone" }));
const app = (await api("/projects")).projects.find((p) => p.name === "App") ??
  (await api("/projects", { name: "App", defaultDirs: { local: join(work, "app") } }));
report.setup = { ssh: sshMachine.id, gone: goneMachine.id, project: app.id };

// ---- The interface itself, as the page calls it, and its boundary ----
{
  const folders = (id, body, headers) => call(`/machines/${encodeURIComponent(id)}/folders`, body, headers);
  const pages = [];
  let at = await folders("local", { path: join(work, "big") });
  pages.push(at.value);
  while (at.value?.next) {
    at = await folders("local", { path: join(work, "big"), after: at.value.next });
    pages.push(at.value);
  }
  const counts = pages.map((p) => p?.entries?.length);
  const names = pages.flatMap((p) => p?.entries?.map((e) => e.name) ?? []);
  report.api.localBig = { counts, total: pages[0]?.total, nexts: pages.map((p) => p?.next) };
  ok("Core host: 1,240 folders come as 500, 500 and 240, each once, in order", counts.join() === "500,500,240" &&
    new Set(names).size === 1240 && names[0] === "f0000" && names.at(-1) === "f1239" && pages[0].total === 1240, report.api.localBig);

  const through = await folders("local", { path: join(work, "big"), through: "f0777" });
  ok("Core host: through a name past the first page lists from the start to it", through.value?.entries?.length === 778 &&
    through.value.entries.at(-1).name === "f0777" && through.value.next === "f0777", { n: through.value?.entries?.length, next: through.value?.next });

  const sshPages = [];
  at = await folders(sshMachine.id, { path: join(remote, "big") });
  sshPages.push(at);
  while (at.value?.next) {
    at = await folders(sshMachine.id, { path: join(remote, "big"), after: at.value.next });
    sshPages.push(at);
  }
  report.api.sshBig = { statuses: sshPages.map((p) => p.status), counts: sshPages.map((p) => p.value?.entries?.length), total: sshPages[0].value?.total };
  ok("SSH machine: through sshd and Core's helper, the same 500, 500 and 240", report.api.sshBig.counts.join() === "500,500,240" &&
    report.api.sshBig.total === 1240, report.api.sshBig);

  const sshWork = await folders(sshMachine.id, { path: join(remote, "work") });
  report.api.sshWork = sshWork.value;
  ok("SSH machine: folders only, hidden ones counted, not listed", sshWork.status === 200 &&
    sshWork.value.entries.map((e) => e.name).join() === "data,site" && sshWork.value.hiddenCount === 1, sshWork.value);
  const sshOpen = await folders(sshMachine.id, { path: join(remote, "nowhere"), fallbacks: [join(remote, "locked")] });
  ok("SSH machine: an opening passes over a folder not there and one it may not open, to home", sshOpen.status === 200 &&
    sshOpen.value.startedFrom === "home" && sshOpen.value.path === join(lab, "remote-home") &&
    sshOpen.value.skipped?.map((s) => s.reason).join() === "missing,denied", sshOpen.value);
  const sshDenied = await folders(sshMachine.id, { path: join(remote, "locked") });
  const localDenied = await folders("local", { path: join(work, "locked") });
  ok("a folder this account may not open: 403 denied, on either machine", sshDenied.status === 403 && sshDenied.value?.code === "denied" &&
    localDenied.status === 403 && localDenied.value?.code === "denied", { ssh: sshDenied, local: localDenied });
  const gone = await folders(goneMachine.id, { path: "/srv/gone" });
  report.api.gone = gone;
  ok("a machine that can't be reached: 502 unreachable with ssh's reason", gone.status === 502 && gone.value?.code === "unreachable" &&
    /22285|refused|connect/i.test(gone.value?.error ?? ""), gone);

  const boundary = {
    agentCredential: await folders("local", { path: work }, { authorization: "Bearer not-a-page" }),
    noClientHeader: await folders("local", { path: work }, { "x-yuzuno-client": "" }),
    otherOrigin: await folders("local", { path: work }, { origin: "http://elsewhere.example" }),
    unknownMachine: await folders("no-such-machine", { path: "/" }),
    nameNotPath: await folders("local", { path: work, child: "../work" }),
    unknownField: await folders("local", { path: work, files: true }),
  };
  report.api.boundary = Object.fromEntries(Object.entries(boundary).map(([k, v]) => [k, { status: v.status, code: v.value?.code ?? null }]));
  ok("only the user's page may ask: an Agent credential, a page without the desktop header and another origin are refused",
    boundary.agentCredential.status === 403 && boundary.noClientHeader.status >= 400 && boundary.otherOrigin.status >= 400, report.api.boundary);
  ok("an unknown machine is 404, a path where a name goes is badName, an unknown field badRequest",
    boundary.unknownMachine.status === 404 && boundary.nameNotPath.value?.code === "badName" && boundary.unknownField.value?.code === "badRequest", report.api.boundary);
}

const browser = await launchBrowser();
try {
  for (const [label, viewport, touch] of [["desktop", { width: 1440, height: 900 }, false], ["phone", { width: 390, height: 844 }, true]]) {
    const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: touch ? 2 : 1, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("yuzuno.language", JSON.stringify({ language: "en" })));
    const page = await context.newPage();
    page.on("pageerror", (error) => report.errors.push(`${label}: ${error.message}`));
    // One Show more fails once, put in here; everything else reaches Core.
    let failNextMore = false;
    await page.route("**/api/machines/*/folders", async (route) => {
      const body = route.request().postDataJSON();
      if (failNextMore && body?.after) {
        failNextMore = false;
        return route.abort("failed");
      }
      return route.continue();
    });
    const shot = async (name) => {
      const file = `${label}-${name}.png`;
      await page.screenshot({ path: join(output, file) });
      report.screenshots.push(file);
    };
    const createDialog = page.locator(".create-dialog");
    const picker = page.locator(".folder-picker");
    const folderInput = createDialog.getByLabel("Working folder", { exact: true });
    const browse = createDialog.locator(".create-browse");
    const rows = picker.locator(".folder-row");
    const row = (name) => picker.locator(`.folder-row[data-name="${name}"]`);
    const more = picker.locator(".folder-more-button");
    const choose = picker.locator(".folder-choose");
    const settled = () => page.waitForFunction(() => {
      const region = document.querySelector(".folder-picker .folder-region");
      return region && region.dataset.state !== "loading" && !document.querySelector(".folder-picker .folder-loading");
    }, null, { timeout: 70_000 });
    const focused = () => page.evaluate(() => document.activeElement?.dataset?.name ?? document.activeElement?.className ?? null);
    const openNew = async () => {
      if (touch && !(await page.locator(".add-agent").isVisible().catch(() => false)))
        await page.locator(".phone-back").click().catch(() => {});
      await page.locator(".add-agent").first().click();
      await createDialog.getByRole("button", { name: "Create agent", exact: true }).waitFor();
      await page.waitForTimeout(300);
    };
    const openPicker = async () => {
      await browse.click();
      await picker.waitFor();
      await settled();
    };
    const machine = (id) => createDialog.locator(`[role="radiogroup"][aria-label="Where to work"] input[value="${id}"]`).check({ force: true });

    await page.goto(base);
    await page.locator(".add-agent").first().waitFor({ timeout: 20_000 });
    await openNew();
    const draft = `Draft ${label}`;
    await createDialog.getByLabel("Name", { exact: true }).fill(draft);

    // ---- Browse… on the folder's line ----
    const line = await page.evaluate(() => {
      const button = document.querySelector(".create-dialog .create-browse");
      const input = [...document.querySelectorAll(".create-dialog input")].find((i) => i.closest("label")?.textContent?.startsWith("Working folder"));
      const b = button.getBoundingClientRect();
      const i = input.getBoundingClientRect();
      return { label: button.getAttribute("aria-label"), sameLine: Math.abs(b.bottom - i.bottom) <= 2, height: Math.round(b.height), inputHeight: Math.round(i.height) };
    });
    await shot("1-form");
    ok(`${label}: Browse… sits on the folder's line, as tall as the field${touch ? " and at least 44 px" : ""}, named for the Core host`,
      line.label === "Browse folders on Core host" && line.sameLine && Math.abs(line.height - line.inputHeight) <= 2 && (!touch || line.height >= 44), line);

    // ---- The Core host's real folders ----
    assert.equal(await folderInput.inputValue(), work);
    await openPicker();
    const local = await page.evaluate(() => ({
      title: document.querySelector(".folder-picker h2")?.textContent,
      names: [...document.querySelectorAll(".folder-picker .folder-row")].map((r) => r.dataset.name),
      locked: document.querySelector('.folder-picker .folder-row[data-name="locked"]')?.disabled ?? null,
      lockedTag: document.querySelector('.folder-picker .folder-row[data-name="locked"] .folder-tag')?.textContent ?? null,
      link: document.querySelector('.folder-picker .folder-row[data-name="app-link"]')?.getAttribute("aria-description") ?? null,
      hiddenToggle: document.querySelector(".folder-picker .folder-hidden-toggle")?.textContent ?? null,
      fills: document.querySelector(".folder-picker .folder-chosen code")?.textContent ?? null,
      focus: document.activeElement?.dataset?.name ?? null,
    }));
    await shot("2-core-host");
    ok(`${label}: the Core host's folders, by name, without the file; a link marked, a closed folder without access, .cache counted`,
      local.title === "Choose a folder on Core host" && inOrder(local.names, ["app", "app-hotfix", "app-link", "Archive", "big", "docs", "locked"]) &&
      !local.names.some((n) => n.startsWith(".") || n === "notes.txt") &&
      local.locked === true && local.lockedTag === "No access" && local.link === "Link to a folder" &&
      local.hiddenToggle === "Show hidden folders (1)" && local.fills === work && local.focus === "app", local);
    if (!touch) {
      const box = await picker.boundingBox();
      ok(`${label}: the picker is a box over the form`, !!box && box.width <= 562 && box.width >= 400, box);
    } else {
      const fit = await page.evaluate(() => {
        const box = document.querySelector(".folder-picker").getBoundingClientRect();
        const chooseBox = document.querySelector(".folder-picker .folder-choose").getBoundingClientRect();
        return { top: Math.round(box.top), bottom: Math.round(box.bottom), height: innerHeight, chooseBottom: Math.round(chooseBox.bottom), overflowX: document.documentElement.scrollWidth - innerWidth };
      });
      ok(`${label}: the picker takes the screen with Choose in view and nothing sideways`, fit.bottom <= fit.height && fit.chooseBottom <= fit.bottom && fit.overflowX <= 1, fit);
    }

    // ---- 1,240 folders: Show more, then past the first page and back ----
    await row("big").click();
    await settled();
    const first = { rows: await rows.count(), more: await more.textContent() };
    await shot("3-first-page");
    ok(`${label}: a big folder lists its first 500 and Show more says how many more`, first.rows === 500 && /Show more \(740 more\)/.test(first.more), first);
    await more.click();
    await page.waitForFunction(() => document.querySelectorAll(".folder-picker .folder-row").length === 1000, null, { timeout: 70_000 });
    const second = { first: await rows.first().getAttribute("data-name"), focus: await focused(), said: await picker.locator("[aria-live]").textContent() };
    ok(`${label}: Show more adds the next 500 below, focus on the first added, said aloud`,
      second.first === "f0000" && second.focus === "f0500" && second.said === "500 more listed, 1000 of 1240", second);
    failNextMore = true;
    await more.click();
    await picker.locator(".folder-more-problem").waitFor({ timeout: 10_000 });
    const failed = await page.evaluate(() => {
      const line = document.querySelector(".folder-picker .folder-more-problem");
      const region = document.querySelector(".folder-picker .folder-region").getBoundingClientRect();
      const box = line.getBoundingClientRect();
      return {
        rows: document.querySelectorAll(".folder-picker .folder-row").length,
        text: line.textContent,
        choose: !document.querySelector(".folder-picker .folder-choose").disabled,
        focus: document.activeElement === line.querySelector("button"),
        inView: box.top >= region.top - 1 && box.bottom <= region.bottom + 1,
      };
    });
    await shot("4-more-failed");
    ok(`${label}: a Show more that fails keeps the 1,000 listed and offers Try again, in view and focused; the folder shown can still be chosen`,
      failed.rows === 1000 && /Couldn’t read more folders\./.test(failed.text) && failed.choose && failed.focus && failed.inView, failed);
    await picker.locator(".folder-more-problem button").click();
    await page.waitForFunction(() => document.querySelectorAll(".folder-picker .folder-row").length === 1240, null, { timeout: 70_000 });
    ok(`${label}: Try again reads the rest from Core; all 1,240 listed, Show more gone`, (await more.count()) === 0, { rows: await rows.count() });
    await shot("5-all-listed");

    await row("f0777").scrollIntoViewIfNeeded();
    await row("f0777").click();
    await settled();
    const inside = { empty: await picker.locator(".folder-empty").textContent(), fills: await picker.locator(".folder-chosen code").textContent() };
    ok(`${label}: a folder past the first page opens; empty, it can be chosen as it is`,
      inside.empty === "No folders inside. You can choose this one." && inside.fills === join(work, "big/f0777"), inside);
    await picker.locator(".folder-up").click();
    await settled();
    const back = { rows: await rows.count(), focus: await focused(), more: await more.textContent().catch(() => null) };
    await shot("6-up-past-first-page");
    ok(`${label}: Up comes back to f0777, past the first page, focused, with Show more for the rest`,
      back.rows === 778 && back.focus === "f0777" && /462 more/.test(back.more ?? ""), back);
    await row("f0777").click();
    await settled();
    await choose.click();
    await picker.waitFor({ state: "detached" });
    const chosen = {
      folder: await folderInput.inputValue(),
      note: await createDialog.locator(".create-folder-source").textContent(),
      focus: await page.evaluate(() => document.activeElement?.classList.contains("create-browse") ?? false),
      name: await createDialog.getByLabel("Name", { exact: true }).inputValue(),
    };
    await shot("7-chosen");
    ok(`${label}: Choose fills in the folder, says it was chosen there, keeps the draft, focus back on Browse…`,
      chosen.folder === join(work, "big/f0777") && chosen.note === "Chosen on Core host." && chosen.focus && chosen.name === draft, chosen);

    // ---- A project doesn't replace a folder chosen ----
    await createDialog.locator(`[role="radiogroup"][aria-label="Project"] input[value="${app.id}"]`).check({ force: true });
    await page.waitForTimeout(200);
    ok(`${label}: choosing a project keeps the folder chosen and offers to make it the project's default`,
      (await folderInput.inputValue()) === join(work, "big/f0777") && (await createDialog.locator(".create-project-default").count()) === 1);
    await createDialog.locator('[role="radiogroup"][aria-label="Project"] input[value=""]').check({ force: true });

    // ---- The path bar; Cancel and Escape leave the form as it was ----
    await openPicker();
    await picker.locator(".folder-crumb-button", { hasText: /^work$/ }).click();
    await settled();
    ok(`${label}: a step of the path bar lists that folder, focus on the one it leads back from`, (await focused()) === "big", { focus: await focused() });
    await row("docs").click();
    await settled();
    await picker.getByRole("button", { name: "Cancel", exact: true }).click();
    await picker.waitFor({ state: "detached" });
    ok(`${label}: Cancel changes nothing`, (await folderInput.inputValue()) === join(work, "big/f0777"));
    await openPicker();
    ok(`${label}: Browse… opens again where the field points`, (await picker.locator(".folder-chosen code").textContent()) === join(work, "big/f0777"));
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "detached" });
    ok(`${label}: Escape closes only the picker, the form and its draft as they were`,
      (await createDialog.count()) === 1 && (await folderInput.inputValue()) === join(work, "big/f0777") &&
      (await createDialog.getByLabel("Name", { exact: true }).inputValue()) === draft);

    // ---- A folder typed by hand: the picker starts there, or says why it couldn't ----
    await folderInput.fill(join(work, "locked"));
    await openPicker();
    const skipped = { notice: await picker.locator(".folder-notice").textContent(), fills: await picker.locator(".folder-chosen code").textContent() };
    await shot("8-passed-over");
    ok(`${label}: a typed folder it may not open is passed over, and it says so`,
      skipped.notice === `No permission to open ${join(work, "locked")}, so this starts from the machine’s default folder.` && skipped.fills === work, skipped);
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "detached" });
    ok(`${label}: the typed folder stays as typed`, (await folderInput.inputValue()) === join(work, "locked"));

    // ---- The SSH machine, through sshd ----
    await machine(sshMachine.id);
    await page.waitForTimeout(400);
    ok(`${label}: the SSH machine's own folder, and Browse… names it`,
      (await folderInput.inputValue()) === join(remote, "work") && (await browse.getAttribute("aria-label")) === "Browse folders on Lab SSH");
    await openPicker();
    const ssh = await page.evaluate(() => ({
      title: document.querySelector(".folder-picker h2")?.textContent,
      description: document.querySelector(".folder-picker p")?.textContent,
      names: [...document.querySelectorAll(".folder-picker .folder-row")].map((r) => r.dataset.name),
    }));
    ok(`${label}: over SSH, its folders, said as read by its SSH account`,
      ssh.title === "Choose a folder on Lab SSH" && /over SSH/.test(ssh.description ?? "") && ssh.names.join() === "data,site", ssh);
    await picker.locator(".folder-hidden-toggle input").check();
    await settled();
    ok(`${label}: hidden folders listed when asked`, (await row(".venv").count()) === 1);
    await shot("9-ssh");
    await picker.locator(".folder-up").click();
    await settled();
    ok(`${label}: up over SSH comes back to work, focused`, (await focused()) === "work", { focus: await focused() });
    await row("big").click();
    await settled();
    await more.click();
    await page.waitForFunction(() => document.querySelectorAll(".folder-picker .folder-row").length === 1000, null, { timeout: 70_000 });
    await more.click();
    await page.waitForFunction(() => document.querySelectorAll(".folder-picker .folder-row").length === 1240, null, { timeout: 70_000 });
    await row("r1100").scrollIntoViewIfNeeded();
    await row("r1100").click();
    await settled();
    await choose.click();
    await picker.waitFor({ state: "detached" });
    const sshChosen = { folder: await folderInput.inputValue(), note: await createDialog.locator(".create-folder-source").textContent() };
    await shot("10-ssh-chosen");
    ok(`${label}: over SSH, 1,240 folders read page by page, the third page's r1100 chosen`,
      sshChosen.folder === join(remote, "big/r1100") && sshChosen.note === "Chosen on Lab SSH.", sshChosen);

    // ---- A machine that can't be reached ----
    await machine(goneMachine.id);
    await page.waitForTimeout(300);
    await browse.click();
    await picker.locator(".folder-problem").waitFor({ timeout: 70_000 });
    const offline = { code: await picker.locator(".folder-problem").getAttribute("data-code"), text: await picker.locator(".folder-problem").textContent(), choose: await choose.isEnabled() };
    await shot("11-offline");
    ok(`${label}: an unreachable machine says so with ssh's reason and Try again; nothing to choose`,
      offline.code === "unreachable" && /Can’t reach Gone box/.test(offline.text) && /Try again, or close this/.test(offline.text) &&
      /Connection refused|port 22285/.test(offline.text) && !/远程/.test(offline.text) && !offline.choose, offline);
    await picker.getByRole("button", { name: "Try again" }).click();
    await picker.locator(".folder-problem").waitFor({ timeout: 70_000 });
    ok(`${label}: Try again asks the machine again`, (await picker.locator(".folder-problem").getAttribute("data-code")) === "unreachable");
    await picker.getByRole("button", { name: "Cancel", exact: true }).click();
    await picker.waitFor({ state: "detached" });

    // ---- Created where it was chosen ----
    await machine("local");
    await page.waitForTimeout(300);
    await openPicker();
    await row("app").click();
    await settled();
    await row("src").click();
    await settled();
    await choose.click();
    await picker.waitFor({ state: "detached" });
    const name = `Picked ${label} ${Date.now() % 100000}`;
    await createDialog.getByLabel("Name", { exact: true }).fill(name);
    await createDialog.getByRole("button", { name: "Create agent", exact: true }).click();
    await createDialog.waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
    const made = (await api("/workspace")).agents.find((a) => a.name === name);
    report.created.push(made && { id: made.id, name: made.name, cwd: made.cwd, machine: made.remote?.machine?.id ?? "local" });
    ok(`${label}: the Agent is created in Core in the folder chosen`, made?.cwd === join(work, "app/src"), report.created.at(-1));

    if (!touch) {
      // On the SSH machine too: Core checks the folder chosen there as it creates.
      await openNew();
      await machine(sshMachine.id);
      await page.waitForTimeout(400);
      await openPicker();
      await row("site").click();
      await settled();
      await choose.click();
      await picker.waitFor({ state: "detached" });
      const sshName = `Picked SSH ${Date.now() % 100000}`;
      await createDialog.getByLabel("Name", { exact: true }).fill(sshName);
      await createDialog.getByRole("button", { name: "Create agent", exact: true }).click();
      await createDialog.waitFor({ state: "detached", timeout: 70_000 }).catch(() => {});
      const sshMade = (await api("/workspace")).agents.find((a) => a.name === sshName);
      const error = sshMade ? null : await createDialog.locator('[role="alert"]').allTextContents().catch(() => []);
      report.created.push(sshMade ? { id: sshMade.id, name: sshMade.name, cwd: sshMade.cwd, machine: sshMade.remote?.machine?.id ?? null } : { name: sshName, error });
      ok(`${label}: on the SSH machine, the Agent is created in the folder chosen there`, sshMade?.cwd === join(remote, "work/site"), report.created.at(-1));
      if (!sshMade) await page.keyboard.press("Escape");
    }
    await context.close();
  }
} finally {
  await browser.close();
}
ok("no page errors", report.errors.length === 0, report.errors);
await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
console.log(`${report.checks.length} passed, ${report.failures.length} failed`);
process.exit(report.failures.length ? 1 : 0);
