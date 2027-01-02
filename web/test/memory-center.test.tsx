import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCenterPanel } from '../src/components/memory-center/MemoryCenterPanel.js';
import { MemoryReceiptCapsule } from '../src/components/memory-center/MemoryReceiptCapsule.js';
import {
  clearMemoryCenterState,
  closeMemoryCenterPanel,
  getMemoryCenterState,
  openMemoryCenterPanel,
} from '../src/components/memory-center/memory-center-store.js';
import { applyOrgUnitsSnapshot, resetOrgUnitsStore } from '../src/stores/org-units-store.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';
import { isMultiUserSharedSession, isMultiUserSharedState } from '../src/tab-sharing-ui.js';
import type { ImportantMemoryRecord } from '@shared/important-memory.js';
import { COOKIE_CSRF, HEADER_CSRF } from '@shared/cookie-names.js';
import { EXPECTED_USER_ID_HEADER } from '@shared/http-header-names.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key}:${JSON.stringify(opts)}`;
    },
  }),
}));

const sampleMemory: ImportantMemoryRecord = {
  id: 'mem-1',
  userId: 'u1',
  scopeType: 'project',
  scopeId: 'repo/app',
  title: 'Deploy Rule',
  content: 'Always verify migrations first.',
  category: 'rule',
  topicKey: 'deploy.migrations',
  tier: 'always',
  status: 'active',
  locked: false,
  authority: 'user_explicit',
  expiresAt: null,
  sourceDocId: 'cdoc_1',
  sourceDocVersion: 1,
  sourceDocSha256: 'abc',
  sourceDocUpdated: true,
  overriddenByLowerScope: true,
  supersededById: null,
  conflictGroupId: null,
  legacySourceId: null,
  hitCount: 2,
  lastHitAt: null,
  createdAt: 1_000,
  updatedAt: 2_000,
  trashedAt: null,
};

