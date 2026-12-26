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
import { clearQuotaForecastCache } from './quotaDataLoader';

export const ROUTING_STRATEGIES = [
  'soonest-reset-first',
  'fill-first',
  'round-robin',
  'weighted-round-robin',
] as const;

export type RoutingControlState =
  | { phase: 'idle' }
  | { phase: 'updating-strategy' }
  | { phase: 'updating-affinity' }
  | { phase: 'updating-priority'; accountId: string };

export interface PlannedPriorityMutation {
  account: ForecastAccount;
  nextPriority: number;
}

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

export const patchSessionAffinityInYaml = (rawYaml: string, enabled: boolean): string => {
  const doc = parseDocument(rawYaml);
  if (doc.contents === null) {
    return new Document({ routing: { 'session-affinity': enabled } }).toString();
  }
  doc.setIn(['routing', 'session-affinity'], enabled);
  return doc.toString();
};

export const buildAuthFileStatusTarget = (authFile: AuthFileItem): AuthFileStatusTarget =>
  getAuthFilePatchTarget(authFile);

type MutableProviderKey = Extract<PriorityMutationTarget, { kind: 'provider-key' }>['provider'];

const PROVIDER_KEY_PRIORITY_UPDATERS: Record<
  MutableProviderKey,
  (original: ProviderKeyConfig | GeminiKeyConfig, priority: number) => Promise<void>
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

export const applySessionAffinity = async (enabled: boolean): Promise<void> => {
  const rawYaml = await configFileApi.fetchConfigYaml();
  const nextYaml = patchSessionAffinityInYaml(rawYaml, enabled);
  await configFileApi.saveConfigYaml(nextYaml);
  useConfigStore.getState().clearCache();
  clearQuotaForecastCache();
};
