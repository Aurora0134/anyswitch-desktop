export const TPS_MIN_GEN_MS = 200;

// A gateway can deliver a buffered answer over several packets. Even a burst
// longer than 200 ms is weak evidence of generation speed when it occupies
// less than a fifth of the request. Use the end-to-end rate in that case,
// including for old journal rows without upstream timestamps. Never cap TPS.
export function codexStreamSpeed(durationMs, outputSpanMs) {
  const measured = Number.isFinite(outputSpanMs) && outputSpanMs >= TPS_MIN_GEN_MS
    && outputSpanMs >= durationMs / 5 && outputSpanMs <= durationMs;
  return { genDurationMs: measured ? outputSpanMs : durationMs, tpsEstimated: !measured };
}
