// R-118 (YN-298, design v3 §6, §10): a front desk note's whole answer on the real project page, in Chromium. Run through
// request-conversation-check.mjs --reply-details, so the page, touch and the mocked API are those of the conversation
// checks; synthetic data only. Three requests: R-118, a reply to follow-ups #3 and #4 in the shape of R-112's #4 (six
// numbered points by verdict, Markdown with a table and code, the open Ask it links in its round) beside the card's
// delivery; R-119, an answer with a small display-only block (metrics, a chart, a wide table); R-120, a short answer
// with no whole answer, drawn as before. At 1360, 1180, 390 and 320 px, in Chinese and English, light and dark.
import assert from "node:assert/strict";

// YUZUNO_REPLY_RUNS=zh-320-light,en-1360-dark runs only those (to look again at one case); all of them by default.
const only = process.env.YUZUNO_REPLY_RUNS?.split(",").map((name) => name.trim()).filter(Boolean);
export const replyRuns = [1360, 1180, 390, 320].flatMap((width) =>
  ["zh-Hans", "en"].flatMap((language) => ["light", "dark"].map((theme) => ({
    name: `${language === "en" ? "en" : "zh"}-${width}-${theme}`, language, theme, phone: width < 400,
    viewport: { width, height: width === 320 ? 720 : 900 },
  })))).filter((run) => !only?.length || only.includes(run.name));

const POINTS = [
  { n: 1, title: "长对话滚动到底部时保留位置", verdict: "yes", text: "改动小，用户追问过两次。" },
  { n: 2, title: "交付物分两行显示", verdict: "later", text: "等主题改完再做，否则要改两遍样式。" },
  { n: 3, title: "侧栏标题居中", verdict: "yes", text: "一行 CSS，四种宽度已核对。" },
  { n: 4, title: "窄屏下合并计数", verdict: "yes", text: "320 宽时计数会换行，合并后只占一行。" },
  { n: 5, title: "进度条加动画", verdict: "no", text: "动画不增加信息，减少动态效果时也要另做一套。" },
  { n: 6, title: "回复里显示编号索引并能原地展开完整答复，长标题在窄屏上要省略而不是换行", verdict: "yes", text: "就是这份设计。" },
];
const TEXT = [
  "六项里建议保留四项，② 暂缓，⑤ 不做。各项的得失如下表，**理由写在每一项下面**。",
  "",
  "| 项 | 改动 | 风险 |",
  "| --- | --- | --- |",
  "| ① | 1 个组件 | 低 |",
  "| ② | 3 个样式文件，要和主题一起改 | 中 |",
  "| ⑥ | 新组件 ReplyDetail 和一组样式，键盘与窄屏都要核对 | 中 |",
  "",
  "```",
  "web/src/home/ReplyDetail.tsx   new   ~250 lines, the index, the tools line and the body, opened in place",
  "web/src/home/reply-detail.css  new",
  "```",
].join("\n");

const CHART = {
  root: "r",
  elements: {
    r: { type: "Result", props: { title: "导出格式的实测大小", summary: "CSV 最小，JSON 最大。" }, children: ["m", "c", "t"] },
    m: { type: "Metrics", props: { items: [{ label: "样本", value: "12 份" }, { label: "最小", value: "CSV" }] } },
    c: { type: "BarChart", props: { id: "size", title: "平均大小", unit: "KB", data: [
      { id: "csv", label: "CSV", value: 41 }, { id: "json", label: "JSON", value: 88 }, { id: "xlsx", label: "XLSX", value: 63 }] } },
    t: { type: "Table", props: { id: "formats", title: "各格式", columns: ["格式", "大小", "能否追加", "能否保留类型", "表头", "备注"]
      .map((label, i) => ({ key: `c${i}`, label })), rows: ["CSV", "JSON", "XLSX"].map((name, i) => ({ id: name.toLowerCase(),
      cells: { c0: name, c1: `${[41, 88, 63][i]} KB`, c2: i === 2 ? "否" : "能", c3: i === 0 ? "否" : "能", c4: "一行", c5: "实测样本为合成数据，十二份" } })) } },
  },
};

