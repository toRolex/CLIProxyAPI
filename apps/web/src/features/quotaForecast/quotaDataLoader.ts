import {
  accountQuotaSnapshotApi,
  authFilesApi,
  configApi,
  monitoringAnalyticsApi,
  providersApi,
  type AccountQuotaSnapshotQueryAccount,
  type AccountQuotaSnapshotWindow,
  type MonitoringAnalyticsAccountStatRow,
  type MonitoringAnalyticsCredentialStatRow,
  type MonitoringAnalyticsCredentialTimelinePoint,
  type UsageHeaderSnapshot,
} from '@/services/api';
import { useConfigStore } from '@/stores';
import type { AuthFileItem, Config, ProviderKeyConfig } from '@/types';
import {
  clampPercent,
  maskAccountLabel,
  normalizeProviderKey,
  type BurnWindowHours,
  type ForecastAccount,
  type ForecastProviderKey,
  type ObservedQuotaPoint,
  type RoutingPolicy,
} from './forecastEngine';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const CACHE_FRESH_MS = 60_000;
const FULL_HISTORY_TTL_MS = 15 * 60_000;
const SESSION_CACHE_KEY = 'cpamp:quota-forecast-cache:v2';

interface QuotaForecastCacheEntry {
  cacheKey: string;
  dataset: LiveQuotaDataset | null;
  fetchedAtMs: number;
  historyEvents: QuotaHeaderTelemetryLike[];
  fullHistoryFetchedAtMs: number;
  inFlight: Promise<LiveQuotaDataset> | null;
}

const cacheState: QuotaForecastCacheEntry = {
  cacheKey: '',
  dataset: null,
  fetchedAtMs: 0,
  historyEvents: [],
  fullHistoryFetchedAtMs: 0,
  inFlight: null,
};

const normalizeCacheKey = (managerServiceBase: string, requestMonitoringAvailable: boolean): string =>
  `${managerServiceBase.trim().replace(/\/+$/, '')}|mon:${requestMonitoringAvailable ? '1' : '0'}`;

const hydrateFromSessionStorage = (cacheKey: string): LiveQuotaDataset | null => {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.cacheKey !== cacheKey || !isRecord(parsed.dataset)) {
      return null;
    }
    const dataset = parsed.dataset as unknown as LiveQuotaDataset;
    if (!Array.isArray(dataset.accounts) || !isRecord(dataset.routing)) return null;
    return dataset;
  } catch {
    return null;
  }
};

const persistToSessionStorage = (cacheKey: string, dataset: LiveQuotaDataset): void => {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(
      SESSION_CACHE_KEY,
      JSON.stringify({ cacheKey, dataset })
    );
  } catch {
    // Ignore storage quota or private-mode failures.
  }
};

export const getCachedQuotaDataset = (
  managerServiceBase: string,
  requestMonitoringAvailable: boolean
): LiveQuotaDataset | null => {
  const key = normalizeCacheKey(managerServiceBase, requestMonitoringAvailable);
  if (cacheState.cacheKey === key && cacheState.dataset) {
    return cacheState.dataset;
  }
  const hydrated = hydrateFromSessionStorage(key);
  if (hydrated) {
    cacheState.cacheKey = key;
    cacheState.dataset = hydrated;
    // Mark hydrated snapshot as stale so it renders instantly at 0ms and refreshes silently once.
    cacheState.fetchedAtMs = 0;
    return hydrated;
  }
  return null;
};

export const isQuotaDatasetFresh = (
  managerServiceBase: string,
  requestMonitoringAvailable: boolean,
  maxAgeMs = CACHE_FRESH_MS
): boolean => {
  const key = normalizeCacheKey(managerServiceBase, requestMonitoringAvailable);
  return (
    cacheState.cacheKey === key &&
    cacheState.dataset !== null &&
    cacheState.fetchedAtMs > 0 &&
    Date.now() - cacheState.fetchedAtMs < maxAgeMs
  );
};

export const clearQuotaForecastCache = (): void => {
  cacheState.cacheKey = '';
  cacheState.dataset = null;
  cacheState.fetchedAtMs = 0;
  cacheState.historyEvents = [];
  cacheState.fullHistoryFetchedAtMs = 0;
  cacheState.inFlight = null;
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      window.sessionStorage.removeItem(SESSION_CACHE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
};

export interface LiveRoutingMeta {
  strategyLabel: string;
  routingPolicy: RoutingPolicy;
  sessionAffinity: boolean;
  websocketsEnabledCount: number;
  totalAccountCount: number;
}

export interface LiveQuotaDataset {
  accounts: ForecastAccount[];
  routing: LiveRoutingMeta;
  fetchedAtMs: number;
  warnings: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const readString = (record: Record<string, unknown> | undefined, keys: readonly string[]): string => {
  if (!record) return '';
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
};

const readNumber = (record: Record<string, unknown> | undefined, keys: readonly string[]): number | null => {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim()) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
};

const readBoolean = (record: Record<string, unknown> | undefined, keys: readonly string[]): boolean | null => {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const lower = val.trim().toLowerCase();
      if (lower === 'true') return true;
      if (lower === 'false') return false;
    }
  }
  return null;
};

const parseRoutingPolicy = (rawStrategy: string): RoutingPolicy => {
  const s = rawStrategy.trim().toLowerCase().replace(/_/g, '-');
  if (s.includes('soonest') || s.includes('reset')) return 'soonest-reset-first';
  if (s === 'fill-first' || s === 'fillfirst' || s === 'ff') return 'fill-first';
  if (s === 'weighted-round-robin' || s === 'wrr') return 'weighted-round-robin';
  return 'round-robin';
};

const extractRoutingMetaFromConfig = (config: Config | null): Omit<LiveRoutingMeta, 'websocketsEnabledCount' | 'totalAccountCount'> => {
  const raw = isRecord(config?.raw) ? config.raw : undefined;
  const routingObj = isRecord(raw?.routing) ? raw.routing : undefined;

  const strategyFromRaw =
    readString(routingObj, ['strategy', 'routing-strategy', 'routingStrategy']) ||
    readString(raw, ['routing-strategy', 'routingStrategy']) ||
    config?.routingStrategy ||
    'round-robin';

  const sessionAffinity =
    readBoolean(routingObj, ['session-affinity', 'sessionAffinity', 'session_affinity']) ??
    readBoolean(raw, ['session-affinity', 'sessionAffinity', 'session_affinity']) ??
    Boolean(isRecord(routingObj?.['session-affinity']) || isRecord(raw?.['session-affinity']));

  return {
    strategyLabel: strategyFromRaw,
    routingPolicy: parseRoutingPolicy(strategyFromRaw),
    sessionAffinity,
  };
};

