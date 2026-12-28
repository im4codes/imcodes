/** @vitest-environment jsdom */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SharedStateIndicator } from '../src/components/SharedStateIndicator.js';
import { ServerIconBar } from '../src/components/ServerIconBar.js';
import { MobileServerMenu } from '../src/components/MobileServerMenu.js';
import { MobileSharedEntriesMenu } from '../src/components/MobileSharedEntriesMenu.js';
import { SharedEntriesPanel } from '../src/components/SharedEntriesPanel.js';
import {
  projectUnifiedServerList,
  filterRestrictedSharedEntries,
  type UnifiedServerItem,
} from '../src/unified-server-projection.js';
import type { SharedEntrySummary } from '../src/api.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const require = createRequire(import.meta.url);
const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'share.indicatorSharedIn') return 'Shared with me';
      if (key === 'share.indicatorSharedOut') return 'Shared with others';
      if (key === 'sidebar.serverNav') return 'Server Navigation';
      if (key === 'session.pinned') return 'Pinned';
      if (key === 'share.sharedWithMe.title') return 'Shared with me';
      if (options?.defaultValue && typeof options.defaultValue === 'string') return options.defaultValue;
      return key;
    },
  }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('SharedStateIndicator variants', () => {
  it('renders distinct SVG bent return arrow and title for shared-in variant', () => {
    const { container } = render(<SharedStateIndicator variant="shared-in" iconOnly />);
    const indicator = container.querySelector('.share-state-indicator');
    expect(indicator).not.toBeNull();
    expect(indicator?.classList.contains('share-state-indicator-shared-in')).toBe(true);
    expect(indicator?.classList.contains('share-state-indicator-shared-out')).toBe(false);
    expect(indicator?.getAttribute('aria-label')).toBe('Shared with me');
    expect(indicator?.getAttribute('title')).toBe('Shared with me');

    const svgIcon = container.querySelector('svg.share-state-icon-return');
    expect(svgIcon).not.toBeNull();
    expect(svgIcon?.querySelector('polyline')).not.toBeNull();
  });

  it('renders 👥 icon and distinct classes for shared-out variant', () => {
    const { container } = render(<SharedStateIndicator variant="shared-out" iconOnly state={{ outgoing: true }} />);
    const indicator = container.querySelector('.share-state-indicator');
    expect(indicator).not.toBeNull();
    expect(indicator?.classList.contains('share-state-indicator-shared-out')).toBe(true);
    expect(indicator?.classList.contains('share-state-indicator-shared-in')).toBe(false);
    expect(indicator?.getAttribute('aria-label')).toBe('Shared with others');
    expect(indicator?.textContent).toContain('👥');
  });
});

describe('ServerIconBar navigation with unified servers', () => {
  const unifiedServers: UnifiedServerItem[] = [
    {
      id: 'srv-owned',
      name: 'Primary Node',
      status: 'online',
      lastHeartbeatAt: Date.now(),
      createdAt: 1000,
      isSharedIn: false,
      online: true,
      daemonVersion: '0.9.0',
      latestDaemonVersion: '0.9.0',
    },
    {
      id: 'srv-shared',
      name: 'Partner Cloud',
      status: 'active',
      lastHeartbeatAt: null,
      createdAt: 2000,
      isSharedIn: true,
      sharedEntry: {
        id: 'grant-partner',
        serverId: 'srv-shared',
        serverName: 'Partner Cloud',
        role: 'participant',
        status: 'active',
        target: { kind: 'server', serverId: 'srv-shared' },
        targetLabel: 'Partner Cloud',
      },
      online: false,
    },
  ];

  it('routes clicking owned server to onSelectServer and clicking shared-in to onOpenSharedEntry', () => {
    const onSelectServer = vi.fn();
    const onOpenSharedEntry = vi.fn();
    const onServerContextMenu = vi.fn();

    const { getByTitle } = render(
      <ServerIconBar
        servers={unifiedServers}
        activeServerId="srv-owned"
        onSelectServer={onSelectServer}
        onOpenSharedEntry={onOpenSharedEntry}
        onServerContextMenu={onServerContextMenu}
      />,
    );

    // 1. Click owned server
    fireEvent.click(getByTitle('Primary Node'));
    expect(onSelectServer).toHaveBeenCalledWith('srv-owned', 'Primary Node');
    expect(onOpenSharedEntry).not.toHaveBeenCalled();

    // 2. Click shared-in server
    fireEvent.click(getByTitle('Partner Cloud'));
    expect(onOpenSharedEntry).toHaveBeenCalledWith(unifiedServers[1].sharedEntry);

    // 3. Right-click context menu: works on both owned and shared-in servers
    fireEvent.contextMenu(getByTitle('Primary Node'));
    expect(onServerContextMenu).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(getByTitle('Partner Cloud'));
    expect(onServerContextMenu).toHaveBeenCalledTimes(2);
    expect(onServerContextMenu).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'srv-shared', isSharedIn: true }),
      expect.any(Number),
      expect.any(Number),
    );
  });

  it('renders shared-in return arrow indicator on the shared icon button', () => {
    const { getByTitle } = render(
      <ServerIconBar
        servers={unifiedServers}
        activeServerId={null}
        onSelectServer={vi.fn()}
      />,
    );

    const sharedBtn = getByTitle('Partner Cloud');
    const returnArrow = sharedBtn.querySelector('.share-state-indicator-shared-in svg.share-state-icon-return');
    expect(returnArrow).not.toBeNull();
  });

  it('renders deduplicated merged shared-session virtual servers once per serverId in ServerIconBar and routes click to best grant', () => {
    const sharedSessionGrants: SharedEntrySummary[] = [
      {
        id: 'grant-sub-1',
        serverId: 'srv-cluster',
        serverName: 'Merged Cluster',
        role: 'participant',
        status: 'active',
        target: { kind: 'subsession', serverId: 'srv-cluster', sessionName: 'deck_sub_1', subSessionId: 'sub1' },
        targetLabel: 'Sub 1',
      },
      {
        id: 'grant-main-1',
        serverId: 'srv-cluster',
        serverName: 'Merged Cluster',
        role: 'viewer',
        status: 'active',
        target: { kind: 'main', serverId: 'srv-cluster', sessionName: 'deck_main_1' },
        targetLabel: 'Main 1',
      },
      {
        id: 'grant-sub-2',
        serverId: 'srv-cluster',
        serverName: 'Merged Cluster',
        role: 'viewer',
        status: 'active',
        target: { kind: 'subsession', serverId: 'srv-cluster', sessionName: 'deck_sub_2', subSessionId: 'sub2' },
        targetLabel: 'Sub 2',
      },
    ];
    const projected = projectUnifiedServerList(
      [{ id: 'srv-owned', name: 'Primary Node', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1000 }],
      sharedSessionGrants,
      new Set(['srv-owned']),
    );
    const onOpenSharedEntry = vi.fn();

    const { getAllByTitle } = render(
      <ServerIconBar
        servers={projected}
        activeServerId="srv-owned"
        onSelectServer={vi.fn()}
        onOpenSharedEntry={onOpenSharedEntry}
      />,
    );

    const clusterButtons = getAllByTitle('Merged Cluster');
    expect(clusterButtons).toHaveLength(1);
    fireEvent.click(clusterButtons[0]);
    expect(onOpenSharedEntry).toHaveBeenCalledWith(sharedSessionGrants[1]); // main grant chosen
  });
});

