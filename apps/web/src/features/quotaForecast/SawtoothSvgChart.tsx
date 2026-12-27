import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { CurvePoint, ProviderPoolForecast } from './forecastEngine';
import styles from './QuotaForecastPage.module.scss';

export type ForecastChartMode = 'remaining' | 'drainRate';

interface SawtoothSvgChartProps {
  forecast: ProviderPoolForecast;
  mode: ForecastChartMode;
  windowStartHours: number;
  windowEndHours: number;
  showAccounts: boolean;
  showEmails: boolean;
  labels: {
    now: string;
    empty: string;
    recorded: string;
    historyLine: string;
    unknown: string;
    firstReading: string;
    projected: string;
    remaining: string;
    drainRate: string;
    pinnedHint: string;
  };
}

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 276;
const PAD = { top: 28, right: 24, bottom: 38, left: 48 };
const PLOT_W = VIEW_WIDTH - PAD.left - PAD.right;
const PLOT_H = VIEW_HEIGHT - PAD.top - PAD.bottom;

const ACCOUNT_OVERLAY_OPACITIES = [0.68, 0.5, 0.36, 0.28];

const formatAxisDate = (timestampMs: number): string => {
  const date = new Date(timestampMs);
  const month = date.toLocaleString(undefined, { month: 'short' });
  return `${month} ${date.getDate()}`;
};

const formatTooltipDateTime = (timestampMs: number): string => {
  const date = new Date(timestampMs);
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
};

const formatCompactDuration = (hours: number): string => {
  if (hours <= 0.05) return 'now';
  if (hours < 24) return `${hours.toFixed(hours < 10 ? 1 : 0)}h`;
  const days = Math.floor(hours / 24);
  const remH = Math.round(hours - days * 24);
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
};

const historicalPointAt = (points: CurvePoint[], hour: number) => {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.timeHours <= hour) lo = mid + 1;
    else hi = mid;
  }
  const point = points[lo - 1];
  if (!point || (hour > point.timeHours && (!points[lo] || points[lo]!.gapBefore))) return null;
  return point;
};

const evaluateCurveAtHour = (
  points: CurvePoint[],
  hour: number,
  mode: ForecastChartMode
): number | null => {
  if (points.length === 0) return null;
  if (points[0]!.gapBefore !== undefined) {
    const point = historicalPointAt(points, hour);
    if (!point || point.incomplete) return null;
    return mode === 'remaining' ? point.remainingPercent : point.drainRatePerHour;
  }
  if (hour < points[0]!.timeHours - 1e-4 || hour > points[points.length - 1]!.timeHours + 1e-4) {
    return null;
  }

  if (points.length === 1) {
    const only = points[0]!;
    return mode === 'remaining' ? only.remainingPercent : only.drainRatePerHour;
  }

  let lo = 1;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.timeHours < hour - 1e-6) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const curr = points[lo]!;
  if (hour <= curr.timeHours + 1e-6) {
    const prev = points[lo - 1]!;
    const span = curr.timeHours - prev.timeHours;
    if (span <= 1e-6) {
      return mode === 'remaining' ? curr.remainingPercent : curr.drainRatePerHour;
    }
    const frac = Math.max(0, Math.min(1, (hour - prev.timeHours) / span));
    if (mode === 'remaining') {
      return prev.remainingPercent + frac * (curr.remainingPercent - prev.remainingPercent);
    }
    return prev.drainRatePerHour;
  }
  const last = points[points.length - 1]!;
  return mode === 'remaining' ? last.remainingPercent : last.drainRatePerHour;
};

const buildPolylinePath = (
  points: CurvePoint[],
  xOf: (h: number) => number,
  yOf: (v: number) => number,
  mode: ForecastChartMode
): string => {
  if (points.length === 0) return '';
  return points
    .map((pt, idx) => {
      const x = xOf(pt.timeHours).toFixed(2);
      const y = yOf(mode === 'remaining' ? pt.remainingPercent : pt.drainRatePerHour).toFixed(2);
      if (idx === 0 || pt.gapBefore) return `M${x},${y}`;
      return pt.gapBefore === false ? `H${x}V${y}` : `L${x},${y}`;
    })
    .join(' ');
};

