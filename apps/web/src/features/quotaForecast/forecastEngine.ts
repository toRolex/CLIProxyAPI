import type { AuthFileItem, GeminiKeyConfig, ProviderKeyConfig } from '@/types';

export type ForecastProviderKey =
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'gemini'
  | 'xai'
  | 'kimi'
  | 'other';

export interface ProviderVisualMeta {
  key: ForecastProviderKey;
  label: string;
  color: string;
}

export const PROVIDER_META: Record<ForecastProviderKey, ProviderVisualMeta> = {
  claude: { key: 'claude', label: 'Claude', color: '#e5896e' },
  codex: { key: 'codex', label: 'Codex', color: '#88abf4' },
  antigravity: { key: 'antigravity', label: 'Antigravity', color: '#a78bfa' },
  gemini: { key: 'gemini', label: 'Gemini', color: '#38bdf8' },
  xai: { key: 'xai', label: 'xAI', color: '#cbd5e1' },
  kimi: { key: 'kimi', label: 'Kimi', color: '#38bdf8' },
  other: { key: 'other', label: 'Other', color: '#94a3b8' },
};

const PROVIDER_ORDER: readonly ForecastProviderKey[] = [
  'codex',
  'claude',
  'antigravity',
  'gemini',
  'xai',
  'kimi',
  'other',
];

export const getProviderColor = (provider: ForecastProviderKey): string =>
  PROVIDER_META[provider]?.color ?? PROVIDER_META.other.color;

export const getProviderLabel = (provider: ForecastProviderKey): string =>
  PROVIDER_META[provider]?.label ?? PROVIDER_META.other.label;

export const getProviderSortOrder = (provider: ForecastProviderKey): number => {
  const idx = PROVIDER_ORDER.indexOf(provider);
  return idx === -1 ? PROVIDER_ORDER.length : idx;
};

export const normalizeProviderKey = (raw?: string | null): ForecastProviderKey => {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');

  if (!value) return 'other';
  if (value.includes('claude') || value.includes('anthropic')) return 'claude';
  if (value.includes('codex') || value === 'openai') return 'codex';
  if (value.includes('antigravity') || value.includes('agy')) return 'antigravity';
  if (value.includes('gemini') || value.includes('vertex') || value.includes('aistudio')) {
    return 'gemini';
  }
  if (value === 'xai' || value === 'x-ai' || value.includes('grok')) return 'xai';
  if (value.includes('kimi') || value.includes('moonshot')) return 'kimi';
  return 'other';
};

export type AccountTransport = 'oauth' | 'api-key-relay' | 'api-key';
export type RoutingPolicy =
  | 'soonest-reset-first'
  | 'fill-first'
  | 'round-robin'
  | 'weighted-round-robin';
export type BurnWindowHours = 1 | 3 | 6 | 24;
export type HistorySourceKind = 'observed' | 'unavailable';

export interface ObservedQuotaPoint {
  validUntilMs?: number;
  resetMs?: number;
  timestampMs: number;
  remainingPercent: number;
}

export type PriorityMutationTarget =
  | { kind: 'oauth'; authFile: AuthFileItem }
  | {
      kind: 'provider-key';
      provider: 'codex' | 'claude' | 'gemini' | 'xai';
      original: ProviderKeyConfig | GeminiKeyConfig;
    };

export interface ForecastAccount {
  id: string;
  alias: string;
  maskedLabel: string;
  provider: ForecastProviderKey;
  originNode: string;
  transport: AccountTransport;
  websockets: boolean;
  sessionAffinity: boolean;
  priority: number;
  weight: number;
  disabled: boolean;
  quotaUnknown?: boolean;
  priorityTarget?: PriorityMutationTarget;
  capacityPercent?: number;
  reservePercent?: number;
  remaining7d: number;
  used7d: number;
  remaining5h: number | null;
  resetsAtMs: number | null;
  cycleStartMs: number | null;
  burnRatePerHour: number;
  burnRatesByWindow?: Partial<Record<BurnWindowHours, number>>;
  totalCalls: number;
  totalTokens: number;
  estimatedCostUsd: number;
  lastErrorSummary: string | null;
  planType: string | null;
  observedAtMs?: number;
  historyPoints?: ObservedQuotaPoint[];
  historySource?: HistorySourceKind;
}

