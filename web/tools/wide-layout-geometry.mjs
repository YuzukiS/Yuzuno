// R-133 (YN-312, the approved design v2, task result 17145): where a Project's page puts its two columns, its dock's
// field, the Conversation and a wide card's two parts, measured in the page, and what the design says they must be.
// Shared by the checks that load a Project's page: request-conversation-check --wide, project-home-check,
// project-dock-check and request-blocks-check.
//   const facts = await page.evaluate(measureLayout);
//   checkLayout(facts, "en-1440");
import assert from "node:assert/strict";

/** The design's numbers (project-home.css, request-blocks.css). */
export const TEAM_BESIDE = 1250;
export const COLUMN_GAP = 18;
export const CARD_SPLIT = 1100;
export const CARD_ROOMY = 1460;
export const WORDS_EM = 56;
export const BUBBLE_MAX = 810;
export const teamWidth = (width) => Math.min(480, Math.max(300, width * 0.235));
/** The request column at a page width, the team beside it or not. */
export const requestColumn = (width) => (width >= TEAM_BESIDE ? width - COLUMN_GAP - teamWidth(width) : width);

/** Runs in the page (page.evaluate): self-contained, it reads only the DOM. */
export function measureLayout() {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const home = document.querySelector(".project-home[data-view]");
  const view = home.closest(".home-view");
  const stage = home.closest(".home-stage");
  const main = home.querySelector(".project-home-main");
  const team = home.querySelector(".project-team");
  const form = stage.querySelector(":scope > .home-dock .project-dock-form");
  const talk = home.querySelector(".project-talk-page");
  const homeBox = rect(home);
  const viewStyle = getComputedStyle(view);
  const blocks = [...home.querySelectorAll(".request-block")].filter(shown).map((block) => {
    const box = rect(block);
    const style = getComputedStyle(block);
    const look = block.querySelector(".request-look");
    const lookStyle = look && getComputedStyle(look);
    const now = look?.querySelector(":scope > .request-block-now");
    const exchange = look?.querySelector(":scope > .request-exchange");
    const headline = look?.querySelector(":scope > .request-block-now > .request-headline, :scope > .request-look-line:is([data-look=\"now\"], [data-look=\"fact\"])");
    const progress = look?.querySelector(":scope > .request-block-now > .request-progress");
    const output = look?.querySelector(":scope > .request-exchange > .request-output");
    // The first column's lines: the look's own, and those of the parts drawn as its own (display: contents).
    const lines = look ? [...look.children].flatMap((el) => (getComputedStyle(el).display === "contents" ? [...el.children] : [el]))
      .filter((el) => el !== progress && el !== output && shown(el) && !el.matches(".request-block-act, .request-progress-menu")) : [];
    const steps = progress?.querySelector(":scope > .request-bar-steps");
    const barNow = progress?.querySelector(":scope > .request-bar-now");
    const items = output ? [...output.querySelectorAll(".request-look-items > .request-look-item")] : [];
    const files = output ? [...output.querySelectorAll(".request-preview-files > .home-card-file")] : [];
    const over = [...block.querySelectorAll("*")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && shown(el) && (r.left < box.left - 1 || r.right > box.right + 1);
    }).map((el) => String(el.className?.baseVal ?? el.className ?? el.tagName).slice(0, 80)).slice(0, 8);
    const cut = [look, headline, progress, output].filter((el) => el && el.scrollWidth > el.clientWidth + 1).map((el) => el.className);
    return {
      n: Number(block.dataset.requestBlock), left: box.left, right: box.right, width: box.width,
      // The card's content box, which its container queries read, unrounded (clientWidth rounds 1459.5 up to 1460).
      inner: box.width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      fontSize: parseFloat(getComputedStyle(look ?? block).fontSize),
      split: [now, exchange].some((el) => el && getComputedStyle(el).display === "contents"),
      side: !!(progress || output), expanded: !!output?.hasAttribute("data-expanded"),
      look: look && { left: rect(look).left + parseFloat(lookStyle.paddingLeft), right: rect(look).right - parseFloat(lookStyle.paddingRight) },
      headline: rect(headline), progress: rect(progress), output: rect(output),
      linesRight: lines.length ? Math.max(...lines.map((el) => rect(el).right)) : null,
      linesLeft: lines.length ? Math.min(...lines.map((el) => rect(el).left)) : null,
      // The first line: the now line, or what leads where there is none (an Ask, the exchange).
      first: rect(lines[0]),
      columns: look ? lookStyle.gridTemplateColumns.split(" ").map(parseFloat) : [],
      steps: steps ? { shown: shown(steps), count: steps.children.length, hidden: steps.getAttribute("aria-hidden") } : null,
      barNow: barNow ? shown(barNow) : null,
      items: { total: items.length, shown: items.filter(shown).length },
      files: { total: files.length, shown: files.filter(shown).length },
      over, cut,
    };
  });
  return {
    viewport: innerWidth,
    content: { left: homeBox.left, right: homeBox.left + home.clientWidth, width: home.clientWidth },
    // A classic scrollbar's gutter, which the page has and the dock has not.
    scrollbar: view.offsetWidth - view.clientWidth - parseFloat(viewStyle.borderLeftWidth) - parseFloat(viewStyle.borderRightWidth),
    scrolls: view.scrollHeight > view.clientHeight,
    homeWidth: stage.style.getPropertyValue("--home-width"), beside: stage.hasAttribute("data-team-beside"),
    view: home.dataset.view,
    rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
    main: shown(main) ? rect(main) : null,
    team: team && shown(team) ? { ...rect(team), tag: team.tagName.toLowerCase() } : null,
    form: form && shown(form) ? rect(form) : null,
    talk: talk && shown(talk) ? rect(talk) : null,
    bubbles: [...home.querySelectorAll(".project-talk-mine, .project-talk-project")].filter(shown).map((el) => Math.round(rect(el).width)),
    sideways: { page: document.scrollingElement.scrollWidth, window: innerWidth, view: view.scrollWidth, viewBox: view.clientWidth },
    blocks,
  };
}

