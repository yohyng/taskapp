// 繰り返しの予定（カレンダーと 7days に出る「↺ 名前」）の決まりを扱う。
//
// もとはプロジェクトごとの決まりだったので、置き場は Supabase の project_rules のまま、
// キーも「色のキー::名前」（以前の 分類::プロジェクト）のまま使っている。
// ここには画面に依らない部分だけを置く（説明文・入力欄との行き来・確かめ）。

export const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

// 入力欄で選べる形。ここに無い形（昔の「毎月 n〜m 日」など）は、一覧には出すが
// 直すときはこの中から選び直してもらう。
export const REPEAT_KINDS = [
  { value: "weekly", label: "毎週" },
  { value: "biweekly", label: "隔週" },
  { value: "monthlyNthWeekday", label: "毎月（第n曜日）" },
  { value: "monthlyDate", label: "毎月（日付）" },
  { value: "weekdays", label: "平日" },
  { value: "daily", label: "毎日" },
];

export const NTH_LABELS = [
  { value: 1, label: "第1" },
  { value: 2, label: "第2" },
  { value: 3, label: "第3" },
  { value: 4, label: "第4" },
  { value: 5, label: "第5" },
  { value: -1, label: "最終" },
];

export function repeatKey(colorKey, name) {
  return `${colorKey}::${name}`;
}

export function repeatInfoFromKey(key) {
  const [colorKey, ...rest] = String(key).split("::");
  return { colorKey, name: rest.join("::") };
}

const shortDate = (key) => {
  const [, m, d] = String(key).split("-").map(Number);
  return m && d ? `${m}/${d}` : String(key);
};
const weekday = (value) => WEEKDAY_LABELS[Number(value ?? 1)] ?? "?";

// 一覧に出す短い説明。「毎週 火」「毎月 第2 木」など。
export function describeRule(rule) {
  if (!rule || !rule.recurrence || rule.recurrence === "none") return "繰り返しなし（出ません）";
  let text;
  if (rule.recurrence === "daily") text = "毎日";
  else if (rule.recurrence === "weekdays") text = "平日";
  else if (rule.recurrence === "weekly") text = `毎週 ${weekday(rule.recurrenceDay)}`;
  else if (rule.recurrence === "biweekly") text = `隔週 ${weekday(rule.recurrenceDay)}`;
  else if (rule.recurrence === "monthlyDate") {
    text = rule.recurrenceDateTo != null
      ? `毎月 ${Number(rule.recurrenceDate ?? 1)}〜${Number(rule.recurrenceDateTo)}日`
      : `毎月 ${Number(rule.recurrenceDate ?? 1)}日`;
  } else if (rule.recurrence === "monthlyDateRange") {
    text = `毎月 ${Number(rule.recurrenceDateFrom ?? 1)}〜${Number(rule.recurrenceDateTo ?? 1)}日`;
  } else if (rule.recurrence === "monthlyNthWeekday") {
    const nth = Number(rule.recurrenceWeek ?? 1);
    text = `毎月 ${nth === -1 ? "最終" : `第${nth}`} ${weekday(rule.recurrenceDay)}`;
  } else text = String(rule.recurrence);
  // 隔週の「始まり」は、どちらの週かを決めるためのもの。期間としては出さない。
  const from = rule.recurrence !== "biweekly" && rule.recurrenceStart ? `${shortDate(rule.recurrenceStart)}から` : "";
  const to = rule.recurrenceEnd ? `${shortDate(rule.recurrenceEnd)}まで` : "";
  return from || to ? `${text}（${[from, to].filter(Boolean).join("・")}）` : text;
}

// 決まり → 入力欄。key が無ければ新しく足すときの初期値。
export function formFromRule(key, rule, { todayKey = "", colorKey = "" } = {}) {
  const info = key ? repeatInfoFromKey(key) : { colorKey, name: "" };
  const known = REPEAT_KINDS.some((k) => k.value === rule?.recurrence);
  // 「毎月 n〜m 日」は置き場に終わりの日を持てない（列が無い）。直すときは日付1つに寄せる。
  const kind = known ? rule.recurrence : (rule?.recurrence === "monthlyDateRange" ? "monthlyDate" : "weekly");
  const todayDow = todayKey ? new Date(`${todayKey}T00:00:00`).getDay() : 1;
  return {
    name: info.name,
    colorKey: info.colorKey,
    kind,
    day: rule?.recurrenceDay != null ? Number(rule.recurrenceDay) : todayDow,
    week: rule?.recurrenceWeek != null ? Number(rule.recurrenceWeek) : 1,
    date: Number(rule?.recurrenceDate ?? rule?.recurrenceDateFrom ?? 1),
    start: rule?.recurrenceStart || "",
    end: rule?.recurrenceEnd || "",
  };
}

// 入力欄 → 決まり。base は直す前の決まり（説明や時刻など、ここで触らない欄を持ち越す）。
export function ruleFromForm(form, base = {}, { todayKey = "" } = {}) {
  const usesDay = ["weekly", "biweekly", "monthlyNthWeekday"].includes(form.kind);
  return {
    recurrence: form.kind,
    recurrenceDay: usesDay ? Number(form.day) : null,
    recurrenceDate: form.kind === "monthlyDate" ? Number(form.date) : null,
    recurrenceWeek: form.kind === "monthlyNthWeekday" ? Number(form.week) : null,
    // 隔週は、始まりが無いと「どちらの週か」が決まらない
    recurrenceStart: form.start || (form.kind === "biweekly" ? todayKey : ""),
    recurrenceEnd: form.end || "",
    recurrenceTime: base?.recurrenceTime ?? "",
    description: base?.description ?? "",
    color: base?.color ?? "",
    emoji: base?.emoji ?? "",
  };
}

// 保存してよいか。だめなら理由（画面にそのまま出す）、よければ空文字。
export function checkRepeatForm(form, rules = {}, originalKey = null) {
  const name = String(form.name ?? "").trim();
  if (!name) return "名前を入れてください";
  if (!form.colorKey) return "色を選んでください";
  const key = repeatKey(form.colorKey, name);
  if (key !== originalKey && Object.prototype.hasOwnProperty.call(rules || {}, key)) {
    return "同じ色・同じ名前の予定がもうあります";
  }
  if (form.kind === "monthlyDate") {
    const d = Number(form.date);
    if (!Number.isInteger(d) || d < 1 || d > 31) return "日付は 1〜31 で入れてください";
  }
  if (form.start && form.end && form.end < form.start) return "終わりが始まりより前になっています";
  return "";
}
