// Exercise the self-contained preview under the same opaque-origin sandbox as Home.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const html = await readFile(process.argv[2], "utf8");
const browser = await chromium.launch({ executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, locale: "zh-CN" });
    const errors = [];
    page.on("pageerror", (e) => { errors.push(e.message); console.error(e.message); });
    const network = [];
    await page.route(/^https?:/, (route) => { network.push(route.request().url()); return route.abort(); });
    await page.setContent('<iframe title="preview" sandbox="allow-scripts" style="width:100%;height:800px;border:0"></iframe>');
    await page.locator("iframe").evaluate((frame, source) => { frame.srcdoc = source; }, html);
    const preview = page.frameLocator("iframe");
    const slider = preview.getByRole("slider");
    await slider.waitFor({ timeout: 10000 });
    const card = preview.locator(".request-block");
    const sample = preview.locator(".user-text");
    const fontSize = (node) => node.evaluate((element) => getComputedStyle(element).fontSize);
    for (const size of [10, 14, 16, 20, 24]) {
      await preview.getByRole("spinbutton").fill(String(size));
      await preview.getByRole("spinbutton").press("Enter");
      assert.equal(await fontSize(sample), size + "px");
      for (const selector of [".request-block-title", ".request-look-said", ".request-look-meta", ".request-state",
        ".request-bar-label", ".request-bar-name", ".request-next", ".request-block-more"]) {
        assert.equal(await fontSize(card.locator(selector).first()), size + "px", selector);
      }
      assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      assert.ok(await card.locator(".request-block-title").evaluate((el) => el.getBoundingClientRect().width > 30));
    }
    await card.locator('[data-view="thread"]').click();
    assert.equal(await fontSize(card.locator(".request-thread li").first()), "24px");
    await card.locator('[data-view="cards"]').click();
    assert.equal(await fontSize(card.locator(".request-task-title").first()), "24px");
    await card.locator(".request-block-title").click();
    if (process.argv[3]) await card.screenshot({ path: process.argv[3] + "/request-" + width + ".png" });
    assert.deepEqual(errors, []);
    assert.deepEqual(network, []);
    console.log(width, "px viewport: 10, 14, 16, 20 and 24 px match. Details and conversation open offline.");
    await page.close();
  }
} finally {
  await browser.close();
}
