import { describe, it, expect } from "vitest";
import {
  toDateKey,
  getWeekDays,
  weekDateKeys,
  isToday,
  isThisWeek,
  isThisWeekUnscheduled,
  ruleMatchesWeekday,
  rootTasksForDay,
} from "./scheduling.js";

describe("toDateKey", () => {
  it("formats with zero padding", () => {
    expect(toDateKey(new Date(2026, 0, 5))).toBe("2026-01-05");
    expect(toDateKey(new Date(2026, 11, 31))).toBe("2026-12-31");
  });
});

describe("getWeekDays", () => {
  it("returns Monday..Sunday for a mid-week date", () => {
    // 2026-06-16 is a Tuesday
    const days = getWeekDays(new Date(2026, 5, 16));
    expect(days.map(toDateKey)).toEqual([
      "2026-06-15", // Mon
      "2026-06-16", // Tue
      "2026-06-17",
      "2026-06-18",
      "2026-06-19",
      "2026-06-20",
      "2026-06-21", // Sun
    ]);
  });

  it("treats Sunday as the end of the week (not start)", () => {
    // 2026-06-21 is a Sunday
    const days = getWeekDays(new Date(2026, 5, 21));
    expect(toDateKey(days[0])).toBe("2026-06-15"); // Mon
    expect(toDateKey(days[6])).toBe("2026-06-21"); // Sun
  });
});

describe("weekDateKeys", () => {
  it("returns 7 keys", () => {
    expect(weekDateKeys(new Date(2026, 5, 16))).toHaveLength(7);
  });
});

const TODAY = "2026-06-16";
const WEEK = weekDateKeys(new Date(2026, 5, 16));

describe("isToday", () => {
  it("uses scheduledDate when present", () => {
    expect(isToday({ scheduledDate: TODAY }, TODAY)).toBe(true);
    expect(isToday({ scheduledDate: "2026-06-17" }, TODAY)).toBe(false);
  });
  it("falls back to legacy today flag when no scheduledDate", () => {
    expect(isToday({ today: true }, TODAY)).toBe(true);
    expect(isToday({ today: false }, TODAY)).toBe(false);
  });
  it("scheduledDate wins over legacy flag", () => {
    expect(isToday({ today: true, scheduledDate: "2026-06-18" }, TODAY)).toBe(false);
  });
  it("handles null", () => {
    expect(isToday(null, TODAY)).toBe(false);
  });
});

describe("isThisWeek", () => {
  it("true when scheduledDate is in the week", () => {
    expect(isThisWeek({ scheduledDate: "2026-06-18" }, WEEK)).toBe(true);
  });
  it("false when scheduledDate is outside the week", () => {
    expect(isThisWeek({ scheduledDate: "2026-06-30" }, WEEK)).toBe(false);
  });
  it("today counts as this week (legacy)", () => {
    expect(isThisWeek({ today: true }, WEEK)).toBe(true);
  });
  it("legacy thisWeek flag honored when no scheduledDate", () => {
    expect(isThisWeek({ thisWeek: true }, WEEK)).toBe(true);
  });
});

describe("isThisWeekUnscheduled", () => {
  it("scheduledDate on a specific day => false (belongs to 7Days, not Weekly bucket)", () => {
    expect(isThisWeekUnscheduled({ scheduledDate: "2026-06-18" })).toBe(false);
  });
  it("scheduledDate today => false", () => {
    expect(isThisWeekUnscheduled({ scheduledDate: TODAY })).toBe(false);
  });
  it("thisWeek flag with no date => true (this week, no specific day)", () => {
    expect(isThisWeekUnscheduled({ thisWeek: true })).toBe(true);
  });
  it("today flag => false (today bucket)", () => {
    expect(isThisWeekUnscheduled({ today: true })).toBe(false);
  });
  it("thisWeek + today => false (today wins)", () => {
    expect(isThisWeekUnscheduled({ thisWeek: true, today: true })).toBe(false);
  });
  it("null => false", () => {
    expect(isThisWeekUnscheduled(null)).toBe(false);
  });
});

