// R-102 (YN-284) PR 1, in Chromium against a real, isolated Core: New agent
// opens on its form and creates with a name alone; the form fits (Create
// in view without scrolling, no sideways overflow, "Make this … default"
// at its own size); More options folds model, effort and permissions and
// ends with Continue a session, which moves focus to Back and keeps the
// draft; switching machine refills the folder and says where it came from;
// the Agents made are Core's own records. Desktop 1440×900 and phone 390×844.
//
// The Core is the caller's: YUZUNO_BASE (its own data folder, port and HOME,
// no Codex: an Agent made here is recorded and shows offline, and no model
// runs). YUZUNO_LAB, when given, is the lab whose folders and SSH host
// (alias yn284-lab) .tmp/yn284/lab/run.sh made; without it the SSH steps are
// skipped. Screenshots and report.json go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_BASE=http://127.0.0.1:4498 YUZUNO_LAB=… YUZUNO_BROWSER_OUTPUT=… node tools/new-agent-form-check.mjs
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchBrowser } from "./browser-engine.mjs";

const base = process.env.YUZUNO_BASE;
assert.ok(base, "YUZUNO_BASE: an isolated Core");
assert.ok(!/:4317\b/.test(base), "not the Core on its usual port");
const lab = process.env.YUZUNO_LAB || "";
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT || "../target/new-agent-form");
await mkdir(output, { recursive: true });
const report = { base, lab: !!lab, checks: [], failures: [], errors: [], screenshots: [], created: [] };
const ok = (name, cond, detail) => {
  (cond ? report.checks : report.failures).push(detail === undefined ? name : { name, detail });
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};

