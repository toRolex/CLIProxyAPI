import type { TFunction } from 'i18next';
import {
  accountQuotaSnapshotApi,
  authFilesApi,
  configApi,
  monitoringAnalyticsApi,
  providersApi,
  type AccountQuotaSnapshotQueryAccount,
  type AccountQuotaSnapshotWindow,
  type MonitoringAnalyticsCredentialTimelinePoint,
  type UsageHeaderSnapshot,
  type WeeklyQuotaSeries,
} from '@/services/api';
import { useConfigStore, useQuotaStore } from '@/stores';
import type {
  AuthFileItem,
  ClaudeQuotaWindow,
  CodexQuotaWindow,
  Config,
  GeminiKeyConfig,
  ProviderKeyConfig,
} from '@/types';
import {
  buildQuotaCredentialIdentity,
  getCredentialScopedQuotaState,
  getQuotaCredentialStoreKey,
} from '@/utils/quota/credentialScope';
import { fetchClaudeQuota, fetchCodexQuotaSummary } from '@/utils/quota/providerRequests';
import {
  clampPercent,
  maskAccountLabel,
  planCapacityPercent,
  normalizeProviderKey,
  type BurnWindowHours,
  type ForecastAccount,
  type ForecastProviderKey,
  type ObservedQuotaPoint,
  type PriorityMutationTarget,
  type RoutingPolicy,
} from './forecastEngine';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const RELAY_FRESH_MS = 15 * 60_000;
const RESET_SKEW_MS = 60_000;
const RESET_REBOUND_MS = 30 * 60_000;
const CACHE_FRESH_MS = 60_000;
const SESSION_CACHE_KEY = 'cpamp:quota-forecast-cache:v8';

interface QuotaForecastCacheEntry {
  cacheKey: string;
  dataset: LiveQuotaDataset | null;
  fetchedAtMs: number;
  inFlight: Promise<LiveQuotaDataset> | null;
}

const cacheState: QuotaForecastCacheEntry = {
  cacheKey: '',
  dataset: null,
  fetchedAtMs: 0,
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
    if (!Number.isFinite(dataset.fetchedAtMs) || Date.now() - dataset.fetchedAtMs > CACHE_FRESH_MS || !Array.isArray(dataset.accounts) || !isRecord(dataset.routing)) return null;
    return dataset;
  } catch {
    return null;
  }
};

export const stripSensitiveFieldsForSessionCache = (
  dataset: LiveQuotaDataset
): LiveQuotaDataset => ({
  ...dataset,
  accounts: dataset.accounts.map(({ priorityTarget: _omitted, ...safeAccount }) => safeAccount),
});

