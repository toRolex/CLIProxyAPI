import { describe, expect, it } from 'vitest';
import { maskAccountLabel, type ForecastAccount } from './forecastEngine';
import {
  stripSensitiveFieldsForSessionCache,
  type LiveQuotaDataset,
} from './quotaDataLoader';
import {
  isExclusivePrimaryAccount,
  patchSessionAffinityInYaml,
  planPrioritizeMutations,
} from './routingControls';

const makeAccount = (
  id: string,
  overrides: Partial<ForecastAccount> = {}
): ForecastAccount => ({
  id,
  alias: `${id}@example.com`,
  maskedLabel: maskAccountLabel(`${id}@example.com`),
  provider: 'codex',
  originNode: 'Titan local · OAuth',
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
  resetsAtMs: null,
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
        original: { apiKey: 'sk-secret-key-1234', baseUrl: 'http://127.0.0.1:8316' },
      },
    });

    // First click on A pins A -> 10.
    expect(isExclusivePrimaryAccount([a, b], a)).toBe(false);
    const pinA = planPrioritizeMutations([a, b], a.id);
    expect(pinA).toEqual([{ account: a, nextPriority: 10 }]);

    // After A is pinned at P10, clicking B pins B -> 10 and resets A -> 0.
    const aPinned = { ...a, priority: 10 };
    expect(isExclusivePrimaryAccount([aPinned, b], aPinned)).toBe(true);
    const switchToB = planPrioritizeMutations([aPinned, b], b.id);
    expect(switchToB).toEqual([
      { account: b, nextPriority: 10 },
      { account: aPinned, nextPriority: 0 },
    ]);

    // Clicking B again when B is already the exclusive primary equalizes B -> 0.
    const bPinned = { ...b, priority: 10 };
    expect(isExclusivePrimaryAccount([a, bPinned], bPinned)).toBe(true);
    const resetB = planPrioritizeMutations([a, bPinned], bPinned.id);
    expect(resetB).toEqual([{ account: bPinned, nextPriority: 0 }]);
  });

  it('beats non-mutable accounts with higher priority when pinning a mutable account', () => {
    const mutable = makeAccount('mutable', { priority: 0 });
    const immutable = makeAccount('immutable', { priority: 12, priorityTarget: undefined });

    const plan = planPrioritizeMutations([mutable, immutable], mutable.id);
    expect(plan).toEqual([{ account: mutable, nextPriority: 13 }]);
  });

  it('patches routing.session-affinity in YAML while preserving comments and sibling keys', () => {
    const rawYaml = [
      '# Top-level comment',
      'port: 8317',
      'routing:',
      '  # Keep strategy untouched',
      '  strategy: soonest-reset-first',
      '  session-affinity: true',
      '  session-affinity-rebind-on:',
      '    - 429',
      'debug: false',
      '',
    ].join('\n');

    const disabledYaml = patchSessionAffinityInYaml(rawYaml, false);
    expect(disabledYaml).toContain('# Top-level comment');
    expect(disabledYaml).toContain('# Keep strategy untouched');
    expect(disabledYaml).toContain('strategy: soonest-reset-first');
    expect(disabledYaml).toContain('session-affinity: false');
    expect(disabledYaml).toContain('session-affinity-rebind-on:');
    expect(disabledYaml).toContain('- 429');
    expect(disabledYaml).toContain('debug: false');

    const reenabledYaml = patchSessionAffinityInYaml(disabledYaml, true);
    expect(reenabledYaml).toContain('session-affinity: true');
    expect(reenabledYaml).toContain('strategy: soonest-reset-first');

    const createdYaml = patchSessionAffinityInYaml('port: 8317\n', true);
    expect(createdYaml).toContain('port: 8317');
    expect(createdYaml).toContain('session-affinity: true');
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
            original: { apiKey: 'sk-live-secret-never-persist', baseUrl: 'http://127.0.0.1:8316' },
          },
        }),
      ],
      routing: {
        strategyLabel: 'soonest-reset-first',
        routingPolicy: 'soonest-reset-first',
        sessionAffinity: true,
        websocketsEnabledCount: 2,
        totalAccountCount: 2,
      },
      fetchedAtMs: 1_700_000_000_000,
      warnings: [],
    };

    const stripped = stripSensitiveFieldsForSessionCache(dataset);
    expect(stripped.accounts).toHaveLength(2);
    expect(stripped.accounts[0]!.priorityTarget).toBeUndefined();
    expect(stripped.accounts[1]!.priorityTarget).toBeUndefined();
    expect(JSON.stringify(stripped)).not.toContain('sk-live-secret-never-persist');

    // Original in-memory dataset remains intact for live mutations.
    expect(dataset.accounts[1]!.priorityTarget?.kind).toBe('provider-key');
  });
});
