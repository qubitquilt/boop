import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const browser = await chromium.launch();
try {
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(pathToFileURL(resolve(`harness/states-${theme}.html`)).href);
    await page.waitForSelector('#root [data-slot="toggle-group-item"]');
    const items = page.locator('[data-slot="toggle-group-item"]');
    const focusEvents = [];
    await page.exposeFunction("recordFocus", (slot) => focusEvents.push(slot));
    await page.evaluate(() => document.addEventListener("focusin", (event) => {
      window.recordFocus(event.target.getAttribute("data-slot"));
    }, true));
    let reached = false;
    for (let i = 0; i < 150; i++) {
      await page.keyboard.press("Tab");
      if (await items.first().evaluate((element) => document.activeElement === element)) {
        reached = true;
        break;
      }
    }
    if (!reached || !focusEvents.includes("toggle-group")) throw new Error(`${theme}: Tab did not forward focus through group to first item`);
    await page.keyboard.press("ArrowRight");
    await items.nth(1).waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const second = document.querySelectorAll('[data-slot="toggle-group-item"]')[1];
      return second?.matches(":focus") ?? false;
    });
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.querySelectorAll('[data-slot="toggle-group-item"]')[1]?.getAttribute("aria-checked") === "true");
    console.log(`${theme}: Tab root -> first radio; ArrowRight -> second radio; Space -> aria-checked=true`);
    for (const [first, second, attribute] of [
      ['[role="tab"]:has-text("Summary")', '[role="tab"]:has-text("Findings")', "aria-selected"],
      ['[data-testid="time-range-picker"] button:text-is("Custom")', '[data-testid="time-range-picker"] button:text-is("7d")', "aria-pressed"],
    ]) {
      const a = page.locator(first);
      const b = page.locator(second);
      if (await a.getAttribute(attribute) !== "true") throw new Error(`${theme}: expected initially selected ${first}`);
      await a.click();
      if (await a.getAttribute(attribute) !== "true") throw new Error(`${theme}: selected control changed on repeat click`);
      await b.click();
      if (await b.getAttribute(attribute) !== "true" || await a.getAttribute(attribute) !== "false") throw new Error(`${theme}: selecting sibling failed`);
      await a.click();
      if (await a.getAttribute(attribute) !== "true") throw new Error(`${theme}: could not restore selection`);
      console.log(`${theme}: ${attribute}: already-selected click is a no-op; sibling selection and restore work`);
    }
    const native = await page.locator("select").count();
    console.log(`${theme}: rendered native select elements: ${native}`);
    if (native !== 0) throw new Error(`${theme}: native select found`);
    await page.close();
  }
} finally {
  await browser.close();
}