/** The design's rules over what measureLayout found; returns a short summary of the numbers. */
export function checkLayout(f, label) {
  const facts = JSON.stringify({ ...f, blocks: undefined });
  const near = (a, b, what, slack = 1) => assert.ok(Math.abs(a - b) <= slack, `${label}: ${what}: ${a} vs ${b} ${facts}`);
  const w = f.content.width;
  assert.equal(f.homeWidth, `${w}px`, `${label}: the stage has the page's width ${facts}`);
  assert.equal(f.beside, w >= TEAM_BESIDE, `${label}: the stage says whether the team stands beside ${facts}`);
  assert.ok(f.sideways.page <= f.sideways.window + 1 && f.sideways.view <= f.sideways.viewBox + 1, `${label}: no sideways scroll ${facts}`);
  const column = { left: f.content.left, right: f.content.left + requestColumn(w) };
  if (f.view !== "chat") {
    near(f.main.left, column.left, "the requests from the page's left");
    near(f.main.right, column.right, "the request column's right");
    if (w >= TEAM_BESIDE) {
      assert.equal(f.team?.tag, "aside", `${label}: the team beside ${facts}`);
      near(f.team.width, teamWidth(w), "the team's width, clamp(300px, 23.5%, 480px)");
      near(f.team.left - f.main.right, COLUMN_GAP, "the gap between the columns");
      near(f.team.right, f.content.right, "the team to the page's right");
    } else if (f.team) {
      assert.ok(f.team.top >= f.main.bottom - 1, `${label}: the team below the requests ${facts}`);
    }
  } else {
    near(f.talk.left, column.left, "the conversation from the page's left");
    near(f.talk.right, column.right, "the conversation as wide as the request column");
    assert.ok(f.bubbles.every((width) => width <= BUBBLE_MAX + 1), `${label}: bubbles at most ${BUBBLE_MAX} px ${facts}`);
  }
  if (f.form) {
    near(f.form.left, column.left, "the dock's field from the request column's left");
    near(f.form.right, column.right, "the dock's field to the request column's right");
  }
  const cards = [];
  for (const b of f.blocks) cards.push(checkCard(b, `${label} R-${b.n}`, f.view === "chat" ? null : column, f.rem));
  return {
    width: w, viewport: f.viewport, scrollbar: f.scrollbar, team: f.team && Math.round(f.team.width), column: Math.round(requestColumn(w)),
    form: f.form && [Math.round(f.form.left - f.content.left), Math.round(f.form.right - f.content.left)], cards,
  };
}

