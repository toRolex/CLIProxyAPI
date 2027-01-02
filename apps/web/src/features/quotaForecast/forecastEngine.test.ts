import { cleanWeeklyHistory, computeWindowedBurnRate } from './weeklyBurn';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { accountQuotaSnapshotApi, authFilesApi, monitoringAnalyticsApi } from '@/services/api';
import { useConfigStore } from '@/stores';
import {
  buildProviderPoolForecast,
  getProviderColor,
  maskAccountLabel,
  normalizeProviderKey,
  type ForecastAccount,
} from './forecastEngine';
import {
  extractLiveQuotaFromStoreWindows,
  extractRemainingFromHeaderSnapshot,
  formatAccountErrorSummary,
  resolveEffectiveQuotaState,
  clearQuotaForecastCache,
  isCodexQuotaUnknown,
  loadLiveQuotaDataset,
} from './quotaDataLoader';

const HOUR_MS = 3_600_000;
const BASE_NOW_MS = Date.UTC(2026, 11, 25, 12, 0, 0);

const makeCodexAccounts = (): ForecastAccount[] => [
  {
    id: 'oauth:codex-titan.json:1',
    alias: 'rolex.titan@gmail.com',
    maskedLabel: maskAccountLabel('rolex.titan@gmail.com'),
    provider: 'codex',
    originNode: 'Titan local · OAuth',
    transport: 'oauth',
    websockets: true,
    sessionAffinity: true,
    priority: 0,
    weight: 1,
    disabled: false,
    remaining7d: 40,
    used7d: 60,
    remaining5h: 72,
    resetsAtMs: BASE_NOW_MS + 24 * HOUR_MS,
    cycleStartMs: BASE_NOW_MS - 144 * HOUR_MS,
    burnRatePerHour: 1.5,
    totalCalls: 420,
    totalTokens: 1_250_000,
    estimatedCostUsd: 8.4,
    lastErrorSummary: null,
    planType: 'plus',
    historyPoints: [
      { timestampMs: BASE_NOW_MS - 12 * HOUR_MS, remainingPercent: 58 },
      { timestampMs: BASE_NOW_MS - 6 * HOUR_MS, remainingPercent: 49 },
      { timestampMs: BASE_NOW_MS, remainingPercent: 40 },
    ],
    historySource: 'observed',
  },
  {
    id: 'apikey:codex:codex-kid',
    alias: 'codex-kid (cpa-…AFTE)',
    maskedLabel: maskAccountLabel('codex-kid (cpa-…AFTE)'),
    provider: 'codex',
    originNode: 'kiddeair-2 relay (:8316)',
    transport: 'api-key-relay',
    websockets: true,
    sessionAffinity: true,
    priority: 0,
    weight: 1,
    disabled: false,
    remaining7d: 80,
    used7d: 20,
    remaining5h: 90,
    resetsAtMs: BASE_NOW_MS + 72 * HOUR_MS,
    cycleStartMs: BASE_NOW_MS - 96 * HOUR_MS,
    burnRatePerHour: 0.5,
    totalCalls: 115,
    totalTokens: 320_000,
    estimatedCostUsd: 2.1,
    lastErrorSummary: null,
    planType: 'team',
    historyPoints: [
      { timestampMs: BASE_NOW_MS - 12 * HOUR_MS, remainingPercent: 86 },
      { timestampMs: BASE_NOW_MS, remainingPercent: 80 },
    ],
    historySource: 'observed',
  },
];