async function api(path, body, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(base + "/api" + path, {
    method,
    headers: { "content-type": "application/json", "x-yuzuno-client": "desktop" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// ---- What the Workspace holds before the browser opens ----
const work = lab ? join(lab, "work") : null;
let sshMachine = null;
if (lab) {
  const machines = (await api("/machines")).machines;
  sshMachine = machines.find((m) => m.name === "Lab box") ??
    (await api("/machines", { name: "Lab box", target: "yn284-lab", codex: "codex", defaultCwd: join(lab, "remote/work") }));
}
const app = (await api("/projects")).projects.find((p) => p.name === "App") ??
  (await api("/projects", { name: "App", defaultDirs: work ? { local: join(work, "app") } : {} }));
report.setup = { machine: sshMachine?.id ?? null, project: app?.id ?? null };

const browser = await launchBrowser();
try {
  for (const [label, viewport, touch] of [["desktop", { width: 1440, height: 900 }, false], ["phone", { width: 390, height: 844 }, true]]) {
    const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: touch ? 2 : 1, reducedMotion: "reduce" });
    await context.addInitScript(() => localStorage.setItem("yuzuno.language", JSON.stringify({ language: "en" })));
    const page = await context.newPage();
    page.on("pageerror", (error) => report.errors.push(`${label}: ${error.message}`));
    const shot = async (name) => {
      const file = `${label}-${name}.png`;
      await page.screenshot({ path: join(output, file) });
      report.screenshots.push(file);
    };
    const dialog = page.locator('[role="dialog"]').last();
    const openNew = async () => {
      if (touch && !(await page.locator(".add-agent").isVisible().catch(() => false)))
        await page.locator(".phone-back").click().catch(() => {});
      await page.locator(".add-agent").first().click();
      await dialog.getByRole("button", { name: "Create agent", exact: true }).waitFor();
      await page.waitForTimeout(300);
    };
    const fits = () => page.evaluate(() => {
      const box = document.querySelector('[role="dialog"]');
      const create = [...box.querySelectorAll("button")].find((b) => b.textContent.trim() === "Create agent");
      const r = create.getBoundingClientRect();
      const d = box.getBoundingClientRect();
      return {
        createInView: r.top >= 0 && r.bottom <= window.innerHeight && r.bottom <= d.bottom + 1,
        createBottom: Math.round(r.bottom), viewport: window.innerHeight,
        dialogOverflowX: box.scrollWidth - box.clientWidth,
        pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
        scrolled: box.querySelector(".modal") ? 0 : (box.scrollTop || 0),
      };
    });

    await page.goto(base);
    await page.locator(".add-agent").first().waitFor({ timeout: 20_000 });

    // ---- Opens on the form; a name alone creates ----
    await openNew();
    const opened = await page.evaluate(() => {
      const box = document.querySelector('[role="dialog"]');
      return {
        tabs: box.querySelectorAll('[role="tablist"]').length,
        continueHead: !!box.querySelector(".create-continue-head"),
        fold: box.querySelector(".create-advanced-toggle")?.getAttribute("aria-expanded"),
        entryLast: (() => {
          const body = box.querySelector("#create-advanced-body");
          const rows = body ? body.querySelectorAll("button, fieldset, label") : [];
          return rows[rows.length - 1]?.classList.contains("create-continue-entry") ?? false;
        })(),
        focus: document.activeElement?.closest("label")?.textContent?.trim().slice(0, 4) ?? null,
      };
    });
    const first = await fits();
    await shot("1-new");
    ok(`${label}: New agent opens on its form, More options closed, Continue a session last in it, focus in Name`,
      opened.tabs === 0 && !opened.continueHead && opened.fold === "false" && opened.entryLast && opened.focus === "Name", opened);
    ok(`${label}: Create is in view without scrolling and nothing overflows sideways`,
      first.createInView && first.dialogOverflowX <= 1 && first.pageOverflowX <= 1, first);

    const name = `Lab ${label} ${Date.now() % 100000}`;
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    // No project: the folder is the Core host's default.
    const noProject = dialog.locator('[role="radiogroup"][aria-label="Project"] input[value=""]');
    if (await noProject.count()) await noProject.check({ force: true });
    await dialog.getByRole("button", { name: "Create agent", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
    const made = (await api("/workspace")).agents.find((a) => a.name === name);
    report.created.push(made && { id: made.id, name: made.name, harness: made.harness, cwd: made.cwd, projectId: made.projectId ?? null });
    ok(`${label}: a name alone creates the Agent in Core (Codex, the default folder, no project)`,
      !!made && made.harness === "codex" && (!work || made.cwd === work) && !made.projectId, report.created.at(-1));

    // ---- A project's folder, typed over: "Make this … default" at its own size ----
    await openNew();
    const projectChip = dialog.locator(`[role="radiogroup"][aria-label="Project"] input[value="${app.id}"]`);
    if (work && (await projectChip.count())) {
      await projectChip.check({ force: true });
      // By its label's first words: a note under the field (where the folder
      // came from) is part of the label, and so of the field's name.
      const folder = dialog.locator("label", { hasText: /^Working folder/ }).locator("input");
      await page.waitForFunction((want) => document.querySelector('[role="dialog"] input[value="' + want + '"]') !== null, join(work, "app"), { timeout: 5000 }).catch(() => {});
      const filled = await folder.inputValue();
      await folder.fill(join(work, "app-hotfix"));
      const remember = dialog.locator(".create-project-default");
      await remember.waitFor({ timeout: 5000 });
      const size = await remember.locator("input").evaluate((input) => {
        const r = input.getBoundingClientRect();
        return { width: Math.round(r.width), height: Math.round(r.height) };
      });
      await shot("2-typed-folder");
      ok(`${label}: the project fills its folder, and a folder typed over it offers Make this default with the box at its own size (≤ 24 px)`,
        filled === join(work, "app") && size.width <= 24, { filled, size });
      const sourceNote = await dialog.locator(".create-folder-source").count();
      ok(`${label}: a typed folder says nothing about where it came from`, sourceNote === 0, { sourceNote });
    }

    // ---- More options; Continue a session; Back keeps the draft ----
    await dialog.getByLabel("Name", { exact: true }).fill("Draft kept");
    await dialog.locator(".create-advanced-toggle").click();
    await page.waitForTimeout(200);
    await shot("3-more-options");
    const fold = await page.evaluate(() => ({
      summary: document.querySelector('[role="dialog"] .create-advanced-values')?.textContent ?? null,
      model: !!document.querySelector('[role="dialog"] [role="radiogroup"][aria-label="Model"]'),
      permissions: !!document.querySelector('[role="dialog"] [role="radiogroup"][aria-label="Permissions"]'),
    }));
    ok(`${label}: More options shows the model and permissions, and says their values while closed`,
      !!fold.summary && fold.permissions, fold);
    const afterFold = await fits();
    ok(`${label}: with More options open, Create stays in view (the actions stick) and nothing overflows`,
      afterFold.createInView && afterFold.dialogOverflowX <= 1 && afterFold.pageOverflowX <= 1, afterFold);
    await dialog.locator(".create-continue-entry").click();
    await dialog.locator(".create-continue-head").waitFor();
    const continued = await page.evaluate(() => ({
      focus: document.activeElement?.classList.contains("create-back") ?? false,
      source: document.querySelector('[role="dialog"] input[name="continue-source"]:checked')?.value ?? null,
      kept: document.querySelector('[role="dialog"] .create-draft-kept')?.textContent ?? null,
      form: !!document.querySelector('[role="dialog"] form.create-form')?.closest("[hidden]"),
    }));
    await shot("4-continue");
    ok(`${label}: Continue a session moves focus to Back, starts on Codex (the form's harness), says the draft is kept, and hides the form`,
      continued.focus && continued.source === "existing" && continued.kept === "Your draft “Draft kept” is kept" && continued.form, continued);
    await dialog.locator('.create-sources .choice-chip[data-value="claude"]').click();
    await page.waitForTimeout(400);
    await shot("5-continue-claude");
    await dialog.getByRole("button", { name: "Back to New agent", exact: true }).click();
    const back = await page.evaluate(() => ({
      name: document.querySelector('[role="dialog"] form.create-form input')?.value ?? null,
      focus: document.activeElement?.classList.contains("create-continue-entry") ?? false,
      fold: document.querySelector('[role="dialog"] .create-advanced-toggle')?.getAttribute("aria-expanded"),
    }));
    ok(`${label}: Back shows the form with the draft and the fold as they were, focus on Continue a session`,
      back.name === "Draft kept" && back.focus && back.fold === "true", back);

    // ---- Switching machine refills the folder and says where it came from ----
    if (sshMachine) {
      await dialog.locator('[role="radiogroup"][aria-label="Project"] input[value=""]').check({ force: true }).catch(() => {});
      await dialog.locator(`[role="radiogroup"][aria-label="Where to work"] input[value="${sshMachine.id}"]`).check({ force: true });
      await page.waitForTimeout(400);
      const there = await page.evaluate(() => ({
        folder: [...document.querySelectorAll('[role="dialog"] input')].find((i) => i.closest("label")?.textContent?.startsWith("Working folder"))?.value ?? null,
        note: document.querySelector('[role="dialog"] .create-folder-source')?.textContent ?? null,
        connection: document.querySelector('[role="dialog"] .last-check')?.textContent ?? null,
        // The login it uses: the plain row, or, once the machine's check read it, that login (YN-283).
        auth: document.querySelector('[role="dialog"] .create-machine-state :is(.create-auth, [data-sign-in="codex"], [data-claude-sign-in="create"])')?.textContent ?? null,
      }));
      await shot("6-ssh-machine");
      ok(`${label}: the SSH machine fills its own default folder, says so, and shows its connection line and the login it uses`,
        there.folder === join(lab, "remote/work") && /Lab box/.test(there.note ?? "") && !!there.connection && /Lab box/.test(there.auth ?? ""), there);
      await dialog.locator('[role="radiogroup"][aria-label="Where to work"] input[value="local"]').check({ force: true });
      await page.waitForTimeout(300);
      const home = await page.evaluate(() => ({
        folder: [...document.querySelectorAll('[role="dialog"] input')].find((i) => i.closest("label")?.textContent?.startsWith("Working folder"))?.value ?? null,
        connection: document.querySelector('[role="dialog"] .last-check')?.textContent ?? null,
      }));
      // The Core host's connection line shows only when its own check has something to say.
      const check = (await api("/machines")).machines.find((m) => m.id === "local")?.lastCheck ?? null;
      const problem = !!check && (!check.reachable || !!check.harnesses?.some((h) => h.supported && !h.found));
      ok(`${label}: back on the Core host, its folder comes back, and its connection line only if its check found a problem`,
        home.folder === work && (problem ? home.connection !== null : home.connection === null), { ...home, problem });
    }

    // ---- An ordinary opening starts on the form again ----
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    await openNew();
    const reopened = await page.evaluate(() => ({
      continueHead: !!document.querySelector('[role="dialog"] .create-continue-head'),
      fold: document.querySelector('[role="dialog"] .create-advanced-toggle')?.getAttribute("aria-expanded"),
    }));
    ok(`${label}: reopening starts on the form with More options closed`, !reopened.continueHead && reopened.fold === "false", reopened);
    await page.keyboard.press("Escape");
    await context.close();
  }
} finally {
  await browser.close();
}
ok("no page errors", report.errors.length === 0, report.errors);
await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
console.log(`${report.checks.length} passed, ${report.failures.length} failed`);
process.exit(report.failures.length ? 1 : 0);
