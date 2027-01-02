import { describe, expect, it } from 'vitest';
import { maskAccountLabel, type ForecastAccount } from './forecastEngine';
import {
  stripSensitiveFieldsForSessionCache,
  type LiveQuotaDataset,
} from './quotaDataLoader';
import {
  groupAccountsByPriorityTier,
  isExclusivePrimaryAccount,
  patchRoutingConfigYaml,
  patchSessionAffinityInYaml,
  planMoveAccountToPriority,
  planPrioritizeMutations,
} from './routingControls';

const NOW_MS = 1_700_000_000_000;
const HOUR_MS = 3_600_000;

const makeAccount = (
  id: string,
  overrides: Partial<ForecastAccount> = {}
): ForecastAccount => ({
  id,
  alias: `${id}@example.com`,
  maskedLabel: maskAccountLabel(`${id}@example.com`),
  provider: 'codex',
  originNode: 'OAuth · Titan local',
  transport: 'oauth',
  websockets: true,
  sessionAffinity: true,
  priority: 0,
  weight: 1,
  disabled: false,
  priorityTarget: {
    kind: 'oauth',
    authFile: { name: `${id}.json`, provider: 'codex' },
  },
  remaining7d: 80,
  used7d: 20,
  remaining5h: 90,
  resetsAtMs: NOW_MS + 48 * HOUR_MS,
  cycleStartMs: null,
  burnRatePerHour: 1,
  totalCalls: 10,
  totalTokens: 1000,
  estimatedCostUsd: 0.1,
  lastErrorSummary: null,
  planType: 'plus',
  ...overrides,
});

