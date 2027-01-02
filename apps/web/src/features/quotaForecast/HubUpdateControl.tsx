import { useCallback, useEffect, useRef, useState } from 'react';
import { IconExternalLink, IconRefreshCw } from '@/components/ui/icons';
import { apiClient } from '@/services/api/client';
import { useNotificationStore } from '@/stores';
import type { ConnectionStatus } from '@/types';
import { compareVersions } from '@/utils/version';
import styles from './HubUpdateControl.module.scss';

export interface HubComponentStatus {
  installed: string;
  latest: string;
  update_available: boolean;
  release_url?: string;
}

export interface HubUpgradeJob {
  state: 'idle' | 'running' | 'succeeded' | 'failed' | string;
  target?: string;
  started_at?: string;
  finished_at?: string;
  message?: string;
}

export interface HubUpdateStatus {
  enabled: boolean;
  repo: string;
  checked_at: string;
  cpa: HubComponentStatus;
  panel: HubComponentStatus;
  job: HubUpgradeJob;
  error?: string;
}

export const extractCpampUpstreamVersion = (panelTag: string): string => {
  const match = panelTag.trim().match(/^panel-(v?\d+\.\d+\.\d+)/i);
  if (!match) return '';
  const ver = match[1]!;
  return ver.startsWith('v') || ver.startsWith('V') ? `v${ver.slice(1)}` : `v${ver}`;
};

const normalizeShortVersion = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? `v${trimmed.slice(1)}` : `v${trimmed}`;
};

export interface UseHubUpdateResult {
  status: HubUpdateStatus | 'loading' | 'unavailable' | 'unsupported';
  checking: boolean;
  submitting: 'cpa' | 'panel' | 'all' | null;
  checkNow: () => Promise<void>;
  applyUpdate: (target: 'cpa' | 'panel' | 'all') => Promise<void>;
}

