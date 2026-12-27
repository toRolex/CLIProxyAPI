import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { usePanelFeatureAvailability } from '@/hooks/usePanelFeatureAvailability';
import { useAuthStore, useQuotaStore } from '@/stores';
import {
  buildAllProviderForecasts,
  getProviderColor,
  getProviderLabel,
  normalizeProviderKey,
  type BurnWindowHours,
  type ForecastAccount,
  type ForecastProviderKey,
  type ProviderPoolForecast,
  type RoutingPolicy,
} from './forecastEngine';
import {
  getCachedQuotaDataset,
  isQuotaDatasetFresh,
  loadLiveQuotaDataset,
  type LiveQuotaDataset,
  type SessionAffinityRebindMode,
} from './quotaDataLoader';
import {
  ROUTING_STRATEGIES,
  SESSION_AFFINITY_REBIND_MODES,
  SESSION_AFFINITY_TTL_PRESETS,
  applyAccountPriority,
  applyMaxRetryCredentials,
  applyRequestRetry,
  applyRoutingStrategy,
  applyRoutingYamlPatch,
  groupAccountsByPriorityTier,
  isExclusivePrimaryAccount,
  planMoveAccountToPriority,
  planPrioritizeMutations,
  type PlannedPriorityMutation,
  type RoutingControlState,
} from './routingControls';
import { SawtoothSvgChart, type ForecastChartMode } from './SawtoothSvgChart';
import styles from './QuotaForecastPage.module.scss';

const BURN_WINDOWS: readonly BurnWindowHours[] = [1, 3, 6, 24];
const DEFAULT_PAST_VIEW_HOURS = 4 * 24;
const DEFAULT_FUTURE_VIEW_HOURS = 7 * 24;
const PAN_STEP_HOURS = 3 * 24;
const MIN_VIEW_START_HOURS = -7 * 24;
const MAX_VIEW_END_HOURS = 10 * 24;

interface UsageMultiplierOption {
  value: number;
  labelKey: string;
  fallback: string;
}

const USAGE_MULTIPLIERS: readonly UsageMultiplierOption[] = [
  { value: 0.6, labelKey: 'quota_forecast.multiplier_light', fallback: 'Light (0.6×)' },
  { value: 1.0, labelKey: 'quota_forecast.multiplier_same', fallback: 'Current (1.0×)' },
  { value: 1.5, labelKey: 'quota_forecast.multiplier_heavy', fallback: 'Heavy (1.5×)' },
  { value: 2.2, labelKey: 'quota_forecast.multiplier_swarm', fallback: 'Swarm (2.2×)' },
];

