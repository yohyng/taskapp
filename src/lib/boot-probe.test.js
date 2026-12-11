import { describe, it, expect } from "vitest";
import { probePeers, probeLocks, PRESENCE_CHANNEL } from "./boot-probe.js";

// 同じ名前の口を共有する、その場かぎりの BroadcastChannel もどき。
function makeChannels() {
  const open = [];
  class Fake {
    constructor(name) { this.name = name; this.onmessage = null; open.push(this); }
    postMessage(data) {
      for (const other of open) {
        if (other !== this && other.name === this.name) other.onmessage?.({ data });
      }
    }
  }
  return { Fake, open };
}
const soon = (fn) => fn();

describe("ほかの窓を数える", () => {
  it("誰も居なければ0", async () => {
    const { Fake } = makeChannels();
    expect(await probePeers({ Channel: Fake, delay: soon, id: "me" })).toBe(0);
  });

  it("開いている窓の数だけ返事が返る", async () => {
    const { Fake } = makeChannels();
    // 先に開いている窓（ping に返事をする）
    await probePeers({ Channel: Fake, delay: soon, id: "ほか1" });
    await probePeers({ Channel: Fake, delay: soon, id: "ほか2" });
    expect(await probePeers({ Channel: Fake, delay: soon, id: "me" })).toBe(2);
  });

  it("使えないブラウザでは null（数えない）", async () => {
    expect(await probePeers({ Channel: null })).toBe(null);
  });

  it("決まった名前の口を使う", () => {
    expect(PRESENCE_CHANNEL).toBe("taskspace-presence");
  });
});

describe("鍵の状態", () => {
  it("握っている人と待っている人を返す", async () => {
    const locks = { query: async () => ({ held: [{ name: "outline" }], pending: [{ name: "outline" }, { name: "outline" }] }) };
    expect(await probeLocks(locks)).toEqual({ held: ["outline"], pending: ["outline", "outline"] });
  });

  it("使えない・失敗したときは null", async () => {
    expect(await probeLocks(null)).toBe(null);
    expect(await probeLocks({ query: async () => { throw new Error("だめ"); } })).toBe(null);
  });
});
