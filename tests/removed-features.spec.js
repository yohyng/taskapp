import { test, expect, block } from "./helpers.js";

// 使っていなかったので外した機能が、画面に残っていないことを確かめる。
// （データの欄そのものは消していない。出入り口だけを外している。）

async function openSlash(page, id) {
  await block(page, id).locator("div.cursor-pointer").first().dblclick();
  await expect(page.locator("textarea")).toHaveCount(1);
  await page.keyboard.press("End");
  await page.keyboard.type(" /");
}
const menuPanel = (page) => page.locator("div.absolute.top-full");

test.describe("外した機能", () => {
  test("スラッシュメニューに「キャンバス」が出ない", async ({ page }) => {
    await openSlash(page, "a-solo");
    await expect(menuPanel(page).locator("button", { hasText: "日付を外す" })).toBeVisible();
    await expect(menuPanel(page).locator("button", { hasText: "キャンバス" })).toHaveCount(0);
  });

  test("STOCK の段も、スラッシュの「STOCK」も出ない", async ({ page }) => {
    await expect(page.getByText("STOCKビューを追加")).toHaveCount(0);
    await openSlash(page, "a-solo");
    await page.keyboard.type("stock");
    await expect(menuPanel(page).locator("button", { hasText: "STOCK" })).toHaveCount(0);
  });

  test("STOCK に入れたままだったタスクは、TRAY に出てくる（見えなくならない）", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "old-stock", title: "むかし寝かせたやつ", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: "", stock: true, stockViewId: "stock",
      }],
    });
    await expect(page.getByText("むかし寝かせたやつ", { exact: true })).toBeVisible();
  });

  test("タスクの詳細に「固定日」「繰り返し」の欄が出ない", async ({ page }) => {
    await block(page, "a-solo").hover();
    await block(page, "a-solo").locator('button[title="詳細を開く"]').first().click({ force: true });
    const inspector = page.locator("aside").filter({ hasText: "Status" });
    await expect(inspector).toBeVisible();
    await expect(inspector).toContainText("Due");
    await expect(inspector).not.toContainText("Pin日");
    await expect(inspector).not.toContainText("Repeat");
  });
});
