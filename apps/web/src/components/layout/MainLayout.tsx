import {
  ReactNode,
  SVGProps,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate, type Location } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { configurationText } from '@/i18n/configurationWorkspace';
import { Button } from '@/components/ui/Button';
import { acquireOverlayScrollLock } from '@/components/ui/overlayEscapeStack';
import { AppFooter } from '@/components/common/AppFooter';
import { PageTransition } from '@/components/common/PageTransition';
import { TopProgressBar } from '@/components/common/TopProgressBar';
import { DatabaseMaintenanceBanner } from '@/components/common/DatabaseMaintenanceBanner';
import { DatabaseMaintenanceProvider } from '@/components/common/DatabaseMaintenanceContext';
import { MainRoutes } from '@/router/MainRoutes';
import {
  IconSidebarAuthFiles,
  IconSidebarClients,
  IconSidebarConfig,
  IconSidebarDashboard,
  IconSidebarLogs,
  IconSidebarMonitor,
  IconSidebarOauth,
  IconSidebarObserve,
  IconSidebarPinned,
  IconSidebarPlugins,
  IconSidebarProviders,
  IconSidebarQuotaForecast,
  IconSidebarResources,
  IconSidebarSystem,
  IconSidebarUsage,
} from '@/components/ui/icons';
import {
  useAuthStore,
  useConfigStore,
  useLanguageStore,
  useNotificationStore,
  usePluginCatalogStore,
  useThemeStore,
} from '@/stores';
import {
  collectPluginResourceEntries,
  isPluginManagementNavVisible,
  isPluginResourceNavVisible,
} from '@/features/plugins/pluginResources';
import { isOwnedPluginImageSource, resolveOwnedPluginImageURL } from '@/utils/pluginAssets';
import { triggerHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { usePanelFeatureAvailability } from '@/hooks/usePanelFeatureAvailability';
import { clearQuotaForecastCache } from '@/features/quotaForecast/quotaDataLoader';
import { useSwrActivity } from '@/hooks/useSwrQuery';
import { apiClient } from '@/services/api/client';
import {
  NAV_HOVER_INTENT_MS,
  prefetchRouteData,
  scheduleIdleRoutePrewarm,
} from '@/router/routePrefetch';
import { prefixRouteBase, stripRouteBase } from '@/router/routeBase';
import { isHotKeepAliveRoute } from '@/router/routeActivity';
import { LANGUAGE_LABEL_KEYS, LANGUAGE_ORDER, STORAGE_KEY_SIDEBAR } from '@/utils/constants';
import { isSupportedLanguage } from '@/utils/language';
import type { Theme } from '@/types';
import {
  buildCanonicalNavModel,
  CANONICAL_NAV_IDS,
  type NavItem,
  type NavSidebarIconSet,
} from './navRegistry';
import { HotRouteHost, useDesktopHotRoutesEnabled } from './HotRouteHost';
import { NavSelectionHighlight } from './NavSelectionHighlight';
import { RouteErrorBoundary } from './RouteErrorBoundary';

const SIDEBAR_ICON_SIZE = 16;

const getSidebarStorage = (): Pick<Storage, 'getItem' | 'setItem'> | null => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Fall through to the global binding when window.localStorage is inaccessible.
  }
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // Ignore inaccessible global localStorage.
  }
  return null;
};

const readSidebarCollapsedPreference = (): boolean => {
  const storage = getSidebarStorage();
  if (!storage) return false;
  try {
    return storage.getItem(STORAGE_KEY_SIDEBAR) === 'true';
  } catch {
    return false;
  }
};

const writeSidebarCollapsedPreference = (collapsed: boolean): void => {
  const storage = getSidebarStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY_SIDEBAR, String(collapsed));
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
};

const sidebarIcons: NavSidebarIconSet = {
  dashboard: <IconSidebarDashboard size={SIDEBAR_ICON_SIZE} />,
  quotaForecast: <IconSidebarQuotaForecast size={SIDEBAR_ICON_SIZE} />,
  resources: <IconSidebarResources size={SIDEBAR_ICON_SIZE} />,
  clients: <IconSidebarClients size={SIDEBAR_ICON_SIZE} />,
  observe: <IconSidebarObserve size={SIDEBAR_ICON_SIZE} />,
  aiProviders: <IconSidebarProviders size={SIDEBAR_ICON_SIZE} />,
  authFiles: <IconSidebarAuthFiles size={SIDEBAR_ICON_SIZE} />,
  oauth: <IconSidebarOauth size={SIDEBAR_ICON_SIZE} />,
  usageAnalytics: <IconSidebarUsage size={SIDEBAR_ICON_SIZE} />,
  monitoring: <IconSidebarMonitor size={SIDEBAR_ICON_SIZE} />,
  plugins: <IconSidebarPlugins size={SIDEBAR_ICON_SIZE} />,
  config: <IconSidebarConfig size={SIDEBAR_ICON_SIZE} />,
  logs: <IconSidebarLogs size={SIDEBAR_ICON_SIZE} />,
  system: <IconSidebarSystem size={SIDEBAR_ICON_SIZE} />,
  pinned: <IconSidebarPinned size={SIDEBAR_ICON_SIZE} />,
};

