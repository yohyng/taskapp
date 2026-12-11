// 立ち上がりのどこで待っているかを、端末の上で測って残す。
// 推測で速くしようとすると、だいたい効かないところを直してしまう。
// 「いつ始まったか（at）」も持つ。順番待ちで積み上がっているのか、
// 1回が重いのかは、長さだけ見ても分からない。

const marks = [];
const LIMIT = 40;

function now() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

// at は「いつ終わったか」。あとから足す記録（ページの取得など）は
// 終わった時刻が分かっているので、そこを渡して並び順を合わせる。
export function markBoot(label, ms, note = "", at = now()) {
  const mark = { label, at, ms, note };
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

// ページそのものの取りこみ（HTML・JS）は、アプリが動き出す前の話なので
// アプリ側では測れない。ブラウザが持っている記録から拾って並べる。
export function markNavigation(perf = (typeof performance !== "undefined" ? performance : null)) {
  const nav = perf?.getEntriesByType?.("navigation")?.[0];
  if (!nav) return null;
  markBoot("ページの取得", Math.max(0, nav.responseEnd - nav.startTime), `${Math.round((nav.transferSize || 0) / 1024)}KB`, nav.responseEnd);
  markBoot("DOMの組み立て", Math.max(0, nav.domContentLoadedEventEnd - nav.responseEnd), "", nav.domContentLoadedEventEnd);
  return nav;
}

// 主スレッドが詰まっていたのか、ただ待っていただけなのかを分ける。
// 「長いしごと」が無いのに時間だけ経っていれば、CPU ではなく待ち時間。
let longTasks = { count: 0, longest: 0 };

export function watchLongTasks(Observer = (typeof PerformanceObserver !== "undefined" ? PerformanceObserver : null)) {
  if (!Observer) return null;
  try {
    const obs = new Observer((list) => {
      for (const entry of list.getEntries()) {
        longTasks.count += 1;
        longTasks.longest = Math.max(longTasks.longest, entry.duration);
      }
    });
    obs.observe({ type: "longtask", buffered: true });
    return obs;
  } catch {
    // 対応していない機械でも、ほかの計測は続ける
    return null;
  }
}

export function longTaskSummary() {
  return { ...longTasks };
}

export function resetLongTasks() {
  longTasks = { count: 0, longest: 0 };
}

// 一定の間隔で脈を打ち、いちばん大きく空いたところを覚えておく。
// 主スレッドが詰まっていれば脈が飛ぶ。脈は打っているのに時間だけ
// 経っているなら、詰まりではなく「何かを待っている」。
let beat = { ticks: 0, maxGap: 0 };

export function watchHeartbeat(every = 250, scope = globalThis) {
  if (!scope?.setInterval) return null;
  let last = now();
  const id = scope.setInterval(() => {
    const at = now();
    beat.ticks += 1;
    beat.maxGap = Math.max(beat.maxGap, at - last);
    last = at;
  }, every);
  return () => scope.clearInterval(id);
}

export function heartbeatSummary() {
  return { ...beat };
}

export function resetHeartbeat() {
  beat = { ticks: 0, maxGap: 0 };
}
