import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MainLayout } from './MainLayout';
import { acquireOverlayScrollLock } from '@/components/ui/overlayEscapeStack';
import type { PluginExtensionManifest, PluginListEntry } from '@/types';
import { STORAGE_KEY_SIDEBAR } from '@/utils/constants';
import { useHeaderRefresh, type HeaderRefreshHandler } from '@/hooks/useHeaderRefresh';
import { apiClient } from '@/services/api/client';

const catalogListeners = new Set<() => void>();
const notifyCatalog = () => {
  for (const listener of catalogListeners) {
    listener();
  }
};

const state = vi.hoisted(() => ({
  fetchConfig: vi.fn().mockResolvedValue({}),
  ensurePluginCatalogLoaded: vi.fn().mockResolvedValue(undefined),
  showNotification: vi.fn(),
  pluginCatalog: {
    pluginsEnabled: false,
    plugins: [] as PluginListEntry[],
    manifestsByPluginId: {} as Record<string, PluginExtensionManifest | null>,
  },
  monitoring: true,
  prices: true,
  monitoringReason: '',
  supportsPlugin: false,
  connectionStatus: 'disconnected',
  apiBase: '',
  isAuthenticated: true,
  lastGetRouteOrder: null as ((pathname: string) => number | null) | null,
  lastPageTransitionSuppressScroll: false,
  lastPageTransitionRender: null as
    | ((location: {
        pathname: string;
        search: string;
        hash: string;
        state: unknown;
        key: string;
      }) => ReactNode)
    | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { label?: string; defaultValue?: string }) =>
      options?.label ? `${key}:${options.label}` : key,
  }),
}));

vi.mock('@/stores', () => {
  const store = (selector: (s: object) => unknown = (value) => value) =>
    selector({
      connectionStatus: state.connectionStatus,
      supportsPlugin: state.supportsPlugin,
      apiBase: state.apiBase,
      isAuthenticated: state.isAuthenticated,
      config: {},
      fetchConfig: state.fetchConfig,
      clearCache: vi.fn(),
      logout: vi.fn(),
      theme: 'dark',
      setTheme: vi.fn(),
      language: 'zh-CN',
      setLanguage: vi.fn(),
      showNotification: state.showNotification,
    });
  const usePluginCatalogStore = <T,>(
    selector: (
      catalog: typeof state.pluginCatalog & { ensureLoaded: typeof state.ensurePluginCatalogLoaded }
    ) => T
  ): T =>
    useSyncExternalStore(
      (listener) => {
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      },
      () =>
        selector({
          ...state.pluginCatalog,
          ensureLoaded: state.ensurePluginCatalogLoaded,
        })
    );
  return {
    useAuthStore: Object.assign(store, { getState: () => state }),
    useConfigStore: store,
    useThemeStore: store,
    useLanguageStore: store,
    useNotificationStore: store,
    usePluginCatalogStore,
  };
});

vi.mock('@/hooks/usePanelFeatureAvailability', () => ({
  usePanelFeatureAvailability: () => ({
    requestMonitoringAvailable: state.monitoring,
    modelPricesAvailable: state.prices,
    reason: state.monitoringReason,
  }),
}));

vi.mock('@/router/MainRoutes', () => ({ MainRoutes: () => null }));

vi.mock('@/components/common/PageTransition', () => ({
  PageTransition: ({
    getRouteOrder,
    suppressScroll,
    render,
  }: {
    getRouteOrder?: (pathname: string) => number | null;
    suppressScroll?: boolean;
    render?: (location: {
      pathname: string;
      search: string;
      hash: string;
      state: unknown;
      key: string;
    }) => ReactNode;
  }) => {
    state.lastGetRouteOrder = getRouteOrder ?? null;
    state.lastPageTransitionSuppressScroll = Boolean(suppressScroll);
    state.lastPageTransitionRender = render ?? null;
    return null;
  },
}));

vi.mock('@/components/common/DatabaseMaintenanceBanner', () => ({
  DatabaseMaintenanceBanner: () => null,
}));

vi.mock('@/components/common/DatabaseMaintenanceContext', () => ({
  DatabaseMaintenanceProvider: ({ children }: { children: React.ReactNode }) => children,
}));