const inferRelayOriginNode = (baseUrl?: string, prefix?: string): string => {
  const trimmedUrl = (baseUrl ?? '').trim();
  const trimmedPrefix = (prefix ?? '').trim();

  if (trimmedUrl.includes('127.0.0.1:8316') || trimmedUrl.includes('localhost:8316')) {
    return trimmedPrefix ? `${trimmedPrefix} · relay :8316` : 'kiddeair-2 relay (:8316)';
  }
  if (trimmedUrl) {
    try {
      const parsed = new URL(trimmedUrl);
      const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
      return trimmedPrefix ? `${trimmedPrefix} · ${host}` : `relay (${host})`;
    } catch {
      return trimmedPrefix || trimmedUrl;
    }
  }
  return trimmedPrefix ? `${trimmedPrefix} · API key` : 'API key';
};

const maskApiKeyTail = (apiKey?: string): string => {
  const raw = (apiKey ?? '').trim();
  if (!raw) return 'api-key';
  if (raw.length <= 8) return `${raw.slice(0, 2)}…${raw.slice(-2)}`;
  return `${raw.slice(0, 4)}…${raw.slice(-4)}`;
};

const pickWeeklySnapshotWindow = (
  windows: AccountQuotaSnapshotWindow[]
): AccountQuotaSnapshotWindow | null => {
  if (!windows.length) return null;
  const byKind = windows.find((w) => {
    const kind = `${w.window_kind} ${w.provider_window_id}`.toLowerCase();
    return kind.includes('week') || kind.includes('7d') || kind.includes('secondary') || (w.duration_seconds ?? 0) >= 5 * 86400;
  });
  if (byKind) return byKind;
  return [...windows].sort((a, b) => (b.duration_seconds ?? 0) - (a.duration_seconds ?? 0))[0] ?? null;
};

const pickFiveHourSnapshotWindow = (
  windows: AccountQuotaSnapshotWindow[]
): AccountQuotaSnapshotWindow | null => {
  return (
    windows.find((w) => {
      const dur = w.duration_seconds ?? 0;
      if (dur >= 5 * 86400) return false;
      const kind = `${w.window_kind} ${w.provider_window_id}`.toLowerCase();
      if (kind.includes('week') || kind.includes('7d')) return false;
      return (
        kind.includes('5h') ||
        kind.includes('five_hour') ||
        (dur > 0 && dur <= 6 * 3600)
      );
    }) ?? null
  );
};

interface RawQuotaWindowLike {
  used_percent?: number | null;
  reset_at_ms?: number | null;
  reset_after_seconds?: number | null;
  window_minutes?: number | null;
}

interface RawQuotaLike {
  plan_type?: string | null;
  summary_window_kind?: string | null;
  summary_window_source?: string | null;
  used_percent?: number | null;
  recover_at_ms?: number | null;
  primary?: RawQuotaWindowLike | null;
  secondary?: RawQuotaWindowLike | null;
}

export interface QuotaHeaderTelemetryLike {
  timestamp_ms: number;
  auth_index?: string | null;
  auth_file_snapshot?: string | null;
  account_snapshot?: string | null;
  auth_label_snapshot?: string | null;
  auth_provider_snapshot?: string | null;
  model?: string | null;
  source?: string | null;
  header_quota_used_percent?: number | null;
  header_quota_recover_at_ms?: number | null;
  header_quota_plan_type?: string | null;
  header_error_kind?: string | null;
  header_error_code?: string | null;
  response_metadata?: {
    quota?: RawQuotaLike | null;
  } | null;
}

const isValidQuotaWindow = (
  win?: RawQuotaWindowLike | null
): win is RawQuotaWindowLike & { used_percent: number } => {
  if (!win || typeof win.used_percent !== 'number' || !Number.isFinite(win.used_percent)) {
    return false;
  }
  const hasDuration = typeof win.window_minutes === 'number' && win.window_minutes > 0;
  const hasReset =
    (typeof win.reset_at_ms === 'number' && win.reset_at_ms > 0) ||
    (typeof win.reset_after_seconds === 'number' && win.reset_after_seconds > 0);
  // Ignore zero-placeholder secondary windows (e.g. OpenAI Codex Pro sends secondary: { used_percent: 0, window_minutes: 0 }).
  return hasDuration || hasReset || win.used_percent > 0;
};

const resolveWindowResetMs = (win: RawQuotaWindowLike, snapshotTimestampMs: number): number | null => {
  if (typeof win.reset_at_ms === 'number' && Number.isFinite(win.reset_at_ms) && win.reset_at_ms > 0) {
    return win.reset_at_ms;
  }
  if (
    typeof win.reset_after_seconds === 'number' &&
    Number.isFinite(win.reset_after_seconds) &&
    win.reset_after_seconds > 0
  ) {
    return snapshotTimestampMs + win.reset_after_seconds * 1000;
  }
  return null;
};

