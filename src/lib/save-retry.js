// 保存が失敗したあと、いつもう一度試すか。
// 一度失敗したきり黙ってしまうと、書いたものが端末の中だけに残り、
// 本人は送れたつもりで次の端末を開く。そこで気づけないのがいちばん困る。

export const RETRY_STEPS = [5_000, 15_000, 60_000];

export function retryDelay(failures) {
  if (!Number.isFinite(failures) || failures <= 0) return 0;
  return RETRY_STEPS[Math.min(failures, RETRY_STEPS.length) - 1];
}
