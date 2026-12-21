// R-105, design B. Run through request-conversation-check.mjs --cards so the real project page,
// touch gestures and mocked API are identical to the conversation acceptance checks.
import assert from "node:assert/strict";

export const cardRuns = [1360, 390, 320].flatMap((width) =>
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
    const names = merged ? ["新建表单", "目录浏览"] : ["长对话滚动", "交付物分行", "侧栏标题"];
    s.body.elements.body.props.summary.progress = "steps";
    s.body.elements.body.children.push("steps");
    s.body.elements.steps = node("Plan", { title: "工作进度", steps: names.map((text, i) => ({
      id: `step${i}`, text, state: i < 2 || n === 105 ? "done" : n === 104 ? "blocked" : "doing",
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

export async function checkCards({ run, page, block, tap, shot, result, reads, pass }) {
  const menu = page.locator(".request-progress-menu");
  const request = block(105);
  const button = request.locator("button.request-bar");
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
      const over = [...el.querySelectorAll(".request-block-title, .request-look, .request-bar, .request-output, .request-look-item, .request-next, .request-block-foot")]
        .filter((node) => node.getBoundingClientRect().width && (node.getBoundingClientRect().left < r.left - 1 ||
          node.getBoundingClientRect().right > r.right + 1 || node.scrollWidth > node.clientWidth + 1)).map((node) => node.className);
      const now = box(".request-headline"), bar = box(".request-bar");
      return { over, width: r.width, output: output.width, right: r.right - output.right, beside: output.left >= q.right - 1,
        after: output.top >= box('[data-look="project"]').bottom, separate: bar.left >= now.right || bar.top >= now.bottom,
        titleFits: el.querySelector(".request-block-title").scrollHeight <= el.querySelector(".request-block-title").clientHeight + 1 };
    });
    assert.deepEqual(bounds.over, [], JSON.stringify({ n, bounds }));
    assert.ok(bounds.separate && bounds.titleFits && bounds.right > 0 && bounds.right <= 20, JSON.stringify(bounds));
    assert.ok(run.phone ? bounds.after && bounds.output < bounds.width - 32 : bounds.beside, JSON.stringify(bounds));
    assert.equal(await b.locator('[data-look="follow"] + [data-look="project"]').count(), 1);
    assert.ok(await b.locator('[data-look="now"]').isVisible(), "a newer progress update survives delivery");
    result.facts[n] = bounds;
  }
  assert.ok(await block(102).locator('[data-action="confirm"]').isVisible());
  assert.ok(await block(103).locator(".request-next").isVisible());
  assert.equal(await output(102).locator('[data-item="pr"]:visible').count(), 2);
  assert.equal(await output(105).locator(".home-card-file:visible").count(), 2);
  pass("Four cards keep their title, progress, reply, actions and right-aligned outputs inside the card");
  assert.equal(reads.some((r) => r.run === run.name && r.updates === 105), false);
  await placeButton(false);
  const before = await layout();
  assert.ok(before.next > 0, "the following request is measured");
  if (run.phone) await tap(button);
  else {
    await button.focus();
    await page.keyboard.press("ArrowDown");
  }
  await menu.locator(".request-recent li").first().waitFor();
  assert.ok(await focus(menu.locator("button").first()));
  assert.ok(reads.some((r) => r.run === run.name && r.updates === 105));
  const recent = await menu.locator(".request-recent li").evaluateAll((els) => els.map((el) => ({
    text: el.querySelector("p").textContent, separate: el.querySelector("p").getBoundingClientRect().top >= el.querySelector("time").getBoundingClientRect().bottom,
  })));
  assert.equal(recent.length, 3);
  assert.match(recent[0].text, /^侧栏已改好/);
  assert.ok(recent.every((r) => r.separate), JSON.stringify(recent));
  result.facts.below = await placement(false);
  await shot("recent");
  const switches = menu.locator("button[aria-pressed]");
  if (run.phone) await tap(switches.nth(1));
  else await page.keyboard.press("ArrowRight");
  assert.deepEqual(await menu.locator(".request-outcomes:visible strong").allTextContents(), ["长对话滚动", "交付物分行", "侧栏标题"]);
  await placement(false);
  assert.deepEqual(await layout(), before);
  await shot("steps");
  await tap(switches.first());
  await page.keyboard.press("Escape");
  await closed();
  assert.ok(await focus(button));
  assert.deepEqual(await layout(), before);
  result.facts.layout = before;
  pass("On-demand updates, switching, Escape and focus return leave the card, actions and next request in place");
  await placeButton(true);
  await tap(button);
  await menu.locator(".request-recent li").first().waitFor();
  result.facts.above = await placement(true);
  await shot("above");
  await placeButton(false);
  await placement(false);
  await tap(menu.locator(".request-progress-switch button").last());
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
    await tap(button);
    await page.keyboard.press("Shift+Tab");
    await closed();
    assert.ok(await focus(button));
    await tap(button);
    await menu.locator(".talk-link").focus();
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
  await shot("r105-all", request);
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
  await placeButton(false);
  await tap(button);
  await tap(menu.locator(".talk-link"));
  await closed();
  // Wait for the earlier updates to be inserted. A transient focus before that read is insufficient.
  await request.locator('.request-thread > [data-update="progress:YN-287:1"]').waitFor();
  const target = request.locator('.request-thread [data-reply="2"]');
  await settle();
  assert.ok(await focus(target));
  assert.ok(await target.evaluate((el) => {
    const thread = el.parentElement.getBoundingClientRect(), box = el.getBoundingClientRect();
    return box.top < thread.bottom && box.bottom > thread.top && box.top < innerHeight && box.bottom > 0;
  }), "the selected follow-up is visible inside the thread after loading history");
  pass("Open conversation closes the popup and lands on this request's follow-up");
}