describe('forecastEngine', () => {
  it('maps provider colors strictly without painting Codex with Claude terracotta', () => {
    expect(getProviderColor('claude')).toBe('#e5896e');
    expect(getProviderColor('codex')).toBe('#88abf4');
    expect(getProviderColor('codex')).not.toBe('#e5896e');
    expect(getProviderColor('antigravity')).toBe('#a78bfa');
    expect(getProviderColor('gemini')).toBe('#38bdf8');
    expect(getProviderColor('xai')).toBe('#cbd5e1');
    expect(getProviderColor('kimi')).toBe('#38bdf8');
    expect(getProviderColor('other')).toBe('#94a3b8');

    expect(normalizeProviderKey('codex-api')).toBe('codex');
    expect(normalizeProviderKey('anthropic')).toBe('claude');
    expect(normalizeProviderKey('gemini-cli')).toBe('gemini');
    expect(normalizeProviderKey('grok')).toBe('xai');
  });

  it('simulates merged 2-account Codex pool under soonest-reset-first with exact sawtooth reset jump', () => {
    const forecast = buildProviderPoolForecast({
      provider: 'codex',
      accounts: makeCodexAccounts(),
      nowMs: BASE_NOW_MS,
      routingPolicy: 'soonest-reset-first',
      usageMultiplier: 1.0,
      pastDays: 7,
      futureDays: 10,
    });

    // Summed pool starts at 40 + 80 = 120% of 200%, combined burn = 1.5 + 0.5 = 2.0%/h.
    expect(forecast.activeAccountCount).toBe(2);
    expect(forecast.healthyAccountCount).toBe(2);
    expect(forecast.poolCapacityPercent).toBe(200);
    expect(forecast.currentPoolRemainingPercent).toBeCloseTo(120, 5);
    expect(forecast.effectiveBurnRatePerHour).toBeCloseTo(2.0, 5);
    expect(forecast.historySource).toBe('observed');

    // Soonest-reset account (Titan, 40% left, resets at +24h) drains at 2.0%/h -> empties at +20h.
    expect(forecast.firstEmptyAccount?.accountId).toBe('oauth:codex-titan.json:1');
    expect(forecast.firstEmptyAccount?.emptyAtHours).toBeCloseTo(20, 4);

    // At +24h, Titan resets from 0% -> 100% (+100% account restore, +100% summed pool jump).
    expect(forecast.nextReset?.accountId).toBe('oauth:codex-titan.json:1');
    expect(forecast.nextReset?.inHours).toBeCloseTo(24, 4);

    const firstReset = forecast.resetEvents[0];
    expect(firstReset).toBeDefined();
    expect(firstReset?.timeHours).toBeCloseTo(24, 4);
    expect(firstReset?.accountRestoredPercent).toBeCloseTo(100, 4);
    expect(firstReset?.poolDeltaPercent).toBeCloseTo(100, 4);

    // Under 1.0x burn (2%/h = 336%/wk > 200%/wk capacity):
    // 0..20h Titan drains 40->0; 20..24h Kid drains 80->72; 24h Titan resets->100 (next 192h);
    // 24..60h Kid drains 72->0; 60..72h Titan drains 100->76; 72h Kid resets->100 (next 240h);
    // 72..110h Titan drains 76->0; 110..160h Kid drains 100->0 -> both empty at t=160h!
    expect(forecast.poolEmptyAtHours).toBeCloseTo(160, 4);

    // At sustainable 0.5x burn (1.0%/h = 168%/wk < 200%/wk capacity), pool never empties in 10d.
    const sustainable = buildProviderPoolForecast({
      provider: 'codex',
      accounts: makeCodexAccounts(),
      nowMs: BASE_NOW_MS,
      routingPolicy: 'soonest-reset-first',
      usageMultiplier: 0.5,
      pastDays: 7,
      futureDays: 10,
    });
    expect(sustainable.poolEmptyAtHours).toBeNull();
  });

  it('detects pool exhaustion accurately under heavy swarm multiplier', () => {
    const forecast = buildProviderPoolForecast({
      provider: 'codex',
      accounts: makeCodexAccounts(),
      nowMs: BASE_NOW_MS,
      routingPolicy: 'soonest-reset-first',
      usageMultiplier: 4.0, // 8%/h combined drain -> 40% + 80% = 120% drains in 15h (before +24h reset)
      pastDays: 7,
      futureDays: 5,
    });

    expect(forecast.firstEmptyAccount?.emptyAtHours).toBeCloseTo(5, 4);
    expect(forecast.poolEmptyAtHours).toBeCloseTo(15, 4);
    expect(forecast.poolEmptyAtMs).toBe(BASE_NOW_MS + 15 * HOUR_MS);
  });

  it('restricts drain allocation to the highest priority tier before applying routing strategy', () => {
    const accounts = makeCodexAccounts();
    // Pin the later-resetting account (+72h, 80% remaining) to P10 while leaving +24h account at P0.
    accounts[0]!.priority = 0;
    accounts[1]!.priority = 10;

    const srfForecast = buildProviderPoolForecast({
      provider: 'codex',
      accounts,
      nowMs: BASE_NOW_MS,
      routingPolicy: 'soonest-reset-first',
      usageMultiplier: 1.0, // 2.0%/h combined burn
      pastDays: 7,
      futureDays: 10,
    });

    // Kid (80% remaining, P10) drains exclusively at 2.0%/h -> empties at +40h before Titan (P0) drains.
    expect(srfForecast.firstEmptyAccount?.accountId).toBe('apikey:codex:codex-kid');
    expect(srfForecast.firstEmptyAccount?.emptyAtHours).toBeCloseTo(40, 4);

    const rrForecast = buildProviderPoolForecast({
      provider: 'codex',
      accounts,
      nowMs: BASE_NOW_MS,
      routingPolicy: 'round-robin',
      usageMultiplier: 1.0,
      pastDays: 7,
      futureDays: 10,
    });

    // Under round-robin, only the top priority tier (Kid) drains until it empties at +40h.
    expect(rrForecast.firstEmptyAccount?.accountId).toBe('apikey:codex:codex-kid');
    expect(rrForecast.firstEmptyAccount?.emptyAtHours).toBeCloseTo(40, 4);
  });

  it('masks emails and long credentials safely by default', () => {
    expect(maskAccountLabel('rolex.titan@gmail.com')).toBe('ro***@g***.com');
    expect(maskAccountLabel('m:cpa-1234567890AFTE')).toBe('m:cp…AFTE');
  });

  it('extracts primary 10080-min weekly window without misreading zero-placeholder secondary as 100% remaining', () => {
    const exhaustedSnap = extractRemainingFromHeaderSnapshot({
      timestamp_ms: 1798133807668,
      header_quota_used_percent: 100,
      header_quota_recover_at_ms: 1798322566000,
      header_quota_plan_type: 'pro',
      response_metadata: {
        quota: {
          plan_type: 'pro',
          summary_window_kind: 'weekly',
          summary_window_source: 'primary',
          primary: {
            used_percent: 100,
            reset_at_ms: 1798322566000,
            reset_after_seconds: 188756,
            window_minutes: 10080,
          },
          secondary: {
            used_percent: 0,
            reset_after_seconds: 0,
            window_minutes: 0,
          },
          recover_at_ms: 1798322566000,
          used_percent: 100,
        },
      },
    });

    expect(exhaustedSnap.remaining7d).toBe(0);
    expect(exhaustedSnap.resetsAtMs).toBe(1798322566000);
    expect(exhaustedSnap.remaining5h).toBeNull();
    expect(exhaustedSnap.planType).toBe('pro');

    const rawJsonErr =
      '{"type":"error","status":429,"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","plan_type":"pro","resets_at":1798322565}}';
    expect(formatAccountErrorSummary(rawJsonErr)).toBe('Weekly limit reached (429)');
  });

  it('prefers fresher live wham/usage quota over stale exhausted snapshot and header telemetry', () => {
    const stale429At = BASE_NOW_MS - 12 * HOUR_MS;
    const liveQueryAt = BASE_NOW_MS;
    const newResetAt = BASE_NOW_MS + 7 * 24 * HOUR_MS;

    const liveSnap = extractLiveQuotaFromStoreWindows(
      [
        {
          id: 'weekly',
          label: 'Weekly',
          labelKey: 'codex_quota.weekly_limit',
          usedPercent: 0,
          resetAtMs: newResetAt,
          limitWindowSeconds: 604800,
        },
      ],
      liveQueryAt,
      'pro'
    );

    expect(liveSnap).not.toBeNull();
    expect(liveSnap?.remaining7d).toBe(100);
    expect(liveSnap?.resetsAtMs).toBe(newResetAt);

    const resolved = resolveEffectiveQuotaState({
      snapshot: {
        remaining7d: 0,
        resetsAtMs: BASE_NOW_MS + 18 * HOUR_MS,
        cycleStartMs: BASE_NOW_MS - 150 * HOUR_MS,
        remaining5h: null,
        planType: 'pro',
        observedAtMs: stale429At,
        stale: false,
      },
      header: {
        remaining7d: 0,
        resetsAtMs: BASE_NOW_MS + 18 * HOUR_MS,
        remaining5h: null,
        planType: 'pro',
        observedAtMs: stale429At,
      },
      fallback: {
        remaining7d: 0,
        resetsAtMs: BASE_NOW_MS + 18 * HOUR_MS,
        planType: 'pro',
      },
      live: liveSnap,
    });

    expect(resolved.usedLiveOverride).toBe(true);
    expect(resolved.remaining7d).toBe(100);
    expect(resolved.used7d).toBe(0);
    expect(resolved.resetsAtMs).toBe(newResetAt);
    expect(resolved.cycleStartMs).toBe(newResetAt - 7 * 24 * HOUR_MS);
  });
});

