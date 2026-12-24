// R-105, design B, and R-113 (design A): the line under the bar and its popup of outcomes only. Run through
// request-conversation-check.mjs --cards so the real project page, touch gestures and mocked API are identical to the
// conversation acceptance checks.
import assert from "node:assert/strict";

export const cardRuns = [1360, 1180, 390, 320].flatMap((width) =>
  ["zh-Hans", "en"].flatMap((language) => ["light", "dark"].map((theme) => ({
    name: `${language === "en" ? "en" : "zh"}-${width}-${theme}`, language, theme, phone: width < 400,
    viewport: { width, height: width === 320 ? 720 : 900 },
  }))));

/** Four states of the approved comparison, shown together so that a movement or a shared toggle affects another card. */
export function addCardCases(data, { section, request, node, follow, desk, leadBy, bind, who, ownerOf, at }) {
  const cases = [
    [105, "本批 UI 改动", "侧栏已改好，四种宽度的检查全部通过。等你放行，三项改动合开一个 PR。"],
    [104, "本批 UI 改动 · 检查中断", "副标题已移除，浏览器没能启动。缩短临时目录路径，再验证四种宽度。"],
    [103, "本批 UI 改动 · Checking the sidebar at narrow widths", "项目名已居中，正在验证窄栏的计数和折叠。"],
    [102, "简化「新建 Agent」界面", "表单和目录选择器已合入，主分支检查通过。随下一版 Core 发布，日常版暂未生效。"],
  ];
  for (const [n, title, progress] of cases) {
    const merged = n === 102;
    const task = `YN-${n + 182}`, key = task.toLowerCase(), state = merged ? "done" : "doing";
    const s = section(key, merged ? "report" : "status", merged ? "新建 Agent 设计" : title, merged ? 12 : 4, ownerOf("l"), progress,
      { card: bind(task, title, "l", state) });
    if (!merged) s.status = { asOf: at(4), validFor: 3600, stale: false };
    // R-103 is R-112 as the user saw it (R-113): two steps in progress at once, the first with a long title.
    const names = merged ? ["新建表单", "目录浏览"] : n === 103 ? ["长对话滚动", LONG_STEP, "侧栏标题"] : ["长对话滚动", "交付物分行", "侧栏标题"];
    s.body.elements.body.props.summary.progress = "steps";
    s.body.elements.body.children.push("steps");
    s.body.elements.steps = node("Plan", { title: "工作进度", steps: names.map((text, i) => ({
      id: `step${i}`, text, state: n === 103 ? (i ? "doing" : "done") : i < 2 || n === 105 ? "done" : n === 104 ? "blocked" : "doing",
      ...(merged ? { prs: [1208 + i] } : {}),
    })) });
    const links = merged ? ["简化新建表单", "浏览并选择工作目录"].map((title, i) => ({
      number: 1208 + i, title, repository: "example/atlas", url: `https://example.test/pull/${1208 + i}`, state: "merged", mergedAt: at(2), installed: false,
    })) : [];
    const card = { sectionId: s.id, key, title, live: true, responsible: who("l"), prs: { items: links },
      task: { id: task, status: state, archived: false, progress, progressAt: at(1), progressBy: leadBy, blocker: null } };
    if (merged) {
      s.version = 8;
      card.result = { id: "r102", status: "done", reportedAt: at(2), reportedBy: desk };
      card.deliverables = { resultId: "r102", reportedAt: at(2), reportedBy: desk, items: [
        ...links.map((pr) => ({ ...pr, kind: "pr", note: null, since: at(2) })),
        { kind: "report", key, sectionId: s.id, title: s.title, state: "live", version: 8, currentVersion: 8, since: at(12) },
      ] };
    }
    if (n === 105) {
      s.attachments = ["sidebar-light.png", "narrow-dark.png", "request-preview.html"].map((name) => ({
        name, kind: name.endsWith("png") ? "image" : "text", mime: name.endsWith("png") ? "image/png" : "text/html",
        size: 800, snapshot: true, mayChange: false, takenAt: at(4),
      }));
      s.body.elements.body.children.push("screens");
      s.body.elements.screens = node("Attachments", { items: s.attachments.map(({ name }) => ({ name })) });
    }
    const m = merged ? 3 : 2;
    const r = request(n, 40, title, [card], {
      ...(merged ? { state: "ended", deliveredAt: at(2), reopenedBy: null } : {}),
      replies: [follow(m, 5, merged ? "批准设计，交付实现。" : "把图里的 Project Home 字样去掉。", merged ? [] : ["aaa1.png"])],
      notes: [{ n: 1, note: merged ? "新建时默认只需填名字，工作目录可以直接浏览选择。" : "保留房子图标和点击入口，去掉项目名下的副标题。",
        by: desk, at: at(3), replyTo: [m] }],
    });
    data.sections.push(s);
    data.requests.requests.push(r);
    data.updates[n] = { items: [merged ? "新建表单验证通过。" : "长对话滚动和交付物分行已验证。",
      merged ? "正在核对目录选择器。" : "正在调整项目名和图标对齐。", progress].map((text, i) =>
      ({ task, kind: "progress", seq: i + 1, text, at: at([13, 8, 1][i]), by: leadBy, status: null })), more: [] };
  }
}

