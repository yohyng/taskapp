import http from "node:http";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

// 配信のし直しを真似できる小さな配り手。dist をそのまま配り、
// deploy() を呼ぶと sw.js の中身が変わる（＝次の版が出た）。
// Playwright の route は sw の取得を横取りできないので、配り手ごと用意する。
const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export async function startDeployServer() {
  let version = 0;
  const server = http.createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = normalize(join(dist, path === "/" ? "index.html" : path));
    if (!file.startsWith(dist)) { res.writeHead(403).end(); return; }
    let body;
    try { body = await readFile(file); } catch {
      // 知らない道はアプリの入口へ（preview と同じ）
      file = join(dist, "index.html");
      body = await readFile(file);
    }
    if (path === "/sw.js" && version) body = Buffer.concat([body, Buffer.from(`\n// 版 ${version}\n`)]);
    res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    deploy() { version += 1; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