describe('MemoryCenterPanel & MemoryReceiptCapsule', () => {
  const capturedRequests: Array<{ url: string; method: string; headers: Headers; body: string | null }> = [];

  beforeEach(() => {
    capturedRequests.length = 0;
    clearMemoryCenterState();
    resetOrgUnitsStore();
    document.cookie = `${COOKIE_CSRF}=test-csrf-token`;
    applyOrgUnitsSnapshot({
      units: [
        { id: 'ou-root', parentId: null, kind: 'group', name: 'Chairman Office', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, createdAt: 1, updatedAt: 1 },
        { id: 'ou-eng', parentId: 'ou-root', kind: 'department', name: 'Engineering', icon: null, sortOrder: 1, headServerId: null, headSessionKey: null, createdAt: 1, updatedAt: 1 },
        { id: 'ou-sales', parentId: 'ou-root', kind: 'department', name: 'Sales', icon: null, sortOrder: 2, headServerId: null, headSessionKey: null, createdAt: 1, updatedAt: 1 },
      ],
      bindings: [],
      version: 1,
    }, { accountUserId: 'u1' });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = init?.body ? String(init.body) : null;
      capturedRequests.push({ url: String(url), method, headers, body });

      if (method === 'GET') {
        return new Response(JSON.stringify({ memories: [sampleMemory] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'PATCH') {
        const parsed = JSON.parse(body ?? '{}');
        return new Response(JSON.stringify({ memory: { ...sampleMemory, ...parsed }, revision: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        return new Response(JSON.stringify({ memory: { ...sampleMemory, status: 'trashed' }, revision: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'POST' && String(url).includes('/restore')) {
        return new Response(JSON.stringify({ memory: { ...sampleMemory, status: 'active' }, revision: 4 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'POST') {
        const parsed = JSON.parse(body ?? '{}');
        return new Response(JSON.stringify({
          memory: { ...sampleMemory, id: 'mem-2', ...parsed },
          revision: 5,
          similarExisting: [{ id: 'mem-1', title: 'Deploy Rule', scopeType: 'project', scopeId: 'repo/app', topicKey: 'deploy.migrations', score: 0.72 }],
        }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
  });

  afterEach(() => {
    closeMemoryCenterPanel();
    clearMemoryCenterState();
    cleanup();
    vi.unstubAllGlobals();
  });

  it('uses apiFetch CSRF headers, keeps per-scope IDs isolated, selects real org-unit ancestors, and renders all 4 tabs', async () => {
    const onOpenIdentity = vi.fn();
    const onOpenHistory = vi.fn();
    openMemoryCenterPanel({
      tab: 'important',
      projectKey: 'repo/app',
      orgUnitId: 'ou-eng',
      serverId: 'srv-1',
      accountUserId: 'u1',
    });

    const { getByTestId, getByText } = render(
      <MemoryCenterPanel
        onOpenIdentityEditor={onOpenIdentity}
        onOpenLegacyHistory={onOpenHistory}
      />,
    );

    await waitFor(() => expect(getByTestId('mc-memory-item')).toBeTruthy());
    expect(getByText('Deploy Rule')).toBeTruthy();
    expect(getByText('memoryCenter.sourceDocUpdated')).toBeTruthy();
    expect(getByText('memoryCenter.overridden')).toBeTruthy();

    // Create memory sends CSRF header & expectedUserId via apiFetch.
    fireEvent.click(getByTestId('mc-add-btn'));
    fireEvent.input(getByTestId('mc-editor-title-input'), { target: { value: 'Deploy Rule 2' } });
    fireEvent.input(getByTestId('mc-editor-content-input'), { target: { value: 'Check rollout flags.' } });
    fireEvent.click(getByTestId('mc-editor-save-btn'));
    await waitFor(() => expect(getByTestId('mc-similar-hints')).toBeTruthy());

    const postReq = capturedRequests.find((r) => r.method === 'POST' && r.url.includes('/api/important-memories'));
    expect(postReq).toBeTruthy();
    expect(postReq?.url).toContain('serverId=srv-1');
    expect(postReq?.headers.get(HEADER_CSRF)).toBe('test-csrf-token');
    expect(postReq?.headers.get(EXPECTED_USER_ID_HEADER)).toBe('u1');

    // Switching to org_unit scope shows org-unit dropdown and requests ancestor chain ONLY (no sibling `ou-sales`).
    fireEvent.click(getByTestId('mc-scope-org'));
    await waitFor(() => expect(getByTestId('mc-org-unit-select')).toBeTruthy());
    await waitFor(() => {
      const orgReq = [...capturedRequests].reverse().find((r) => r.url.includes('scopeType=org_unit'));
      expect(orgReq?.url).toContain('scopeId=ou-eng');
      expect(orgReq?.url).toContain('ou-eng');
      expect(orgReq?.url).not.toContain('ou-sales');
    });

    // Empty org-unit selection disables Add button (never submits missing scopeId).
    const orgSelect = getByTestId('mc-org-unit-select') as HTMLSelectElement;
    orgSelect.value = '';
    fireEvent.input(orgSelect, { target: { value: '' } });
    fireEvent.change(orgSelect, { target: { value: '' } });
    await waitFor(() => expect((getByTestId('mc-add-btn') as HTMLButtonElement).disabled).toBe(true));

    // 4-tab navigation and callbacks.
    fireEvent.click(getByTestId('mc-tab-knowledge'));
    expect(getByTestId('mc-knowledge-tab')).toBeTruthy();

    fireEvent.click(getByTestId('mc-tab-identity'));
    fireEvent.click(getByTestId('mc-open-identity-editor'));
    expect(onOpenIdentity).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTestId('mc-tab-history'));
    fireEvent.click(getByTestId('mc-open-legacy-history'));
    expect(onOpenHistory).toHaveBeenCalledTimes(1);
  });

  it('consumes focusMemoryId once after opening receipt edit target and hides user scope in shared sessions', async () => {
    openMemoryCenterPanel({
      tab: 'important',
      projectKey: 'repo/app',
      focusMemoryId: 'mem-1',
      serverId: 'srv-1',
      accountUserId: 'u1',
      sharedSession: true,
    });

    const { getByTestId, queryByTestId } = render(<MemoryCenterPanel />);
    await waitFor(() => expect(getByTestId('mc-editor-form')).toBeTruthy());
    expect(getMemoryCenterState().focusMemoryId).toBeNull();
    expect(queryByTestId('mc-scope-user')).toBeNull();
    expect(getByTestId('mc-shared-scope-notice')).toBeTruthy();
  });

  it('renders clickable receipt capsule with inline lock, tier toggle, and delete actions via apiFetch', async () => {
    const { getByTestId, getByText } = render(
      <MemoryReceiptCapsule
        serverId="srv-1"
        accountUserId="u1"
        payload={{
          memoryId: 'mem-1',
          operation: 'save',
          scopeType: 'project',
          scopeId: 'repo/app',
          title: 'Deploy Rule',
          tier: 'always',
          locked: false,
          category: 'rule',
          ts: 1_000,
        }}
      />,
    );

    expect(getByTestId('memory-receipt-capsule')).toBeTruthy();
    expect(getByText('Deploy Rule')).toBeTruthy();

    fireEvent.click(getByText('memoryCenter.lock'));
    await waitFor(() => expect(getByText('memoryCenter.unlock')).toBeTruthy());

    fireEvent.click(getByText('memoryCenter.demoteOnDemand'));
    await waitFor(() => expect(getByText('memoryCenter.promoteAlways')).toBeTruthy());

    fireEvent.click(getByText('memoryCenter.delete'));
    await waitFor(() => expect(getByTestId('memory-receipt-capsule').className).toContain('is-deleted'));

    expect(capturedRequests.some((r) => r.method === 'PATCH' && r.url.includes('serverId=srv-1'))).toBe(true);
    expect(capturedRequests.some((r) => r.method === 'DELETE' && r.url.includes('serverId=srv-1'))).toBe(true);
  });

  it('propagates sharedSession from receipt capsule and keeps budget pool unfiltered while filtering tier', async () => {
    const activeAlways: ImportantMemoryRecord = {
      ...sampleMemory,
      id: 'mem-always',
      overriddenByLowerScope: false,
      tier: 'always',
      content: 'Always active rule with enough text to contribute tokens.',
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      capturedRequests.push({ url: u, method, headers: new Headers(init?.headers), body: init?.body ? String(init.body) : null });
      if (method === 'GET') {
        const list = u.includes('tier=on_demand') ? [] : [activeAlways];
        return new Response(JSON.stringify({ memories: list }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ memory: activeAlways }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    const { getByTestId } = render(
      <MemoryReceiptCapsule
        serverId="srv-1"
        accountUserId="u1"
        sharedSession
        payload={{
          memoryId: 'mem-always',
          operation: 'save',
          scopeType: 'project',
          scopeId: 'repo/app',
          title: 'Shared Rule',
          tier: 'always',
          locked: false,
          category: 'rule',
          ts: 1_000,
        }}
      />,
    );
    fireEvent.click(getByTestId('memory-receipt-capsule').querySelector('.memory-receipt-main')!);
    expect(getMemoryCenterState().sharedSession).toBe(true);

    const { findByTestId, getByLabelText, getByTestId: getPanelTestId } = render(<MemoryCenterPanel />);
    const budgetBar = await findByTestId('mc-budget-bar');
    await waitFor(() => {
      expect(budgetBar.textContent).not.toContain('"used":"0"');
    });
    const tierFilter = getByLabelText('memoryCenter.tierFilterAria') as HTMLSelectElement;
    expect(tierFilter).toBeTruthy();
    tierFilter.value = 'on_demand';
    fireEvent.input(tierFilter, { target: { value: 'on_demand' } });
    fireEvent.change(tierFilter, { target: { value: 'on_demand' } });
    await waitFor(() => {
      expect(capturedRequests.some((r) => r.url.includes('tier=on_demand'))).toBe(true);
      expect(capturedRequests.filter((r) => r.method === 'GET' && !r.url.includes('tier=')).length).toBeGreaterThanOrEqual(2);
      expect(getPanelTestId('mc-budget-bar').textContent).not.toContain('"used":"0"');
    });
  });

  it('classifies active participants, outgoing sharers, and child sessions of shared parents as shared while keeping control permissions intact', () => {
    // Active incoming participant (can control session, still multi-user shared).
    expect(isMultiUserSharedState({ targetKind: 'main', effectiveRole: 'participant', status: 'active' })).toBe(true);
    // Active outgoing sharer (owner sharing tab out, still multi-user shared).
    expect(isMultiUserSharedState({ outgoing: true, status: 'active', users: [{ id: 'u2', displayName: 'Peer', role: 'participant', status: 'active' }] })).toBe(true);
    // Revoked/expired outgoing share with no active users is not shared.
    expect(isMultiUserSharedState({ outgoing: true, status: 'revoked', users: [] })).toBe(false);
    // Unshared tab.
    expect(isMultiUserSharedState(null)).toBe(false);
    // Sub-session inherits parent active share even with personal namespace.
    expect(isMultiUserSharedSession(
      { sharedState: null, contextNamespace: { scope: 'personal' } },
      { sharedState: { targetKind: 'main', effectiveRole: 'participant', status: 'active' }, contextNamespace: { scope: 'personal' } },
    )).toBe(true);
    // Unshared session + unshared parent stays private.
    expect(isMultiUserSharedSession(
      { sharedState: null, contextNamespace: { scope: 'personal' } },
      { sharedState: null, contextNamespace: { scope: 'personal' } },
    )).toBe(false);
  });

  it('includes identityTokens in combined budget across paginated active pools and resolves parentSession org binding on cold load', async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => ({
      ...sampleMemory,
      id: `pg1-${i}`,
      tier: 'on_demand' as const,
      overriddenByLowerScope: false,
      content: 'on demand entry',
    }));
    const page2Always: ImportantMemoryRecord = {
      ...sampleMemory,
      id: 'pg2-always',
      tier: 'always',
      overriddenByLowerScope: false,
      content: 'Always item living on page 2 must count toward budget.',
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      capturedRequests.push({ url: u, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: init?.body ? String(init.body) : null });
      if (u.includes('offset=200')) {
        return new Response(JSON.stringify({ memories: [page2Always], hasMore: false, nextOffset: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ memories: page1, hasMore: true, nextOffset: 200 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    applyOrgUnitsSnapshot({
      units: [
        { id: 'ou-root', parentId: null, kind: 'group', name: 'Chairman Office', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, createdAt: 1, updatedAt: 1 },
        { id: 'ou-child', parentId: 'ou-root', kind: 'department', name: 'Child Dept', icon: null, sortOrder: 1, headServerId: null, headSessionKey: null, createdAt: 1, updatedAt: 1 },
      ],
      bindings: [
        {
          unitId: 'ou-child',
          targetType: 'session',
          targetKey: sessionIdentitySessionKey('srv-1', 'deck_parent'),
          label: 'Parent Session',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      version: 2,
    }, { accountUserId: 'u1' });

    openMemoryCenterPanel({
      tab: 'important',
      scopeType: 'org_unit',
      projectKey: 'repo/app',
      sessionName: 'deck_child',
      parentSession: 'deck_parent',
      serverId: 'srv-1',
      accountUserId: 'u1',
      identityTokens: 7_000,
    });

    const { findByTestId } = render(<MemoryCenterPanel />);
    const budgetBar = await findByTestId('mc-budget-bar');
    const breakdown = await findByTestId('mc-budget-breakdown');
    const alwaysValue = await findByTestId('mc-budget-always-value');
    await waitFor(() => {
      // Must include 7,000 identity tokens PLUS the always item from page 2 in breakdown,
      // while Always Memory bar tracks its own 7,500 budget cleanly.
      expect(capturedRequests.some((r) => r.url.includes('offset=200'))).toBe(true);
      expect(breakdown.textContent).toContain('"identity":"7,000"');
      expect(breakdown.textContent).toMatch(/"total":"7,0\d\d"/);
      expect(breakdown.textContent).toContain('"combinedMax":"25,000"');
      expect(alwaysValue.textContent).toContain('"max":"7,500"');
      expect(budgetBar.querySelector('[data-testid="mc-budget-floor-badge"]')).toBeNull();
    });
    const orgSelect = await findByTestId('mc-org-unit-select') as HTMLSelectElement;
    expect(orgSelect.value).toBe('ou-child');
  });

  it('paginates past 4,000 rows without truncation and counts org-unit ancestor identity content when identityTokens is omitted', async () => {
    const { fetchAllActiveImportantMemories } = await import('../src/components/memory-center/important-memory-api.js');
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls += 1;
      const u = String(url);
      const offsetMatch = u.match(/offset=(\d+)/);
      const offset = offsetMatch ? Number(offsetMatch[1]) : 0;
      if (offset < 4_000) {
        const batch = Array.from({ length: 200 }, (_, i) => ({
          ...sampleMemory,
          id: `od-${offset + i}`,
          tier: 'on_demand' as const,
          overriddenByLowerScope: false,
        }));
        return new Response(JSON.stringify({ memories: batch, hasMore: true, nextOffset: offset + 200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        memories: [{ ...sampleMemory, id: 'old-always-4001', tier: 'always', overriddenByLowerScope: false }],
        hasMore: false,
        nextOffset: null,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));
    const all = await fetchAllActiveImportantMemories({ scopeType: 'project', projectKey: 'repo/app' });
    expect(calls).toBe(21);
    expect(all.length).toBe(4_001);
    expect(all[4_000]?.id).toBe('old-always-4001');

    // Abnormal cursor with hasMore=true must fail loudly instead of returning partial rows.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      memories: [sampleMemory],
      hasMore: true,
      nextOffset: 0,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await expect(fetchAllActiveImportantMemories({ scopeType: 'project', projectKey: 'repo/app' })).rejects.toThrow('important_memory_budget_cursor_invalid');

    // Org-unit identity content counts into the combined budget bar even with zero memories and no explicit identityTokens.
    applyOrgUnitsSnapshot({
      units: [
        {
          id: 'ou-id-only',
          parentId: null,
          kind: 'group',
          name: 'Chairman Office',
          icon: null,
          sortOrder: 0,
          headServerId: null,
          headSessionKey: null,
          identityContent: 'ORG_IDENTITY_RULE '.repeat(120),
          identityHash: 'h1',
          identityRevision: 1,
          createdAt: 1,
          updatedAt: 1,
        } as never,
      ],
      bindings: [
        {
          unitId: 'ou-id-only',
          targetType: 'project',
          targetKey: 'repo/org-id',
          label: 'Org ID Project',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      version: 3,
    }, { accountUserId: 'u1' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ memories: [], hasMore: false, nextOffset: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));
    openMemoryCenterPanel({
      tab: 'important',
      scopeType: 'project',
      projectKey: 'repo/org-id',
      serverId: 'srv-1',
      accountUserId: 'u1',
    });
    const { findByTestId } = render(<MemoryCenterPanel />);
    const breakdown = await findByTestId('mc-budget-breakdown');
    const alwaysValue = await findByTestId('mc-budget-always-value');
    await waitFor(() => {
      expect(alwaysValue.textContent).toContain('"used":"0"');
      expect(alwaysValue.textContent).toContain('"max":"7,500"');
      expect(breakdown.textContent).not.toContain('"identity":"0"');
      expect(breakdown.textContent).not.toContain('"total":"0"');
      expect(breakdown.textContent).toContain('"combinedMax":"25,000"');
    });
  });

  it('fetches USER identity with canonical empty key and SESSION identity with sessionIdentitySessionKey, skips USER in shared sessions, and shows floor badge on huge identities', async () => {
    const { configureExpectedUserId } = await import('../src/api.js');
    configureExpectedUserId('u1');
    const identityRequests: URL[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/identity?')) {
        const parsed = new URL(u, 'http://localhost');
        identityRequests.push(parsed);
        const scope = parsed.searchParams.get('scope');
        const scopeKey = parsed.searchParams.get('scopeKey') ?? '';
        const makeProfileResp = (content: string) => new Response(JSON.stringify({
          profile: { scope, scopeKey, content, contentHash: 'h', revision: 1, updatedAt: 1, source: 'web' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (scope === 'user' && scopeKey === '') {
          return makeProfileResp('中'.repeat(284));
        }
        if (scope === 'project' && scopeKey === 'repo/canonical') {
          return makeProfileResp('规'.repeat(1_000));
        }
        if (scope === 'session' && scopeKey === sessionIdentitySessionKey('srv-1', 'deck_video_studio_brain')) {
          return makeProfileResp('话'.repeat(183));
        }
        return makeProfileResp('');
      }
      return new Response(JSON.stringify({ memories: [], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    try {
      openMemoryCenterPanel({
        tab: 'important',
        scopeType: 'project',
        projectKey: 'repo/canonical',
        canonicalProjectKey: 'repo/canonical',
        sessionName: 'deck_video_studio_brain',
        serverId: 'srv-1',
        accountUserId: 'u1',
        sharedSession: false,
      });
      const first = render(<MemoryCenterPanel />);
      await waitFor(() => {
        const userReq = identityRequests.find((r) => r.searchParams.get('scope') === 'user');
        const sessionReq = identityRequests.find((r) => r.searchParams.get('scope') === 'session');
        expect(userReq?.pathname).toBe('/api/server/srv-1/sessions/deck_video_studio_brain/identity');
        expect(userReq?.searchParams.get('scopeKey')).toBe('');
        expect(sessionReq?.pathname).toBe('/api/server/srv-1/sessions/deck_video_studio_brain/identity');
        expect(sessionReq?.searchParams.get('scopeKey')).toBe(sessionIdentitySessionKey('srv-1', 'deck_video_studio_brain'));
        expect(first.getByTestId('mc-budget-breakdown').textContent).toContain('"identity":"1,467"');
      });
      first.unmount();

      // Shared session MUST skip USER identity fetch and show the 4,000 guaranteed floor badge when identityTokens is huge.
      identityRequests.length = 0;
      openMemoryCenterPanel({
        tab: 'important',
        scopeType: 'project',
        projectKey: 'repo/canonical',
        sessionName: 'deck_video_studio_brain',
        serverId: 'srv-1',
        accountUserId: 'u1',
        sharedSession: true,
        identityTokens: 25_000,
      });
      const second = render(<MemoryCenterPanel />);
      await waitFor(() => {
        expect(second.getByTestId('mc-budget-always-value').textContent).toContain('"max":"4,000"');
        expect(second.getByTestId('mc-budget-floor-badge').textContent).toContain('"floor":"4,000"');
        expect(identityRequests.some((r) => r.searchParams.get('scope') === 'user')).toBe(false);
      });
      second.unmount();
    } finally {
      configureExpectedUserId(null);
    }
  });

  it('prevents late stale paginated pool responses from rolling back budget usage, total, or warning after identity updates or scope changes', async () => {
    const { configureExpectedUserId } = await import('../src/api.js');
    const { estimateImportantMemoryItemTokens } = await import('@shared/important-memory.js');
    configureExpectedUserId('u1');

    // Two unlocked Always Memories (~2,606+ tokens each -> combined > 4,000 floor, single fits <= 4,000).
    const memA: ImportantMemoryRecord = {
      ...sampleMemory,
      id: 'race-a',
      scopeId: 'repo/race',
      title: 'Rule A',
      content: '规'.repeat(2_600),
      topicKey: null,
      overriddenByLowerScope: false,
      tier: 'always',
      locked: false,
      updatedAt: 2_000,
    };
    const memB: ImportantMemoryRecord = {
      ...sampleMemory,
      id: 'race-b',
      scopeId: 'repo/race',
      title: 'Rule B',
      content: '则'.repeat(2_600),
      topicKey: null,
      overriddenByLowerScope: false,
      tier: 'always',
      locked: false,
      updatedAt: 1_000,
    };
    const singleTok = estimateImportantMemoryItemTokens(memA);
    expect(singleTok).toBeGreaterThan(2_600);
    expect(singleTok).toBeLessThan(2_700);
    const identityLen = 26_967;

    let resolveIdentity!: (res: Response) => void;
    let resolveFirstPool!: (res: Response) => void;
    let poolCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/identity?')) {
        const parsed = new URL(u, 'http://localhost');
        if (parsed.searchParams.get('scope') === 'project') {
          return new Promise<Response>((resolve) => {
            resolveIdentity = resolve;
          });
        }
        return new Response(JSON.stringify({ profile: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/conflicts?')) {
        return new Response(JSON.stringify({ groups: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('limit=200&offset=0')) {
        poolCalls += 1;
        if (poolCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstPool = resolve;
          });
        }
      }
      return new Response(JSON.stringify({ memories: [memA, memB], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    try {
      openMemoryCenterPanel({
        tab: 'important',
        scopeType: 'project',
        projectKey: 'repo/race',
        canonicalProjectKey: 'repo/race',
        sessionName: 'deck_race',
        serverId: 'srv-1',
        accountUserId: 'u1',
        sharedSession: false,
      });
      const view = render(<MemoryCenterPanel />);
      await waitFor(() => {
        expect(poolCalls).toBe(1);
        expect(resolveIdentity).toBeTypeOf('function');
        expect(resolveFirstPool).toBeTypeOf('function');
      });

      // Async identity arrives at 26,967 tokens -> floor is 4,000, so only 1 memory fits.
      resolveIdentity(new Response(JSON.stringify({
        profile: {
          scope: 'project',
          scopeKey: 'repo/race',
          content: '身'.repeat(identityLen),
          contentHash: 'h_race',
          revision: 1,
          updatedAt: 2,
          source: 'web',
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

      await waitFor(() => {
        expect(view.getByTestId('mc-budget-always-value').textContent).toContain('"max":"4,000"');
        expect(view.getByTestId('mc-budget-breakdown').textContent).toContain(`"identity":"${identityLen.toLocaleString()}"`);
      });

      // Late first pool response arrives AFTER identity resolved (with both memories).
      // Derived budget MUST select only 1 memory (<= 4,000), NOT 2x (> 4,000)!
      resolveFirstPool(new Response(JSON.stringify({ memories: [memA, memB], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

      await waitFor(() => {
        expect(view.getByTestId('mc-budget-always-value').textContent).toContain(`"used":"${singleTok.toLocaleString()}"`);
        expect(view.getByTestId('mc-budget-always-value').textContent).toContain('"max":"4,000"');
        expect(view.getByTestId('mc-budget-breakdown').textContent).toContain(`"total":"${(identityLen + singleTok).toLocaleString()}"`);
        expect(view.getByTestId('mc-budget-bar').querySelector('.mc-budget-fill.is-warn')).toBeNull();
        expect(view.getByTestId('mc-budget-floor-badge')).toBeTruthy();
      });
      view.unmount();

      // Out-of-order pool response across scope switch: stale old-scope response must NOT bleed into new scope.
      let resolveOldScopePool!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('limit=200&offset=0') && u.includes('scopeId=repo%2Frace')) {
          return new Promise<Response>((resolve) => {
            resolveOldScopePool = resolve;
          });
        }
        return new Response(JSON.stringify({ memories: [], hasMore: false, nextOffset: null, groups: [], profile: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }));

      openMemoryCenterPanel({
        tab: 'important',
        scopeType: 'project',
        projectKey: 'repo/race',
        serverId: 'srv-1',
        accountUserId: 'u1',
        sharedSession: false,
      });
      const switched = render(<MemoryCenterPanel />);
      await waitFor(() => {
        expect(resolveOldScopePool).toBeTypeOf('function');
      });

      openMemoryCenterPanel({
        tab: 'important',
        scopeType: 'project',
        projectKey: 'repo/other',
        serverId: 'srv-1',
        accountUserId: 'u1',
        sharedSession: false,
      });
      switched.rerender(<MemoryCenterPanel />);
      await waitFor(() => {
        expect(switched.getByTestId('mc-budget-always-value').textContent).toContain('"used":"0"');
      });
      resolveOldScopePool(new Response(JSON.stringify({ memories: [memA, memB], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
      await new Promise((r) => setTimeout(r, 30));
      expect(switched.getByTestId('mc-budget-always-value').textContent).toContain('"used":"0"');
      switched.unmount();
    } finally {
      configureExpectedUserId(null);
    }
  });
});