const buildAreaPath = (
  points: CurvePoint[],
  xOf: (h: number) => number,
  yOf: (v: number) => number,
  mode: ForecastChartMode
): string => {
  if (points.length < 2) return '';
  const segments: CurvePoint[][] = [];
  for (const point of points) {
    if (!segments.length || point.gapBefore) segments.push([]);
    segments[segments.length - 1]!.push(point);
  }
  if (segments.length > 1) return segments.map(segment => buildAreaPath(segment, xOf, yOf, mode)).join(' ');
  const line = buildPolylinePath(points, xOf, yOf, mode);
  const baseY = (PAD.top + PLOT_H).toFixed(2);
  const firstX = xOf(points[0]!.timeHours).toFixed(2);
  const lastX = xOf(points[points.length - 1]!.timeHours).toFixed(2);
  return `${line} L${lastX},${baseY} L${firstX},${baseY} Z`;
};

const clipCurveToWindow = (
  points: CurvePoint[],
  startH: number,
  endH: number,
  mode: ForecastChartMode,
  nowMs: number
): CurvePoint[] => {
  if (points.length === 0) return [];
  const inside = points.filter((p) => p.timeHours >= startH && p.timeHours <= endH);

  const result: CurvePoint[] = [];
  if (points[0]!.timeHours < startH && points[points.length - 1]!.timeHours >= startH) {
    const val = evaluateCurveAtHour(points, startH, mode);
    if (val !== null) {
      result.push({
        timeHours: startH,
        timestampMs: nowMs + startH * 3_600_000,
        remainingPercent: mode === 'remaining' ? val : 0,
        drainRatePerHour: mode === 'drainRate' ? val : 0,
      });
    }
  }

  result.push(...inside);

  if (points[0]!.timeHours <= endH && points[points.length - 1]!.timeHours > endH) {
    const val = evaluateCurveAtHour(points, endH, mode);
    if (val !== null) {
      result.push({
        gapBefore: points[0]?.gapBefore === undefined ? undefined : false,
        timeHours: endH,
        timestampMs: nowMs + endH * 3_600_000,
        remainingPercent: mode === 'remaining' ? val : 0,
        drainRatePerHour: mode === 'drainRate' ? val : 0,
      });
    }
  }

  return result;
};