describe('Mobile 3-column server menu with unified servers and deduplicated shared panel', () => {
  const allShares: SharedEntrySummary[] = [
    {
      id: 'share-server-entry',
      serverId: 'srv-shared-whole',
      serverName: 'Whole Server Project',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-shared-whole' },
      targetLabel: 'Whole Server Project',
    },
    {
      id: 'share-tab-univ',
      serverId: 'srv-univ',
      serverName: 'Univ Cluster',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-univ', sessionName: 'university' },
      targetLabel: 'university',
    },
    {
      id: 'share-sub-univ',
      serverId: 'srv-univ',
      serverName: 'Univ Cluster',
      role: 'participant',
      status: 'active',
      target: { kind: 'subsession', serverId: 'srv-univ', sessionName: 'deck_sub_jdzs', subSessionId: 'jdzs' },
      targetLabel: 'jdzs',
    },
  ];

  const owned = [
    { id: 'srv-1', name: 'MacBook Pro', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 100 },
  ];

  it('merges whole-server and deduplicated shared-session grants into 3-column list without duplicating server buttons', () => {
    const ownedIds = new Set(['srv-1']);
    const unified = projectUnifiedServerList(owned, allShares, ownedIds);
    const restricted = filterRestrictedSharedEntries(allShares);

    const onOpenShared = vi.fn();
    const onSelectOwned = vi.fn();

    const { container } = render(
      <MobileServerMenu footer={<div class="lang-footer">Language</div>}>
        <button class="mobile-server-menu-item">← Home</button>
        {unified.map((s) => (
          <button
            key={s.id}
            class="mobile-server-menu-item mobile-server-menu-server"
            onClick={() => {
              if (s.isSharedIn && s.sharedEntry) onOpenShared(s.sharedEntry);
              else onSelectOwned(s.id, s.name);
            }}
          >
            <span class="mobile-server-menu-name">{s.name}</span>
            {s.isSharedIn && <SharedStateIndicator variant="shared-in" iconOnly />}
          </button>
        ))}
        {restricted.length > 0 && (
          <MobileSharedEntriesMenu
            entries={restricted}
            onOpen={onOpenShared}
            onRefresh={vi.fn()}
          />
        )}
      </MobileServerMenu>,
    );

    // 1. Owned + whole-server + single merged shared-session server in the top grid (not 4!)
    const serverButtons = container.querySelectorAll('.mobile-server-menu-server');
    expect(serverButtons).toHaveLength(3);
    expect(serverButtons[0].textContent).toContain('MacBook Pro');
    expect(serverButtons[1].textContent).toContain('Whole Server Project');
    expect(serverButtons[2].textContent).toContain('Univ Cluster');

    // 2. Shared server items have the return arrow indicator
    expect(serverButtons[1].querySelector('.share-state-indicator-shared-in')).not.toBeNull();
    expect(serverButtons[2].querySelector('.share-state-indicator-shared-in')).not.toBeNull();

    // 3. Clicking whole-server calls onOpenShared with the full server grant; clicking Univ Cluster uses preferred main grant
    fireEvent.click(serverButtons[1]);
    expect(onOpenShared).toHaveBeenCalledWith(allShares[0]);
    fireEvent.click(serverButtons[2]);
    expect(onOpenShared).toHaveBeenCalledWith(allShares[1]);

    // 4. Restricted panel keeps individual restricted entries (whole-server is NOT duplicated here)
    const sharedPanelRows = container.querySelectorAll('.shared-entry-row');
    expect(sharedPanelRows).toHaveLength(2);
    expect(sharedPanelRows[0].textContent).toContain('university');
    expect(sharedPanelRows[1].textContent).toContain('jdzs');
    expect(sharedPanelRows[0].textContent).not.toContain('Whole Server Project');
  });
});

