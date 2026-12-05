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
  });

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