export const extractRemainingFromHeaderSnapshot = (
  snap: QuotaHeaderTelemetryLike
): { remaining7d: number | null; resetsAtMs: number | null; remaining5h: number | null; planType: string | null } => {
  const quota = snap.response_metadata?.quota;
  const primary = isValidQuotaWindow(quota?.primary) ? quota.primary : undefined;
  const secondary = isValidQuotaWindow(quota?.secondary) ? quota.secondary : undefined;
  const validWindows = [primary, secondary].filter(
    (w): w is RawQuotaWindowLike & { used_percent: number } => Boolean(w)
  );

  // Pick weekly (7d) window by actual duration/summary_window_source rather than blindly assuming secondary.
  let weeklyWindow: (RawQuotaWindowLike & { used_percent: number }) | undefined;
  const summaryKind = (quota?.summary_window_kind ?? '').toLowerCase();
  const summarySource = (quota?.summary_window_source ?? '').toLowerCase();
  if (summaryKind === 'weekly') {
    if (summarySource === 'primary' && primary) weeklyWindow = primary;
    else if (summarySource === 'secondary' && secondary) weeklyWindow = secondary;
  }
  if (!weeklyWindow) {
    weeklyWindow = validWindows.find((w) => (w.window_minutes ?? 0) >= 5 * 1440);
  }
  if (!weeklyWindow && secondary && (secondary.window_minutes ?? 0) > 360) {
    weeklyWindow = secondary;
  }

  let used7d: number | null = null;
  let resetsAtMs: number | null = null;

  if (weeklyWindow) {
    used7d = weeklyWindow.used_percent;
    resetsAtMs = resolveWindowResetMs(weeklyWindow, snap.timestamp_ms);
  } else if (
    typeof snap.header_quota_used_percent === 'number' &&
    Number.isFinite(snap.header_quota_used_percent)
  ) {
    used7d = snap.header_quota_used_percent;
    resetsAtMs =
      typeof snap.header_quota_recover_at_ms === 'number' &&
      Number.isFinite(snap.header_quota_recover_at_ms) &&
      snap.header_quota_recover_at_ms > 0
        ? snap.header_quota_recover_at_ms
        : typeof quota?.recover_at_ms === 'number' && quota.recover_at_ms > 0
          ? quota.recover_at_ms
          : null;
  } else if (typeof quota?.used_percent === 'number' && Number.isFinite(quota.used_percent)) {
    used7d = quota.used_percent;
    resetsAtMs =
      typeof quota.recover_at_ms === 'number' && quota.recover_at_ms > 0
        ? quota.recover_at_ms
        : null;
  }

  if (resetsAtMs === null) {
    if (typeof snap.header_quota_recover_at_ms === 'number' && snap.header_quota_recover_at_ms > 0) {
      resetsAtMs = snap.header_quota_recover_at_ms;
    } else if (typeof quota?.recover_at_ms === 'number' && quota.recover_at_ms > 0) {
      resetsAtMs = quota.recover_at_ms;
    }
  }

  // Only treat a window with duration <= 6h (360 min) as 5h window — never misclassify a 10080-min weekly window.
  const fiveHourWindow = validWindows.find(
    (w) =>
      w !== weeklyWindow &&
      typeof w.window_minutes === 'number' &&
      w.window_minutes > 0 &&
      w.window_minutes <= 360
  );

  const remaining5h = fiveHourWindow ? clampPercent(100 - fiveHourWindow.used_percent) : null;

  return {
    remaining7d: used7d === null ? null : clampPercent(100 - used7d),
    resetsAtMs,
    remaining5h,
    planType: snap.header_quota_plan_type || quota?.plan_type || null,
  };
};

export const formatAccountErrorSummary = (raw?: string | null): string | null => {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  if (text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const status = readNumber(parsed, ['status', 'status_code']);
        const inner = isRecord(parsed.error) ? parsed.error : parsed;
        const errType = readString(inner, ['type', 'code']);
        const errMsg = readString(inner, ['message']);
        if (errType === 'usage_limit_reached' || errMsg.toLowerCase().includes('usage limit')) {
          return status ? `Weekly limit reached (${status})` : 'Weekly limit reached';
        }
        if (errType) {
          return status ? `${errType} (${status})` : errType;
        }
        if (errMsg) {
          return errMsg.length > 48 ? `${errMsg.slice(0, 48)}…` : errMsg;
        }
      }
    } catch {
      // Fall through to plain text truncation.
    }
  }

  return text.length > 48 ? `${text.slice(0, 48)}…` : text;
};

const extractFallbackQuotaFromAuthFile = (
  record: Record<string, unknown>
): { remaining7d: number | null; resetsAtMs: number | null; planType: string | null } => {
  let remaining7d: number | null = null;
  let resetsAtMs: number | null = null;
  let planType: string | null = null;

  // 1) Inspect model_quotas signals (e.g. X-Codex-Primary-Used-Percent, X-Codex-Primary-Window-Minutes).
  const modelQuotas = isRecord(record.model_quotas) ? record.model_quotas : undefined;
  if (modelQuotas) {
    let latestObservedMs = -1;
    for (const entry of Object.values(modelQuotas)) {
      if (!isRecord(entry) || !isRecord(entry.signals)) continue;
      const obsStr = readString(entry, ['observed_at']);
      const obsMs = obsStr ? Date.parse(obsStr) : 0;
      if (obsMs < latestObservedMs) continue;
      const signals = entry.signals;
      const primWin = readNumber(signals, ['X-Codex-Primary-Window-Minutes']) ?? 0;
      const secWin = readNumber(signals, ['X-Codex-Secondary-Window-Minutes']) ?? 0;
      const primUsed = readNumber(signals, ['X-Codex-Primary-Used-Percent']);
      const secUsed = readNumber(signals, ['X-Codex-Secondary-Used-Percent']);
      const primResetSec = readNumber(signals, ['X-Codex-Primary-Reset-At']);
      const secResetSec = readNumber(signals, ['X-Codex-Secondary-Reset-At']);
      const plan = readString(signals, ['X-Codex-Plan-Type']);
      if (plan) planType = plan;

      if (primWin >= 5 * 1440 && primUsed !== null) {
        remaining7d = clampPercent(100 - primUsed);
        if (primResetSec && primResetSec > 0) resetsAtMs = primResetSec * 1000;
        latestObservedMs = obsMs;
      } else if (secWin >= 5 * 1440 && secUsed !== null) {
        remaining7d = clampPercent(100 - secUsed);
        if (secResetSec && secResetSec > 0) resetsAtMs = secResetSec * 1000;
        latestObservedMs = obsMs;
      }
    }
  }

  // 2) Inspect cooldowns array for credential_quota retry_at.
  if (Array.isArray(record.cooldowns)) {
    for (const cd of record.cooldowns) {
      if (!isRecord(cd)) continue;
      const reason = readString(cd, ['reason']).toLowerCase();
      if (reason.includes('quota')) {
        if (remaining7d === null) remaining7d = 0;
        const retryAt = readString(cd, ['retry_at']);
        const parsedRetry = retryAt ? Date.parse(retryAt) : Number.NaN;
        if (Number.isFinite(parsedRetry) && parsedRetry > 0 && resetsAtMs === null) {
          resetsAtMs = parsedRetry;
        }
      }
    }
  }

  // 3) Inspect JSON status_message for usage_limit_reached + resets_at.
  const statusMsg = readString(record, ['statusMessage', 'status_message', 'error']);
  if (statusMsg.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(statusMsg);
      if (isRecord(parsed)) {
        const inner = isRecord(parsed.error) ? parsed.error : parsed;
        const errType = readString(inner, ['type', 'code']);
        const plan = readString(inner, ['plan_type']);
        const resetsAtSec = readNumber(inner, ['resets_at']);
        if (plan && !planType) planType = plan;
        if (errType === 'usage_limit_reached' && remaining7d === null) {
          remaining7d = 0;
        }
        if (resetsAtSec && resetsAtSec > 0 && resetsAtMs === null) {
          resetsAtMs = resetsAtSec > 1e12 ? resetsAtSec : resetsAtSec * 1000;
        }
      }
    } catch {
      // Ignore non-JSON status messages.
    }
  }

  return { remaining7d, resetsAtMs, planType };
};

