import { test, expect, storedTasks, todayKey } from "./helpers.js";

// 子の行を Backspace で消したら、カーソルは1つ上（＝先頭の子なら親）に戻る。
// 戻り先がないと、消したあと宙ぶらりんになって掴み直しが要る。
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
const ids = (page) => storedTasks(page).then((x) => x.map((r) => r.id));

test.describe("子を消したら親にカーソルが戻る", () => {
  test("TRAY: 先頭の子を消すと親を書ける状態になる", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "おや"), t("c", "こ", { parentId: "a" })] });
    await page.locator('[data-task-id="c"]').first().dblclick();
    await page.waitForSelector("textarea");
    await page.keyboard.press("End");
    await page.keyboard.press("Backspace"); // 「こ」が消えて空になる
    await page.keyboard.press("Backspace"); // 空の行を消す

    await expect.poll(() => ids(page)).toEqual(["a"]);
    await expect.poll(() => focusedValue(page)).toBe("おや");
    await page.keyboard.type("です");
    await expect.poll(() => focusedValue(page)).toBe("おやです");
  });

  test("TRAY: 2つめの子を消すと、前の子に戻る", async ({ page, seed }) => {
    await seed({
      tasks: [t("a", "おや"), t("c1", "いち", { parentId: "a" }), t("c2", "に", { parentId: "a" })],
    });
    await page.locator('[data-task-id="c2"]').first().dblclick();
    await page.waitForSelector("textarea");
    await page.keyboard.press("End");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");

    await expect.poll(() => ids(page)).toEqual(["a", "c1"]);
    await expect.poll(() => focusedValue(page)).toBe("いち");
  });

  test("7days: 先頭の子を消すと親を書ける状態になる", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [t("a", "おや", { scheduledDate: d }), t("c", "こ", { scheduledDate: d, parentId: "a" })],
    });
    await page.locator('[data-daytask][data-task-id="c"]').first().locator("div.cursor-text, div.cursor-pointer").first().click();
    await page.waitForSelector("textarea");
    await page.keyboard.press("End");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");

    await expect.poll(() => ids(page)).toEqual(["a"]);
    await expect.poll(() => focusedValue(page)).toBe("おや");
    await page.keyboard.type("です");
    await expect.poll(() => focusedValue(page)).toBe("おやです");
  });
});
