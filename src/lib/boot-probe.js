// 「ほかにも開いていないか」を、人が思い出すのではなく機械に聞く。
// 窓を開いたままだと、同じ置き場を取り合って後から開いたほうが待つ。
// 心当たりが無いときほど、残っている窓が原因になりやすい。

export const PRESENCE_CHANNEL = "taskspace-presence";

// 同じブラウザの、ほかのタブ・PWA の窓に声をかけて返事を数える。
// 自分の声は自分には届かないので、返事の数がそのまま「ほかの窓」。
// 開いたままにしておくのは、あとから開いた窓にこちらが返事をするため。
export function probePeers({
  Channel = (typeof BroadcastChannel !== "undefined" ? BroadcastChannel : null),
  wait = 400,
  delay = (fn, ms) => setTimeout(fn, ms),
  id = `${Date.now()}-${Math.random()}`,
} = {}) {
  if (!Channel) return Promise.resolve(null);
  let channel;
  try { channel = new Channel(PRESENCE_CHANNEL); }
  catch { return Promise.resolve(null); }
  let answers = 0;
  channel.onmessage = (event) => {
    const msg = event?.data;
    if (!msg || msg.from === id) return;
    if (msg.kind === "ping") channel.postMessage({ kind: "pong", from: id });
    else if (msg.kind === "pong") answers += 1;
  };
  channel.postMessage({ kind: "ping", from: id });
  return new Promise((resolve) => { delay(() => resolve(answers), wait); });
}

// 鍵（Web Locks）を誰が握っていて、何人待っているか。
// 待ちが積まれていれば、ほかの窓が先に握っている。
export async function probeLocks(locks = (typeof navigator !== "undefined" ? navigator.locks : null)) {
  if (!locks?.query) return null;
  try {
    const state = await locks.query();
    return {
      held: (state?.held || []).map((lock) => lock.name),
      pending: (state?.pending || []).map((lock) => lock.name),
    };
  } catch {
    return null;
  }
}
