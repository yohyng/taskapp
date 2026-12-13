import { test, expect, storedTask, todayKey, dragTo, centerOf } from "./helpers.js";

// 7days の下の PJ の箱から持ってきたタスクには、もといた箱の札（見出しの色）が付く。
const base = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const boardHead = (id, title, color) => base(id, title, { blockType: "column", pageId: "board-7days", rowKey: "pj", col: 0, style: { color } });
const boardItem = (id, title) => base(id, title, { pageId: "board-7days", rowKey: "pj", col: 0 });
const dayRow = (page, id) => page.locator(`[data-day-col="${todayKey()}"] [data-daytask][data-task-id="${id}"]`).first();

test("PJ の箱から日の列へ持ってくると、箱に残ったまま日にも出て、見出しの色の札が付く", async ({ page, seed }) => {
  await seed({ tasks: [boardHead("h", "SCBF2027", "#f472b6"), boardItem("c", "qrのやつのアプリ作る？")] });
  const from = page.locator('[data-board] [data-task-id="c"]').first();
  await from.hover();
  const col = page.locator(`[data-day-col="${todayKey()}"]`).first();
  const box = await col.boundingBox();
  await dragTo(page, await centerOf(from), { x: box.x + box.width / 2, y: box.y + box.height - 30 }, 30);

  await expect.poll(async () => (await storedTask(page, "c")).scheduledDate).toBe(todayKey());
  const stored = await storedTask(page, "c");
  // 箱からは出さない（本文・段・列はそのまま）
  expect([stored.pageId, stored.rowKey, stored.col]).toEqual(["board-7days", "pj", 0]);
  await expect(page.locator('[data-board] [data-task-id="c"]').first()).toBeVisible();

  const chip = dayRow(page, "c").locator('[data-pj-tag="SCBF2027"]');
  await expect(chip).toBeVisible();
  // 見出しの色で出る
  const color = await chip.evaluate((e) => getComputedStyle(e).color);
  expect(color).toBe("rgb(244, 114, 182)");
});

test("見出しの名前を変えたら、札も新しい名前で出る", async ({ page, seed }) => {
  await seed({
    tasks: [
      boardHead("h", "SCBF2028", "#22c55e"),
      base("c", "qrのやつのアプリ作る？", { scheduledDate: todayKey(), style: { pjTag: { headId: "h", label: "SCBF2027", color: "#f472b6" } } }),
    ],
  });
  await expect(dayRow(page, "c").locator('[data-pj-tag="SCBF2028"]')).toBeVisible();
});

test("見出しが消えていても、覚えた名前で札を出す", async ({ page, seed }) => {
  await seed({
    tasks: [base("c", "qrのやつのアプリ作る？", { scheduledDate: todayKey(), style: { pjTag: { headId: "gone", label: "SCBF2027", color: "#f472b6" } } })],
  });
  await expect(dayRow(page, "c").locator('[data-pj-tag="SCBF2027"]')).toBeVisible();
});

test("箱に戻したら、札は外れる", async ({ page, seed }) => {
  await seed({
    tasks: [
      boardHead("h", "SCBF2027", "#f472b6"),
      boardItem("x", "箱の中のもう一つ"),
      base("c", "qrのやつのアプリ作る？", { scheduledDate: todayKey(), style: { pjTag: { headId: "h", label: "SCBF2027", color: "#f472b6" } } }),
    ],
  });
  const from = dayRow(page, "c");
  await from.hover();
  await dragTo(page, await centerOf(from), await centerOf(page.locator('[data-board] [data-task-id="x"]').first()), 30);
  await expect.poll(async () => (await storedTask(page, "c")).pageId).toBe("board-7days");
  expect((await storedTask(page, "c")).style?.pjTag).toBeUndefined();
});