// Header action icons - smaller size for header buttons
const headerIconProps: SVGProps<SVGSVGElement> = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': 'true',
  focusable: 'false',
};

const headerIcons = {
  refresh: (
    <svg {...headerIconProps}>
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  ),
  menu: (
    <svg {...headerIconProps}>
      <path d="M4 7h16" />
      <path d="M4 12h16" />
      <path d="M4 17h16" />
    </svg>
  ),
  close: (
    <svg {...headerIconProps}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  ),
  chevronLeft: (
    <svg {...headerIconProps} width={12} height={12}>
      <path d="m15 18-6-6 6-6" />
    </svg>
  ),
  language: (
    <svg {...headerIconProps}>
      <circle cx="12" cy="12" r="10" />
      <path d="M2 12h20" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  ),
  sun: (
    <svg {...headerIconProps}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2" />
      <path d="M12 20v2" />
      <path d="m4.93 4.93 1.41 1.41" />
      <path d="m17.66 17.66 1.41 1.41" />
      <path d="M2 12h2" />
      <path d="M20 12h2" />
      <path d="m6.34 17.66-1.41 1.41" />
      <path d="m19.07 4.93-1.41 1.41" />
    </svg>
  ),
  moon: (
    <svg {...headerIconProps}>
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z" />
    </svg>
  ),
  autoTheme: (
    <svg {...headerIconProps}>
      <rect x="4" y="5" width="16" height="11" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 16v5" />
      <path d="M9 11a3 3 0 0 1 5.2-2" />
      <path d="M14.5 7v2h-2" />
      <path d="M15 11a3 3 0 0 1-5.2 2" />
      <path d="M9.5 15v-2h2" />
    </svg>
  ),
  logout: (
    <svg {...headerIconProps}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5" />
      <path d="M21 12H9" />
    </svg>
  ),
};

const THEME_OPTIONS: Array<{
  key: Theme;
  labelKey: string;
  icon: ReactNode;
}> = [
  { key: 'auto', labelKey: 'theme.auto', icon: headerIcons.autoTheme },
  { key: 'white', labelKey: 'theme.white', icon: headerIcons.sun },
  { key: 'dark', labelKey: 'theme.dark', icon: headerIcons.moon },
];

