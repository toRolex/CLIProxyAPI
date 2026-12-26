import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { usePanelFeatureAvailability } from '@/hooks/usePanelFeatureAvailability';
import { useAuthStore, useQuotaStore } from '@/stores';
import {
  buildAllProviderForecasts,
  getProviderColor,
  getProviderLabel,
  resolveAccountBurnRate,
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
} from './quotaDataLoader';
import {
  ROUTING_STRATEGIES,
  applyAccountPriority,
  applyRoutingStrategy,
  applySessionAffinity,
  isExclusivePrimaryAccount,
  planPrioritizeMutations,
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
  { value: 1.0, labelKey: 'quota_forecast.multiplier_same', fallback: 'Same as now (1.0×)' },
  { value: 1.5, labelKey: 'quota_forecast.multiplier_heavy', fallback: 'Heavy (1.5×)' },
  { value: 2.2, labelKey: 'quota_forecast.multiplier_swarm', fallback: 'Swarm (2.2×)' },
];

const formatDurationHours = (hours: number): string => {
  if (hours <= 0.05) return '0h';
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

const formatCompactTokens = (tokens: number): string => {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
};

// Persist view filter choices across tab switches in memory so returning to Quota Forecast feels instantaneous.
const persistedUiState: {
  selectedProvider: ForecastProviderKey | 'all';
  chartMode: ForecastChartMode;
  burnWindow: BurnWindowHours;
  usageMultiplier: number;
  showAccounts: boolean;
  showEmails: boolean;
  panOffsetHours: number;
} = {
  selectedProvider: 'all',
  chartMode: 'remaining',
  burnWindow: 24,
  usageMultiplier: 1.0,
  showAccounts: true,
  showEmails: false,
  panOffsetHours: 0,
};

export function QuotaForecastPage() {
  const { t } = useTranslation();
  const managementKey = useAuthStore((state) => state.managementKey);
  const featureAvailability = usePanelFeatureAvailability();
  const codexQuotaStore = useQuotaStore((state) => state.codexQuota);
  const claudeQuotaStore = useQuotaStore((state) => state.claudeQuota);

  // Track refreshes performed on Credential Management so switching back immediately reflects live quota.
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

  const [selectedProvider, setSelectedProvider] = useState<ForecastProviderKey | 'all'>(
    persistedUiState.selectedProvider
  );
  const [chartMode, setChartMode] = useState<ForecastChartMode>(persistedUiState.chartMode);
  const [burnWindow, setBurnWindow] = useState<BurnWindowHours>(persistedUiState.burnWindow);
  const [usageMultiplier, setUsageMultiplier] = useState<number>(persistedUiState.usageMultiplier);
  const [showAccounts, setShowAccounts] = useState<boolean>(persistedUiState.showAccounts);
  const [showEmails, setShowEmails] = useState<boolean>(persistedUiState.showEmails);
  const [panOffsetHours, setPanOffsetHours] = useState<number>(persistedUiState.panOffsetHours);

  useEffect(() => {
    persistedUiState.selectedProvider = selectedProvider;
    persistedUiState.chartMode = chartMode;
    persistedUiState.burnWindow = burnWindow;
    persistedUiState.usageMultiplier = usageMultiplier;
    persistedUiState.showAccounts = showAccounts;
    persistedUiState.showEmails = showEmails;
    persistedUiState.panOffsetHours = panOffsetHours;
  }, [selectedProvider, chartMode, burnWindow, usageMultiplier, showAccounts, showEmails, panOffsetHours]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

      // Skip network entirely when switching back within the 60s fresh window and live quota store hasn't changed.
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
        if (mountedRef.current) {
          setDataset(result);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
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
  }, [fetchDataset]);

  useHeaderRefresh(useCallback(() => fetchDataset(true), [fetchDataset]));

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
    [dataset, fetchDataset, routingControl.phase]
  );

  const handleToggleSessionAffinity = useCallback(async () => {
    if (!dataset || routingControl.phase !== 'idle') return;
    const nextEnabled = !dataset.routing.sessionAffinity;
    setRoutingControl({ phase: 'updating-affinity' });
    setRoutingError(null);
    try {
      await applySessionAffinity(nextEnabled);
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
  }, [dataset, fetchDataset, routingControl.phase]);

  const handlePrioritizeAccount = useCallback(
    async (poolAccounts: readonly ForecastAccount[], account: ForecastAccount) => {
      if (!dataset || routingControl.phase !== 'idle') return;
      const mutations = planPrioritizeMutations(poolAccounts, account.id);
      if (mutations.length === 0) return;

      setRoutingControl({ phase: 'updating-priority', accountId: account.id });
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
    [dataset, fetchDataset, routingControl.phase]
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
      recorded: t('quota_forecast.recorded', { defaultValue: 'Recorded' }),
      projected: t('quota_forecast.projected', { defaultValue: 'Projected' }),
      remaining: t('quota_forecast.remaining', { defaultValue: 'Remaining' }),
      drainRate: t('quota_forecast.drain_rate', { defaultValue: 'Drain rate' }),
      pinnedHint: t('quota_forecast.pinned', { defaultValue: 'Pinned' }),
    }),
    [t]
  );

  return (
    <motion.div
      className={styles.page}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
    >
      {/* Header */}
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.titleRow}>
            <h1 className={styles.title}>
              {t('quota_forecast.title', { defaultValue: 'Quota Forecast' })}
            </h1>
            {dataset && (
              <div className={styles.routingBadges}>
                <select
                  aria-label={t('quota_forecast.routing_strategy', {
                    defaultValue: 'Routing strategy',
                  })}
                  className={styles.routingSelect}
                  value={dataset.routing.routingPolicy}
                  disabled={routingControl.phase !== 'idle'}
                  onChange={(e) =>
                    void handleRoutingStrategyChange(e.target.value as RoutingPolicy)
                  }
                >
                  {ROUTING_STRATEGIES.map((strategy) => (
                    <option key={strategy} value={strategy}>
                      {t(`quota_forecast.strategy_${strategy.replace(/-/g, '_')}`, {
                        defaultValue: strategy,
                      })}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={`${styles.affinityToggle} ${
                    dataset.routing.sessionAffinity ? styles.affinityToggleActive : ''
                  }`}
                  disabled={routingControl.phase !== 'idle'}
                  aria-pressed={dataset.routing.sessionAffinity}
                  onClick={() => void handleToggleSessionAffinity()}
                >
                  {routingControl.phase === 'updating-affinity'
                    ? t('quota_forecast.updating', { defaultValue: 'Updating...' })
                    : dataset.routing.sessionAffinity
                      ? t('quota_forecast.session_affinity_on', {
                          defaultValue: 'Session Affinity · On',
                        })
                      : t('quota_forecast.session_affinity_off', {
                          defaultValue: 'Session Affinity · Off',
                        })}
                </button>
                {dataset.routing.websocketsEnabledCount > 0 && (
                  <span className={styles.metaBadge}>
                    WS 101 · {dataset.routing.websocketsEnabledCount}/{dataset.routing.totalAccountCount}
                  </span>
                )}
              </div>
            )}
          </div>
          <p className={styles.subtitle}>
            {t('quota_forecast.subtitle', {
              defaultValue:
                'Merged provider quota pools across local OAuth credentials and API-key relays with discrete-event sawtooth projections.',
            })}
          </p>
        </div>

        <div className={styles.headerActions}>
          <button
            type="button"
            className={`${styles.toggleBtn} ${showEmails ? styles.toggleBtnActive : ''}`}
            onClick={() => setShowEmails((prev) => !prev)}
            aria-pressed={showEmails}
          >
            {showEmails
              ? t('quota_forecast.hide_emails', { defaultValue: 'Hide emails' })
              : t('quota_forecast.show_emails', { defaultValue: 'Show emails' })}
          </button>

          <Button
            variant="primary"
            size="sm"
            onClick={() => void fetchDataset(true)}
            disabled={loading || refreshing}
          >
            {refreshing
              ? t('common.refreshing', { defaultValue: 'Refreshing...' })
              : t('common.refresh', { defaultValue: 'Refresh' })}
          </Button>
        </div>
      </div>

      {/* Controls Bar */}
      <div className={styles.controlsBar}>
        <div className={styles.pillRow}>
          <button
            type="button"
            className={`${styles.providerPill} ${
              selectedProvider === 'all' ? styles.providerPillActive : ''
            }`}
            onClick={() => setSelectedProvider('all')}
          >
            <span>{t('quota_forecast.all', { defaultValue: 'All' })}</span>
            <span className={styles.pillCount}>{totalAccounts}</span>
          </button>

          {forecasts.map((pool) => (
            <button
              key={pool.provider}
              type="button"
              className={`${styles.providerPill} ${
                selectedProvider === pool.provider ? styles.providerPillActive : ''
              }`}
              onClick={() => setSelectedProvider(pool.provider)}
            >
              <span
                className={styles.providerDot}
                style={{ background: getProviderColor(pool.provider) }}
              />
              <span>{getProviderLabel(pool.provider)}</span>
              <span className={styles.pillCount}>{pool.accounts.length}</span>
            </button>
          ))}
        </div>

        <div className={styles.controlsGroup}>
          <div className={styles.segmented} role="group" aria-label="Chart metric">
            <button
              type="button"
              className={`${styles.segmentedBtn} ${
                chartMode === 'remaining' ? styles.segmentedBtnActive : ''
              }`}
              onClick={() => setChartMode('remaining')}
            >
              {t('quota_forecast.remaining', { defaultValue: 'Remaining' })}
            </button>
            <button
              type="button"
              className={`${styles.segmentedBtn} ${
                chartMode === 'drainRate' ? styles.segmentedBtnActive : ''
              }`}
              onClick={() => setChartMode('drainRate')}
            >
              {t('quota_forecast.drain_rate', { defaultValue: 'Drain rate' })}
            </button>
          </div>

          <span className={styles.controlLabel}>
            {t('quota_forecast.burn_rate', { defaultValue: 'Burn rate' })}
          </span>
          <div className={styles.segmented} role="group" aria-label="Burn rate window">
            {BURN_WINDOWS.map((win) => (
              <button
                key={win}
                type="button"
                className={`${styles.segmentedBtn} ${
                  burnWindow === win ? styles.segmentedBtnActive : ''
                }`}
                onClick={() => setBurnWindow(win)}
              >
                {win}h
              </button>
            ))}
          </div>

          <label className={styles.controlLabel} htmlFor="qf-future-usage">
            {t('quota_forecast.future_usage', { defaultValue: 'Future usage' })}
          </label>
          <select
            id="qf-future-usage"
            className={styles.selectInput}
            value={usageMultiplier}
            onChange={(e) => setUsageMultiplier(Number(e.target.value))}
          >
            {USAGE_MULTIPLIERS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.labelKey, { defaultValue: opt.fallback })}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={`${styles.toggleBtn} ${showAccounts ? styles.toggleBtnActive : ''}`}
            onClick={() => setShowAccounts((prev) => !prev)}
            aria-pressed={showAccounts}
          >
            {t('quota_forecast.accounts_toggle', { defaultValue: 'Accounts' })}
          </button>

          <div className={styles.panGroup}>
            <button
              type="button"
              className={styles.panBtn}
              onClick={handlePanLeft}
              disabled={!canPanLeft}
              aria-label="Pan earlier"
            >
              ‹
            </button>
            <button
              type="button"
              className={styles.panBtn}
              onClick={() => setPanOffsetHours(0)}
            >
              {t('quota_forecast.today', { defaultValue: 'Today' })}
            </button>
            <button
              type="button"
              className={styles.panBtn}
              onClick={handlePanRight}
              disabled={!canPanRight}
              aria-label="Pan later"
            >
              ›
            </button>
          </div>
        </div>
      </div>

      {/* Partial data warnings */}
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

      {/* Content */}
      {loading && !dataset ? (
        <div className={styles.emptyState}>
          <LoadingSpinner />
          <p className={styles.emptyStateDesc}>
            {t('quota_forecast.loading', {
              defaultValue: 'Loading live credentials and quota snapshots...',
            })}
          </p>
        </div>
      ) : visibleForecasts.length === 0 ? (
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
        <div className={styles.poolList}>
          {visibleForecasts.map((pool) => (
            <motion.section
              key={pool.provider}
              className={styles.poolCard}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            >
              <div className={styles.poolHeader}>
                <div className={styles.poolTitleWrap}>
                  <div className={styles.poolTitle}>
                    <span
                      className={styles.providerDot}
                      style={{ background: pool.color }}
                    />
                    <span>{pool.label}</span>
                    <span className={styles.metaBadge}>
                      {pool.healthyAccountCount}/{pool.accounts.length}{' '}
                      {t('quota_forecast.healthy_accounts', { defaultValue: 'available' })}
                    </span>
                    <span className={styles.metaBadge}>
                      {pool.historySource === 'observed'
                        ? t('quota_forecast.history_observed', {
                            defaultValue: 'Observed ({{count}} pts)',
                            count: pool.observedPointCount,
                          })
                        : t('quota_forecast.history_estimated', {
                            defaultValue: 'Estimated cycle',
                          })}
                    </span>
                  </div>
                  <div className={styles.poolMeta}>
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
                          defaultValue: 'Next empty: {{account}} in {{duration}}',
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
                      {t('quota_forecast.pool_remaining', { defaultValue: 'Pool 7d' })}
                    </span>
                    <span className={styles.statValue}>
                      {pool.currentPoolRemainingPercent.toFixed(0)}%
                      <span className={styles.statUnit}> / {pool.poolCapacityPercent}%</span>
                    </span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statLabel}>
                      {t('quota_forecast.burn_metric', {
                        defaultValue: 'Burn ({{window}}h)',
                        window: burnWindow,
                      })}
                    </span>
                    <span className={styles.statValue}>
                      {pool.effectiveBurnRatePerHour.toFixed(2)}%/h
                    </span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statLabel}>
                      {t('quota_forecast.pool_empty', { defaultValue: 'Pool Empty' })}
                    </span>
                    <span
                      className={`${styles.statValue} ${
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
                    <span className={styles.statValue}>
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

              {showAccounts && (
                <div className={styles.tableWrap}>
                  <table className={styles.accountTable}>
                    <thead>
                      <tr>
                        <th>{t('quota_forecast.col_account', { defaultValue: 'Account' })}</th>
                        <th>{t('quota_forecast.col_origin', { defaultValue: 'Origin / Route' })}</th>
                        <th>{t('quota_forecast.col_7d', { defaultValue: '7d Remaining' })}</th>
                        <th>{t('quota_forecast.col_burn', { defaultValue: 'Burn Rate' })}</th>
                        <th>{t('quota_forecast.col_resets', { defaultValue: 'Resets At' })}</th>
                        <th>{t('quota_forecast.col_usage', { defaultValue: '7d Usage' })}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pool.accounts.map((acc) => {
                        const accBurn = resolveAccountBurnRate(acc, burnWindow);
                        return (
                          <tr key={acc.id}>
                            <td>
                              <div className={styles.accountNameCell}>
                                <span className={styles.accountAlias} title={showEmails ? acc.alias : acc.maskedLabel}>
                                  {showEmails ? acc.alias : acc.maskedLabel}
                                </span>
                                <span
                                  className={styles.accountSub}
                                  title={acc.lastErrorSummary ?? undefined}
                                >
                                  {acc.planType ? `${acc.planType.toUpperCase()} · ` : ''}
                                  {acc.remaining5h !== null
                                    ? `5h: ${acc.remaining5h.toFixed(0)}%`
                                    : t('quota_forecast.weekly_window', { defaultValue: '7d weekly' })}
                                  {acc.remaining7d <= 0
                                    ? ` · ${t('quota_forecast.limit_exhausted', { defaultValue: 'Exhausted' })}`
                                    : acc.lastErrorSummary
                                      ? ` · ${acc.lastErrorSummary}`
                                      : ''}
                                </span>
                              </div>
                            </td>
                            <td>
                              <div className={styles.tagRow}>
                                <span
                                  className={`${styles.miniTag} ${
                                    acc.transport === 'api-key-relay' ? styles.miniTagRelay : ''
                                  }`}
                                >
                                  {acc.originNode}
                                </span>
                                {acc.remaining7d <= 0 && (
                                  <span className={`${styles.miniTag} ${styles.miniTagDisabled}`}>
                                    {t('quota_forecast.limit_exhausted', { defaultValue: 'Exhausted' })}
                                  </span>
                                )}
                                {acc.websockets && (
                                  <span className={`${styles.miniTag} ${styles.miniTagWs}`}>
                                    WS 101
                                  </span>
                                )}
                                <span
                                  className={`${styles.miniTag} ${
                                    acc.priority > 0 ? styles.miniTagPriority : ''
                                  }`}
                                >
                                  {acc.priority > 0
                                    ? t('quota_forecast.priority_pinned', {
                                        defaultValue: 'Primary · P{{priority}}',
                                        priority: acc.priority,
                                      })
                                    : `P${acc.priority}`}
                                </span>
                                {acc.priorityTarget && !acc.disabled && pool.accounts.length > 1 && (() => {
                                  const isPrimary = isExclusivePrimaryAccount(pool.accounts, acc);
                                  const isUpdatingThis =
                                    routingControl.phase === 'updating-priority' &&
                                    routingControl.accountId === acc.id;
                                  return (
                                    <button
                                      type="button"
                                      className={`${styles.priorityActionBtn} ${
                                        isPrimary ? styles.priorityActionBtnActive : ''
                                      }`}
                                      disabled={routingControl.phase !== 'idle'}
                                      onClick={() =>
                                        void handlePrioritizeAccount(pool.accounts, acc)
                                      }
                                    >
                                      {isUpdatingThis
                                        ? t('quota_forecast.updating', {
                                            defaultValue: 'Updating...',
                                          })
                                        : isPrimary
                                          ? t('quota_forecast.reset_priority', {
                                              defaultValue: 'Reset priority',
                                            })
                                          : t('quota_forecast.use_first', {
                                              defaultValue: 'Use first',
                                            })}
                                    </button>
                                  );
                                })()}
                                {acc.disabled && (
                                  <span className={`${styles.miniTag} ${styles.miniTagDisabled}`}>
                                    {t('common.disabled', { defaultValue: 'Disabled' })}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>
                              <div className={styles.quotaBarCell}>
                                <div className={styles.quotaTrack}>
                                  <div
                                    className={styles.quotaFill}
                                    style={{
                                      width: `${acc.remaining7d}%`,
                                      background: pool.color,
                                    }}
                                  />
                                </div>
                                <span className={styles.quotaNumber}>
                                  {acc.remaining7d.toFixed(0)}%
                                </span>
                              </div>
                            </td>
                            <td>{accBurn.toFixed(2)}%/h</td>
                            <td>{formatResetClock(acc.resetsAtMs, pool.nowMs)}</td>
                            <td>
                              {acc.totalCalls.toLocaleString()} calls ·{' '}
                              {formatCompactTokens(acc.totalTokens)} tok
                              {acc.estimatedCostUsd > 0
                                ? ` · $${acc.estimatedCostUsd.toFixed(2)}`
                                : ''}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </motion.section>
          ))}
        </div>
      )}
    </motion.div>
  );
}