describe('Chromium responsive layout and interaction verification', () => {
  const buildChromiumNavHarness = async () => {
    const playwright = require('playwright') as typeof import('playwright');
    if (!existsSync(playwright.chromium.executablePath())) {
      return null;
    }

    const explicitArtifactDir = process.env.ARTIFACT_DIR?.trim();
    const artifactDir = explicitArtifactDir || mkdtempSync(join(tmpdir(), 'imcodes-nav-screenshots-'));
    if (explicitArtifactDir && !existsSync(artifactDir)) {
      mkdirSync(artifactDir, { recursive: true });
    }
    const cleanup = () => {
      if (!explicitArtifactDir) {
        rmSync(artifactDir, { recursive: true, force: true });
      }
    };

    const similarNames = ['vm-101', 'vm-102', 'vm-103', 'vm-104'];
    const mediumName = 'Worker-lab17';
    const longName = '共享设备测试超长名称' + 'unbrokenlabel'.repeat(3);
    const sharedNames = ['vm-124-pub', '124', `${longName}-01`, `${longName}-02`];
    // 60 servers with the shared target in the fourth row of the mobile grid.
    const ownedList = Array.from({ length: 30 }, (_, i) => ({
      id: `dev-${i}`,
      name: similarNames[i] ?? (i === 4 ? longName : i === 5 ? mediumName : `Server-Dev-${i}`),
      status: i === 1 ? 'offline' : 'online',
      lastHeartbeatAt: Date.now(),
      createdAt: 1000 + i,
    }));

    const sharedGrants: SharedEntrySummary[] = Array.from({ length: 30 }, (_, i) => ({
      id: `grant-${i}`,
      serverId: `shared-node-${i}`,
      serverName: sharedNames[i] ?? `Shared-Remote-${i}`,
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: `shared-node-${i}` },
      targetLabel: sharedNames[i] ?? `Shared-Remote-${i}`,
    }));

    const restrictedGrants: SharedEntrySummary[] = [
      {
        id: 'grant-univ',
        serverId: 'restricted-node-1',
        serverName: 'University Machine',
        role: 'viewer',
        status: 'active',
        target: { kind: 'main', serverId: 'restricted-node-1', sessionName: 'university' },
        targetLabel: 'university',
      },
    ];

    // Bundle live Preact navigation fixture with esbuild to mount production components in Chromium
    const originalUint8Array = globalThis.Uint8Array;
    globalThis.Uint8Array = new TextEncoder().encode('').constructor as any;
    let clientBundle = '';
    try {
      const esbuild = (await import('esbuild')).default;
      const bundleResult = await esbuild.build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { useState } from 'preact/hooks';
          import { ServerIconBar } from './src/components/ServerIconBar.js';
          import { MobileServerMenu } from './src/components/MobileServerMenu.js';
          import { MobileServerMenuToolbar } from './src/components/MobileServerMenuToolbar.js';
          import { MobileSharedEntriesMenu } from './src/components/MobileSharedEntriesMenu.js';
          import { SharedEntriesPanel } from './src/components/SharedEntriesPanel.js';
          import { MobileServerMenuItem } from './src/components/MobileServerMenuItem.js';
          import { WorkspaceIcon } from './src/components/SessionActionMenuIcon.js';
          import { projectUnifiedServerList, filterRestrictedSharedEntries } from './src/unified-server-projection.js';

          window.__appLog = [];
          const log = (action, payload) => {
            window.__appLog.push({ action, payload, time: Date.now() });
          };

          export function DesktopNavApp({ servers, sharedGrants, restrictedGrants, order, pinnedServerIds, pushEnabledServerIds, sharedServerStates, activeId, enableWorkspaceAggregate, workspaceAggregateCount }) {
            const [activeServerId, setActiveServerId] = useState(activeId || 'dev-0');
            const [workspaceAggregateActive, setWorkspaceAggregateActive] = useState(false);
            const ownedIds = new Set(servers.map(s => s.id));
            const unified = projectUnifiedServerList(servers, sharedGrants, ownedIds, order || servers.map(s => s.id));
            const restricted = filterRestrictedSharedEntries(restrictedGrants);

            return h('div', { class: 'layout' },
              h('div', { class: 'mobile-server-bar', style: { display: 'none' } },
                h('button', { class: 'mobile-server-btn' }, 'Mobile Bar')
              ),
              h(ServerIconBar, {
                servers: unified,
                activeServerId: activeServerId,
                ...(enableWorkspaceAggregate ? {
                  workspaceAggregateActive,
                  workspaceAggregateCount,
                  onSelectWorkspaceAggregate: () => {
                    setWorkspaceAggregateActive(true);
                    log('select-workspace-aggregate', null);
                  },
                } : {}),
                pinnedServerIds: pinnedServerIds ? new Set(pinnedServerIds) : undefined,
                pushEnabledServerIds: pushEnabledServerIds ? new Set(pushEnabledServerIds) : undefined,
                sharedServerStates: sharedServerStates ? new Map(sharedServerStates) : undefined,
                onSelectServer: (id, name) => {
                  setWorkspaceAggregateActive(false);
                  setActiveServerId(id);
                  log('select-server', { id, name });
                },
                onOpenSharedEntry: (entry) => {
                  setWorkspaceAggregateActive(false);
                  log('open-shared-entry', entry);
                }
              }),
              h('aside', { class: 'sidebar' },
                h('div', { class: 'sidebar-header', style: { padding: '12px' } }, 'Servers'),
                h(SharedEntriesPanel, {
                  entries: restricted,
                  onOpen: (entry) => log('open-restricted-shared', entry),
                  onRefresh: () => log('refresh-shared', null)
                })
              ),
              h('main', { class: 'main', style: { flex: 1, padding: '24px' } },
                h('h1', null, 'Desktop Workspace'),
                h('p', null, 'Active: ' + activeServerId)
              )
            );
          }

          export function MobileNavApp({ servers, sharedGrants, restrictedGrants, isNative }) {
            const [activeServerId, setActiveServerId] = useState('dev-0');
            const [workspaceAggregateActive, setWorkspaceAggregateActive] = useState(false);
            const [lang, setLang] = useState('English');
            const [serverCtxMenu, setServerCtxMenu] = useState(null);

            const ownedIds = new Set(servers.map(s => s.id));
            const order = [...servers.slice(0, 10).map(s => s.id), 'shared-node-1', 'shared-node-0'];
            const unified = projectUnifiedServerList(servers, sharedGrants, ownedIds, order);
            const restricted = filterRestrictedSharedEntries(restrictedGrants);

            return h('div', { class: 'layout-mobile' },
              h('div', { class: 'mobile-server-bar' },
                h('div', { class: 'mobile-server-switcher-wrap' },
                  h('button', { class: 'mobile-server-btn' },
                    h('span', null, workspaceAggregateActive ? h(WorkspaceIcon, { size: 14 }) : '☁'),
                    h('span', { class: 'mobile-server-btn-name' }, workspaceAggregateActive ? 'Workspace' : activeServerId)
                  ),
                  h(MobileServerMenu, {
                    footer: h('button', {
                      class: 'footer-btn',
                      id: 'lang-btn',
                      onClick: () => {
                        const next = lang === 'English' ? '中文' : 'English';
                        setLang(next);
                        log('change-lang', next);
                      }
                    }, lang)
                  },
                    h(MobileServerMenuToolbar, {
                      onHome: () => log('click-home', null),
                      onChangeServer: () => log('click-change-server', null),
                      onOpenControlledNodes: () => log('click-ai-desk', null),
                      isNativeApp: typeof isNative === 'boolean' ? isNative : true,
                    }),
                    h('button', {
                      key: 'workspace-aggregate',
                      type: 'button',
                      class: 'mobile-server-workspace-item' + (workspaceAggregateActive ? ' active' : ''),
                      'data-testid': 'mobile-server-menu-workspace',
                      onClick: () => {
                        setWorkspaceAggregateActive(true);
                        log('select-workspace-aggregate', null);
                      },
                    },
                      h('span', { class: 'mobile-server-workspace-icon', 'aria-hidden': 'true' }, h(WorkspaceIcon, { size: 15 })),
                      h('span', { class: 'mobile-server-menu-item-name' }, 'Workspace'),
                      h('span', { class: 'workspace-entry-count-badge', 'data-testid': 'mobile-menu-workspace-count' }, '3'),
                    ),
                    unified.map(s =>
                      h(MobileServerMenuItem, {
                        key: s.id,
                        server: s,
                        presence: s.presence,
                        active: !workspaceAggregateActive && s.id === activeServerId,
                        pinned: s.id === 'dev-3',
                        pushEnabled: s.id === 'dev-0',
                        sharedOut: s.id === 'dev-1' || s.id === 'dev-4' ? { outgoing: true } : null,
                        onClick: () => {
                          if (s.isSharedIn) {
                            setWorkspaceAggregateActive(false);
                            if (s.sharedEntry) log('open-shared-entry', s.sharedEntry);
                            return;
                          }
                          setWorkspaceAggregateActive(false);
                          setActiveServerId(s.id);
                          log('select-server', { id: s.id, name: s.name });
                        },
                        onContextMenu: s.isSharedIn ? (e) => {
                          e.preventDefault();
                          log('suppressed-shared-contextmenu', s.id);
                        } : (e) => {
                          e.preventDefault();
                          const ownedServer = s.server || servers.find(srv => srv.id === s.id && ownedIds.has(srv.id));
                          if (ownedServer) {
                            setServerCtxMenu(ownedServer);
                            log('open-owned-contextmenu', s.id);
                          }
                        }
                      })
                    ),
                    restricted.length > 0 && h(MobileSharedEntriesMenu, {
                      entries: restricted,
                      onOpen: (entry) => log('open-restricted-shared', entry),
                      onRefresh: () => log('refresh-shared', null)
                    })
                  )
                )
              ),
              serverCtxMenu && h('div', { id: 'mobile-server-ctx-menu', class: 'server-context-menu', style: { position: 'fixed', zIndex: 9999, top: '50px', left: '50px', background: '#0f172a', padding: '16px', border: '1px solid #334155' } },
                h('span', null, 'server-context-menu'),
                h('button', { id: 'mobile-ctx-delete' }, 'server-menu-delete'),
                h('button', { id: 'mobile-ctx-close', onClick: () => setServerCtxMenu(null) }, 'server-menu-close')
              )
            );
          }

          window.mountDesktopNav = (props) => {
            render(h(DesktopNavApp, props), document.getElementById('root'));
          };

          window.mountMobileNav = (props) => {
            render(h(MobileNavApp, props), document.getElementById('root'));
          };
        `,
        resolveDir: resolve(__dirname, '..'),
        loader: 'js',
      },
      bundle: true,
      write: false,
      format: 'iife',
      jsxFactory: 'h',
      jsxFragment: 'Fragment',
      loader: {
        '.css': 'empty',
      },
      plugins: [
        {
          name: 'mock-i18n',
          setup(build) {
            build.onResolve({ filter: /react-i18next/ }, (args) => ({ path: args.path, namespace: 'mock' }));
            build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
              contents: 'export const useTranslation = () => ({ t: (k, opt) => (opt && opt.defaultValue) || k });',
              loader: 'js',
            }));
          },
        },
        nodeBuiltinBrowserStubPlugin(),
      ],
    });
    clientBundle = bundleResult.outputFiles[0].text;
    } finally {
      globalThis.Uint8Array = originalUint8Array;
    }

    return {
      playwright,
      artifactDir,
      cleanup,
      similarNames,
      mediumName,
      longName,
      sharedNames,
      ownedList,
      sharedGrants,
      restrictedGrants,
      clientBundle,
    };
  };

  it('renders and interacts across 320px and 390px mobile viewports with real DOM event dispatches', async (ctx) => {
    const harness = await buildChromiumNavHarness();
    if (!harness) {
      ctx.skip();
      return;
    }
    const { playwright, artifactDir, similarNames, mediumName, longName, sharedNames, ownedList, sharedGrants, restrictedGrants, clientBundle } = harness;

    const browser = await playwright.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ hasTouch: true });

      const viewports = [
        { width: 320, height: 568 },  // iPhone SE compact
        { width: 390, height: 844 },  // iPhone standard
      ];

      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height });

        await page.setContent(
          `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${clientBundle}</script><script>
            window.__servers = ${JSON.stringify(ownedList)};
            window.__sharedGrants = ${JSON.stringify(sharedGrants)};
            window.__restrictedGrants = ${JSON.stringify(restrictedGrants)};
            window.mountMobileNav({
              servers: window.__servers,
              sharedGrants: window.__sharedGrants,
              restrictedGrants: window.__restrictedGrants,
              isNative: true,
            });
          </script></body></html>`,
        );

        // Save portable screenshot
        const screenshotPath = resolve(artifactDir, `nav-viewport-${vp.width}.png`);
        await page.screenshot({ path: screenshotPath });

        // 1. Mobile bar must be visible
        const mobileBarDisplay = await page.locator('.mobile-server-bar').evaluate((el) => getComputedStyle(el).display);
        expect(mobileBarDisplay).not.toBe('none');

        // 2. Grid must strictly maintain 3 columns
        const bodyMetrics = await page.locator('.mobile-server-menu-body').evaluate((el) => {
          const cols = getComputedStyle(el).gridTemplateColumns.split(' ').length;
          return {
            columns: cols,
            cellWidth: el.clientWidth / cols,
            horizontalOverflow: el.scrollWidth - el.clientWidth,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            hasScroll: el.scrollHeight > el.clientHeight,
          };
        });
          expect(bodyMetrics.columns).toBe(3);
          expect(bodyMetrics.horizontalOverflow).toBeLessThanOrEqual(1);
          expect(bodyMetrics.hasScroll).toBe(true);

          const buttons = page.locator('.mobile-server-menu-server');
          const nameMetrics = await buttons.evaluateAll((items) =>
            items.map((button) => {
              const label = button.querySelector('.mobile-server-menu-name')!;
              const bounds = button.getBoundingClientRect();
              return {
                id: button.getAttribute('data-server-id'),
                name: button.getAttribute('aria-label'),
                title: button.getAttribute('title'),
                text: label.textContent,
                font: getComputedStyle(label).fontSize,
                height: bounds.height,
                width: bounds.width,
                horizontalOverflow: label.scrollWidth - label.clientWidth,
                verticalOverflow: label.scrollHeight - label.clientHeight,
              };
            }));
          expect(nameMetrics.every(({ height, width, horizontalOverflow, verticalOverflow }) =>
            height === 35 && Math.abs(width - bodyMetrics.cellWidth) < 0.5
            && horizontalOverflow <= 1 && verticalOverflow <= 1)).toBe(true);
          expect(nameMetrics.find(({ id }) => id === 'dev-0')).toMatchObject({ text: 'vm-101', font: '13px' });
          expect(nameMetrics.find(({ id }) => id === 'dev-5')).toMatchObject({ text: mediumName, font: '11px' });
          for (const [id, fullName] of [
            ['dev-4', longName], ['shared-node-2', sharedNames[2]], ['shared-node-3', sharedNames[3]],
          ]) {
            const item = nameMetrics.find((metrics) => metrics.id === id)!;
            expect(item).toMatchObject({ name: fullName, title: fullName, font: '11px' });
            const [prefix, suffix] = item.text!.split('...');
            expect(prefix).toBeTruthy();
            expect(suffix).toBeTruthy();
            expect(fullName.startsWith(prefix)).toBe(true);
            expect(fullName.endsWith(suffix)).toBe(true);
          }
          expect(nameMetrics.find(({ id }) => id === 'shared-node-2')?.text)
            .not.toBe(nameMetrics.find(({ id }) => id === 'shared-node-3')?.text);

          const badges = await buttons.evaluateAll((items) => {
            const bounds = (element: Element | null) => element?.getBoundingClientRect().toJSON() as DOMRect | undefined;
            return items.filter((item) => ['dev-0', 'dev-1', 'dev-4', 'shared-node-2'].includes(item.getAttribute('data-server-id')!))
              .map((item) => ({
                id: item.getAttribute('data-server-id'),
                button: bounds(item)!,
                label: bounds(item.querySelector('.mobile-server-menu-name'))!,
                dot: bounds(item.querySelector('.mobile-server-menu-dot'))!,
                push: bounds(item.querySelector('.server-icon-push-badge-inline')),
                share: bounds(item.querySelector('.share-state-indicator-icon-only')),
              }));
          });
          const toolbarBottom = (await page.locator('.mobile-server-menu-desk-row').boundingBox())!;
          const workspaceItem = page.locator('[data-testid="mobile-server-menu-workspace"]');
          const workspaceBox = (await workspaceItem.boundingBox())!;
          expect(workspaceBox.y).toBeGreaterThanOrEqual(toolbarBottom.y + toolbarBottom.height - 1);
          expect(Math.abs(workspaceBox.width - bodyMetrics.cellWidth * 3)).toBeLessThanOrEqual(2);
          for (const { id, button, label, dot, push, share } of badges) {
            expect(dot.left - button.left).toBeLessThan(12);
            expect(dot.width).toBeLessThan(10);
            expect(dot.top).toBeGreaterThanOrEqual(toolbarBottom.y + toolbarBottom.height);
            for (const badge of [dot, push, share].filter((badge) => badge !== undefined)) {
              expect(badge.top).toBeLessThan(button.top);
              expect(badge.bottom).toBeGreaterThan(button.top);
              expect(badge.bottom).toBeLessThan(label.top);
            }
            if (id === 'shared-node-2') {
              expect(push).toBeUndefined();
            } else {
              expect(push!.left - dot.right).toBeCloseTo(2);
              expect(push!.width).toBeLessThan(10);
            }
            if (id === 'dev-0') {
              expect(share).toBeUndefined();
            } else {
              expect(button.right - share!.right).toBeLessThan(12);
              expect(share!.width).toBeLessThan(12);
            }
          }
          expect(await page.locator('[data-server-id="dev-0"] .server-icon-push-badge-inline.is-enabled').isVisible()).toBe(true);
          expect(await page.locator('[data-server-id="dev-1"] .mobile-server-menu-dot-offline').isVisible()).toBe(true);
          expect(await page.locator('[data-server-id="shared-node-2"] .mobile-server-menu-dot-unknown').isVisible()).toBe(true);
          const longButton = page.locator('.mobile-server-menu-server[data-server-id="dev-4"]');
          expect(await longButton.locator('.mobile-server-menu-dot').isVisible()).toBe(true);
          expect(await longButton.locator('.server-icon-push-badge-inline.is-muted').isVisible()).toBe(true);
          expect(await longButton.locator('.share-state-indicator-shared-out').isVisible()).toBe(true);
          if (vp.width === 390) {
            await page.locator('.mobile-server-menu').first().screenshot({ path: resolve(artifactDir, 'mobile-server-menu.png') });

            const selected = page.locator('.mobile-server-menu-server[aria-current="true"]');
            expect(await selected.count()).toBe(1);
            expect(await selected.getAttribute('data-server-id')).toBe('dev-0');
            const getHighlight = (button: Element) => {
              const { backgroundImage, boxShadow, color } = getComputedStyle(button);
              return { backgroundImage, boxShadow, color };
            };
            const activeStyle = await selected.evaluate(getHighlight);
            expect(activeStyle.backgroundImage).toContain('linear-gradient');
            expect(activeStyle.boxShadow).toContain('rgba(255, 255, 255, 0.45) 0px 0px 0px 1.5px inset');
            expect(activeStyle.color).toBe('rgb(255, 255, 255)');

            const pinned = buttons.filter({ hasText: similarNames[3]! });
            const pinnedIdleStyle = await pinned.evaluate(getHighlight);
            await pinned.tap({ timeout: 2000 });
            const pinnedSelected = page.locator('.mobile-server-menu-server.pinned[aria-current="true"]');
            expect(await pinnedSelected.getAttribute('data-server-id')).toBe('dev-3');
            const previous = page.locator('.mobile-server-menu-server[data-server-id="dev-0"]');
            expect(await previous.getAttribute('aria-current')).toBeNull();
            expect(await selected.count()).toBe(1);
            const pinnedActiveStyle = await pinnedSelected.evaluate(getHighlight);
            expect(pinnedActiveStyle.backgroundImage).toBe(activeStyle.backgroundImage);
            expect(pinnedActiveStyle.backgroundImage).not.toBe(pinnedIdleStyle.backgroundImage);
            expect(pinnedActiveStyle.color).toBe(activeStyle.color);
            expect(pinnedActiveStyle.boxShadow).toContain('rgba(255, 255, 255, 0.45) 0px 0px 0px 1.5px inset');
            expect(pinnedActiveStyle.boxShadow).toContain('rgb(74, 222, 128) 2px 0px 0px 0px inset');
            expect(await pinnedSelected.evaluate((button) => {
              const bounds = button.getBoundingClientRect();
              const badge = button.querySelector('.mobile-server-menu-badges-left')!.getBoundingClientRect();
              return bounds.height === 35 && getComputedStyle(button).overflow === 'visible'
                && badge.top < bounds.top && badge.bottom > bounds.top;
            })).toBe(true);
            await previous.tap({ timeout: 2000 });
          }

          // 3. Fixed language footer must be visible and at bottom
          const footerBox = await page.locator('.mobile-server-menu-language').boundingBox();
          expect(footerBox).not.toBeNull();
          expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(vp.height);

          // Top row layout: Home on left, Switch Cloud Server on right
          const homeBox = await page.locator('.mobile-server-menu-home').boundingBox();
          const changeBox = await page.locator('.mobile-server-menu-change').boundingBox();
          const aiDeskBox = await page.locator('.mobile-server-menu-controlled-nodes').boundingBox();
          expect(homeBox).not.toBeNull();
          expect(changeBox).not.toBeNull();
          expect(aiDeskBox).not.toBeNull();
          // Home is to the left of Switch Cloud Server
          expect(homeBox!.x).toBeLessThan(changeBox!.x);
          // Both buttons sit on the same top row
          expect(Math.abs(homeBox!.y - changeBox!.y)).toBeLessThanOrEqual(5);
          // AI Desk is on dedicated second row below top row
          expect(aiDeskBox!.y).toBeGreaterThanOrEqual(homeBox!.y + homeBox!.height - 2);

          // Taps on Home, Switch Cloud Server, AI Desk
          await page.locator('.mobile-server-menu-home').tap({ timeout: 2000 });
          await page.locator('.mobile-server-menu-change').tap({ timeout: 2000 });
          await page.locator('.mobile-server-menu-controlled-nodes').tap({ timeout: 2000 });

          // Non-native check: switch cloud server is suppressed
          await page.evaluate(() => {
            (window as any).mountMobileNav({
              servers: (window as any).__servers,
              sharedGrants: (window as any).__sharedGrants,
              restrictedGrants: (window as any).__restrictedGrants,
              isNative: false,
            });
          });
          expect(await page.locator('.mobile-server-menu-change').count()).toBe(0);
          expect(await page.locator('.mobile-server-menu-home').count()).toBe(1);
          expect(await page.locator('.mobile-server-menu-controlled-nodes').count()).toBe(1);
          // Restore native mode for remaining interactions
          await page.evaluate(() => {
            (window as any).mountMobileNav({
              servers: (window as any).__servers,
              sharedGrants: (window as any).__sharedGrants,
              restrictedGrants: (window as any).__restrictedGrants,
              isNative: true,
            });
          });

          // 4. Perform genuine vertical scrolling inside the container
          await page.locator('.mobile-server-menu-body').evaluate((el) => { el.scrollTop = 300; });
          const scrollPos = await page.locator('.mobile-server-menu-body').evaluate((el) => el.scrollTop);
          expect(scrollPos).toBeGreaterThan(0);

          // 5. Interactive tap on shared server button executes production onOpenSharedEntry callback
          const sharedBtn = page.locator('.mobile-server-menu-server').filter({
            has: page.getByText('vm-124-pub', { exact: true }),
          });
          expect(await sharedBtn.locator('.share-state-indicator-shared-in').isVisible()).toBe(true);
          await sharedBtn.tap({ timeout: 2000 });
          await page.getByText('124', { exact: true }).tap({ timeout: 2000 });
          for (const name of sharedNames.slice(2)) {
            await page.getByRole('button', { name, exact: true }).tap({ timeout: 2000 });
          }

          // 6. Interactive tap on language switcher executes real Preact state change
          const langBtn = page.locator('#lang-btn');
          expect(await langBtn.textContent()).toBe('English');
          await langBtn.tap({ timeout: 2000 });
          expect(await langBtn.textContent()).toBe('中文');

          // 7. Right-click contextmenu on owned server opens management menu
          const ownedBtn = page.locator('.mobile-server-menu-server[data-shared-in="false"]').first();
          await ownedBtn.click({ button: 'right' });
          expect(await page.locator('#mobile-server-ctx-menu').isVisible()).toBe(true);
          await page.locator('#mobile-ctx-close').click({ timeout: 5000, force: true });
          expect(await page.locator('#mobile-server-ctx-menu').count()).toBe(0);

          // 8. Right-click contextmenu on shared server suppresses management menu
          await sharedBtn.click({ button: 'right' });
          expect(await page.locator('#mobile-server-ctx-menu').count()).toBe(0);

          // 9. Tapping Workspace row in mobile menu activates Workspace Aggregate entry
          await workspaceItem.tap({ timeout: 2000 });
          expect(await workspaceItem.evaluate((el) => el.classList.contains('active'))).toBe(true);

          // Verify production application log
          const logs = await page.evaluate(() => (window as any).__appLog);
          expect(logs.some((l: any) => l.action === 'click-home')).toBe(true);
          expect(logs.some((l: any) => l.action === 'click-change-server')).toBe(true);
          expect(logs.some((l: any) => l.action === 'click-ai-desk')).toBe(true);
          expect(logs.some((l: any) => l.action === 'select-workspace-aggregate')).toBe(true);
          expect(logs.filter((log: { action: string }) => log.action === 'open-shared-entry')
            .map((log: { payload: SharedEntrySummary }) => log.payload.id)).toEqual(['grant-0', 'grant-1', 'grant-2', 'grant-3']);
          expect(logs.some((l: any) => l.action === 'change-lang' && l.payload === '中文')).toBe(true);
          expect(logs.some((l: any) => l.action === 'open-owned-contextmenu')).toBe(true);
          expect(logs.some((l: any) => l.action === 'suppressed-shared-contextmenu')).toBe(true);
      }
    } finally {
      await browser.close();
      harness.cleanup();
    }
  }, 45_000);

  it('renders and interacts at 1280px desktop viewport including Workspace #1 badge and dense rail layout', async (ctx) => {
    const harness = await buildChromiumNavHarness();
    if (!harness) {
      ctx.skip();
      return;
    }
    const { playwright, artifactDir, ownedList, sharedGrants, restrictedGrants, clientBundle } = harness;

    const browser = await playwright.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ hasTouch: true });
      await page.setViewportSize({ width: 1280, height: 800 });
          // Desktop mode (1280px)
          await page.setContent(
            `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>${clientBundle}</script><script>
              window.mountDesktopNav({
                servers: ${JSON.stringify(ownedList)},
                sharedGrants: ${JSON.stringify(sharedGrants)},
                restrictedGrants: ${JSON.stringify(restrictedGrants)}
              });
            </script></body></html>`,
          );

          // Save portable screenshot
          const screenshotPath = resolve(artifactDir, 'nav-viewport-1280.png');
          await page.screenshot({ path: screenshotPath });

          // 1. Mobile bar must be completely hidden on desktop
          const mobileBarDisplay = await page.locator('.mobile-server-bar').evaluate((el) => getComputedStyle(el).display);
          expect(mobileBarDisplay).toBe('none');

          // 2. ServerIconBar must be visible
          const iconBarDisplay = await page.locator('.server-icon-bar').evaluate((el) => getComputedStyle(el).display);
          expect(iconBarDisplay).not.toBe('none');

          // 3. Shared server icon button has the return arrow indicator
          const sharedIconBtn = page.locator('.server-icon-shared-in').first();
          expect(await sharedIconBtn.isVisible()).toBe(true);
          const hasReturnIndicator = await sharedIconBtn.locator('.share-state-indicator-shared-in').count();
          expect(hasReturnIndicator).toBeGreaterThan(0);

          // 4. Interactive click on desktop shared server icon triggers onOpenSharedEntry
          await sharedIconBtn.click({ timeout: 2000 });

          // 5. Interactive click on owned server icon triggers onSelectServer
          const ownedIconBtn = page.locator('.server-icon-bar button.server-icon-server:not(.server-icon-shared-in)').first();
          await ownedIconBtn.click({ timeout: 2000 });

          // 6. Right-click context menu suppression on shared server
          await sharedIconBtn.click({ button: 'right' });

          const logs = await page.evaluate(() => (window as any).__appLog);
          expect(logs.some((l: any) => l.action === 'open-shared-entry')).toBe(true);
          expect(logs.some((l: any) => l.action === 'select-server')).toBe(true);

          // 7. Dense sidebar badge-combination bounding-box regression (1-digit & 2-digit seq 10/11/12,
          //    accountBadge Personal/Enterprise, pin, shared-in/shared-out, upgrade, push badge, status dot, 2-line label).
          const denseServers = [
            { id: 'dense-0', name: 'Alpha Bravo', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1000, accountBadge: 'Personal', daemonVersion: '0.1.0', latestDaemonVersion: '0.2.0' },
            { id: 'shared-node-1', name: 'Enterprise Shared', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1001, accountBadge: 'Enterprise' },
            ...Array.from({ length: 7 }, (_, i) => ({
              id: `dense-${i + 2}`,
              name: `Node-${i + 3}`,
              status: 'online',
              lastHeartbeatAt: Date.now(),
              createdAt: 1002 + i,
            })),
            { id: 'dense-9', name: 'WWWWW XXXXX', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1010, accountBadge: 'Personal', daemonVersion: '0.1.0', latestDaemonVersion: '0.2.0' },
            { id: 'shared-node-10', name: 'Shared Ten Eleven', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1011, accountBadge: 'Enterprise' },
            { id: 'dense-11', name: 'MMMMM NNNNN', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1012, daemonVersion: '0.1.0', latestDaemonVersion: '0.2.0' },
          ];
          const denseSharedGrants = [
            { id: 'g-d1', serverId: 'shared-node-1', serverName: 'Enterprise Shared', role: 'participant', status: 'active', accountBadge: 'Enterprise', target: { kind: 'server', serverId: 'shared-node-1' }, targetLabel: 'Enterprise Shared' },
            { id: 'g-d10', serverId: 'shared-node-10', serverName: 'Shared Ten Eleven', role: 'participant', status: 'active', accountBadge: 'Enterprise', target: { kind: 'server', serverId: 'shared-node-10' }, targetLabel: 'Shared Ten Eleven' },
          ];
          const denseOwnedOnly = denseServers.filter((s) => !s.id.startsWith('shared-node-'));
          await page.evaluate(({ s, g, order }) => {
            (window as any).mountDesktopNav({
              servers: s,
              sharedGrants: g,
              restrictedGrants: [],
              order,
              activeId: 'dense-0',
              enableWorkspaceAggregate: true,
              workspaceAggregateCount: 3,
              pinnedServerIds: ['dense-0', 'dense-9', 'shared-node-10', 'dense-11'],
              pushEnabledServerIds: ['dense-0', 'dense-11'],
              sharedServerStates: [
                ['dense-0', 'active'],
                ['dense-9', 'idle'],
                ['dense-11', 'active'],
              ],
            });
          }, { s: denseOwnedOnly, g: denseSharedGrants, order: denseServers.map((s) => s.id) });

          const layoutAudit = await page.evaluate(() => {
            const bar = document.querySelector('.server-icon-bar')!;
            const barRect = bar.getBoundingClientRect();
            const workspaceBtn = document.querySelector('.server-icon-bar .server-icon-workspace');
            const buttons = Array.from(document.querySelectorAll('.server-icon-bar .server-icon-server'));
            const selectors = [
              '.server-icon-seq',
              '.server-icon-pin',
              '.share-state-indicator',
              '.server-icon-upgrade',
              '.server-icon-account-badge',
              '.server-icon-letter',
              '.server-icon-push-badge',
              '.server-icon-dot',
            ];
            const overlaps: Array<Record<string, unknown>> = [];
            const rowGaps: Array<Record<string, unknown>> = [];
            const sidebarClips: Array<Record<string, unknown>> = [];
            const straddleChecks: Array<Record<string, unknown>> = [];
            const heights: number[] = [];

            const btnExtents = buttons.map((btn, idx) => {
              const btnRect = btn.getBoundingClientRect();
              heights.push(Math.round(btnRect.height));
              const items: Array<{ sel: string; rect: { left: number; right: number; top: number; bottom: number } }> = [];
              let minTop = btnRect.top;
              let maxBottom = btnRect.bottom;
              for (const sel of selectors) {
                const el = btn.querySelector(sel);
                if (!el) continue;
                const r = el.getBoundingClientRect();
                const rect = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
                items.push({ sel, rect });
                minTop = Math.min(minTop, rect.top);
                maxBottom = Math.max(maxBottom, rect.bottom);
                if (rect.left < barRect.left - 0.1 || rect.right > barRect.right + 0.1) {
                  sidebarClips.push({ idx, sel, rect, barLeft: barRect.left, barRight: barRect.right });
                }
              }
              const seqEl = btn.querySelector('.server-icon-seq');
              if (seqEl) {
                const sr = seqEl.getBoundingClientRect();
                const seqMid = (sr.left + sr.right) / 2;
                const btnMid = (btnRect.left + btnRect.right) / 2;
                straddleChecks.push({
                  idx,
                  text: seqEl.textContent,
                  straddlesTop: sr.top < btnRect.top && sr.bottom > btnRect.top,
                  centered: Math.abs(seqMid - btnMid) <= 1.0,
                });
              }
              for (let a = 0; a < items.length; a++) {
                for (let b = a + 1; b < items.length; b++) {
                  const ra = items[a].rect;
                  const rb = items[b].rect;
                  const ix = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
                  const iy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
                  if (ix > 0.1 && iy > 0.1) {
                    overlaps.push({ idx, a: items[a].sel, b: items[b].sel, ix, iy, ra, rb });
                  }
                }
              }
              return { idx, minTop, maxBottom };
            });

            let workspaceAudit: Record<string, unknown> | null = null;
            if (workspaceBtn) {
              const wsRect = workspaceBtn.getBoundingClientRect();
              const wsItems: Array<{ sel: string; rect: { left: number; right: number; top: number; bottom: number } }> = [];
              const wsOverlaps: Array<Record<string, unknown>> = [];
              const wsClips: Array<Record<string, unknown>> = [];
              let wsMaxBottom = wsRect.bottom;
              for (const sel of ['.server-icon-seq', '.server-icon-workspace-count']) {
                const el = workspaceBtn.querySelector(sel);
                if (!el) continue;
                const r = el.getBoundingClientRect();
                const rect = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
                wsItems.push({ sel, rect });
                wsMaxBottom = Math.max(wsMaxBottom, rect.bottom);
                if (rect.left < barRect.left - 0.1 || rect.right > barRect.right + 0.1) {
                  wsClips.push({ sel, rect, barLeft: barRect.left, barRight: barRect.right });
                }
              }
              for (let a = 0; a < wsItems.length; a++) {
                for (let b = a + 1; b < wsItems.length; b++) {
                  const ra = wsItems[a].rect;
                  const rb = wsItems[b].rect;
                  const ix = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
                  const iy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
                  if (ix > 0.1 && iy > 0.1) {
                    wsOverlaps.push({ a: wsItems[a].sel, b: wsItems[b].sel, ix, iy, ra, rb });
                  }
                }
              }
              const wsSeq = workspaceBtn.querySelector('.server-icon-seq');
              const wsSeqRect = wsSeq?.getBoundingClientRect();
              const wsCount = workspaceBtn.querySelector('.server-icon-workspace-count');
              workspaceAudit = {
                present: true,
                overlaps: wsOverlaps,
                sidebarClips: wsClips,
                straddlesTop: Boolean(wsSeqRect && wsSeqRect.top < wsRect.top && wsSeqRect.bottom > wsRect.top),
                centered: Boolean(wsSeqRect && Math.abs(((wsSeqRect.left + wsSeqRect.right) / 2) - ((wsRect.left + wsRect.right) / 2)) <= 1.0),
                seqText: wsSeq?.textContent ?? null,
                countText: wsCount?.textContent ?? null,
                gapToFirstServer: btnExtents[0] ? btnExtents[0].minTop - wsMaxBottom : 0,
              };
            }

            for (let i = 0; i < btnExtents.length - 1; i++) {
              const gap = btnExtents[i + 1].minTop - btnExtents[i].maxBottom;
              if (gap < 0) {
                rowGaps.push({ pair: [i, i + 1], gap });
              }
            }
            return { count: buttons.length, heights, overlaps, rowGaps, sidebarClips, straddleChecks, workspaceAudit };
          });

          expect(layoutAudit.count).toBe(12);
          expect(layoutAudit.workspaceAudit).toMatchObject({
            present: true,
            overlaps: [],
            sidebarClips: [],
            straddlesTop: true,
            centered: true,
            seqText: '1',
            countText: '3',
          });
          expect((layoutAudit.workspaceAudit as any).gapToFirstServer).toBeGreaterThanOrEqual(0);
          expect(layoutAudit.overlaps).toEqual([]);
          expect(layoutAudit.rowGaps).toEqual([]);
          expect(layoutAudit.sidebarClips).toEqual([]);
          expect(layoutAudit.straddleChecks).toHaveLength(12);
          expect(layoutAudit.straddleChecks.every((c: any) => c.straddlesTop && c.centered)).toBe(true);
          expect(layoutAudit.heights[0]).toBe(59);
          expect(layoutAudit.heights[1]).toBe(59);
          expect(layoutAudit.heights[2]).toBe(46);
          expect(layoutAudit.heights[9]).toBe(59);
          expect(layoutAudit.heights[10]).toBe(59);
          expect(layoutAudit.heights[11]).toBe(46);
          expect(await page.locator('.server-icon-account-badge').count()).toBe(4);
          expect(await page.locator('[data-testid="server-icon-seq-workspace"]').textContent()).toBe('1');
          expect(await page.locator('[data-testid="server-icon-seq-dense-9"]').textContent()).toBe('11');
          expect(await page.locator('[data-testid="server-icon-seq-shared-node-10"]').textContent()).toBe('12');
          expect(await page.locator('.server-icon-upgrade').count()).toBe(3);
    } finally {
      await browser.close();
      harness.cleanup();
    }
  }, 45_000);
});
