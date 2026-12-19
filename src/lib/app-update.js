// 新しい版への切り替え。
//
// 配信のたびに sw.js が新しくなる。ところが画面は、前の sw が控えから出した
// 古い index.html / JS で動いている。リロードしても、その読み込みを受けるのは
// まだ前の sw なので、一度目は古い版のまま開く（「ページの取得 0KB」）。
// 新しい sw は裏で控えを取り込み（スマホの回線だと数秒〜十数秒）、終わってから
// 主導権を握る（skipWaiting / clientsClaim）。それでも開いている画面は古いので、
// もう一度読み込まないと新しい版にならない。
// 「リロードしても変わらない」と感じるのはこのため。ここで二つを埋める。
//   ・↻ … 新しい版が取り込み中なら、主導権を握るまで待ってから読み直す
//   ・起動直後に新しい版が主導権を握ったら、まだ触っていなければ読み直す。
//     触ったあと・書いている途中なら、画面を離れたときに読み直す

// この JS を読み込んだときの sw。起動の途中で入れ替わったかを、あとで見分ける。
const bootController = typeof navigator !== "undefined" ? navigator.serviceWorker?.controller ?? null : null;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// 取り込み中の sw が働き始める（または取り込みに失敗する）まで待つ。
// 働き始めたら true。失敗・時間切れは false（そのときは古い版のまま読み直す）。
export function settleWorker(worker, container, ms) {
  return new Promise((resolve) => {
    if (!worker) { resolve(false); return; }
    let timer = null;
    const finish = (ok) => {
      clearTimeout(timer);
      worker.removeEventListener("statechange", onState);
      container?.removeEventListener("controllerchange", onTakeover);
      resolve(ok);
    };
    function onState() {
      if (worker.state === "activated") finish(true);
      else if (worker.state === "redundant") finish(false);
    }
    function onTakeover() { finish(true); }
    worker.addEventListener("statechange", onState);
    container?.addEventListener("controllerchange", onTakeover);
    timer = setTimeout(() => finish(false), ms);
    onState();
  });
}

// ↻ の中身。新しい版があれば取り込み終わるのを待ち、それから読み直す。
// 調べられない（圏外・sw が無い）ときも、読み直しだけは必ずする。
export async function reloadToLatest({
  container = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined,
  reload = () => window.location.reload(),
  checkMs = 5_000,
  settleMs = 15_000,
} = {}) {
  try {
    const reg = container ? await withTimeout(container.getRegistration(), checkMs) : null;
    if (reg) {
      let next = reg.installing || reg.waiting;
      if (!next) {
        await withTimeout(reg.update(), checkMs).catch(() => {});
        next = reg.installing || reg.waiting;
      }
      if (next) await settleWorker(next, container, settleMs);
    }
  } catch { /* 調べられなくても読み直す */ }
  reload();
}

function isEditing(doc) {
  const el = doc.activeElement;
  if (!el) return false;
  return !!el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || "");
}

// 起動したあとに新しい版が主導権を握ったら、書きかけを消さない時機に読み直す。
//   ・まだ何も触っていない起動直後 … すぐ読み直す（開いた・リロードした直後がこれ）
//   ・触ったあと … 画面を離れたとき（裏に回ったとき）に読み直す
//   ・文字を書いている途中 … どちらでも待つ（打ちかけは状態に入っていない）
// 初めて開いたとき（前の sw が無い）は、入れ替わりではないので読み直さない。
// 返り値は後片付け。
export function followUpdates({
  container = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined,
  reload = () => window.location.reload(),
  doc = typeof document !== "undefined" ? document : undefined,
  win = typeof window !== "undefined" ? window : undefined,
  initialController = bootController,
  now = () => Date.now(),
  graceMs = 20_000,
  onReady,
} = {}) {
  if (!container || !doc) return () => {};
  const startedAt = now();
  let touched = false;
  let ready = false;
  let reloaded = false;

  const tryReload = () => {
    if (!ready || reloaded || isEditing(doc)) return;
    const away = doc.visibilityState === "hidden";
    const fresh = !touched && now() - startedAt < graceMs;
    if (!away && !fresh) return;
    reloaded = true;
    reload();
  };
  const becomeReady = () => {
    if (ready) return;
    ready = true;
    onReady?.();
    tryReload();
  };
  const onTakeover = () => {
    // 初めての取り込みは入れ替わりではない（古い版で開いていたわけではない）
    if (!initialController) return;
    becomeReady();
  };
  const onTouch = () => { touched = true; };
  const onAway = () => { if (doc.visibilityState === "hidden") tryReload(); };
  // 書き終えて入力欄を離れたとき、もう裏にいたら（入力中に裏へ回った）そこで読み直す
  const onBlur = () => setTimeout(tryReload, 0);

  container.addEventListener("controllerchange", onTakeover);
  doc.addEventListener("visibilitychange", onAway);
  doc.addEventListener("focusout", onBlur);
  win?.addEventListener("pointerdown", onTouch, true);
  win?.addEventListener("keydown", onTouch, true);
  // この画面を組み立てているあいだに、もう入れ替わっていた
  if (initialController && container.controller && container.controller !== initialController) becomeReady();

  return () => {
    container.removeEventListener("controllerchange", onTakeover);
    doc.removeEventListener("visibilitychange", onAway);
    doc.removeEventListener("focusout", onBlur);
    win?.removeEventListener("pointerdown", onTouch, true);
    win?.removeEventListener("keydown", onTouch, true);
  };
}

// 開きっぱなし・裏から戻しただけ、でも新しい版に気づけるようにする。
// ブラウザが sw.js を見に行くのは「ページを開いたとき」だけなので、
// ホーム画面に置いたアプリを裏から戻して使い続けていると、いつまでも気づかない。
//   ・画面に戻ってきたとき（前に確かめてから minGapMs 以上あいていれば）
//   ・開いたままなら intervalMs ごと（見えているときだけ）
// 見つかったあとの読み直しは followUpdates に任せる（書きかけを消さない時機に）。
// 返り値は後片付け。
export function watchForUpdates({
  container = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined,
  doc = typeof document !== "undefined" ? document : undefined,
  now = () => Date.now(),
  minGapMs = 10 * 60_000,
  intervalMs = 60 * 60_000,
  checkMs = 10_000,
} = {}) {
  if (!container || !doc) return () => {};
  // 起動のときはブラウザが自分で確かめているので、そこから数える
  let lastCheck = now();
  let checking = false;

  const check = async () => {
    if (checking || doc.visibilityState === "hidden") return;
    if (now() - lastCheck < minGapMs) return;
    checking = true;
    lastCheck = now();
    try {
      const reg = await withTimeout(container.getRegistration(), checkMs);
      if (reg) await withTimeout(reg.update(), checkMs);
    } catch { /* 圏外など。次の機会にまた確かめる */ }
    checking = false;
  };
  const onVisible = () => { if (doc.visibilityState === "visible") check(); };

  doc.addEventListener("visibilitychange", onVisible);
  const timer = setInterval(check, intervalMs);
  return () => {
    doc.removeEventListener("visibilitychange", onVisible);
    clearInterval(timer);
  };
}