describe("ruleMatchesWeekday", () => {
  const tue = new Date(2026, 5, 16); // Tuesday, dow=2
  it("matches weekly rule on the same weekday", () => {
    expect(ruleMatchesWeekday({ recurrence: "weekly", recurrenceDay: 2 }, tue, TODAY)).toBe(true);
  });
  it("does not match a different weekday", () => {
    expect(ruleMatchesWeekday({ recurrence: "weekly", recurrenceDay: 3 }, tue, TODAY)).toBe(false);
  });
  it("respects recurrenceEnd", () => {
    expect(ruleMatchesWeekday({ recurrence: "weekly", recurrenceDay: 2, recurrenceEnd: "2026-06-01" }, tue, TODAY)).toBe(false);
  });
  it("respects recurrenceStart", () => {
    expect(ruleMatchesWeekday({ recurrence: "weekly", recurrenceDay: 2, recurrenceStart: "2026-07-01" }, tue, TODAY)).toBe(false);
  });
  it("none / missing => false", () => {
    expect(ruleMatchesWeekday({ recurrence: "none" }, tue, TODAY)).toBe(false);
    expect(ruleMatchesWeekday(null, tue, TODAY)).toBe(false);
  });
});

describe("繰り返しの予定の判定（隔週・毎月）", () => {
  const on = (rule, y, m, d) => {
    const date = new Date(y, m - 1, d);
    const key = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    return ruleMatchesWeekday(rule, date, key);
  };

  it("隔週は、始まりの週から1週おき", () => {
    const rule = { recurrence: "biweekly", recurrenceDay: 2, recurrenceStart: "2026-06-16" }; // 火
    expect(on(rule, 2026, 6, 16)).toBe(true);
    expect(on(rule, 2026, 6, 23)).toBe(false);
    expect(on(rule, 2026, 6, 30)).toBe(true);
    expect(on(rule, 2026, 6, 9)).toBe(false); // 始まりより前
    expect(on(rule, 2026, 6, 17)).toBe(false); // 曜日が違う
  });

  it("隔週は、夏時間の切り替わりをまたいでもずれない（日付だけで数える）", () => {
    const rule = { recurrence: "biweekly", recurrenceDay: 0, recurrenceStart: "2026-03-01" }; // 日
    expect(on(rule, 2026, 3, 15)).toBe(true);
    expect(on(rule, 2026, 3, 29)).toBe(true);
    expect(on(rule, 2026, 4, 5)).toBe(false);
  });

  it("毎月 第n曜日", () => {
    const rule = { recurrence: "monthlyNthWeekday", recurrenceDay: 4, recurrenceWeek: 2 }; // 第2木曜
    expect(on(rule, 2026, 6, 11)).toBe(true);
    expect(on(rule, 2026, 6, 4)).toBe(false);
    expect(on(rule, 2026, 6, 18)).toBe(false);
  });

  it("毎月 最終◯曜日（4回の月も5回の月も）", () => {
    const rule = { recurrence: "monthlyNthWeekday", recurrenceDay: 5, recurrenceWeek: -1 }; // 最終金曜
    expect(on(rule, 2026, 6, 26)).toBe(true);  // 6月の金曜は 5,12,19,26
    expect(on(rule, 2026, 6, 19)).toBe(false);
    expect(on(rule, 2026, 7, 31)).toBe(true);  // 7月の金曜は 3,10,17,24,31
    expect(on(rule, 2026, 7, 24)).toBe(false);
  });

  it("毎月 n日、期間の外は出ない", () => {
    const rule = { recurrence: "monthlyDate", recurrenceDate: 25, recurrenceStart: "2026-06-01", recurrenceEnd: "2026-08-31" };
    expect(on(rule, 2026, 6, 25)).toBe(true);
    expect(on(rule, 2026, 5, 25)).toBe(false);
    expect(on(rule, 2026, 9, 25)).toBe(false);
    expect(on(rule, 2026, 6, 24)).toBe(false);
  });
});