const persistToSessionStorage = (cacheKey: string, dataset: LiveQuotaDataset): void => {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const safeDataset = stripSensitiveFieldsForSessionCache(dataset);
    window.sessionStorage.setItem(
      SESSION_CACHE_KEY,
      JSON.stringify({ cacheKey, dataset: safeDataset })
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
  cacheState.inFlight = null;
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      window.sessionStorage.removeItem(SESSION_CACHE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
};

export type SessionAffinityRebindMode = 'quota' | 'any' | 'never';

export interface LiveRoutingMeta {
  strategyLabel: string;
  routingPolicy: RoutingPolicy;
  sessionAffinity: boolean;
  sessionAffinityTtl: string;
  sessionAffinityRebindOn: SessionAffinityRebindMode;
  requestRetry: number;
  maxRetryCredentials: number;
  availableModels: string[];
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

const parseSessionAffinityRebindMode = (raw: string): SessionAffinityRebindMode => {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'quota') return 'quota';
  if (normalized === 'never') return 'never';
  return 'any';
};

const extractRoutingMetaFromConfig = (
  config: Config | null
): Omit<LiveRoutingMeta, 'websocketsEnabledCount' | 'totalAccountCount' | 'availableModels'> => {
  const raw = isRecord(config?.raw) ? config.raw : undefined;
  const routingObj = isRecord(raw?.routing) ? raw.routing : undefined;
  const retryObj = isRecord(routingObj?.retry) ? routingObj.retry : undefined;

  const strategyFromRaw =
    readString(routingObj, ['strategy', 'routing-strategy', 'routingStrategy']) ||
    readString(raw, ['routing-strategy', 'routingStrategy']) ||
    config?.routingStrategy ||
    'round-robin';

  const sessionAffinity =
    readBoolean(routingObj, ['session-affinity', 'sessionAffinity', 'session_affinity']) ??
    readBoolean(raw, ['session-affinity', 'sessionAffinity', 'session_affinity']) ??
    Boolean(isRecord(routingObj?.['session-affinity']) || isRecord(raw?.['session-affinity']));

  const sessionAffinityTtl =
    readString(routingObj, ['session-affinity-ttl', 'sessionAffinityTtl', 'session_affinity_ttl']) ||
    readString(raw, ['session-affinity-ttl', 'sessionAffinityTtl']) ||
    '1h';

  const rawRebind =
    readString(routingObj, [
      'session-affinity-rebind-on',
      'sessionAffinityRebindOn',
      'session_affinity_rebind_on',
    ]) ||
    readString(raw, ['session-affinity-rebind-on', 'sessionAffinityRebindOn']) ||
    'any';

  const rawRequestRetry =
    readNumber(retryObj, ['request-retry', 'requestRetry']) ??
    readNumber(raw, ['request-retry', 'requestRetry']) ??
    config?.requestRetry ??
    2;

  const rawMaxRetryCredentials =
    readNumber(retryObj, ['max-retry-credentials', 'maxRetryCredentials']) ??
    readNumber(raw, ['max-retry-credentials', 'maxRetryCredentials']) ??
    0;

  return {
    strategyLabel: strategyFromRaw,
    routingPolicy: parseRoutingPolicy(strategyFromRaw),
    sessionAffinity,
    sessionAffinityTtl,
    sessionAffinityRebindOn: parseSessionAffinityRebindMode(rawRebind),
    requestRetry: Math.max(0, Math.round(rawRequestRetry)),
    maxRetryCredentials: Math.max(0, Math.round(rawMaxRetryCredentials)),
  };
};

const inferRelayOriginNode = (baseUrl?: string, prefix?: string): string => {
  const trimmedUrl = (baseUrl ?? '').trim();
  const trimmedPrefix = (prefix ?? '').trim();

  if (trimmedUrl.includes('127.0.0.1:8316') || trimmedUrl.includes('localhost:8316')) {
    return 'API Key · 127.0.0.1:8316';
  }
  if (trimmedUrl) {
    try {
      const parsed = new URL(trimmedUrl);
      const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
      return `API Key · ${host}`;
    } catch {
      return `API Key · ${trimmedUrl}`;
    }
  }
  return trimmedPrefix ? `API Key · ${trimmedPrefix}` : 'API Key';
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

const isFiveHourSnapshotWindow = (w: AccountQuotaSnapshotWindow): boolean => {
  const dur = w.duration_seconds ?? 0;
  if (dur >= 5 * 86400) return false;
  const kind = `${w.window_kind} ${w.provider_window_id}`.toLowerCase();
  if (kind.includes('week') || kind.includes('7d')) return false;
  return kind.includes('5h') || kind.includes('five_hour') || (dur > 0 && dur <= 6 * 3600);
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

export function isCodexQuotaUnknown({
  observedAtMs, resetsAtMs, nowMs, requiresFreshPoll,
}: {
  observedAtMs: number | undefined;
  resetsAtMs: number | null;
  nowMs: number;
  requiresFreshPoll: boolean;
}): boolean {
  if (!observedAtMs || (resetsAtMs !== null && resetsAtMs <= nowMs)) return true;
  if (requiresFreshPoll) return nowMs - observedAtMs > RELAY_FRESH_MS;
  return resetsAtMs === null && nowMs - observedAtMs > DAY_MS;
}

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
    if (!point.resetMs || Math.abs(point.timestampMs - (point.resetMs - WEEK_MS)) > RESET_REBOUND_MS) return true;
    for (let j = i + 1; j < series.length; j++) {
      const next = series[j]!;
      if (next.timestampMs - point.timestampMs > RESET_REBOUND_MS) break;
      if (next.resetMs && Math.abs(next.resetMs - point.resetMs) <= RESET_SKEW_MS &&
          next.remainingPercent > point.remainingPercent) return false;
    }
    return true;
  });
}

// Interpolate only between readings in the same weekly cycle.
const balanceAtCutoff = (points: ObservedQuotaPoint[], cutoffMs: number) => {
  const index = points.findIndex(p => p.timestampMs >= cutoffMs);
  if (index < 0) return null;
  const first = points[index]!;
  if (index === 0 || first.timestampMs === cutoffMs) return first;
  const before = points[index - 1]!;
  const fraction = (cutoffMs - before.timestampMs) / (first.timestampMs - before.timestampMs);
  return {
    timestampMs: cutoffMs,
    remainingPercent: before.remainingPercent + fraction * (first.remainingPercent - before.remainingPercent),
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
  const points = cleanWeeklyHistory(historyPoints.filter(p =>
    p.timestampMs <= nowMs && (!p.resetMs || p.timestampMs < p.resetMs)
  ));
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
      if (!last || (point.resetMs && last.resetMs && point.resetMs > last.resetMs + RESET_SKEW_MS)) {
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
      const anchor = began !== null && began >= cutoffMs && began <= samples[0]!.timestampMs
        ? { timestampMs: began, remainingPercent: 100 }
        : balanceAtCutoff(samples, cutoffMs)!;
      spent += Math.max(0, anchor.remainingPercent - last.remainingPercent);
      from = Math.min(from, anchor.timestampMs);
    }
    return spent / Math.max(1, (nowMs - from) / HOUR_MS);
  }

  const current = points.filter(p => p.timestampMs >= (start ?? 0) && (!p.resetMs || p.resetMs > nowMs));
  current.push({ timestampMs: nowMs, remainingPercent: remaining7d });
  const anchor = balanceAtCutoff(current, cutoffMs)!;
  const elapsedHours = (nowMs - anchor.timestampMs) / HOUR_MS;
  return Math.max(0, anchor.remainingPercent - remaining7d) / Math.max(1, elapsedHours);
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

export interface LiveQuotaWindowSnapshot {
  remaining7d: number | null;
  resetsAtMs: number | null;
  remaining5h: number | null;
  planType: string | null;
  observedAtMs: number;
}

type StoreQuotaWindowLike = Pick<
  CodexQuotaWindow | ClaudeQuotaWindow,
  'id' | 'label' | 'labelKey' | 'usedPercent' | 'resetAtMs' | 'limitWindowSeconds'
>;

export const extractLiveQuotaFromStoreWindows = (
  windows: readonly StoreQuotaWindowLike[] | undefined,
  observedAtMs: number,
  planType?: string | null
): LiveQuotaWindowSnapshot | null => {
  if (!windows || windows.length === 0) return null;
  const valid = windows.filter(
    (w): w is StoreQuotaWindowLike & { usedPercent: number } =>
      typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)
  );
  if (valid.length === 0) return null;

  const isWeeklyWindow = (w: StoreQuotaWindowLike): boolean => {
    const dur = w.limitWindowSeconds ?? 0;
    if (dur >= 5 * 86400) return true;
    const tag = `${w.id} ${w.labelKey ?? ''} ${w.label}`.toLowerCase();
    return tag.includes('week') || tag.includes('7d') || tag.includes('secondary');
  };

  const isFiveHourWindow = (w: StoreQuotaWindowLike): boolean => {
    const dur = w.limitWindowSeconds ?? 0;
    if (dur >= 5 * 86400) return false;
    const tag = `${w.id} ${w.labelKey ?? ''} ${w.label}`.toLowerCase();
    if (tag.includes('week') || tag.includes('7d')) return false;
    return (dur > 0 && dur <= 6 * 3600) || tag.includes('5h') || tag.includes('five_hour');
  };

  const weekly =
    valid.find(isWeeklyWindow) ??
    [...valid].sort((a, b) => (b.limitWindowSeconds ?? 0) - (a.limitWindowSeconds ?? 0))[0];

  const fiveHour = valid.find((w) => w !== weekly && isFiveHourWindow(w));

  return {
    remaining7d: weekly ? clampPercent(100 - weekly.usedPercent) : null,
    resetsAtMs:
      typeof weekly?.resetAtMs === 'number' && Number.isFinite(weekly.resetAtMs) && weekly.resetAtMs > 0
        ? weekly.resetAtMs
        : null,
    remaining5h: fiveHour ? clampPercent(100 - fiveHour.usedPercent) : null,
    planType: planType ?? null,
    observedAtMs,
  };
};

export interface QuotaResolutionInput {
  snapshot?: {
    remaining7d: number | null;
    resetsAtMs: number | null;
    cycleStartMs: number | null;
    remaining5h: number | null;
    planType: string | null;
    observedAtMs: number;
    stale?: boolean;
  } | null;
  header?: {
    remaining7d: number | null;
    resetsAtMs: number | null;
    remaining5h: number | null;
    planType: string | null;
    observedAtMs: number;
  } | null;
  fallback?: {
    remaining7d: number | null;
    resetsAtMs: number | null;
    planType: string | null;
  } | null;
  live?: LiveQuotaWindowSnapshot | null;
}

export interface QuotaResolutionResult {
  remaining7d: number;
  used7d: number;
  resetsAtMs: number | null;
  cycleStartMs: number | null;
  remaining5h: number | null;
  planType: string | null;
  usedLiveOverride: boolean;
}

export const resolveEffectiveQuotaState = (input: QuotaResolutionInput): QuotaResolutionResult => {
  const { snapshot, header, fallback, live } = input;

  let remaining7d = 100;
  let used7d = 0;
  let hasResolvedRemaining = false;
  let resetsAtMs: number | null = null;
  let cycleStartMs: number | null = null;
  let remaining5h: number | null = null;
  let planType: string | null = null;
  let passiveObservedAtMs = 0;

  if (snapshot) {
    if (snapshot.remaining7d !== null) {
      remaining7d = clampPercent(snapshot.remaining7d);
      used7d = clampPercent(100 - remaining7d);
      hasResolvedRemaining = true;
      passiveObservedAtMs = Math.max(passiveObservedAtMs, snapshot.stale ? 0 : snapshot.observedAtMs);
    }
    if (snapshot.resetsAtMs !== null) resetsAtMs = snapshot.resetsAtMs;
    if (snapshot.cycleStartMs !== null) cycleStartMs = snapshot.cycleStartMs;
    if (snapshot.remaining5h !== null) remaining5h = snapshot.remaining5h;
    if (snapshot.planType) planType = snapshot.planType;
  }

  if (header) {
    const headerIsNewer = header.observedAtMs > passiveObservedAtMs;
    if ((!hasResolvedRemaining || headerIsNewer) && header.remaining7d !== null) {
      remaining7d = clampPercent(header.remaining7d);
      used7d = clampPercent(100 - remaining7d);
      hasResolvedRemaining = true;
      passiveObservedAtMs = Math.max(passiveObservedAtMs, header.observedAtMs);
      if (header.resetsAtMs !== null) {
        resetsAtMs = header.resetsAtMs;
        cycleStartMs = null;
      }
    } else if (resetsAtMs === null && header.resetsAtMs !== null) {
      resetsAtMs = header.resetsAtMs;
    }
    if (remaining5h === null && header.remaining5h !== null) {
      remaining5h = header.remaining5h;
    }
    if (!planType && header.planType) {
      planType = header.planType;
    }
  }

  if (!hasResolvedRemaining && fallback && fallback.remaining7d !== null) {
    remaining7d = clampPercent(fallback.remaining7d);
    used7d = clampPercent(100 - remaining7d);
    hasResolvedRemaining = true;
  }
  if (resetsAtMs === null && fallback && fallback.resetsAtMs !== null) {
    resetsAtMs = fallback.resetsAtMs;
  }
  if (!planType && fallback?.planType) {
    planType = fallback.planType;
  }

  let usedLiveOverride = false;
  if (live && live.remaining7d !== null && (!hasResolvedRemaining || live.observedAtMs >= passiveObservedAtMs)) {
    remaining7d = clampPercent(live.remaining7d);
    used7d = clampPercent(100 - remaining7d);
    if (live.resetsAtMs !== null) {
      resetsAtMs = live.resetsAtMs;
      cycleStartMs = live.resetsAtMs - WEEK_MS;
    }
    if (live.remaining5h !== null) {
      remaining5h = live.remaining5h;
    }
    if (live.planType) {
      planType = live.planType;
    }
    usedLiveOverride = true;
  }

  if (cycleStartMs === null && resetsAtMs !== null) {
    cycleStartMs = resetsAtMs - WEEK_MS;
  }

  return {
    remaining7d,
    used7d,
    resetsAtMs,
    cycleStartMs,
    remaining5h,
    planType,
    usedLiveOverride,
  };
};

interface RawAccountSeed {
  kidRelay?: boolean;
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
  authFile?: AuthFileItem;
  priorityTarget?: PriorityMutationTarget;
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
  const originNode = baseUrl ? inferRelayOriginNode(baseUrl) : 'OAuth · Titan local';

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
    authFile: file,
    priorityTarget: { kind: 'oauth', authFile: file },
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
  provider: 'codex' | 'claude' | 'gemini' | 'xai',
  cfg: ProviderKeyConfig | GeminiKeyConfig,
  index: number
): RawAccountSeed => {
  const authIndex = String(cfg.authIndex ?? '').trim();
  const baseUrl = (cfg.baseUrl ?? '').trim();
  const prefix = (cfg.prefix ?? '').trim();
  const keyTail = maskApiKeyTail(cfg.apiKey);
  const isRelay = Boolean(baseUrl);
  const isKidRelay = /^https?:\/\/100\.66\.58\.80:8317(?:\/|$)/.test(baseUrl) || baseUrl.includes('127.0.0.1:8316') || baseUrl.includes('localhost:8316');

  let alias: string;
  let maskedLabel: string;
  if (isKidRelay) {
    alias = prefix ? `${prefix} · kiddeair-2` : `${provider}-kid · kiddeair-2`;
    maskedLabel = prefix || 'Codex · kiddeair-2';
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
    kidRelay: isKidRelay && provider === 'codex',
    alias,
    maskedLabel,
    provider,
    originNode,
    transport: isRelay ? 'api-key-relay' : 'api-key',
    websockets: 'websockets' in cfg && cfg.websockets === true,
    priority: cfg.priority ?? 0,
    weight: cfg.weight ?? 1,
    disabled: isKidRelay && provider === 'codex' && cfg.excludedModels?.includes('*') === true,
    authIndex,
    priorityTarget: { kind: 'provider-key', provider, original: cfg },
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
  bypassDatasetCache?: boolean;
  t?: TFunction;
  signal?: AbortSignal;
}): Promise<LiveQuotaDataset> {
  const {
    managerServiceBase,
    managementKey,
    requestMonitoringAvailable,
    forceRefresh = false,
    bypassDatasetCache = false,
    t,
  } = params;
  const tFn = (t ?? ((key: string) => key)) as TFunction;
  const cacheKey = normalizeCacheKey(managerServiceBase, requestMonitoringAvailable);

  if (cacheState.cacheKey !== cacheKey) {
    cacheState.cacheKey = cacheKey;
    cacheState.dataset = hydrateFromSessionStorage(cacheKey);
    cacheState.fetchedAtMs = 0;
    cacheState.inFlight = null;
  }

  if (
    !forceRefresh &&
    !bypassDatasetCache &&
    cacheState.dataset &&
    cacheState.fetchedAtMs > 0 &&
    Date.now() - cacheState.fetchedAtMs < CACHE_FRESH_MS
  ) {
    return cacheState.dataset;
  }

  if (!forceRefresh && !bypassDatasetCache && cacheState.inFlight) {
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
    const geminiKeys: GeminiKeyConfig[] =
      geminiKeysResult.status === 'fulfilled'
        ? geminiKeysResult.value
        : (config?.geminiApiKeys ?? []);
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

    // Reconcile live OAuth quota with useQuotaStore.
    // Quota safety & ToS guardrail: passive/background loads NEVER hit upstream provider
    // quota endpoints automatically — they read cached store state + passive CPAMP header telemetry.
    // Upstream live quota checks (wham/usage, Claude usage) run ONLY on explicit manual refresh.
    const liveQuotaBySeedId = new Map<string, LiveQuotaWindowSnapshot>();
    const quotaStore = useQuotaStore.getState();
    const liveFetchTasks: Promise<void>[] = [];

    for (const seed of seeds) {
      if (seed.transport !== 'oauth' || seed.disabled || !seed.authFile) continue;
      const file = seed.authFile;

      if (seed.provider === 'codex') {
        const stored = getCredentialScopedQuotaState(quotaStore.codexQuota, file);
        const storedAt = stored?.fetchedAtMs ?? stored?.observedAtMs ?? 0;
        const storedLive =
          stored &&
          stored.status === 'success' &&
          stored.observedFromUsageHeaders !== true &&
          stored.windows.length > 0
            ? extractLiveQuotaFromStoreWindows(stored.windows, storedAt || nowMs, stored.planType)
            : null;

        if (storedLive) {
          liveQuotaBySeedId.set(seed.id, storedLive);
        }
        if (!forceRefresh) {
          continue;
        }

        liveFetchTasks.push(
          fetchCodexQuotaSummary(file, tFn)
            .then((data) => {
              const observedAt = data.observedAtMs ?? Date.now();
              const parsed = extractLiveQuotaFromStoreWindows(data.windows, observedAt, data.planType);
              if (parsed) {
                liveQuotaBySeedId.set(seed.id, parsed);
              }
              const storeKey = getQuotaCredentialStoreKey(file);
              const identity = buildQuotaCredentialIdentity(file);
              useQuotaStore.getState().setCodexQuota((prev) => ({
                ...prev,
                [storeKey]: {
                  ...prev[storeKey],
                  ...identity,
                  status: 'success',
                  windows: data.windows,
                  planType: data.planType,
                  quotaInventoryObserved: data.quotaInventoryObserved,
                  subscriptionActiveUntil: data.subscriptionActiveUntil,
                  observedFromUsageHeaders: false,
                  observedAtMs: observedAt,
                  fetchedAtMs: observedAt,
                },
              }));
            })
            .catch(() => {
              // Keep cached store value or fall back to passive telemetry on transient API failure.
            })
        );
      } else if (seed.provider === 'claude') {
        const stored = getCredentialScopedQuotaState(quotaStore.claudeQuota, file);
        const storedAt = stored?.fetchedAtMs ?? 0;
        const storedLive =
          stored && stored.status === 'success' && stored.windows.length > 0
            ? extractLiveQuotaFromStoreWindows(stored.windows, storedAt || nowMs, stored.planType)
            : null;

        if (storedLive) {
          liveQuotaBySeedId.set(seed.id, storedLive);
        }
        if (!forceRefresh) {
          continue;
        }

        liveFetchTasks.push(
          fetchClaudeQuota(file, tFn)
            .then((data) => {
              const observedAt = Date.now();
              const parsed = extractLiveQuotaFromStoreWindows(data.windows, observedAt, data.planType);
              if (parsed) {
                liveQuotaBySeedId.set(seed.id, parsed);
              }
              const storeKey = getQuotaCredentialStoreKey(file);
              const identity = buildQuotaCredentialIdentity(file);
              useQuotaStore.getState().setClaudeQuota((prev) => ({
                ...prev,
                [storeKey]: {
                  ...prev[storeKey],
                  ...identity,
                  status: 'success',
                  windows: data.windows,
                  quotaInventoryObserved: data.quotaInventoryObserved,
                  extraUsage: data.extraUsage,
                  planType: data.planType,
                  fetchedAtMs: observedAt,
                },
              }));
            })
            .catch(() => {
              // Keep cached store value or fall back to passive telemetry on transient API failure.
            })
        );
      }
    }

    // Query CPAMP Usage Service endpoints when available.
    let quotaSnapshotMap = new Map<string, AccountQuotaSnapshotWindow[]>();
    let headerSnapshots: UsageHeaderSnapshot[] = [];
    let weeklyHistory: WeeklyQuotaSeries[] = [];
    let credentialTimeline: MonitoringAnalyticsCredentialTimelinePoint[] = [];

    if (managerServiceBase && requestMonitoringAvailable) {
      const [snapshotsRes, headersRes, analyticsRes, historyRes] = await Promise.all([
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
              from_ms: nowMs - DAY_MS,
              to_ms: nowMs,
              now_ms: nowMs,
              include: {
                credential_timeline: true,
                granularity: 'hour',
              },
            }
          ),
        ]).then((r) => r[0]!),
        Promise.allSettled([monitoringAnalyticsApi.getWeeklyHistory(managerServiceBase, managementKey)]).then(r => r[0]!),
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
        credentialTimeline = analyticsRes.value.credential_timeline ?? [];
      } else {
        warnings.push('Monitoring analytics endpoint unavailable');
      }

      if (historyRes.status === 'fulfilled') weeklyHistory = historyRes.value;
      else warnings.push('Weekly quota history unavailable');
    }

    if (liveFetchTasks.length > 0) {
      await Promise.allSettled(liveFetchTasks);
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

  const allTelemetrySnaps = headerSnapshots;

  // Normalize each seed into a ForecastAccount.
  const accounts: ForecastAccount[] = seeds.map((seed) => {
    const snapshotWindows = quotaSnapshotMap.get(seed.id) ?? [];
    const weeklyWin = pickWeeklySnapshotWindow(
      seed.provider === 'codex' ? snapshotWindows.filter(w => !isFiveHourSnapshotWindow(w)) : snapshotWindows
    );
    const fiveHourWin = snapshotWindows.find(isFiveHourSnapshotWindow);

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
    if (seed.provider === 'codex') {
      const indices = new Set([seed.authIndex, ...matchingHeaders.map(h => h.auth_index)].filter(Boolean));
      const hashes = new Set(matchingHeaders.map(h => h.source_hash).filter(Boolean));
      const relayStart = seed.kidRelay
        ? weeklyHistory.find(s => s.auth_index === 'relay:kid')?.points[0]?.timestamp_ms
        : undefined;
      for (const series of weeklyHistory) {
        if (series.auth_index === 'relay:kid' && seed.kidRelay) {
          const latest = series.points[series.points.length - 1];
          if (latest && latest.reset_ms && latest.reset_ms > nowMs &&
              latest.timestamp_ms <= nowMs + 60_000 && nowMs - latest.timestamp_ms <= RELAY_FRESH_MS) {
            liveQuotaBySeedId.set(seed.id, {
              remaining7d: latest.remaining_percent, resetsAtMs: latest.reset_ms,
              observedAtMs: latest.timestamp_ms, planType: null, remaining5h: null,
            });
          }
        } else if (!indices.has(series.auth_index) && !(series.source_hash && hashes.has(series.source_hash))) continue;
        for (const point of series.points) {
          // Local kid readings supersede duplicate proxy headers from both relay indices.
          if (relayStart && series.auth_index !== 'relay:kid' && point.timestamp_ms >= relayStart) continue;
          if (point.timestamp_ms <= nowMs) rawHistoryPoints.push({
            validUntilMs: seed.kidRelay ? point.timestamp_ms + RELAY_FRESH_MS : undefined,
            timestampMs: point.timestamp_ms, remainingPercent: point.remaining_percent, resetMs: point.reset_ms,
          });
        }
      }
    }
    let latestHeaderInfo: (ReturnType<typeof extractRemainingFromHeaderSnapshot> & { observedAtMs: number }) | null = null;
    let latestHeaderError: string | null = null;

    for (const snap of matchingHeaders) {
      const parsed = extractRemainingFromHeaderSnapshot(snap);
      if (parsed.remaining7d !== null) {
        if (seed.provider !== 'codex') rawHistoryPoints.push({
          timestampMs: snap.timestamp_ms,
          remainingPercent: parsed.remaining7d,
          resetMs: parsed.resetsAtMs ?? undefined,
        });
        latestHeaderInfo = { ...parsed, observedAtMs: snap.timestamp_ms };
      }
      if (snap.header_error_code || snap.header_error_kind) {
        latestHeaderError = formatAccountErrorSummary(
          [snap.header_error_kind, snap.header_error_code].filter(Boolean).join(': ')
        );
      }
    }

    // Idle accounts can fall out of the bounded header snapshot before their weekly reset.
    const weeklyPoints = seed.provider === 'codex' ? cleanWeeklyHistory(rawHistoryPoints) : null;
    const latest = weeklyPoints?.[weeklyPoints.length - 1];
    if (latest && latest.timestampMs <= nowMs &&
        (!seed.kidRelay || nowMs - latest.timestampMs <= RELAY_FRESH_MS) &&
        (!latestHeaderInfo || latest.timestampMs > latestHeaderInfo.observedAtMs)) {
      latestHeaderInfo = {
        remaining7d: latest.remainingPercent,
        resetsAtMs: latest.resetMs ?? null,
        remaining5h: latestHeaderInfo?.remaining5h ?? null,
        planType: latestHeaderInfo?.planType ?? null,
        observedAtMs: latest.timestampMs,
      };
    }

    const snapshotRemaining7d = weeklyWin
      ? typeof weeklyWin.remaining_percent === 'number'
        ? clampPercent(weeklyWin.remaining_percent)
        : typeof weeklyWin.used_percent === 'number'
          ? clampPercent(100 - weeklyWin.used_percent)
          : null
      : null;

    const snapshotRemaining5h = fiveHourWin
      ? typeof fiveHourWin.remaining_percent === 'number'
        ? clampPercent(fiveHourWin.remaining_percent)
        : typeof fiveHourWin.used_percent === 'number'
          ? clampPercent(100 - fiveHourWin.used_percent)
          : null
      : null;

    const liveQuota = liveQuotaBySeedId.get(seed.id) ?? null;

    const resolvedQuota = resolveEffectiveQuotaState({
      snapshot: weeklyWin || fiveHourWin
        ? {
            remaining7d: snapshotRemaining7d,
            resetsAtMs: weeklyWin?.cycle_end_ms ?? weeklyWin?.current_cycle?.scheduled_end_ms ?? null,
            cycleStartMs: weeklyWin?.cycle_start_ms ?? weeklyWin?.current_cycle?.actual_start_ms ?? null,
            remaining5h: snapshotRemaining5h,
            planType: weeklyWin?.plan_type ?? fiveHourWin?.plan_type ?? null,
            observedAtMs: weeklyWin?.observed_at_ms ?? 0,
            stale: weeklyWin?.stale,
          }
        : null,
      header: latestHeaderInfo,
      fallback: {
        remaining7d: seed.fallbackRemaining7d,
        resetsAtMs: seed.fallbackResetsAtMs,
        planType: seed.fallbackPlanType,
      },
      live: liveQuota,
    });

    const { remaining7d, used7d, resetsAtMs, cycleStartMs, remaining5h, planType, usedLiveOverride } =
      resolvedQuota;

    if (seed.provider !== 'codex' && usedLiveOverride && liveQuota && liveQuota.remaining7d !== null) {
      rawHistoryPoints.push({
        timestampMs: liveQuota.observedAtMs,
        remainingPercent: remaining7d,
        resetMs: resetsAtMs ?? undefined,
      });
    }

    const observedAtMs = usedLiveOverride ? liveQuota?.observedAtMs :
      Math.max(latestHeaderInfo?.observedAtMs ?? 0, weeklyWin?.observed_at_ms ?? 0) || undefined;
    const quotaUnknown = seed.provider === 'codex' && isCodexQuotaUnknown({
      observedAtMs, resetsAtMs, nowMs, requiresFreshPoll: Boolean(seed.kidRelay),
    });
    const historyPoints = weeklyPoints ?? downsampleObservedHistory(rawHistoryPoints);

    // If live upstream API confirms quota is available again, do not display a stale 429 exhaustion error.
    const rawErrorSummary = seed.lastErrorSummary ?? latestHeaderError;
    const effectiveErrorSummary =
      usedLiveOverride && remaining7d > 0 && rawErrorSummary?.toLowerCase().includes('limit')
        ? null
        : rawErrorSummary;

    const matchedTimeline = credentialTimeline.filter((pt) =>
      matchesSeedTokens(seed, [
        pt.auth_index,
        pt.auth_file_snapshot,
        pt.account_snapshot,
        pt.auth_label_snapshot,
        pt.source,
      ])
    );

    const burn1h = computeWindowedBurnRate(historyPoints, remaining7d, used7d, cycleStartMs, nowMs, 1);
    const burn3h = computeWindowedBurnRate(historyPoints, remaining7d, used7d, cycleStartMs, nowMs, 3);
    const burn6h = computeWindowedBurnRate(historyPoints, remaining7d, used7d, cycleStartMs, nowMs, 6);
    const burn24h = computeWindowedBurnRate(historyPoints, remaining7d, used7d, cycleStartMs, nowMs, 24);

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
      ...(seed.priorityTarget ? { priorityTarget: seed.priorityTarget } : {}),
      quotaUnknown,
      capacityPercent: planCapacityPercent(seed.provider, planType),
      reservePercent: seed.kidRelay ? 1 : 0,
      remaining7d: quotaUnknown ? 0 : remaining7d,
      used7d,
      remaining5h,
      resetsAtMs: quotaUnknown ? null : resetsAtMs,
      cycleStartMs,
      burnRatePerHour: burn3h,
      burnRatesByWindow: { 1: burn1h, 3: burn3h, 6: burn6h, 24: burn24h },
      totalCalls: matchedTimeline.reduce((n, point) => n + point.success, 0),
      totalTokens: 0,
      estimatedCostUsd: 0,
      lastErrorSummary: effectiveErrorSummary,
      planType,
      observedAtMs,
      historyPoints,
      historySource: historyPoints.length ? 'observed' : 'unavailable',
    };
  });

    const websocketsEnabledCount = accounts.filter((a) => a.websockets).length;

    const modelSet = new Set<string>();
    for (const snap of allTelemetrySnaps) {
      const m = String(snap.model ?? '').trim();
      if (m) modelSet.add(m);
    }
    for (const keyCfg of [...codexKeys, ...claudeKeys, ...geminiKeys, ...xaiKeys]) {
      if (Array.isArray(keyCfg.models)) {
        for (const entry of keyCfg.models) {
          const name = String(entry?.alias || entry?.name || '').trim();
          if (name) modelSet.add(name);
        }
      }
    }
    const availableModels = Array.from(modelSet).sort((a, b) => a.localeCompare(b));

    const dataset: LiveQuotaDataset = {
      accounts,
      routing: {
        ...routingBase,
        availableModels,
        websocketsEnabledCount,
        totalAccountCount: accounts.length,
      },
      fetchedAtMs: nowMs,
      warnings,
    };

    if (cacheState.inFlight !== promise) return dataset;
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
