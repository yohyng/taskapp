import { test, expect, storedTasks, todayKey } from "./helpers.js";

// Tab で字下げしても、書いていた行はそのまま書き続けられる。
// 行は別の親の下へ移るので要素ごと作り直される。そこで編集が閉じると
// カーソルが消え、打ち直すのに掴み直しが要る。
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});

const focusedValue = (page) => page.evaluate(() => {
  const el = document.activeElement;
  return el?.tagName === "TEXTAREA" ? el.value : `<${el?.tagName}>`;
});

test.describe("Tab で字下げしてもカーソルが残る", () => {
  test("TRAY: 字下げの直後にそのまま続きを打てる", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "おや"), t("c", "こ")] });
    await page.locator('[data-task-id="c"]').first().dblclick();
    await page.waitForSelector("textarea");
    await page.keyboard.press("End");
    await page.keyboard.press("Tab");

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "c").parentId).toBe("a");
    await expect.poll(() => focusedValue(page)).toBe("こ");

    await page.keyboard.type("ども");
    await expect.poll(() => focusedValue(page)).toBe("こども");
  });

  test("7days: 字下げの直後にそのまま続きを打てる", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "おや", { scheduledDate: d }), t("c", "こ", { scheduledDate: d })] });
    await page.locator('[data-daytask][data-task-id="c"]').first().locator("div.cursor-text, div.cursor-pointer").first().click();
    await page.waitForSelector("textarea");
    await page.keyboard.press("End");
    await page.keyboard.press("Tab");

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "c").parentId).toBe("a");
    await expect.poll(() => focusedValue(page)).toBe("こ");

    await page.keyboard.type("ども");
    await expect.poll(() => focusedValue(page)).toBe("こども");
  });

  test("カーソルは押す前の位置に戻る（末尾でなくてもよい）", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "おや"), t("c", "こども")] });
    await page.locator('[data-task-id="c"]').first().dblclick();
    await page.waitForSelector("textarea");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Tab");

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "c").parentId).toBe("a");
    await page.keyboard.type("の");
    await expect.poll(() => focusedValue(page)).toBe("このども");
  });
});