/** One card: as wide as the column, nothing past its border, its two parts where it is wide enough. */
export function checkCard(b, label, column, rem = 16) {
  const facts = JSON.stringify(b);
  const near = (a, c, what, slack = 1) => assert.ok(Math.abs(a - c) <= slack, `${label}: ${what}: ${a} vs ${c} ${facts}`);
  if (column) {
    near(b.left, column.left, "the card from the column's left");
    near(b.right, column.right, "the card to the column's right");
  }
  assert.deepEqual(b.over, [], `${label}: nothing past the card's border ${facts}`);
  assert.deepEqual(b.cut, [], `${label}: nothing wider than its box ${facts}`);
  assert.equal(b.split, b.inner >= CARD_SPLIT && b.side, `${label}: two parts only from ${CARD_SPLIT} px with progress or outputs ${facts}`);
  const roomy = b.inner >= CARD_ROOMY;
  if (b.split) {
    const words = WORDS_EM * b.fontSize, side = b.progress ?? b.output, inner = b.look.right - b.look.left;
    assert.equal(b.columns.length, 2, `${label}: two columns ${facts}`);
    near(b.columns[0], Math.min(words, inner - 16 - 300), "the words up to 56em, the side at least 300");
    near(b.columns[1], inner - 16 - b.columns[0], "the side takes the rest");
    const wordsRight = b.look.left + b.columns[0];
    assert.ok(b.linesRight <= wordsRight + 1 && b.linesLeft >= b.look.left - 1, `${label}: every line in the words' column ${facts}`);
    near(side.left - wordsRight, 16, "16 px from the words to the side");
    near(side.right, b.look.right, "the side to the card's right");
    near(side.top, b.first.top, "the side from the top, level with the words");
    if (b.progress && b.output) {
      near(b.output.left, b.progress.left, "the outputs under the progress");
      near(b.output.right, b.progress.right, "the outputs as wide as the progress");
      assert.ok(b.output.top >= b.progress.bottom - 1, `${label}: the outputs below the progress ${facts}`);
    }
  } else if (b.progress && b.inner >= 720) {
    assert.ok(b.progress.width <= 22 * rem + 1, `${label}: the bar's column as before, up to 22rem ${facts}`);
  }
  if (b.steps) {
    assert.equal(b.steps.hidden, "true", `${label}: the steps are the button's label's, not read twice`);
    assert.equal(b.steps.shown, roomy && b.split, `${label}: the steps only where the side has 520 px ${facts}`);
    if (b.barNow !== null) assert.equal(b.barNow, !(roomy && b.split), `${label}: the step line in their place ${facts}`);
  }
  if (!b.expanded) {
    assert.equal(b.items.shown, Math.min(b.items.total, roomy ? 4 : 2), `${label}: ${roomy ? 4 : 2} outputs at most ${facts}`);
    assert.equal(b.files.shown, Math.min(b.files.total, roomy ? 4 : 2), `${label}: ${roomy ? 4 : 2} files at most ${facts}`);
  }
  return {
    n: b.n, card: Math.round(b.width), split: b.split, roomy: roomy && b.split,
    words: b.split ? Math.round(b.columns[0]) : null, side: b.split ? Math.round((b.progress ?? b.output).width) : null,
    items: b.items.shown, files: b.files.shown,
  };
}
