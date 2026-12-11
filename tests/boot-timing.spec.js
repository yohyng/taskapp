import { test, expect } from "./helpers.js";

// 起動のどこで待っているかを、端末の上で見られるようにする。
const openSettings = (page) => page.locator('button[title="Settings"]').first().click();

test.describe("起動の内訳", () => {
  test("⚙ に出て、行がたまっている", async ({ page }) => {
    await openSettings(page);
    const box = page.locator("[data-boot-marks]");
    await expect(box).toBeVisible();
    // 置き場が無くても、手元の読み出しと描画は測れている
    await expect(box).toContainText("最初の描画");
    await expect(box).toContainText(/\+\d+(\.\d+)?s/);
  });

  test("コピーのボタンがある", async ({ page }) => {
    await openSettings(page);
    await expect(page.locator("[data-boot-copy]")).toBeVisible();
  });
});
