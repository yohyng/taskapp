// 並びのキー（分数インデックス）。
//
// 「a0 と a1 の間に入れたら a0V」のように、前後のキーの間に必ず入る文字列を作る。
// 動かした1行だけ書き換えればよく、ほかの行には触らない。
// 文字列は文字コードの順（大文字 < 小文字）で比べる。DB でも collate "C" で並べること。
//
// やり方は David Greenspan の "Implementing Fractional Indexing" と、
// それを実装した rocicorp/fractional-indexing（MIT License, Copyright (c) 2021 Rocicorp）
// に倣っている。頭の1文字で整数部の長さを表すので、後ろへ足し続けても短く保てる。
//
// 設計の全体は docs/task-sync-design.md（段 2）。

export const BASE_62_DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// a < b のときの、a と b の間の小数部。b が null なら「上限なし」。
function midpoint(a, b, digits) {
  const zero = digits[0];
  if (b !== null && a >= b) throw new Error(`${a} >= ${b}`);
  if (a.slice(-1) === zero || (b && b.slice(-1) === zero)) throw new Error("trailing zero");
  if (b) {
    // 頭の共通部分は、そのまま使う
    let n = 0;
    while ((a[n] || zero) === b[n]) n += 1;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n), digits);
  }
  const digitA = a ? digits.indexOf(a[0]) : 0;
  const digitB = b !== null ? digits.indexOf(b[0]) : digits.length;
  if (digitB - digitA > 1) return digits[Math.round(0.5 * (digitA + digitB))];
  if (b && b.length > 1) return b.slice(0, 1);
  return digits[digitA] + midpoint(a.slice(1), null, digits);
}

function integerLength(head) {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  if (head >= "A" && head <= "Z") return "Z".charCodeAt(0) - head.charCodeAt(0) + 2;
  throw new Error(`invalid order key head: ${head}`);
}

function integerPart(key) {
  const length = integerLength(key[0]);
  if (length > key.length) throw new Error(`invalid order key: ${key}`);
  return key.slice(0, length);
}

// 頭は整数部の長さを表す英字、そのあとは使える文字だけ。
// 小数部が 0 で終わるキーは作らない（間に入れる余地が無くなるため）。
export function isValidOrderKey(key, digits = BASE_62_DIGITS) {
  if (typeof key !== "string" || !key) return false;
  if (key === `A${digits[0].repeat(26)}`) return false;
  let int;
  try { int = integerPart(key); } catch { return false; }
  for (const ch of key.slice(1)) if (!digits.includes(ch)) return false;
  return key.slice(int.length).slice(-1) !== digits[0];
}

function assertKey(key, digits) {
  if (!isValidOrderKey(key, digits)) throw new Error(`invalid order key: ${key}`);
}

function incrementInteger(x, digits) {
  const [head, ...digs] = x.split("");
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i -= 1) {
    const d = digits.indexOf(digs[i]) + 1;
    if (d === digits.length) digs[i] = digits[0];
    else { digs[i] = digits[d]; carry = false; }
  }
  if (!carry) return head + digs.join("");
  if (head === "Z") return `a${digits[0]}`;
  if (head === "z") return null;
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  if (next > "a") digs.push(digits[0]);
  else digs.pop();
  return next + digs.join("");
}

function decrementInteger(x, digits) {
  const [head, ...digs] = x.split("");
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i -= 1) {
    const d = digits.indexOf(digs[i]) - 1;
    if (d === -1) digs[i] = digits.slice(-1);
    else { digs[i] = digits[d]; borrow = false; }
  }
  if (!borrow) return head + digs.join("");
  if (head === "a") return `Z${digits.slice(-1)}`;
  if (head === "A") return null;
  const next = String.fromCharCode(head.charCodeAt(0) - 1);
  if (next < "Z") digs.push(digits.slice(-1));
  else digs.pop();
  return next + digs.join("");
}

// a と b の間のキー。a が null なら先頭、b が null なら末尾。
export function keyBetween(a, b, digits = BASE_62_DIGITS) {
  if (a !== null) assertKey(a, digits);
  if (b !== null) assertKey(b, digits);
  if (a !== null && b !== null && a >= b) throw new Error(`${a} >= ${b}`);
  if (a === null) {
    if (b === null) return `a${digits[0]}`;
    const ib = integerPart(b);
    const fb = b.slice(ib.length);
    if (ib === `A${digits[0].repeat(26)}`) return ib + midpoint("", fb, digits);
    if (ib < b) return ib;
    const res = decrementInteger(ib, digits);
    if (res === null) throw new Error("cannot decrement any more");
    return res;
  }
  if (b === null) {
    const ia = integerPart(a);
    const fa = a.slice(ia.length);
    const i = incrementInteger(ia, digits);
    return i === null ? ia + midpoint(fa, null, digits) : i;
  }
  const ia = integerPart(a);
  const fa = a.slice(ia.length);
  const ib = integerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb, digits);
  const i = incrementInteger(ia, digits);
  if (i === null) throw new Error("cannot increment any more");
  if (i < b) return i;
  return ia + midpoint(fa, null, digits);
}