describe('Codex quota freshness', () => {
  const nowMs = BASE_NOW_MS;
  const minute = 60_000;
  const oauth = { nowMs, resetsAtMs: nowMs + HOUR_MS, requiresFreshPoll: false };

  it('keeps exhausted and standby OAuth readings until reset, with a 24h fallback', () => {
    const exhausted = { ...oauth, observedAtMs: nowMs - 93 * minute };
    const standby = { ...oauth, observedAtMs: nowMs - 48 * HOUR_MS };
    expect(isCodexQuotaUnknown(exhausted)).toBe(false);
    expect(isCodexQuotaUnknown(standby)).toBe(false);
    expect(isCodexQuotaUnknown({ ...exhausted, resetsAtMs: nowMs - 1 })).toBe(true);
    expect(isCodexQuotaUnknown({ ...exhausted, resetsAtMs: null })).toBe(false);
    expect(isCodexQuotaUnknown({ ...standby, resetsAtMs: null })).toBe(true);
    expect(isCodexQuotaUnknown({ ...oauth, observedAtMs: undefined })).toBe(true);
  });

  it('requires a kid relay poll no older than 15 minutes', () => {
    const relay = { ...oauth, requiresFreshPoll: true, observedAtMs: nowMs - 15 * minute };
    expect(isCodexQuotaUnknown(relay)).toBe(false);
    expect(isCodexQuotaUnknown({ ...relay, observedAtMs: relay.observedAtMs - 1 })).toBe(true);
    expect(isCodexQuotaUnknown({ ...relay, resetsAtMs: nowMs })).toBe(true);
  });

  it.each([
    [false, false], [true, false], [true, true],
  ])('handles missing OAuth headers (5h snapshot: %s, kid disabled: %s)', async (hasFiveHour, stopped) => {
    const config = useConfigStore.getState().config;
    onTestFinished(() => {
      vi.restoreAllMocks();
      useConfigStore.setState({ config });
      clearQuotaForecastCache();
    });
    vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    useConfigStore.setState({ config: {
      codexApiKeys: [{ apiKey: 'test-kid', baseUrl: 'http://localhost:8316', excludedModels: stopped ? ['*'] : [] }],
      claudeApiKeys: [],
    } });
    vi.spyOn(authFilesApi, 'list').mockResolvedValue({
      files: [{ name: 'local.json', provider: 'codex', authIndex: 'local' }],
    });
    vi.spyOn(accountQuotaSnapshotApi, 'query').mockResolvedValue({
      generated_at_ms: nowMs,
      items: hasFiveHour ? [{
        row_key: 'oauth:local.json:local', account_key: 'local', provider: 'codex',
        windows: [{
          provider_window_id: 'five-hour', window_kind: 'five_hour', window_mode: 'fixed',
          model_scope_kind: 'all', source: 'api_query', observed_at_ms: nowMs, stale: false,
          boundary_accuracy: 'exact', cycle_start_ms: nowMs - 3 * HOUR_MS, cycle_end_ms: nowMs + 2 * HOUR_MS,
          duration_seconds: 18_000, remaining_percent: 45,
        }],
      }] : [],
    });
    vi.spyOn(monitoringAnalyticsApi, 'getHeaderSnapshots').mockResolvedValue({
      generated_at_ms: nowMs, from_ms: nowMs - 14 * 24 * HOUR_MS, to_ms: nowMs, items: [],
    });
    vi.spyOn(monitoringAnalyticsApi, 'getAnalytics').mockResolvedValue({
      generated_at_ms: nowMs, granularity: 'hour',
    });
    const reset = nowMs + 149 * HOUR_MS - 21 * minute;
    vi.spyOn(monitoringAnalyticsApi, 'getWeeklyHistory').mockResolvedValue([
      { auth_index: 'local', points: [
        { timestamp_ms: nowMs - 93 * minute, remaining_percent: 0, reset_ms: reset },
      ] },
      { auth_index: 'relay:kid', points: [
        { timestamp_ms: nowMs, remaining_percent: 33, reset_ms: reset + 14 * minute },
      ] },
    ]);

    const { accounts } = await loadLiveQuotaDataset({
      managerServiceBase: 'https://test.invalid', managementKey: undefined, requestMonitoringAvailable: true,
    });
    const forecast = buildProviderPoolForecast({
      provider: 'codex', accounts, nowMs, burnWindowHours: 24, routingPolicy: 'soonest-reset-first',
    });
    expect(accounts[1]!.disabled).toBe(stopped);
    if (stopped) {
      expect(accounts[1]!.remaining7d).toBe(33);
      expect(forecast.poolCapacityPercent).toBe(100);
      expect(forecast.currentPoolRemainingPercent).toBe(0);
      expect(forecast.accountTraces[1].futureCurve).toEqual([]);
      return;
    }
    expect(forecast.activeAccountCount).toBe(2);
    expect(forecast.poolCapacityPercent).toBe(200);
    expect(forecast.currentPoolRemainingPercent).toBe(33);
    expect(accounts[0]!.remaining5h).toBe(hasFiveHour ? 45 : null);
    expect(accounts[0]!.burnRatesByWindow?.[24]).toBeCloseTo(5.17);
    expect(accounts[1]!.burnRatesByWindow?.[24]).toBeCloseTo(3.50);
    expect(forecast.effectiveBurnRatePerHour).toBeCloseTo(8.67);
    expect(accounts[1]!.reservePercent).toBe(1);
    expect(forecast.usableRemainingPercent).toBe(32);
    expect(forecast.poolEmptyAtHours).toBeCloseTo(3.69, 2);
    expect(forecast.nextReset).toMatchObject({ accountId: accounts[0]!.id, resetAtMs: reset });
    expect(forecast.resetEvents).toMatchObject([
      { accountId: accounts[0]!.id, timestampMs: reset, poolDeltaPercent: 100 },
    ]);
  });
});

