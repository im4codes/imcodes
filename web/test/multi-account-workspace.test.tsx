/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { projectUnifiedServerList } from '../src/unified-server-projection.js';
import { ServerList } from '../src/components/ServerList.js';
import { ServerIconBar } from '../src/components/ServerIconBar.js';
import { SharedEntriesPanel } from '../src/components/SharedEntriesPanel.js';

const stableT = (key: string, optsOrFallback?: string | { defaultValue?: string }) =>
  (typeof optsOrFallback === 'string'
    ? optsOrFallback
    : (optsOrFallback?.defaultValue ?? key));
const stableI18n = { language: 'en', changeLanguage: vi.fn() };

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: stableT,
    i18n: stableI18n,
  }),
}));

vi.mock('../src/enterprise/index.js', () => ({}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Multi-account concurrent workspace API routing & isolation', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('routes companion resources with isolated Bearer + X-IMCodes-Expected-User-Id without leaking into storage or logging out primary on 401', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (url.endsWith('/api/server/srv_b/sessions')) {
        if (headers.get('Authorization') === 'Bearer tok_b_expired') {
          return jsonResponse({ error: 'unauthorized' }, 401);
        }
        return jsonResponse({
          ok: true,
          seenAuth: headers.get('Authorization'),
          seenExpectedUser: headers.get('X-IMCodes-Expected-User-Id'),
          credentials: init?.credentials,
        });
      }
      if (url.endsWith('/api/auth/companion-tokens')) {
        return jsonResponse({
          tokens: {
            user_b: {
              userId: 'user_b',
              token: 'tok_b_fresh',
              expiresAt: Date.now() + 300_000,
              source: 'plugin',
            },
          },
        });
      }
      if (url.endsWith('/api/server/srv_a/sessions')) {
        return jsonResponse({
          ok: true,
          seenAuth: headers.get('Authorization'),
          seenExpectedUser: headers.get('X-IMCodes-Expected-User-Id'),
        });
      }
      if (url.endsWith('/api/machines/node_b/rename') || url.endsWith('/api/cloud-docs/doc_b')) {
        return jsonResponse({
          seenAuth: headers.get('Authorization'),
          seenExpectedUser: headers.get('X-IMCodes-Expected-User-Id'),
        });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: `ticket-for-${headers.get('Authorization') ?? 'cookie'}` });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    const onAuthExpiredSpy = vi.fn();
    api.onAuthExpired(onAuthExpiredSpy);
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_a');

    api.setCompanionTokenEntries({
      user_b: {
        userId: 'user_b',
        token: 'tok_b_expired',
        expiresAt: Date.now() + 300_000,
        source: 'plugin',
      },
    });
    api.setCompanionServerOwners([['srv_b', 'user_b']]);
    api.setCompanionControlledNodeOwners([['node_b', 'user_b']]);
    api.mergeCompanionCloudDocOwners([['doc_b', 'user_b']]);

    // Never persist companion tokens in localStorage or sessionStorage
    expect(JSON.stringify(localStorage)).not.toContain('tok_b_');
    expect(JSON.stringify(sessionStorage)).not.toContain('tok_b_');

    // Companion server request sees initial 401 -> refreshes once via /api/auth/companion-tokens -> retries with tok_b_fresh,
    // NEVER calling primary onAuthExpired
    const resB = await api.apiFetch<{
      seenAuth: string;
      seenExpectedUser: string;
      credentials: string;
    }>('/api/server/srv_b/sessions');
    expect(resB.seenAuth).toBe('Bearer tok_b_fresh');
    expect(resB.seenExpectedUser).toBe('user_b');
    expect(resB.credentials).toBe('omit');
    expect(onAuthExpiredSpy).not.toHaveBeenCalled();

    // Primary server request keeps primary identity (no companion Bearer, X-IMCodes-Expected-User-Id = user_a)
    const resA = await api.apiFetch<{ seenAuth: string | null; seenExpectedUser: string }>('/api/server/srv_a/sessions');
    expect(resA.seenAuth).toBeNull();
    expect(resA.seenExpectedUser).toBe('user_a');

    // Companion node & CloudDoc routes auto-resolve owner user_b
    const resNode = await api.apiFetch<{ seenAuth: string; seenExpectedUser: string }>('/api/machines/node_b/rename', {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Work' }),
    });
    expect(resNode).toEqual({ seenAuth: 'Bearer tok_b_fresh', seenExpectedUser: 'user_b' });

    const resDoc = await api.apiFetch<{ seenAuth: string; seenExpectedUser: string }>('/api/cloud-docs/doc_b');
    expect(resDoc).toEqual({ seenAuth: 'Bearer tok_b_fresh', seenExpectedUser: 'user_b' });

    // WsClient uses companion token when minting ws-ticket for srv_b
    const { WsClient } = await import('../src/ws-client.js');
    const ws = new WsClient('https://app.example.com', 'srv_b', { accountUserId: 'user_b' });
    expect(ws.getAccountUserId()).toBe('user_b');

    // Companion refresh failure (empty tokens) fails closed with 401 without expiring primary A
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/companion-tokens')) return jsonResponse({ tokens: {} });
      return jsonResponse({ error: 'unauthorized' }, 401);
    });
    api.clearCompanionAccountState('user_b');
    api.setCompanionServerOwners([['srv_b', 'user_b']]);
    await expect(api.apiFetch('/api/server/srv_b/sessions')).rejects.toMatchObject({ status: 401 });
    expect(onAuthExpiredSpy).not.toHaveBeenCalled();

    // Switching primary user clears all companion tokens & owner maps
    api.setCompanionTokenEntries({
      user_b: { userId: 'user_b', token: 'tok_tmp', expiresAt: Date.now() + 60_000, source: 'slot' },
    });
    api.configureExpectedUserId('user_other');
    expect(api.getValidCompanionTokenSync('user_b')).toBeNull();
    expect(api.getServerAccountUserId('srv_b')).toBeNull();
    expect(api.getControlledNodeAccountUserId('node_b')).toBeNull();
    expect(api.getCloudDocAccountUserId('doc_b')).toBeNull();
  });
});

