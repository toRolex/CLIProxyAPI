import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { IconRefreshCw } from '@/components/ui/icons';
import { apiClient } from '@/services/api/client';
import { useNotificationStore } from '@/stores';
import type { ConnectionStatus } from '@/types';

interface HubComponentStatus {
  installed: string;
  latest: string;
  update_available: boolean;
  release_url?: string;
}

interface HubUpgradeJob {
  state: 'idle' | 'running' | 'succeeded' | 'failed' | string;
  target?: string;
  started_at?: string;
  finished_at?: string;
  message?: string;
}

interface HubUpdateStatus {
  enabled: boolean;
  repo: string;
  checked_at: string;
  cpa: HubComponentStatus;
  panel: HubComponentStatus;
  job: HubUpgradeJob;
  error?: string;
}

interface HubUpdateControlProps {
  connectionStatus: ConnectionStatus;
  refreshSignal?: number;
}

export function HubUpdateControl({ connectionStatus, refreshSignal }: HubUpdateControlProps) {
  const { showNotification } = useNotificationStore();
  const [status, setStatus] = useState<HubUpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState<string | null>(null);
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
      const data = await apiClient.get<HubUpdateStatus>(`/hub-update/status${suffix}`);
      if (mountedRef.current && data && typeof data.enabled === 'boolean') {
        setStatus(data);
        return data;
      }
    } catch {
      // Unsupported upstream CPA or offline during restart: keep existing state quietly.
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
    (target: string) => {
      stopPolling();
      let attempts = 0;
      pollTimerRef.current = window.setInterval(() => {
        attempts += 1;
        if (attempts > 45) {
          stopPolling();
          showNotification('升级状态轮询超时，请稍后手动刷新确认', 'warning');
          return;
        }
        void fetchStatus(true).then((next) => {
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

  const handleCheck = useCallback(async () => {
    setChecking(true);
    try {
      const next = await fetchStatus(true);
      if (!next) {
        showNotification('未能获取薄 Fork 更新状态', 'warning');
      } else if (next.error) {
        showNotification(`检查更新失败: ${next.error}`, 'warning');
      } else if (next.cpa.update_available || next.panel.update_available) {
        showNotification('检测到新版本，可点击按钮更新', 'info');
      } else {
        showNotification('CPA 与面板均已是最新版本', 'success');
      }
    } finally {
      setChecking(false);
    }
  }, [fetchStatus, showNotification]);

  const handleApply = useCallback(
    async (target: 'cpa' | 'panel') => {
      const label =
        target === 'cpa'
          ? 'CPA 核心服务（重启约 1 秒，会清空内存会话亲和）'
          : '定制前端面板（零断流热替换）';
      if (!window.confirm(`确认立即更新 ${label}？`)) {
        return;
      }
      setSubmitting(target);
      try {
        await apiClient.post('/hub-update/apply', { target });
        showNotification(`已触发 ${target.toUpperCase()} 升级，正在后台校验并替换...`, 'info');
        setStatus((prev) =>
          prev ? { ...prev, job: { state: 'running', target, message: `正在升级 ${target}...` } } : prev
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

  if (!status || !status.enabled) {
    return null;
  }

  const running = status.job.state === 'running' || submitting !== null;

  return (
    <div
      style={{
        marginTop: 12,
        padding: '10px 12px',
        borderRadius: 10,
        border: '1px solid var(--app-border)',
        background: 'var(--app-surface-muted)',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        fontSize: 12,
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
        <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Hub 一键更新</span>
        <span style={{ color: 'var(--text-secondary)' }}>
          CPA: <code>{status.cpa.installed || 'unknown'}</code>
          {status.cpa.latest ? ` → ${status.cpa.latest}` : ''}
          {status.cpa.update_available ? ' · 有新版' : ' · 最新'}
        </span>
        <span style={{ color: 'var(--text-secondary)' }}>
          面板: <code>{status.panel.installed || 'builtin'}</code>
          {status.panel.latest ? ` → ${status.panel.latest}` : ''}
          {status.panel.update_available ? ' · 有新版' : ' · 最新'}
        </span>
        {status.job.state !== 'idle' && status.job.message && (
          <span
            style={{
              color:
                status.job.state === 'failed'
                  ? '#ef4444'
                  : status.job.state === 'succeeded'
                    ? '#10b981'
                    : '#f59e0b',
            }}
          >
            [{status.job.state}] {status.job.message}
          </span>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          loading={checking}
          disabled={running}
          onClick={() => void handleCheck()}
          title="检查 toRolex/CLIProxyAPI 最新 Release"
        >
          {!checking && <IconRefreshCw size={12} />} 检查新版
        </Button>
        <Button
          type="button"
          variant={status.cpa.update_available ? 'primary' : 'secondary'}
          size="xs"
          loading={submitting === 'cpa' || (running && status.job.target === 'cpa')}
          disabled={running || !status.cpa.latest}
          onClick={() => void handleApply('cpa')}
        >
          {status.cpa.update_available ? `更新 CPA (${status.cpa.latest})` : '重装/更新 CPA'}
        </Button>
        <Button
          type="button"
          variant={status.panel.update_available ? 'primary' : 'secondary'}
          size="xs"
          loading={submitting === 'panel' || (running && status.job.target === 'panel')}
          disabled={running || !status.panel.latest}
          onClick={() => void handleApply('panel')}
        >
          {status.panel.update_available ? `更新面板 (${status.panel.latest})` : '重装/更新面板'}
        </Button>
      </div>
    </div>
  );
}
