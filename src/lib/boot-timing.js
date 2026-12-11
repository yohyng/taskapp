// 立ち上がりのどこで待っているかを、端末の上で測って残す。
// 推測で速くしようとすると、だいたい効かないところを直してしまう。
// 「いつ始まったか（at）」も持つ。順番待ちで積み上がっているのか、
// 1回が重いのかは、長さだけ見ても分からない。

const marks = [];
const LIMIT = 40;

function now() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

export function markBoot(label, ms, note = "") {
  const mark = { label, at: now(), ms, note };
  marks.push(mark);
  if (marks.length > LIMIT) marks.shift();
  return mark;
}

// 包んで測る。中身が失敗しても、かかった時間は残す。
export async function timeBoot(label, run, note) {
  const start = now();
  try {
    const out = await run();
    markBoot(label, now() - start, typeof note === "function" ? note(out) : note || "");
    return out;
  } catch (err) {
    markBoot(label, now() - start, "失敗");
    throw err;
  }
}

export function bootMarks() {
  return marks.slice();
}

export function resetBootMarks() {
  marks.length = 0;
}

function seconds(ms) {
  const v = Math.max(0, ms) / 1000;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)}s`;
}

// そのまま貼って渡せる形。読む人が時間の単位を数えなくて済むよう秒で書く。
export function formatBootMarks(list = marks) {
  return list
    .map((m) => `+${seconds(m.at - m.ms)} ${m.label} ${seconds(m.ms)}${m.note ? ` (${m.note})` : ""}`)
    .join("\n");
}
