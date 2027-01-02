import { Document, parseDocument } from 'yaml';
import { getAuthFilePatchTarget } from '@/features/authFiles/model/credentialStatus';
import {
  authFilesApi,
  configApi,
  configFileApi,
  providersApi,
  type AuthFileStatusTarget,
} from '@/services/api';
import { useConfigStore } from '@/stores';
import type { AuthFileItem, GeminiKeyConfig, ProviderKeyConfig } from '@/types';
import type {
  ForecastAccount,
  PriorityMutationTarget,
  RoutingPolicy,
} from './forecastEngine';
import {
  clearQuotaForecastCache,
  type SessionAffinityRebindMode,
} from './quotaDataLoader';

export const ROUTING_STRATEGIES = [
  'soonest-reset-first',
  'fill-first',
  'round-robin',
  'weighted-round-robin',
] as const;

export const SESSION_AFFINITY_TTL_PRESETS = ['30m', '1h', '2h', '4h'] as const;

export const SESSION_AFFINITY_REBIND_MODES: readonly SessionAffinityRebindMode[] = [
  'quota',
  'any',
  'never',
];

export type RoutingControlState =
  | { phase: 'idle' }
  | { phase: 'updating-strategy' }
  | { phase: 'updating-affinity' }
  | { phase: 'updating-retry' }
  | { phase: 'updating-priority'; accountId: string };

export interface PlannedPriorityMutation {
  account: ForecastAccount;
  nextPriority: number;
}

export interface PriorityTier {
  index: number;
  priority: number;
  isPrimary: boolean;
  isServing: boolean;
  accounts: ForecastAccount[];
  shares: Record<string, number>;
}

export interface RoutingYamlPatch {
  sessionAffinity?: boolean;
  sessionAffinityTtl?: string;
  sessionAffinityRebindOn?: SessionAffinityRebindMode;
  requestRetry?: number;
  maxRetryCredentials?: number;
}

const EPS = 1e-6;

const resolveResetSortKey = (account: ForecastAccount, nowMs: number): number => {
  if (account.resetsAtMs !== null && Number.isFinite(account.resetsAtMs)) {
    const delta = account.resetsAtMs - nowMs;
    return delta > 0 ? delta : Number.POSITIVE_INFINITY;
  }
  return Number.POSITIVE_INFINITY;
};

const sortTierAccounts = (
  accounts: readonly ForecastAccount[],
  strategy: RoutingPolicy,
  nowMs: number
): ForecastAccount[] => {
  const arr = [...accounts];
  if (strategy === 'soonest-reset-first') {
    arr.sort((a, b) => {
      const aHealthy = a.remaining7d > EPS ? 0 : 1;
      const bHealthy = b.remaining7d > EPS ? 0 : 1;
      if (aHealthy !== bHealthy) return aHealthy - bHealthy;
      const aReset = resolveResetSortKey(a, nowMs);
      const bReset = resolveResetSortKey(b, nowMs);
      if (Math.abs(aReset - bReset) > 1000) return aReset - bReset;
      if (Math.abs(a.remaining7d - b.remaining7d) > EPS) return a.remaining7d - b.remaining7d;
      return a.id.localeCompare(b.id);
    });
    return arr;
  }

  if (strategy === 'fill-first') {
    arr.sort((a, b) => {
      const aHealthy = a.remaining7d > EPS ? 0 : 1;
      const bHealthy = b.remaining7d > EPS ? 0 : 1;
      if (aHealthy !== bHealthy) return aHealthy - bHealthy;
      if (Math.abs(a.remaining7d - b.remaining7d) > EPS) return a.remaining7d - b.remaining7d;
      return a.id.localeCompare(b.id);
    });
    return arr;
  }

  arr.sort((a, b) => a.id.localeCompare(b.id));
  return arr;
};