describe('Multi-account workspace UI projection, badges & CloudDocs account switcher', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('projects companion servers in unified list without contaminating primary ownedServerIds and primary wins ties', () => {
    const ownedIds = new Set(['srv_primary']);
    const projected = projectUnifiedServerList(
      [
        {
          id: 'srv_primary',
          name: 'Home Mac',
          status: 'active',
          lastHeartbeatAt: Date.now(),
          accountBadge: 'Personal',
        },
        {
          id: 'srv_comp',
          name: 'Corp Node',
          status: 'active',
          lastHeartbeatAt: Date.now(),
          accountUserId: 'user_ent',
          accountBadge: 'Acme Corp',
        },
        {
          id: 'srv_unowned_rogue',
          name: 'Should Be Dropped',
          status: 'active',
          lastHeartbeatAt: Date.now(),
        },
      ],
      [],
      ownedIds,
    );

    expect(projected.map((p) => p.id)).toEqual(['srv_primary', 'srv_comp']);
    expect(projected[1].isSharedIn).toBe(false);
    expect(projected[1].accountUserId).toBe('user_ent');
    expect(projected[1].accountBadge).toBe('Acme Corp');
  });

  it('renders account badges cleanly only when accountBadge is provided (zero impact in single-account mode)', () => {
    const { rerender } = render(
      <ServerList
        servers={[
          { id: 's1', name: 'Single Box', status: 'active', lastHeartbeatAt: Date.now(), createdAt: 1 },
        ]}
        onSelectServer={() => {}}
      />,
    );
    expect(screen.queryByTestId('server-account-badge-s1')).toBeNull();

    rerender(
      <ServerList
        servers={[
          { id: 's1', name: 'Personal Box', status: 'active', lastHeartbeatAt: Date.now(), createdAt: 1, accountBadge: 'Personal' },
          { id: 's2', name: 'Enterprise Box', status: 'active', lastHeartbeatAt: Date.now(), createdAt: 1, accountUserId: 'u_ent', accountBadge: 'Enterprise' },
        ]}
        onSelectServer={() => {}}
      />,
    );
    expect(screen.getByTestId('server-account-badge-s1').textContent).toBe('Personal');
    expect(screen.getByTestId('server-account-badge-s2').textContent).toBe('Enterprise');

    render(
      <ServerIconBar
        servers={[
          { id: 's1', name: 'Personal Box', status: 'active', lastHeartbeatAt: Date.now(), accountBadge: 'Personal' },
        ]}
        activeServerId="s1"
        onSelectServer={() => {}}
      />,
    );
    expect(screen.getByTestId('server-icon-account-badge-s1').textContent).toBe('Personal');

    render(
      <SharedEntriesPanel
        entries={[
          {
            id: 'sh_1',
            serverId: 's_sh',
            serverName: 'Shared Box',
            role: 'participant',
            status: 'active',
            target: { kind: 'main', serverId: 's_sh', sessionName: 'deck_s1' },
            targetLabel: 'deck_s1',
            accountUserId: 'u_ent',
            accountBadge: 'Enterprise',
          },
        ]}
        loading={false}
        loaded
        error={null}
        openingEntryId={null}
        onOpen={() => {}}
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByTestId('shared-entry-account-badge-sh_1').textContent).toBe('Enterprise');
  });

  it('CloudDocsPanel switches between primary & companion docs in-place without switching main account', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('Authorization');
      const expectedUser = headers.get('X-IMCodes-Expected-User-Id');
      if (url.endsWith('/api/auth/companion-tokens')) {
        return jsonResponse({
          tokens: {
            user_ent: { userId: 'user_ent', token: 'tok_ent_docs', expiresAt: Date.now() + 300_000, source: 'plugin' },
          },
        });
      }
      if (url.startsWith('https://app.example.com/api/cloud-docs/teams') || url.endsWith('/api/cloud-docs/teams')) {
        return jsonResponse({ teams: [] });
      }
      if (url.includes('/api/cloud-docs/index-status')) {
        return jsonResponse({});
      }
      if (url.includes('/api/cloud-docs')) {
        if (authHeader === 'Bearer tok_ent_docs' && expectedUser === 'user_ent') {
          return jsonResponse({
            folders: [],
            docs: [
              {
                id: 'doc_ent_1',
                name: 'Enterprise Spec.docx',
                mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                sizeBytes: 120,
                updatedAt: Date.now(),
                createdAt: Date.now(),
              },
            ],
          });
        }
        return jsonResponse({
          folders: [],
          docs: [
            {
              id: 'doc_home_1',
              name: 'Personal Notes.md',
              mimeType: 'text/markdown',
              sizeBytes: 42,
              updatedAt: Date.now(),
              createdAt: Date.now(),
            },
          ],
        });
      }
      if (url.includes('/api/recent-documents')) {
        return jsonResponse({ items: [] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    const { CloudDocsPanel } = await import('../src/components/CloudDocsPanel.js');

    // Single-account mode -> switcher hidden
    const { rerender } = render(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={[]}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText('Personal Notes.md')).toBeTruthy();
    });
    expect(screen.queryByTestId('cloud-docs-account-switcher')).toBeNull();

    // Multi-account mode -> shows pills and switches view in-place without /switch-account
    rerender(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={[
          { userId: 'user_ent', username: 'ent_alice', displayName: 'Acme Corp', source: 'plugin', badgeLabel: 'Acme Corp' },
        ]}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );
    expect(screen.getByTestId('cloud-docs-account-switcher')).toBeTruthy();
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));

    await waitFor(() => {
      expect(screen.getByText('Enterprise Spec.docx')).toBeTruthy();
    });
    expect(screen.queryByText('Personal Notes.md')).toBeNull();
    expect(api.getCloudDocAccountUserId('doc_ent_1')).toBe('user_ent');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/switch-account'))).toBe(false);
  }, 15_000);

  it('ControlledNodesPanel merges companion machines with origin badges and shows primary install hint', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/machines')) {
        return jsonResponse({
          machines: [
            {
              serverId: 'node_home',
              nodeId: '1000000001',
              refName: 'home',
              displayName: 'Home Desk',
              os: 'mac',
              online: true,
              execEnabled: true,
              accessRole: 'owner',
            },
          ],
        });
      }
      if (url.includes('/api/enroll/v2/availability')) {
        return jsonResponse({ available: [], artifacts: [] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    const { __resetMachinesForTests } = await import('../src/hooks/useMachines.js');
    __resetMachinesForTests();
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    const { ControlledNodesPanel } = await import('../src/components/ControlledNodesPanel.js');

    render(
      <ControlledNodesPanel
        primaryAccountBadge="Personal"
        companionMachines={[
          {
            serverId: 'node_ent',
            nodeId: '1000000002',
            refName: 'ent',
            displayName: 'Office Win',
            os: 'win',
            online: true,
            execEnabled: false,
            accessRole: 'owner',
            accountUserId: 'user_ent',
            accountBadge: 'Acme Corp',
          },
        ]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Home Desk')).toBeTruthy();
      expect(screen.getByText('Office Win')).toBeTruthy();
    });
    expect(screen.getByTestId('controlled-node-account-badge-node_home').textContent).toBe('Personal');
    expect(screen.getByTestId('controlled-node-account-badge-node_ent').textContent).toBe('Acme Corp');

    fireEvent.click(screen.getByTestId('controlled-nodes-tab-install'));
    await waitFor(() => {
      expect(screen.getByTestId('controlled-nodes-install-account-hint')).toBeTruthy();
    });
  });
});

