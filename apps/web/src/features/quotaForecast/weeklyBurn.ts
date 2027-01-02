import type { BurnWindowHours, ObservedQuotaPoint } from './forecastEngine';

const HOUR_MS = 3_600_000;
const WEEK_MS = 168 * HOUR_MS;
const RESET_SKEW_MS = 60_000;
const RESET_REBOUND_MS = 30 * 60_000;

export function cleanWeeklyHistory(points: ObservedQuotaPoint[]): ObservedQuotaPoint[] {
  const series: ObservedQuotaPoint[] = [];
  let latestReset = 0;
  for (const point of points.slice().sort((a, b) => a.timestampMs - b.timestampMs)) {
    // Reset epochs in response headers can drift by a few seconds.
    if (point.resetMs && point.resetMs + RESET_SKEW_MS < latestReset) continue;
    latestReset = Math.max(latestReset, point.resetMs ?? 0);
    if (series[series.length - 1]?.timestampMs === point.timestampMs) series.pop();
    series.push(point);
  }
  // A pre-reset response can arrive after the first post-reset reading.
  // Remove only dips confirmed by a rebound in the same reset window.
  return series.filter((point, i) => {
    if (
      !point.resetMs ||
      Math.abs(point.timestampMs - (point.resetMs - WEEK_MS)) > RESET_REBOUND_MS
    )
      return true;
    for (let j = i + 1; j < series.length; j++) {
      const next = series[j]!;
      if (next.timestampMs - point.timestampMs > RESET_REBOUND_MS) break;
      if (
        next.resetMs &&
        Math.abs(next.resetMs - point.resetMs) <= RESET_SKEW_MS &&
        next.remainingPercent > point.remainingPercent
      )
        return false;
    }
    return true;
  });
}

// Interpolate only between readings in the same weekly cycle.
const balanceAtCutoff = (points: ObservedQuotaPoint[], cutoffMs: number) => {
  const index = points.findIndex((p) => p.timestampMs >= cutoffMs);
  if (index < 0) return null;
  const first = points[index]!;
  if (index === 0 || first.timestampMs === cutoffMs) return first;
  const before = points[index - 1]!;
  const fraction = (cutoffMs - before.timestampMs) / (first.timestampMs - before.timestampMs);
  return {
    timestampMs: cutoffMs,
    remainingPercent:
      before.remainingPercent + fraction * (first.remainingPercent - before.remainingPercent),
  };
};

export const computeWindowedBurnRate = (
  historyPoints: ObservedQuotaPoint[],
  remaining7d: number,
  used7d: number,
  cycleStartMs: number | null,
  nowMs: number,
  windowHours: BurnWindowHours
): number => {
  const cutoffMs = nowMs - windowHours * HOUR_MS;
  const points = cleanWeeklyHistory(
    historyPoints.filter((p) => p.timestampMs <= nowMs && (!p.resetMs || p.timestampMs < p.resetMs))
  );
  const lastReset = points[points.length - 1]?.resetMs;
  const start = cycleStartMs ?? (lastReset && lastReset > nowMs ? lastReset - WEEK_MS : null);

  if (start !== null && start >= cutoffMs && start <= nowMs) {
    // An early reset changes the advertised deadline even when the previous
    // deadline is days away. Never connect balances across that change.
    const cycles: { resetMs?: number; samples: ObservedQuotaPoint[] }[] = [];
    for (const point of points) {
      if (point.timestampMs >= start) break;
      if (point.resetMs && Math.abs(point.resetMs - WEEK_MS - start) <= RESET_SKEW_MS) continue;
      const last = cycles[cycles.length - 1];
      if (
        !last ||
        (point.resetMs && last.resetMs && point.resetMs > last.resetMs + RESET_SKEW_MS)
      ) {
        cycles.push({ resetMs: point.resetMs, samples: [point] });
      } else {
        last.resetMs ??= point.resetMs;
        last.samples.push(point);
      }
    }

    let spent = used7d;
    let from = start;
    for (const { resetMs, samples } of cycles) {
      const last = samples[samples.length - 1]!;
      if (last.timestampMs < cutoffMs) continue;
      const began = resetMs ? resetMs - WEEK_MS : null;
      const anchor =
        began !== null && began >= cutoffMs && began <= samples[0]!.timestampMs
          ? { timestampMs: began, remainingPercent: 100 }
          : balanceAtCutoff(samples, cutoffMs)!;
      spent += Math.max(0, anchor.remainingPercent - last.remainingPercent);
      from = Math.min(from, anchor.timestampMs);
    }
    return spent / Math.max(1, (nowMs - from) / HOUR_MS);
  }

  const current = points.filter(
    (p) => p.timestampMs >= (start ?? 0) && (!p.resetMs || p.resetMs > nowMs)
  );
  current.push({ timestampMs: nowMs, remainingPercent: remaining7d });
  const anchor = balanceAtCutoff(current, cutoffMs)!;
  const elapsedHours = (nowMs - anchor.timestampMs) / HOUR_MS;
  return Math.max(0, anchor.remainingPercent - remaining7d) / Math.max(1, elapsedHours);
};
