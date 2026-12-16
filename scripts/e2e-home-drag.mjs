// Run against the marketing preview with node scripts/e2e-home-drag.mjs <site-url>.
import assert from "node:assert/strict";
import { chromium, firefox, webkit } from "playwright";

const home = new URL("/", process.argv[2]);
let tested = 0;
for (const engine of [chromium, webkit, firefox]) {
  let browser;
  try {
    browser = await engine.launch();
  } catch (error) {
    if (!error.message.includes("Executable doesn't exist")) throw error;
    console.warn(`Skipping ${engine.name()}: browser is not installed`);
    continue;
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(home.href);
    const row = page.locator("[data-sample-strip]");
    await row.scrollIntoViewIfNeeded();
    // Start over an image to catch native image dragging taking over the gesture.
    const image = await row.locator("img").nth(3).boundingBox();
    assert.ok(image, "The sample image must be visible");
    const x = image.x + image.width / 2;
    const y = image.y + image.height / 2;
    const offset = () => row.evaluate((element) => element.scrollLeft);
    const start = await offset();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 400, y, { steps: 20 });
    assert.ok(Math.abs((await offset()) - start - 400) <= 1, "The strip must follow the mouse");
    await page.mouse.up();
    assert.ok((await offset()) > start, "The strip must stay scrolled after release");
    assert.equal(await row.getAttribute("data-dragging"), null);
    tested++;
    console.log(engine.name(), "sample strip scrollLeft", start, "to", await offset());
  } finally {
    await browser.close();
  }
}
assert.ok(tested > 0, "Install at least one Playwright browser to test the sample strip");