export function useHubUpdateStatus(
  connectionStatus: ConnectionStatus,
  refreshSignal?: number
): UseHubUpdateResult {
  const showNotification = useNotificationStore((state) => state.showNotification);
  const [status, setStatus] = useState<UseHubUpdateResult['status']>('loading');
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState<'cpa' | 'panel' | 'all' | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const fetchStatus = useCallback(async (forceRefresh = false): Promise<HubUpdateStatus | null> => {
    try {
      const suffix = forceRefresh ? '?refresh=1' : '';
      let data: HubUpdateStatus;
      try {
        data = await apiClient.getV8<HubUpdateStatus>(`/hub-update/status${suffix}`);
      } catch (v8Error) {
        const v8Status =
          v8Error && typeof v8Error === 'object' && 'status' in v8Error
            ? (v8Error as { status?: unknown }).status
            : undefined;
        if (v8Status === 404 || v8Status === 405) {
          data = await apiClient.get<HubUpdateStatus>(`/hub-update/status${suffix}`);
        } else {
          throw v8Error;
        }
      }
      if (mountedRef.current && data && typeof data.enabled === 'boolean') {
        setStatus(data.enabled ? data : 'unsupported');
        return data.enabled ? data : null;
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error &&
          (error.status === 404 || error.status === 405)) {
        if (mountedRef.current) setStatus(current => typeof current === 'object' ? current : 'unsupported');
        return null;
      }
    }
    if (mountedRef.current) {
      setStatus(current => current === 'loading' ? 'unavailable' : current);
    }
    return null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (connectionStatus === 'connected') {
      void fetchStatus(false);
    }
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [connectionStatus, refreshSignal, fetchStatus, stopPolling]);

  const startPolling = useCallback(
    (target: 'cpa' | 'panel' | 'all') => {
      stopPolling();
      let attempts = 0;
      pollTimerRef.current = window.setInterval(() => {
        attempts += 1;
        if (attempts > 45) {
          stopPolling();
          showNotification('升级状态轮询超时，请稍后手动刷新确认', 'warning');
          return;
        }
        void fetchStatus(false).then((next) => {
          if (!next) return;
          if (next.job.state === 'succeeded') {
            stopPolling();
            showNotification(next.job.message || `${target.toUpperCase()} 升级完成`, 'success');
            if (target === 'panel' || target === 'all') {
              window.setTimeout(() => window.location.reload(), 1200);
            }
          } else if (next.job.state === 'failed') {
            stopPolling();
            showNotification(next.job.message || `${target.toUpperCase()} 升级失败（已回滚）`, 'error');
          }
        });
      }, 2000);
    },
    [fetchStatus, showNotification, stopPolling]
  );

  const checkNow = useCallback(async () => {
    setChecking(true);
    try {
      const next = await fetchStatus(true);
      if (!next) {
        showNotification('未能获取 Hub 更新状态', 'warning');
      } else if (next.error) {
        showNotification(`检查更新失败: ${next.error}`, 'warning');
      } else if (next.cpa.update_available || next.panel.update_available) {
        showNotification('检测到新版本，可点击卡片内按钮升级', 'info');
      } else {
        showNotification('CPA 与 CPAMP 均已是最新版本', 'success');
      }
    } finally {
      setChecking(false);
    }
  }, [fetchStatus, showNotification]);

  const applyUpdate = useCallback(
    async (target: 'cpa' | 'panel' | 'all') => {
      const label =
        target === 'cpa'
          ? 'CPA 核心网关（短重启约 2 秒，会清空内存会话亲和）'
          : target === 'panel'
            ? 'CPAMP 面板与服务（后台有新版时一并升级，不中断模型对话）'
            : 'CPA 核心网关 + CPAMP 面板与服务';
      if (!window.confirm(`确认立即更新 ${label}？`)) {
        return;
      }
      setSubmitting(target);
      try {
        try {
          await apiClient.postV8('/hub-update/apply', { target });
        } catch (v8Error) {
          const v8Status =
            v8Error && typeof v8Error === 'object' && 'status' in v8Error
              ? (v8Error as { status?: unknown }).status
              : undefined;
          if (v8Status === 404 || v8Status === 405) {
            await apiClient.post('/hub-update/apply', { target });
          } else {
            throw v8Error;
          }
        }
        showNotification('已触发后台升级，正在校验 SHA-256 并原子替换...', 'info');
        setStatus((prev) =>
          typeof prev === 'object'
            ? { ...prev, job: { state: 'running', target, message: `正在升级 ${target}...` } }
            : prev
        );
        startPolling(target);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : '触发升级失败';
        showNotification(msg, 'error');
      } finally {
        setSubmitting(null);
      }
    },
    [showNotification, startPolling]
  );

  return { status, checking, submitting, checkNow, applyUpdate };
}

export interface HubSystemOverviewCardProps {
  heading: string;
  cpaBase: string;
  apiVersion: string;
  managerVersion: string;
  managerTargetVersion?: string;
  buildTimeDisplay: string;
  connectionStatus: ConnectionStatus;
  hub: UseHubUpdateResult;
}

export function HubSystemOverviewCard({
  heading,
  cpaBase,
  apiVersion,
  managerVersion,
  managerTargetVersion,
  buildTimeDisplay,
  connectionStatus,
  hub,
}: HubSystemOverviewCardProps) {
  const { status, checking, submitting, checkNow, applyUpdate } = hub;
  if (status === 'unsupported') return null;
  if (status === 'loading' || status === 'unavailable') {
    const connected = connectionStatus === 'connected';
    const loading = checking || (connected && status === 'loading') || connectionStatus === 'connecting';
    return (
      <div className={styles.overview} aria-busy={loading}>
        <div className={styles.head}>
          <h2 className={styles.heading}>{heading}</h2>
          {loading || !connected ? (
            <span className={styles.tileLabel}>{loading ? '正在加载…' : '未连接'}</span>
          ) : (
            <button type="button" className={styles.btnCheck} onClick={checkNow}>重试</button>
          )}
        </div>
        <div className={styles.grid}>
          {[
            ['CPA 核心网关', apiVersion],
            ['CPAMP 面板与服务', managerVersion],
            ['CPA Base', cpaBase],
            ['上游自动同步', ''],
          ].map(([label, value]) => (
            <div className={styles.tile} key={label}>
              <div className={styles.tileTop}><span className={styles.tileLabel}>{label}</span></div>
              <div className={styles.tileValueRow}>
                <span className={styles.tileValue}>{value || '—'}</span>
              </div>
              <div className={styles.tileFooter}>
                <span>{!loading && connected && !value ? '状态暂不可用' : '\u00a0'}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const running = status.job.state === 'running' || submitting !== null;
  const cpaBusy =
    submitting === 'cpa' ||
    submitting === 'all' ||
    (status.job.state === 'running' && (status.job.target === 'cpa' || status.job.target === 'all'));
  const cpampBusy =
    submitting === 'panel' ||
    submitting === 'all' ||
    (status.job.state === 'running' &&
      (status.job.target === 'panel' || status.job.target === 'all'));

  const cpaInstalled = status.cpa.installed || apiVersion || 'unknown';
  const cpaLatest = status.cpa.latest;
  const cpaHasUpdate = status.cpa.update_available;

  // Unify CPAMP backend binary + custom OLED panel into a single component tile.
  const panelUpstreamVer = extractCpampUpstreamVersion(status.panel.latest || status.panel.installed);
  const cpampCurrentVer = normalizeShortVersion(managerVersion) || status.panel.installed || 'unknown';
  const cpampTargetVer =
    normalizeShortVersion(managerTargetVersion || '') || panelUpstreamVer || status.panel.latest;
  const backendBehind =
    Boolean(cpampTargetVer && cpampCurrentVer) &&
    (compareVersions(cpampTargetVer, cpampCurrentVer) ?? 0) > 0;
  const cpampHasUpdate = status.panel.update_available || backendBehind;

  const anyUpdateAvailable = cpaHasUpdate || cpampHasUpdate;
  const allTarget: 'cpa' | 'panel' | 'all' =
    cpaHasUpdate && cpampHasUpdate ? 'all' : cpaHasUpdate ? 'cpa' : 'panel';

  const repoUrl = `https://github.com/${status.repo}`;
  const cpaReleaseUrl =
    status.cpa.release_url || (cpaInstalled ? `${repoUrl}/releases/tag/${cpaInstalled}` : '');
  const panelReleaseUrl =
    status.panel.release_url ||
    (status.panel.installed ? `${repoUrl}/releases/tag/${status.panel.installed}` : '');

  const jobMessage =
    status.job.state !== 'idle' && status.job.message ? status.job.message : '';

  return (
    <div className={styles.overview}>
      <div className={styles.head}>
        <h2 className={styles.heading}>{heading}</h2>
        <div className={styles.headActions}>
          <button
            type="button"
            className={styles.btnCheck}
            disabled={checking || running}
            onClick={() => void checkNow()}
            title={`检查 ${status.repo} 最新 Release`}
          >
            <IconRefreshCw size={12} />
            {checking ? '检查中...' : anyUpdateAvailable ? '检查' : '检查新版'}
          </button>
          {anyUpdateAvailable && !running && (
            <button
              type="button"
              className={styles.btnPrimary}
              onClick={() => void applyUpdate(allTarget)}
            >
              一键更新
            </button>
          )}
          {running && <span className={styles.pillBusy}>正在升级...</span>}
        </div>
      </div>

      <div className={styles.grid}>
        {/* Tile 1: CPA Core Gateway */}
        <div
          className={`${styles.tile} ${cpaBusy ? styles.tileBusy : cpaHasUpdate ? styles.tileUpdate : ''}`}
        >
          <div className={styles.tileTop}>
            <span className={styles.tileLabel}>CPA 核心网关</span>
            {cpaBusy ? (
              <span className={styles.pillBusy}>升级中</span>
            ) : cpaHasUpdate ? (
              <button
                type="button"
                className={styles.btnTileUp}
                disabled={running}
                onClick={() => void applyUpdate('cpa')}
              >
                升至 {cpaLatest}
              </button>
            ) : (
              <span className={styles.pillOk}>最新</span>
            )}
          </div>
          <div className={styles.tileValueRow}>
            {cpaReleaseUrl ? (
              <a
                className={styles.tileLink}
                href={cpaReleaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={cpaInstalled}
              >
                <span className={styles.tileValue}>{cpaInstalled}</span>
                <IconExternalLink size={12} />
              </a>
            ) : (
              <span className={styles.tileValue} title={cpaInstalled}>
                {cpaInstalled}
              </span>
            )}
            {cpaHasUpdate && cpaLatest && <span className={styles.tileTarget}>→ {cpaLatest}</span>}
          </div>
          <div className={styles.tileFooter}>
            <span>:8317 · 短重启</span>
            <span title={buildTimeDisplay}>构建 {buildTimeDisplay}</span>
          </div>
        </div>

        {/* Tile 2: Unified CPAMP Backend + Custom OLED Panel */}
        <div
          className={`${styles.tile} ${cpampBusy ? styles.tileBusy : cpampHasUpdate ? styles.tileUpdate : ''}`}
        >
          <div className={styles.tileTop}>
            <span className={styles.tileLabel}>CPAMP 面板与服务</span>
            {cpampBusy ? (
              <span className={styles.pillBusy}>升级中</span>
            ) : cpampHasUpdate ? (
              <button
                type="button"
                className={styles.btnTileUp}
                disabled={running}
                onClick={() => void applyUpdate('panel')}
              >
                升至 {cpampTargetVer}
              </button>
            ) : (
              <span className={styles.pillOk}>最新</span>
            )}
          </div>
          <div className={styles.tileValueRow}>
            {panelReleaseUrl ? (
              <a
                className={styles.tileLink}
                href={panelReleaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={`${cpampCurrentVer} (${status.panel.installed || 'custom'})`}
              >
                <span className={styles.tileValue}>{cpampCurrentVer}</span>
                <IconExternalLink size={12} />
              </a>
            ) : (
              <span className={styles.tileValue}>{cpampCurrentVer}</span>
            )}
            {cpampHasUpdate && cpampTargetVer && (
              <span className={styles.tileTarget}>→ {cpampTargetVer}</span>
            )}
          </div>
          <div className={styles.tileFooter}>
            <span>{cpampBusy ? '校验 SHA-256 中...' : ':18317 · 不中断对话'}</span>
            <span>后台 + OLED</span>
          </div>
        </div>

        {/* Tile 3: CPA Base */}
        <div className={styles.tile}>
          <div className={styles.tileTop}>
            <span className={styles.tileLabel}>CPA Base</span>
            <span
              className={
                connectionStatus === 'connected' ? styles.pillOnline : styles.pillOffline
              }
            >
              <span className={styles.dot} />
              {connectionStatus === 'connected' ? '在线' : '离线'}
            </span>
          </div>
          <div className={styles.tileValueRow}>
            <span className={styles.tileValue} title={cpaBase || '-'}>
              {cpaBase || '-'}
            </span>
          </div>
          <div className={styles.tileFooter}>
            <span>Codex WS 101</span>
            <span>本地网关</span>
          </div>
        </div>

        {/* Tile 4: Upstream Auto-Sync */}
        <div className={styles.tile}>
          <div className={styles.tileTop}>
            <span className={styles.tileLabel}>上游自动同步</span>
            <span className={styles.tileLabel}>每日 03:00 UTC</span>
          </div>
          <div className={styles.tileValueRow}>
            <a
              className={styles.tileLink}
              href={`${repoUrl}/releases`}
              target="_blank"
              rel="noopener noreferrer"
              title={status.repo}
            >
              <span className={styles.tileValue}>{status.repo}</span>
              <IconExternalLink size={12} />
            </a>
          </div>
          <div className={styles.tileFooter}>
            {jobMessage ? (
              <span
                className={`${styles.jobNote} ${
                  status.job.state === 'failed'
                    ? styles.jobNoteError
                    : status.job.state === 'succeeded'
                      ? styles.jobNoteOk
                      : ''
                }`}
                title={jobMessage}
              >
                {jobMessage}
              </span>
            ) : (
              <>
                <span>Actions 双分支打包</span>
                <span>手动触发升级</span>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
