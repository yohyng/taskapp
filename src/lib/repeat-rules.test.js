import { describe, it, expect } from "vitest";
import { repeatKey, repeatInfoFromKey, describeRule, formFromRule, ruleFromForm, checkRepeatForm, REPEAT_KINDS } from "./repeat-rules.js";
import { ruleMatchesWeekday } from "./scheduling.js";

describe("繰り返しの予定：キー", () => {
  it("色のキーと名前に分ける。名前に :: が入っていても崩れない", () => {
    expect(repeatInfoFromKey("WORK::週次の定例")).toEqual({ colorKey: "WORK", name: "週次の定例" });
    expect(repeatInfoFromKey(repeatKey("WORK", "A::B"))).toEqual({ colorKey: "WORK", name: "A::B" });
  });
});

describe("繰り返しの予定：説明", () => {
  it("形ごとに短く言う", () => {
    expect(describeRule({ recurrence: "daily" })).toBe("毎日");
    expect(describeRule({ recurrence: "weekdays" })).toBe("平日");
    expect(describeRule({ recurrence: "weekly", recurrenceDay: 2 })).toBe("毎週 火");
    expect(describeRule({ recurrence: "biweekly", recurrenceDay: 0, recurrenceStart: "2026-06-14" })).toBe("隔週 日");
    expect(describeRule({ recurrence: "monthlyDate", recurrenceDate: 25 })).toBe("毎月 25日");
    expect(describeRule({ recurrence: "monthlyNthWeekday", recurrenceDay: 4, recurrenceWeek: 2 })).toBe("毎月 第2 木");
    expect(describeRule({ recurrence: "monthlyNthWeekday", recurrenceDay: 5, recurrenceWeek: -1 })).toBe("毎月 最終 金");
  });

  it("期間があれば添える", () => {
    expect(describeRule({ recurrence: "weekly", recurrenceDay: 1, recurrenceStart: "2026-06-01", recurrenceEnd: "2026-08-31" }))
      .toBe("毎週 月（6/1から・8/31まで）");
    expect(describeRule({ recurrence: "daily", recurrenceEnd: "2026-08-31" })).toBe("毎日（8/31まで）");
  });

  it("繰り返しなし・昔の形も、落ちずに言える", () => {
    expect(describeRule({ recurrence: "none" })).toBe("繰り返しなし（出ません）");
    expect(describeRule(null)).toBe("繰り返しなし（出ません）");
    expect(describeRule({ recurrence: "monthlyDateRange", recurrenceDateFrom: 10, recurrenceDateTo: 15 })).toBe("毎月 10〜15日");
  });
});

describe("繰り返しの予定：入力欄との行き来", () => {
  it("足すときの初期値は、今日の曜日の毎週", () => {
    const form = formFromRule(null, null, { todayKey: "2026-06-16", colorKey: "WORK" }); // 火
    expect(form).toMatchObject({ name: "", colorKey: "WORK", kind: "weekly", day: 2, start: "", end: "" });
  });

  it("選べる形は、入力欄 → 決まり → 入力欄 で元に戻る", () => {
    for (const { value } of REPEAT_KINDS) {
      const form = { name: "定例", colorKey: "WORK", kind: value, day: 3, week: 2, date: 25, start: "2026-06-01", end: "2026-12-31" };
      const rule = ruleFromForm(form, {}, { todayKey: "2026-06-16" });
      const back = formFromRule(repeatKey("WORK", "定例"), rule, { todayKey: "2026-06-16" });
      expect(back.kind).toBe(value);
      expect(back.start).toBe("2026-06-01");
      expect(back.end).toBe("2026-12-31");
      if (["weekly", "biweekly", "monthlyNthWeekday"].includes(value)) expect(back.day).toBe(3);
      if (value === "monthlyNthWeekday") expect(back.week).toBe(2);
      if (value === "monthlyDate") expect(back.date).toBe(25);
    }
  });

  it("使わない欄は空にして保存する（前の形の値を引きずらない）", () => {
    const rule = ruleFromForm({ name: "x", colorKey: "W", kind: "daily", day: 3, week: 2, date: 25, start: "", end: "" });
    expect(rule).toMatchObject({ recurrence: "daily", recurrenceDay: null, recurrenceDate: null, recurrenceWeek: null });
  });

  it("隔週は、始まりが空なら今日から数える", () => {
    const rule = ruleFromForm({ name: "x", colorKey: "W", kind: "biweekly", day: 2, start: "", end: "" }, {}, { todayKey: "2026-06-16" });
    expect(rule.recurrenceStart).toBe("2026-06-16");
    expect(ruleMatchesWeekday(rule, new Date(2026, 5, 16), "2026-06-16")).toBe(true);
    expect(ruleMatchesWeekday(rule, new Date(2026, 5, 23), "2026-06-23")).toBe(false);
  });

  it("直しても、ここで触らない欄（時刻・説明など）は持ち越す", () => {
    const base = { recurrence: "weekly", recurrenceDay: 1, recurrenceTime: "10:00", description: "めも", color: "#fff", emoji: "🍲" };
    const rule = ruleFromForm({ name: "x", colorKey: "W", kind: "daily", start: "", end: "" }, base);
    expect(rule).toMatchObject({ recurrenceTime: "10:00", description: "めも", color: "#fff", emoji: "🍲" });
  });

  it("昔の「毎月 n〜m 日」を直すときは、日付1つに寄せる", () => {
    const form = formFromRule("W::x", { recurrence: "monthlyDateRange", recurrenceDateFrom: 10, recurrenceDateTo: 15 });
    expect(form).toMatchObject({ kind: "monthlyDate", date: 10 });
  });
});

describe("繰り返しの予定：保存の前の確かめ", () => {
  const ok = { name: "定例", colorKey: "WORK", kind: "weekly", day: 2, start: "", end: "" };
  it("名前と色が要る", () => {
    expect(checkRepeatForm({ ...ok, name: "  " })).toBe("名前を入れてください");
    expect(checkRepeatForm({ ...ok, colorKey: "" })).toBe("色を選んでください");
    expect(checkRepeatForm(ok)).toBe("");
  });
  it("同じ色・同じ名前は足せない。自分自身を直すのは構わない", () => {
    const rules = { "WORK::定例": { recurrence: "daily" } };
    expect(checkRepeatForm(ok, rules)).toBe("同じ色・同じ名前の予定がもうあります");
    expect(checkRepeatForm(ok, rules, "WORK::定例")).toBe("");
    expect(checkRepeatForm({ ...ok, colorKey: "HOME" }, rules)).toBe("");
  });
  it("日付と期間のおかしな値を止める", () => {
    expect(checkRepeatForm({ ...ok, kind: "monthlyDate", date: 32 })).toBe("日付は 1〜31 で入れてください");
    expect(checkRepeatForm({ ...ok, kind: "monthlyDate", date: 31 })).toBe("");
    expect(checkRepeatForm({ ...ok, start: "2026-07-01", end: "2026-06-01" })).toBe("終わりが始まりより前になっています");
  });
});