export function addReplyCases(data, { section, request, node, follow, desk, bind, who, ownerOf, at }) {
  // R-118: its card, the Ask the reply links in its round, a delivery beside the reply on a wide card.
  const card = section("yn-298", "status", "完整答复的网页部分", 6, ownerOf("e271"), "索引、展开和收起已接上。", {
    status: { asOf: at(6), validFor: 3600, stale: false }, card: bind("YN-298", "完整答复", "e271") });
  // Its round: the same value on Home's Ask, on the request's line and in the reply's link (comment 16019 ①).
  const since = at(5);
  const ask = section("yn-298/pick", "ask", "保留哪几项", 5, ownerOf("l"), "按编号选。", {
    card: bind("YN-298", "完整答复", "e271"),
    ask: { question: "六项里保留哪几项？", state: "open", reply: { options: POINTS.map((p) => ({ id: `p${p.n}`, label: `${p.n}` })), freeText: true }, since } });
  const pull = { kind: "pr", title: "Index and whole answer on the request card", number: 1301, repository: "example/atlas",
    url: "https://example.test/pull/1301", note: null, since: at(2), state: "open" };
  const routed = { sectionId: card.id, key: card.key, title: card.title, live: true, responsible: who("e271"), prs: { items: [] },
    task: { id: "YN-298", status: "doing", archived: false, progress: null, progressAt: null, blocker: null },
    result: { id: "r298", status: "review", reportedAt: at(2), reportedBy: desk },
    deliverables: { resultId: "r298", reportedAt: at(2), reportedBy: desk, items: [pull] } };
  data.sections.push(card, ask);
  data.requests.requests.push(
    request(118, 90, "请求卡里的回复不够我决策", [routed], {
      replies: [follow(3, 30, "这六项你建议哪些？"), follow(4, 8, "每一项的代价是什么？")],
      notes: [{ n: 1, note: "收到，我整理一下。", by: desk, at: at(89), replyTo: null },
        { n: 2, note: "建议保留 ①③④⑥，② 暂缓，⑤ 不做。", by: desk, at: at(4), replyTo: [3, 4],
          detail: { text: TEXT, points: POINTS, ask: { key: ask.key, sectionId: ask.id, since, title: ask.title, state: "open" } } }],
      lines: [{ kind: "ask", sectionId: ask.id, key: ask.key, title: ask.title, state: "open", at: since, task: "YN-298", cardSectionId: card.id }],
    }),
    request(119, 80, "导出格式选哪种", [], { state: "answered", deliveredAt: null,
      notes: [{ n: 1, note: "选 CSV：最小，也能追加。", by: desk, at: at(3), replyTo: null,
        detail: { text: "十二份合成样本的实测见下。", ui: CHART } }] }),
    request(120, 70, "短答照旧", [{ ...routed, sectionId: null, key: null, title: null, live: false, result: null, deliverables: null,
      task: { id: "YN-299", status: "doing", archived: false, progress: null, progressAt: null, blocker: null } }], {
      replies: [follow(1, 20, "还要多久？")],
      notes: [{ n: 1, note: "今天之内。".repeat(30), by: desk, at: at(2), replyTo: [1] }],
    }),
  );
  void node;
}

/** WCAG contrast of two computed colours (rgb or rgba over an opaque ground). */
function contrast(fg, bg) {
  const parse = (c) => c.match(/[\d.]+/g).slice(0, 3).map(Number);
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(parse(fg)), lum(parse(bg))].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