export const groupAccountsByPriorityTier = (
  accounts: readonly ForecastAccount[],
  strategy: RoutingPolicy,
  nowMs: number
): PriorityTier[] => {
  const activeAccounts = accounts.filter((acc) => !acc.disabled);
  if (activeAccounts.length === 0) return [];

  const uniquePriorities = Array.from(new Set(activeAccounts.map((acc) => acc.priority))).sort(
    (a, b) => b - a
  );

  // Serving tier = highest priority tier containing at least one non-exhausted account (fallback to top tier).
  const servingPriority =
    uniquePriorities.find((prio) =>
      activeAccounts.some((acc) => acc.priority === prio && acc.remaining7d > EPS)
    ) ?? uniquePriorities[0]!;

  return uniquePriorities.map((priority, idx) => {
    const items = sortTierAccounts(
      activeAccounts.filter((acc) => acc.priority === priority),
      strategy,
      nowMs
    );
    const isServing = priority === servingPriority;
    const shares: Record<string, number> = {};

    for (const item of items) {
      shares[item.id] = 0;
    }

    if (isServing && items.length > 0) {
      const healthy = items.filter((item) => item.remaining7d > EPS);
      const candidates = healthy.length > 0 ? healthy : items;

      if (strategy === 'soonest-reset-first' || strategy === 'fill-first') {
        shares[candidates[0]!.id] = 100;
      } else if (strategy === 'round-robin') {
        const eq = Math.floor(100 / candidates.length);
        let used = 0;
        candidates.forEach((item, i) => {
          const val = i === candidates.length - 1 ? 100 - used : eq;
          used += val;
          shares[item.id] = val;
        });
      } else {
        const totalWeight = candidates.reduce((sum, item) => sum + Math.max(1, item.weight || 1), 0);
        let used = 0;
        candidates.forEach((item, i) => {
          const val =
            i === candidates.length - 1
              ? 100 - used
              : Math.round((Math.max(1, item.weight || 1) / totalWeight) * 100);
          used += val;
          shares[item.id] = val;
        });
      }
    }

    return {
      index: idx + 1,
      priority,
      isPrimary: idx === 0,
      isServing,
      accounts: items,
      shares,
    };
  });
};

export const isExclusivePrimaryAccount = (
  poolAccounts: readonly ForecastAccount[],
  account: ForecastAccount
): boolean => {
  if (account.disabled || account.priority <= 0) return false;
  const activeAccounts = poolAccounts.filter((acc) => !acc.disabled);
  if (activeAccounts.length <= 1) return false;
  return activeAccounts.every(
    (other) => other.id === account.id || account.priority > other.priority
  );
};

export const planPrioritizeMutations = (
  poolAccounts: readonly ForecastAccount[],
  targetAccountId: string,
  pinnedPriority = 10
): PlannedPriorityMutation[] => {
  const target = poolAccounts.find((acc) => acc.id === targetAccountId);
  if (!target || !target.priorityTarget || target.disabled) {
    return [];
  }

  if (isExclusivePrimaryAccount(poolAccounts, target)) {
    return [{ account: target, nextPriority: 0 }];
  }

  const maxImmutablePriority = poolAccounts
    .filter((acc) => !acc.disabled && acc.id !== target.id && !acc.priorityTarget)
    .reduce((max, acc) => Math.max(max, acc.priority), 0);

  const targetNextPriority = Math.max(pinnedPriority, maxImmutablePriority + 1);
  const mutations: PlannedPriorityMutation[] = [];

  if (target.priority !== targetNextPriority) {
    mutations.push({ account: target, nextPriority: targetNextPriority });
  }

  for (const acc of poolAccounts) {
    if (acc.id !== target.id && !acc.disabled && acc.priorityTarget && acc.priority > 0) {
      mutations.push({ account: acc, nextPriority: 0 });
    }
  }

  return mutations;
};

export const planMoveAccountToPriority = (
  poolAccounts: readonly ForecastAccount[],
  accountId: string,
  target: number | 'new-standby',
  defaultPrimaryPriority = 10
): PlannedPriorityMutation[] => {
  const activeAccounts = poolAccounts.filter((acc) => !acc.disabled);
  const dragged = activeAccounts.find((acc) => acc.id === accountId);
  if (!dragged || !dragged.priorityTarget) return [];

  if (typeof target === 'number') {
    if (dragged.priority === target) return [];
    return [{ account: dragged, nextPriority: target }];
  }

  // Creating a new standby tier below all existing tiers without writing negative priorities.
  const minPriority = Math.min(...activeAccounts.map((acc) => acc.priority));
  if (minPriority > 0) {
    const standbyPriority = Math.max(0, minPriority - 10);
    return dragged.priority === standbyPriority
      ? []
      : [{ account: dragged, nextPriority: standbyPriority }];
  }

  // All lowest-tier accounts are already at P0: promote peers to P10 so the dragged account becomes P0 standby.
  const peers = activeAccounts.filter(
    (acc) => acc.id !== dragged.id && acc.priority === minPriority && Boolean(acc.priorityTarget)
  );
  if (peers.length === 0) return [];
  const mutations: PlannedPriorityMutation[] = peers.map((peer) => ({
    account: peer,
    nextPriority: defaultPrimaryPriority,
  }));
  if (dragged.priority !== 0) {
    mutations.push({ account: dragged, nextPriority: 0 });
  }
  return mutations;
};