describe('immutable pooled history', () => {
  const pool = (accounts: ForecastAccount[], nowMs = BASE_NOW_MS) =>
    buildProviderPoolForecast({ provider: 'codex', accounts, nowMs, routingPolicy: 'soonest-reset-first' });

  it('shows the original account before the relay has observations', () => {
    const accounts = makeCodexAccounts();
    accounts[1]!.historyPoints = [];
    const before = pool(accounts);
    expect(before.pastCurve.map(p => [p.remainingPercent, p.capacityPercent])).toEqual([
      [58, 100], [49, 100], [40, 100],
    ]);
    const joined = BASE_NOW_MS - 3 * HOUR_MS;
    accounts[1]!.historyPoints = [{ timestampMs: joined, remainingPercent: 98 }];
    const after = pool(accounts);
    expect(after.pastCurve.slice(0, 2)).toEqual(before.pastCurve.slice(0, 2));
    expect(after.pastCurve[2]).toMatchObject({
      timestampMs: joined, capacityPercent: 200, remainingPercent: 147, addedCapacity: 100,
      drainRatePerHour: 0,
    });
    expect(after.accountTraces[1]!.pastCurve[0]!.timestampMs).toBe(joined);
    expect(after.poolCapacityPercent).toBe(200);
  });

  it('does not erase readings when an account is later disabled', () => {
    const accounts = makeCodexAccounts();
    accounts[1]!.disabled = true;
    const forecast = pool(accounts);
    expect(forecast.pastCurve[0]).toMatchObject({ remainingPercent: 144, capacityPercent: 200 });
    expect(forecast.poolCapacityPercent).toBe(100);
    expect(forecast.currentPoolRemainingPercent).toBe(40);
  });

  it('keeps the same past total after a refresh, a depletion and a later sample', () => {
    const accounts = makeCodexAccounts();
    const t = BASE_NOW_MS - 6 * HOUR_MS;
    const before = pool(accounts).pastCurve.find(p => p.timestampMs === t);
    accounts[1]!.remaining7d = 0;
    accounts[1]!.historyPoints!.push({timestampMs: t + HOUR_MS, remainingPercent: 0});
    const after = pool(accounts, BASE_NOW_MS + HOUR_MS).pastCurve.find(p => p.timestampMs === t);
    expect(before?.remainingPercent).toBe(135);
    expect(after?.remainingPercent).toBe(before?.remainingPercent);
  });

  it('keeps only fresh readings across a reset without announcing another join', () => {
    const accounts = makeCodexAccounts();
    accounts[1]!.historyPoints![0]!.resetMs = BASE_NOW_MS - 8 * HOUR_MS;
    expect(pool(accounts).pastCurve.map(p => [p.remainingPercent, p.capacityPercent, p.gapBefore, p.addedCapacity])).toEqual([
      [144, 200, true, 0], [49, 100, true, 0], [120, 200, true, 0],
    ]);
  });

  it('counts an exhausted OAuth reading beyond day one until the weekly reset', () => {
    const accounts = makeCodexAccounts();
    accounts[0]!.historyPoints = [
      { timestampMs: BASE_NOW_MS - 5 * 24 * HOUR_MS, remainingPercent: 0, resetMs: BASE_NOW_MS },
    ];
    accounts[1]!.historyPoints = [
      { timestampMs: BASE_NOW_MS - HOUR_MS, remainingPercent: 33 },
      { timestampMs: BASE_NOW_MS, remainingPercent: 30 },
    ];
    expect(pool(accounts).pastCurve.slice(1)).toMatchObject([
      { remainingPercent: 33, capacityPercent: 200, incomplete: false },
      { remainingPercent: 30, capacityPercent: 100, incomplete: true },
    ]);
  });
});

