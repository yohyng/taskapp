import { test, expect, todayKey } from "./helpers.js";

// 7days の今日の列は、見出しの下線を太くして目立たせる。
// 太くしても、ほかの日と見出しの高さ（＝行の始まり）はそろったまま。
test("今日の見出しの下線は太く、見出しの高さはほかの日と同じ", async ({ page, seed }) => {
  await seed({ tasks: [] });
  const today = page.locator(`[data-day-head="${todayKey()}"]`).first();
  await expect(today).toBeVisible();
  const other = page.locator(`[data-day-head]:not([data-day-head="${todayKey()}"])`).first();

  const width = (loc) => loc.evaluate((e) => parseFloat(getComputedStyle(e).borderBottomWidth));
  expect(await width(today)).toBeGreaterThanOrEqual(3);
  expect(await width(other)).toBeLessThanOrEqual(1);

  const h1 = (await today.boundingBox()).height;
  const h2 = (await other.boundingBox()).height;
  expect(Math.abs(h1 - h2)).toBeLessThan(0.5);
});