export const patchRoutingConfigYaml = (rawYaml: string, patch: RoutingYamlPatch): string => {
  const doc = parseDocument(rawYaml);
  const targetDoc = doc.contents === null ? new Document({}) : doc;

  if (patch.sessionAffinity !== undefined) {
    targetDoc.setIn(['routing', 'session-affinity'], patch.sessionAffinity);
  }
  if (patch.sessionAffinityTtl !== undefined) {
    targetDoc.setIn(['routing', 'session-affinity-ttl'], patch.sessionAffinityTtl.trim());
  }
  if (patch.sessionAffinityRebindOn !== undefined) {
    targetDoc.setIn(['routing', 'session-affinity-rebind-on'], patch.sessionAffinityRebindOn);
  }
  if (patch.requestRetry !== undefined) {
    targetDoc.setIn(
      ['routing', 'retry', 'request-retry'],
      Math.max(0, Math.round(patch.requestRetry))
    );
  }
  if (patch.maxRetryCredentials !== undefined) {
    targetDoc.setIn(
      ['routing', 'retry', 'max-retry-credentials'],
      Math.max(0, Math.round(patch.maxRetryCredentials))
    );
  }

  return targetDoc.toString();
};

export const patchSessionAffinityInYaml = (rawYaml: string, enabled: boolean): string =>
  patchRoutingConfigYaml(rawYaml, { sessionAffinity: enabled });

export const buildAuthFileStatusTarget = (authFile: AuthFileItem): AuthFileStatusTarget =>
  getAuthFilePatchTarget(authFile);

type MutableProviderKey = Extract<PriorityMutationTarget, { kind: 'provider-key' }>['provider'];

const PROVIDER_KEY_PRIORITY_UPDATERS: Record<
  MutableProviderKey,
  (original: ProviderKeyConfig | GeminiKeyConfig, priority: number) => Promise<unknown>
> = {
  codex: (original, priority) =>
    providersApi.updateCodexConfig(original as ProviderKeyConfig, {
      ...(original as ProviderKeyConfig),
      priority,
    }),
  claude: (original, priority) =>
    providersApi.updateClaudeConfig(original as ProviderKeyConfig, {
      ...(original as ProviderKeyConfig),
      priority,
    }),
  xai: (original, priority) =>
    providersApi.updateXAIConfig(original as ProviderKeyConfig, {
      ...(original as ProviderKeyConfig),
      priority,
    }),
  gemini: (original, priority) =>
    providersApi.updateGeminiKey(original as GeminiKeyConfig, {
      ...(original as GeminiKeyConfig),
      priority,
    }),
};

export const applyAccountPriority = async (
  target: PriorityMutationTarget,
  priority: number
): Promise<void> => {
  if (target.kind === 'oauth') {
    await authFilesApi.patchFields(buildAuthFileStatusTarget(target.authFile), { priority });
  } else {
    await PROVIDER_KEY_PRIORITY_UPDATERS[target.provider](target.original, priority);
    useConfigStore.getState().clearCache();
  }
  clearQuotaForecastCache();
};

export const applyRoutingStrategy = async (strategy: RoutingPolicy): Promise<void> => {
  await configApi.updateRoutingStrategy(strategy);
  useConfigStore.getState().updateConfigValue('routing/strategy', strategy);
  useConfigStore.getState().clearCache();
  clearQuotaForecastCache();
};

export const applyRoutingYamlPatch = async (patch: RoutingYamlPatch): Promise<void> => {
  const rawYaml = await configFileApi.fetchConfigYaml();
  const nextYaml = patchRoutingConfigYaml(rawYaml, patch);
  await configFileApi.saveConfigYaml(nextYaml);
  useConfigStore.getState().clearCache();
  clearQuotaForecastCache();
};

export const applySessionAffinity = async (enabled: boolean): Promise<void> =>
  applyRoutingYamlPatch({ sessionAffinity: enabled });

export const applyRequestRetry = async (retryCount: number): Promise<void> => {
  const clamped = Math.max(0, Math.round(retryCount));
  await configApi.updateRequestRetry(clamped);
  useConfigStore.getState().clearCache();
  clearQuotaForecastCache();
};

export const applyMaxRetryCredentials = async (count: number): Promise<void> => {
  const clamped = Math.max(0, Math.round(count));
  await configApi.updateMaxRetryCredentials(clamped);
  useConfigStore.getState().clearCache();
  clearQuotaForecastCache();
};