function PluginSidebarIcon({ src }: { src: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = Boolean(src) && failedSrc !== src;

  return showImage ? (
    <img key={src} src={src} alt="" onError={() => setFailedSrc(src)} />
  ) : (
    <IconSidebarPlugins size={SIDEBAR_ICON_SIZE} />
  );
}

interface MainLayoutProps {
  routeBase?: string;
  navigationBase?: string;
  enablePinnedNav?: boolean;
  onLogout?: () => void;
  logoutDisabled?: boolean;
  hasUnsavedChanges?: boolean;
  navigationDisabled?: boolean;
  contentFooter?: ReactNode;
  /** Optional intent signal when the user hovers or focuses an inactive nav link. */
  onNavItemIntent?: (path: string) => void;
  /**
   * Optional host-owned route seam. Full Web uses this only for resources
   * whose authority is not the historical CPA panel (for example the
   * Manager-owned Fresh New Key/Config pages). Returning undefined keeps the
   * existing CPAMP route tree unchanged; returning null deliberately renders
   * an unavailable-state page without invoking a legacy request.
   */
  renderRoute?: (pathname: string) => ReactNode | undefined;
}

function MainLayoutContent({
  routeBase = '',
  navigationBase = '',
  renderRoute,
  onLogout,
  logoutDisabled = false,
  hasUnsavedChanges = false,
  navigationDisabled = false,
  contentFooter,
  onNavItemIntent,
}: MainLayoutProps = {}) {
  const { t } = useTranslation();
  const { showNotification, showConfirmation } = useNotificationStore();
  const logoutBlockedRef = useRef(logoutDisabled);
  useEffect(() => { logoutBlockedRef.current = logoutDisabled; }, [logoutDisabled]);
  const location = useLocation();
  const navigate = useNavigate();
  const routePathname = stripRouteBase(location.pathname, routeBase);
  const isShellFreeAnnualReview =
    !__PANEL_LITE__ &&
    (routePathname === '/annual-review' ||
      routePathname === '/annual-review/' ||
      routePathname === '/annual-story' ||
      routePathname === '/annual-story/');

  const logout = useAuthStore((state) => state.logout);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const apiBase = useAuthStore((state) => state.apiBase);
  const managementKey = useAuthStore((state) => state.managementKey);
  const swrActive = useSwrActivity();
  const supportsPlugin = useAuthStore((state) => state.supportsPlugin);

  const config = useConfigStore((state) => state.config);
  const fetchConfig = useConfigStore((state) => state.fetchConfig);
  const featureAvailability = usePanelFeatureAvailability();

  const theme = useThemeStore((state) => state.theme);
  const setTheme = useThemeStore((state) => state.setTheme);
  const language = useLanguageStore((state) => state.language);
  const setLanguage = useLanguageStore((state) => state.setLanguage);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    readSidebarCollapsedPreference()
  );
  const [languageMenuOpen, setLanguageMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const pluginCatalogEnabled = usePluginCatalogStore((state) => state.pluginsEnabled);
  const catalogPlugins = usePluginCatalogStore((state) => state.plugins);
  const manifestsByPluginId = usePluginCatalogStore((state) => state.manifestsByPluginId);
  const ensurePluginCatalogLoaded = usePluginCatalogStore((state) => state.ensureLoaded);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const languageMenuRef = useRef<HTMLDivElement | null>(null);
  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const refreshOwnerRef = useRef<object | null>(null);
  useLayoutEffect(() => {
    refreshOwnerRef.current = {};
    return () => {
      refreshOwnerRef.current = null;
    };
  }, []);

  const fullBrandName = 'proxy';
  const isLogsPage = routePathname.startsWith('/logs');
  const logsTabParam = isLogsPage ? new URLSearchParams(location.search).get('tab') : null;
  const isLogsViewportLocked =
    isLogsPage && logsTabParam !== 'errors' && logsTabParam !== 'settings';
  const isPluginResourcePage = routePathname.startsWith('/plugin-pages');
  const showSidebarLabels = !sidebarCollapsed || sidebarOpen;
  const configPluginsEnabled = config?.pluginsEnabled;
  const pluginControlMenuVisible = isPluginManagementNavVisible({ supportsPlugin });
  const desktopHotRoutesEnabled = useDesktopHotRoutesEnabled();
  const hotRouteResetScope = JSON.stringify([
    apiBase ?? '',
    managementKey ?? '',
    Boolean(isAuthenticated),
    routeBase,
  ]);
  const renderRouteElement = (targetLocation: Location) => {
    const routePath = stripRouteBase(targetLocation.pathname, routeBase);
    const override = renderRoute?.(routePath);
    if (override !== undefined) return override;
    return (
      <MainRoutes
        location={
          routeBase && navigationBase
            ? { ...targetLocation, pathname: routePath }
            : targetLocation
        }
      />
    );
  };

  // 将顶部悬浮控制区高度写入 CSS 变量，供移动端粘性元素和浮层避让。
  useLayoutEffect(() => {
    if (isShellFreeAnnualReview) {
      return;
    }
    const updateHeaderHeight = () => {
      const height = headerRef.current?.offsetHeight;
      if (height) {
        document.documentElement.style.setProperty('--header-height', `${height}px`);
      }
    };

    updateHeaderHeight();

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && headerRef.current
        ? new ResizeObserver(updateHeaderHeight)
        : null;
    if (resizeObserver && headerRef.current) {
      resizeObserver.observe(headerRef.current);
    }

    window.addEventListener('resize', updateHeaderHeight);

    return () => {
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
      window.removeEventListener('resize', updateHeaderHeight);
    };
  }, [isShellFreeAnnualReview]);
  // 将主内容区的中心点写入 CSS 变量，供底部浮层（配置面板操作栏、提供商导航）对齐到内容区
  useLayoutEffect(() => {
    if (isShellFreeAnnualReview) {
      return;
    }
    const updateContentCenter = () => {
      const el = contentRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      document.documentElement.style.setProperty('--content-center-x', `${centerX}px`);
    };

    updateContentCenter();

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && contentRef.current
        ? new ResizeObserver(updateContentCenter)
        : null;

    if (resizeObserver && contentRef.current) {
      resizeObserver.observe(contentRef.current);
    }

    window.addEventListener('resize', updateContentCenter);

    return () => {
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
      window.removeEventListener('resize', updateContentCenter);
      document.documentElement.style.removeProperty('--content-center-x');
    };
  }, [isShellFreeAnnualReview]);

  useEffect(() => {
    if (!languageMenuOpen) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (!languageMenuRef.current?.contains(event.target as Node)) {
        setLanguageMenuOpen(false);
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLanguageMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [languageMenuOpen]);

  useEffect(() => {
    if (!themeMenuOpen) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (!themeMenuRef.current?.contains(event.target as Node)) {
        setThemeMenuOpen(false);
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setThemeMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [themeMenuOpen]);

  const toggleLanguageMenu = useCallback(() => {
    setLanguageMenuOpen((prev) => !prev);
    setThemeMenuOpen(false);
  }, []);

  const toggleThemeMenu = useCallback(() => {
    setThemeMenuOpen((prev) => !prev);
    setLanguageMenuOpen(false);
  }, []);

  const handleThemeSelect = useCallback(
    (nextTheme: Theme) => {
      setTheme(nextTheme);
      setThemeMenuOpen(false);
    },
    [setTheme]
  );

  const handleLanguageSelect = useCallback(
    (nextLanguage: string) => {
      if (!isSupportedLanguage(nextLanguage)) {
        return;
      }
      setLanguage(nextLanguage);
      setLanguageMenuOpen(false);
    },
    [setLanguage]
  );

  useEffect(() => {
    fetchConfig().catch(() => {
      // ignore initial failure; login flow会提示
    });
  }, [fetchConfig]);

  const routePrefetchContext = useMemo(
    () => ({
      apiBase,
      managementKey,
      managerServiceBase: featureAvailability.managerServiceBase,
      requestMonitoringAvailable: featureAvailability.requestMonitoringAvailable,
      modelPricesAvailable: featureAvailability.modelPricesAvailable,
      usageMaintenanceAvailable: featureAvailability.managerServiceAvailable,
    }),
    [
      apiBase,
      managementKey,
      featureAvailability.managerServiceBase,
      featureAvailability.requestMonitoringAvailable,
      featureAvailability.modelPricesAvailable,
      featureAvailability.managerServiceAvailable,
    ]
  );

  const hoverPrefetchTimerRef = useRef<number | undefined>(undefined);

  const cancelPendingHoverPrefetch = useCallback(() => {
    window.clearTimeout(hoverPrefetchTimerRef.current);
    hoverPrefetchTimerRef.current = undefined;
  }, []);

  const triggerNavPrefetch = useCallback(
    (path: string, immediate: boolean) => {
      cancelPendingHoverPrefetch();
      if (immediate) {
        prefetchRouteData(path, routePrefetchContext);
        return;
      }
      hoverPrefetchTimerRef.current = window.setTimeout(() => {
        hoverPrefetchTimerRef.current = undefined;
        prefetchRouteData(path, routePrefetchContext);
      }, NAV_HOVER_INTENT_MS);
    },
    [cancelPendingHoverPrefetch, routePrefetchContext]
  );

  useEffect(() => cancelPendingHoverPrefetch, [cancelPendingHoverPrefetch]);

  useEffect(() => {
    if (connectionStatus !== 'connected') {
      clearQuotaForecastCache();
    }
  }, [connectionStatus]);

  useEffect(() => {
    if (connectionStatus !== 'connected' || featureAvailability.checking) {
      return;
    }
    return scheduleIdleRoutePrewarm(routePathname, routePrefetchContext);
  }, [connectionStatus, featureAvailability.checking, routePathname, routePrefetchContext]);

  const prevConfigPluginsEnabledRef = useRef(configPluginsEnabled);

  useEffect(() => {
    const configChanged = prevConfigPluginsEnabledRef.current !== configPluginsEnabled;
    prevConfigPluginsEnabledRef.current = configPluginsEnabled;
    if (connectionStatus !== 'connected' || !supportsPlugin) {
      return;
    }
    void ensurePluginCatalogLoaded(configChanged ? { force: true } : undefined);
  }, [apiBase, configPluginsEnabled, connectionStatus, ensurePluginCatalogLoaded, supportsPlugin]);

  const pluginResources = useMemo(() => {
    if (
      connectionStatus !== 'connected' ||
      !isPluginResourceNavVisible({
        supportsPlugin,
        pluginsEnabled: pluginCatalogEnabled,
      })
    ) {
      return [];
    }
    return collectPluginResourceEntries(catalogPlugins).map((entry) => ({
      ...entry,
      pluginLogo: isOwnedPluginImageSource(entry.pluginID, entry.pluginLogo)
        ? entry.pluginLogo
        : '',
    }));
  }, [catalogPlugins, connectionStatus, pluginCatalogEnabled, supportsPlugin]);

  const pluginIconByRoute = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of pluginResources) {
      map.set(
        entry.route,
        resolveOwnedPluginImageURL(entry.pluginID, entry.pluginLogo, apiBase)
      );
    }
    return map;
  }, [apiBase, pluginResources]);

  const activePluginPageId = (() => {
    if (!isPluginResourcePage) return '';
    const match = /^\/plugin-pages\/([^/]+)(?:\/|$)/.exec(routePathname);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  })();
  const isPluginPageNativeTransparent = Boolean(
    activePluginPageId && manifestsByPluginId[activePluginPageId]?.ui?.nativeKit === true
  );

  const {
    dashboardItem: dashboardNavItem,
    canonicalSections,
    canonicalItems: navItems,
    canonicalNavOrder: navOrder,
  } = buildCanonicalNavModel({
    t,
    icons: sidebarIcons,
    featureAvailability,
    hasHostRoutes: Boolean(renderRoute),
    pluginControlMenuVisible,
    pluginResources,
    apiBase,
    renderPluginIcon: (src) => <PluginSidebarIcon src={src} />,
  });
  for (const section of canonicalSections) {
    if (section.id !== 'plugins') continue;
    for (const item of section.items) {
      const resolvedIcon = pluginIconByRoute.get(item.path);
      if (resolvedIcon !== undefined) {
        item.icon = <PluginSidebarIcon src={resolvedIcon} />;
      }
    }
  }

  const navItemById = new Map<string, NavItem>(navItems.map((item) => [item.id, item]));
  const pickNavItems = (ids: readonly string[]): NavItem[] =>
    ids.map((id) => navItemById.get(id)).filter((item): item is NavItem => Boolean(item));

  const observeSection = canonicalSections.find((section) => section.id === 'observe');
  const observeClusterItems = observeSection?.items ?? [];
  const observeClusterIds = new Set(observeClusterItems.map((item) => item.id));

  const systemClusterItems = pickNavItems([
    CANONICAL_NAV_IDS.systemConfig,
    CANONICAL_NAV_IDS.runtimeStatus,
    CANONICAL_NAV_IDS.usageMaintenance,
  ]);
  const systemClusterIds = new Set(systemClusterItems.map((item) => item.id));

  const pluginSectionItems =
    canonicalSections.find((section) => section.id === 'plugins')?.items ?? [];

  const flatPrimaryItems: NavItem[] = [
    dashboardNavItem,
    ...pickNavItems([
      CANONICAL_NAV_IDS.quotaForecast,
      CANONICAL_NAV_IDS.accounts,
      CANONICAL_NAV_IDS.aiProviders,
      CANONICAL_NAV_IDS.oauth,
      CANONICAL_NAV_IDS.logs,
    ]),
  ];

  const flatSecondaryItems: NavItem[] = [
    ...pickNavItems([CANONICAL_NAV_IDS.gatewayManagement, CANONICAL_NAV_IDS.apiKeys]),
    ...pluginSectionItems,
    ...pickNavItems([CANONICAL_NAV_IDS.updates, CANONICAL_NAV_IDS.systemConfig]),
  ];

  const getRouteOrder = (pathname: string) => {
    const trimmedPath =
      pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
    const normalizedPath = trimmedPath === '/dashboard' ? '/' : trimmedPath;

    const aiProvidersIndex = navOrder.indexOf('/ai-providers');
    if (aiProvidersIndex !== -1) {
      if (normalizedPath === '/ai-providers') return aiProvidersIndex;
      if (normalizedPath.startsWith('/ai-providers/')) {
        if (normalizedPath.startsWith('/ai-providers/gemini')) return aiProvidersIndex + 0.1;
        if (normalizedPath.startsWith('/ai-providers/codex')) return aiProvidersIndex + 0.2;
        if (normalizedPath.startsWith('/ai-providers/claude')) return aiProvidersIndex + 0.3;
        if (normalizedPath.startsWith('/ai-providers/vertex')) return aiProvidersIndex + 0.4;
        if (normalizedPath.startsWith('/ai-providers/openai')) return aiProvidersIndex + 0.6;
        return aiProvidersIndex + 0.05;
      }
    }

    const exactIndex = navOrder.indexOf(normalizedPath);
    if (exactIndex !== -1) return exactIndex;
    const nestedIndex = navOrder.findIndex(
      (path) => path !== '/' && normalizedPath.startsWith(`${path}/`)
    );
    return nestedIndex === -1 ? null : nestedIndex;
  };

  const getTransitionVariant = useCallback((fromPathname: string, toPathname: string) => {
    const normalize = (pathname: string) => {
      const trimmed =
        pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
      return trimmed === '/dashboard' ? '/' : trimmed;
    };

    const from = normalize(fromPathname);
    const to = normalize(toPathname);
    const isAccounts = (pathname: string) => pathname === '/accounts';
    const isAiProviders = (pathname: string) =>
      pathname === '/ai-providers' || pathname.startsWith('/ai-providers/');
    if (isAccounts(from) && isAccounts(to)) return 'ios';
    if (isAiProviders(from) && isAiProviders(to)) return 'ios';
    return 'none';
  }, []);

  const handleRefreshAll = async () => {
    const owner = refreshOwnerRef.current;
    const { isAuthenticated, connectionStatus, supportsPlugin } = useAuthStore.getState();
    if (!owner || !isAuthenticated || connectionStatus === 'connecting') return;
    const connectionEpoch = apiClient.getConnectionEpoch();
    const results = await Promise.allSettled([
      fetchConfig(undefined, true),
      connectionStatus === 'connected' && supportsPlugin
        ? ensurePluginCatalogLoaded({ force: true })
        : Promise.resolve(),
      triggerHeaderRefresh(),
    ]);
    if (
      refreshOwnerRef.current !== owner ||
      apiClient.getConnectionEpoch() !== connectionEpoch ||
      !useAuthStore.getState().isAuthenticated
    ) {
      return;
    }
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected && rejected.status === 'rejected') {
      const reason = rejected.reason;
      const message =
        typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : '';
      showNotification(
        `${t('notification.refresh_failed')}${message ? `: ${message}` : ''}`,
        'error'
      );
      return;
    }
    showNotification(t('notification.data_refreshed'), 'success');
  };
  const handleLogout = () => {
    if (logoutDisabled) return;
    const finishLogout = () => {
      if (logoutBlockedRef.current) return;
      if (onLogout) onLogout();
      else logout();
    };
    if (hasUnsavedChanges) {
      showConfirmation({
        title: configurationText('leaveTitle'),
        message: configurationText('leaveHelp'),
        confirmText: configurationText('leaveConfirm'),
        cancelText: configurationText('keep'),
        variant: 'danger',
        onConfirm: finishLogout,
      });
      return;
    }
    finishLogout();
  };
  const mobileSidebarToggleLabel = sidebarOpen
    ? t('sidebar.toggle_collapse', { defaultValue: 'Close navigation' })
    : t('sidebar.toggle_expand', { defaultValue: 'Open navigation' });
  const desktopSidebarToggleLabel = sidebarCollapsed
    ? t('sidebar.toggle_expand', { defaultValue: 'Expand sidebar' })
    : t('sidebar.toggle_collapse', { defaultValue: 'Collapse sidebar' });
  const normalizedLocationPath =
    routePathname.length > 1 && routePathname.endsWith('/')
      ? routePathname.slice(0, -1)
      : routePathname;
  const currentPath = normalizedLocationPath === '/dashboard' ? '/' : normalizedLocationPath;
  const matchesNavPath = (item: NavItem, pathname: string) => {
    if (renderRoute && item.path === '/config' && pathname === '/gateway') {
      return true;
    }
    return item.path === '/' || item.exact
      ? pathname === item.path
      : pathname === item.path || pathname.startsWith(`${item.path}/`);
  };
  const activeNavItem =
    [...navItems]
      .sort((a, b) => b.path.length - a.path.length)
      .find((item) => matchesNavPath(item, currentPath)) ?? null;
  const activeSidebarItemId = !activeNavItem
    ? null
    : observeClusterIds.has(activeNavItem.id)
      ? CANONICAL_NAV_IDS.quotaForecast
      : systemClusterIds.has(activeNavItem.id)
        ? CANONICAL_NAV_IDS.systemConfig
        : activeNavItem.id;
  const activeSubTabs: NavItem[] =
    activeNavItem && observeClusterIds.has(activeNavItem.id) && observeClusterItems.length > 1
      ? observeClusterItems
      : activeNavItem && systemClusterIds.has(activeNavItem.id) && systemClusterItems.length > 1
        ? systemClusterItems
        : [];
  const isHotRouteActive = desktopHotRoutesEnabled && isHotKeepAliveRoute(currentPath);
  const activeNavHighlightKey = activeSidebarItemId ? `item:${activeSidebarItemId}` : null;
  const navHighlightLayoutKey = [
    showSidebarLabels ? 'expanded' : 'collapsed',
    flatPrimaryItems.length,
    flatSecondaryItems.length,
  ].join('::');

  useEffect(() => {
    if (!sidebarOpen) return;
    const mobileViewport = window.matchMedia('(max-width: 768px)');
    const handleViewportChange = (event: MediaQueryListEvent) => {
      if (!event.matches) setSidebarOpen(false);
    };
    mobileViewport.addEventListener('change', handleViewportChange);
    const previousFocus = document.activeElement as HTMLElement | null;
    const releaseScrollLock = acquireOverlayScrollLock('drawer');
    const focusable = () =>
      Array.from(
        sidebarRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])') ?? []
      );
    focusable()[0]?.focus();
    const handleKeyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSidebarOpen(false);
      if (event.key !== 'Tab') return;
      const items = focusable();
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', handleKeyboard);
    return () => {
      releaseScrollLock();
      document.removeEventListener('keydown', handleKeyboard);
      mobileViewport.removeEventListener('change', handleViewportChange);
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [sidebarOpen]);

  const handleNavClick = (
    event: React.MouseEvent<HTMLAnchorElement>,
    path: string,
    target: string
  ) => {
    if (navigationDisabled) {
      event.preventDefault();
      return;
    }
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    setSidebarOpen(false);
    navigate(navigationBase ? path : routeBase ? target : path);
  };

  const handleDesktopSidebarToggle = () => {
    const nextCollapsed = !sidebarCollapsed;
    setSidebarCollapsed(nextCollapsed);
    writeSidebarCollapsedPreference(nextCollapsed);
  };

  const renderFlatNavLink = (item: NavItem) => {
    const target = prefixRouteBase(item.path, navigationBase || routeBase);
    const active = activeSidebarItemId === item.id;
    return (
      <a
        key={item.id}
        href={target}
        aria-current={active ? 'page' : undefined}
        aria-disabled={navigationDisabled || undefined}
        className={`nav-item ${active ? 'active' : ''}`}
        data-nav-highlight-key={`item:${item.id}`}
        onMouseEnter={() => {
          if (!navigationDisabled && !active) {
            onNavItemIntent?.(item.path);
            triggerNavPrefetch(item.path, false);
          }
        }}
        onMouseLeave={() => {
          cancelPendingHoverPrefetch();
        }}
        onFocus={() => {
          if (!navigationDisabled && !active) {
            onNavItemIntent?.(item.path);
            triggerNavPrefetch(item.path, true);
          }
        }}
        onClick={(event) => handleNavClick(event, item.path, target)}
        title={item.label}
      >
        <span className="nav-icon">{item.icon}</span>
        {showSidebarLabels && <span className="nav-label">{item.label}</span>}
      </a>
    );
  };

  if (isShellFreeAnnualReview) {
    return (
      <>
        {renderRouteElement(location)}
        {contentFooter ? (
          <div hidden aria-hidden="true">
            {contentFooter}
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div
      className={[
        'app-shell',
        sidebarCollapsed ? 'sidebar-is-collapsed' : '',
        isPluginResourcePage ? 'plugin-resource-shell' : '',
        isPluginResourcePage && isPluginPageNativeTransparent
          ? 'plugin-resource-shell-transparent'
          : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <header className="main-header" ref={headerRef}>
        <div className="navbar">
          <div className="navbar-left">
            <button
              type="button"
              className="hamburger-container mobile-menu-trigger"
              onClick={() => {
                if (window.matchMedia('(max-width: 768px)').matches) {
                  setSidebarOpen((prev) => !prev);
                  return;
                }
                handleDesktopSidebarToggle();
              }}
              title={mobileSidebarToggleLabel}
              aria-label={mobileSidebarToggleLabel}
            >
              {sidebarOpen ? headerIcons.close : headerIcons.menu}
            </button>
          </div>

          <div className="navbar-right">
            <Button
              variant="ghost"
              size="sm"
              onClick={handleRefreshAll}
              title={t('header.refresh_all')}
              aria-label={t('header.refresh_all')}
            >
              {headerIcons.refresh}
            </Button>

            <div
              className={`language-menu ${languageMenuOpen ? 'open' : ''}`}
              ref={languageMenuRef}
            >
              <Button
                variant="ghost"
                size="sm"
                onClick={toggleLanguageMenu}
                title={t('language.switch')}
                aria-label={t('language.switch')}
                aria-haspopup="menu"
                aria-expanded={languageMenuOpen}
              >
                {headerIcons.language}
              </Button>
              {languageMenuOpen && (
                <div
                  className="notification entering language-menu-popover"
                  role="menu"
                  aria-label={t('language.switch')}
                >
                  {LANGUAGE_ORDER.map((lang) => (
                    <button
                      key={lang}
                      type="button"
                      className={`language-menu-option ${language === lang ? 'active' : ''}`}
                      onClick={() => handleLanguageSelect(lang)}
                      role="menuitemradio"
                      aria-checked={language === lang}
                    >
                      <span>{t(LANGUAGE_LABEL_KEYS[lang])}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className={`theme-menu ${themeMenuOpen ? 'open' : ''}`} ref={themeMenuRef}>
              <Button
                variant="ghost"
                size="sm"
                onClick={toggleThemeMenu}
                title={t('theme.switch')}
                aria-label={t('theme.switch')}
                aria-haspopup="menu"
                aria-expanded={themeMenuOpen}
              >
                {theme === 'auto'
                  ? headerIcons.autoTheme
                  : theme === 'dark'
                    ? headerIcons.moon
                    : headerIcons.sun}
              </Button>
              {themeMenuOpen && (
                <div
                  className="notification entering theme-menu-popover"
                  role="menu"
                  aria-label={t('theme.switch')}
                >
                  {THEME_OPTIONS.map((option) => (
                    <button
                      key={option.key}
                      type="button"
                      className={`theme-option ${theme === option.key ? 'active' : ''}`}
                      onClick={() => handleThemeSelect(option.key)}
                      role="menuitemradio"
                      aria-checked={theme === option.key}
                      title={t(option.labelKey)}
                      aria-label={t(option.labelKey)}
                    >
                      <span className="theme-option-icon">{option.icon}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <Button
              variant="ghost"
              size="sm"
              onClick={handleLogout}
              disabled={logoutDisabled}
              title={t('header.logout')}
              aria-label={t('header.logout')}
            >
              {headerIcons.logout}
            </Button>
          </div>
        </div>
        <TopProgressBar active={swrActive} className="main-header-progress" />
      </header>

      <div className="main-body">
        <button
          type="button"
          className={`sidebar-backdrop ${sidebarOpen ? 'visible' : ''}`}
          onClick={() => setSidebarOpen(false)}
          aria-label={t('common.close')}
          aria-hidden={!sidebarOpen}
          tabIndex={sidebarOpen ? 0 : -1}
        />

        <aside
          ref={sidebarRef}
          aria-label={t('common.navigation')}
          className={[
            'sidebar',
            sidebarOpen ? 'open' : '',
            sidebarCollapsed ? 'collapsed' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <div className="sidebar-brand" title={fullBrandName}>
            <a
              href={prefixRouteBase('/', navigationBase || routeBase)}
              className="sidebar-brand-proxy"
              onClick={(event) =>
                handleNavClick(
                  event,
                  '/',
                  prefixRouteBase('/', navigationBase || routeBase)
                )
              }
            >
              <span className="sidebar-brand-badge" aria-hidden="true">
                <svg width="22" height="22" viewBox="0 0 100 100" fill="none">
                  <defs>
                    <mask id="proxy-sidebar-cutout">
                      <rect width="100" height="100" fill="white" />
                      <g
                        stroke="black"
                        strokeWidth="12"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        fill="none"
                      >
                        <path d="M 3 27 C 26 27, 29 50, 45 50" />
                        <path d="M 3 73 C 26 73, 29 50, 45 50" />
                        <path d="M 43 50 L 57 50" />
                        <path d="M 55 50 C 67 50, 68 27, 97 27" />
                        <path d="M 55 50 L 97 50" />
                        <path d="M 55 50 C 67 50, 68 73, 97 73" />
                      </g>
                    </mask>
                  </defs>
                  <circle
                    cx="50"
                    cy="50"
                    r="44"
                    fill="currentColor"
                    mask="url(#proxy-sidebar-cutout)"
                  />
                </svg>
              </span>
              {showSidebarLabels && <span className="sidebar-brand-name">{fullBrandName}</span>}
            </a>
          </div>

          <nav className="nav-section">
            <NavSelectionHighlight
              activeKey={activeNavHighlightKey}
              layoutKey={navHighlightLayoutKey}
            >
              {flatPrimaryItems.map((item) => renderFlatNavLink(item))}
              {flatSecondaryItems.length > 0 && (
                <div className="nav-flat-divider" role="separator" />
              )}
              {flatSecondaryItems.map((item) => renderFlatNavLink(item))}
            </NavSelectionHighlight>
          </nav>
        </aside>

        <button
          type="button"
          className={`sidebar-edge-toggle ${sidebarCollapsed ? 'is-collapsed' : ''}`}
          onClick={handleDesktopSidebarToggle}
          title={desktopSidebarToggleLabel}
          aria-label={desktopSidebarToggleLabel}
          aria-expanded={!sidebarCollapsed}
        >
          {headerIcons.chevronLeft}
        </button>

        <div
          className={[
            'content',
            isLogsViewportLocked ? 'content-logs' : '',
            isPluginResourcePage ? 'content-plugin-resource' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          ref={contentRef}
        >
          <main
            className={[
              'main-content',
              isLogsViewportLocked ? 'main-content-logs' : '',
              isPluginResourcePage ? 'main-content-plugin-resource' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <DatabaseMaintenanceBanner />
            {!isPluginResourcePage ? (
              <div id="main-content-banners" className="main-content-banners" />
            ) : null}
            {activeSubTabs.length > 1 && !isPluginResourcePage ? (
              <nav
                className="workspace-subtabs"
                aria-label={t('common.navigation', { defaultValue: 'Navigation' })}
              >
                {activeSubTabs.map((item) => {
                  const target = prefixRouteBase(item.path, navigationBase || routeBase);
                  const active = activeNavItem?.id === item.id;
                  return (
                    <a
                      key={item.id}
                      href={target}
                      aria-current={active ? 'page' : undefined}
                      aria-disabled={navigationDisabled || undefined}
                      className={`workspace-subtab ${active ? 'is-active' : ''}`}
                      onMouseEnter={() => {
                        if (!navigationDisabled && !active) {
                          onNavItemIntent?.(item.path);
                          triggerNavPrefetch(item.path, false);
                        }
                      }}
                      onMouseLeave={cancelPendingHoverPrefetch}
                      onFocus={() => {
                        if (!navigationDisabled && !active) {
                          onNavItemIntent?.(item.path);
                          triggerNavPrefetch(item.path, true);
                        }
                      }}
                      onClick={(event) => handleNavClick(event, item.path, target)}
                    >
                      {item.label}
                    </a>
                  );
                })}
              </nav>
            ) : null}
            <RouteErrorBoundary resetKey={currentPath}>
              <PageTransition
                key={routeBase || 'main'}
                suppressScroll={isHotRouteActive}
                render={(targetLocation) => {
                  const routePath = stripRouteBase(targetLocation.pathname, routeBase);
                  if (desktopHotRoutesEnabled && isHotKeepAliveRoute(routePath)) {
                    return null;
                  }
                  return renderRouteElement(targetLocation);
                }}
                getRouteOrder={(pathname) => getRouteOrder(stripRouteBase(pathname, routeBase))}
                getTransitionVariant={(fromPathname, toPathname) =>
                  getTransitionVariant(
                    stripRouteBase(fromPathname, routeBase),
                    stripRouteBase(toPathname, routeBase)
                  )
                }
                scrollContainerRef={contentRef}
              />
              <HotRouteHost
                enabled={desktopHotRoutesEnabled}
                resetScope={hotRouteResetScope}
                routePath={currentPath}
                renderRoute={renderRouteElement}
                scrollContainerRef={contentRef}
              />
            </RouteErrorBoundary>
            {contentFooter}
            {!isPluginResourcePage ? (
              <AppFooter
                key={isLogsViewportLocked ? `${currentPath}:compact` : currentPath}
                compact={isLogsViewportLocked}
              />
            ) : null}
          </main>
        </div>
      </div>
    </div>
  );
}

export function MainLayout(props: MainLayoutProps = {}) {
  return (
    <DatabaseMaintenanceProvider>
      <MainLayoutContent {...props} />
    </DatabaseMaintenanceProvider>
  );
}