test("日のほうで完了にすると、箱のほうも完了になる（同じタスク）", async ({ page, seed }) => {
  await seed({
    tasks: [
      boardHead("h", "SCBF2027", "#f472b6"),
      { ...boardItem("c", "qrのやつのアプリ作る？"), scheduledDate: todayKey() },
    ],
  });
  await expect(dayRow(page, "c")).toBeVisible();
  await expect(page.locator('[data-board] [data-task-id="c"]').first()).toBeVisible();

  await dayRow(page, "c").locator('button[aria-label="完了にする"]').click();
  await expect.poll(async () => (await storedTask(page, "c")).status).toBe("完了");
  // 箱の行も、完了の見た目になる
  await expect.poll(() => page.locator('[data-board] [data-task-id="c"]').first()
    .evaluate((e) => [...e.querySelectorAll("*")].some((n) => getComputedStyle(n).textDecorationLine.includes("line-through")))).toBe(true);
});

test("日の中で別の日へ動かしても、箱には残る", async ({ page, seed }) => {
  const d = todayKey();
  await seed({
    tasks: [
      boardHead("h", "SCBF2027", "#f472b6"),
      { ...boardItem("c", "qrのやつのアプリ作る？"), scheduledDate: d },
    ],
  });
  const other = await page.evaluate((d) => {
    const cols = [...document.querySelectorAll("[data-day-col]")].map((e) => e.getAttribute("data-day-col"));
    return cols.find((k) => k !== d);
  }, d);
  const from = dayRow(page, "c");
  await from.hover();
  const col = page.locator(`[data-day-col="${other}"]`).first();
  const box = await col.boundingBox();
  await dragTo(page, await centerOf(from), { x: box.x + box.width / 2, y: box.y + box.height - 30 }, 30);

  await expect.poll(async () => (await storedTask(page, "c")).scheduledDate).toBe(other);
  expect((await storedTask(page, "c")).pageId).toBe("board-7days");
});

test("箱の中の子の行も、日へ持ってくると箱に残ったまま日にも出る", async ({ page, seed }) => {
  await seed({
    tasks: [
      boardHead("h", "SEPARATION", "#38bdf8"),
      boardItem("a", "知財周り検討"),
      base("k", "内藤さん返信", { pageId: "board-7days", parentId: "a" }),
    ],
  });
  const from = page.locator('[data-board] [data-task-id="k"]').first();
  await expect(from).toBeVisible();
  await from.hover();
  const col = page.locator(`[data-day-col="${todayKey()}"]`).first();
  const box = await col.boundingBox();
  await dragTo(page, await centerOf(from), { x: box.x + box.width / 2, y: box.y + box.height - 30 }, 30);

  await expect.poll(async () => (await storedTask(page, "k")).scheduledDate).toBe(todayKey());
  const stored = await storedTask(page, "k");
  // 親子も本文もそのまま
  expect([stored.parentId, stored.pageId]).toEqual(["a", "board-7days"]);
  await expect(page.locator('[data-board] [data-task-id="k"]').first()).toBeVisible();
  // 日にも出て、箱の札が付く
  await expect(dayRow(page, "k").locator('[data-pj-tag="SEPARATION"]')).toBeVisible();

  // 日のほうで完了にすると、箱のほうも完了
  await dayRow(page, "k").locator('button[aria-label="完了にする"]').click();
  await expect.poll(async () => (await storedTask(page, "k")).status).toBe("完了");
});

test("箱の中の子の行を、日の中の行の上に落としても箱からは出ない", async ({ page, seed }) => {
  await seed({
    tasks: [
      base("x", "ほかの用事", { scheduledDate: todayKey() }),
      boardHead("h", "SEPARATION", "#38bdf8"),
      boardItem("a", "知財周り検討"),
      base("k", "内藤さん返信", { pageId: "board-7days", parentId: "a" }),
    ],
  });
  const from = page.locator('[data-board] [data-task-id="k"]').first();
  await from.hover();
  await dragTo(page, await centerOf(from), await centerOf(dayRow(page, "x")), 30);

  await expect.poll(async () => (await storedTask(page, "k")).scheduledDate).toBe(todayKey());
  const stored = await storedTask(page, "k");
  expect([stored.parentId, stored.pageId]).toEqual(["a", "board-7days"]);
  expect((await storedTask(page, "x")).parentId).toBeFalsy();
});