describe('routingControls', () => {
  it('plans clean P10/P0 priority transitions without creeping upward and equalizes on second click', () => {
    const a = makeAccount('acct-a', { priority: 0 });
    const b = makeAccount('acct-b', {
      priority: 0,
      transport: 'api-key-relay',
      priorityTarget: {
        kind: 'provider-key',
        provider: 'codex',
        original: { apiKey: 'sk-secret-key-1234', baseUrl: 'http://100.66.58.80:8317/v1' },
      },
    });

    expect(isExclusivePrimaryAccount([a, b], a)).toBe(false);
    expect(planPrioritizeMutations([a, b], a.id)).toEqual([{ account: a, nextPriority: 10 }]);

    const aPinned = { ...a, priority: 10 };
    expect(isExclusivePrimaryAccount([aPinned, b], aPinned)).toBe(true);
    expect(planPrioritizeMutations([aPinned, b], b.id)).toEqual([
      { account: b, nextPriority: 10 },
      { account: aPinned, nextPriority: 0 },
    ]);

    const bPinned = { ...b, priority: 10 };
    expect(isExclusivePrimaryAccount([a, bPinned], bPinned)).toBe(true);
    expect(planPrioritizeMutations([a, bPinned], bPinned.id)).toEqual([
      { account: bPinned, nextPriority: 0 },
    ]);
  });

  it('beats non-mutable accounts with higher priority when pinning a mutable account', () => {
    const mutable = makeAccount('mutable', { priority: 0 });
    const immutable = makeAccount('immutable', { priority: 12, priorityTarget: undefined });

    expect(planPrioritizeMutations([mutable, immutable], mutable.id)).toEqual([
      { account: mutable, nextPriority: 13 },
    ]);
  });

  it('groups accounts into descending priority tiers and computes traffic shares per strategy', () => {
    const a = makeAccount('acct-a', {
      priority: 10,
      remaining7d: 100,
      resetsAtMs: NOW_MS + 168 * HOUR_MS,
      weight: 3,
    });
    const b = makeAccount('acct-b', {
      priority: 0,
      remaining7d: 60,
      resetsAtMs: NOW_MS + 161 * HOUR_MS,
      weight: 1,
    });

    const tiered = groupAccountsByPriorityTier([a, b], 'soonest-reset-first', NOW_MS);
    expect(tiered).toHaveLength(2);
    expect(tiered[0]!.priority).toBe(10);
    expect(tiered[0]!.isServing).toBe(true);
    expect(tiered[0]!.shares[a.id]).toBe(100);
    expect(tiered[1]!.priority).toBe(0);
    expect(tiered[1]!.isServing).toBe(false);
    expect(tiered[1]!.shares[b.id]).toBe(0);

    // Equal tier with soonest-reset-first picks acct-b (resets sooner: 161h < 168h).
    const sameTier = groupAccountsByPriorityTier(
      [{ ...a, priority: 0 }, b],
      'soonest-reset-first',
      NOW_MS
    );
    expect(sameTier).toHaveLength(1);
    expect(sameTier[0]!.accounts[0]!.id).toBe(b.id);
    expect(sameTier[0]!.shares[b.id]).toBe(100);
    expect(sameTier[0]!.shares[a.id]).toBe(0);

    // Equal tier with round-robin splits 50/50.
    const rr = groupAccountsByPriorityTier([{ ...a, priority: 0 }, b], 'round-robin', NOW_MS);
    expect(rr[0]!.shares[a.id]).toBe(50);
    expect(rr[0]!.shares[b.id]).toBe(50);

    // Equal tier with weighted-round-robin splits 75/25 for weights 3:1.
    const wrr = groupAccountsByPriorityTier(
      [{ ...a, priority: 0 }, b],
      'weighted-round-robin',
      NOW_MS
    );
    expect(wrr[0]!.shares[a.id]).toBe(75);
    expect(wrr[0]!.shares[b.id]).toBe(25);
  });

  it('plans drag-and-drop moves across tiers and creates non-negative standby tiers from P0', () => {
    const a = makeAccount('acct-a', { priority: 10 });
    const b = makeAccount('acct-b', { priority: 0 });

    // Dragging acct-b into Tier 1 (P10) moves only acct-b to P10.
    expect(planMoveAccountToPriority([a, b], b.id, 10)).toEqual([
      { account: b, nextPriority: 10 },
    ]);

    // When both are at P0 and user drops acct-b onto "new-standby", promote peer acct-a to P10 (no negatives!).
    const a0 = { ...a, priority: 0 };
    expect(planMoveAccountToPriority([a0, b], b.id, 'new-standby')).toEqual([
      { account: a0, nextPriority: 10 },
    ]);
  });

  it('patches all routing YAML fields while preserving comments and sibling keys', () => {
    const rawYaml = [
      '# Top-level comment',
      'port: 8317',
      'routing:',
      '  # Keep strategy untouched',
      '  strategy: soonest-reset-first',
      '  session-affinity: true',
      '  session-affinity-ttl: 2h',
      '  session-affinity-subagents: true',
      '  session-affinity-rebind-on: quota',
      '  retry:',
      '    request-retry: 2',
      '    max-retry-credentials: 0',
      '    max-retry-interval: 30',
      'debug: false',
      '',
    ].join('\n');

    const patched = patchRoutingConfigYaml(rawYaml, {
      sessionAffinity: true,
      sessionAffinityTtl: '4h',
      sessionAffinityRebindOn: 'any',
      requestRetry: 3,
      maxRetryCredentials: 2,
    });

    expect(patched).toContain('# Top-level comment');
    expect(patched).toContain('# Keep strategy untouched');
    expect(patched).toContain('strategy: soonest-reset-first');
    expect(patched).toContain('session-affinity: true');
    expect(patched).toContain('session-affinity-ttl: 4h');
    expect(patched).toContain('session-affinity-subagents: true');
    expect(patched).toContain('session-affinity-rebind-on: any');
    expect(patched).toContain('request-retry: 3');
    expect(patched).toContain('max-retry-credentials: 2');
    expect(patched).toContain('max-retry-interval: 30');
    expect(patched).toContain('debug: false');

    // Backward-compatible wrapper still works.
    const disabled = patchSessionAffinityInYaml(rawYaml, false);
    expect(disabled).toContain('session-affinity: false');
    expect(disabled).toContain('session-affinity-ttl: 2h');
  });

  it('strips priorityTarget (and embedded API keys) before persisting dataset to sessionStorage', () => {
    const dataset: LiveQuotaDataset = {
      accounts: [
        makeAccount('oauth-1'),
        makeAccount('key-1', {
          transport: 'api-key-relay',
          priorityTarget: {
            kind: 'provider-key',
            provider: 'codex',
            original: { apiKey: 'sk-live-secret-never-persist', baseUrl: 'http://100.66.58.80:8317/v1' },
          },
        }),
      ],
      routing: {
        strategyLabel: 'soonest-reset-first',
        routingPolicy: 'soonest-reset-first',
        sessionAffinity: true,
        sessionAffinityTtl: '2h',
        sessionAffinityRebindOn: 'quota',
        requestRetry: 2,
        maxRetryCredentials: 0,
        availableModels: ['gpt-5.4'],
        websocketsEnabledCount: 2,
        totalAccountCount: 2,
      },
      fetchedAtMs: NOW_MS,
      warnings: [],
    };

    const stripped = stripSensitiveFieldsForSessionCache(dataset);
    expect(stripped.accounts).toHaveLength(2);
    expect(stripped.accounts[0]!.priorityTarget).toBeUndefined();
    expect(stripped.accounts[1]!.priorityTarget).toBeUndefined();
    expect(JSON.stringify(stripped)).not.toContain('sk-live-secret-never-persist');
    expect(dataset.accounts[1]!.priorityTarget?.kind).toBe('provider-key');
  });
});