let renderer: ReactTestRenderer | undefined;
let navigate: ReturnType<typeof useNavigate>;
function Navigation() {
  const routerNavigate = useNavigate();
  useEffect(() => {
    navigate = routerNavigate;
  }, [routerNavigate]);
  return null;
}
function HeaderRefreshFixture({ handler }: { handler: HeaderRefreshHandler }) {
  useHeaderRefresh(handler);
  return null;
}

const memory = new Map<string, string>();
const windowListeners = new Map<string, Set<EventListener>>();
let footerTriggerMounts = 0;

async function mount(
  path: string,
  hostRoutes = true,
  options: {
    routeBase?: string;
    headerRefresh?: HeaderRefreshHandler;
  } = {}
) {
  const routeBase = options.routeBase ?? '';
  const initialEntry = routeBase ? `${routeBase}${path === '/' ? '' : path}` : path;
  await act(async () => {
    renderer = create(
      <MemoryRouter initialEntries={[initialEntry]}>
        <Navigation />
        {options.headerRefresh && <HeaderRefreshFixture handler={options.headerRefresh} />}
        <MainLayout
          routeBase={routeBase}
          navigationBase={routeBase}
          renderRoute={hostRoutes ? () => undefined : undefined}
        />
      </MemoryRouter>,
      {
        createNodeMock: (element) => {
          if (element.type === 'button' || element.type === 'a') {
            const props = element.props as Record<string, unknown>;
            if (props['data-testid'] === 'license-notices-trigger') {
              footerTriggerMounts += 1;
            }
            return {
              focus: () => {},
              contains: () => false,
            };
          }
          return null;
        },
      }
    );
  });
}

const navLinks = () =>
  renderer!.root.findAllByType('a').filter((node) => node.props.className?.startsWith('nav-item'));

const subTabLinks = () =>
  renderer!.root
    .findAllByType('a')
    .filter((node) => String(node.props.className ?? '').includes('workspace-subtab'));

const mobileMenuButton = () =>
  renderer!.root
    .findAllByType('button')
    .find((node) => String(node.props.className ?? '').includes('mobile-menu-trigger'))!;

const edgeToggleButton = () =>
  renderer!.root
    .findAllByType('button')
    .find((node) => String(node.props.className ?? '').includes('sidebar-edge-toggle'))!;

