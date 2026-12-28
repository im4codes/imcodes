/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { WorkspaceSessionPickerModal } from '../src/components/WorkspaceSessionPickerModal.js';
import { SessionTabs, resetSessionTabsTransientStateForTests } from '../src/components/SessionTabs.js';
import {
  encodeWorkspaceAggregateTabId,
  resolveWorkspaceAggregateTabs,
  type ResolvedWorkspaceAggregateTab,
  type WorkspaceAggregateItem,
} from '../src/workspace-aggregate.js';
import {
  AggregateWsPool,
  buildAggregateWsAccountScope,
  buildAggregateWsPoolKey,
} from '../src/aggregate-ws-pool.js';
import type { PcAppRelaysBridge } from '../src/multi-relay.js';
import type { UnifiedServerItem } from '../src/unified-server-projection.js';
import type { SessionInfo } from '../src/types.js';

const nativeState = vi.hoisted(() => ({ isNative: false }));

vi.mock('../src/native.js', () => ({
  isNative: () => nativeState.isNative,
  getServerList: vi.fn(async () => []),
  addServerToList: vi.fn(async () => undefined),
  getCachedServerUrlSync: () => null,
  getServerUrl: vi.fn(async () => null),
  setServerUrl: vi.fn(async () => undefined),
  clearServerUrl: vi.fn(async () => undefined),
}));

vi.mock('../src/biometric-auth-v3.js', () => ({
  getActiveAccountId: vi.fn(async () => null),
  getSavedAccountCredentials: vi.fn(async () => null),
  listSavedAccounts: vi.fn(async () => []),
  storeAccountCredentials: vi.fn(async () => undefined),
  clearAllSavedAccounts: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', () => {
  const dict = JSON.parse(
    readFileSync(resolve(__dirname, '../src/i18n/locales/en.json'), 'utf8'),
  ) as Record<string, unknown>;
  const lookup = (key: string): string => {
    const parts = key.split('.');
    let cur: unknown = dict;
    for (const p of parts) {
      if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[p];
      } else {
        return key;
      }
    }
    return typeof cur === 'string' ? cur : key;
  };
  const t = (key: string, params?: Record<string, unknown> | string) => {
    let text = lookup(key);
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
      }
    } else if (typeof params === 'string' && text === key) {
      text = params;
    }
    return text;
  };
  return {
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({ t, i18n: { language: 'en', changeLanguage: vi.fn() } }),
  };
});

function makeServer(id: string, name: string, online = true): UnifiedServerItem {
  const now = Date.now();
  return {
    id,
    name,
    status: online ? 'online' : 'offline',
    lastHeartbeatAt: online ? now : null,
    createdAt: now,
    isSharedIn: false,
    online,
    presence: online ? 'online' : 'offline',
  };
}

function makePcBridge(overrides: Partial<PcAppRelaysBridge> = {}): PcAppRelaysBridge {
  return {
    listSaved: vi.fn(async () => ({ ok: true as const, relays: [] })),
    addRelay: vi.fn(async ({ url, label }) => ({ ok: true as const, origin: url, label, addedAt: Date.now() })),
    authorizeFromSession: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'ext-u1', username: 'alice' })),
    loginWithPassword: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'ext-u1', username: 'alice' })),
    saveApiKey: vi.fn(async ({ origin }) => ({ ok: true as const, origin, userId: 'ext-u1', username: 'alice' })),
    removeCredential: vi.fn(async () => ({ ok: true as const })),
    fetch: vi.fn(async ({ path }) => {
      if (path === '/api/server') {
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            servers: [{ id: 'srv-1', name: 'Office Mini', status: 'online', lastHeartbeatAt: Date.now() }],
          }),
        };
      }
      if (path === '/api/server/srv-1/sessions') {
        return {
          ok: true as const,
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({
            sessions: [{
              name: 'deck_app_brain',
              project_name: 'app',
              role: 'brain',
              agent_type: 'claude-code',
              state: 'idle',
              label: 'Office Brain',
            }],
          }),
        };
      }
      return {
        ok: true as const,
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        bodyText: '{}',
      };
    }),
    ...overrides,
  };
}