describe("rootTasksForDay", () => {
  const tasks = [
    { id: "a", parentId: null, category: "NOMLAB", project: "P", scheduledDate: TODAY },
    { id: "b", parentId: null, category: "NOMLAB", project: "P", scheduledDate: "2026-06-18" },
    { id: "c", parentId: "a", category: "NOMLAB", project: "P", scheduledDate: TODAY }, // child, excluded
    { id: "d", parentId: null, category: "NOMURA", project: "Q", today: true }, // legacy today
    { id: "e", parentId: null, category: "NOMLAB", project: "R" }, // unscheduled
    { id: "f", parentId: null, category: "NOMLAB", project: "R", archived: true, scheduledDate: TODAY }, // archived
  ];

  it("includes scheduled-today roots and legacy-today roots on today, excludes children/archived", () => {
    const got = rootTasksForDay({ tasks, dateKey: TODAY, todayKey: TODAY });
    const ids = got.map((t) => t.id).sort();
    expect(ids).toEqual(["a", "d"]);
  });

  it("includes only that day's scheduled tasks on a non-today day", () => {
    const got = rootTasksForDay({ tasks, dateKey: "2026-06-18", todayKey: TODAY });
    expect(got.map((t) => t.id)).toEqual(["b"]);
  });

  it("繰り返しの決まりがあっても、日付の無いタスクを引っぱってこない（プロジェクトはやめた）", () => {
    // 以前は、決まりのあるプロジェクトのタスクが、当たる曜日に影として出ていた
    const loose = [...tasks, { id: "g", parentId: null, category: "NOMLAB", project: "P" }];
    const got = rootTasksForDay({
      tasks: loose, projectRules: { "NOMLAB::P": { recurrence: "weekly", recurrenceDay: 2 } },
      dateKey: TODAY, todayKey: TODAY,
    });
    expect(got.map((t) => t.id).sort()).toEqual(["a", "d"]);
    expect(got.some((t) => t.__ghost)).toBe(false);
  });

  it("PJ の箱の中の子で日付を付けたものは、箱に置いたままその日にも出る", () => {
    const rows = [
      { id: "box", parentId: null, pageId: "board", rowKey: "r", scheduledDate: "" },
      { id: "kid", parentId: "box", pageId: "board", scheduledDate: TODAY },
      { id: "kid2", parentId: "box", scheduledDate: "2026-06-18" },
      // 親がもうその日に出ていれば、親の下に出るので重ねない
      { id: "box2", parentId: null, pageId: "board", rowKey: "r", scheduledDate: TODAY },
      { id: "kid3", parentId: "box2", pageId: "board", scheduledDate: TODAY },
      // 7days の子（本文ではない）は、これまでどおり親の下だけ
      { id: "day", parentId: null, scheduledDate: "" },
      { id: "daykid", parentId: "day", scheduledDate: TODAY },
    ];
    const got = rootTasksForDay({ tasks: rows, dateKey: TODAY, todayKey: TODAY });
    expect(got.map((t) => t.id).sort()).toEqual(["box2", "kid"]);
    const thu = rootTasksForDay({ tasks: rows, dateKey: "2026-06-18", todayKey: TODAY });
    expect(thu.map((t) => t.id)).toEqual(["kid2"]);
  });
});

// ユーザーのコアモデルを固定するワークフローテスト:
// 「プロジェクト=マスター。そこから7Daysの特定曜日に置く。置いたものは
//  その曜日にだけ出て、Today/Weekly(曜日未指定)には重複しない。プロジェクトには残る」
describe("core workflow: place a project task on a specific day", () => {
  const WED = "2026-06-17"; // Wednesday in the test week
  // プロジェクトに属するタスクを水曜に配置した状態
  const task = { id: "x", parentId: null, category: "NOMLAB", project: "P", scheduledDate: WED };

  it("appears in Wednesday's 7Days column", () => {
    const got = rootTasksForDay({ tasks: [task], dateKey: WED, todayKey: TODAY });
    expect(got.map((t) => t.id)).toEqual(["x"]);
  });

  it("does NOT appear in today's column", () => {
    const got = rootTasksForDay({ tasks: [task], dateKey: TODAY, todayKey: TODAY });
    expect(got).toHaveLength(0);
    expect(isToday(task, TODAY)).toBe(false);
  });

  it("does NOT appear in the Weekly (unscheduled) bucket", () => {
    expect(isThisWeekUnscheduled(task)).toBe(false);
  });

  it("is still considered part of this week (so it counts as planned)", () => {
    expect(isThisWeek(task, WEEK)).toBe(true);
  });
});