beforeEach(() => {
  memory.clear();
  windowListeners.clear();
  footerTriggerMounts = 0;
  catalogListeners.clear();
  state.fetchConfig.mockReset().mockResolvedValue({});
  state.showNotification.mockClear();
  state.ensurePluginCatalogLoaded.mockClear();
  state.ensurePluginCatalogLoaded.mockResolvedValue(undefined);
  state.pluginCatalog = {
    pluginsEnabled: false,
    plugins: [],
    manifestsByPluginId: {},
  };
  state.monitoring = true;
  state.prices = true;
  state.monitoringReason = '';
  state.supportsPlugin = false;
  state.connectionStatus = 'disconnected';
  state.apiBase = '';
  state.isAuthenticated = true;
  state.lastPageTransitionSuppressScroll = false;
  state.lastPageTransitionRender = null;
  state.lastGetRouteOrder = null;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
  });
  vi.stubGlobal('document', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    activeElement: null,
    body: { style: { overflow: '' } },
    documentElement: { style: { overflow: '', setProperty: vi.fn(), removeProperty: vi.fn() } },
  });
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost:5173' },
    innerHeight: 900,
    addEventListener: vi.fn((event: string, listener: EventListener) => {
      const set = windowListeners.get(event) ?? new Set<EventListener>();
      set.add(listener);
      windowListeners.set(event, set);
    }),
    removeEventListener: vi.fn((event: string, listener: EventListener) => {
      windowListeners.get(event)?.delete(listener);
    }),
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: false }),
  });
});

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe('MainLayout header refresh notifications', () => {
  const sessionA = { apiBase: 'https://cpa-a.test', managementKey: 'test-a-key' };
  const sessionB = { apiBase: 'https://cpa-b.test', managementKey: 'test-b-key' };
  const clickRefresh = (): Promise<void> =>
    renderer!.root
      .findAllByType('button')
      .find((node) => node.props['aria-label'] === 'header.refresh_all')!
      .props.onClick();

  beforeEach(() => {
    apiClient.setConfig(sessionA, { newSession: true });
    state.apiBase = sessionA.apiBase;
    state.connectionStatus = 'connected';
    state.supportsPlugin = true;
  });

  it.each([
    ['config', 'logout'],
    ['plugin catalog', 'same-credentials reconnect'],
    ['active page', 'A → B → A'],
  ])('ignores a batch with %s still pending across %s', async (lastTask, transition) => {
    let finish!: () => void;
    const remaining = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const pageRefresh = vi.fn().mockResolvedValue(undefined);
    await mount('/system/runtime', true, { headerRefresh: pageRefresh });
    if (lastTask === 'config') {
      state.fetchConfig.mockImplementationOnce(async () => {
        await remaining;
        throw new Error('Config store reset during fetch');
      });
    } else if (lastTask === 'plugin catalog') {
      state.ensurePluginCatalogLoaded.mockReturnValueOnce(remaining);
      pageRefresh.mockRejectedValueOnce(new Error('old model failure'));
    } else {
      pageRefresh.mockReturnValueOnce(remaining);
    }

    let refresh!: Promise<void>;
    await act(async () => {
      refresh = clickRefresh();
    });
    expect(state.fetchConfig).toHaveBeenCalledWith(undefined, true);
    expect(state.ensurePluginCatalogLoaded).toHaveBeenCalledWith({ force: true });
    expect(pageRefresh).toHaveBeenCalledOnce();
    expect(state.showNotification).not.toHaveBeenCalled();

    if (transition === 'logout') {
      state.isAuthenticated = false;
      apiClient.setConfig({ apiBase: '', managementKey: '' }, { newSession: true });
    } else if (transition === 'same-credentials reconnect') {
      apiClient.setConfig(sessionA, { newSession: true });
    } else {
      apiClient.setConfig(sessionB);
      apiClient.setConfig(sessionA);
    }
    finish();
    await act(async () => {
      await refresh;
    });
    expect(state.showNotification).not.toHaveBeenCalled();
  });

  it('keeps current notifications and does not publish from a replaced layout instance', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await mount('/system/runtime', true, { headerRefresh: () => pending });
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = clickRefresh();
    });
    await act(async () => {
      renderer?.unmount();
    });

    const pageRefresh = vi.fn().mockRejectedValueOnce(new Error('current failure'));
    await mount('/system/runtime', true, { headerRefresh: pageRefresh });
    await act(clickRefresh);
    expect(state.showNotification).toHaveBeenLastCalledWith(
      'notification.refresh_failed: current failure',
      'error'
    );
    await act(clickRefresh);
    expect(state.showNotification).toHaveBeenLastCalledWith('notification.data_refreshed', 'success');

    finish();
    await act(async () => {
      await refresh;
    });
    expect(state.showNotification).toHaveBeenCalledTimes(2);
  });
});

