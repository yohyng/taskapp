import { test, expect, storedTasks, todayKey, dragTo, centerOf } from "./helpers.js";

// Ctrl+Z / Cmd+Z で戻せること。
const BOARD = "board-7days";
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: BOARD,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const byTitle = async (page, s) => (await storedTasks(page)).find((x) => x.title === s);
const boardTasks = async (page) => (await storedTasks(page)).filter((x) => x.pageId === BOARD);
const row = (page, s) => page.locator("[data-board] [data-task-id]").filter({ hasText: s }).first();
const undo = async (page) => {
  await page.keyboard.press("Escape");          // 編集から出る
  await page.locator("header").click();          // 文字入力から外す
  await page.keyboard.press("ControlOrMeta+z");
};

test.describe("Ctrl+Z で戻せる", () => {
  test("消したブロックが戻る", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "消される行"), t("b", "のこる行")] });

    await row(page, "消される行").hover();
    await row(page, "消される行").locator('span[data-block-grip]').click();
    await page.locator("[data-block-menu]").getByText("削除", { exact: true }).click();
    await expect.poll(async () => await byTitle(page, "消される行")).toBeUndefined();

    await undo(page);
    await expect.poll(async () => (await byTitle(page, "消される行"))?.title).toBe("消される行");
  });

  test("消した列が戻る", async ({ page, seed }) => {
    await seed({
      tasks: [
        t("c1", "NOMLAB", { blockType: "column", rowKey: "r1", col: 0 }),
        t("k", "中の行", { rowKey: "r1", col: 0 }),
      ],
    });
    await row(page, "NOMLAB").hover();
    await row(page, "NOMLAB").locator('span[data-block-grip]').click();
    await page.locator("[data-block-menu]").getByText("この列を消す", { exact: false }).click();
    await expect.poll(async () => await byTitle(page, "NOMLAB")).toBeUndefined();

    await undo(page);
    await expect.poll(async () => (await byTitle(page, "NOMLAB"))?.blockType).toBe("column");
    expect((await byTitle(page, "中の行")).rowKey).toBe("r1");
  });

  test("字の大きさを変えたのが戻る", async ({ page, seed }) => {
    await seed({ tasks: [t("c1", "NOMLAB", { blockType: "column", rowKey: "r1", col: 0 })] });

    await row(page, "NOMLAB").hover();
    await row(page, "NOMLAB").locator('span[data-block-grip]').click();
    await page.locator("[data-block-menu]").getByTitle("大きく").click();
    await expect.poll(async () => (await byTitle(page, "NOMLAB")).style?.size).toBeTruthy();

    await undo(page);
    await expect.poll(async () => (await byTitle(page, "NOMLAB")).style?.size).toBeFalsy();
  });

  test("足した列が戻る", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "もとの行")] });
    await page.getByRole("button", { name: "＋PJ" }).click();
    await page.keyboard.press("Escape");
    await expect.poll(async () =>
      (await boardTasks(page)).filter((x) => x.blockType === "column").length).toBe(1);

    await undo(page);
    await expect.poll(async () =>
      (await boardTasks(page)).filter((x) => x.blockType === "column").length).toBe(0);
  });

  test("7days に置いたのが戻る", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "予定にする", { pageId: null })] });

    const r = page.locator('[data-task-id="a"]').first();
    await r.locator("div.cursor-text, div.cursor-pointer").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" /今日");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await byTitle(page, "予定にする")).scheduledDate).toBe(todayKey());

    await undo(page);
    await expect.poll(async () => (await byTitle(page, "予定にする")).scheduledDate).toBe("");
  });
});

// 書いている最中・ドラッグの直後・空の「追加…」欄でも、Ctrl+Z / Ctrl+Y が効く。
test.describe("どこにいても Ctrl+Z / Ctrl+Y", () => {
  const dayRow = (page, id) => page.locator(`[data-day-col="${todayKey()}"] [data-daytask][data-task-id="${id}"]`).first();

  test("行を書いている最中の Ctrl+Z で、打った字が戻り、Ctrl+Y で進む", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "もとの名前")] });
    await row(page, "もとの名前").locator("div.cursor-text, div.cursor-pointer").first().click();
    const box = page.locator("[data-board] textarea[data-block-input]").first();
    await expect(box).toBeFocused();
    await page.keyboard.press("End");
    await page.keyboard.type("を足した");
    // 打ってすぐ（自動保存の前）でも戻る
    await page.keyboard.press("Control+z");
    await expect(box).toHaveValue("もとの名前");
    await expect.poll(async () => (await byTitle(page, "もとの名前"))?.id).toBe("a");
    // 書いている欄からは抜けない
    await expect(box).toBeFocused();

    await page.keyboard.press("Control+y");
    await expect(box).toHaveValue("もとの名前を足した");
    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a")?.title).toBe("もとの名前を足した");
  });

  test("箱から日へ持ってきた直後の Ctrl+Z で戻り、Ctrl+Y でまた出る", async ({ page, seed }) => {
    await seed({
      tasks: [
        t("h", "SEPARATION", { blockType: "column", rowKey: "pj", col: 0, style: { color: "#38bdf8" } }),
        t("k", "内藤さん返信", { rowKey: "pj", col: 0 }),
      ],
    });
    const from = page.locator('[data-board] [data-task-id="k"]').first();
    await from.hover();
    const col = page.locator(`[data-day-col="${todayKey()}"]`).first();
    const b = await col.boundingBox();
    await dragTo(page, await centerOf(from), { x: b.x + b.width / 2, y: b.y + b.height - 30 }, 30);
    await expect.poll(async () => (await byTitle(page, "内藤さん返信")).scheduledDate).toBe(todayKey());

    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await byTitle(page, "内藤さん返信")).scheduledDate).toBe("");
    await expect(dayRow(page, "k")).toHaveCount(0);

    await page.keyboard.press("Control+y");
    await expect.poll(async () => (await byTitle(page, "内藤さん返信")).scheduledDate).toBe(todayKey());
  });

  test("空の「追加…」欄にいるときの Ctrl+Z で、いま足したタスクが消える", async ({ page, seed }) => {
    await seed({ tasks: [] });
    const add = page.locator(`[data-day-col="${todayKey()}"] input[data-app-undo]`).first();
    await add.click();
    await page.keyboard.type("足したタスク");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await byTitle(page, "足したタスク"))?.scheduledDate).toBe(todayKey());
    await expect(add).toHaveValue("");

    await add.focus();
    await page.keyboard.press("Control+z");
    await expect.poll(async () => await byTitle(page, "足したタスク")).toBeUndefined();
  });

  test("字が入っている欄の Ctrl+Z は、ふつうの字の取り消しのまま", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "のこる", { pageId: null, scheduledDate: todayKey() })] });
    const add = page.locator(`[data-day-col="${todayKey()}"] input[data-app-undo]`).first();
    await add.click();
    await page.keyboard.type("書きかけ");
    await page.keyboard.press("Control+z");
    // アプリの取り消しは走らない（タスクは消えない）
    await page.waitForTimeout(200);
    expect(await byTitle(page, "のこる")).toBeTruthy();
  });
});