it('interpolates across sparse observations straddling the burn window', () => {
  const samples = [
    { timestampMs: BASE_NOW_MS - 5 * HOUR_MS, remainingPercent: 90 },
    { timestampMs: BASE_NOW_MS - HOUR_MS, remainingPercent: 50 },
  ];
  const start = BASE_NOW_MS - 12 * HOUR_MS;
  // At the 3h cutoff the interpolated balance is 70%, followed by a 24 point drop.
  expect(computeWindowedBurnRate(samples, 46, 54, start, BASE_NOW_MS, 3)).toBe(8);
});

it('uses the full observed span when the last sample predates the burn window', () => {
  const samples = [{ timestampMs: BASE_NOW_MS - 5 * HOUR_MS, remainingPercent: 90 }];
  expect(computeWindowedBurnRate(samples, 60, 40, BASE_NOW_MS - 12 * HOUR_MS, BASE_NOW_MS, 3)).toBe(6);
});

it('uses the current cycle net drop across late replies at reset', () => {
  const start = BASE_NOW_MS - 5 * HOUR_MS;
  const samples = [6, 100, 6, 100, 6, 100, 77].map((remainingPercent, index) => ({
    timestampMs: index === 6 ? BASE_NOW_MS : start + (index - 1) * 1000,
    remainingPercent,
  }));
  expect(computeWindowedBurnRate(samples, 77, 23, start, BASE_NOW_MS, 24)).toBeCloseTo(4.6);
  expect(computeWindowedBurnRate([
    { timestampMs: BASE_NOW_MS - HOUR_MS, remainingPercent: 79 },
    { timestampMs: BASE_NOW_MS - 5000, remainingPercent: 75 },
    { timestampMs: BASE_NOW_MS, remainingPercent: 77 },
  ], 77, 23, start, BASE_NOW_MS, 1)).toBe(2);
});

