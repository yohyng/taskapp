// 行をコピーしたとき、画像は「画像として」持ち出せるようにする。
// 画像の実体はドライブにあるので、まずは本物を取りに行き、
// 取れないときは、画像を指す HTML を載せる（貼り先が自分で取りに行く）。

export function htmlForCopy(parts) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  return parts
    .map((part) => (part.image
      ? `<div><img src="${esc(part.image)}" alt="" /></div>`
      : `<div>${esc(part.text ?? "")}</div>`))
    .join("");
}

// 画像を1枚、そのまま持ち出す
export async function copyImage(url, { fetcher = fetch, clipboard = navigator.clipboard, Item = globalThis.ClipboardItem } = {}) {
  if (!clipboard?.write || !Item) return "unsupported";
  try {
    const res = await fetcher(url, { mode: "cors" });
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    // クリップボードが受け取れるのは png が確実。ほかは png に焼き直す。
    const item = blob.type === "image/png" ? blob : await toPng(blob);
    await clipboard.write([new Item({ "image/png": item })]);
    return "image";
  } catch {
    // 取りに行けない（別の出どころで断られた）ときは、場所だけ渡す
    try {
      await clipboard.write([new Item({
        "text/html": new Blob([htmlForCopy([{ image: url }])], { type: "text/html" }),
        "text/plain": new Blob([url], { type: "text/plain" }),
      })]);
      return "html";
    } catch { return "failed"; }
  }
}

async function toPng(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  return new Promise((done, fail) => canvas.toBlob((out) => (out ? done(out) : fail(new Error("png にできません"))), "image/png"));
}

// 何行かまとめてコピーする。画像の行は絵として、ほかは文字として。
export async function copyRows(parts, { clipboard = navigator.clipboard, Item = globalThis.ClipboardItem } = {}) {
  const text = parts.map((part) => part.image || part.text || "").join("\n");
  if (!clipboard?.write || !Item) {
    await clipboard.writeText(text);
    return "text";
  }
  try {
    await clipboard.write([new Item({
      "text/html": new Blob([htmlForCopy(parts)], { type: "text/html" }),
      "text/plain": new Blob([text], { type: "text/plain" }),
    })]);
    return parts.some((part) => part.image) ? "html" : "text";
  } catch {
    await clipboard.writeText(text);
    return "text";
  }
}