export async function checkReplies({ run, page, block, tap, shot, result, pass, reads }) {
  const zh = run.language === "zh-Hans";
  const w = (en, cn) => (zh ? cn : en);
  const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const focused = (locator) => locator.evaluate((el) => document.activeElement === el);
  const top = (locator) => locator.evaluate((el) => el.getBoundingClientRect().top);
  page.setDefaultTimeout(5000);
  await page.evaluate(() => document.fonts.ready);
  const r118 = block(118);
  const detail = r118.locator('.reply-detail[data-place="look"]');
  const toggle = detail.locator(".reply-toggle");
  const body = detail.locator(".reply-body");
  const over = (n) => block(n).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [...el.querySelectorAll(".request-look *")].filter((node) => {
      const box = node.getBoundingClientRect();
      if (!box.width || node.closest(".reply-ui, .reply-body pre, .reply-body table, .result-table-scroll")) return false;
      return box.left < r.left - 1 || box.right > r.right + 1;
    }).map((node) => node.className || node.tagName).slice(0, 8);
  });
  const layout = () => r118.evaluate((el) => {
    const box = (selector) => el.querySelector(selector)?.getBoundingClientRect() ?? null;
    const out = box(".request-output");
    return { output: out && { x: out.left, y: out.top, w: out.width }, toggle: box(".reply-toggle").top,
      wide: el.querySelector(".request-look").clientWidth >= 670 - 28 };
  });

  // ---- R-120: a short answer is drawn as before ----
  await block(120).scrollIntoViewIfNeeded();
  assert.equal(await block(120).locator(".reply-detail, .reply-toggle, .reply-index").count(), 0);
  assert.equal(await block(120).locator('[data-look="project"] .request-look-said').getAttribute("data-open"), null, "cut to its lines");
  assert.deepEqual(await over(120), []);
  pass("A reply with no whole answer is drawn as before: cut to its lines, no index or toggle");

  // ---- R-118 folded: the note whole, the index by verdict, the tools line ----
  await r118.scrollIntoViewIfNeeded();
  await settle();
  assert.equal(await r118.locator('[data-look="project"] .request-look-said').getAttribute("data-open"), "");
  assert.deepEqual(await detail.locator(".reply-index-name").allTextContents(), zh ? ["建议", "暂缓", "不建议"] : ["Recommended", "Later", "Not recommended"]);
  const items = await detail.locator(".reply-index-item").evaluateAll((all) => all.map((el) => ({
    // One line: under two font sizes high (its line height is `normal`, which has no number to read).
    one: el.getBoundingClientRect().height < 2 * parseFloat(getComputedStyle(el).fontSize), cut: el.scrollWidth > el.clientWidth + 1 })));
  assert.equal(items.length, 6);
  assert.ok(items.every((item) => item.one), `each item on one line: ${JSON.stringify(items)}`);
  assert.equal((await toggle.textContent()).trim(), w("Full answer · 6 points", "完整答复 · 6 项"));
  assert.equal((await detail.locator(".reply-ask").textContent()).trim(), w("Needs your decision ↑", "要你决定 ↑"));
  assert.deepEqual(await over(118), []);
  result.facts.indexCut = items.filter((item) => item.cut).length;
  await shot("r118-folded", r118);
  pass("Folded: the note whole, the points by verdict on one line each, the toggle and the Ask to decide", { cut: result.facts.indexCut });

  // ---- Opened by keyboard (or touch): in place, the delivery beside it unmoved, nothing wider than the card ----
  const before = await layout();
  if (run.phone) await tap(toggle);
  else {
    await toggle.focus();
    await page.keyboard.press("Enter");
  }
  await body.waitFor();
  await settle();
  // Where the toggle is as it opens: where hiding it from its foot brings it back (design v3 §6.3).
  const openedTop = await top(toggle);
  const after = await layout();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await toggle.getAttribute("aria-controls"), await body.getAttribute("id"));
  if (before.wide && before.output) {
    assert.ok(Math.abs(after.output.x - before.output.x) <= 1 && Math.abs(after.output.y - before.output.y) <= 1 &&
      Math.abs(after.output.w - before.output.w) <= 1, `the delivery beside it stays: ${JSON.stringify({ before, after })}`);
    const beside = await r118.evaluate((el) => el.querySelector(".reply-body").getBoundingClientRect().right <= el.querySelector(".request-output").getBoundingClientRect().left + 1);
    assert.ok(beside, "the answer opens in the left column");
  }
  assert.deepEqual(await over(118), []);
  const inside = await body.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const pre = el.querySelector("pre"), table = el.querySelector(".prose table");
    const style = getComputedStyle(el);
    return { pre: pre && { h: pre.getBoundingClientRect().height, scrolls: pre.scrollWidth > pre.clientWidth, inside: pre.getBoundingClientRect().right <= box.right + 1 },
      table: table && { inside: table.getBoundingClientRect().right <= box.right + 1 }, color: style.color, ground: style.backgroundColor };
  });
  assert.ok(inside.pre.h <= 222 && inside.pre.inside, JSON.stringify(inside));
  assert.ok(inside.table.inside, JSON.stringify(inside));
  const ratio = contrast(inside.color, inside.ground);
  assert.ok(ratio >= 4.5, `text on its ground: ${ratio.toFixed(2)}`);
  // Each number drawn in its ring by the page (no font is needed for it), read as "n.".
  assert.deepEqual(await body.locator("ol.reply-points > li h4 .reply-n").evaluateAll((all) => all.map((n) => {
    const box = n.getBoundingClientRect(), style = getComputedStyle(n);
    return [n.textContent, n.nextElementSibling?.textContent, style.borderTopStyle, box.width > 6 && box.height > 6 && box.width < 2 * box.height];
  })), POINTS.map((point) => [String(point.n), `${point.n}. `, "solid", true]));
  // Each number beside its title's first line, the title wrapping in its own column, its verdict after it: the long
  // sixth one too, at every width, nothing past the heading (comment 16019 ③).
  const heads = await body.locator("ol.reply-points > li h4").evaluateAll((all) => all.map((h4) => {
    const ring = h4.querySelector(".reply-n").getBoundingClientRect(), words = h4.querySelector(".reply-point-words");
    const range = document.createRange();
    range.setStart(words.firstChild, 0);
    range.setEnd(words.firstChild, 1);
    const first = range.getClientRects()[0], box = h4.getBoundingClientRect(), wordsBox = words.getBoundingClientRect();
    const pill = h4.querySelector(".reply-verdict")?.getBoundingClientRect() ?? null;
    const middle = (ring.top + ring.bottom) / 2;
    return { beside: middle > first.top && middle < first.bottom && ring.right <= first.left + 1,
      lines: (() => { range.selectNodeContents(words); return new Set([...range.getClientRects()].map((r) => Math.round(r.bottom))).size; })(),
      inside: wordsBox.right <= box.right + 1 && (!pill || (pill.right <= box.right + 1 && pill.left >= wordsBox.left - 1)) };
  }));
  result.facts.heads = heads;
  assert.ok(heads.every((head) => head.beside && head.inside), `each number beside its title's first line: ${JSON.stringify(heads)}`);
  result.facts.opened = { before, after, contrast: Number(ratio.toFixed(2)), pre: inside.pre };
  await shot("r118-open", r118);
  pass("Opened in place: the delivery beside it unmoved, code and table inside the box, its points numbered", result.facts.opened);

  // ---- Keyboard order: toggle, its Ask, then into the answer ----
  if (!run.phone) {
    await toggle.focus();
    await page.keyboard.press("Tab");
    assert.ok(await focused(detail.locator(".reply-ask")), "after the toggle, its Ask");
    await page.keyboard.press("Tab");
    assert.ok(await page.evaluate(() => !!document.activeElement.closest(".reply-body")), "then into the answer");
    pass("Tab goes from the toggle to its Ask, then into the answer");
  }

  // ---- Hidden from its foot after reading to the end: the toggle back where it was as it opened, with the focus ----
  const opened = openedTop;
  await detail.locator(".reply-hide").scrollIntoViewIfNeeded();
  await settle();
  if (run.phone) await tap(detail.locator(".reply-hide"));
  else {
    await detail.locator(".reply-hide").focus();
    await page.keyboard.press("Enter");
  }
  await body.waitFor({ state: "detached" });
  await settle();
  const back = await top(toggle);
  assert.ok(Math.abs(back - opened) <= 2, `back in place: ${opened} → ${back}`);
  assert.ok(await focused(toggle), "the focus on the toggle");
  result.facts.hideFromFoot = { opened, back };
  pass("Hidden from its foot: the toggle within 2 px of where it was, focused", result.facts.hideFromFoot);

  // ---- Escape from inside it, and the toggle itself, which moves nothing ----
  if (!run.phone) {
    await page.keyboard.press("Enter");
    await body.waitFor();
    const at = await top(toggle);
    await body.focus();
    await body.evaluate((el) => el.scrollIntoView({ block: "end" }));
    await settle();
    await page.keyboard.press("Escape");
    await body.waitFor({ state: "detached" });
    await settle();
    assert.ok(Math.abs((await top(toggle)) - at) <= 2 && (await focused(toggle)), "Escape: back in place, focused");
    await page.keyboard.press("Enter");
    await body.waitFor();
    const still = await top(toggle);
    await page.keyboard.press("Enter");
    await body.waitFor({ state: "detached" });
    assert.ok(Math.abs((await top(toggle)) - still) <= 1, "from the toggle, nothing scrolls");
    pass("Escape hides it back in place with the focus; the toggle hides it where the reader is");
  }

  // ---- Read again with the same answer while it is open and words in it are selected (YN-299's rule) ----
  await tap(toggle);
  await body.waitFor();
  await settle();
  const readsBefore = reads();
  const picked = await body.evaluate((el) => {
    const node = [...el.querySelectorAll(".brief-markdown p")].flatMap((p) => [...p.childNodes])
      .find((one) => one.nodeType === Node.TEXT_NODE && one.textContent.length > 8);
    window.__picked = node;
    const range = document.createRange();
    range.setStart(node, 2);
    range.setEnd(node, 8);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  await page.evaluate(() => {
    window.__fire({ type: "workspace.changed", scope: "requests", projectId: "p-dev" });
    window.__fire({ type: "workspace.changed", scope: "brief", projectId: "p-dev" });
  });
  await page.waitForTimeout(1200);
  const held = await body.evaluate((el) => ({ open: el.isConnected, sameText: !!window.__picked?.isConnected && el.contains(window.__picked),
    selected: getSelection().toString() }));
  result.facts.readAgain = { reads: reads() - readsBefore, picked, ...held };
  assert.ok(reads() > readsBefore, "the page read its requests again");
  assert.deepEqual(held, { open: true, sameText: true, selected: picked }, "still open, the same text, the same selection");
  if (!run.phone) {
    await body.focus();
    await page.keyboard.press("Escape");
    await body.waitFor({ state: "detached" });
    assert.ok(await focused(toggle), "Escape after the read: the focus on the toggle");
  } else {
    await tap(detail.locator(".reply-hide"));
    await body.waitFor({ state: "detached" });
    assert.ok(await focused(toggle), "hidden after the read: the focus on the toggle");
  }
  pass("Read again while open with words selected: still open, the same text and selection; then hidden, focused", result.facts.readAgain);

  // ---- Its Ask: one step lands on the Ask in its round ----
  await tap(detail.locator(".reply-ask"));
  await page.waitForTimeout(400);
  const askShown = await page.locator('[data-section-key="yn-298/pick"]').first().evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.bottom > 0 && box.top < innerHeight;
  });
  assert.ok(askShown, "landed on the Ask");
  pass("Its Ask entry lands on the Ask it links, in its round");

  // ---- R-119: the answer with a display-only block, a wide table scrolling inside its box ----
  const r119 = block(119);
  const d119 = r119.locator('.reply-detail[data-place="fact"]');
  await r119.scrollIntoViewIfNeeded();
  // The boxes it sits in, from the answer up to its card: how wide each is and how it lays out what it holds.
  const chain = () => d119.evaluate((el) => {
    const out = [];
    for (let at = el; at && !at.matches("[data-request-block]"); at = at.parentElement) {
      const style = getComputedStyle(at);
      out.push({ el: `${at.tagName.toLowerCase()}.${[...at.classList].slice(0, 2).join(".")}${at.dataset.look ? `[${at.dataset.look}]` : ""}`,
        width: Math.round(at.getBoundingClientRect().width), display: style.display, columns: style.gridTemplateColumns,
        area: style.gridArea, flex: style.flex });
    }
    return out;
  });
  result.facts.r119Folded = await chain();
  // On a narrow card the answer has the card's width, its confirm action under it rather than a column beside it.
  const room = await d119.evaluate((el) => {
    const look = el.closest(".request-look"), style = getComputedStyle(look);
    return { detail: Math.round(el.getBoundingClientRect().width),
      look: Math.round(look.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) };
  });
  result.facts.r119Room = room;
  if (run.viewport.width <= 390) assert.ok(room.detail >= room.look - 2, `the whole answer has the card's width: ${JSON.stringify(room)}`);
  await shot("r119-folded", r119);
  assert.equal((await d119.locator(".reply-toggle").textContent()).trim(), w("Full answer · with metrics, a chart, a table", "完整答复 · 含指标、图表、表格"));
  assert.equal((await d119.locator(".reply-ask").textContent()).trim(), w("For information; nothing to decide", "仅说明，无需你决定"));
  await tap(d119.locator(".reply-toggle"));
  await d119.locator(".reply-ui .interactive-result").waitFor();
  await settle();
  const opened119 = await top(d119.locator(".reply-toggle"));
  result.facts.r119Open = await chain();
  result.facts.r119Acts = await d119.evaluate((el) => [...el.querySelectorAll(".reply-ui :is(.result-continue, .result-primary, form, input[type=checkbox])")]
    .map((node) => `${node.tagName.toLowerCase()}.${[...node.classList].join(".")} ${node.textContent.trim().slice(0, 30)}`));
  const shown = await d119.evaluate((el) => {
    const ui = el.querySelector(".reply-ui"), box = el.querySelector(".reply-body").getBoundingClientRect();
    const scrolled = [...ui.querySelectorAll("*")].find((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== "visible");
    return { acts: ui.querySelectorAll(".result-continue, .result-primary, form, input[type=checkbox]").length,
      inside: ui.getBoundingClientRect().right <= box.right + 1, scrolls: !!scrolled, values: ui.textContent.includes("41") && ui.textContent.includes("88") };
  });
  assert.equal(shown.acts, 0, `nothing in it sends, drafts or selects: ${JSON.stringify(result.facts.r119Acts)}`);
  assert.ok(shown.inside && shown.values, JSON.stringify(shown));
  if (run.viewport.width <= 390) assert.ok(shown.scrolls, "the wide table scrolls inside its box");
  assert.deepEqual(await over(119), []);
  // Its chart in the user's words (comment 16019 ③): the data under it, the name of that table and what a screen reader
  // is told of the plot.
  const words = await d119.evaluate((el) => ({ data: el.querySelector(".result-chart-data > summary")?.textContent.trim(),
    table: el.querySelector(".result-chart-data .result-table-section")?.getAttribute("aria-label"),
    plot: el.querySelector(".result-chart-plot")?.getAttribute("aria-label"),
    columns: [...el.querySelectorAll(".result-chart-data th")].map((th) => th.textContent.trim()) }));
  result.facts.chartWords = words;
  assert.deepEqual(words, zh
    ? { data: "数据", table: "平均大小数据", plot: "平均大小；确切数值在下方数据表中", columns: ["项", "KB"] }
    : { data: "Data", table: "平均大小 data", plot: "平均大小; exact values in the data table below", columns: ["Item", "KB"] });
  result.facts.ui = shown;
  await shot("r119-open", r119);
  pass("A display-only block draws inside the answer, its values as text, the wide table scrolling in its box", shown);
  pass("Its chart says its data, table and plot in the user's language", words);

  // ---- Escape with the focus in its chart's data (comment 16019 ②): hidden, the toggle back in place with the focus ----
  if (!run.phone) {
    const summary = d119.locator(".result-chart-data > summary");
    await summary.focus();
    await summary.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await settle();
    const inChart = await page.evaluate(() => !!document.activeElement?.closest(".reply-ui .result-chart"));
    await page.keyboard.press("Escape");
    await d119.locator(".reply-body").waitFor({ state: "detached" });
    await settle();
    const escaped = { inChart, opened: opened119, back: await top(d119.locator(".reply-toggle")), focused: await focused(d119.locator(".reply-toggle")) };
    result.facts.escapeFromChart = escaped;
    assert.ok(escaped.inChart && escaped.focused && Math.abs(escaped.back - escaped.opened) <= 2, `Escape from its chart: ${JSON.stringify(escaped)}`);
    // A table's own region inside it: the same.
    await tap(d119.locator(".reply-toggle"));
    await d119.locator(".reply-ui .interactive-result").waitFor();
    await d119.locator('.reply-ui .result-table-scroll').last().focus();
    await page.keyboard.press("Escape");
    await d119.locator(".reply-body").waitFor({ state: "detached" });
    assert.ok(await focused(d119.locator(".reply-toggle")), "Escape from its table: the focus on the toggle");
    pass("Escape from inside its chart or table hides it, the toggle back in place with the focus", escaped);
  }
}