describe('Multi-relay Aggregate Workbench Phase B', () => {
  beforeEach(() => {
    nativeState.isNative = false;
    delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    resetSessionTabsTransientStateForTests();
  });

  afterEach(() => {
    delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    nativeState.isNative = false;
    cleanup();
    vi.restoreAllMocks();
  });

  it('hides multi-relay selector bar and makes zero external calls on plain web browsers', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    render(
      <WorkspaceSessionPickerModal
        open
        onClose={vi.fn()}
        servers={[makeServer('srv-1', 'Home Box')]}
        activeServerId="srv-1"
        activeServerSessions={[{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          agentType: 'claude-code',
          state: 'idle',
          label: 'Home Brain',
        }]}
        brains={[]}
        selectedItems={[{
          serverId: 'srv-1',
          sessionName: 'deck_app_brain',
          relayUrl: 'https://relay-b.example',
          relayLabel: 'Office',
          serverName: 'Office Mini',
          label: 'Office Brain',
          addedAt: 1,
        }]}
        onToggleItem={vi.fn()}
        primaryRelayUrl="https://relay-a.example"
      />,
    );

    expect(screen.queryByTestId('workspace-picker-relays')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-add-relay')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('supports adding, 1-click desktop authorizing, browsing, toggling, grouping, and disconnecting external relays on PC App', async () => {
    const savedRelays: Array<{
      origin: string;
      label?: string;
      addedAt: number;
      hasCredential: boolean;
      userId?: string;
      username?: string;
    }> = [];
    const bridge = makePcBridge({
      listSaved: vi.fn(async () => ({ ok: true as const, relays: [...savedRelays] })),
      addRelay: vi.fn(async ({ url, label }) => {
        const entry = { origin: url, label, addedAt: Date.now(), hasCredential: false };
        savedRelays.push(entry);
        return { ok: true as const, origin: url, label, addedAt: entry.addedAt };
      }),
      authorizeFromSession: vi.fn(async ({ origin }) => {
        const target = savedRelays.find((r) => r.origin === origin);
        if (target) {
          target.hasCredential = true;
          target.userId = 'ext-u1';
          target.username = 'alice';
        }
        return { ok: true as const, origin, userId: 'ext-u1', username: 'alice' };
      }),
      removeCredential: vi.fn(async ({ origin }) => {
        const target = savedRelays.find((r) => r.origin === origin);
        if (target) target.hasCredential = false;
        return { ok: true as const };
      }),
    });
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { relays: bridge };

    const toggled: Array<Record<string, unknown>> = [];
    const primaryItem: WorkspaceAggregateItem = {
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      serverName: 'Home Box',
      label: 'Home Brain',
      project: 'app',
      agentType: 'claude-code',
      addedAt: 1,
    };

    render(
      <WorkspaceSessionPickerModal
        open
        onClose={vi.fn()}
        servers={[makeServer('srv-1', 'Home Box')]}
        activeServerId="srv-1"
        activeServerSessions={[{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          agentType: 'claude-code',
          state: 'idle',
          label: 'Home Brain',
        }]}
        brains={[]}
        selectedItems={[primaryItem]}
        onToggleItem={(item) => toggled.push(item as unknown as Record<string, unknown>)}
        primaryRelayUrl="https://relay-a.example"
      />,
    );

    expect(screen.getByTestId('workspace-picker-relays')).toBeTruthy();
    fireEvent.click(screen.getByTestId('workspace-picker-add-relay'));
    fireEvent.input(screen.getByTestId('workspace-picker-relay-url-input'), {
      target: { value: 'https://relay-b.example' },
    });
    fireEvent.input(screen.getByTestId('workspace-picker-relay-label-input'), {
      target: { value: 'Office' },
    });
    fireEvent.click(screen.getByTestId('workspace-picker-relay-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('workspace-picker-relay-auth')).toBeTruthy();
    });
    expect(screen.getByTestId('workspace-picker-relay-desktop-auth')).toBeTruthy();

    fireEvent.click(screen.getByTestId('workspace-picker-relay-desktop-auth'));

    await waitFor(() => {
      expect(screen.getByTestId('workspace-picker-item-srv-1-deck_app_brain')).toBeTruthy();
    });
    // Checkbox for colliding srv-1/deck_app_brain on Relay B MUST start unchecked even though Primary has it selected!
    expect(screen.getByTestId('workspace-picker-item-srv-1-deck_app_brain').getAttribute('aria-checked')).toBe('false');

    fireEvent.click(screen.getByTestId('workspace-picker-item-srv-1-deck_app_brain'));
    expect(toggled).toHaveLength(1);
    expect(toggled[0]).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      relayUrl: 'https://relay-b.example',
      relayLabel: 'Office',
      serverName: 'Office Mini',
    });

    fireEvent.click(screen.getByTestId('workspace-picker-relay-disconnect'));
    await waitFor(() => {
      expect(bridge.removeCredential).toHaveBeenCalledWith({ origin: 'https://relay-b.example' });
      expect(screen.getByTestId('workspace-picker-relay-auth')).toBeTruthy();
    });
  });

  it('shows password/API-key auth without PC desktop-session button on Capacitor mobile', async () => {
    nativeState.isNative = true;
    const onClose = vi.fn();
    render(
      <WorkspaceSessionPickerModal
        open
        onClose={onClose}
        servers={[makeServer('srv-1', 'Home Box')]}
        activeServerId="srv-1"
        activeServerSessions={[]}
        brains={[]}
        selectedItems={[]}
        onToggleItem={vi.fn()}
        primaryRelayUrl="https://relay-a.example"
        externalRelays={[{
          origin: 'https://relay-mobile.example',
          label: 'Lab',
          connected: false,
          source: 'capacitor',
        }]}
      />,
    );

    const chip = screen.getByTestId(`workspace-picker-relay-${encodeURIComponent('https://relay-mobile.example')}`);
    fireEvent.click(chip);
    await waitFor(() => {
      expect(screen.getByTestId('workspace-picker-relay-auth')).toBeTruthy();
    });
    expect(screen.queryByTestId('workspace-picker-relay-desktop-auth')).toBeNull();
    expect(screen.getByTestId('workspace-picker-relay-username')).toBeTruthy();
    expect(screen.getByTestId('workspace-picker-relay-password')).toBeTruthy();
  });

  it('renders relay badges, isolates colliding active tabs, disables unsupported web tabs while allowing removal, and keeps drag reorder intact', () => {
    const primaryTab: ResolvedWorkspaceAggregateTab = {
      tabId: encodeWorkspaceAggregateTabId('srv-1', 'deck_app_brain'),
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      isExternalRelay: false,
      serverName: 'Home',
      serverOnline: true,
      serverMissing: false,
      sessionMissing: false,
      isSharedIn: false,
      displayLabel: 'App',
      project: 'app',
      agentType: 'claude-code',
      state: 'idle',
    };
    const externalTab: ResolvedWorkspaceAggregateTab = {
      tabId: encodeWorkspaceAggregateTabId('srv-1', 'deck_app_brain', 'https://relay-b.example'),
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      relayUrl: 'https://relay-b.example',
      relayLabel: 'Office',
      isExternalRelay: true,
      externalRelayUnsupported: false,
      serverName: 'Office Box',
      serverOnline: true,
      serverMissing: false,
      sessionMissing: false,
      isSharedIn: false,
      displayLabel: 'App',
      project: 'app',
      agentType: 'codex-sdk',
      state: 'running',
    };
    const unsupportedTab: ResolvedWorkspaceAggregateTab = {
      tabId: encodeWorkspaceAggregateTabId('srv-2', 'deck_ops_brain', 'https://relay-c.example'),
      serverId: 'srv-2',
      sessionName: 'deck_ops_brain',
      relayUrl: 'https://relay-c.example',
      relayLabel: 'Cloud',
      isExternalRelay: true,
      externalRelayUnsupported: true,
      serverName: 'Cloud Box',
      serverOnline: false,
      serverMissing: true,
      sessionMissing: true,
      isSharedIn: false,
      displayLabel: 'Ops',
      project: 'ops',
      agentType: 'worker',
      state: 'unknown',
    };

    const onSelectTab = vi.fn();
    const onRemoveTab = vi.fn();
    const onReorder = vi.fn();

    render(
      <SessionTabs
        sessions={[]}
        activeSession="deck_app_brain"
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={[]}
        setTabOrder={vi.fn()}
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        workspaceAggregateMode={{
          tabs: [primaryTab, externalTab, unsupportedTab],
          activeServerId: 'srv-1',
          activeRelayUrl: 'https://relay-b.example',
          onSelectTab,
          onReorder,
          onRemoveTab,
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(3);
    // Only external Relay B's colliding tab is active — Primary's srv-1/deck_app_brain is NOT!
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('false');
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs[2]!.getAttribute('aria-disabled')).toBe('true');

    // Relay badges rendered on external & unsupported tabs
    expect(screen.getByTestId(`workspace-tab-relay-${externalTab.tabId}`).textContent).toBe('Office');
    expect(screen.getByTestId(`workspace-tab-relay-${unsupportedTab.tabId}`).textContent).toBe('PC App or Mobile App only');

    // Clicking unsupported tab does NOT select it
    fireEvent.click(tabs[2]!);
    expect(onSelectTab).not.toHaveBeenCalled();

    // Right-click unsupported tab still exposes Remove and hides Jump to server
    fireEvent.contextMenu(tabs[2]!);
    expect(screen.queryByTestId(`tab-ctx-workspace-jump-${unsupportedTab.tabId}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`tab-ctx-workspace-remove-${unsupportedTab.tabId}`));
    expect(onRemoveTab).toHaveBeenCalledWith(unsupportedTab);

    // Drag-reorder across primary + external tabs emits composite tabIds
    const wraps = document.querySelectorAll('.tab-wrap');
    fireEvent.dragStart(wraps[0]!, { dataTransfer: { effectAllowed: '', setData: vi.fn() } });
    fireEvent.drop(wraps[1]!);
    expect(onReorder).toHaveBeenCalledWith(primaryTab.tabId, externalTab.tabId, true);
  });

  it('resolves colliding external vs primary tabs distinctly and isolates pool scopes', () => {
    const primaryRelayUrl = 'https://relay-a.example';
    const externalRelayUrl = 'https://relay-b.example';
    const items: WorkspaceAggregateItem[] = [
      { serverId: 'srv-1', sessionName: 'deck_app_brain', serverName: 'Home', addedAt: 1 },
      { serverId: 'srv-1', sessionName: 'deck_app_brain', relayUrl: externalRelayUrl, relayLabel: 'Office', serverName: 'Office Box', addedAt: 2 },
    ];
    const extServers = new Map<string, readonly UnifiedServerItem[]>([
      [externalRelayUrl, [makeServer('srv-1', 'Office Box', true)]],
    ]);
    const extCached = new Map<string, readonly SessionInfo[]>([
      [`${externalRelayUrl}\0srv-1`, [{
        name: 'deck_app_brain',
        project: 'office-app',
        role: 'brain',
        agentType: 'codex-sdk',
        state: 'running',
        label: 'Office Brain',
      }]],
    ]);

    const resolved = resolveWorkspaceAggregateTabs({
      items,
      servers: [makeServer('srv-1', 'Home', true)],
      brains: [],
      activeServerId: 'srv-1',
      activeServerSessions: [{
        name: 'deck_app_brain',
        project: 'home-app',
        role: 'brain',
        agentType: 'claude-code',
        state: 'idle',
        label: 'Home Brain',
      }],
      activeServerSessionsLoaded: true,
      externalRelayServers: extServers,
      externalRelayCachedSessions: extCached,
      primaryRelayUrl,
      multiRelaySupported: true,
    });

    expect(resolved).toHaveLength(2);
    expect(resolved[0]!.isExternalRelay).toBe(false);
    expect(resolved[0]!.displayLabel).toBe('Home Brain');
    expect(resolved[1]!.isExternalRelay).toBe(true);
    expect(resolved[1]!.displayLabel).toBe('Office Brain');
    expect(resolved[0]!.tabId).not.toBe(resolved[1]!.tabId);

    // Multi-scope pool keeps primary & external sockets separate even with identical serverId
    const pool = new AggregateWsPool();
    const primaryScope = buildAggregateWsAccountScope(primaryRelayUrl, 'u1', null);
    const extScope = buildAggregateWsAccountScope(externalRelayUrl, 'ext-u1', null);
    const makeSocket = () => ({
      connected: true,
      connect: vi.fn(),
      disconnect: vi.fn(),
      onMessage: vi.fn(() => () => {}),
      onLatency: vi.fn(),
    });
    const pSock = makeSocket();
    const eSock = makeSocket();
    pool.acquire({
      key: buildAggregateWsPoolKey(primaryScope, 'srv-1', null),
      serverId: 'srv-1',
      accountScopeKey: primaryScope,
      maxEntries: 6,
      create: () => pSock,
    });
    pool.acquire({
      key: buildAggregateWsPoolKey(extScope, 'srv-1', null),
      serverId: 'srv-1',
      accountScopeKey: extScope,
      maxEntries: 6,
      create: () => eSock,
    });
    pool.park(buildAggregateWsPoolKey(primaryScope, 'srv-1', null));
    pool.park(buildAggregateWsPoolKey(extScope, 'srv-1', null));

    pool.evictOutsideAllowedAuthPrefixes(new Set([`${primaryRelayUrl}#u1#`]));
    expect(pSock.disconnect).not.toHaveBeenCalled();
    expect(eSock.disconnect).toHaveBeenCalledTimes(1);
  });

  it('keeps all 7 locales in exact key parity for workspace.externalRelayNativeOnly and workspace.multiRelay', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const readKeys = (loc: string) => {
      const json = JSON.parse(
        readFileSync(resolve(__dirname, `../src/i18n/locales/${loc}.json`), 'utf8'),
      ) as { workspace: { externalRelayNativeOnly?: string; multiRelay?: Record<string, string> } };
      return {
        nativeOnly: json.workspace.externalRelayNativeOnly,
        multiRelay: json.workspace.multiRelay ?? {},
      };
    };
    const en = readKeys('en');
    const enKeys = Object.keys(en.multiRelay).sort();
    expect(en.nativeOnly).toBeTruthy();
    expect(enKeys.length).toBeGreaterThan(20);
    for (const loc of locales) {
      const cur = readKeys(loc);
      expect(typeof cur.nativeOnly).toBe('string');
      expect((cur.nativeOnly ?? '').trim().length).toBeGreaterThan(0);
      expect(Object.keys(cur.multiRelay).sort()).toEqual(enKeys);
      for (const k of enKeys) {
        expect((cur.multiRelay[k] ?? '').trim().length).toBeGreaterThan(0);
      }
    }
  });
});