// a と b の間に n 個。番号を振り直すとき（最初の割り当てなど）に使う。
// 端から順に足すより、真ん中から割っていくほうがキーが短く済む。
export function keysBetween(a, b, n, digits = BASE_62_DIGITS) {
  if (n <= 0) return [];
  if (n === 1) return [keyBetween(a, b, digits)];
  if (b === null) {
    let c = keyBetween(a, b, digits);
    const out = [c];
    for (let i = 0; i < n - 1; i += 1) { c = keyBetween(c, b, digits); out.push(c); }
    return out;
  }
  if (a === null) {
    let c = keyBetween(a, b, digits);
    const out = [c];
    for (let i = 0; i < n - 1; i += 1) { c = keyBetween(a, c, digits); out.push(c); }
    return out.reverse();
  }
  const mid = Math.floor(n / 2);
  const c = keyBetween(a, b, digits);
  return [...keysBetween(a, c, mid, digits), c, ...keysBetween(c, b, n - mid - 1, digits)];
}

// 並べるときの比べ方。キーが同じなら id で決める（全端末で同じ結果になる）。
// キーが無い行（まだ振っていない）は後ろへ。
export function compareByOrder(x, y) {
  const a = x.orderKey || null;
  const b = y.orderKey || null;
  if (a !== b) {
    if (a === null) return 1;
    if (b === null) return -1;
    return a < b ? -1 : 1;
  }
  return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 手元の並び（配列の順）を、キーで残す。
//
// 画面はこれまでどおり配列の順で描く。キーはそれを「向こうにも残す」ためのもの。
// 手元で行を動かしたら、配列の順とキーの順が食い違う行だけキーを付け直す。
// どれを付け直すかは「キーの順のまま残せる、いちばん長い並び」（最長増加部分列）
// を残して決めるので、1行動かしたときに書き換わるのは、その1行だけになる。

// 配列の順に沿って、キーが増えていく一番長い並びの「位置」を返す。
function longestIncreasingKeys(rows) {
  const tails = []; // 長さごとの末尾の位置
  const prev = new Array(rows.length).fill(-1);
  for (let i = 0; i < rows.length; i += 1) {
    const key = rows[i].orderKey;
    if (!isValidOrderKey(key)) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[tails[mid]].orderKey < key) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const keep = new Set();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i !== -1; i = prev[i]) keep.add(i);
  return keep;
}

// 配列の順にキーが増えるよう、食い違う行だけ付け直す。
// 付け直した行の id を changed に入れて返す（それだけを送ればよい）。
export function repairOrderKeys(rows) {
  const keep = longestIncreasingKeys(rows);
  const out = rows.slice();
  const changed = [];
  let i = 0;
  while (i < out.length) {
    if (keep.has(i)) { i += 1; continue; }
    // 付け直す行の続きを、残す行ではさまれた区間ごとにまとめて振る
    let j = i;
    while (j < out.length && !keep.has(j)) j += 1;
    const lo = i > 0 ? out[i - 1].orderKey : null;
    const hi = j < out.length ? out[j].orderKey : null;
    const keys = keysBetween(lo, hi, j - i);
    for (let k = i; k < j; k += 1) {
      out[k] = { ...out[k], orderKey: keys[k - i] };
      changed.push(out[k].id);
    }
    i = j;
  }
  return { rows: changed.length ? out : rows, changed };
}

// キーの順に並べ直す（向こうから届いた行を、正しい位置へ）。
// キーの無い行は、すぐ前にあったキー付きの行のあとに付いていく。
export function sortByOrderKey(rows) {
  let anchor = null;
  const decorated = rows.map((row, index) => {
    if (isValidOrderKey(row.orderKey)) anchor = row.orderKey;
    return { row, index, sortKey: isValidOrderKey(row.orderKey) ? row.orderKey : anchor };
  });
  decorated.sort((x, y) => {
    const a = x.sortKey;
    const b = y.sortKey;
    if (a !== b) {
      if (a === null) return -1;
      if (b === null) return 1;
      return a < b ? -1 : 1;
    }
    // 同じキー（キー付きの行と、それに付いてきた行）は、キー付きの行を先に、あとは元の順
    const ka = isValidOrderKey(x.row.orderKey);
    const kb = isValidOrderKey(y.row.orderKey);
    if (ka && kb) return x.row.id < y.row.id ? -1 : x.row.id > y.row.id ? 1 : 0;
    if (ka !== kb) return ka ? -1 : 1;
    return x.index - y.index;
  });
  const sorted = decorated.map((d) => d.row);
  return sorted.every((row, i) => row === rows[i]) ? rows : sorted;
}

// キーで並べる段に入っているか。半分以上の行にキーがあれば入っている。
// 入る前（誰もまだ振っていない）に各端末が勝手に振ると、端末ごとの崩れた並びを
// 送り合ってしまうので、最初の割り当ては決めた端末で1回だけ行う。
export function isKeyedOrder(rows) {
  if (!rows.length) return false;
  let keyed = 0;
  for (const row of rows) if (isValidOrderKey(row.orderKey)) keyed += 1;
  return keyed * 2 >= rows.length;
}