it('excludes an unobserved relay from both capacity and depletion', () => {
  const [primary, relay] = makeCodexAccounts();
  const pool = buildProviderPoolForecast({
    provider: 'codex', accounts: [primary!, { ...relay!, quotaUnknown: true }],
    nowMs: BASE_NOW_MS, routingPolicy: 'soonest-reset-first',
  });
  expect(pool.poolCapacityPercent).toBe(100);
  expect(pool.currentPoolRemainingPercent).toBe(primary!.remaining7d);
  expect(pool.effectiveBurnRatePerHour).toBe(primary!.burnRatePerHour);
});

it('drops late pre-reset replies only when a rebound confirms the glitch', () => {
  const resetMs = BASE_NOW_MS + 7 * 24 * HOUR_MS;
  const readings = [100, 6, 100, 6, 100, 99].map((remainingPercent, i) => ({
    remainingPercent, resetMs, timestampMs: BASE_NOW_MS + i * 1000,
  }));
  expect(cleanWeeklyHistory(readings).map(p => p.remainingPercent)).toEqual([100, 100, 100, 99]);
});

it('removes a 9m18s post-reset dip confirmed by a same-cycle rebound 5m36s later', () => {
  const resetMs = BASE_NOW_MS + 7 * 24 * HOUR_MS;
  const readings = [
    { timestampMs: BASE_NOW_MS, remainingPercent: 100, resetMs },
    { timestampMs: BASE_NOW_MS + 558_000, remainingPercent: 6, resetMs },
    { timestampMs: BASE_NOW_MS + 894_000, remainingPercent: 100, resetMs },
    { timestampMs: BASE_NOW_MS + 960_000, remainingPercent: 6, resetMs },
  ];
  expect(cleanWeeklyHistory(readings).map(p => p.remainingPercent)).toEqual([100, 100, 6]);
});

it('marks a missing relay unknown, preserves a real zero and restores the measured 199% peak', () => {
  const [primary, kid] = makeCodexAccounts();
  const start = BASE_NOW_MS - 2 * HOUR_MS;
  primary!.historyPoints = [
    { timestampMs: start, remainingPercent: 100 },
    { timestampMs: start + HOUR_MS, remainingPercent: 99 },
    { timestampMs: BASE_NOW_MS, remainingPercent: 98 },
  ];
  kid!.historyPoints = [
    { timestampMs: start, remainingPercent: 0, validUntilMs: start + 900_000 },
    { timestampMs: start + HOUR_MS + 3000, remainingPercent: 100 },
  ];
  const f = buildProviderPoolForecast({provider:'codex', accounts:[primary!, kid!],
    nowMs:BASE_NOW_MS, routingPolicy:'soonest-reset-first'});
  expect(f.pastCurve[0]?.remainingPercent).toBe(100);
  expect(f.pastCurve.find(p => p.timestampMs === start + HOUR_MS)?.incomplete).toBe(true);
  expect(f.pastCurve.find(p => p.remainingPercent === 199)).toMatchObject({capacityPercent:200, gapBefore:true});
  expect(f.accountTraces[1]!.pastCurve.map(p=>p.remainingPercent)).toEqual([0,100,100]);
});

it('ignores late replies from an older weekly cycle and deduplicates the same instant', () => {
  const t = BASE_NOW_MS;
  const resetMs = t + 7 * 24 * HOUR_MS;
  const fresh = { timestampMs: t, remainingPercent: 100, resetMs };
  expect(cleanWeeklyHistory([fresh, {...fresh, resetMs: resetMs + 1000},
    { timestampMs: t + 1000, remainingPercent: 0, resetMs: resetMs - HOUR_MS },
  ]).map(p => p.remainingPercent)).toEqual([100]);
});

it('draws one pool history through sparse reports and joins the projection at now', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { SawtoothSvgChart } = await import('./SawtoothSvgChart');
  const accounts = makeCodexAccounts();
  const start = BASE_NOW_MS - 3 * HOUR_MS;
  accounts[0]!.historyPoints = [
    { timestampMs: start, remainingPercent: 14 },
    { timestampMs: start + HOUR_MS, remainingPercent: 99 },
    { timestampMs: start + 2 * HOUR_MS, remainingPercent: 80 },
  ];
  accounts[1]!.historyPoints = [
    { timestampMs: start, remainingPercent: 0, validUntilMs: start + 900_000 },
    { timestampMs: start + HOUR_MS + 3000, remainingPercent: 100 },
  ];
  const forecast = buildProviderPoolForecast({
    provider: 'codex', accounts, nowMs: BASE_NOW_MS, routingPolicy: 'soonest-reset-first',
  });
  const html = renderToStaticMarkup(createElement(SawtoothSvgChart, {
    forecast, mode: 'remaining', windowStartHours: -6, windowEndHours: 6,
    showAccounts: false, showEmails: false,
    labels: { now: 'Now', empty: 'Empty', recorded: 'Recorded', historyLine: 'History', projected: 'Projected',
      unknown: 'Unknown', firstReading: 'First', remaining: 'Remaining', drainRate: 'Rate', pinnedHint: 'Pinned' },
  }));
  const paths = [...html.matchAll(/<path d="([^"]+)"/g)].map(match => match[1]!);
  const [area, , history, projection] = paths;
  expect(history!.match(/M/g)).toHaveLength(1);
  expect(area!.match(/Z/g)).toHaveLength(1);
  expect(history).toContain('V29.05'); // 199% after the reset
  expect(history).toMatch(/L492.00,112.00$/);
  expect(projection).toMatch(/^M492.00,112.00/);
});