export interface CurvePoint {
  incomplete?: boolean;
  gapBefore?: boolean;
  capacityPercent?: number;
  addedCapacity?: number;
  timeHours: number;
  timestampMs: number;
  remainingPercent: number;
  drainRatePerHour: number;
}

export interface ResetJumpEvent {
  timeHours: number;
  timestampMs: number;
  accountId: string;
  alias: string;
  maskedLabel: string;
  beforePoolPercent: number;
  afterPoolPercent: number;
  poolDeltaPercent: number;
  accountRestoredPercent: number;
}

export interface AccountEmptyEvent {
  accountId: string;
  alias: string;
  maskedLabel: string;
  emptyAtHours: number;
  emptyAtMs: number;
}

export interface NextResetSummary {
  accountId: string;
  alias: string;
  maskedLabel: string;
  resetAtMs: number;
  inHours: number;
  restoredPercent: number;
}

export interface AccountForecastTrace {
  accountId: string;
  alias: string;
  maskedLabel: string;
  pastCurve: CurvePoint[];
  futureCurve: CurvePoint[];
}

export interface ProviderPoolForecast {
  provider: ForecastProviderKey;
  label: string;
  color: string;
  accounts: ForecastAccount[];
  activeAccountCount: number;
  healthyAccountCount: number;
  exhaustedAccountCount: number;
  poolCapacityPercent: number;
  nowMs: number;
  routingPolicy: RoutingPolicy;
  usageMultiplier: number;
  historySource: HistorySourceKind;
  observedPointCount: number;
  currentPoolRemainingPercent: number;
  usableRemainingPercent: number;
  reservedPercent: number;
  baseBurnRatePerHour: number;
  effectiveBurnRatePerHour: number;
  poolEmptyAtHours: number | null;
  poolEmptyAtMs: number | null;
  firstEmptyAccount: AccountEmptyEvent | null;
  nextReset: NextResetSummary | null;
  resetEvents: ResetJumpEvent[];
  pastCurve: CurvePoint[];
  futureCurve: CurvePoint[];
  accountTraces: AccountForecastTrace[];
}

export interface BuildProviderPoolForecastOptions {
  provider: ForecastProviderKey;
  accounts: ForecastAccount[];
  nowMs: number;
  routingPolicy: RoutingPolicy;
  usageMultiplier?: number;
  burnWindowHours?: BurnWindowHours;
  pastDays?: number;
  futureDays?: number;
}

const HOUR_MS = 3_600_000;
const WEEK_HOURS = 168;
const EPS = 1e-6;
const MAX_SIM_STEPS = 600;

export const clampPercent = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
};

export const maskAccountLabel = (raw: string): string => {
  const value = raw.trim();
  if (!value) return 'acct-***';

  const atIndex = value.indexOf('@');
  if (atIndex > 0) {
    const local = value.slice(0, atIndex);
    const domain = value.slice(atIndex + 1);
    const localPrefix = local.length <= 2 ? local[0] ?? '*' : local.slice(0, 2);
    const dotIndex = domain.lastIndexOf('.');
    if (dotIndex > 0) {
      const host = domain.slice(0, dotIndex);
      const tld = domain.slice(dotIndex);
      return `${localPrefix}***@${host.slice(0, 1)}***${tld}`;
    }
    return `${localPrefix}***@***`;
  }

  if (value.length <= 8) {
    return `${value.slice(0, 2)}***${value.slice(-2)}`;
  }

  return `${value.slice(0, 4)}…${value.slice(-4)}`;
};

export const planCapacityPercent = (provider: ForecastProviderKey, planType: string | null) =>
  provider === 'codex' && /^pro[_ -]max$/i.test(planType?.trim() ?? '') ? 250 : 100;

const capacityOf = (account: ForecastAccount) =>
  account.capacityPercent ?? planCapacityPercent(account.provider, account.planType);

export const resolveAccountBurnRate = (
  account: ForecastAccount,
  burnWindowHours: BurnWindowHours
): number => {
  const windowed = account.burnRatesByWindow?.[burnWindowHours];
  if (typeof windowed === 'number' && Number.isFinite(windowed) && windowed >= 0) {
    return windowed;
  }
  return Number.isFinite(account.burnRatePerHour) && account.burnRatePerHour > 0
    ? account.burnRatePerHour
    : 0;
};