describe('P0 Round 2 causal counterexamples: overlapping IDs, epoch races & CloudDocs fail-closed clear', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('P0 #2: isolates overlapping serverId across Primary A and Companion B via explicit scope + fails closed on dropped companion', async () => {
    const seenRequests: Array<{ url: string; auth: string | null; expectedUser: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        auth: headers.get('Authorization'),
        expectedUser: headers.get('X-IMCodes-Expected-User-Id'),
      });
      if (url.includes('/api/auth/ws-ticket')) {
        return jsonResponse({ ticket: `t-${headers.get('X-IMCodes-Expected-User-Id')}` });
      }
      if (url.includes('/api/server/srv_overlap/timeline/history')) {
        return jsonResponse({ events: [], hasMore: false, epoch: 1 });
      }
      if (url.includes('/api/server/srv_overlap/session/send') || url.includes('/api/server/srv_overlap/session/cancel')) {
        return jsonResponse({ ok: true });
      }
      if (url.includes('/api/server/srv_overlap/upgrade')) {
        return jsonResponse({ currentVersion: '1.0.0', latestVersion: '1.0.0' });
      }
      if (url.includes('/api/machines')) {
        return jsonResponse({
          machines: [
            {
              serverId: 'srv_overlap',
              nodeId: '2000000001',
              refName: 'primary-mac',
              displayName: 'Primary Overlapping Node',
              os: 'mac',
              online: true,
              execEnabled: true,
              accessRole: 'owner',
            },
          ],
        });
      }
      if (url.includes('/api/enroll/v2/availability')) {
        return jsonResponse({ available: [], artifacts: [] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    const { WsClient } = await import('../src/ws-client.js');
    const { dispatchSessionSend } = await import('../src/session-send-transport.js');
    const { RemoteDesktopConnectionManager } = await import('../src/remote-desktop-connection-manager.js');
    const { ControlledNodesPanel } = await import('../src/components/ControlledNodesPanel.js');
    const { __resetMachinesForTests } = await import('../src/hooks/useMachines.js');
    __resetMachinesForTests();

    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_a');
    api.setCompanionTokenEntries({
      user_b: { userId: 'user_b', token: 'tok_b_overlap', expiresAt: Date.now() + 300_000, source: 'plugin' },
    });
    // Even if companionServerOwners maps srv_overlap -> user_b, explicit primary scope (null) wins for A!
    api.setCompanionServerOwners([['srv_overlap', 'user_b']]);

    // 1. Active shared entry view on overlapping srv_overlap owned by B
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });
    await api.sendSessionViaHttp('srv_overlap', { sessionName: 's1', text: 'hi' });
    await api.fetchTimelineHistoryHttp('srv_overlap', 's1', { limit: 10 });
    expect(seenRequests.slice(-2).every((r) => r.auth === 'Bearer tok_b_overlap' && r.expectedUser === 'user_b')).toBe(true);

    // 2. Switching active scope to Primary (null) immediately routes HTTP sends/history to A
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: null });
    await api.sendSessionViaHttp('srv_overlap', { sessionName: 's1', text: 'hi-a' });
    await api.fetchTimelineHistoryHttp('srv_overlap', 's1', { limit: 10 });
    expect(seenRequests.slice(-2).every((r) => r.auth === null && r.expectedUser === 'user_a')).toBe(true);

    // 3. Primary WsClient(accountUserId=null) HTTP fallback overrides companion active scope -> routes to A!
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });
    const primaryWs = new WsClient('https://app.example.com', 'srv_overlap', { accountUserId: null });
    primaryWs.sendSessionCommandUrgent = () => { throw new Error('ws_down'); };
    dispatchSessionSend(primaryWs, 'srv_overlap', { sessionName: 's1', text: 'fallback-a' });
    await waitFor(() => {
      const sendReq = seenRequests.find((r) => r.url.includes('/session/send') && seenRequests.indexOf(r) >= 4);
      expect(sendReq?.expectedUser).toBe('user_a');
      expect(sendReq?.auth).toBeNull();
    });

    // 4. Explicit companion scope fails CLOSED when companion token is cleared (never falls back to primary A!)
    api.clearCompanionAccountState('user_b');
    await expect(api.sendSessionViaHttp('srv_overlap', { sessionName: 's1', text: 'must-fail' }, { accountUserId: 'user_b' }))
      .rejects.toMatchObject({ status: 401 });

    // Re-seed user_b token and verify RemoteDesktopConnectionManager scopes tickets per target.accountUserId
    api.setCompanionTokenEntries({
      user_b: { userId: 'user_b', token: 'tok_b_overlap', expiresAt: Date.now() + 300_000, source: 'plugin' },
    });
    const { RemoteDesktopClient } = await import('../src/remote-desktop-client.js');
    const manager = new RemoteDesktopConnectionManager({
      createClient: (sid, hooks, deps) => new RemoteDesktopClient(sid, hooks, {
        ...deps,
        createPeer: () => ({} as RTCPeerConnection),
        createSocket: () => ({
          readyState: 1,
          send: () => {},
          close: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
        } as unknown as WebSocket),
      }),
    });
    const connB = manager.connection({ serverId: 'srv_overlap', remoteDesktopHostId: 'host_overlap', accountUserId: 'user_b' });
    void connB.start();
    await waitFor(() => {
      const ticketCall = seenRequests.find((r) => r.url.includes('/api/auth/ws-ticket'));
      expect(ticketCall?.expectedUser).toBe('user_b');
      expect(ticketCall?.auth).toBe('Bearer tok_b_overlap');
    });
    // Switching same host target to primary A replaces execution endpoint and fetches ticket as primary A
    const connA = manager.connection({ serverId: 'srv_overlap', remoteDesktopHostId: 'host_overlap', accountUserId: null });
    void connA.start();
    await waitFor(() => {
      const ticketCalls = seenRequests.filter((r) => r.url.includes('/api/auth/ws-ticket'));
      expect(ticketCalls.length).toBeGreaterThanOrEqual(2);
      expect(ticketCalls[ticketCalls.length - 1]?.expectedUser).toBe('user_a');
      expect(ticketCalls[ticketCalls.length - 1]?.auth).toBeNull();
    });

    // 5. ControlledNodesPanel keeps primary srv_overlap scoped to A even when companionServerOwners mentions srv_overlap -> user_b
    render(<ControlledNodesPanel primaryAccountBadge="Personal" />);
    await waitFor(() => {
      const upg = seenRequests.find((r) => r.url.includes('/api/server/srv_overlap/upgrade'));
      expect(upg?.expectedUser).toBe('user_a');
      expect(upg?.auth).toBeNull();
    });
  });

  it('P0 #3: rejects in-flight companion token resolution & JSON reads when identity or epoch changes mid-flight', async () => {
    let resolveJson!: (v: unknown) => void;
    let resolveTokensFetch!: (r: Response) => void;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/companion-tokens')) {
        return await new Promise<Response>((resolve) => {
          resolveTokensFetch = resolve;
        });
      }
      if (url.endsWith('/api/server/srv_slow/sessions')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: () => new Promise((resolve) => {
            resolveJson = resolve;
          }),
          text: async () => '{}',
        } as unknown as Response;
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_a');

    // Case A: in-flight fetchCompanionTokens superseded by clearCompanionAccountState('user_b')
    const tokenPromise = api.fetchCompanionTokens(['user_b']);
    await waitFor(() => {
      expect(typeof resolveTokensFetch).toBe('function');
    });
    api.clearCompanionAccountState('user_b');
    resolveTokensFetch(jsonResponse({
      tokens: {
        user_b: { userId: 'user_b', token: 'tok_stale_race', expiresAt: Date.now() + 300_000, source: 'plugin' },
      },
    }));
    await expect(tokenPromise).rejects.toThrow();
    expect(api.getValidCompanionTokenSync('user_b')).toBeNull();

    // Case B: in-flight JSON body parse superseded by primary user switch
    api.setCompanionTokenEntries({
      user_b: { userId: 'user_b', token: 'tok_b_ok', expiresAt: Date.now() + 300_000, source: 'plugin' },
    });
    const slowReq = api.apiFetch('/api/server/srv_slow/sessions', { accountUserId: 'user_b' });
    await waitFor(() => {
      expect(typeof resolveJson).toBe('function');
    });
    api.configureExpectedUserId('user_switched');
    resolveJson({ sessions: [{ name: 'stale_session' }] });
    await expect(slowReq).rejects.toMatchObject({ status: 409, body: 'auth_identity_changed' });
  });

  it('P0 #4: CloudDocsPanel clears prior account documents synchronously on switch failure and on automatic companion exit', async () => {
    let failEnt = false;
    let failPrimaryOnSecondLoad = false;
    let primaryCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('Authorization');
      if (url.endsWith('/api/auth/companion-tokens')) {
        return jsonResponse({
          tokens: {
            user_ent: { userId: 'user_ent', token: 'tok_ent_docs', expiresAt: Date.now() + 300_000, source: 'plugin' },
          },
        });
      }
      if (url.includes('/api/cloud-docs/teams')) return jsonResponse({ teams: [] });
      if (url.includes('/api/cloud-docs/index-status')) return jsonResponse({});
      if (url.includes('/api/recent-documents')) return jsonResponse({ items: [] });
      if (url.includes('/api/cloud-docs')) {
        if (authHeader === 'Bearer tok_ent_docs') {
          if (failEnt) return jsonResponse({ error: 'ent_down' }, 500);
          return jsonResponse({
            folders: [],
            docs: [
              { id: 'doc_ent', name: 'Secret Ent Plan.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: 100, updatedAt: Date.now(), createdAt: Date.now() },
            ],
          });
        }
        primaryCalls += 1;
        if (failPrimaryOnSecondLoad && primaryCalls >= 2) {
          return jsonResponse({ error: 'primary_down' }, 500);
        }
        return jsonResponse({
          folders: [],
          docs: [
            { id: 'doc_home', name: 'Home Plan.md', mimeType: 'text/markdown', sizeBytes: 50, updatedAt: Date.now(), createdAt: Date.now() },
          ],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    const { CloudDocsPanel } = await import('../src/components/CloudDocsPanel.js');
    const companions = [
      { userId: 'user_ent', username: 'ent', displayName: 'Acme Corp', source: 'plugin' as const, badgeLabel: 'Acme Corp' },
    ];
    const { rerender } = render(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={companions}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Home Plan.md')).toBeTruthy();
    });

    // 1. Switch to companion while companion fails -> Home Plan.md MUST disappear immediately (not left visible under Acme Corp)
    failEnt = true;
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));
    await waitFor(() => {
      expect(screen.queryByText('Home Plan.md')).toBeNull();
      expect(screen.getByText(/ent_down|Failed to load/i)).toBeTruthy();
    });

    // 2. Load companion successfully, then force automatic companion exit while primary reload fails -> Secret Ent Plan.docx MUST disappear!
    failEnt = false;
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-primary'));
    await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));
    await waitFor(() => expect(screen.getByText('Secret Ent Plan.docx')).toBeTruthy());

    failPrimaryOnSecondLoad = true;
    rerender(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={[]}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );
    await waitFor(() => {
      expect(screen.queryByText('Secret Ent Plan.docx')).toBeNull();
    });
  });

  it('Round 3 P0 #A: invalidating selected companion scope fails closed for implicit requests until explicit switch or close', async () => {
    const primarySeen: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization');
      const expected = headers.get('X-IMCodes-Expected-User-Id');
      if (url.endsWith('/api/auth/companion-tokens')) {
        return jsonResponse({ tokens: {} });
      }
      if (!auth && expected === 'user_a') {
        primarySeen.push(url);
      }
      if (url.includes('/api/server/srv_overlap/')) {
        return jsonResponse({ ok: true, events: [], hasMore: false, epoch: 1, seenAuth: auth, seenExpected: expected });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_a');
    api.setCompanionTokenEntries({
      user_b: { userId: 'user_b', token: 'tok_b_sel', expiresAt: Date.now() + 300_000, source: 'plugin' },
    });
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });

    // Healthy selected companion routes with Bearer tok_b_sel
    const okRes = await api.apiFetch<{ seenAuth: string; seenExpected: string }>('/api/server/srv_overlap/sessions');
    expect(okRes).toEqual({ ok: true, events: [], hasMore: false, epoch: 1, seenAuth: 'Bearer tok_b_sel', seenExpected: 'user_b' });

    // Companion removed/revoked -> clearCompanionAccountState keeps selected scope bound & invalidated (never null/Primary!)
    api.clearCompanionAccountState('user_b');
    expect(api.getSelectedServerAccountScope()).toEqual({
      serverId: 'srv_overlap',
      accountUserId: 'user_b',
      invalidated: true,
    });

    // Implicit requests depending on the selected scope fail closed (401), never hitting primary A
    await expect(api.apiFetch('/api/server/srv_overlap/sessions')).rejects.toMatchObject({ status: 401 });
    await expect(api.sendSessionViaHttp('srv_overlap', { sessionName: 's1', text: 'nope' })).rejects.toMatchObject({ status: 401 });
    await expect(api.fetchTimelineHistoryHttp('srv_overlap', 's1', { limit: 10 })).rejects.toMatchObject({ status: 401 });
    expect(primarySeen).toEqual([]);

    // Explicit switch to Primary A restores primary routing
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: null });
    expect(api.getSelectedServerAccountScope()).toEqual({ serverId: 'srv_overlap', accountUserId: null });
    await api.apiFetch('/api/server/srv_overlap/sessions');
    expect(primarySeen).toHaveLength(1);
  });

  it('Round 3 P0 #B: CloudDocsPanel isolates delayed blank create & upload results/errors across manual switch and automatic companion exit', async () => {
    let resolveBlankCreate!: (r: Response) => void;
    let rejectBlankCreate!: (err: unknown) => void;
    let resolveEntUpload!: (r: Response) => void;
    let rejectEntUpload!: (err: unknown) => void;
    let blankMode: 'resolve' | 'reject' = 'resolve';
    let uploadMode: 'resolve' | 'reject' = 'resolve';

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('Authorization');
      if (url.endsWith('/api/auth/companion-tokens')) {
        return jsonResponse({
          tokens: {
            user_ent: { userId: 'user_ent', token: 'tok_ent_docs', expiresAt: Date.now() + 300_000, source: 'plugin' },
          },
        });
      }
      if (url.includes('/api/cloud-docs/teams')) return jsonResponse({ teams: [] });
      if (url.includes('/api/cloud-docs/index-status')) return jsonResponse({});
      if (url.includes('/api/recent-documents')) return jsonResponse({ items: [] });
      if (url.endsWith('/api/cloud-docs/blank')) {
        if (blankMode === 'resolve') {
          return await new Promise<Response>((resolve) => { resolveBlankCreate = resolve; });
        }
        return await new Promise<Response>((_resolve, reject) => { rejectBlankCreate = reject; });
      }
      if (url.endsWith('/api/cloud-docs/files')) {
        if (uploadMode === 'resolve') {
          return await new Promise<Response>((resolve) => { resolveEntUpload = resolve; });
        }
        return await new Promise<Response>((_resolve, reject) => { rejectEntUpload = reject; });
      }
      if (url.includes('/api/cloud-docs')) {
        if (authHeader === 'Bearer tok_ent_docs') {
          return jsonResponse({
            folders: [],
            docs: [
              { id: 'doc_ent', name: 'Secret Ent Plan.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: 100, updatedAt: Date.now(), createdAt: Date.now() },
            ],
          });
        }
        return jsonResponse({
          folders: [],
          docs: [
            { id: 'doc_home', name: 'Home Plan.md', mimeType: 'text/markdown', sizeBytes: 50, updatedAt: Date.now(), createdAt: Date.now() },
          ],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = await import('../src/api.js');
    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    const { CloudDocsPanel } = await import('../src/components/CloudDocsPanel.js');
    const companions = [
      { userId: 'user_ent', username: 'ent', displayName: 'Acme Corp', source: 'plugin' as const, badgeLabel: 'Acme Corp' },
    ];
    const { container, rerender } = render(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={companions}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );
    await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());

    // 1a. Start blank doc creation in Primary -> manually switch to Acme Corp while request is in flight -> resolve stale Primary create
    blankMode = 'resolve';
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => expect(typeof resolveBlankCreate).toBe('function'));
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));
    await waitFor(() => expect(screen.getByText('Secret Ent Plan.docx')).toBeTruthy());

    resolveBlankCreate(jsonResponse({
      doc: {
        id: 'doc_home_late',
        name: 'Late Home.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 10,
        updatedAt: Date.now(),
        createdAt: Date.now(),
      },
    }));
    await waitFor(() => expect(screen.getByText('Secret Ent Plan.docx')).toBeTruthy());
    expect(screen.queryByText('Late Home.docx')).toBeNull();
    expect(screen.queryByTestId('onlyoffice-preview-container')).toBeNull();
    expect(api.getCloudDocAccountUserId('doc_home_late')).toBeNull();

    // 1b. Failed delayed blank create from Primary must NOT plant an error banner into Acme Corp view
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-primary'));
    await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());
    blankMode = 'reject';
    fireEvent.click(screen.getByTestId('cloud-docs-new-docx-btn'));
    await waitFor(() => expect(typeof rejectBlankCreate).toBe('function'));
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));
    await waitFor(() => expect(screen.getByText('Secret Ent Plan.docx')).toBeTruthy());
    rejectBlankCreate(new Error('stale_home_create_failed'));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/stale_home_create_failed/)).toBeNull();

    // 2a. Start file upload in Companion Acme Corp -> trigger automatic companion exit -> resolve stale companion upload
    uploadMode = 'resolve';
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = new File(['hello'], 'Late Ent Upload.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    Object.defineProperty(fileInput, 'files', { value: [f1], configurable: true });
    fireEvent(fileInput, new Event('change', { bubbles: true }));
    await waitFor(() => expect(typeof resolveEntUpload).toBe('function'));

    rerender(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={[]}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );
    await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());
    resolveEntUpload(jsonResponse({
      doc: {
        id: 'doc_ent_late_upload',
        name: 'Late Ent Upload.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 5,
        updatedAt: Date.now(),
        createdAt: Date.now(),
      },
    }));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('Late Ent Upload.docx')).toBeNull();

    // 2b. Rejected delayed upload from Companion across automatic exit must NOT surface stale error in Primary
    rerender(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={companions}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );
    fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));
    await waitFor(() => expect(screen.getByText('Secret Ent Plan.docx')).toBeTruthy());

    uploadMode = 'reject';
    const f2 = new File(['hello'], 'Fail Ent Upload.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    Object.defineProperty(fileInput, 'files', { value: [f2], configurable: true });
    fireEvent(fileInput, new Event('change', { bubbles: true }));
    await waitFor(() => expect(typeof rejectEntUpload).toBe('function'));

    rerender(
      <CloudDocsPanel
        initialTab="my_docs"
        companionAccounts={[]}
        primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
      />,
    );
    await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());
    rejectEntUpload(new Error('stale_ent_upload_failed'));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/stale_ent_upload_failed/)).toBeNull();
  });

  it('Round 3 REWORK: masks and resets companion docs, preview, and dialogs on the very first frame of automatic companion exit', async () => {
    const previewRenderCalls: Array<{ cloudDocId?: string; accountUserId?: string | null }> = [];
    vi.doMock('../src/components/OfficePreview.js', () => ({
      default: (props: { cloudDocId?: string; accountUserId?: string | null }) => {
        previewRenderCalls.push({
          cloudDocId: props.cloudDocId,
          accountUserId: props.accountUserId ?? null,
        });
        return (
          <div
            data-testid="mock-office-preview"
            data-doc={props.cloudDocId ?? ''}
            data-account={props.accountUserId ?? 'primary'}
          />
        );
      },
    }));

    let holdPrimaryDocs = false;
    let resolvePrimaryDocs: ((r: Response) => void) | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('Authorization');
      if (url.endsWith('/api/auth/companion-tokens')) {
        return jsonResponse({
          tokens: {
            user_ent: { userId: 'user_ent', token: 'tok_ent_docs', expiresAt: Date.now() + 300_000, source: 'plugin' },
          },
        });
      }
      if (url.includes('/api/cloud-docs/teams')) return jsonResponse({ teams: [] });
      if (url.includes('/api/cloud-docs/index-status')) return jsonResponse({});
      if (url.includes('/api/recent-documents')) return jsonResponse({ items: [] });
      if (url.includes('/api/cloud-docs')) {
        if (authHeader === 'Bearer tok_ent_docs') {
          return jsonResponse({
            folders: [],
            docs: [
              { id: 'doc_ent', name: 'Secret Ent Plan.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: 100, updatedAt: Date.now(), createdAt: Date.now() },
            ],
          });
        }
        if (holdPrimaryDocs) {
          return await new Promise<Response>((resolve) => {
            resolvePrimaryDocs = resolve;
          });
        }
        return jsonResponse({
          folders: [],
          docs: [
            { id: 'doc_home', name: 'Home Plan.md', mimeType: 'text/markdown', sizeBytes: 50, updatedAt: Date.now(), createdAt: Date.now() },
          ],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const api = await import('../src/api.js');
      api.configure('https://app.example.com');
      api.configureExpectedUserId('user_home');

      const { CloudDocsPanel } = await import('../src/components/CloudDocsPanel.js');
      const companions = [
        { userId: 'user_ent', username: 'ent', displayName: 'Acme Corp', source: 'plugin' as const, badgeLabel: 'Acme Corp' },
      ];
      const { container, rerender } = render(
        <CloudDocsPanel
          initialTab="my_docs"
          companionAccounts={companions}
          primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
        />,
      );
      await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());

      // Switch to Companion Acme Corp and open preview on doc_ent
      fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));
      await waitFor(() => expect(screen.getByText('Secret Ent Plan.docx')).toBeTruthy());
      fireEvent.click(screen.getByText('Secret Ent Plan.docx'));
      await waitFor(() => expect(screen.getByTestId('mock-office-preview')).toBeTruthy());
      expect(previewRenderCalls.every((c) => c.cloudDocId === 'doc_ent' && c.accountUserId === 'user_ent')).toBe(true);

      // Hold Primary refreshData unresolved so we observe the exact transitional commit before final data arrives
      holdPrimaryDocs = true;
      resolvePrimaryDocs = null;
      const domFrames: string[] = [];
      const observer = new MutationObserver(() => {
        domFrames.push(container.innerHTML);
      });
      observer.observe(container, { childList: true, subtree: true, attributes: true });

      // Trigger automatic companion exit while doc_ent preview is open
      rerender(
        <CloudDocsPanel
          initialTab="my_docs"
          companionAccounts={[]}
          primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
        />,
      );
      observer.disconnect();

      // 1. Neither synchronous render nor any DOM commit frame may pass primary/null into old companion OfficePreview
      expect(previewRenderCalls.some((c) => c.cloudDocId === 'doc_ent' && c.accountUserId === null)).toBe(false);
      // 2. Immediately on first exit commit (before Primary resolves), preview & old companion doc are absent and loading is shown
      expect(screen.queryByTestId('mock-office-preview')).toBeNull();
      expect(screen.queryByTestId('cloud-docs-preview-header')).toBeNull();
      expect(screen.queryByText('Secret Ent Plan.docx')).toBeNull();
      expect(screen.getByTestId('cloud-docs-loading')).toBeTruthy();
      expect(domFrames.some((html) => html.includes('data-account="primary"') && html.includes('doc_ent'))).toBe(false);
      expect(domFrames.some((html) => html.includes('Secret Ent Plan.docx'))).toBe(false);

      // Finish Primary load
      await waitFor(() => expect(typeof resolvePrimaryDocs).toBe('function'));
      resolvePrimaryDocs!(jsonResponse({
        folders: [],
        docs: [
          { id: 'doc_home', name: 'Home Plan.md', mimeType: 'text/markdown', sizeBytes: 50, updatedAt: Date.now(), createdAt: Date.now() },
        ],
      }));
      await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());

      // Case 2: confirmDelete modal + row open on Companion Acme Corp -> automatic exit must hide modal & rows on first frame
      holdPrimaryDocs = false;
      rerender(
        <CloudDocsPanel
          initialTab="my_docs"
          companionAccounts={companions}
          primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
        />,
      );
      fireEvent.click(screen.getByTestId('cloud-docs-account-pill-user_ent'));
      await waitFor(() => expect(screen.getByText('Secret Ent Plan.docx')).toBeTruthy());
      fireEvent.click(screen.getByTestId('cloud-doc-more-doc_ent'));
      fireEvent.click(screen.getByTestId('delete-cloud-doc-doc_ent'));
      await waitFor(() => expect(screen.getByTestId('cloud-docs-delete-confirm')).toBeTruthy());

      holdPrimaryDocs = true;
      resolvePrimaryDocs = null;
      const modalFrames: string[] = [];
      const modalObserver = new MutationObserver(() => {
        modalFrames.push(container.innerHTML);
      });
      modalObserver.observe(container, { childList: true, subtree: true, attributes: true });

      rerender(
        <CloudDocsPanel
          initialTab="my_docs"
          companionAccounts={[]}
          primaryAccount={{ userId: 'user_home', badge: 'Personal' }}
        />,
      );
      modalObserver.disconnect();

      expect(screen.queryByTestId('cloud-docs-delete-confirm')).toBeNull();
      expect(screen.queryByText('Secret Ent Plan.docx')).toBeNull();
      expect(screen.getByTestId('cloud-docs-loading')).toBeTruthy();
      expect(modalFrames.some((html) => html.includes('cloud-docs-delete-confirm') || html.includes('Secret Ent Plan.docx'))).toBe(false);

      await waitFor(() => expect(typeof resolvePrimaryDocs).toBe('function'));
      resolvePrimaryDocs!(jsonResponse({
        folders: [],
        docs: [
          { id: 'doc_home', name: 'Home Plan.md', mimeType: 'text/markdown', sizeBytes: 50, updatedAt: Date.now(), createdAt: Date.now() },
        ],
      }));
      await waitFor(() => expect(screen.getByText('Home Plan.md')).toBeTruthy());
    } finally {
      vi.doUnmock('../src/components/OfficePreview.js');
    }
  });

  it('pins unannotated primary server and machine targets to primary across active and invalidated companion scopes while preserving single-account arity', async () => {
    const requests: Array<{ url: string; method: string; auth: string | null }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      requests.push({ url, method, auth: headers.get('Authorization') });
      if (url.includes('/machine-directories')) {
        return jsonResponse({ ok: true, resolvedPath: '/home/primary', entries: [] });
      }
      if (url.includes('/machine-file-handle')) {
        return jsonResponse({ ok: true, attachment: { id: 'att-1' } });
      }
      return jsonResponse({ ok: true });
    }));

    const api = await import('../src/api.js');
    const { MachineDirectoryWsAdapter } = await import('../src/machine-directory-ws-adapter.js');
    const { createMachineFileHandle } = await import('../src/api/machines.js');

    api.configure('https://app.example.com');
    api.configureExpectedUserId('user_home');

    // 1. True single-account context omits explicit accountUserId options (legacy arity).
    expect(api.hasMultiAccountRoutingContext()).toBe(false);
    expect(api.resolveExplicitTargetAccountScope(undefined, false)).toBeUndefined();

    // 2. Active companion scope or ownership on overlapping serverId forces unannotated primary targets to { accountUserId: null }.
    api.setCompanionTokenEntries([
      { userId: 'user_b', token: 'tok_b', expiresAt: Date.now() + 60_000 },
    ]);
    api.setCompanionServerOwners([['srv_overlap', 'user_b']]);
    api.setCompanionControlledNodeOwners([['srv_overlap', 'user_b']]);
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });

    expect(api.hasMultiAccountRoutingContext()).toBe(true);
    expect(api.resolveExplicitTargetAccountScope(undefined, false)).toEqual({ accountUserId: null });
    expect(api.resolveExplicitTargetAccountScope('user_b', false)).toEqual({ accountUserId: 'user_b' });

    // Primary server actions (rename/upgrade/delete shape) with resolved primary scope must NOT carry companion bearer token.
    await api.apiFetch('/api/server/srv_overlap/name', {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Primary Box' }),
      ...api.resolveExplicitTargetAccountScope(undefined, false),
    });
    await api.apiFetch('/api/server/srv_overlap/upgrade', {
      method: 'POST',
      body: JSON.stringify({ force: true }),
      ...api.resolveExplicitTargetAccountScope(undefined, false),
    });
    await api.apiFetch('/api/server/srv_overlap', {
      method: 'DELETE',
      ...api.resolveExplicitTargetAccountScope(undefined, false),
    });
    await createMachineFileHandle(
      'srv_overlap',
      '/tmp/primary.txt',
      undefined,
      api.resolveExplicitTargetAccountScope(undefined, false),
    );

    // 3. Even if companion state is cleared/logged out leaving an invalidated _activeServerScope, unannotated primary stays pinned to primary (no fail-closed companion rejection).
    api.clearCompanionAccountState('user_b');
    expect(api.getSelectedServerAccountScope()).toEqual({
      serverId: 'srv_overlap',
      accountUserId: 'user_b',
      invalidated: true,
    });
    expect(api.hasMultiAccountRoutingContext()).toBe(true);
    expect(api.resolveExplicitTargetAccountScope(undefined, false)).toEqual({ accountUserId: null });

    await createMachineFileHandle(
      'srv_overlap',
      '/tmp/after-clear.txt',
      undefined,
      api.resolveExplicitTargetAccountScope(undefined, false),
    );

    // 4. An adapter constructed in single-account mode still pins fsListDir to primary once multi-account scope activates.
    api.setSelectedServerAccountScope(null);
    const lateMultiAccountAdapter = new MachineDirectoryWsAdapter('srv_overlap', { supportsQuery: true });
    api.setCompanionTokenEntries([
      { userId: 'user_b', token: 'tok_b', expiresAt: Date.now() + 60_000 },
    ]);
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: 'user_b' });
    lateMultiAccountAdapter.fsListDir('/home/primary');
    await new Promise((resolve) => setTimeout(resolve, 20));

    // 5. Companion target remains pinned to user_b even when global _activeServerScope points to primary null.
    api.setSelectedServerAccountScope({ serverId: 'srv_overlap', accountUserId: null });
    await createMachineFileHandle(
      'srv_overlap',
      '/tmp/companion.txt',
      undefined,
      api.resolveExplicitTargetAccountScope('user_b', false),
    );

    const primaryReqs = requests.slice(0, 6);
    expect(primaryReqs.every((req) => req.auth === null)).toBe(true);
    expect(requests.at(-1)?.auth).toBe('Bearer tok_b');
  });
});
