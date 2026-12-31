export const TPS_MIN_GEN_MS = 200;

// 生成速度的分母只能是生成段：整轮耗时（含首字等待与工具执行）永不作为分母。
// 上游输出分片计时（outputSpanMs）存在时它是权威窗口——guard 会把 Codex 的工具
// 参数缓冲到 EOF，客户端可见首块偏晚、生成窗口被压短，上游分片绕开这一层。该字段
// 缺失时沿用客户端生成窗口（整轮耗时 − 首字等待），与其它 Agent 同一口径。
// 窗口不成立就返回 null：不给数，而不是换一个口径给数。
export function generationWindowMs({ durationMs, ttftMs, outputSpanMs } = {}) {
  const duration = Number(durationMs);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const span = Number(outputSpanMs);
  if (outputSpanMs !== undefined && outputSpanMs !== null && Number.isFinite(span)) {
    // 测到了就以它为准：过短（<0.2s，含单包/无输出分片的 0）不是一个可用的生成段，
    // 越界说明计时不可信。两种情况都不退回客户端窗口——那会把输出完成后的空等
    // 算进分母。
    return span >= TPS_MIN_GEN_MS && span <= duration ? span : null;
  }
  // 客户端窗口需要一次真实的首块测量；没有首块就没有生成段可言。
  const ttft = Number(ttftMs);
  if (!Number.isFinite(ttft) || ttft <= 0) return null;
  const gen = duration - ttft;
  return gen >= TPS_MIN_GEN_MS ? gen : null;
}