interface SimAccountState {
  account: ForecastAccount;
  remaining: number;
  capacity: number;
  reserve: number;
  nextResetHours: number | null;
  weight: number;
  priority: number;
  trace: CurvePoint[];
}

const computeNextResetHours = (account: ForecastAccount, nowMs: number): number | null => {
  if (account.resetsAtMs !== null && Number.isFinite(account.resetsAtMs)) {
    let deltaHours = (account.resetsAtMs - nowMs) / HOUR_MS;
    while (deltaHours <= EPS) {
      deltaHours += WEEK_HOURS;
    }
    return deltaHours;
  }
  if (account.used7d > 0 || account.remaining7d < 100) {
    return WEEK_HOURS;
  }
  return null;
};

const allocateDrainRates = (
  states: SimAccountState[],
  poolBurnRatePerHour: number,
  routingPolicy: RoutingPolicy
): Map<string, number> => {
  const rates = new Map<string, number>();
  if (poolBurnRatePerHour <= EPS) return rates;

  const available = states.filter((s) => s.remaining > s.reserve + EPS);
  if (available.length === 0) return rates;

  // Match CPA highestPriorityAuths semantics: always restrict to the top priority tier first.
  const maxPriority = Math.max(...available.map((s) => s.priority));
  const topTier = available.filter((s) => s.priority === maxPriority);

  if (routingPolicy === 'soonest-reset-first') {
    const sorted = [...topTier].sort((a, b) => {
      const aReset = a.nextResetHours ?? Number.POSITIVE_INFINITY;
      const bReset = b.nextResetHours ?? Number.POSITIVE_INFINITY;
      if (Math.abs(aReset - bReset) > EPS) return aReset - bReset;
      if (Math.abs(a.remaining - b.remaining) > EPS) return a.remaining - b.remaining;
      return a.account.id.localeCompare(b.account.id);
    });
    rates.set(sorted[0]!.account.id, poolBurnRatePerHour);
    return rates;
  }

  if (routingPolicy === 'fill-first') {
    const sorted = [...topTier].sort((a, b) => {
      if (Math.abs(a.remaining - b.remaining) > EPS) return a.remaining - b.remaining;
      return a.account.id.localeCompare(b.account.id);
    });
    rates.set(sorted[0]!.account.id, poolBurnRatePerHour);
    return rates;
  }

  if (routingPolicy === 'weighted-round-robin') {
    const totalWeight = topTier.reduce((sum, s) => sum + Math.max(1, s.weight), 0);
    for (const s of topTier) {
      rates.set(s.account.id, (poolBurnRatePerHour * Math.max(1, s.weight)) / totalWeight);
    }
    return rates;
  }

  const share = poolBurnRatePerHour / topTier.length;
  for (const s of topTier) {
    rates.set(s.account.id, share);
  }
  return rates;
};

