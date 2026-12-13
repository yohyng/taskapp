import { test, expect, storedTasks, todayKey, dragTo, centerOf } from "./helpers.js";

// 7days の行は、真ん中に落とせば子、上下の端に落とせばその前後に入る。
// 端を使えないと、並べ替えのつもりが毎回親子になってしまう。
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});

const dayRow = (page, id) => page.locator(`[data-daytask][data-task-id="${id}"]`).first();
// その日に出ている順。並べ替えの結果はここで見る。
const dayOrder = (page) => page.evaluate(() =>
  [...document.querySelectorAll("[data-daytask][data-task-id]")].map((e) => e.getAttribute("data-task-id")));
const parentOf = async (page, id) => (await storedTasks(page)).find((x) => x.id === id).parentId;

async function edgeOf(locator, where) {
  const b = await locator.boundingBox();
  if (!b) throw new Error("要素が画面上に見つからない");
  return { x: b.x + b.width / 2, y: where === "top" ? b.y + 2 : b.y + b.height - 2 };
}

test.describe("7days で行と行のあいだに差し込む", () => {
  test("上の端に落とすと、その行の前に入る（子にならない）", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "いち", { scheduledDate: d }),
        t("b", "に", { scheduledDate: d }),
        t("c", "さん", { scheduledDate: d }),
      ],
    });
    expect(await dayOrder(page)).toEqual(["a", "b", "c"]);

    await dragTo(page, await centerOf(dayRow(page, "c")), await edgeOf(dayRow(page, "b"), "top"));

    await expect.poll(() => dayOrder(page)).toEqual(["a", "c", "b"]);
    expect(await parentOf(page, "c")).toBeFalsy();
  });

  test("下の端に落とすと、その行の後ろに入る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "いち", { scheduledDate: d }),
        t("b", "に", { scheduledDate: d }),
        t("c", "さん", { scheduledDate: d }),
      ],
    });

    await dragTo(page, await centerOf(dayRow(page, "c")), await edgeOf(dayRow(page, "a"), "bottom"));

    await expect.poll(() => dayOrder(page)).toEqual(["a", "c", "b"]);
    expect(await parentOf(page, "c")).toBeFalsy();
  });

  test("真ん中に落としたときは、これまで通り子になる", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [t("a", "おや", { scheduledDate: d }), t("c", "こ", { scheduledDate: d })],
    });

    await dragTo(page, await centerOf(dayRow(page, "c")), await centerOf(dayRow(page, "a")));

    await expect.poll(() => parentOf(page, "c")).toBe("a");
  });

  test("別の日の行の端に落とすと、その日に移って隣に並ぶ", async ({ page, seed }) => {
    const d = todayKey();
    // 週は月曜から日曜まで。日曜に「翌日」を使うと画面に出ていない日になる。
    const next = (() => {
      const x = new Date();
      x.setDate(x.getDate() + (x.getDay() === 0 ? -1 : 1));
      return todayKey(x);
    })();
    await seed({
      tasks: [t("a", "きょう", { scheduledDate: d }), t("c", "あした", { scheduledDate: next })],
    });

    await dragTo(page, await centerOf(dayRow(page, "c")), await edgeOf(dayRow(page, "a"), "bottom"));

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "c").scheduledDate).toBe(d);
    expect(await parentOf(page, "c")).toBeFalsy();
  });
});