const matchKeyTokens = (value?: string | null): string[] => {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return [];
  const tokens = [text];
  if (text.startsWith('m:')) tokens.push(text.slice(2));
  if (text.endsWith('.json')) tokens.push(text.slice(0, -5));
  return tokens;
};

const computeWindowedBurnRate = (
  historyPoints: ObservedQuotaPoint[],
  timelinePoints: MonitoringAnalyticsCredentialTimelinePoint[],
  remaining7d: number,
  used7d: number,
  cycleStartMs: number | null,
  nowMs: number,
  windowHours: BurnWindowHours
): number => {
  const cutoffMs = nowMs - windowHours * HOUR_MS;
  const sortedAll = [...historyPoints].sort((a, b) => a.timestampMs - b.timestampMs);

  // Include points inside [cutoffMs, nowMs], plus an interpolated anchor at cutoffMs if an earlier sample exists.
  const recentObserved = sortedAll.filter((p) => p.timestampMs >= cutoffMs && p.timestampMs <= nowMs);
  const beforeCutoff = sortedAll.filter((p) => p.timestampMs < cutoffMs);
  const lastBefore = beforeCutoff[beforeCutoff.length - 1];

  const windowSeries: ObservedQuotaPoint[] = [...recentObserved];
  if (lastBefore && recentObserved.length > 0 && nowMs - lastBefore.timestampMs <= 36 * HOUR_MS) {
    const firstIn = recentObserved[0]!;
    const span = firstIn.timestampMs - lastBefore.timestampMs;
    if (span > 0 && firstIn.remainingPercent <= lastBefore.remainingPercent + 20) {
      const frac = (cutoffMs - lastBefore.timestampMs) / span;
      const interp = clampPercent(
        lastBefore.remainingPercent + frac * (firstIn.remainingPercent - lastBefore.remainingPercent)
      );
      windowSeries.unshift({ timestampMs: cutoffMs, remainingPercent: interp });
    }
  }

  // Direct observed quota drop within the selected window (skipping upward reset jumps).
  if (windowSeries.length >= 2) {
    let totalDrop = 0;
    for (let i = 1; i < windowSeries.length; i += 1) {
      const prev = windowSeries[i - 1]!;
      const curr = windowSeries[i]!;
      if (curr.timestampMs <= prev.timestampMs) continue;
      const drop = prev.remainingPercent - curr.remainingPercent;
      if (drop > 0) {
        totalDrop += drop;
      }
    }

    // Divide drop by effective elapsed hours within the window (bounded by account cycle start if newer than cutoffMs).
    const effectiveStartMs = Math.max(
      cutoffMs,
      cycleStartMs && cycleStartMs > cutoffMs && cycleStartMs < nowMs
        ? cycleStartMs
        : windowSeries[0]!.timestampMs
    );
    const effectiveHours = Math.max(1, (nowMs - effectiveStartMs) / HOUR_MS);
    return Math.max(0, totalDrop / effectiveHours);
  }

  // Already exhausted account with no active depletion in the window is not currently burning.
  if (remaining7d <= 0) {
    return 0;
  }

  // Fallback when fewer than 2 observed points exist in the window: cycle-average burn scaled by recent token activity.
  const cycleElapsedHours =
    cycleStartMs && cycleStartMs < nowMs
      ? Math.max(1, (nowMs - cycleStartMs) / HOUR_MS)
      : Math.max(1, 24);
  const cycleAvgRate = used7d > 0 ? used7d / cycleElapsedHours : 0;

  if (timelinePoints.length > 0 && cycleAvgRate > 0) {
    const recentTokens = timelinePoints
      .filter((pt) => pt.bucket_ms >= cutoffMs && pt.bucket_ms <= nowMs)
      .reduce((sum, pt) => sum + (pt.tokens || pt.total_tokens || 0), 0);
    const recentRateTokensPerHr = recentTokens / windowHours;

    const total24hCutoff = nowMs - DAY_MS;
    const last24hTokens = timelinePoints
      .filter((pt) => pt.bucket_ms >= total24hCutoff && pt.bucket_ms <= nowMs)
      .reduce((sum, pt) => sum + (pt.tokens || pt.total_tokens || 0), 0);
    const avg24hTokensPerHr = last24hTokens / 24;

    if (avg24hTokensPerHr > 0 && recentRateTokensPerHr >= 0) {
      const ratio = Math.max(0.15, Math.min(4.0, recentRateTokensPerHr / avg24hTokensPerHr));
      return cycleAvgRate * ratio;
    }
  }

  return cycleAvgRate;
};

const downsampleObservedHistory = (points: ObservedQuotaPoint[]): ObservedQuotaPoint[] => {
  if (points.length <= 2) return points;
  const sorted = [...points].sort((a, b) => a.timestampMs - b.timestampMs);
  const deduped: ObservedQuotaPoint[] = [];
  for (const pt of sorted) {
    const last = deduped[deduped.length - 1];
    if (last && Math.abs(pt.timestampMs - last.timestampMs) < 1000) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }

  const compact: ObservedQuotaPoint[] = [deduped[0]!];
  for (let i = 1; i < deduped.length - 1; i += 1) {
    const prev = compact[compact.length - 1]!;
    const curr = deduped[i]!;
    const next = deduped[i + 1]!;
    const changed =
      Math.abs(curr.remainingPercent - prev.remainingPercent) >= 0.5 ||
      Math.abs(next.remainingPercent - curr.remainingPercent) >= 0.5;
    const longFlatGap = curr.timestampMs - prev.timestampMs >= 4 * HOUR_MS;
    if (changed || longFlatGap) {
      compact.push(curr);
    }
  }
  compact.push(deduped[deduped.length - 1]!);
  return compact;
};

