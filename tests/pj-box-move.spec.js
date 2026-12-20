import { test, expect, storedTasks } from "./helpers.js";

// 箱を見出しごと動かすと、画面で箱の中に見えている行は全部ついてくる。
// 配列の上で見出しより前に並んでいる行も、画面では箱の中に出るので、置いていかない。

const BOARD = "board-7days";
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: BOARD,
  rowKey: "r1", col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const pj = (id, title, col) => t(id, title, { blockType: "column", col });
const under = (id, title, col, n) => Array.from({ length: n }, (_, i) => t(`${id}-${i}`, `${title} の ${i + 1}`, { col }));

const dragPj = async (page, title, to) => {
  const box = page.locator("[data-col-box]").filter({ hasText: title }).first();
  await box.hover();
  const from = await box.locator("[data-pj-grab]").first().boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.move(to.x, to.y, { steps: 2 });
  await page.mouse.up();
};

test("見出しより前に並んでいる行も、箱ごと積んだ先へついてくる", async ({ page, seed }) => {
  await seed({ tasks: [
    pj("c1", "ALPHA", 0), ...under("a", "ALPHA", 0, 10),
    // SEPARATION の箱：配列では見出しより前に 3 行（画面では箱の中に出る）
    t("s1", "NOL の立面図"), t("s2", "モデルデータ"), t("s3", "スライム"),
    pj("c2", "SEPARATION", 1),
    t("s4", "打ち上げ", { col: 1 }), t("s5", "図面周り", { col: 1 }),
  ].map((x) => (["s1", "s2", "s3"].includes(x.id) ? { ...x, col: 1 } : x)) });

  // 画面では 5 行とも SEPARATION の箱の中
  const sep = page.locator("[data-col-box]").filter({ hasText: "SEPARATION" });
  for (const title of ["NOL の立面図", "モデルデータ", "スライム", "打ち上げ", "図面周り"]) {
    await expect(sep).toContainText(title);
  }

  // ALPHA の列の下へ積む
  const alpha = await page.locator('[data-row-key] [data-col-index="0"]').first().boundingBox();
  await dragPj(page, "SEPARATION", { x: alpha.x + alpha.width / 2, y: alpha.y + alpha.height * 0.9 });

  await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "c2")?.col).toBe(0);
  const stored = await storedTasks(page);
  for (const id of ["s1", "s2", "s3", "s4", "s5"]) {
    expect(stored.find((x) => x.id === id).col, id).toBe(0);
  }
  // 元の列は空になって消え、置き去りの行は残らない
  await expect(page.locator("[data-row-key] [data-col-index]")).toHaveCount(1);
  const stacked = page.locator('[data-col-index="0"] [data-col-box]');
  await expect(stacked).toHaveCount(2);
  // 行き先でも 5 行とも SEPARATION の箱の中（上の ALPHA の箱に入らない）
  for (const title of ["NOL の立面図", "モデルデータ", "スライム", "打ち上げ", "図面周り"]) {
    await expect(stacked.nth(1)).toContainText(title);
    await expect(stacked.nth(0)).not.toContainText(title);
  }
});
