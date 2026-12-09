import { test, expect, storedTasks, todayKey } from "./helpers.js";

// トグルは本文だけのものではない。TRAY や 7days でトグルにしたら、
// そこでも三角で開け閉めできて、閉じているあいだは子が隠れる。
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});

const shown = (page, id) => page.locator(`[data-task-id="${id}"]`).first();

test.describe("タスク側のトグル", () => {
  test("TRAY: トグルにすると三角で開け閉めできる", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "おや"), t("c", "こ", { parentId: "a" })] });
    await shown(page, "a").dblclick();
    await page.waitForSelector("textarea");
    await page.keyboard.press("End");
    await page.keyboard.type(" /トグル");
    await page.keyboard.press("Enter");

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a").blockType).toBe("toggle");
    const arrow = shown(page, "a").locator('button[title="閉じる"]');
    await expect(arrow).toBeVisible();

    await arrow.click();
    await expect(shown(page, "c")).toHaveCount(0);
    await expect(shown(page, "a").locator('button[title="開く"]')).toBeVisible();

    await shown(page, "a").locator('button[title="開く"]').click();
    await expect(shown(page, "c")).toBeVisible();
  });

  test("7days: トグルにすると三角で開け閉めできる", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [t("a", "おや", { scheduledDate: d }), t("c", "こ", { scheduledDate: d, parentId: "a" })],
    });
    const row = page.locator('[data-daytask][data-task-id="a"]').first();
    await row.locator("div.cursor-text, div.cursor-pointer").first().click();
    await page.waitForSelector("textarea");
    await page.keyboard.press("End");
    await page.keyboard.type(" /トグル");
    await page.keyboard.press("Enter");

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a").blockType).toBe("toggle");
    await page.locator('[data-daytask][data-task-id="a"]').first().locator('button[title="閉じる"]').click();
    await expect(page.locator('[data-daytask][data-task-id="c"]')).toHaveCount(0);
  });

  test("閉じた状態は本文と分け合う（同じ行は同じ状態）", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "おや", { blockType: "toggle" }), t("c", "こ", { parentId: "a" })] });
    await shown(page, "a").locator('button[title="閉じる"]').click();
    await expect(shown(page, "c")).toHaveCount(0);

    await page.reload();
    await expect(shown(page, "a").locator('button[title="開く"]')).toBeVisible();
    await expect(shown(page, "c")).toHaveCount(0);
  });
});