interface RawAccountSeed {
  id: string;
  alias: string;
  maskedLabel: string;
  provider: ForecastProviderKey;
  originNode: string;
  transport: ForecastAccount['transport'];
  websockets: boolean;
  priority: number;
  weight: number;
  disabled: boolean;
  authIndex: string;
  matchTokens: Set<string>;
  quotaTarget: AccountQuotaSnapshotQueryAccount;
  lastErrorSummary: string | null;
  fallbackRemaining7d: number | null;
  fallbackResetsAtMs: number | null;
  fallbackPlanType: string | null;
}

const buildSeedFromAuthFile = (file: AuthFileItem): RawAccountSeed => {
  const record = file as Record<string, unknown>;
  const provider = normalizeProviderKey(
    readString(record, ['provider', 'type', 'account_type'])
  );
  const email = readString(record, ['email', 'account', 'label', 'id']);
  const alias = email || file.name;
  const authIndex =
    file.authIndex !== undefined && file.authIndex !== null
      ? String(file.authIndex).trim()
      : readString(record, ['auth_index', 'auth-index']);

  const websockets = readBoolean(record, ['websockets', 'ws']) ?? false;
  const priority = readNumber(record, ['priority']) ?? 0;
  const weight = readNumber(record, ['weight']) ?? 1;
  const baseUrl = readString(record, ['base_url', 'baseUrl', 'base-url']);
  const originNode = baseUrl ? inferRelayOriginNode(baseUrl) : 'Titan local · OAuth';

  const tokens = new Set<string>([
    ...matchKeyTokens(file.name),
    ...matchKeyTokens(authIndex),
    ...matchKeyTokens(email),
    ...matchKeyTokens(readString(record, ['account_id', 'accountId'])),
  ]);

  const id = `oauth:${file.name}:${authIndex || '0'}`;
  const statusMsg = readString(record, ['statusMessage', 'status_message', 'error']);
  const fallbackQuota = extractFallbackQuotaFromAuthFile(record);

  return {
    id,
    alias,
    maskedLabel: maskAccountLabel(alias),
    provider,
    originNode,
    transport: 'oauth',
    websockets,
    priority,
    weight,
    disabled: file.disabled === true,
    authIndex,
    matchTokens: tokens,
    quotaTarget: {
      row_key: id,
      provider,
      account: {
        auth_file_snapshot: file.name,
        ...(authIndex ? { auth_index: authIndex } : {}),
        ...(email ? { account_snapshot: email } : {}),
      },
    },
    lastErrorSummary: formatAccountErrorSummary(statusMsg),
    fallbackRemaining7d: fallbackQuota.remaining7d,
    fallbackResetsAtMs: fallbackQuota.resetsAtMs,
    fallbackPlanType: fallbackQuota.planType,
  };
};

const buildSeedFromProviderKey = (
  provider: ForecastProviderKey,
  cfg: ProviderKeyConfig,
  index: number
): RawAccountSeed => {
  const authIndex = String(cfg.authIndex ?? '').trim();
  const baseUrl = (cfg.baseUrl ?? '').trim();
  const prefix = (cfg.prefix ?? '').trim();
  const keyTail = maskApiKeyTail(cfg.apiKey);
  const isRelay = Boolean(baseUrl);
  const isKidRelay = baseUrl.includes('127.0.0.1:8316') || baseUrl.includes('localhost:8316');

  let alias: string;
  let maskedLabel: string;
  if (isKidRelay) {
    alias = prefix ? `${prefix} · kiddeair-2 (:8316)` : `${provider}-kid · kiddeair-2 (:8316)`;
    maskedLabel = prefix ? `${prefix} (:8316)` : `${provider}-kid (:8316)`;
  } else if (prefix) {
    alias = `${prefix} (${keyTail})`;
    maskedLabel = prefix;
  } else if (isRelay) {
    const originShort = inferRelayOriginNode(baseUrl);
    alias = `${provider} ${originShort}`;
    maskedLabel = `${provider} ${originShort}`;
  } else {
    alias = `${provider}-key-${index + 1} (${keyTail})`;
    maskedLabel = `${provider}-key-${index + 1}`;
  }

  const originNode = inferRelayOriginNode(baseUrl, prefix);
  const id = `apikey:${provider}:${authIndex || cfg.apiKey || index}`;

  const tokens = new Set<string>([
    ...matchKeyTokens(authIndex),
    ...matchKeyTokens(cfg.apiKey),
    ...matchKeyTokens(prefix),
    ...(cfg.apiKey ? matchKeyTokens(`m:${cfg.apiKey}`) : []),
    ...(cfg.apiKey && cfg.apiKey.length >= 4 ? [cfg.apiKey.slice(-4).toLowerCase()] : []),
  ]);

  return {
    id,
    alias,
    maskedLabel,
    provider,
    originNode,
    transport: isRelay ? 'api-key-relay' : 'api-key',
    websockets: cfg.websockets === true,
    priority: cfg.priority ?? 0,
    weight: cfg.weight ?? 1,
    disabled: false,
    authIndex,
    matchTokens: tokens,
    quotaTarget: {
      row_key: id,
      provider,
      account: {
        ...(authIndex ? { auth_index: authIndex } : {}),
        ...(prefix ? { auth_label_snapshot: prefix } : {}),
        ...(cfg.apiKey ? { source: cfg.apiKey } : {}),
      },
    },
    lastErrorSummary: null,
    fallbackRemaining7d: null,
    fallbackResetsAtMs: null,
    fallbackPlanType: null,
  };
};

const matchesSeedTokens = (
  seed: RawAccountSeed,
  candidates: Array<string | undefined | null>
): boolean => {
  for (const cand of candidates) {
    const raw = String(cand ?? '').trim().toLowerCase();
    if (!raw) continue;
    if (seed.matchTokens.has(raw)) return true;
    if (raw.startsWith('m:') && seed.matchTokens.has(raw.slice(2))) return true;
    // Match masked `m:cpa-...AFTE` suffix against API-key tail (4+ chars).
    if (seed.transport !== 'oauth' && raw.length >= 4) {
      const tail4 = raw.slice(-4);
      if (seed.matchTokens.has(tail4) && (raw.includes('cpa-') || raw.startsWith('m:'))) {
        return true;
      }
    }
  }
  return false;
};

