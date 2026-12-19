// 通信に時間切れを付ける。
//
// スマホで画面を戻した直後は、切れた回線に乗ったままの通信が
// 「返ってこないまま」残ることがある。Supabase の部品は、ログインの更新
// （トークンの取り直し）が終わるまで、ほかの通信をすべて順番待ちにする。
// そのため1本が固まると、読むのも書くのも全部止まってしまう。
// どの通信も必ず時間で打ち切って、次が進めるようにする。

const DEFAULT_MS = 40000;
const LIMITS = [
  // ログインの更新。ここが固まると全部が待たされるので短め。
  [/\/auth\/v1\//, 20000],
  // ファイルの上げ下ろしは大きいことがあるので長め。
  [/\/storage\/v1\//, 180000],
];

const urlOf = (input) => {
  if (typeof input === "string") return input;
  if (input && typeof input.url === "string") return input.url;
  return String(input);
};

export function limitFor(url) {
  for (const [pattern, ms] of LIMITS) if (pattern.test(url)) return ms;
  return DEFAULT_MS;
}

// どの口が時間切れになったかを、名前だけで言う（URL の中身は出さない）。
export function labelFor(url) {
  if (/\/auth\/v1\//.test(url)) return "ログインの更新";
  if (/\/storage\/v1\//.test(url)) return "ファイル";
  if (/\/rest\/v1\/rpc\//.test(url)) return "呼び出し";
  if (/\/rest\/v1\//.test(url)) return "読み書き";
  return "通信";
}

const listeners = new Set();
// 時間切れが起きたら知らせる。⚙ の同期ログに出して、実機で起きているかを確かめる。
export function onFetchTimeout(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function timedFetch({ fetch: base, limit = limitFor } = {}) {
  return function fetchWithTimeout(input, init) {
    const doFetch = base || globalThis.fetch;
    const url = urlOf(input);
    const ms = limit(url);
    if (!ms) return doFetch(input, init);

    const ctl = new AbortController();
    // 呼び出し側が自分で止める合図を持っていたら、それも効くようにつなぐ。
    const outer = init?.signal || (typeof input === "object" && input?.signal) || null;
    const relay = () => ctl.abort(outer.reason);
    if (outer) {
      if (outer.aborted) relay();
      else outer.addEventListener("abort", relay, { once: true });
    }
    const expire = () => ctl.abort(new DOMException(`${Math.round(ms / 1000)}秒たっても返事がありません`, "TimeoutError"));
    let headersIn = false;
    const timer = setTimeout(() => {
      if (headersIn) return;
      for (const listener of listeners) {
        try { listener({ label: labelFor(url), ms }); } catch { /* 知らせる先の失敗で通信を巻き込まない */ }
      }
      expire();
    }, ms);

    return doFetch(input, { ...init, signal: ctl.signal }).then(
      (response) => {
        headersIn = true;
        clearTimeout(timer);
        // 返事の頭は届いたが、中身の途中で固まることもある。同じ長さでもう一度だけ見張る。
        // 読み終わったあとに止めても何も起きない。
        const bodyTimer = setTimeout(() => { outer?.removeEventListener("abort", relay); expire(); }, ms);
        bodyTimer?.unref?.();
        return response;
      },
      (error) => {
        clearTimeout(timer);
        outer?.removeEventListener("abort", relay);
        throw error;
      },
    );
  };
}
