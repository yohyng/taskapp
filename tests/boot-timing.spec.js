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

  test("ほかの窓と鍵の状態も見られる", async ({ page }) => {
    // ほかの窓への問いかけは 400ms 返事を待つ。内訳は ⚙ を開いた時点で読むので、
    // 返事が出そろってから開く（起動が速いと、開くほうが先になる）。
    await page.waitForFunction(() => performance.now() > 1000);
    await openSettings(page);
    const box = page.locator("[data-boot-marks]");
    // 1枚しか開いていなければ 0個。開いていれば、その数が出る。
    await expect(box).toContainText("ほかの窓");
    await expect(box).toContainText("0個");
  });

  test("コピーのボタンがある", async ({ page }) => {
    await openSettings(page);
    await expect(page.locator("[data-boot-copy]")).toBeVisible();
  });
});

// 使っていない機能を外す前に、件数で確かめるための欄。
test.describe("使用状況", () => {
  test("⚙ に件数が出て、題名は出ない", async ({ page }) => {
    await openSettings(page);
    const box = page.locator("[data-usage-report]");
    await expect(box).toContainText("タスク 9件");
    await expect(box).toContainText("7days（日付つき）: 3");
    await expect(box).toContainText("キャンバス配置: 0");
    await expect(box).not.toContainText("親タスク");
    await expect(page.locator("[data-usage-copy]")).toBeVisible();
  });
});
