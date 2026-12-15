// 取り消し・やり直しを、その1手で動いた行だけに効かせる。
//
// 1手前の写しを丸ごと当てると、そのあいだに他の端末から届いた変更まで消える。
// しかも消した姿が「手元の変更」として送られ、向こうの変更を上書きしてしまう。
// そこで、その1手の前後（from → to の逆向きに戻す）と今の姿（current）を比べ、
// 「その1手のあとから変わっていない行」だけを戻し先の姿にする。
//
//   取り消し: shiftState(手の後, 手の前, 今)
//   やり直し: shiftState(手の前, 手の後, 今)

function sortKeys(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = value[key];
  return out;
}

const stable = (value) => JSON.stringify(value, (_key, v) => sortKeys(v));

// 中身が同じか（キーの順や undefined の有無は問わない）
export function sameValue(a, b) {
  return a === b || stable(a) === stable(b);
}

// 並びを組む。base に無い extras を、ref の並びで直前にいる行の後ろへ差し込む。
function weave(base, extras, ref) {
  if (!extras.length) return base;
  const refIndex = new Map(ref.map((id, i) => [id, i]));
  const out = [...base];
  const sorted = [...extras].sort((a, b) => (refIndex.get(a) ?? 0) - (refIndex.get(b) ?? 0));
  for (const id of sorted) {
    const i = refIndex.get(id) ?? -1;
    let at = -1;
    for (let j = i - 1; j >= 0 && at < 0; j -= 1) at = out.indexOf(ref[j]);
    out.splice(at + 1, 0, id);
  }
  return out;
}

// その1手で、共通の行どうしの並びが変わったか
function reordered(fromIds, toIds) {
  const inTo = new Set(toIds);
  const inFrom = new Set(fromIds);
  const a = fromIds.filter((id) => inTo.has(id));
  const b = toIds.filter((id) => inFrom.has(id));
  return a.some((id, i) => id !== b[i]);
}

export function shiftRows(from = [], to = [], current = [], same = sameValue) {
  const fromById = new Map(from.map((row) => [row.id, row]));
  const toById = new Map(to.map((row) => [row.id, row]));
  const currentIds = new Set(current.map((row) => row.id));
  const result = new Map();

  for (const row of current) {
    const before = fromById.get(row.id);
    // その1手のあとに来た行・その1手のあとで変わった行（他の端末など）は、そのまま
    if (before === undefined || !same(row, before)) { result.set(row.id, row); continue; }
    if (!toById.has(row.id)) continue; // その1手で足された行 → 消す
    const target = toById.get(row.id);
    // その1手で変わっていない行は、今のものをそのまま使う
    result.set(row.id, target === before || same(target, before) ? row : target);
  }
  // その1手で消えた行 → 戻す（1手のあとで消えた行は、消えたまま）
  const restored = [];
  for (const row of to) {
    if (currentIds.has(row.id) || fromById.has(row.id)) continue;
    result.set(row.id, row);
    restored.push(row.id);
  }

  const toIds = to.map((row) => row.id);
  const currentOrder = current.map((row) => row.id);
  let order;
  if (reordered(from.map((row) => row.id), toIds)) {
    // その1手で並べ替えていたら、戻し先の並びにする。あとから来た行は、今いる位置の近くへ
    const base = toIds.filter((id) => result.has(id));
    const placed = new Set(base);
    order = weave(base, currentOrder.filter((id) => result.has(id) && !placed.has(id)), currentOrder);
  } else {
    // 並べ替えていなければ、今の並びのまま。戻す行だけ、もとの位置の近くへ
    const base = currentOrder.filter((id) => result.has(id));
    order = weave(base, restored, toIds);
  }
  return order.map((id) => result.get(id));
}

// 行の集まりでないもの（カテゴリ・プロジェクトの設定など）は、
// その1手のあとから変わっていなければ戻し先にする。
export function shiftValue(from, to, current) {
  return sameValue(current, from) ? to : current;
}

export function shiftState(from, to, current, { sameTask = sameValue } = {}) {
  return {
    ...current,
    tasks: shiftRows(from.tasks, to.tasks, current.tasks, sameTask),
    inboxItems: shiftRows(from.inboxItems || [], to.inboxItems || [], current.inboxItems || []),
    categories: shiftValue(from.categories, to.categories, current.categories),
    projectRules: shiftValue(from.projectRules || {}, to.projectRules || {}, current.projectRules || {}),
    projectOrder: shiftValue(from.projectOrder || {}, to.projectOrder || {}, current.projectOrder || {}),
  };
}