describe('capacity and usable quota', () => {
  const forecast = (accounts: ForecastAccount[]) =>
    buildProviderPoolForecast({
      provider: 'codex', accounts, nowMs: BASE_NOW_MS, routingPolicy: 'soonest-reset-first',
    });

  it('replays 421/450 in pool points while tracing Pro Max in its own percentages', () => {
    const [a, b] = makeCodexAccounts();
    const pool = forecast([
      { ...a, weight: 20, planType: 'pro', remaining7d: 96, burnRatePerHour: 0.2, historyPoints: [
        { timestampMs: BASE_NOW_MS - HOUR_MS, remainingPercent: 96 },
        { timestampMs: BASE_NOW_MS, remainingPercent: 96 },
      ] },
      { ...b, remaining7d: 100, burnRatePerHour: 0, historyPoints: [
        { timestampMs: BASE_NOW_MS - HOUR_MS, remainingPercent: 100 },
        { timestampMs: BASE_NOW_MS, remainingPercent: 100 },
      ] },
      { ...a, id: 'max', planType: 'Pro Max', priority: 5, remaining7d: 90,
        resetsAtMs: BASE_NOW_MS + 10 * HOUR_MS, burnRatePerHour: 1,
        historyPoints: [{ timestampMs: BASE_NOW_MS, remainingPercent: 90 }] },
    ]);
    expect(pool.poolCapacityPercent).toBe(450);
    expect(pool.currentPoolRemainingPercent).toBe(421);
    expect(pool.baseBurnRatePerHour).toBeCloseTo(2.7);
    expect(pool.pastCurve[1]).toMatchObject({ remainingPercent: 421, capacityPercent: 450, addedCapacity: 250 });
    expect(pool.nextReset?.restoredPercent).toBeCloseTo(52);
    expect(pool.resetEvents[0]).toMatchObject({ beforePoolPercent: 394, afterPoolPercent: 446 });
    const max = pool.accountTraces[2];
    expect(max.pastCurve[0].remainingPercent).toBe(90);
    expect(max.futureCurve[0].drainRatePerHour).toBeCloseTo(1.08);
    expect(max.futureCurve[1].remainingPercent).toBeCloseTo(79.2);
    expect(max.futureCurve[2].remainingPercent).toBe(100);
  });

  it('merges simultaneous resets, including a full account, into a single +22 jump', () => {
    const [a] = makeCodexAccounts();
    const pool = forecast([78, 100, 95, 100, 100, 100, 100].map((remaining7d, i) => ({
      ...a, id: String(i), remaining7d, burnRatePerHour: 0,
      resetsAtMs: BASE_NOW_MS + (i < 2 ? 16 * 60_000 : 100 * HOUR_MS),
    })));
    expect(pool.nextReset?.restoredPercent).toBe(22);
    expect(pool.resetEvents.filter(event => event.timeHours < 1)).toMatchObject([
      { beforePoolPercent: 673, afterPoolPercent: 695, poolDeltaPercent: 22 },
    ]);
    expect(forecast([{ ...a, remaining7d: 100, burnRatePerHour: 0 }]).nextReset?.restoredPercent).toBe(0);
  });

  it('stops kid at 1%, stays flat and resumes only on the primary reset', () => {
    const [a, kid] = makeCodexAccounts();
    const pool = forecast([
      { ...a, priority: 10, remaining7d: 4, resetsAtMs: BASE_NOW_MS + 10 * HOUR_MS },
      { ...kid, reservePercent: 1, remaining7d: 3, resetsAtMs: BASE_NOW_MS + 5 * HOUR_MS },
    ]);
    expect(pool.currentPoolRemainingPercent).toBe(7);
    expect(pool.usableRemainingPercent).toBe(6);
    expect(pool.reservedPercent).toBe(1);
    expect(pool.firstEmptyAccount).toMatchObject({ accountId: a.id, emptyAtHours: 2 });
    expect(pool.poolEmptyAtHours).toBe(3);
    expect(pool.nextReset).toMatchObject({ accountId: a.id, inHours: 10, restoredPercent: 100 });
    expect(pool.resetEvents.every(event => event.accountId === a.id)).toBe(true);
    expect(pool.futureCurve.filter(p => p.timeHours >= 3 && p.timeHours <= 10)
      .map(p => [p.timeHours, p.remainingPercent, p.drainRatePerHour])).toEqual([
      [3, 1, 2], [3, 1, 0], [10, 1, 0], [10, 101, 2],
    ]);
    const relay = pool.accountTraces[1].futureCurve;
    expect(relay.filter(p => p.timeHours === 2).map(p => p.drainRatePerHour)).toEqual([0, 2]);
    expect(relay.filter(p => p.timeHours >= 3).every(p => p.remainingPercent === 1)).toBe(true);
    expect(pool.accountTraces[0].futureCurve.filter(p => p.timeHours === 10)
      .map(p => p.drainRatePerHour)).toEqual([0, 2]);
    const stopped = forecast([{ ...kid, reservePercent: 1, remaining7d: 0.5 }]);
    expect(stopped.nextReset).toBeNull();
    expect(stopped.reservedPercent).toBe(0.5);
    expect(stopped.poolEmptyAtHours).toBe(0);
  });
});

