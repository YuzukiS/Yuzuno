// R-133 (YN-312, the approved design v2, task result 17145): a Project's page on a wide screen. Run through
// request-conversation-check.mjs --wide, so the real page entered from Home, its dock and its mocked API are those of
// the conversation checks, with a classic scrollbar (Chromium's own, not hidden). R-102 to R-105 are the request card
// cases (request-card-cases.mjs); three more here: R-106 with neither progress nor outputs, R-107 with a long plan, a
// long unbroken word and five files, R-108 with six PRs delivered.
// At page widths (inside Home's gutters and scrollbar) of 1180, 1245, 1249, 1250, 1277, 1463, 1465, 1530, 1934, 1936, 2043,
// 2200 and 2800, in both views, and on a 940 px window and a 390 px phone:
//  - the page's columns (clamp(300px, 23.5%, 480px) and 18 px), the dock's field and the Conversation in line with the
//    request column, bubbles at most 810 px, nothing sideways (wide-layout-geometry.mjs);
//  - each card as wide as the column, nothing past its border; from 1100 px of card, one with progress or outputs in
//    two parts, the words up to 56em, the side from the top; steps and up to four files or outputs from 1460 px;
//  - the bar's focus ring whole inside a wide card, its steps hidden from assistive technology.
// YUZUNO_WIDE_MEASURE=1 only measures and takes the screenshots, for a build before R-133 (nothing is asserted).
import assert from "node:assert/strict";
import { addCardCases } from "./request-card-cases.mjs";
import { checkLayout, measureLayout } from "./wide-layout-geometry.mjs";

const measureOnly = process.env.YUZUNO_WIDE_MEASURE === "1";
const SWEEP = [1180, 1245, 1249, 1250, 1277, 1463, 1465, 1530, 1934, 1936, 2043, 2200, 2800];
export const wideRuns = [
  { name: "zh-light", language: "zh-Hans", theme: "light", phone: false, viewport: { width: 1600, height: 1000 }, widths: SWEEP },
  { name: "en-dark", language: "en", theme: "dark", phone: false, viewport: { width: 1600, height: 1000 }, widths: [1250, 1530, 2200, 2800] },
  { name: "zh-940", language: "zh-Hans", theme: "light", phone: false, viewport: { width: 940, height: 1000 }, widths: null },
  { name: "zh-390", language: "zh-Hans", theme: "light", phone: true, viewport: { width: 390, height: 844 }, widths: null },
];

const LONG_WORD = "superlongunbrokenidentifier_".repeat(6);

export function addWideCases(data, helpers) {
  addCardCases(data, helpers);
  const { section, request, node, follow, desk, leadBy, bind, who, ownerOf, at } = helpers;
  // R-106: routed, its task begun, nothing to show beside its words.
  {
    const s = section("yn-306", "status", "空状态的请求", 6, ownerOf("l"), "刚开始，还没有进度条或交付物。", { card: bind("YN-306", "空状态", "l") });
    s.status = { asOf: at(6), validFor: 3600, stale: false };
    data.sections.push(s);
    data.requests.requests.push(request(106, 20, "没有进度也没有交付物", [{ sectionId: s.id, key: s.key, title: s.title, live: true, responsible: who("l"),
      prs: { items: [] }, task: { id: "YN-306", status: "doing", archived: false, progress: "刚开始阅读材料。", progressAt: at(6), progressBy: leadBy, blocker: null } }]));
  }
  // R-107: a long plan, a long word in its progress and five files in its status.
  {
    const progress = `第一版布局已就位，正在逐档核对宽度：${LONG_WORD}，之后补齐窄屏与报告页的回归截图，再整理成一个 PR 交给负责人审查。`;
    const s = section("yn-307", "status", "很长的进度和文件", 3, ownerOf("l"), progress, { card: bind("YN-307", "长内容", "l") });
    s.status = { asOf: at(3), validFor: 3600, stale: false };
    s.body.elements.body.props.summary.progress = "steps";
    s.body.elements.body.children.push("steps", "files");
    const steps = ["读设计说明与现有样式", "页面两栏与输入框对齐", "宽卡分区与侧区内容", `核对 ${LONG_WORD}`, "窄屏与报告页回归", "整理截图和数值", "提交 PR 并订阅 CI"];
    s.body.elements.steps = node("Plan", { title: "工作进度", steps: steps.map((text, i) => ({ id: `w${i}`, text, state: i < 2 ? "done" : i === 2 ? "doing" : i === 3 ? "blocked" : "todo" })) });
    s.attachments = ["layout-1250.html", "layout-1530.html", "layout-2200.html", "layout-2800.html", "notes.txt"].map((name) => ({
      name, kind: "text", mime: name.endsWith("html") ? "text/html" : "text/plain", size: 600, snapshot: true, mayChange: false, takenAt: at(3),
    }));
    s.body.elements.files = node("Attachments", { items: s.attachments.map(({ name }) => ({ name })) });
    data.sections.push(s);
    data.requests.requests.push(request(107, 30, `很长的标题，用来看换行与截断：${LONG_WORD}`, [{ sectionId: s.id, key: s.key, title: s.title, live: true,
      responsible: who("l"), prs: { items: [] }, task: { id: "YN-307", status: "doing", archived: false, progress, progressAt: at(3), progressBy: leadBy, blocker: null } }], {
      replies: [follow(2, 8, `宽屏下这一段要能读完整：${LONG_WORD}`)],
      notes: [{ n: 1, note: "收到，按定稿做，窄屏保持原样。", by: desk, at: at(7), replyTo: [2] }],
    }));
  }
  // R-108: six PRs delivered.
  {
    const s = section("yn-308", "report", "六个 PR 的交付", 4, ownerOf("l"), "六个 PR 都已合入。", { card: bind("YN-308", "六个 PR", "l", "done"), version: 3 });
    s.body.elements.body.props.summary.progress = "steps";
    s.body.elements.body.children.push("steps");
    s.body.elements.steps = node("Plan", { title: "工作进度", steps: Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, text: `切片 ${i + 1}`, state: "done", prs: [1300 + i] })) });
    const pulls = Array.from({ length: 6 }, (_, i) => ({ kind: "pr", title: `第 ${i + 1} 个切片：一个说明它做了什么的标题`, number: 1300 + i,
      repository: "example/atlas", url: `https://example.test/pull/${1300 + i}`, note: null, since: at(4) }));
    const links = pulls.map((pr) => ({ number: pr.number, title: pr.title, repository: pr.repository, url: pr.url, state: "merged", mergedAt: at(4), installed: false }));
    data.sections.push(s);
    data.requests.requests.push(request(108, 50, "六个 PR 的交付", [{ sectionId: s.id, key: s.key, title: s.title, live: true, responsible: who("l"),
      prs: { items: links }, task: { id: "YN-308", status: "done", archived: false, progress: "六个切片都已合入。", progressAt: at(4), progressBy: leadBy, blocker: null },
      result: { id: "r108", status: "done", reportedAt: at(4), reportedBy: desk },
      deliverables: { resultId: "r108", reportedAt: at(4), reportedBy: desk, items: pulls } }], {
      state: "ended", deliveredAt: at(4), reopenedBy: null,
    }));
  }
}