describe('Flat OLED proxy shell navigation', () => {
  it('renders the proxy brand, flat single-level sidebar with one divider, and 4-icon topbar', async () => {
    await mount('/accounts');

    // Brand is renamed to proxy
    const brandName = renderer!.root.findByProps({ className: 'sidebar-brand-name' });
    expect(brandName.children.join('')).toBe('proxy');

    // Flat single-level sidebar with exactly 1 hairline divider and 10 top-level routes
    expect(renderer!.root.findAllByProps({ className: 'nav-flat-divider' })).toHaveLength(1);
    expect(navLinks().map((node) => node.props.href)).toEqual([
      '/',
      '/quota-forecast',
      '/accounts',
      '/ai-providers',
      '/oauth',
      '/logs',
      '/config',
      '/api-keys',
      '/system/updates',
      '/system',
    ]);

    // Minimal 4-icon topbar (Refresh, Language, Theme, Logout) and no breadcrumbs
    expect(renderer!.root.findAllByProps({ className: 'app-breadcrumb' })).toHaveLength(0);
    const navbarRight = renderer!.root.findByProps({ className: 'navbar-right' });
    const topbarButtons = navbarRight.findAllByType('button');
    expect(topbarButtons.map((node) => node.props['aria-label'])).toEqual([
      'header.refresh_all',
      'language.switch',
      'theme.switch',
      'header.logout',
    ]);
  });

  it('highlights the Observe sidebar entry and renders in-page sub-tabs for observe routes', async () => {
    await mount('/usage-analytics');

    expect(
      navLinks()
        .filter((node) => node.props['aria-current'] === 'page')
        .map((node) => node.props.href)
    ).toEqual(['/quota-forecast']);

    expect(subTabLinks().map((node) => node.props.href)).toEqual([
      '/quota-forecast',
      '/monitoring',
      '/usage-analytics',
      '/model-prices',
    ]);
    expect(
      subTabLinks()
        .filter((node) => node.props['aria-current'] === 'page')
        .map((node) => node.props.href)
    ).toEqual(['/usage-analytics']);
  });

  it('highlights System Config and renders in-page sub-tabs for system cluster routes', async () => {
    await mount('/system/runtime');

    expect(
      navLinks()
        .filter((node) => node.props['aria-current'] === 'page')
        .map((node) => node.props.href)
    ).toEqual(['/system']);

    expect(subTabLinks().map((node) => node.props.href)).toEqual([
      '/system',
      '/system/runtime',
      '/usage-maintenance',
    ]);
    expect(
      subTabLinks()
        .filter((node) => node.props['aria-current'] === 'page')
        .map((node) => node.props.href)
    ).toEqual(['/system/runtime']);
  });

  it('selects updates directly without marking system config active', async () => {
    await mount('/system/updates');
    expect(
      navLinks()
        .filter((node) => node.props['aria-current'] === 'page')
        .map((node) => node.props.href)
    ).toEqual(['/system/updates']);
    expect(subTabLinks()).toHaveLength(0);
  });

  it('respects monitoring and model pricing feature gates and hides host-only api-keys in Panel', async () => {
    state.monitoring = false;
    state.prices = false;
    await mount('/quota-forecast', false);

    expect(navLinks().map((node) => node.props.href)).not.toContain('/api-keys');
    // Only Quota Forecast remains in the observe cluster so sub-tabs stay hidden
    expect(subTabLinks()).toHaveLength(0);
  });

  it('keeps monitoring and usage analytics sub-tabs when only the collector is switched off', async () => {
    state.monitoring = false;
    state.prices = false;
    state.monitoringReason = 'monitoring_disabled';
    await mount('/monitoring');

    expect(subTabLinks().map((node) => node.props.href)).toEqual([
      '/quota-forecast',
      '/monitoring',
      '/usage-analytics',
    ]);
    expect(
      subTabLinks()
        .filter((node) => node.props['aria-current'] === 'page')
        .map((node) => node.props.href)
    ).toEqual(['/monitoring']);
  });

  it('persists desktop sidebar collapse via the edge capsule toggle and tolerates storage failures', async () => {
    await mount('/accounts');
    const shell = () =>
      renderer!.root
        .findAllByType('div')
        .find((node) => String(node.props.className ?? '').includes('app-shell'))!;

    expect(shell().props.className.split(/\s+/)).not.toContain('sidebar-is-collapsed');
    await act(async () => edgeToggleButton().props.onClick());
    expect(shell().props.className.split(/\s+/)).toContain('sidebar-is-collapsed');
    expect(memory.get(STORAGE_KEY_SIDEBAR)).toBe('true');

    vi.stubGlobal('localStorage', {
      getItem: () => memory.get(STORAGE_KEY_SIDEBAR) ?? null,
      setItem: () => {
        throw new Error('quota exceeded');
      },
    });
    await act(async () => edgeToggleButton().props.onClick());
    expect(shell().props.className.split(/\s+/)).not.toContain('sidebar-is-collapsed');
  });

  it('releases the mobile focus trap and scroll lock when resizing to desktop', async () => {
    let onViewportChange: ((event: { matches: boolean }) => void) | undefined;
    const mobileViewport = {
      matches: true,
      addEventListener: vi.fn(
        (_event: string, listener: (event: { matches: boolean }) => void) => {
          onViewportChange = listener;
        }
      ),
      removeEventListener: vi.fn(),
    };
    vi.spyOn(window, 'matchMedia').mockReturnValue(mobileViewport as unknown as MediaQueryList);
    const previousFocus = { isConnected: true, focus: vi.fn() };
    Object.assign(document, { activeElement: previousFocus });
    await mount('/accounts');

    await act(async () => mobileMenuButton().props.onClick());
    expect(document.body.style.overflow).toBe('hidden');
    expect(renderer!.root.findByType('aside').props.className.split(/\s+/)).toContain('open');
    const keyboardListener = vi
      .mocked(document.addEventListener)
      .mock.calls.find(([event]) => event === 'keydown')?.[1];

    mobileViewport.matches = false;
    await act(async () => onViewportChange?.({ matches: false }));
    expect(document.body.style.overflow).toBe('');
    expect(renderer!.root.findByType('aside').props.className.split(/\s+/)).not.toContain('open');
    expect(document.removeEventListener).toHaveBeenCalledWith('keydown', keyboardListener);
    expect(mobileViewport.removeEventListener).toHaveBeenCalledWith('change', onViewportChange);
    expect(previousFocus.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('coordinates mobile sidebar scroll lock with overlayEscapeStack without leaking overflow hidden', async () => {
    const mobileViewport = {
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.spyOn(window, 'matchMedia').mockReturnValue(mobileViewport as unknown as MediaQueryList);
    await mount('/accounts');

    await act(async () => mobileMenuButton().props.onClick());
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.documentElement.style.overflow).toBe('hidden');

    const releaseModalA = acquireOverlayScrollLock('modal');
    await act(async () => mobileMenuButton().props.onClick());
    expect(document.body.style.overflow).toBe('hidden');

    releaseModalA();
    expect(document.body.style.overflow).toBe('');
    expect(document.documentElement.style.overflow).toBe('');

    const releaseModalB = acquireOverlayScrollLock('modal');
    await act(async () => mobileMenuButton().props.onClick());
    releaseModalB();
    expect(document.body.style.overflow).toBe('hidden');

    await act(async () => mobileMenuButton().props.onClick());
    expect(document.body.style.overflow).toBe('');
    expect(document.documentElement.style.overflow).toBe('');
  });

  it('resolves owned plugin sidebar icons, resets failed icon state when src changes, and marks transparent plugin shell only for nativeKit manifests', async () => {
    state.connectionStatus = 'connected';
    state.supportsPlugin = true;
    const demoPlugin: PluginListEntry = {
      id: 'demo-plugin',
      path: 'plugins/demo-plugin.so',
      configured: true,
      registered: true,
      enabled: true,
      effectiveEnabled: true,
      supportsOAuth: false,
      logo: '/v0/resource/plugins/demo-plugin/broken.png',
      configFields: [],
      menus: [
        {
          menu: 'Demo Plugin Nav',
          description: 'Demo page',
          path: '/v0/resource/plugins/demo-plugin/index.html',
        },
      ],
      metadata: {
        name: 'Demo Plugin',
        version: '1.0.0',
        author: 'router-for-me',
        githubRepository: 'router-for-me/demo-plugin',
        logo: '',
        configFields: [],
      },
    };
    const legacyPlugin: PluginListEntry = {
      id: 'legacy-plugin',
      path: 'plugins/legacy-plugin.so',
      configured: true,
      registered: true,
      enabled: true,
      effectiveEnabled: true,
      supportsOAuth: false,
      logo: '/v0/resource/plugins/demo-plugin/unowned-logo.png',
      configFields: [],
      menus: [
        {
          menu: 'Legacy Plugin Nav',
          description: 'Legacy page',
          path: '/v0/resource/plugins/legacy-plugin/index.html',
        },
      ],
      metadata: {
        name: 'Legacy Plugin',
        version: '1.0.0',
        author: 'router-for-me',
        githubRepository: 'router-for-me/legacy-plugin',
        logo: '',
        configFields: [],
      },
    };
    state.pluginCatalog = {
      pluginsEnabled: true,
      manifestsByPluginId: {
        'demo-plugin': {
          schemaVersion: 1,
          ui: { nativeKit: true },
        },
      },
      plugins: [demoPlugin, legacyPlugin],
    };

    await mount('/plugin-pages/demo-plugin/0', true, { routeBase: '/console' });

    const appShell = () =>
      renderer!.root
        .findAllByType('div')
        .find((node) => String(node.props.className ?? '').includes('app-shell'))!;
    expect(appShell().props.className.split(/\s+/)).toContain('plugin-resource-shell');
    expect(appShell().props.className.split(/\s+/)).toContain('plugin-resource-shell-transparent');

    const initialImgs = renderer!.root
      .findAllByType('img')
      .filter((img) => String(img.props.src ?? '').includes('/v0/resource/plugins/'));
    expect(initialImgs).toHaveLength(1);
    expect(initialImgs[0].props.src).toBe(
      'http://localhost:5173/v0/resource/plugins/demo-plugin/broken.png'
    );

    await act(async () => {
      initialImgs[0].props.onError();
    });
    expect(
      renderer!.root
        .findAllByType('img')
        .filter((img) => String(img.props.src ?? '').includes('/v0/resource/plugins/'))
    ).toHaveLength(0);

    await act(async () => {
      state.pluginCatalog = {
        ...state.pluginCatalog,
        plugins: [
          {
            ...demoPlugin,
            logo: '/v0/resource/plugins/demo-plugin/fixed.png',
          },
          legacyPlugin,
        ],
      };
      notifyCatalog();
    });
    const recoveredImgs = renderer!.root
      .findAllByType('img')
      .filter((img) => String(img.props.src ?? '').includes('/v0/resource/plugins/'));
    expect(recoveredImgs).toHaveLength(1);
    expect(recoveredImgs[0].props.src).toBe(
      'http://localhost:5173/v0/resource/plugins/demo-plugin/fixed.png'
    );

    await act(async () => navigate('/console/plugin-pages/legacy-plugin/0'));
    expect(appShell().props.className.split(/\s+/)).toContain('plugin-resource-shell');
    expect(appShell().props.className.split(/\s+/)).not.toContain(
      'plugin-resource-shell-transparent'
    );
  });

  it('remounts AppFooter across distinct routes and logs viewport mode changes', async () => {
    await mount('/accounts', true);
    expect(footerTriggerMounts).toBe(1);

    await act(async () => navigate('/ai-providers'));
    expect(footerTriggerMounts).toBe(2);

    await act(async () => navigate('/ai-providers?tab=codex'));
    expect(footerTriggerMounts).toBe(2);

    await act(async () => navigate('/dashboard'));
    expect(footerTriggerMounts).toBe(3);
    await act(async () => navigate('/'));
    expect(footerTriggerMounts).toBe(3);

    await act(async () => navigate('/logs'));
    expect(footerTriggerMounts).toBe(4);
    await act(async () => navigate('/logs?tab=errors'));
    expect(footerTriggerMounts).toBe(5);
    await act(async () => navigate('/logs?tab=settings'));
    expect(footerTriggerMounts).toBe(5);
  });

  it('wires NavSelectionHighlight frame and desktop HotRouteHost mutual exclusion with PageTransition', async () => {
    await mount('/accounts', true, { routeBase: '/console' });

    expect(renderer!.root.findAllByProps({ className: 'nav-highlight-frame' })).toHaveLength(1);
    expect(renderer!.root.findAllByProps({ className: 'nav-selection-highlight' })).toHaveLength(1);
    expect(
      navLinks().every((link) => typeof link.props['data-nav-highlight-key'] === 'string')
    ).toBe(true);

    expect(state.lastPageTransitionSuppressScroll).toBe(true);
    expect(
      state.lastPageTransitionRender?.({
        pathname: '/console/accounts',
        search: '',
        hash: '',
        state: null,
        key: 'k1',
      })
    ).toBeNull();
    expect(
      renderer!.root.findByProps({ 'data-hot-route': '/accounts' }).props['data-hot-route-active']
    ).toBe('true');

    await act(async () => navigate('/console/system'));
    expect(state.lastPageTransitionSuppressScroll).toBe(false);
    expect(
      state.lastPageTransitionRender?.({
        pathname: '/console/system',
        search: '',
        hash: '',
        state: null,
        key: 'k2',
      })
    ).not.toBeNull();
    expect(
      renderer!.root.findByProps({ 'data-hot-route': '/accounts' }).props['data-hot-route-active']
    ).toBe('false');
  });

  it('disables HotRouteHost on narrow/mobile viewports so PageTransition renders hot routes directly', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query === '(max-width: 900px)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList
    );
    await mount('/accounts', true, { routeBase: '/console' });

    expect(renderer!.root.findAllByProps({ className: 'hot-route-host' })).toHaveLength(0);
    expect(state.lastPageTransitionSuppressScroll).toBe(false);
    expect(
      state.lastPageTransitionRender?.({
        pathname: '/console/accounts',
        search: '',
        hash: '',
        state: null,
        key: 'k-mobile',
      })
    ).not.toBeNull();
  });
});