export function buildProviderPoolForecast(
  options: BuildProviderPoolForecastOptions
): ProviderPoolForecast {
  const {
    provider,
    accounts,
    nowMs,
    routingPolicy,
    usageMultiplier = 1,
    burnWindowHours = 3,
    pastDays = 7,
    futureDays = 10,
  } = options;

  const activeAccounts = accounts.filter((acc) => !acc.disabled && !acc.quotaUnknown);
  const poolCount = activeAccounts.length;
  const pastHours = Math.max(1, pastDays * 24);
  const horizonHours = Math.max(24, futureDays * 24);
  const safeMultiplier = Number.isFinite(usageMultiplier) && usageMultiplier >= 0 ? usageMultiplier : 1;

  const capacities = new Map(accounts.map(acc => [acc.id, capacityOf(acc)]));
  const poolCapacityPercent = activeAccounts.reduce((sum, acc) => sum + capacities.get(acc.id)!, 0);

  let baseBurnRatePerHour = 0;
  const pastWindowStartMs = nowMs - pastHours * HOUR_MS;
  const observations = new Map<number, Map<string, ObservedQuotaPoint>>();
  const pastTracesByAccount = new Map<string, CurvePoint[]>();
  for (const acc of activeAccounts) {
    const rate = resolveAccountBurnRate(acc, burnWindowHours);
    baseBurnRatePerHour += rate * capacities.get(acc.id)! / 100;
  }
  for (const acc of accounts) {
    pastTracesByAccount.set(acc.id, []);
    for (const pt of acc.historyPoints ?? []) {
      if (!Number.isFinite(pt.timestampMs) || !Number.isFinite(pt.remainingPercent) ||
          pt.timestampMs > nowMs) continue;
      const batch = observations.get(pt.timestampMs) ?? new Map<string, ObservedQuotaPoint>();
      batch.set(acc.id, pt);
      observations.set(pt.timestampMs, batch);
    }
  }
  const effectiveBurnRatePerHour = baseBurnRatePerHour * safeMultiplier;
  // Replay only evidence available at that instant. Never interpolate from a later reading.
  const latest = new Map<string, ObservedQuotaPoint>();
  const pastCurve: CurvePoint[] = [];
  const seen = new Set<string>();
  const windowStart = new Map<CurvePoint[], number>();
  const expiresAt = (point: ObservedQuotaPoint) => {
    if (point.validUntilMs !== undefined) return Math.min(point.validUntilMs, point.resetMs || Infinity);
    if (point.resetMs && point.resetMs > point.timestampMs) return point.resetMs;
    return Math.min(point.timestampMs + 24 * HOUR_MS, point.resetMs || Infinity);
  };

  for (const [timestampMs, batch] of [...observations].sort(([a], [b]) => a - b)) {
    let gapBefore = pastCurve.length === 0;
    for (const [id, point] of latest) {
      if (expiresAt(point) <= timestampMs) {
        latest.delete(id);
        gapBefore = true;
      }
    }
    const hadHistory = seen.size > 0;
    let addedCapacity = 0;
    let changed = gapBefore;
    for (const [id, point] of batch) {
      if (expiresAt(point) <= timestampMs) continue;
      if (!latest.has(id)) changed = true;
      if (hadHistory && !seen.has(id)) addedCapacity += capacities.get(id)!;
      seen.add(id);
      latest.set(id, point);
    }
    if (timestampMs < pastWindowStartMs || !latest.size) continue;
    const incomplete = latest.size < seen.size;
    const resumed = pastCurve[pastCurve.length - 1]?.incomplete && !incomplete;
    let observedCapacity = 0;
    const append = (curve: CurvePoint[], remainingPercent: number) => {
      // Use a trailing hour, so two accounts reporting milliseconds apart cannot spike the rate.
      let start = changed ? curve.length : windowStart.get(curve) ?? 0;
      while (start + 1 < curve.length && curve[start + 1]!.timestampMs <= timestampMs - HOUR_MS) start++;
      windowStart.set(curve, start);
      const prev = curve[start];
      const elapsed = prev ? Math.max(1, (timestampMs - prev.timestampMs) / HOUR_MS) : 1;
      const pool = curve === pastCurve;
      const disconnected = pool
        ? gapBefore || Boolean(resumed)
        : !curve.length || curve[curve.length - 1]?.timestampMs !== pastCurve[pastCurve.length - 1]?.timestampMs;
      curve.push({
        ...(pool ? { capacityPercent: observedCapacity, addedCapacity, incomplete } : {}),
        timestampMs, timeHours: (timestampMs - nowMs) / HOUR_MS, remainingPercent, gapBefore: disconnected,
        drainRatePerHour: prev && !gapBefore ? Math.max(0, prev.remainingPercent - remainingPercent) / elapsed : 0,
      });
    };
    let total = 0;
    for (const [id, point] of latest) {
      const remaining = clampPercent(point.remainingPercent);
      const capacity = capacities.get(id)!;
      observedCapacity += capacity;
      total += remaining * capacity / 100;
      append(pastTracesByAccount.get(id)!, remaining);
    }
    append(pastCurve, total);
  }
  const observedPointCount = pastCurve.length;
  const historySource: HistorySourceKind = observedPointCount ? 'observed' : 'unavailable';

  // Simulate in pool points. Only individual account traces use native percentages.
  const simStates: SimAccountState[] = activeAccounts.map((acc) => {
    const capacity = capacities.get(acc.id)!;
    const rem = clampPercent(acc.remaining7d);
    const remaining = rem * capacity / 100;
    const reserve = clampPercent(acc.reservePercent ?? 0) * capacity / 100;
    const stopped = reserve > 0 && remaining <= reserve + EPS;
    return {
      account: acc,
      capacity,
      reserve,
      remaining,
      nextResetHours: stopped ? null : computeNextResetHours(acc, nowMs),
      weight: Math.max(1, acc.weight || 1),
      priority: acc.priority || 0,
      trace: [
        {
          timeHours: 0,
          timestampMs: nowMs,
          remainingPercent: rem,
          drainRatePerHour: 0,
        },
      ],
    };
  });

  const poolTotal = () =>
    Math.max(
      0,
      Math.min(
        poolCapacityPercent,
        simStates.reduce((sum, s) => sum + s.remaining, 0)
      )
    );

  const healthyAccountCount = simStates.filter(s => s.remaining > s.reserve + EPS).length;
  const exhaustedAccountCount = poolCount - healthyAccountCount;
  const currentPoolRemainingPercent = poolTotal();
  const reservedPercent = simStates.reduce((sum, s) => sum + Math.min(s.remaining, s.reserve), 0);
  const usableRemainingPercent = currentPoolRemainingPercent - reservedPercent;
  let rates = allocateDrainRates(simStates, effectiveBurnRatePerHour, routingPolicy);
  const totalInitialDrainOnPool = Array.from(rates.values()).reduce((sum, v) => sum + v, 0);

  const futureCurve: CurvePoint[] = [
    {
      timeHours: 0,
      timestampMs: nowMs,
      remainingPercent: currentPoolRemainingPercent,
      drainRatePerHour: totalInitialDrainOnPool,
    },
  ];
  for (const s of simStates) {
    s.trace[0]!.drainRatePerHour = (rates.get(s.account.id) ?? 0) * 100 / s.capacity;
  }

  let nextReset: NextResetSummary | null = null;
  const resetEvents: ResetJumpEvent[] = [];
  let firstEmptyAccount: AccountEmptyEvent | null = null;
  let poolEmptyAtHours: number | null =
    poolCount > 0 && usableRemainingPercent <= EPS ? 0 : null;

  let t = 0;
  let steps = 0;

  while (t < horizonHours - EPS && steps < MAX_SIM_STEPS) {
    steps += 1;

    let nextEmptyDt = Number.POSITIVE_INFINITY;
    for (const s of simStates) {
      const rate = rates.get(s.account.id) ?? 0;
      if (rate > EPS && s.remaining > s.reserve + EPS) {
        const dtEmpty = (s.remaining - s.reserve) / rate;
        if (dtEmpty < nextEmptyDt) nextEmptyDt = dtEmpty;
      }
    }

    let nextResetDt = Number.POSITIVE_INFINITY;
    for (const s of simStates) {
      if (s.nextResetHours !== null) {
        const dtReset = s.nextResetHours - t;
        if (dtReset > EPS && dtReset < nextResetDt) {
          nextResetDt = dtReset;
        }
      }
    }

    const remainingHorizonDt = horizonHours - t;
    const dt = Math.min(nextEmptyDt, nextResetDt, remainingHorizonDt);
    if (!Number.isFinite(dt) || dt <= EPS) break;

    const nextT = Math.min(horizonHours, t + dt);
    const actualDt = nextT - t;
    const activePoolDrain = Array.from(rates.values()).reduce((sum, r) => sum + r, 0);

    for (const s of simStates) {
      const rate = rates.get(s.account.id) ?? 0;
      if (rate > EPS && s.remaining > s.reserve + EPS) {
        s.remaining -= rate * actualDt;
        if (s.remaining <= s.reserve + EPS) {
          s.remaining = s.reserve;
          // A relay stopped by the reserve guard needs manual reactivation.
          if (s.reserve > 0) s.nextResetHours = null;
          firstEmptyAccount ??= {
            accountId: s.account.id,
            alias: s.account.alias,
            maskedLabel: s.account.maskedLabel,
            emptyAtHours: nextT,
            emptyAtMs: nowMs + nextT * HOUR_MS,
          };
        }
      }
      s.trace.push({
        timeHours: nextT,
        timestampMs: nowMs + nextT * HOUR_MS,
        remainingPercent: s.remaining * 100 / s.capacity,
        drainRatePerHour: rate * 100 / s.capacity,
      });
    }

    const preResetPool = poolTotal();
    futureCurve.push({
      timeHours: nextT,
      timestampMs: nowMs + nextT * HOUR_MS,
      remainingPercent: preResetPool,
      drainRatePerHour: activePoolDrain,
    });

    if (poolEmptyAtHours === null && preResetPool <= reservedPercent + EPS && poolCount > 0) {
      poolEmptyAtHours = nextT;
    }

    // Apply any resets scheduled at nextT.
    const resetting = simStates.filter(
      (s) => s.nextResetHours !== null && Math.abs(s.nextResetHours - nextT) <= EPS
    );

    if (resetting.length > 0) {
      const first = resetting[0]!;
      const accountRestoredPercent = (first.capacity - first.remaining) * 100 / first.capacity;
      const timestampMs = nowMs + nextT * HOUR_MS;
      for (const s of resetting) {
        s.remaining = s.capacity;
        s.nextResetHours = nextT + WEEK_HOURS;
      }
      const afterPool = poolTotal();
      const restoredPercent = afterPool - preResetPool;
      const identity = {
        accountId: first.account.id,
        alias: first.account.alias,
        maskedLabel: first.account.maskedLabel,
      };
      nextReset ??= { ...identity, resetAtMs: timestampMs, inHours: nextT, restoredPercent };
      if (restoredPercent > EPS) {
        resetEvents.push({
          ...identity,
          timeHours: nextT,
          timestampMs,
          beforePoolPercent: preResetPool,
          afterPoolPercent: afterPool,
          poolDeltaPercent: restoredPercent,
          accountRestoredPercent,
        });
      }
    }

    // Show both sides of each rate change at the same instant.
    rates = allocateDrainRates(simStates, effectiveBurnRatePerHour, routingPolicy);
    for (const s of simStates) {
      const prev = s.trace[s.trace.length - 1]!;
      const remainingPercent = s.remaining * 100 / s.capacity;
      const drainRatePerHour = (rates.get(s.account.id) ?? 0) * 100 / s.capacity;
      if (prev.drainRatePerHour !== drainRatePerHour || prev.remainingPercent !== remainingPercent) {
        s.trace.push({ ...prev, remainingPercent, drainRatePerHour });
      }
    }
    const postPoolDrain = Array.from(rates.values()).reduce((sum, r) => sum + r, 0);
    if (resetting.length > 0 || Math.abs(postPoolDrain - activePoolDrain) > EPS) {
      futureCurve.push({
        timeHours: nextT,
        timestampMs: nowMs + nextT * HOUR_MS,
        remainingPercent: poolTotal(),
        drainRatePerHour: postPoolDrain,
      });
    }

    t = nextT;
  }

  const futureById = new Map(simStates.map(state => [state.account.id, state.trace]));
  const accountTraces: AccountForecastTrace[] = accounts.map(account => ({
    accountId: account.id,
    alias: account.alias,
    maskedLabel: account.maskedLabel,
    pastCurve: pastTracesByAccount.get(account.id) ?? [],
    futureCurve: futureById.get(account.id) ?? [],
  }));

  return {
    provider,
    label: getProviderLabel(provider),
    color: getProviderColor(provider),
    accounts,
    activeAccountCount: poolCount,
    healthyAccountCount,
    exhaustedAccountCount,
    poolCapacityPercent,
    nowMs,
    routingPolicy,
    usageMultiplier: safeMultiplier,
    historySource,
    observedPointCount,
    currentPoolRemainingPercent,
    usableRemainingPercent,
    reservedPercent,
    baseBurnRatePerHour,
    effectiveBurnRatePerHour,
    poolEmptyAtHours,
    poolEmptyAtMs: poolEmptyAtHours === null ? null : nowMs + poolEmptyAtHours * HOUR_MS,
    firstEmptyAccount,
    nextReset,
    resetEvents,
    pastCurve,
    futureCurve,
    accountTraces,
  };
}

export function buildAllProviderForecasts(
  accounts: ForecastAccount[],
  options: Omit<BuildProviderPoolForecastOptions, 'provider' | 'accounts'>
): ProviderPoolForecast[] {
  const byProvider = new Map<ForecastProviderKey, ForecastAccount[]>();
  for (const acc of accounts) {
    const bucket = byProvider.get(acc.provider);
    if (bucket) {
      bucket.push(acc);
    } else {
      byProvider.set(acc.provider, [acc]);
    }
  }

  return Array.from(byProvider.entries())
    .sort(([a], [b]) => getProviderSortOrder(a) - getProviderSortOrder(b))
    .map(([provider, list]) =>
      buildProviderPoolForecast({
        ...options,
        provider,
        accounts: list,
      })
    );
}