it.each([1, 3, 6] as const)('counts both sides of a reset once over %ih', hours => {
  const start = BASE_NOW_MS - HOUR_MS / 2;
  const next = start + 168 * HOUR_MS;
  const samples = [
    { timestampMs: start + 5_000, remainingPercent: 98, resetMs: next },
    { timestampMs: start - 1_000, remainingPercent: 6, resetMs: start },
    { timestampMs: BASE_NOW_MS - hours * HOUR_MS, remainingPercent: 18, resetMs: start },
    { timestampMs: start + 6_000, remainingPercent: 6, resetMs: start },
    { timestampMs: start + 7_000, remainingPercent: 97, resetMs: next },
  ];
  expect(computeWindowedBurnRate(samples, 94, 6, start, BASE_NOW_MS, hours)).toBeCloseTo(18 / hours);
});

it('does not manufacture a recent burn rate from an older cycle average', () => {
  expect(computeWindowedBurnRate([], 50, 50, BASE_NOW_MS - 48 * HOUR_MS, BASE_NOW_MS, 3)).toBe(0);
});

it('replays multiple early weekly resets without treating late replies or clock drift as resets', () => {
  const now = Date.UTC(2026, 11, 27, 8, 23);
  const first = now - 2 * HOUR_MS;
  const second = now - HOUR_MS;
  const oldEnd = Date.UTC(2027, 0, 2, 13, 48);
  const firstEnd = first + 168 * HOUR_MS;
  const secondEnd = second + 168 * HOUR_MS;
  const samples = [
    { timestampMs: now - 3 * HOUR_MS, remainingPercent: 27, resetMs: oldEnd },
    { timestampMs: first - 1_000, remainingPercent: 7, resetMs: oldEnd },
    { timestampMs: first, remainingPercent: 99, resetMs: firstEnd },
    { timestampMs: first + 500, remainingPercent: 6, resetMs: oldEnd },
    { timestampMs: first + 60_000, remainingPercent: 97, resetMs: firstEnd + 30_000 },
    { timestampMs: second - 1_000, remainingPercent: 94, resetMs: firstEnd },
    { timestampMs: second, remainingPercent: 100, resetMs: secondEnd },
    { timestampMs: second + 30_000, remainingPercent: 7, resetMs: secondEnd },
    { timestampMs: second + 90_000, remainingPercent: 99, resetMs: secondEnd },
  ];
  // Net usage is 20 + 6 + 4 points even when the first deadline was days away.
  expect(computeWindowedBurnRate(samples, 96, 4, second, now, 3)).toBeCloseTo(10);
  expect(computeWindowedBurnRate(samples, 96, 4, null, now, 3)).toBeCloseTo(10);
});

it('uses the selected window and capacity for observed drain across a reset', () => {
  const [account] = makeCodexAccounts();
  const start = BASE_NOW_MS - HOUR_MS;
  const historyPoints = [
    { timestampMs: BASE_NOW_MS - 3 * HOUR_MS, remainingPercent: 30, resetMs: start },
    { timestampMs: start - 500, remainingPercent: 9, resetMs: start },
    { timestampMs: start, remainingPercent: 100, resetMs: start + 168 * HOUR_MS },
    { timestampMs: BASE_NOW_MS, remainingPercent: 97, resetMs: start + 168 * HOUR_MS },
  ];
  const observed = (burnWindowHours: 1 | 3) => {
    const forecast = buildProviderPoolForecast({
      provider: 'codex', nowMs: BASE_NOW_MS, routingPolicy: 'soonest-reset-first',
      accounts: [{ ...account, historyPoints, planType: 'pro_max', remaining7d: 97 }],
      burnWindowHours,
    });
    return forecast.pastCurve[forecast.pastCurve.length - 1]!.drainRatePerHour;
  };
  expect(observed(3)).toBeCloseTo(20);
  expect(observed(1)).toBeCloseTo(7.5);
});
