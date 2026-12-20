import { test, expect, todayKey, STORAGE_KEY } from "./helpers.js";

// ⚙ の「繰り返しの予定」。カレンダーと 7days に出る「↺ 名前」を、足す・直す・消す。

const COLORS = [
  { key: "WORK", label: "しごと", tone: "sky" },
  { key: "HOME", label: "いえ", tone: "rose" },
];
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

const storedRules = (page) => page.evaluate((key) =>
  JSON.parse(localStorage.getItem(key) || "{}").projectRules || {}, STORAGE_KEY);

async function openEditor(page) {
  await page.locator('button[title="Settings"]').first().click();
  const editor = page.locator("[data-repeat-editor]");
  await expect(editor).toBeVisible();
  return editor;
}
const inToday = (page, name) =>
  page.locator(`[data-day-col="${todayKey()}"] [data-repeat-entry="${name}"]`);
const row = (editor, name) => editor.locator(`[data-repeat-rule="${name}"]`);

test.describe("繰り返しの予定の編集", () => {
  test("足すと、一覧と今日の欄に出て、手元の保存にも入る", async ({ page, seed }) => {
    await seed({ categories: COLORS, projectRules: {} });
    const editor = await openEditor(page);
    await expect(editor).toContainText("まだありません");

    await editor.locator("[data-repeat-add]").click();
    await editor.locator("[data-repeat-name]").fill("朝のストレッチ");
    await editor.locator('[data-repeat-color="HOME"]').click();
    await editor.locator("[data-repeat-kind]").selectOption("daily");
    await editor.locator("[data-repeat-save]").click();

    // 入力欄は閉じて、一覧に並ぶ
    await expect(editor.locator("[data-repeat-form]")).toHaveCount(0);
    await expect(row(editor, "朝のストレッチ").locator("[data-repeat-when]")).toHaveText("毎日");
    await expect(inToday(page, "朝のストレッチ").first()).toHaveText(/↺\s*朝のストレッチ/);

    await expect.poll(async () => Object.keys(await storedRules(page))).toEqual(["HOME::朝のストレッチ"]);
    expect((await storedRules(page))["HOME::朝のストレッチ"]).toMatchObject({ recurrence: "daily", recurrenceDay: null });
  });

  test("毎週は、選んだ曜日の欄にだけ出る", async ({ page, seed }) => {
    await seed({ categories: COLORS, projectRules: {} });
    const dow = new Date().getDay();
    const editor = await openEditor(page);
    await editor.locator("[data-repeat-add]").click();
    await editor.locator("[data-repeat-name]").fill("週報");
    // 初めは「毎週・今日の曜日」が選ばれている
    await expect(editor.locator("[data-repeat-kind]")).toHaveValue("weekly");
    await expect(editor.locator(`[data-repeat-day="${dow}"]`)).toHaveAttribute("aria-pressed", "true");
    await editor.locator("[data-repeat-save]").click();

    await expect(row(editor, "週報").locator("[data-repeat-when]")).toHaveText(`毎週 ${WEEKDAYS[dow]}`);
    await expect(inToday(page, "週報").first()).toBeVisible();
    // ほかの曜日の欄には出ない
    const cols = await page.locator("[data-day-col]").evaluateAll((els) => [...new Set(els.map((el) => el.dataset.dayCol))]);
    const others = cols.filter((key) => key !== todayKey());
    expect(others.length).toBeGreaterThan(0);
    for (const key of others) {
      await expect(page.locator(`[data-day-col="${key}"] [data-repeat-entry="週報"]`)).toHaveCount(0);
    }
    await expect.poll(async () => (await storedRules(page))["WORK::週報"]?.recurrenceDay).toBe(dow);
  });

  test("曜日を変えると、今日の欄から消える", async ({ page, seed }) => {
    await seed({ categories: COLORS, projectRules: {} });
    const dow = new Date().getDay();
    const other = (dow + 3) % 7;
    const editor = await openEditor(page);
    await editor.locator("[data-repeat-add]").click();
    await editor.locator("[data-repeat-name]").fill("ごみ出し");
    await editor.locator(`[data-repeat-day="${other}"]`).click();
    await editor.locator("[data-repeat-save]").click();

    await expect(row(editor, "ごみ出し").locator("[data-repeat-when]")).toHaveText(`毎週 ${WEEKDAYS[other]}`);
    await expect(inToday(page, "ごみ出し")).toHaveCount(0);
  });

  test("毎月（日付）と毎月（第n曜日）は、それぞれの欄が出て、その形で残る", async ({ page, seed }) => {
    await seed({ categories: COLORS, projectRules: {} });
    const now = new Date();
    const editor = await openEditor(page);

    await editor.locator("[data-repeat-add]").click();
    await editor.locator("[data-repeat-name]").fill("家賃");
    await editor.locator("[data-repeat-kind]").selectOption("monthlyDate");
    await expect(editor.locator("[data-repeat-day]")).toHaveCount(0);
    await editor.locator("[data-repeat-date]").fill(String(now.getDate()));
    await editor.locator("[data-repeat-save]").click();
    await expect(row(editor, "家賃").locator("[data-repeat-when]")).toHaveText(`毎月 ${now.getDate()}日`);
    await expect(inToday(page, "家賃").first()).toBeVisible();

    await editor.locator("[data-repeat-add]").click();
    await editor.locator("[data-repeat-name]").fill("月末の締め");
    await editor.locator("[data-repeat-kind]").selectOption("monthlyNthWeekday");
    await editor.locator("[data-repeat-week]").selectOption("-1");
    await editor.locator('[data-repeat-day="5"]').click();
    await editor.locator("[data-repeat-save]").click();
    await expect(row(editor, "月末の締め").locator("[data-repeat-when]")).toHaveText("毎月 最終 金");

    await expect.poll(async () => (await storedRules(page))["WORK::月末の締め"]).toMatchObject({
      recurrence: "monthlyNthWeekday", recurrenceWeek: -1, recurrenceDay: 5, recurrenceDate: null,
    });
    expect((await storedRules(page))["WORK::家賃"]).toMatchObject({
      recurrence: "monthlyDate", recurrenceDate: now.getDate(), recurrenceDay: null,
    });
  });

  test("直すと、名前も繰り返し方も入れ替わる（古い名前は残らない）", async ({ page, seed }) => {
    await seed({
      categories: COLORS,
      projectRules: { "WORK::週次の定例": { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "", recurrenceTime: "10:00" } },
    });
    const editor = await openEditor(page);
    await row(editor, "週次の定例").getByTitle("直す").click();
    // いまの中身が入った状態で開く
    await expect(editor.locator("[data-repeat-name]")).toHaveValue("週次の定例");
    await expect(editor.locator("[data-repeat-kind]")).toHaveValue("daily");
    await expect(editor.locator('[data-repeat-color="WORK"]')).toHaveAttribute("aria-pressed", "true");

    await editor.locator("[data-repeat-name]").fill("朝会");
    await editor.locator("[data-repeat-kind]").selectOption("weekdays");
    await editor.locator("[data-repeat-save]").click();

    await expect(row(editor, "朝会").locator("[data-repeat-when]")).toHaveText("平日");
    await expect(row(editor, "週次の定例")).toHaveCount(0);
    await expect(page.locator('[data-repeat-entry="週次の定例"]')).toHaveCount(0);
    await expect.poll(async () => Object.keys(await storedRules(page))).toEqual(["WORK::朝会"]);
    // ここで触らない欄（時刻）は持ち越す
    expect((await storedRules(page))["WORK::朝会"]).toMatchObject({ recurrence: "weekdays", recurrenceTime: "10:00" });
  });

  test("やめるを押すと、何も変わらない", async ({ page, seed }) => {
    const rules = { "WORK::週次の定例": { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "" } };
    await seed({ categories: COLORS, projectRules: rules });
    const editor = await openEditor(page);
    await row(editor, "週次の定例").getByTitle("直す").click();
    await editor.locator("[data-repeat-name]").fill("べつの名前");
    await editor.getByRole("button", { name: "やめる" }).click();

    await expect(editor.locator("[data-repeat-form]")).toHaveCount(0);
    await expect(row(editor, "週次の定例")).toBeVisible();
    expect(await storedRules(page)).toEqual(rules);
  });

  test("消すは一度確かめてから。消すと一覧からも欄からも無くなる", async ({ page, seed }) => {
    await seed({
      categories: COLORS,
      projectRules: {
        "WORK::週次の定例": { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "" },
        "HOME::水やり": { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "" },
      },
    });
    const editor = await openEditor(page);
    await expect(inToday(page, "週次の定例").first()).toBeVisible();

    // 1回押しただけでは消えない
    await row(editor, "週次の定例").getByTitle("消す").click();
    await expect(row(editor, "週次の定例")).toContainText("この予定を消しますか？");
    await row(editor, "週次の定例").getByRole("button", { name: "やめる" }).click();
    await expect(row(editor, "週次の定例")).not.toContainText("この予定を消しますか？");
    await expect(inToday(page, "週次の定例").first()).toBeVisible();

    await row(editor, "週次の定例").getByTitle("消す").click();
    await row(editor, "週次の定例").locator("[data-repeat-delete-confirm]").click();
    await expect(row(editor, "週次の定例")).toHaveCount(0);
    await expect(page.locator('[data-repeat-entry="週次の定例"]')).toHaveCount(0);
    // もう一方はそのまま
    await expect(row(editor, "水やり")).toBeVisible();
    await expect.poll(async () => Object.keys(await storedRules(page))).toEqual(["HOME::水やり"]);
  });

  test("名前が空・同じ名前・終わりが先、は保存しないで理由を出す", async ({ page, seed }) => {
    const rules = { "WORK::週次の定例": { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "" } };
    await seed({ categories: COLORS, projectRules: rules });
    const editor = await openEditor(page);
    await editor.locator("[data-repeat-add]").click();
    const error = editor.locator("[data-repeat-error]");

    await editor.locator("[data-repeat-save]").click();
    await expect(error).toHaveText("名前を入れてください");

    await editor.locator("[data-repeat-name]").fill("週次の定例");
    await expect(error).toHaveCount(0); // 打ち直したら理由は引っ込む
    await editor.locator("[data-repeat-save]").click();
    await expect(error).toHaveText("同じ色・同じ名前の予定がもうあります");

    // 色が違えば、同じ名前でも足せる。ただし期間がおかしければ止める
    await editor.locator('[data-repeat-color="HOME"]').click();
    await editor.locator("[data-repeat-start]").fill("2026-06-10");
    await editor.locator("[data-repeat-end]").fill("2026-06-01");
    await editor.locator("[data-repeat-save]").click();
    await expect(error).toHaveText("終わりが始まりより前になっています");
    expect(await storedRules(page)).toEqual(rules);

    await editor.locator("[data-repeat-end]").fill("2026-06-30");
    await editor.locator("[data-repeat-save]").click();
    await expect(editor.locator("[data-repeat-form]")).toHaveCount(0);
    await expect(editor.locator('[data-repeat-rule="週次の定例"]')).toHaveCount(2);
    await expect.poll(async () => (await storedRules(page))["HOME::週次の定例"]).toMatchObject({
      recurrenceStart: "2026-06-10", recurrenceEnd: "2026-06-30",
    });
  });

  test("期間の外の日には出ない", async ({ page, seed }) => {
    await seed({
      categories: COLORS,
      projectRules: { "WORK::去年まで": { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "2020-01-01" } },
    });
    const editor = await openEditor(page);
    await expect(row(editor, "去年まで").locator("[data-repeat-when]")).toHaveText("毎日（1/1まで）");
    await expect(page.locator('[data-repeat-entry="去年まで"]')).toHaveCount(0);
  });
});