/** A step title longer than its line on any width (R-113 §2.2): cut to the line, its count never cut. */
const LONG_STEP = "盘点 14 个模板的字段与文案，并核对每一项在中英文界面里的实际显示与截断位置";

export async function checkCards({ run, page, block, tap, shot, result, reads, pass }) {
  const menu = page.locator(".request-progress-menu");
  // R-113: the popup of R-103, two steps in progress; its button is the bar and the line under it.
  const request = block(103);
  const button = request.locator("button.request-progress");
  const output = (n) => block(n).locator(".request-output");
  const toggle = (n) => output(n).locator(".request-output-toggle");
  const layout = () => request.evaluate((el) => {
    const rect = (e) => e.getBoundingClientRect();
    const card = rect(el);
    const next = [...document.querySelectorAll(".request-block")].find((b) => rect(b).top >= card.bottom);
    return { height: card.height, foot: rect(el.querySelector(".request-block-foot")).top - card.top,
      next: next && rect(next).top - card.top };
  });
  const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const focus = (locator) => locator.evaluate((el) => document.activeElement === el);
  const closed = async () => {
    await menu.waitFor({ state: "detached", timeout: 2500 });
    assert.equal(await button.getAttribute("aria-expanded"), "false");
  };
  const placement = async (up) => {
    await settle();
    const panel = await menu.boundingBox(), anchor = await button.boundingBox();
    const gap = up ? anchor.y - panel.y - panel.height : panel.y - anchor.y - anchor.height;
    assert.ok(gap > 0 && gap < 9, JSON.stringify({ anchor, panel, up }));
    assert.ok(panel.x >= 0 && panel.y >= 0 && panel.x + panel.width <= run.viewport.width + 1 &&
      panel.y + panel.height <= run.viewport.height + 1, JSON.stringify(panel));
    assert.ok(Math.abs(panel.x + panel.width - anchor.x - anchor.width) <= 1 || panel.x <= 9);
    return { anchor, panel, gap };
  };
  const placeButton = async (above) => {
    await button.evaluate((el, above) => {
      const home = el.closest(".home-view");
      const box = el.getBoundingClientRect();
      const target = above ? Math.min(home.getBoundingClientRect().bottom - 30, innerHeight - 90) : innerHeight * .4;
      home.scrollTop += box.bottom - target;
    }, above);
    await settle();
  };
  page.setDefaultTimeout(5000);
  await page.evaluate(() => document.fonts.ready);
  await settle();
  for (const n of [105, 104, 103, 102]) {
    const b = block(n);
    await b.scrollIntoViewIfNeeded();
    await settle();
    await shot(`r${n}-current`, b);
    const bounds = await b.evaluate((el) => {
      const box = (selector) => el.querySelector(selector).getBoundingClientRect();
      const r = el.getBoundingClientRect(), q = box('[data-look="follow"]'), output = box(".request-output");
      const over = [...el.querySelectorAll(".request-block-title, .request-look, .request-progress, .request-bar, .request-output, .request-look-item, .request-next, .request-block-foot")]
        .filter((node) => node.getBoundingClientRect().width && (node.getBoundingClientRect().left < r.left - 1 ||
          node.getBoundingClientRect().right > r.right + 1 || node.scrollWidth > node.clientWidth + 1)).map((node) => node.className);
      const now = box(".request-headline"), bar = box(".request-progress");
      // R-113 §2.2: the line under the bar is one line inside the button; its title cut, the count and the waiting word whole.
      const line = el.querySelector(".request-bar-now");
      const part = (selector) => line?.querySelector(selector)?.getBoundingClientRect() ?? null;
      const title = line?.querySelector(".request-bar-now-title");
      const lineFacts = line && {
        oneLine: line.getBoundingClientRect().height <= parseFloat(getComputedStyle(line).lineHeight) * 1.5,
        inButton: line.getBoundingClientRect().right <= bar.right + 1 && line.getBoundingClientRect().left >= bar.left - 1,
        whole: [part(".request-bar-now-more"), part(".request-bar-now-state")].every((p) => !p || p.right <= line.getBoundingClientRect().right + 1),
        cut: title.scrollWidth > title.clientWidth + 1,
        text: line.textContent.trim(),
      };
      const row = box(".request-block-now");
      return { over, width: r.width, output: output.width, right: r.right - output.right, beside: output.left >= q.right - 1,
        after: output.top >= box('[data-look="project"]').bottom, separate: bar.left >= now.right || bar.top >= now.bottom,
        titleFits: el.querySelector(".request-block-title").scrollHeight <= el.querySelector(".request-block-title").clientHeight + 1,
        line: lineFacts, progress: { left: bar.left - row.left, width: bar.width, row: row.width },
        // The card's content box, which its container queries read.
        container: el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight) };
    });
    assert.deepEqual(bounds.over, [], JSON.stringify({ n, bounds }));
    assert.ok(bounds.separate && bounds.titleFits && bounds.right > 0 && bounds.right <= 20, JSON.stringify(bounds));
    assert.ok(run.phone ? bounds.after && bounds.output < bounds.width - 32 : bounds.beside, JSON.stringify(bounds));
    assert.equal(await b.locator('[data-look="follow"] + [data-look="project"]').count(), 1);
    assert.ok(await b.locator('[data-look="now"]').isVisible(), "a newer progress update survives delivery");
    if (n === 103 || n === 104) {
      assert.ok(bounds.line && bounds.line.oneLine && bounds.line.inButton && bounds.line.whole, JSON.stringify({ n, line: bounds.line }));
      assert.match(bounds.line.text, n === 103 ? (run.language === "en" ? /\+1 in progress$/ : /另 1 项在做$/)
        : run.language === "en" ? /^Waiting on a condition ·\s*侧栏标题$/ : /^等条件 ·\s*侧栏标题$/, JSON.stringify(bounds.line));
    } else assert.equal(bounds.line, null, `R-${n}: all done, no line`);
    // A narrow card: the bar and its line take a row of their own at the card's width (R-113 §2.2).
    if (bounds.container < 720) assert.ok(bounds.progress.left <= 1 && bounds.progress.width >= bounds.progress.row - 1, JSON.stringify({ n, bounds }));
    result.facts[n] = bounds;
  }
  assert.ok(result.facts[103].line.cut, "the long step is cut to its line");
  assert.ok(await block(102).locator('[data-action="confirm"]').isVisible());
  assert.equal(await block(103).locator(".request-next").count(), 0, "R-113 §2.4: the step in progress is not said again on the left");
  assert.equal(await output(102).locator('[data-item="pr"]:visible').count(), 2);
  assert.equal(await output(105).locator(".home-card-file:visible").count(), 2);
  pass("Four cards keep their title, progress, reply, actions and right-aligned outputs inside the card; the line under the bar is one line");
  assert.equal(reads.some((r) => r.run === run.name && r.updates === 103), false);
  await placeButton(false);
  const before = await layout();
  assert.ok(before.next > 0, "the following request is measured");
  if (run.phone) await tap(button);
  else {
    await button.focus();
    await page.keyboard.press("ArrowDown");
  }
  // R-113 §2.3 (A): it opens on the outcomes, the list focused, nothing read; the steps the line counts lit.
  await menu.locator(".request-outcomes li").first().waitFor();
  assert.ok(await focus(menu.locator('.request-progress-content[role="region"]')));
  assert.equal(await menu.locator(".request-progress-switch, .request-recent, [aria-pressed]").count(), 0);
  assert.equal(reads.some((r) => r.run === run.name && r.updates === 103), false, "the popup reads nothing");
  assert.deepEqual(await menu.locator(".request-outcomes strong").allTextContents(), ["长对话滚动", LONG_STEP, "侧栏标题"]);
  assert.equal(await menu.locator('.request-outcomes li[aria-current="step"] strong').textContent(), LONG_STEP);
  assert.equal(await menu.locator(".request-outcomes li[data-now]").count(), 2);
  const words = await menu.locator(".request-outcomes li strong + span").evaluateAll((els) =>
    els.map((el) => el.getClientRects().length === 1 && el.getBoundingClientRect().height < 2 * parseFloat(getComputedStyle(el).lineHeight)));
  assert.ok(words.every(Boolean), "a state word is never cut in two");
  const history = menu.locator(".request-progress-foot .talk-link");
  assert.equal((await history.textContent()).trim(), run.language === "en" ? "Progress history →" : "查看进展记录 →");
  result.facts.historyHeight = (await history.boundingBox()).height;
  if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) assert.ok(result.facts.historyHeight >= 44, "a touch target");
  result.facts.below = await placement(false);
  assert.deepEqual(await layout(), before);
  await shot("outcomes");
  await page.keyboard.press("Escape");
  await closed();
  assert.ok(await focus(button));
  assert.deepEqual(await layout(), before);
  result.facts.layout = before;
  pass("The popup opens on the outcomes, focused, reading nothing; Escape and focus return leave the card and next request in place");
  await placeButton(true);
  await tap(button);
  await menu.locator(".request-outcomes li").first().waitFor();
  result.facts.above = await placement(true);
  await shot("above");
  await placeButton(false);
  await placement(false);
  await tap(menu.locator(".request-progress-head button"));
  await closed();
  assert.ok(await focus(button));
  await placeButton(false);
  await tap(button);
  await tap(request.locator(".request-block-n"));
  await closed();
  await placeButton(false);
  await tap(button);
  await button.evaluate((el) => {
    const home = el.closest(".home-view");
    home.scrollTop += el.getBoundingClientRect().top - home.getBoundingClientRect().bottom - 5;
  });
  await closed();
  await placeButton(false);
  if (!run.phone) {
    // Shift+Tab from the list reaches its close button, and from there leaves at the bar; Tab from its last stop too.
    await tap(button);
    await page.keyboard.press("Shift+Tab");
    assert.ok(await focus(menu.locator(".request-progress-head button")));
    await page.keyboard.press("Shift+Tab");
    await closed();
    assert.ok(await focus(button));
    await tap(button);
    await menu.locator(".request-progress-foot .talk-link").focus();
    await page.keyboard.press("Tab");
    await closed();
    assert.ok(await focus(button));
  }
  assert.deepEqual(await layout(), before);
  pass("The popup flips, follows the trigger and closes on outside press, close button or keyboard boundary");
  await tap(toggle(105));
  assert.equal(await output(105).locator(".home-card-file:visible").count(), 3);
  assert.equal(await toggle(102).getAttribute("aria-expanded"), "false");
  assert.ok(await output(105).locator(".request-output-input button").isVisible());
  await shot("r105-all", block(105));
  await tap(output(105).locator(".home-card-file").first());
  await page.locator('[role="dialog"] img[src*="sidebar-light.png"]').waitFor();
  await page.keyboard.press("Escape");
  await page.locator('[role="dialog"]').waitFor({ state: "hidden" });
  await tap(toggle(102));
  assert.equal(await output(102).locator(".request-look-item:visible").count(), 3);
  assert.ok(await output(102).locator('[data-item="report"] [data-step="report"]').isVisible());
  assert.equal(await toggle(105).getAttribute("aria-expanded"), "true");
  await shot("r102-all", block(102));
  await page.evaluate(() => { window.open = (url) => { window.openedPull = url; }; });
  await tap(output(102).locator('[data-item="pr"] button').first());
  assert.equal(await page.evaluate(() => window.openedPull), "https://example.test/pull/1208");
  pass("Preview image opens, input stays separate, PR and versioned report actions belong to their own rows");
  // R-113 §2.3: Progress history closes the popup and lands, once its tasks' updates are read, on the progress the
  // first look shows, in this request's conversation.
  await placeButton(false);
  await tap(button);
  await tap(menu.locator(".request-progress-foot .talk-link"));
  await closed();
  await request.locator('.request-thread > [data-update="progress:YN-285:1"]').waitFor();
  const target = request.locator('.request-thread > li[data-who="progress"][data-now]');
  await settle();
  assert.equal(await target.getAttribute("data-update"), "progress:YN-285:3");
  assert.ok(await focus(target), "landed on its newest progress");
  assert.ok(await target.evaluate((el) => {
    const thread = el.parentElement.getBoundingClientRect(), box = el.getBoundingClientRect();
    return box.top < thread.bottom && box.bottom > thread.top && box.top < innerHeight && box.bottom > 0;
  }), "the newest progress is visible inside the thread after loading history");
  assert.ok(reads.some((r) => r.run === run.name && r.updates === 103), "read once its conversation opens");
  await shot("history", request);
  pass("Progress history closes the popup and lands on this request's newest progress in its conversation");
}
