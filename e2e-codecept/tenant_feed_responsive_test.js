import { openTenant, VIEWPORTS } from "./support.js";

/**
 * BOOP-444: every cursor feed renders one set of rows through FeedList.
 * The desktop table and the phone card must carry the same field text,
 * the card must lead with its title, and neither width may scroll the
 * document sideways.
 */

const FEEDS = [
  { path: "/prs", label: "PR feed" },
  { path: "/runs", label: "runs feed" },
  { path: "/audit", label: "audit feed" },
];

async function setViewport(page, viewport) {
  await page.setViewportSize(viewport);
}

async function visibleLayout(page) {
  return page.evaluate(() => {
    const shown = (layout) => {
      const node = document.querySelector(`[data-feed-layout="${layout}"]`);
      return node !== null && getComputedStyle(node).display !== "none";
    };
    return { mobile: shown("mobile"), desktop: shown("desktop") };
  });
}

/**
 * Read the rows from the layout that is visible at this width. Each row
 * keeps its key, its title text, and every shared field's text, so the
 * two layouts can be compared without depending on column order.
 */
async function readRows(page, layout) {
  return page.locator(`[data-feed-layout="${layout}"] [data-feed-row]`).evaluateAll((rows) =>
    rows.map((row) => {
      const clean = (value) => (value ?? "").replace(/\s+/g, " ").trim();
      const fields = {};
      for (const field of row.querySelectorAll("[data-feed-field]")) {
        fields[field.dataset.feedField] = clean(field.textContent);
      }
      const title = row.querySelector("[data-feed-title]");
      return {
        key: row.dataset.feedRow,
        title: clean(title?.textContent),
        titleKey: title?.dataset.feedField ?? null,
        firstFieldKey: row.querySelector("[data-feed-field]")?.dataset.feedField ?? null,
        fields,
      };
    }),
  );
}

async function documentOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

function assertSameRows(desktop, mobile, label) {
  if (desktop.length !== mobile.length) {
    throw new Error(`${label}: ${desktop.length} desktop rows, ${mobile.length} mobile cards`);
  }
  for (let i = 0; i < desktop.length; i++) {
    const d = desktop[i];
    const m = mobile[i];
    if (d.key !== m.key) {
      throw new Error(`${label}: row ${i} changed key ${d.key} -> ${m.key}`);
    }
    if (d.title !== m.title || d.titleKey !== m.titleKey) {
      throw new Error(`${label}: row ${m.key} title differs: "${d.title}" vs "${m.title}"`);
    }
    if (m.firstFieldKey !== m.titleKey) {
      throw new Error(`${label}: row ${m.key} card does not lead with ${m.titleKey}`);
    }
    const desktopFields = JSON.stringify(d.fields, Object.keys(d.fields).sort());
    const mobileFields = JSON.stringify(m.fields, Object.keys(m.fields).sort());
    if (desktopFields !== mobileFields) {
      throw new Error(`${label}: row ${m.key} fields differ:\n${desktopFields}\n${mobileFields}`);
    }
  }
}

Feature("Tenant feed responsive contract");

for (const feed of FEEDS) {
  Scenario(`${feed.label} shows the same rows at 1440 and 390 and never overflows`, async ({ I }) => {
    await openTenant(I, { path: feed.path });

    let measured;
    await I.usePlaywrightTo(`compare ${feed.label} rows across widths`, async ({ page }) => {
      await setViewport(page, VIEWPORTS.desktop);
      await page.locator('[data-feed-layout="desktop"] [data-feed-row]').first().waitFor({ timeout: 15000 });
      const desktopLayout = await visibleLayout(page);
      const desktopOverflow = await documentOverflow(page);
      const desktop = await readRows(page, "desktop");

      await setViewport(page, VIEWPORTS.phone);
      await page.locator('[data-feed-layout="mobile"] [data-feed-row]').first().waitFor({ timeout: 15000 });
      const mobileLayout = await visibleLayout(page);
      const mobileOverflow = await documentOverflow(page);
      const mobile = await readRows(page, "mobile");
      measured = { desktop, mobile, desktopLayout, mobileLayout, desktopOverflow, mobileOverflow };
    });

    if (!measured.desktopLayout.desktop || measured.desktopLayout.mobile) {
      throw new Error(`${feed.label}: wrong layout at 1440: ${JSON.stringify(measured.desktopLayout)}`);
    }
    if (!measured.mobileLayout.mobile || measured.mobileLayout.desktop) {
      throw new Error(`${feed.label}: wrong layout at 390: ${JSON.stringify(measured.mobileLayout)}`);
    }
    if (measured.desktopOverflow > 0) {
      throw new Error(`${feed.label}: ${measured.desktopOverflow}px document overflow at 1440`);
    }
    if (measured.mobileOverflow > 0) {
      throw new Error(`${feed.label}: ${measured.mobileOverflow}px document overflow at 390`);
    }
    assertSameRows(measured.desktop, measured.mobile, feed.label);
  });
}