export function SawtoothSvgChart({
  forecast,
  mode,
  windowStartHours,
  windowEndHours,
  showAccounts,
  showEmails,
  labels,
}: SawtoothSvgChartProps) {
  const uid = useId().replace(/:/g, '');
  const svgRef = useRef<SVGSVGElement | null>(null);
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverHourRef = useRef<number | null>(null);
  const [hoverHour, setHoverHour] = useState<number | null>(null);
  const [pinnedHour, setPinnedHour] = useState<number | null>(null);

  useEffect(
    () => () => {
      if (hoverRafRef.current !== null) {
        window.cancelAnimationFrame(hoverRafRef.current);
      }
    },
    []
  );

  const spanHours = Math.max(12, windowEndHours - windowStartHours);
  const xOf = (hour: number) => PAD.left + ((hour - windowStartHours) / spanHours) * PLOT_W;

  const yMax = useMemo(() => {
    if (mode === 'remaining') {
      return forecast.pastCurve.reduce(
        (peak, point) => Math.max(peak, point.capacityPercent ?? 0),
        Math.max(100, forecast.poolCapacityPercent)
      );
    }
    let peak = 1;
    for (const pt of forecast.pastCurve) {
      if (pt.drainRatePerHour > peak) peak = pt.drainRatePerHour;
    }
    for (const pt of forecast.futureCurve) {
      if (pt.drainRatePerHour > peak) peak = pt.drainRatePerHour;
    }
    return Math.max(2, Math.ceil(peak * 1.25));
  }, [forecast.futureCurve, forecast.pastCurve, forecast.poolCapacityPercent, mode]);

  const yOf = (value: number) => {
    const clamped = Math.max(0, Math.min(yMax, value));
    return PAD.top + PLOT_H - (clamped / yMax) * PLOT_H;
  };

  const history = useMemo(() => {
    if (mode !== 'remaining') {
      return clipCurveToWindow(forecast.pastCurve, windowStartHours, windowEndHours, mode, forecast.nowMs)
        .filter(point => !point.incomplete);
    }
    // Connect complete readings for display only. Hover and burn calculations retain real gaps.
    const points = forecast.pastCurve.filter(point => !point.incomplete);
    const now = forecast.futureCurve[0];
    if (points.length && now && !forecast.accounts.some(account => !account.disabled && account.quotaUnknown)) {
      if (points[points.length - 1]?.timeHours !== 0) points.push(now);
    }
    // Keep adjacent off-screen readings so the SVG clip also cuts through long spans when panning.
    return points.flatMap((point, index) => {
      const previous = points[index - 1];
      if ((points[index + 1]?.timeHours ?? Infinity) < windowStartHours ||
          (previous?.timeHours ?? -Infinity) > windowEndHours) return [];
      const jump = previous && point.remainingPercent > previous.remainingPercent;
      return [{ ...point, gapBefore: jump ? false : undefined }];
    });
  }, [forecast, mode, windowEndHours, windowStartHours]);

  const clippedPast = useMemo(
    () => forecast.pastCurve.filter(point =>
      !point.incomplete && point.timeHours >= windowStartHours && point.timeHours <= windowEndHours
    ),
    [forecast.pastCurve, windowStartHours, windowEndHours]
  );

  const peak = useMemo(() => mode === 'remaining'
    ? clippedPast.reduce<CurvePoint | null>((best, point) =>
      !best || point.remainingPercent > best.remainingPercent ? point : best, null)
    : null, [clippedPast, mode]);

  const clippedFuture = useMemo(
    () => clipCurveToWindow(forecast.futureCurve, windowStartHours, windowEndHours, mode, forecast.nowMs),
    [forecast.futureCurve, forecast.nowMs, mode, windowEndHours, windowStartHours]
  );

  // Memoize all static SVG path strings so 120Hz hover crosshair updates never recompute curve geometry.
  const memoizedPaths = useMemo(() => {
    const xFn = (hour: number) => PAD.left + ((hour - windowStartHours) / spanHours) * PLOT_W;
    const yFn = (value: number) => {
      const clamped = Math.max(0, Math.min(yMax, value));
      return PAD.top + PLOT_H - (clamped / yMax) * PLOT_H;
    };

    const pastArea = history.length >= 2 ? buildAreaPath(history, xFn, yFn, mode) : '';
    const pastLine = history.length >= 2 ? buildPolylinePath(history, xFn, yFn, mode) : '';
    const futureArea = clippedFuture.length >= 2 ? buildAreaPath(clippedFuture, xFn, yFn, mode) : '';
    const futureLine = clippedFuture.length >= 2 ? buildPolylinePath(clippedFuture, xFn, yFn, mode) : '';

    const accountOverlays = showAccounts
      ? forecast.accountTraces.map((trace, idx) => {
          const tracePast = clipCurveToWindow(
            trace.pastCurve,
            windowStartHours,
            windowEndHours,
            mode,
            forecast.nowMs
          );
          const traceFuture = clipCurveToWindow(
            trace.futureCurve,
            windowStartHours,
            windowEndHours,
            mode,
            forecast.nowMs
          );
          return {
            accountId: trace.accountId,
            opacity: ACCOUNT_OVERLAY_OPACITIES[idx % ACCOUNT_OVERLAY_OPACITIES.length]!,
            pastLine: tracePast.length >= 2 ? buildPolylinePath(tracePast, xFn, yFn, mode) : '',
            futureLine:
              traceFuture.length >= 2 ? buildPolylinePath(traceFuture, xFn, yFn, mode) : '',
          };
        })
      : [];

    return { pastArea, pastLine, futureArea, futureLine, accountOverlays };
  }, [
    clippedFuture,
    history,
    forecast.accountTraces,
    forecast.nowMs,
    mode,
    showAccounts,
    spanHours,
    windowEndHours,
    windowStartHours,
    yMax,
  ]);

  const yTicks = useMemo(() => {
    if (mode === 'remaining') {
      return [0, yMax * 0.5, yMax];
    }
    return [0, yMax * 0.25, yMax * 0.5, yMax * 0.75, yMax];
  }, [mode, yMax]);

  const xTicks = useMemo(() => {
    const ticks: Array<{ hour: number; label: string }> = [];
    const stepDays = spanHours <= 336 ? 1 : 2;
    const startDay = Math.ceil(windowStartHours / 24);
    const endDay = Math.floor(windowEndHours / 24);
    for (let d = startDay; d <= endDay; d += stepDays) {
      const hour = d * 24;
      if (Math.abs(hour) < 6) continue;
      ticks.push({
        hour,
        label: formatAxisDate(forecast.nowMs + hour * 3_600_000),
      });
    }
    return ticks;
  }, [forecast.nowMs, spanHours, windowEndHours, windowStartHours]);

  const nowInWindow = windowStartHours <= 0 && windowEndHours >= 0;
  const nowX = xOf(0);

  const visibleResets = useMemo(
    () =>
      mode === 'remaining'
        ? forecast.resetEvents.filter(
            (ev) => ev.timeHours >= windowStartHours && ev.timeHours <= windowEndHours
          )
        : [],
    [forecast.resetEvents, mode, windowEndHours, windowStartHours]
  );

  const emptyMarkerInWindow =
    mode === 'remaining' &&
    forecast.poolEmptyAtHours !== null &&
    forecast.poolEmptyAtHours >= windowStartHours &&
    forecast.poolEmptyAtHours <= windowEndHours;

  const activeHour = pinnedHour ?? hoverHour;

  const hoverSnapshot = useMemo(() => {
    if (activeHour === null) return null;
    const isProjected = activeHour > 0;
    const past = isProjected ? null : historicalPointAt(forecast.pastCurve, activeHour);
    const poolVal = activeHour >= 0
      ? evaluateCurveAtHour(forecast.futureCurve, activeHour, mode)
      : evaluateCurveAtHour(forecast.pastCurve, activeHour, mode);

    if (poolVal === null && isProjected) return null;

    const perAccount = forecast.accountTraces.map(trace => ({
      id: trace.accountId,
      label: showEmails ? trace.alias : trace.maskedLabel,
      value: evaluateCurveAtHour(activeHour >= 0 ? trace.futureCurve : trace.pastCurve, activeHour, mode),
    }));

    return {
      hour: activeHour,
      timestampMs: forecast.nowMs + activeHour * 3_600_000,
      isProjected,
      capacity: past?.capacityPercent ?? forecast.poolCapacityPercent,
      value: poolVal,
      perAccount,
    };
  }, [activeHour, forecast, mode, showEmails]);

  const resolveHourFromPointer = (event: MouseEvent<SVGSVGElement>): number | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const localX = ((event.clientX - rect.left) / rect.width) * VIEW_WIDTH;
    // Short-lived peaks can be narrower than a pixel at the default zoom.
    if (peak && Math.abs(localX - xOf(peak.timeHours)) <= 5 &&
        Math.abs(((event.clientY - rect.top) / rect.height) * VIEW_HEIGHT - yOf(peak.remainingPercent)) <= 8) {
      return peak.timeHours;
    }
    const clampedX = Math.max(PAD.left, Math.min(PAD.left + PLOT_W, localX));
    const ratio = (clampedX - PAD.left) / PLOT_W;
    return windowStartHours + ratio * spanHours;
  };

  const handleMouseMove = (event: MouseEvent<SVGSVGElement>) => {
    const h = resolveHourFromPointer(event);
    if (h === null) return;
    pendingHoverHourRef.current = h;
    if (hoverRafRef.current === null) {
      hoverRafRef.current = window.requestAnimationFrame(() => {
        hoverRafRef.current = null;
        setHoverHour(pendingHoverHourRef.current);
      });
    }
  };

  const handleMouseLeave = () => {
    if (hoverRafRef.current !== null) {
      window.cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    pendingHoverHourRef.current = null;
    setHoverHour(null);
  };

  const handleClick = (event: MouseEvent<SVGSVGElement>) => {
    const h = resolveHourFromPointer(event);
    if (h === null) return;
    if (pinnedHour !== null && Math.abs(pinnedHour - h) < spanHours * 0.025) {
      setPinnedHour(null);
      return;
    }
    setPinnedHour(h);
  };

  const pastGradId = `qf-past-grad-${uid}`;
  const futureGradId = `qf-future-grad-${uid}`;
  const plotClipId = `qf-plot-clip-${uid}`;

  return (
    <div className={styles.chartWrap}>
      {hoverSnapshot && (
        <div className={styles.chartTooltip}>
          <div className={styles.chartTooltipHeader}>
            <span className={styles.chartTooltipTime}>
              {formatTooltipDateTime(hoverSnapshot.timestampMs)}
            </span>
            <span className={styles.chartTooltipPhase}>
              {hoverSnapshot.isProjected ? labels.projected : labels.recorded}
              {pinnedHour !== null ? ` · ${labels.pinnedHint}` : ''}
            </span>
          </div>
          <div className={styles.chartTooltipValue}>
            <span className={styles.providerDot} style={{ background: forecast.color }} />
            <strong>
              {hoverSnapshot.value === null ? labels.unknown : mode === 'remaining'
                ? `${hoverSnapshot.value.toFixed(0)}% / ${hoverSnapshot.capacity}%`
                : `${hoverSnapshot.value.toFixed(2)}%/h`}
            </strong>
            <span className={styles.chartTooltipMetric}>
              {mode === 'remaining' ? labels.remaining : labels.drainRate}
            </span>
          </div>
          {hoverSnapshot.perAccount.length > 0 && (
            <div className={styles.chartTooltipAccounts}>
              {hoverSnapshot.perAccount.slice(0, 5).map((item) => (
                <div key={item.id} className={styles.chartTooltipAccountRow}>
                  <span className={styles.chartTooltipAccountName}>{item.label}</span>
                  <span className={styles.chartTooltipAccountVal}>
                    {item.value === null ? labels.unknown : mode === 'remaining' ? `${item.value.toFixed(0)}%` : `${item.value.toFixed(2)}%/h`}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <svg
        ref={svgRef}
        className={styles.chartSvg}
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        role="img"
        aria-label={`${forecast.label} quota forecast`}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onClick={handleClick}
      >
        <defs>
          <linearGradient id={pastGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={forecast.color} stopOpacity="0.22" />
            <stop offset="100%" stopColor={forecast.color} stopOpacity="0.01" />
          </linearGradient>
          <linearGradient id={futureGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={forecast.color} stopOpacity="0.11" />
            <stop offset="100%" stopColor={forecast.color} stopOpacity="0.0" />
          </linearGradient>
          <clipPath id={plotClipId}>
            <rect x={PAD.left} y={PAD.top - 12} width={PLOT_W} height={PLOT_H + 16} />
          </clipPath>
        </defs>

        {/* Horizontal gridlines + Y-axis labels */}
        {yTicks.map((tick) => {
          const y = yOf(tick);
          return (
            <g key={tick}>
              <line
                x1={PAD.left}
                x2={PAD.left + PLOT_W}
                y1={y}
                y2={y}
                className={styles.gridLine}
              />
              <text x={PAD.left - 10} y={y + 4} textAnchor="end" className={styles.axisText}>
                {mode === 'remaining' ? `${tick}%` : `${tick.toFixed(1)}`}
              </text>
            </g>
          );
        })}

        {/* X-axis date ticks */}
        {xTicks.map((tick) => {
          const x = xOf(tick.hour);
          return (
            <g key={tick.hour}>
              <line
                x1={x}
                x2={x}
                y1={PAD.top + PLOT_H}
                y2={PAD.top + PLOT_H + 5}
                className={styles.axisTick}
              />
              <text
                x={x}
                y={PAD.top + PLOT_H + 21}
                textAnchor="middle"
                className={styles.axisText}
              >
                {tick.label}
              </text>
            </g>
          );
        })}

        {/* Clipped curves & fills */}
        <g clipPath={`url(#${plotClipId})`}>
          {memoizedPaths.pastArea && (
            <path d={memoizedPaths.pastArea} fill={`url(#${pastGradId})`} />
          )}
          {memoizedPaths.futureArea && (
            <path d={memoizedPaths.futureArea} fill={`url(#${futureGradId})`} />
          )}

          {/* Optional per-account dashed overlays */}
          {memoizedPaths.accountOverlays.map((overlay) => (
            <g key={overlay.accountId} opacity={overlay.opacity}>
              {overlay.pastLine && (
                <path
                  d={overlay.pastLine}
                  fill="none"
                  stroke={forecast.color}
                  strokeWidth="1.25"
                  strokeDasharray="3 3"
                />
              )}
              {overlay.futureLine && (
                <path
                  d={overlay.futureLine}
                  fill="none"
                  stroke={forecast.color}
                  strokeWidth="1.25"
                  strokeDasharray="2 4"
                />
              )}
            </g>
          ))}

          {/* Primary solid recorded curve */}
          {memoizedPaths.pastLine && (
            <path
              d={memoizedPaths.pastLine}
              fill="none"
              stroke={forecast.color}
              strokeWidth="2.2"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {peak && peak.remainingPercent > 0 && (
            <circle cx={xOf(peak.timeHours)} cy={yOf(peak.remainingPercent)}
              r="3.5" fill={forecast.color} aria-label={`${peak.remainingPercent}%`} />
          )}

          {/* Primary dashed projected sawtooth curve */}
          {memoizedPaths.futureLine && (
            <path
              d={memoizedPaths.futureLine}
              fill="none"
              stroke={forecast.color}
              strokeWidth="2.1"
              strokeDasharray="5 4"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}
        </g>

        {/* Vertical Now hairline extending into x-axis */}
        {nowInWindow && (
          <g>
            <line
              x1={nowX}
              x2={nowX}
              y1={PAD.top - 4}
              y2={PAD.top + PLOT_H + 8}
              className={styles.nowLine}
            />
            <circle
              cx={nowX}
              cy={yOf(
                mode === 'remaining'
                  ? forecast.currentPoolRemainingPercent
                  : forecast.effectiveBurnRatePerHour
              )}
              r="3.8"
              fill={forecast.color}
              stroke="var(--app-surface)"
              strokeWidth="1.6"
            />
            <text x={nowX} y={PAD.top + PLOT_H + 22} textAnchor="middle" className={styles.nowLabel}>
              {labels.now}
            </text>
          </g>
        )}

        {mode === 'remaining' && clippedPast.map((point) => {
          if (!point.addedCapacity) return null;
          const x = xOf(point.timeHours);
          return (
            <g key={point.timestampMs}>
              <line x1={x} x2={x} y1={PAD.top} y2={PAD.top + PLOT_H}
                stroke={forecast.color} strokeDasharray="2 4" opacity={0.55} />
              <text x={Math.max(PAD.left + 68, Math.min(x, PAD.left + PLOT_W - 68))}
                y={PAD.top - 8} textAnchor="middle" className={styles.resetAnnotation} fill={forecast.color}>
                {labels.firstReading} +{point.addedCapacity}%
              </text>
            </g>
          );
        })}

        {/* Sawtooth reset jump annotations (+100%, etc.) */}
        {visibleResets.slice(0, 8).map((ev, index) => {
          const x = xOf(ev.timeHours);
          const yTop = yOf(ev.afterPoolPercent);
          const labelY = Math.max(PAD.top - 8, yTop - 9);
          return (
            <g key={`${ev.accountId}-${ev.timeHours}-${index}`}>
              <circle
                cx={x}
                cy={yTop}
                r="2.8"
                fill={forecast.color}
                opacity="0.92"
              />
              <text
                x={x}
                y={labelY}
                textAnchor="middle"
                className={styles.resetAnnotation}
                fill={forecast.color}
              >
                +{Math.round(ev.accountRestoredPercent)}%
              </text>
            </g>
          );
        })}

        {/* Pool Empty ring marker */}
        {emptyMarkerInWindow && forecast.poolEmptyAtHours !== null && (
          <g>
            <circle
              cx={xOf(forecast.poolEmptyAtHours)}
              cy={yOf(0)}
              r="5"
              fill="var(--app-surface)"
              stroke="#f87171"
              strokeWidth="2"
            />
            <text
              x={Math.min(PAD.left + PLOT_W - 46, Math.max(PAD.left + 46, xOf(forecast.poolEmptyAtHours) + 22))}
              y={yOf(0) - 11}
              textAnchor="middle"
              className={styles.emptyAnnotation}
            >
              {labels.empty} {formatCompactDuration(forecast.poolEmptyAtHours)}
            </text>
          </g>
        )}

        {/* Interactive hover / pinned crosshair */}
        {hoverSnapshot && (
          <g pointerEvents="none">
            <line
              x1={xOf(hoverSnapshot.hour)}
              x2={xOf(hoverSnapshot.hour)}
              y1={PAD.top}
              y2={PAD.top + PLOT_H}
              className={styles.crosshairLine}
            />
            {hoverSnapshot.value !== null && <circle
              cx={xOf(hoverSnapshot.hour)}
              cy={yOf(hoverSnapshot.value)}
              r="4.5"
              fill={forecast.color}
              stroke="var(--app-surface)"
              strokeWidth="2"
            />}
          </g>
        )}
      </svg>
      {mode === 'remaining' && (
        <div className={styles.chartLegend}>
          <span style={{ borderColor: forecast.color }} />{labels.historyLine}
          <span style={{ borderColor: forecast.color, borderTopStyle: 'dashed' }} />{labels.projected}
        </div>
      )}
    </div>
  );
}