export async function checkWide({ run, page, shot, result, pass }) {
  const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  page.setDefaultTimeout(5000);
  await page.evaluate(() => document.fonts.ready);
  await settle();
  const height = run.viewport.height;
  // The window that gives the page `target` px inside Home's gutters and scrollbar.
  const fit = async (target) => {
    for (let i = 0; i < 4; i++) {
      const { content, window } = await page.evaluate(() => ({ content: document.querySelector(".project-home").clientWidth, window: innerWidth }));
      if (content === target) return;
      await page.setViewportSize({ width: window + target - content, height });
      await page.waitForTimeout(120);
      await settle();
    }
    throw new Error(`no window gives a page of ${target} px`);
  };
  const view = async (tab) => {
    await page.locator(`.project-view-tabs [data-tab="${tab}"]`).click();
    await page.waitForFunction((tab) => document.querySelector(".project-home[data-view]")?.dataset.view === tab, tab);
    await page.waitForTimeout(250);
    await settle();
  };
  const tabs = await page.locator(".project-view-tabs [data-tab]").evaluateAll((all) => all.map((el) => el.dataset.tab));
  const requests = tabs.find((tab) => tab !== "chat");
  const measure = async (label) => {
    const facts = await page.evaluate(measureLayout);
    if (measureOnly) return { width: facts.content.width, viewport: facts.viewport, scrollbar: facts.scrollbar, facts };
    return checkLayout(facts, label);
  };
  const widths = run.widths ?? [await page.evaluate(() => document.querySelector(".project-home").clientWidth)];
  result.wide = [];
  for (const target of widths) {
    if (run.widths) await fit(target);
    const label = `${run.name}@${target}`;
    await page.locator(".home-view").evaluate((el) => el.scrollTo(0, 0));
    await settle();
    const requestsView = await measure(label);
    await shot(`${target}-requests`);
    if (!measureOnly) {
      assert.ok(run.phone || requestsView.scrollbar > 0, `${label}: a classic scrollbar takes its gutter from the page: ${JSON.stringify(requestsView)}`);
      pass(`${label}: the columns, the dock's field and every card as the design measures them`, requestsView);
    }
    // The cards further down, with the page scrolled to them.
    for (const n of [102, 107, 108]) {
      const block = page.locator(`[data-request-block="${n}"]`);
      if (!(await block.count())) continue;
      await block.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await settle();
      await shot(`${target}-r${n}`, block);
    }
    await view("chat");
    const chat = await measure(`${label} Conversation`);
    await shot(`${target}-conversation`);
    if (!measureOnly) pass(`${label}: the Conversation and the dock's field as wide as the request column`, chat);
    await view(requests);
    result.wide.push({ target, requests: requestsView, chat });
  }
  if (measureOnly || run.phone) return;
  // The bar's focus ring is whole inside a wide card, as on a narrower one (the card clips what goes past it).
  const block = page.locator('[data-request-block="107"]');
  await block.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await settle();
  const bar = block.locator(".request-look .request-progress");
  await bar.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const ring = await bar.evaluate((el) => {
    const style = getComputedStyle(el), box = el.getBoundingClientRect(), card = el.closest(".request-block").getBoundingClientRect();
    const reach = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    return { focused: document.activeElement === el, visible: el.matches(":focus-visible"), outline: style.outlineStyle, reach,
      inside: box.left - reach >= card.left && box.right + reach <= card.right && box.top - reach >= card.top };
  });
  assert.ok(ring.focused && ring.visible && ring.outline !== "none" && ring.inside, JSON.stringify(ring));
  await shot("focus-r107", block);
  pass(`${run.name}: the bar takes the focus from the keyboard, its ring whole inside the wide card`, ring);
}
