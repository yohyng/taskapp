import { test, expect, storedTask, storedTasks } from "./helpers.js";

// PJ の箱の中で Shift+Tab（字下げを戻す）しても、別の箱へ飛ばない。
const BOARD = "board-7days";
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: BOARD,
  rowKey: "r", col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const rowEl = (page, id) => page.locator(`[data-board] [data-task-id="${id}"]`).first();
// 画面の上での並び（data-task-id の出てくる順）
const screenOrder = (page) => page.evaluate(() =>
  [...document.querySelectorAll("[data-board] [data-task-id]")].map((e) => e.getAttribute("data-task-id")));

async function editRow(page, id) {
  await rowEl(page, id).locator("div.cursor-text").first().click();
  await expect(page.locator("[data-board] textarea[data-block-input]").first()).toBeFocused();
}

test.describe("箱の中の Shift+Tab", () => {
  // 左の列に SEPARATION と NOMLAB の箱が縦に並ぶ。SEPARATION の中の子「kid」は、
  // 配列の上では NOMLAB の見出しより後ろにいる（あとから書き足した行など）。
  const seedRows = [
    t("sep", "SEPARATION", { blockType: "column", style: { color: "#38bdf8" } }),
    t("a", "知財周り検討"),
    t("b", "スライムのやつ"),
    t("nom", "NOMLAB", { blockType: "column", style: { color: "#f87171" } }),
    t("c", "未来研ドキュメント"),
    t("kid", "三菱ケミカル須藤さん連絡", { parentId: "a", rowKey: null }),
  ];

  test("子の行を Shift+Tab で戻しても、同じ箱の、親のすぐ下に出る", async ({ page, seed }) => {
    await seed({ tasks: seedRows });
    await editRow(page, "kid");
    await page.keyboard.press("Shift+Tab");

    await expect.poll(async () => (await storedTask(page, "kid")).parentId).toBeFalsy();
    const kid = await storedTask(page, "kid");
    expect([kid.rowKey, kid.col]).toEqual(["r", 0]);
    // 画面でも、知財周り検討のすぐ下、NOMLAB の見出しより上
    await expect.poll(async () => {
      const order = await screenOrder(page);
      return order.indexOf("kid") === order.indexOf("a") + 1 && order.indexOf("kid") < order.indexOf("nom");
    }).toBe(true);
    // 書いている状態のまま（続けて打てる）
    await expect(page.locator("[data-board] textarea[data-block-input]").first()).toBeFocused();
  });

  test("深い行は1段だけ戻る（いきなりいちばん上に出ない）", async ({ page, seed }) => {
    await seed({ tasks: [...seedRows, t("deep", "もっと深い", { parentId: "kid", rowKey: null })] });
    await editRow(page, "deep");
    await page.keyboard.press("Shift+Tab");
    await expect.poll(async () => (await storedTask(page, "deep")).parentId).toBe("a");
  });

  test("選んでまとめて Shift+Tab しても、同じ箱に留まる", async ({ page, seed }) => {
    await seed({ tasks: seedRows });
    await editRow(page, "kid");
    await page.keyboard.press("Escape"); // 書くのをやめて、行を選んだ状態に
    await page.keyboard.press("Shift+Tab");
    await expect.poll(async () => (await storedTask(page, "kid")).parentId).toBeFalsy();
    const rows = await storedTasks(page);
    const ids = rows.filter((r) => r.pageId === BOARD && !r.parentId).map((r) => r.id);
    expect(ids.indexOf("kid")).toBe(ids.indexOf("a") + 1);
    expect(ids.indexOf("kid")).toBeLessThan(ids.indexOf("nom"));
  });
});
