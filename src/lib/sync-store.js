// 差分読みの「確定した姿」とカーソルの置き場（docs/task-sync-design.md の 4-1）。
//
//   rows … サーバーから届いたままの行（tasks と tray_items）。書くのは差分読みだけ
//   meta … カーソル（どこまで受け取ったか）と、誰の写しか
//
// 行とカーソルは、必ず1つのトランザクションで書く。片方だけ進むと、
// 「受け取ったはずなのに写しに無い」行ができて、二度と読み直されない。
//
// IndexedDB が使えない・開けない端末では、覚えを持たない置き場で代える。
// その場合は開くたびに全件を読む（いままでと同じ動き）。
const DB = "taskspace-sync";
const VERSION = 1;
const FORMAT = 1;
const ROWS = "rows";
const META = "meta";

const keyOf = (table, id) => `${table}:${id}`;
const done = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error || new Error("置き場を読めません"));
});
const finished = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error || new Error("置き場への書き込みが中断されました"));
  tx.onerror = () => {};
});
// 書き込みを組み立てて、終わるまで待つ。組み立ての途中で失敗したら（行を複製できない等）、
// それまでに積んだ分ごと取り消す。放っておくと、積めた分だけが書かれてしまう。
async function write(db, stores, build) {
  const tx = db.transaction(stores, "readwrite");
  const end = finished(tx);
  try {
    build(tx);
  } catch (error) {
    end.catch(() => {});
    try { tx.abort(); } catch { /* もう終わっていれば何もしない */ }
    throw error;
  }
  await end;
}

function openDb(idb, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value); } };
    // iPad では、裏に回ったあとに開く要求が返ってこないことがある。待ち続けない。
    const timer = setTimeout(() => finish(reject, new Error("置き場が開きませんでした（時間切れ）")), timeoutMs);
    let req;
    try { req = idb.open(DB, VERSION); } catch (error) { finish(reject, error); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ROWS)) db.createObjectStore(ROWS);
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    req.onblocked = () => finish(reject, new Error("置き場が別の画面に使われています"));
    req.onerror = () => finish(reject, req.error || new Error("置き場を開けません"));
    req.onsuccess = () => {
      if (settled) { req.result.close(); return; }
      finish(resolve, req.result);
    };
  });
}

// 覚えを持たない置き場（IndexedDB が使えないとき・試験）。
export function memorySyncStore() {
  const rows = new Map();
  let cursor = 0;
  return {
    persistent: false,
    get cursor() { return cursor; },
    async commit({ reset = false, entries = [], cursor: next }) {
      if (reset) rows.clear();
      for (const e of entries) {
        if (e.row) rows.set(keyOf(e.table, e.id), e.row);
        else rows.delete(keyOf(e.table, e.id));
      }
      if (Number.isFinite(next)) cursor = next;
    },
    async reset() { rows.clear(); cursor = 0; },
    async all(table) {
      const prefix = `${table}:`;
      return [...rows.entries()].filter(([key]) => key.startsWith(prefix)).map(([, row]) => row);
    },
    close() {},
  };
}

// 置き場を開く。owner（どの置き場の・誰の写しか）が前と違えば、中身を捨てて作り直す。
// 開けなければ、覚えを持たない置き場を返す（failed に理由を入れる）。
export async function openSyncStore(owner, { idb = globalThis.indexedDB, timeoutMs = 4000 } = {}) {
  if (!idb) return { ...memorySyncStore(), failed: "この端末には IndexedDB がありません" };
  let db;
  let cursor = 0;
  try {
    db = await openDb(idb, timeoutMs);
    // 別の画面が新しい版で開こうとしたら、手放す（ふさがない）
    db.onversionchange = () => db.close();
    const tx = db.transaction([ROWS, META], "readwrite");
    const meta = tx.objectStore(META);
    const [knownOwner, knownFormat, knownCursor] = await Promise.all([done(meta.get("owner")), done(meta.get("format")), done(meta.get("cursor"))]);
    if (knownOwner !== owner || knownFormat !== FORMAT) {
      tx.objectStore(ROWS).clear();
      meta.clear();
      meta.put(owner, "owner");
      meta.put(FORMAT, "format");
      meta.put(0, "cursor");
    } else {
      cursor = Number.isFinite(knownCursor) ? knownCursor : 0;
    }
    await finished(tx);
  } catch (error) {
    try { db?.close(); } catch { /* 開けていなければ何もしない */ }
    const fallback = memorySyncStore();
    return Object.defineProperty({ ...fallback, failed: error?.message || String(error) }, "cursor", { get: () => fallback.cursor });
  }

  return {
    persistent: true,
    get cursor() { return cursor; },
    // 行とカーソルを1つのトランザクションで書く。
    //   entries … { table, id, row }。row が null なら、その行を消す
    //   reset   … 先に全部の行を捨てる（全件を読み直したとき）
    async commit({ reset = false, entries = [], cursor: next }) {
      await write(db, [ROWS, META], (tx) => {
        const store = tx.objectStore(ROWS);
        if (reset) store.clear();
        for (const e of entries) {
          if (e.row) store.put(e.row, keyOf(e.table, e.id));
          else store.delete(keyOf(e.table, e.id));
        }
        if (Number.isFinite(next)) tx.objectStore(META).put(next, "cursor");
      });
      if (Number.isFinite(next)) cursor = next;
    },
    async reset() {
      await write(db, [ROWS, META], (tx) => {
        tx.objectStore(ROWS).clear();
        tx.objectStore(META).put(0, "cursor");
      });
      cursor = 0;
    },
    // その表の行をすべて返す（届いたままの形）。
    async all(table) {
      const tx = db.transaction(ROWS, "readonly");
      const range = IDBKeyRange.bound(`${table}:`, `${table}:\uffff`);
      return done(tx.objectStore(ROWS).getAll(range));
    },
    close() { db.close(); },
  };
}

// 照合に使う「id と番号」の組。消した印の付いた行は数えない（サーバーの照合と同じ）。
export function digestPairs(rows) {
  return rows.filter((row) => row.deleted_at == null).map((row) => [row.id, Number(row.sync_id)]);
}
