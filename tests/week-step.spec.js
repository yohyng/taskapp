import { test, expect, storedTask, todayKey } from "./helpers.js";

// 7days を1日ずつ動かす。日曜を左端にして、そこから1週間を並べて調整できるように。
const keyOf = (d) => todayKey(d);
const addDays = (key, n) => {
  const [y, m, d] = key.split("-").map(Number);
  return keyOf(new Date(y, m - 1, d + n));
};
const weekdayOf = (key) => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d).getDay(); };
const heads = (page) => page.evaluate(() =>
  [...document.querySelectorAll("[data-week-cols] [data-day-head]")].map((e) => e.getAttribute("data-day-head")));
const nav = (page, title) => page.locator(`[data-week-nav] button[title="${title}"]`);

test.describe("7days を1日ずつ動かす", () => {
  test("+1日・−1日で、左端の日が1日ずつ動く（7日ぶん並ぶ）", async ({ page }) => {
    const before = await heads(page);
    expect(before).toHaveLength(7);
    expect(weekdayOf(before[0])).toBe(1); // いつもは月曜始まり

    await nav(page, "1日先へ").click();
    await expect.poll(() => heads(page)).toEqual(before.map((k) => addDays(k, 1)));
    await nav(page, "1日先へ").click();
    await expect.poll(async () => (await heads(page))[0]).toBe(addDays(before[0], 2));
    await nav(page, "1日前へ").click();
    await expect.poll(async () => (await heads(page))[0]).toBe(addDays(before[0], 1));
    // 週の矢印は、今まで通り7日
    await nav(page, "次の週へ").click();
    await expect.poll(async () => (await heads(page))[0]).toBe(addDays(before[0], 8));

    await page.getByRole("button", { name: "今週に戻す" }).click();
    await expect.poll(() => heads(page)).toEqual(before);
    await expect(page.getByRole("button", { name: "今週に戻す" })).toHaveCount(0);
  });

  test("日曜を左端にすると、日曜〜土曜の7列になる（土日は離れて並ぶ）", async ({ page }) => {
    // 今週の月曜の前日＝日曜
    await nav(page, "1日前へ").click();
    const keys = await heads(page);
    expect(keys.map(weekdayOf)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    await expect(page.locator("[data-week-nav]")).toContainText("(日)");
    // 1列ずつ横に並ぶ（日曜と土曜は別の列）
    const sun = await page.locator(`[data-day-col="${keys[0]}"]`).boundingBox();
    const mon = await page.locator(`[data-day-col="${keys[1]}"]`).boundingBox();
    const sat = await page.locator(`[data-day-col="${keys[6]}"]`).boundingBox();
    expect(mon.x).toBeGreaterThan(sun.x + sun.width / 2);
    expect(sat.x).toBeGreaterThan(mon.x);
    expect(Math.abs(sat.y - sun.y)).toBeLessThan(4);

    // 土日がつながる並び（土曜始まり）では、今まで通り土日を1列に重ねる
    await nav(page, "1日前へ").click();
    const satStart = await heads(page);
    expect(weekdayOf(satStart[0])).toBe(6);
    const s = await page.locator(`[data-day-col="${satStart[0]}"]`).boundingBox();
    const u = await page.locator(`[data-day-col="${satStart[1]}"]`).boundingBox();
    expect(Math.abs(u.x - s.x)).toBeLessThan(4);
    expect(u.y).toBeGreaterThan(s.y);
  });

  test("ずらした並びでも、その日の列にタスクが出て、そこへ足せる", async ({ page, seed }) => {
    const t = todayKey();
    const mon = addDays(t, -((weekdayOf(t) + 6) % 7));
    const nextMon = addDays(mon, 7);
    await seed({ tasks: [{
      id: "next", title: "来週の月曜", category: "", project: "", status: "未着手",
      parentId: null, archived: false, plain: true, scheduledDate: nextMon,
    }] });
    await expect(page.locator(`[data-day-col="${nextMon}"]`)).toHaveCount(0);
    for (let i = 0; i < 6; i += 1) await nav(page, "1日先へ").click(); // 日曜始まり（今週の日曜〜来週の土曜）
    await expect.poll(async () => (await heads(page))[0]).toBe(addDays(mon, 6));
    const col = page.locator(`[data-day-col="${nextMon}"]`);
    await expect(col.locator('[data-daytask][data-task-id="next"]')).toContainText("来週の月曜");

    // 来週の月曜の列へ足す
    await col.getByPlaceholder(/追加/).first().fill("ずらして足した");
    await col.getByPlaceholder(/追加/).first().press("Enter");
    await expect(col).toContainText("ずらして足した");
  });

  test("「今日から」で、今日が左端に来る", async ({ page }) => {
    const t = todayKey();
    const btn = page.getByRole("button", { name: "今日から" });
    if (weekdayOf(t) === 1) {
      // 月曜はもともと左端なので出さない
      await expect(btn).toHaveCount(0);
      return;
    }
    await btn.click();
    await expect.poll(async () => (await heads(page))[0]).toBe(t);
    await expect(btn).toHaveCount(0);
    expect(await storedTask(page, "d-1")).not.toBe(null);
  });
});