const formatDurationHours = (hours: number): string => {
  if (hours <= 0.05) return '0h';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${hours.toFixed(hours < 10 ? 1 : 0)}h`;
  const days = Math.floor(hours / 24);
  const remH = Math.round(hours - days * 24);
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
};

const formatResetClock = (timestampMs: number | null, nowMs: number): string => {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '—';
  const diffHours = (timestampMs - nowMs) / 3_600_000;
  const date = new Date(timestampMs);
  const clock = date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  if (diffHours <= 0) return clock;
  return `${formatDurationHours(diffHours)} · ${clock}`;
};

// Persist filter choices across tab switches in memory so returning feels instantaneous.
const persistedUiState: {
  selectedProvider: ForecastProviderKey | 'all';
  selectedModel: string;
  chartMode: ForecastChartMode;
  burnWindow: BurnWindowHours;
  usageMultiplier: number;
  showEmails: boolean;
  panOffsetHours: number;
} = {
  selectedProvider: 'all',
  selectedModel: '',
  chartMode: 'remaining',
  burnWindow: 24,
  usageMultiplier: 1.0,
  showEmails: false,
  panOffsetHours: 0,
};

export function QuotaForecastPage() {
  const { t } = useTranslation();
  const managementKey = useAuthStore((state) => state.managementKey);
  const featureAvailability = usePanelFeatureAvailability();
  const codexQuotaStore = useQuotaStore((state) => state.codexQuota);
  const claudeQuotaStore = useQuotaStore((state) => state.claudeQuota);

  const quotaStoreFingerprint = useMemo(() => {
    const parts: string[] = [];
    for (const [key, item] of Object.entries(codexQuotaStore)) {
      if (item?.status === 'success' && item.observedFromUsageHeaders !== true) {
        parts.push(`cx:${key}:${item.fetchedAtMs ?? item.observedAtMs ?? 0}`);
      }
    }
    for (const [key, item] of Object.entries(claudeQuotaStore)) {
      if (item?.status === 'success') {
        parts.push(`cl:${key}:${item.fetchedAtMs ?? 0}`);
      }
    }
    return parts.sort().join('|');
  }, [codexQuotaStore, claudeQuotaStore]);
  const lastQuotaFingerprintRef = useRef(quotaStoreFingerprint);

  const initialCached = getCachedQuotaDataset(
    featureAvailability.managerServiceBase,
    featureAvailability.requestMonitoringAvailable
  );

  const [dataset, setDataset] = useState<LiveQuotaDataset | null>(initialCached);
  const [loading, setLoading] = useState(!initialCached);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [routingControl, setRoutingControl] = useState<RoutingControlState>({ phase: 'idle' });
  const [routingError, setRoutingError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverZone, setDragOverZone] = useState<string | null>(null);

  const [selectedProvider, setSelectedProvider] = useState<ForecastProviderKey | 'all'>(
    persistedUiState.selectedProvider
  );
  const [selectedModel, setSelectedModel] = useState<string>(persistedUiState.selectedModel);
  const [showAccounts, setShowAccounts] = useState(false);
  const [chartMode, setChartMode] = useState<ForecastChartMode>(persistedUiState.chartMode);
  const [burnWindow, setBurnWindow] = useState<BurnWindowHours>(persistedUiState.burnWindow);
  const [usageMultiplier, setUsageMultiplier] = useState<number>(persistedUiState.usageMultiplier);
  const [showEmails, setShowEmails] = useState<boolean>(persistedUiState.showEmails);
  const [panOffsetHours, setPanOffsetHours] = useState<number>(persistedUiState.panOffsetHours);

  useEffect(() => {
    persistedUiState.selectedProvider = selectedProvider;
    persistedUiState.selectedModel = selectedModel;
    persistedUiState.chartMode = chartMode;
    persistedUiState.burnWindow = burnWindow;
    persistedUiState.usageMultiplier = usageMultiplier;
    persistedUiState.showEmails = showEmails;
    persistedUiState.panOffsetHours = panOffsetHours;
  }, [
    selectedProvider,
    selectedModel,
    chartMode,
    burnWindow,
    usageMultiplier,
    showEmails,
    panOffsetHours,
  ]);

  const mountedRef = useRef(true);
  const toastTimerRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setToastMessage(null);
      }
    }, 2200);
  }, []);

  const computeQuotaStoreFingerprint = useCallback(() => {
    const store = useQuotaStore.getState();
    const parts: string[] = [];
    for (const [key, item] of Object.entries(store.codexQuota)) {
      if (item?.status === 'success' && item.observedFromUsageHeaders !== true) {
        parts.push(`cx:${key}:${item.fetchedAtMs ?? item.observedAtMs ?? 0}`);
      }
    }
    for (const [key, item] of Object.entries(store.claudeQuota)) {
      if (item?.status === 'success') {
        parts.push(`cl:${key}:${item.fetchedAtMs ?? 0}`);
      }
    }
    return parts.sort().join('|');
  }, []);

  const loadSequence = useRef(0);
  const fetchDataset = useCallback(
    async (isManual = false) => {
      if (featureAvailability.checking) return;

      const cached = getCachedQuotaDataset(
        featureAvailability.managerServiceBase,
        featureAvailability.requestMonitoringAvailable
      );

      if (cached && !dataset) {
        setDataset(cached);
        setLoading(false);
      }

      const storeChanged = lastQuotaFingerprintRef.current !== quotaStoreFingerprint;
      if (storeChanged) {
        lastQuotaFingerprintRef.current = quotaStoreFingerprint;
      }

      if (
        !isManual &&
        !storeChanged &&
        cached &&
        isQuotaDatasetFresh(
          featureAvailability.managerServiceBase,
          featureAvailability.requestMonitoringAvailable
        )
      ) {
        setLoading(false);
        return;
      }

      const sequence = ++loadSequence.current;
      if (isManual) {
        setRefreshing(true);
      } else if (!cached && !dataset) {
        setLoading(true);
      }
      setError(null);

      try {
        const result = await loadLiveQuotaDataset({
          managerServiceBase: featureAvailability.managerServiceBase,
          managementKey,
          requestMonitoringAvailable: featureAvailability.requestMonitoringAvailable,
          forceRefresh: isManual,
          bypassDatasetCache: storeChanged,
          t,
        });
        if (isManual) {
          // Absorb store updates written by this manual refresh so the effect does not refire a second load.
          lastQuotaFingerprintRef.current = computeQuotaStoreFingerprint();
        }
        if (mountedRef.current && sequence === loadSequence.current) {
          setDataset(result);
        }
      } catch (err) {
        if (mountedRef.current && sequence === loadSequence.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current && sequence === loadSequence.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      computeQuotaStoreFingerprint,
      dataset,
      featureAvailability.checking,
      featureAvailability.managerServiceBase,
      featureAvailability.requestMonitoringAvailable,
      managementKey,
      quotaStoreFingerprint,
      t,
    ]
  );

  useEffect(() => {
    void fetchDataset(false);
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') void fetchDataset(false);
    };
    const timer = window.setInterval(refreshVisible, 300_000);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [fetchDataset]);

  useHeaderRefresh(useCallback(() => fetchDataset(true), [fetchDataset]));

  const commitPriorityMutations = useCallback(
    async (
      triggerAccountId: string,
      mutations: readonly PlannedPriorityMutation[],
      successToast: string
    ) => {
      if (!dataset || routingControl.phase !== 'idle' || mutations.length === 0) return;

      setRoutingControl({ phase: 'updating-priority', accountId: triggerAccountId });
      setRoutingError(null);
      const applied = new Map<string, number>();

      const applyPriorityMap = (prev: LiveQuotaDataset | null): LiveQuotaDataset | null =>
        prev
          ? {
              ...prev,
              accounts: prev.accounts.map((acc) => {
                const nextPriority = applied.get(acc.id);
                if (nextPriority === undefined) return acc;
                const nextTarget =
                  acc.priorityTarget?.kind === 'provider-key'
                    ? {
                        ...acc.priorityTarget,
                        original: { ...acc.priorityTarget.original, priority: nextPriority },
                      }
                    : acc.priorityTarget;
                return {
                  ...acc,
                  priority: nextPriority,
                  ...(nextTarget ? { priorityTarget: nextTarget } : {}),
                };
              }),
            }
          : prev;

      try {
        for (const mutation of mutations) {
          if (!mutation.account.priorityTarget) continue;
          await applyAccountPriority(mutation.account.priorityTarget, mutation.nextPriority);
          applied.set(mutation.account.id, mutation.nextPriority);
        }
        if (mountedRef.current) {
          setDataset(applyPriorityMap);
          showToast(successToast);
          void fetchDataset(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          if (applied.size > 0) {
            setDataset(applyPriorityMap);
          }
          setRoutingError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setRoutingControl({ phase: 'idle' });
        }
      }
    },
    [dataset, fetchDataset, routingControl.phase, showToast]
  );

  const handlePrioritizeAccount = useCallback(
    async (poolAccounts: readonly ForecastAccount[], account: ForecastAccount) => {
      const wasPrimary = isExclusivePrimaryAccount(poolAccounts, account);
      const mutations = planPrioritizeMutations(poolAccounts, account.id);
      const displayName = showEmails ? account.alias : account.maskedLabel;
      const msg = wasPrimary
        ? t('quota_forecast.toast_equalized', { defaultValue: 'Reset to equal tier (P0)' })
        : t('quota_forecast.toast_primary_set', {
            defaultValue: 'Primary switched to {{account}}',
            account: displayName,
          });
      await commitPriorityMutations(account.id, mutations, msg);
    },
    [commitPriorityMutations, showEmails, t]
  );

  const handleDropToTier = useCallback(
    async (
      poolAccounts: readonly ForecastAccount[],
      accountId: string,
      target: number | 'new-standby'
    ) => {
      const account = poolAccounts.find((a) => a.id === accountId);
      if (!account) return;
      const mutations = planMoveAccountToPriority(poolAccounts, accountId, target);
      if (mutations.length === 0) return;

      const displayName = showEmails ? account.alias : account.maskedLabel;
      const targetPrio =
        mutations.find((m) => m.account.id === accountId)?.nextPriority ??
        (typeof target === 'number' ? target : 0);
      await commitPriorityMutations(
        accountId,
        mutations,
        t('quota_forecast.toast_priority_moved', {
          defaultValue: '{{account}} → P{{priority}}',
          account: displayName,
          priority: targetPrio,
        })
      );
    },
    [commitPriorityMutations, showEmails, t]
  );

  const handleRoutingStrategyChange = useCallback(
    async (nextStrategy: RoutingPolicy) => {
      if (!dataset || routingControl.phase !== 'idle' || nextStrategy === dataset.routing.routingPolicy) {
        return;
      }
      setRoutingControl({ phase: 'updating-strategy' });
      setRoutingError(null);
      try {
        await applyRoutingStrategy(nextStrategy);
        if (mountedRef.current) {
          setDataset((prev) =>
            prev
              ? {
                  ...prev,
                  routing: {
                    ...prev.routing,
                    routingPolicy: nextStrategy,
                    strategyLabel: nextStrategy,
                  },
                }
              : prev
          );
          showToast(
            t(`quota_forecast.strategy_${nextStrategy.replace(/-/g, '_')}`, {
              defaultValue: nextStrategy,
            })
          );
          void fetchDataset(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          setRoutingError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setRoutingControl({ phase: 'idle' });
        }
      }
    },
    [dataset, fetchDataset, routingControl.phase, showToast, t]
  );

  const handleToggleSessionAffinity = useCallback(async () => {
    if (!dataset || routingControl.phase !== 'idle') return;
    const nextEnabled = !dataset.routing.sessionAffinity;
    setRoutingControl({ phase: 'updating-affinity' });
    setRoutingError(null);
    try {
      await applyRoutingYamlPatch({ sessionAffinity: nextEnabled });
      if (mountedRef.current) {
        setDataset((prev) =>
          prev
            ? {
                ...prev,
                routing: {
                  ...prev.routing,
                  sessionAffinity: nextEnabled,
                },
                accounts: prev.accounts.map((acc) => ({
                  ...acc,
                  sessionAffinity: nextEnabled,
                })),
              }
            : prev
        );
        showToast(
          nextEnabled
            ? t('quota_forecast.toast_affinity_on', { defaultValue: 'Session affinity enabled' })
            : t('quota_forecast.toast_affinity_off', { defaultValue: 'Session affinity disabled' })
        );
        void fetchDataset(false);
      }
    } catch (err) {
      if (mountedRef.current) {
        setRoutingError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setRoutingControl({ phase: 'idle' });
      }
    }
  }, [dataset, fetchDataset, routingControl.phase, showToast, t]);

  const handleAffinityTtlChange = useCallback(
    async (nextTtl: string) => {
      if (!dataset || routingControl.phase !== 'idle' || nextTtl === dataset.routing.sessionAffinityTtl) {
        return;
      }
      setRoutingControl({ phase: 'updating-affinity' });
      setRoutingError(null);
      try {
        await applyRoutingYamlPatch({ sessionAffinityTtl: nextTtl });
        if (mountedRef.current) {
          setDataset((prev) =>
            prev
              ? {
                  ...prev,
                  routing: {
                    ...prev.routing,
                    sessionAffinityTtl: nextTtl,
                  },
                }
              : prev
          );
          showToast(
            t('quota_forecast.toast_duration_updated', {
              defaultValue: 'Binding duration set to {{duration}}',
              duration: nextTtl,
            })
          );
          void fetchDataset(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          setRoutingError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setRoutingControl({ phase: 'idle' });
        }
      }
    },
    [dataset, fetchDataset, routingControl.phase, showToast, t]
  );

  const handleRebindModeChange = useCallback(
    async (nextMode: SessionAffinityRebindMode) => {
      if (
        !dataset ||
        routingControl.phase !== 'idle' ||
        nextMode === dataset.routing.sessionAffinityRebindOn
      ) {
        return;
      }
      setRoutingControl({ phase: 'updating-affinity' });
      setRoutingError(null);
      try {
        await applyRoutingYamlPatch({ sessionAffinityRebindOn: nextMode });
        if (mountedRef.current) {
          setDataset((prev) =>
            prev
              ? {
                  ...prev,
                  routing: {
                    ...prev.routing,
                    sessionAffinityRebindOn: nextMode,
                  },
                }
              : prev
          );
          showToast(
            t('quota_forecast.toast_rebind_updated', {
              defaultValue: 'Rebind policy set to {{mode}}',
              mode: t(`quota_forecast.rebind_${nextMode}`, { defaultValue: nextMode }),
            })
          );
          void fetchDataset(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          setRoutingError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setRoutingControl({ phase: 'idle' });
        }
      }
    },
    [dataset, fetchDataset, routingControl.phase, showToast, t]
  );

  const handleStepRequestRetry = useCallback(
    async (delta: number) => {
      if (!dataset || routingControl.phase !== 'idle') return;
      const nextValue = Math.max(0, Math.min(10, dataset.routing.requestRetry + delta));
      if (nextValue === dataset.routing.requestRetry) return;
      setRoutingControl({ phase: 'updating-retry' });
      setRoutingError(null);
      try {
        await applyRequestRetry(nextValue);
        if (mountedRef.current) {
          setDataset((prev) =>
            prev
              ? {
                  ...prev,
                  routing: {
                    ...prev.routing,
                    requestRetry: nextValue,
                  },
                }
              : prev
          );
          showToast(
            t('quota_forecast.toast_retry_updated', { defaultValue: 'Failover settings updated' })
          );
          void fetchDataset(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          setRoutingError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setRoutingControl({ phase: 'idle' });
        }
      }
    },
    [dataset, fetchDataset, routingControl.phase, showToast, t]
  );

  const handleStepMaxRetryCreds = useCallback(
    async (delta: number) => {
      if (!dataset || routingControl.phase !== 'idle') return;
      const nextValue = Math.max(0, Math.min(10, dataset.routing.maxRetryCredentials + delta));
      if (nextValue === dataset.routing.maxRetryCredentials) return;
      setRoutingControl({ phase: 'updating-retry' });
      setRoutingError(null);
      try {
        await applyMaxRetryCredentials(nextValue);
        if (mountedRef.current) {
          setDataset((prev) =>
            prev
              ? {
                  ...prev,
                  routing: {
                    ...prev.routing,
                    maxRetryCredentials: nextValue,
                  },
                }
              : prev
          );
          showToast(
            t('quota_forecast.toast_retry_updated', { defaultValue: 'Failover settings updated' })
          );
          void fetchDataset(false);
        }
      } catch (err) {
        if (mountedRef.current) {
          setRoutingError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setRoutingControl({ phase: 'idle' });
        }
      }
    },
    [dataset, fetchDataset, routingControl.phase, showToast, t]
  );

  const forecasts = useMemo<ProviderPoolForecast[]>(() => {
    if (!dataset) return [];
    return buildAllProviderForecasts(dataset.accounts, {
      nowMs: dataset.fetchedAtMs,
      routingPolicy: dataset.routing.routingPolicy,
      usageMultiplier,
      burnWindowHours: burnWindow,
      pastDays: 7,
      futureDays: 10,
    });
  }, [burnWindow, dataset, usageMultiplier]);

  const visibleForecasts = useMemo(() => {
    if (selectedProvider === 'all') return forecasts;
    return forecasts.filter((item) => item.provider === selectedProvider);
  }, [forecasts, selectedProvider]);

  const pipelineAccounts = useMemo(() => {
    if (!dataset) return [];
    let list = dataset.accounts.filter((acc) => !acc.disabled);
    if (selectedProvider !== 'all') {
      list = list.filter((acc) => acc.provider === selectedProvider);
    }
    if (selectedModel) {
      const inferred = normalizeProviderKey(selectedModel);
      if (inferred !== 'other') {
        const matched = list.filter((acc) => acc.provider === inferred);
        if (matched.length > 0) {
          list = matched;
        }
      }
    }
    return list;
  }, [dataset, selectedModel, selectedProvider]);

  const priorityTiers = useMemo(() => {
    if (!dataset) return [];
    return groupAccountsByPriorityTier(
      pipelineAccounts,
      dataset.routing.routingPolicy,
      dataset.fetchedAtMs
    );
  }, [dataset, pipelineAccounts]);

  const ttlOptions = useMemo(() => {
    const current = dataset?.routing.sessionAffinityTtl?.trim();
    if (
      current &&
      !(SESSION_AFFINITY_TTL_PRESETS as readonly string[]).includes(current)
    ) {
      return [...SESSION_AFFINITY_TTL_PRESETS, current];
    }
    return [...SESSION_AFFINITY_TTL_PRESETS];
  }, [dataset?.routing.sessionAffinityTtl]);

  const totalAccounts = dataset?.accounts.length ?? 0;

  const windowStartHours = Math.max(
    MIN_VIEW_START_HOURS,
    -DEFAULT_PAST_VIEW_HOURS + panOffsetHours
  );
  const windowEndHours = Math.min(
    MAX_VIEW_END_HOURS,
    DEFAULT_FUTURE_VIEW_HOURS + panOffsetHours
  );

  const canPanLeft = windowStartHours > MIN_VIEW_START_HOURS;
  const canPanRight = windowEndHours < MAX_VIEW_END_HOURS;

  const handlePanLeft = () => {
    setPanOffsetHours((prev) =>
      Math.max(MIN_VIEW_START_HOURS + DEFAULT_PAST_VIEW_HOURS, prev - PAN_STEP_HOURS)
    );
  };

  const handlePanRight = () => {
    setPanOffsetHours((prev) =>
      Math.min(MAX_VIEW_END_HOURS - DEFAULT_FUTURE_VIEW_HOURS, prev + PAN_STEP_HOURS)
    );
  };

  const chartLabels = useMemo(
    () => ({
      now: t('quota_forecast.now', { defaultValue: 'Now' }),
      empty: t('quota_forecast.empty_marker', { defaultValue: 'Empty' }),
      firstReading: t('quota_forecast.first_reading', { defaultValue: 'New capacity' }),
      unknown: t('quota_forecast.unknown_quota', { defaultValue: 'Unknown' }),
      historyLine: t('quota_forecast.history_line', { defaultValue: 'Pool · connected readings' }),
      recorded: t('quota_forecast.recorded', { defaultValue: 'Last readings as of this time' }),
      projected: t('quota_forecast.projected', { defaultValue: 'Projected' }),
      remaining: t('quota_forecast.remaining', { defaultValue: 'Remaining' }),
      drainRate: t('quota_forecast.drain_rate', { defaultValue: 'Drain rate' }),
      pinnedHint: t('quota_forecast.pinned', { defaultValue: 'Pinned' }),
    }),
    [t]
  );

  const isMutating = routingControl.phase !== 'idle';
  const onlyOneTier = priorityTiers.length === 1 && pipelineAccounts.length > 1;

  return (
    <div className={styles.page}>
      {toastMessage && (
        <div className={styles.toast} role="status" aria-live="polite">
          <span className={`${styles.dot} ${styles.dotGreen}`} />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Minimal Header */}
      <div className={styles.pageHeader}>
        <h1 className={styles.title}>
          {t('quota_forecast.title', { defaultValue: 'Routing & Quota' })}
        </h1>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.btn}
            onClick={() => setShowEmails((prev) => !prev)}
            aria-pressed={showEmails}
          >
            {showEmails
              ? t('quota_forecast.hide_emails', { defaultValue: 'Hide emails' })
              : t('quota_forecast.show_emails', { defaultValue: 'Show emails' })}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={() => void fetchDataset(true)}
            disabled={loading || refreshing}
          >
            {refreshing
              ? t('common.refreshing', { defaultValue: 'Refreshing...' })
              : t('common.refresh', { defaultValue: 'Refresh' })}
          </button>
        </div>
      </div>

      {dataset && dataset.warnings.length > 0 && (
        <div className={styles.warningBanner}>
          {t('quota_forecast.partial_warning', {
            defaultValue: 'Some telemetry sources did not respond: {{warnings}}',
            warnings: dataset.warnings.join(' · '),
          })}
        </div>
      )}
      {error && <div className={styles.warningBanner}>{error}</div>}
      {routingError && <div className={styles.warningBanner}>{routingError}</div>}

      {loading && !dataset ? (
        <div className={styles.emptyState}>
          <LoadingSpinner />
          <p className={styles.emptyStateDesc}>
            {t('quota_forecast.loading', {
              defaultValue: 'Loading live credentials and quota snapshots...',
            })}
          </p>
        </div>
      ) : !dataset || visibleForecasts.length === 0 ? (
        <div className={styles.emptyState}>
          <h2 className={styles.emptyStateTitle}>
            {t('quota_forecast.empty_title', { defaultValue: 'No quota pools available' })}
          </h2>
          <p className={styles.emptyStateDesc}>
            {t('quota_forecast.empty_desc', {
              defaultValue:
                'Add OAuth credentials or API-key relays in Credential Management / AI Providers to view merged quota forecasts.',
            })}
          </p>
        </div>
      ) : (
        <>
          {/* Section 1: Routing Priority Pipeline + Gateway Policy */}
          <section className={styles.routingGrid}>
            <div className={styles.pipelineCol}>
              <div className={styles.flowHead}>
                <div className={styles.flowEntry}>
                  <span className={styles.flowEntryRing} aria-hidden="true" />
                  <span>
                    {t('quota_forecast.request_entry', { defaultValue: 'Request entry' })}
                  </span>
                </div>
                <select
                  className={styles.selectClean}
                  aria-label={t('quota_forecast.model_preview', {
                    defaultValue: 'Model route preview',
                  })}
                  value={selectedModel}
                  onChange={(e) => setSelectedModel(e.target.value)}
                >
                  <option value="">
                    {t('quota_forecast.all_models', { defaultValue: 'All models' })}
                  </option>
                  {(dataset.routing.availableModels ?? []).map((modelName) => (
                    <option key={modelName} value={modelName}>
                      {modelName}
                    </option>
                  ))}
                </select>
              </div>

              {priorityTiers.map((tier) => {
                const zoneKey = `tier:${tier.priority}`;
                return (
                  <div key={tier.priority}>
                    <div
                      className={`${styles.flowLine} ${
                        tier.isServing ? styles.flowLineActive : ''
                      }`}
                    />
                    <div
                      className={`${styles.tierBox} ${
                        tier.isServing ? styles.tierActive : ''
                      } ${dragOverZone === zoneKey ? styles.dragOver : ''}`}
                      onDragOver={(e) => {
                        e.preventDefault();
                        if (dragOverZone !== zoneKey) setDragOverZone(zoneKey);
                      }}
                      onDragLeave={() => {
                        if (dragOverZone === zoneKey) setDragOverZone(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOverZone(null);
                        const droppedId = draggingId || e.dataTransfer.getData('text/plain');
                        setDraggingId(null);
                        if (droppedId) {
                          void handleDropToTier(pipelineAccounts, droppedId, tier.priority);
                        }
                      }}
                    >
                      <div className={styles.tierHeader}>
                        <div className={styles.tierLeft}>
                          <span className={`${styles.tierNum} ${styles.tabular}`}>
                            {tier.index}
                          </span>
                          <span className={styles.tierName}>
                            {tier.isPrimary
                              ? t('quota_forecast.tier_primary', { defaultValue: 'Primary' })
                              : t('quota_forecast.tier_standby', { defaultValue: 'Standby' })}
                          </span>
                          <span className={`${styles.tierPrio} ${styles.mono}`}>
                            {t('quota_forecast.priority_label', {
                              defaultValue: 'Priority {{priority}}',
                              priority: tier.priority,
                            })}
                          </span>
                        </div>
                        {tier.isServing ? (
                          <span className={styles.tierStatus}>
                            <span className={`${styles.dot} ${styles.dotGreen}`} />
                            {t('quota_forecast.serving_requests', {
                              defaultValue: 'Preferred tier',
                            })}
                          </span>
                        ) : (
                          <span className={`${styles.tierStatus} ${styles.tierStatusStandby}`}>
                            {t('quota_forecast.standby', { defaultValue: 'Standby' })}
                          </span>
                        )}
                      </div>

                      <div className={styles.tierCards}>
                        {tier.accounts.map((acc) => {
                          const share = tier.shares[acc.id] ?? 0;
                          const poolForAccount = dataset.accounts.filter(
                            (item) => item.provider === acc.provider
                          );
                          const successes = poolForAccount.reduce((n, item) => n + item.totalCalls, 0);
                          const isPrimaryExclusive = isExclusivePrimaryAccount(poolForAccount, acc);
                          const isUpdatingThis =
                            routingControl.phase === 'updating-priority' &&
                            routingControl.accountId === acc.id;
                          const canMutate = Boolean(acc.priorityTarget) && !isMutating;
                          const displayName = showEmails ? acc.alias : acc.maskedLabel;

                          return (
                            <article
                              key={acc.id}
                              className={`${styles.credCard} ${
                                draggingId === acc.id ? styles.dragging : ''
                              }`}
                              draggable={canMutate}
                              onDragStart={(e) => {
                                if (!canMutate) return;
                                setDraggingId(acc.id);
                                e.dataTransfer.setData('text/plain', acc.id);
                                e.dataTransfer.effectAllowed = 'move';
                              }}
                              onDragEnd={() => {
                                setDraggingId(null);
                                setDragOverZone(null);
                              }}
                            >
                              <div className={styles.credTop}>
                                <div className={styles.credId}>
                                  <span className={styles.grip} aria-hidden="true">
                                    ⋮⋮
                                  </span>
                                  <span className={styles.providerIcon} aria-hidden="true">
                                    <svg
                                      width="13"
                                      height="13"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="1.9"
                                    >
                                      <circle cx="12" cy="12" r="9" />
                                      <path d="M8 12h8M12 8v8" />
                                    </svg>
                                  </span>
                                  <div className={styles.credIdentityText}>
                                    <div className={styles.credName} title={displayName}>
                                      {displayName}
                                    </div>
                                    <div className={styles.credSub} title={acc.originNode}>
                                      {acc.originNode}
                                    </div>
                                  </div>
                                </div>

                                <span
                                  className={`${styles.shareVal} ${styles.tabular} ${
                                    share === 0 ? styles.shareValZero : ''
                                  }`}
                                >
                                  {t('quota_forecast.observed_share', {
                                    defaultValue: 'Planned {{share}}% · 24h successes {{actual}}',
                                    share,
                                    actual: successes ? ((acc.totalCalls / successes) * 100).toFixed(1) + '%' : '—',
                                  })}
                                </span>
                              </div>

                              <div className={styles.fuelRow}>
                                <div className={styles.fuelBar}>
                                  <div
                                    className={styles.fuelFill}
                                    style={{
                                      width: `${acc.remaining7d}%`,
                                      background: getProviderColor(acc.provider),
                                    }}
                                  />
                                </div>
                                <span className={`${styles.fuelPct} ${styles.tabular}`}>
                                  {acc.quotaUnknown ? t('quota_forecast.unknown_quota', { defaultValue: 'Unknown' }) : acc.remaining7d.toFixed(0) + '%'}
                                </span>
                              </div>

                              <div className={styles.credFoot}>
                                <span className={styles.tabular}>
                                  {t('quota_forecast.reset_prefix', { defaultValue: 'Reset' })}{' '}
                                  {acc.quotaUnknown ? t('quota_forecast.stale_quota', { defaultValue: 'No fresh reading, excluded from forecast' }) : formatResetClock(acc.resetsAtMs, dataset.fetchedAtMs)}
                                  {acc.observedAtMs && (
                                    <> · {t('quota_forecast.last_reading', { defaultValue: 'Last reading' })}{' '}
                                      {new Date(acc.observedAtMs).toLocaleString(undefined, {
                                        month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
                                      })}
                                    </>
                                  )}
                                </span>
                                {acc.priorityTarget && poolForAccount.length > 1 && (
                                  <button
                                    type="button"
                                    className={`${styles.btn} ${styles.btnSm}`}
                                    disabled={isMutating}
                                    onClick={() =>
                                      void handlePrioritizeAccount(poolForAccount, acc)
                                    }
                                  >
                                    {isUpdatingThis
                                      ? t('quota_forecast.updating', {
                                          defaultValue: 'Updating...',
                                        })
                                      : isPrimaryExclusive
                                        ? t('quota_forecast.reset_priority', {
                                            defaultValue: 'Reset tier',
                                          })
                                        : t('quota_forecast.set_primary', {
                                            defaultValue: 'Set primary',
                                          })}
                                  </button>
                                )}
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })}

              {onlyOneTier && (
                <div>
                  <div className={styles.flowLine} />
                  <div
                    className={`${styles.tierBox} ${styles.dropNewTier} ${
                      dragOverZone === 'new-standby' ? styles.dragOver : ''
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (dragOverZone !== 'new-standby') setDragOverZone('new-standby');
                    }}
                    onDragLeave={() => {
                      if (dragOverZone === 'new-standby') setDragOverZone(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOverZone(null);
                      const droppedId = draggingId || e.dataTransfer.getData('text/plain');
                      setDraggingId(null);
                      if (droppedId) {
                        void handleDropToTier(pipelineAccounts, droppedId, 'new-standby');
                      }
                    }}
                  >
                    {t('quota_forecast.drop_new_standby', {
                      defaultValue: 'Drop here to create standby tier',
                    })}
                  </div>
                </div>
              )}

              <div className={styles.flowLine} />
              <div className={styles.flowTerminal}>
                <span className={styles.flowTerminalDot} aria-hidden="true" />
                <span>
                  <strong className={styles.flowTerminalStrong}>
                    {t('quota_forecast.all_unavailable', { defaultValue: 'All unavailable' })}
                  </strong>
                  {' · '}
                  <span className={styles.tabular}>
                    {t('quota_forecast.retry_tail', {
                      defaultValue: 'retry {{count}} more rounds before error',
                      count: dataset.routing.requestRetry,
                    })}
                  </span>
                </span>
              </div>
            </div>

            {/* Right Gateway Policy Panel */}
            <aside
              className={styles.policyPanel}
              aria-label={t('quota_forecast.gateway_policy', { defaultValue: 'Gateway Policy' })}
            >
              <div className={styles.policyHead}>
                {t('quota_forecast.gateway_policy', { defaultValue: 'Gateway Policy' })}
              </div>

              <div>
                <div className={styles.policyLabel}>
                  {t('quota_forecast.same_tier_allocation', {
                    defaultValue: 'Same-tier allocation',
                  })}
                </div>
                <div
                  className={styles.radioList}
                  role="radiogroup"
                  aria-label={t('quota_forecast.same_tier_allocation', {
                    defaultValue: 'Same-tier allocation',
                  })}
                >
                  {ROUTING_STRATEGIES.map((strategy) => {
                    const selected = dataset.routing.routingPolicy === strategy;
                    return (
                      <button
                        key={strategy}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={isMutating}
                        className={`${styles.radioRow} ${selected ? styles.radioRowSelected : ''}`}
                        onClick={() => void handleRoutingStrategyChange(strategy)}
                      >
                        <span className={styles.radioDot} aria-hidden="true" />
                        <span>
                          {t(`quota_forecast.strategy_${strategy.replace(/-/g, '_')}`, {
                            defaultValue: strategy,
                          })}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <hr className={styles.policySep} />

              <div className={styles.policyGroup}>
                <div className={styles.policyRow}>
                  <span className={styles.policyRowTitle}>
                    {t('quota_forecast.enable_session_affinity', {
                      defaultValue: 'Session affinity',
                    })}
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    className={styles.switchInput}
                    aria-label={t('quota_forecast.enable_session_affinity', {
                      defaultValue: 'Session affinity',
                    })}
                    checked={dataset.routing.sessionAffinity}
                    disabled={isMutating}
                    onChange={() => void handleToggleSessionAffinity()}
                  />
                </div>

                {dataset.routing.sessionAffinity && (
                  <>
                    <div className={styles.policyRow}>
                      <span className={styles.policyRowSub}>
                        {t('quota_forecast.affinity_duration', {
                          defaultValue: 'Binding duration',
                        })}
                      </span>
                      <div
                        className={styles.segmented}
                        role="group"
                        aria-label={t('quota_forecast.affinity_duration', {
                          defaultValue: 'Binding duration',
                        })}
                      >
                        {ttlOptions.map((ttl) => (
                          <button
                            key={ttl}
                            type="button"
                            disabled={isMutating}
                            className={`${styles.segBtn} ${
                              dataset.routing.sessionAffinityTtl === ttl ? styles.segBtnActive : ''
                            }`}
                            onClick={() => void handleAffinityTtlChange(ttl)}
                          >
                            {ttl}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className={styles.policyRow}>
                      <span className={styles.policyRowSub}>
                        {t('quota_forecast.rebind_on', { defaultValue: 'Rebind on' })}
                      </span>
                      <div
                        className={styles.segmented}
                        role="group"
                        aria-label={t('quota_forecast.rebind_on', { defaultValue: 'Rebind on' })}
                      >
                        {SESSION_AFFINITY_REBIND_MODES.map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            disabled={isMutating}
                            className={`${styles.segBtn} ${
                              dataset.routing.sessionAffinityRebindOn === mode
                                ? styles.segBtnActive
                                : ''
                            }`}
                            onClick={() => void handleRebindModeChange(mode)}
                          >
                            {t(`quota_forecast.rebind_${mode}`, { defaultValue: mode })}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}
              </div>

              <hr className={styles.policySep} />

              <div className={styles.policyGroup}>
                <div className={`${styles.policyLabel} ${styles.policyLabelTight}`}>
                  {t('quota_forecast.failover', { defaultValue: 'Failover' })}
                </div>
                <div className={styles.policyRow}>
                  <span className={styles.policyRowSub}>
                    {t('quota_forecast.retry_rounds', { defaultValue: 'Retry rounds' })}
                  </span>
                  <div className={styles.stepper}>
                    <button
                      type="button"
                      disabled={isMutating || dataset.routing.requestRetry <= 0}
                      aria-label={t('quota_forecast.retry_rounds', { defaultValue: 'Retry rounds' })}
                      onClick={() => void handleStepRequestRetry(-1)}
                    >
                      −
                    </button>
                    <span className={styles.tabular}>{dataset.routing.requestRetry}</span>
                    <button
                      type="button"
                      disabled={isMutating || dataset.routing.requestRetry >= 10}
                      aria-label={t('quota_forecast.retry_rounds', { defaultValue: 'Retry rounds' })}
                      onClick={() => void handleStepRequestRetry(1)}
                    >
                      +
                    </button>
                  </div>
                </div>
                <div className={styles.policyRow}>
                  <span className={styles.policyRowSub}>
                    {t('quota_forecast.max_retry_creds', { defaultValue: 'Max creds / round' })}
                  </span>
                  <div className={styles.stepper}>
                    <button
                      type="button"
                      disabled={isMutating || dataset.routing.maxRetryCredentials <= 0}
                      aria-label={t('quota_forecast.max_retry_creds', {
                        defaultValue: 'Max creds / round',
                      })}
                      onClick={() => void handleStepMaxRetryCreds(-1)}
                    >
                      −
                    </button>
                    <span className={styles.tabular}>{dataset.routing.maxRetryCredentials}</span>
                    <button
                      type="button"
                      disabled={isMutating || dataset.routing.maxRetryCredentials >= 10}
                      aria-label={t('quota_forecast.max_retry_creds', {
                        defaultValue: 'Max creds / round',
                      })}
                      onClick={() => void handleStepMaxRetryCreds(1)}
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
            </aside>
          </section>

          {/* Section 2: Full-width Native 7D Quota Forecast */}
          <div className={styles.forecastToolbar}>
            <div className={styles.toolbarGroup}>
              <button
                type="button"
                className={`${styles.poolPill} ${
                  selectedProvider === 'all' ? styles.poolPillActive : ''
                }`}
                onClick={() => setSelectedProvider('all')}
              >
                <span>{t('quota_forecast.all', { defaultValue: 'All' })}</span>
                <span className={`${styles.pillCount} ${styles.tabular}`}>{totalAccounts}</span>
              </button>

              {forecasts.map((pool) => (
                <button
                  key={pool.provider}
                  type="button"
                  className={`${styles.poolPill} ${
                    selectedProvider === pool.provider ? styles.poolPillActive : ''
                  }`}
                  onClick={() => setSelectedProvider(pool.provider)}
                >
                  <span
                    className={styles.providerDot}
                    style={{ background: getProviderColor(pool.provider) }}
                  />
                  <span>{getProviderLabel(pool.provider)}</span>
                  <span className={`${styles.pillCount} ${styles.tabular}`}>
                    {pool.accounts.length}
                  </span>
                </button>
              ))}
            </div>

            <div className={styles.toolbarGroup}>
              <div className={styles.segmented} role="group" aria-label="Chart metric">
                <button
                  type="button"
                  className={`${styles.segBtn} ${
                    chartMode === 'remaining' ? styles.segBtnActive : ''
                  }`}
                  onClick={() => setChartMode('remaining')}
                >
                  {t('quota_forecast.remaining', { defaultValue: 'Remaining' })}
                </button>
                <button
                  type="button"
                  className={`${styles.segBtn} ${
                    chartMode === 'drainRate' ? styles.segBtnActive : ''
                  }`}
                  onClick={() => setChartMode('drainRate')}
                >
                  {t('quota_forecast.drain_rate', { defaultValue: 'Drain rate' })}
                </button>
              </div>

              <button
                type="button"
                aria-pressed={showAccounts}
                className={`${styles.segBtn} ${showAccounts ? styles.segBtnActive : ''}`}
                onClick={() => setShowAccounts(value => !value)}
              >
                {t('quota_forecast.account_lines', { defaultValue: 'Accounts' })}
              </button>

              <span className={styles.controlLabel}>
                {t('quota_forecast.burn_rate', { defaultValue: 'Burn window' })}
              </span>
              <div className={styles.segmented} role="group" aria-label="Burn rate window">
                {BURN_WINDOWS.map((win) => (
                  <button
                    key={win}
                    type="button"
                    className={`${styles.segBtn} ${burnWindow === win ? styles.segBtnActive : ''}`}
                    onClick={() => setBurnWindow(win)}
                  >
                    {win}h
                  </button>
                ))}
              </div>

              <label className={styles.controlLabel} htmlFor="qf-future-usage">
                {t('quota_forecast.future_usage', { defaultValue: 'Future load' })}
              </label>
              <select
                id="qf-future-usage"
                className={styles.selectClean}
                value={usageMultiplier}
                onChange={(e) => setUsageMultiplier(Number(e.target.value))}
              >
                {USAGE_MULTIPLIERS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(opt.labelKey, { defaultValue: opt.fallback })}
                  </option>
                ))}
              </select>

              <div className={styles.segmented} role="group" aria-label="Pan timeline">
                <button
                  type="button"
                  className={styles.segBtn}
                  onClick={handlePanLeft}
                  disabled={!canPanLeft}
                  aria-label="Pan earlier"
                >
                  ‹
                </button>
                <button
                  type="button"
                  className={styles.segBtn}
                  onClick={() => setPanOffsetHours(0)}
                >
                  {t('quota_forecast.today', { defaultValue: 'Today' })}
                </button>
                <button
                  type="button"
                  className={styles.segBtn}
                  onClick={handlePanRight}
                  disabled={!canPanRight}
                  aria-label="Pan later"
                >
                  ›
                </button>
              </div>
            </div>
          </div>

          <div className={styles.poolList}>
            {visibleForecasts.map((pool) => (
              <section key={pool.provider} className={styles.poolCard}>
                <div className={styles.poolHeader}>
                  <div className={styles.poolTitleWrap}>
                    <div className={styles.poolTitle}>
                      <span
                        className={styles.providerDot}
                        style={{ background: pool.color }}
                      />
                      <span>{pool.label}</span>
                      <span className={`${styles.metaChip} ${styles.tabular}`}>
                        {pool.healthyAccountCount}/{pool.accounts.length}{' '}
                        {t('quota_forecast.healthy_accounts', { defaultValue: 'available' })}
                      </span>
                      <span className={`${styles.metaChip} ${styles.tabular}`}>
                        {pool.historySource === 'observed'
                          ? t('quota_forecast.history_observed', {
                              defaultValue: 'Snapshot totals ({{count}} pts)',
                              count: pool.observedPointCount,
                            })
                          : t('quota_forecast.history_estimated', {
                              defaultValue: 'No complete snapshots',
                            })}
                      </span>
                    </div>
                    <div className={`${styles.poolMeta} ${styles.tabular}`}>
                      {pool.exhaustedAccountCount > 0 && (
                        <span className={styles.exhaustedNote}>
                          {t('quota_forecast.already_exhausted', {
                            defaultValue: '{{count}} exhausted',
                            count: pool.exhaustedAccountCount,
                          })}
                        </span>
                      )}
                      {pool.firstEmptyAccount ? (
                        <span>
                          {t('quota_forecast.first_empty', {
                            defaultValue: 'Next empty: {{account}} (in {{duration}})',
                            account: showEmails
                              ? pool.firstEmptyAccount.alias
                              : pool.firstEmptyAccount.maskedLabel,
                            duration: formatDurationHours(pool.firstEmptyAccount.emptyAtHours),
                          })}
                        </span>
                      ) : (
                        <span>
                          {t('quota_forecast.no_empty_projected', {
                            defaultValue: 'No account depletion projected in 10d window',
                          })}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className={styles.poolStats}>
                    <div className={styles.statItem}>
                      <span className={styles.statLabel}>
                        {t('quota_forecast.pool_remaining', { defaultValue: 'Pool 7D' })}
                      </span>
                      <span className={`${styles.statValue} ${styles.tabular}`}>
                        {pool.poolCapacityPercent ? (100 * pool.currentPoolRemainingPercent / pool.poolCapacityPercent).toFixed(0) + '%' : '—'}
                        <span className={styles.statUnit}> · {pool.currentPoolRemainingPercent.toFixed(0)} / {pool.poolCapacityPercent}%</span>
                      </span>
                    </div>
                    <div className={styles.statItem}>
                      <span className={styles.statLabel}>
                        {t('quota_forecast.burn_metric', {
                          defaultValue: 'Burn ({{window}}H)',
                          window: burnWindow,
                        })}
                      </span>
                      <span className={`${styles.statValue} ${styles.tabular}`}>
                        {pool.effectiveBurnRatePerHour.toFixed(2)}%/h
                      </span>
                    </div>
                    <div className={styles.statItem}>
                      <span className={styles.statLabel}>
                        {t('quota_forecast.pool_empty', { defaultValue: 'Pool Empty' })}
                      </span>
                      <span
                        className={`${styles.statValue} ${styles.tabular} ${
                          pool.poolEmptyAtHours !== null
                            ? styles.statValueDanger
                            : styles.statValueGood
                        }`}
                      >
                        {pool.poolEmptyAtHours !== null
                          ? formatDurationHours(pool.poolEmptyAtHours)
                          : t('quota_forecast.sustains', { defaultValue: 'Sustains 10d+' })}
                      </span>
                    </div>
                    <div className={styles.statItem}>
                      <span className={styles.statLabel}>
                        {t('quota_forecast.next_reset', { defaultValue: 'Next Reset' })}
                      </span>
                      <span className={`${styles.statValue} ${styles.tabular}`}>
                        {pool.nextReset ? formatDurationHours(pool.nextReset.inHours) : '—'}
                        {pool.nextReset && <span className={styles.statUnit}> +100%</span>}
                      </span>
                    </div>
                  </div>
                </div>

                <SawtoothSvgChart
                  forecast={pool}
                  mode={chartMode}
                  windowStartHours={windowStartHours}
                  windowEndHours={windowEndHours}
                  showAccounts={showAccounts}
                  showEmails={showEmails}
                  labels={chartLabels}
                />
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