export async function loadLiveQuotaDataset(params: {
  managerServiceBase: string;
  managementKey: string | undefined;
  requestMonitoringAvailable: boolean;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<LiveQuotaDataset> {
  const {
    managerServiceBase,
    managementKey,
    requestMonitoringAvailable,
    forceRefresh = false,
  } = params;
  const cacheKey = normalizeCacheKey(managerServiceBase, requestMonitoringAvailable);

  if (cacheState.cacheKey !== cacheKey) {
    cacheState.cacheKey = cacheKey;
    cacheState.dataset = hydrateFromSessionStorage(cacheKey);
    cacheState.fetchedAtMs = 0;
    cacheState.historyEvents = [];
    cacheState.fullHistoryFetchedAtMs = 0;
    cacheState.inFlight = null;
  }

  if (
    !forceRefresh &&
    cacheState.dataset &&
    cacheState.fetchedAtMs > 0 &&
    Date.now() - cacheState.fetchedAtMs < CACHE_FRESH_MS
  ) {
    return cacheState.dataset;
  }

  if (!forceRefresh && cacheState.inFlight) {
    return cacheState.inFlight;
  }

  const runFetch = async (): Promise<LiveQuotaDataset> => {
    const nowMs = Date.now();
    const warnings: string[] = [];

    // Reuse already-loaded Config from Zustand store on non-forced loads to eliminate 5 redundant HTTP round-trips.
    const existingConfig = !forceRefresh ? useConfigStore.getState().config : null;
    const hasEmbeddedKeys =
      existingConfig !== null &&
      Array.isArray(existingConfig.codexApiKeys) &&
      Array.isArray(existingConfig.claudeApiKeys);

    const [authFilesResult, configResult, codexKeysResult, claudeKeysResult, geminiKeysResult, xaiKeysResult] =
      await Promise.allSettled([
        authFilesApi.list(),
        existingConfig ? Promise.resolve(existingConfig) : useConfigStore.getState().fetchConfig(undefined, forceRefresh).catch(() => configApi.getConfig()),
        hasEmbeddedKeys ? Promise.resolve(existingConfig.codexApiKeys ?? []) : providersApi.getCodexConfigs(),
        hasEmbeddedKeys ? Promise.resolve(existingConfig.claudeApiKeys ?? []) : providersApi.getClaudeConfigs(),
        hasEmbeddedKeys ? Promise.resolve(existingConfig.geminiApiKeys ?? []) : providersApi.getGeminiKeys(),
        hasEmbeddedKeys ? Promise.resolve(existingConfig.xaiApiKeys ?? []) : providersApi.getXAIConfigs(),
      ]);

    const authFiles: AuthFileItem[] =
      authFilesResult.status === 'fulfilled' && Array.isArray(authFilesResult.value?.files)
        ? authFilesResult.value.files
        : [];
    if (authFilesResult.status === 'rejected') {
      warnings.push('Auth files unavailable');
    }

    const config: Config | null = configResult.status === 'fulfilled' ? configResult.value : null;
    if (configResult.status === 'rejected') {
      warnings.push('Config unavailable');
    }

    const codexKeys: ProviderKeyConfig[] =
      codexKeysResult.status === 'fulfilled'
        ? codexKeysResult.value
        : (config?.codexApiKeys ?? []);
    const claudeKeys: ProviderKeyConfig[] =
      claudeKeysResult.status === 'fulfilled'
        ? claudeKeysResult.value
        : (config?.claudeApiKeys ?? []);
    const geminiKeys: ProviderKeyConfig[] =
      geminiKeysResult.status === 'fulfilled'
        ? (geminiKeysResult.value as ProviderKeyConfig[])
        : ((config?.geminiApiKeys as ProviderKeyConfig[] | undefined) ?? []);
    const xaiKeys: ProviderKeyConfig[] =
      xaiKeysResult.status === 'fulfilled'
        ? xaiKeysResult.value
        : (config?.xaiApiKeys ?? []);

    const routingBase = extractRoutingMetaFromConfig(config);

    const seeds: RawAccountSeed[] = [
      ...authFiles.map(buildSeedFromAuthFile),
      ...codexKeys.map((cfg, idx) => buildSeedFromProviderKey('codex', cfg, idx)),
      ...claudeKeys.map((cfg, idx) => buildSeedFromProviderKey('claude', cfg, idx)),
      ...geminiKeys.map((cfg, idx) => buildSeedFromProviderKey('gemini', cfg, idx)),
      ...xaiKeys.map((cfg, idx) => buildSeedFromProviderKey('xai', cfg, idx)),
    ];

    // Query CPAMP Usage Service endpoints when available.
    let quotaSnapshotMap = new Map<string, AccountQuotaSnapshotWindow[]>();
    let headerSnapshots: UsageHeaderSnapshot[] = [];
    let historicalQuotaEvents: QuotaHeaderTelemetryLike[] = [];
    let credentialStats: MonitoringAnalyticsCredentialStatRow[] = [];
    let accountStats: MonitoringAnalyticsAccountStatRow[] = [];
    let credentialTimeline: MonitoringAnalyticsCredentialTimelinePoint[] = [];

    if (managerServiceBase && requestMonitoringAvailable) {
      // Only fetch all 14 half-day slices once per 15 min; incremental refreshes fetch only the newest 12h slice (14x faster).
      const needFullHistory =
        cacheState.historyEvents.length === 0 ||
        nowMs - cacheState.fullHistoryFetchedAtMs > FULL_HISTORY_TTL_MS;
      const sliceCount = needFullHistory ? 14 : 1;
      const sliceStepMs = 12 * HOUR_MS;
      const historySlicePromises = Array.from({ length: sliceCount }, (_, idx) => {
        const toMs = nowMs - idx * sliceStepMs;
        const fromMs = toMs - sliceStepMs;
        return monitoringAnalyticsApi.getAnalytics(
          managerServiceBase,
          managementKey,
          {
            from_ms: fromMs,
            to_ms: toMs,
            now_ms: nowMs,
            include: {
              events_page: { limit: 40 },
            },
          }
        );
      });

      const [snapshotsRes, headersRes, analyticsRes, historySlicesRes] = await Promise.all([
        Promise.allSettled([
          seeds.length > 0
            ? accountQuotaSnapshotApi.query(
                managerServiceBase,
                managementKey,
                seeds.map((s) => s.quotaTarget),
                { nowMs }
              )
            : Promise.resolve({ generated_at_ms: nowMs, items: [] }),
        ]).then((r) => r[0]!),
        Promise.allSettled([
          monitoringAnalyticsApi.getHeaderSnapshots(
            managerServiceBase,
            managementKey,
            { days: 14, limit: 1000 }
          ),
        ]).then((r) => r[0]!),
        Promise.allSettled([
          monitoringAnalyticsApi.getAnalytics(
            managerServiceBase,
            managementKey,
            {
              from_ms: nowMs - WEEK_MS,
              to_ms: nowMs,
              now_ms: nowMs,
              include: {
                account_stats: true,
                credential_stats: true,
                credential_timeline: true,
                granularity: 'hour',
              },
            }
          ),
        ]).then((r) => r[0]!),
        Promise.allSettled(historySlicePromises),
      ]);

      if (snapshotsRes.status === 'fulfilled') {
        quotaSnapshotMap = new Map(
          (snapshotsRes.value.items ?? []).map((item) => [item.row_key, item.windows ?? []])
        );
      } else {
        warnings.push('Quota snapshots endpoint unavailable');
      }

      if (headersRes.status === 'fulfilled') {
        headerSnapshots = headersRes.value.items ?? [];
      } else {
        warnings.push('Header snapshots endpoint unavailable');
      }

      if (analyticsRes.status === 'fulfilled') {
        credentialStats = analyticsRes.value.credential_stats ?? [];
        accountStats = analyticsRes.value.account_stats ?? [];
        credentialTimeline = analyticsRes.value.credential_timeline ?? [];
      } else {
        warnings.push('Monitoring analytics endpoint unavailable');
      }

      const freshEvents: QuotaHeaderTelemetryLike[] = [];
      for (const slice of historySlicesRes) {
        if (slice.status !== 'fulfilled') continue;
        const items = slice.value.events?.items ?? [];
        for (const item of items) {
          if (
            typeof item.header_quota_used_percent === 'number' ||
            item.response_metadata?.quota
          ) {
            freshEvents.push(item as QuotaHeaderTelemetryLike);
          }
        }
      }

      const cutoff7d = nowMs - WEEK_MS - HOUR_MS;
      if (needFullHistory) {
        cacheState.historyEvents = freshEvents;
        cacheState.fullHistoryFetchedAtMs = nowMs;
      } else {
        const merged = [
          ...cacheState.historyEvents.filter((ev) => ev.timestamp_ms >= cutoff7d),
          ...freshEvents,
        ];
        cacheState.historyEvents = merged;
      }
      historicalQuotaEvents = cacheState.historyEvents;
    }

  // Synthesize seeds for any active relay/credential discovered only in monitoring header snapshots
  // (e.g. `m:cpa-...AFTE` when `/codex-api-key` wasn't returned or matched).
  const matchedHeaderIds = new Set<string>();
  for (const snap of headerSnapshots) {
    const matched = seeds.some((seed) =>
      matchesSeedTokens(seed, [
        snap.auth_index,
        snap.auth_file_snapshot,
        snap.account_snapshot,
        snap.auth_label_snapshot,
        snap.source,
      ])
    );
    if (matched) continue;

    const syntheticKey =
      snap.auth_index || snap.account_snapshot || snap.auth_label_snapshot || snap.source || '';
    if (!syntheticKey || matchedHeaderIds.has(syntheticKey)) continue;
    matchedHeaderIds.add(syntheticKey);

    const provider = normalizeProviderKey(snap.auth_provider_snapshot || snap.model);
    const label = snap.auth_label_snapshot || snap.account_snapshot || snap.source || syntheticKey;
    const isRelay = label.startsWith('m:') || label.includes('cpa-') || !snap.auth_file_snapshot;

    seeds.push({
      id: `mon:${syntheticKey}`,
      alias: label,
      maskedLabel: maskAccountLabel(label),
      provider,
      originNode: isRelay ? 'relay · header telemetry' : 'Titan local',
      transport: isRelay ? 'api-key-relay' : 'oauth',
      websockets: false,
      priority: 0,
      weight: 1,
      disabled: false,
      authIndex: snap.auth_index ?? '',
      matchTokens: new Set<string>([
        ...matchKeyTokens(snap.auth_index),
        ...matchKeyTokens(snap.auth_file_snapshot),
        ...matchKeyTokens(snap.account_snapshot),
        ...matchKeyTokens(snap.auth_label_snapshot),
        ...matchKeyTokens(snap.source),
      ]),
      quotaTarget: {
        row_key: `mon:${syntheticKey}`,
        provider,
        account: {
          ...(snap.auth_index ? { auth_index: snap.auth_index } : {}),
          ...(snap.account_snapshot ? { account_snapshot: snap.account_snapshot } : {}),
        },
      },
      lastErrorSummary: formatAccountErrorSummary(snap.header_error_code || snap.header_error_kind),
      fallbackRemaining7d: null,
      fallbackResetsAtMs: null,
      fallbackPlanType: null,
    });
  }

  const allTelemetrySnaps: QuotaHeaderTelemetryLike[] = [
    ...historicalQuotaEvents,
    ...headerSnapshots,
  ];

  // Normalize each seed into a ForecastAccount.
  const accounts: ForecastAccount[] = seeds.map((seed) => {
    const snapshotWindows = quotaSnapshotMap.get(seed.id) ?? [];
    const weeklyWin = pickWeeklySnapshotWindow(snapshotWindows);
    const fiveHourWin = pickFiveHourSnapshotWindow(snapshotWindows);

    const matchingHeaders = allTelemetrySnaps
      .filter((snap) =>
        matchesSeedTokens(seed, [
          snap.auth_index,
          snap.auth_file_snapshot,
          snap.account_snapshot,
          snap.auth_label_snapshot,
          snap.source,
        ])
      )
      .sort((a, b) => a.timestamp_ms - b.timestamp_ms);

    const rawHistoryPoints: ObservedQuotaPoint[] = [];
    let latestHeaderInfo: ReturnType<typeof extractRemainingFromHeaderSnapshot> | null = null;
    let latestHeaderError: string | null = null;

    for (const snap of matchingHeaders) {
      const parsed = extractRemainingFromHeaderSnapshot(snap);
      if (parsed.remaining7d !== null) {
        rawHistoryPoints.push({
          timestampMs: snap.timestamp_ms,
          remainingPercent: parsed.remaining7d,
        });
        latestHeaderInfo = parsed;
      }
      if (snap.header_error_code || snap.header_error_kind) {
        latestHeaderError = formatAccountErrorSummary(
          [snap.header_error_kind, snap.header_error_code].filter(Boolean).join(': ')
        );
      }
    }

    const historyPoints = downsampleObservedHistory(rawHistoryPoints);

    let remaining7d = 100;
    let used7d = 0;
    let hasResolvedRemaining = false;
    let resetsAtMs: number | null = null;
    let cycleStartMs: number | null = null;
    let remaining5h: number | null = null;
    let planType: string | null = null;

    if (weeklyWin) {
      if (typeof weeklyWin.remaining_percent === 'number') {
        remaining7d = clampPercent(weeklyWin.remaining_percent);
        used7d = clampPercent(100 - remaining7d);
        hasResolvedRemaining = true;
      } else if (typeof weeklyWin.used_percent === 'number') {
        used7d = clampPercent(weeklyWin.used_percent);
        remaining7d = clampPercent(100 - used7d);
        hasResolvedRemaining = true;
      }
      resetsAtMs = weeklyWin.cycle_end_ms ?? weeklyWin.current_cycle?.scheduled_end_ms ?? null;
      cycleStartMs = weeklyWin.cycle_start_ms ?? weeklyWin.current_cycle?.actual_start_ms ?? null;
      planType = weeklyWin.plan_type ?? null;
    }

    if (fiveHourWin) {
      if (typeof fiveHourWin.remaining_percent === 'number') {
        remaining5h = clampPercent(fiveHourWin.remaining_percent);
      } else if (typeof fiveHourWin.used_percent === 'number') {
        remaining5h = clampPercent(100 - fiveHourWin.used_percent);
      }
    }

    if (latestHeaderInfo) {
      if (!hasResolvedRemaining && latestHeaderInfo.remaining7d !== null) {
        remaining7d = latestHeaderInfo.remaining7d;
        used7d = clampPercent(100 - remaining7d);
        hasResolvedRemaining = true;
      }
      if (resetsAtMs === null && latestHeaderInfo.resetsAtMs !== null) {
        resetsAtMs = latestHeaderInfo.resetsAtMs;
      }
      if (remaining5h === null && latestHeaderInfo.remaining5h !== null) {
        remaining5h = latestHeaderInfo.remaining5h;
      }
      if (!planType && latestHeaderInfo.planType) {
        planType = latestHeaderInfo.planType;
      }
    }

    // Auth-file fallback (model_quotas / cooldowns / status_message) when neither snapshot nor header resolved.
    if (!hasResolvedRemaining && seed.fallbackRemaining7d !== null) {
      remaining7d = seed.fallbackRemaining7d;
      used7d = clampPercent(100 - remaining7d);
    }
    if (resetsAtMs === null && seed.fallbackResetsAtMs !== null) {
      resetsAtMs = seed.fallbackResetsAtMs;
    }
    if (!planType && seed.fallbackPlanType) {
      planType = seed.fallbackPlanType;
    }

    if (cycleStartMs === null && resetsAtMs !== null) {
      cycleStartMs = resetsAtMs - WEEK_MS;
    }

    const matchedCredStat = credentialStats.find((row) =>
      matchesSeedTokens(seed, [
        row.auth_index,
        row.auth_file_snapshot,
        row.account_snapshot,
        row.auth_label_snapshot,
        row.source,
      ])
    );

    const matchedAcctStat =
      !matchedCredStat
        ? accountStats.find((row) =>
            matchesSeedTokens(seed, [
              row.account_snapshot,
              row.auth_label_snapshot,
              ...(row.auth_indices ?? []),
              ...(row.sources ?? []),
            ])
          )
        : undefined;

    const matchedTimeline = credentialTimeline.filter((pt) =>
      matchesSeedTokens(seed, [
        pt.auth_index,
        pt.auth_file_snapshot,
        pt.account_snapshot,
        pt.auth_label_snapshot,
        pt.source,
      ])
    );

    const burn1h = computeWindowedBurnRate(historyPoints, matchedTimeline, remaining7d, used7d, cycleStartMs, nowMs, 1);
    const burn3h = computeWindowedBurnRate(historyPoints, matchedTimeline, remaining7d, used7d, cycleStartMs, nowMs, 3);
    const burn6h = computeWindowedBurnRate(historyPoints, matchedTimeline, remaining7d, used7d, cycleStartMs, nowMs, 6);
    const burn24h = computeWindowedBurnRate(historyPoints, matchedTimeline, remaining7d, used7d, cycleStartMs, nowMs, 24);

    return {
      id: seed.id,
      alias: seed.alias,
      maskedLabel: seed.maskedLabel,
      provider: seed.provider,
      originNode: seed.originNode,
      transport: seed.transport,
      websockets: seed.websockets,
      sessionAffinity: routingBase.sessionAffinity,
      priority: seed.priority,
      weight: seed.weight,
      disabled: seed.disabled,
      remaining7d,
      used7d,
      remaining5h,
      resetsAtMs,
      cycleStartMs,
      burnRatePerHour: burn24h,
      burnRatesByWindow: { 1: burn1h, 3: burn3h, 6: burn6h, 24: burn24h },
      totalCalls: matchedCredStat?.calls ?? matchedAcctStat?.calls ?? 0,
      totalTokens: matchedCredStat?.total_tokens ?? matchedAcctStat?.total_tokens ?? 0,
      estimatedCostUsd: matchedCredStat?.cost ?? matchedAcctStat?.cost ?? 0,
      lastErrorSummary: seed.lastErrorSummary ?? latestHeaderError,
      planType,
      historyPoints,
      historySource: historyPoints.length >= 2 ? 'observed' : 'derived',
    };
  });

    const websocketsEnabledCount = accounts.filter((a) => a.websockets).length;

    const dataset: LiveQuotaDataset = {
      accounts,
      routing: {
        ...routingBase,
        websocketsEnabledCount,
        totalAccountCount: accounts.length,
      },
      fetchedAtMs: nowMs,
      warnings,
    };

    cacheState.cacheKey = cacheKey;
    cacheState.dataset = dataset;
    cacheState.fetchedAtMs = nowMs;
    persistToSessionStorage(cacheKey, dataset);
    return dataset;
  };

  const promise = runFetch().finally(() => {
    if (cacheState.inFlight === promise) {
      cacheState.inFlight = null;
    }
  });

  cacheState.inFlight = promise;
  return promise;
}

export function prefetchLiveQuotaDataset(params: {
  managerServiceBase: string;
  managementKey: string | undefined;
  requestMonitoringAvailable: boolean;
}): void {
  if (isQuotaDatasetFresh(params.managerServiceBase, params.requestMonitoringAvailable)) {
    return;
  }
  void loadLiveQuotaDataset(params).catch(() => {
    // Best-effort background warm-up.
  });
}
