/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_MAX_ITEMS,
} from '@shared/workspace-aggregate.js';
import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import type { UnifiedServerItem } from '../src/unified-server-projection.js';
import type { SessionInfo } from '../src/types.js';
import { resolveSharedEntryForWorkspaceSession } from '../src/shared-server-tabs.js';
import {
  DEFAULT_WORKSPACE_AGGREGATE_PREFERENCE,
  addWorkspaceAggregateItem,
  clearWorkspaceAggregateLastTarget,
  decodeWorkspaceAggregateTabId,
  encodeWorkspaceAggregateTabId,
  formatWorkspaceAggregateServerBadge,
  hasWorkspaceAggregateItem,
  isAuthorizedWorkspaceBrain,
  isWorkspaceAggregateEligibleSessionName,
  normalizeWorkspaceAggregateItems,
  normalizeWorkspaceAggregatePreference,
  readWorkspaceAggregateLastTarget,
  readWorkspaceAggregateViewActive,
  removeWorkspaceAggregateItem,
  reorderWorkspaceAggregateItems,
  resolveWorkspaceAggregateTabs,
  resolveWorkspaceAggregateTargetForSession,
  resolveWorkspaceAggregateNavigationTarget,
  shouldHoldWorkspaceAggregateTargetForDiscovery,
  workspaceAggregateItemKey,
  WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE,
  hashWorkspaceServerId,
  isWorkspaceAggregateTabUnavailableForShare,
  resolveWorkspaceAggregateServerColors,
  toggleWorkspaceAggregateItem,
  writeWorkspaceAggregateLastTarget,
  writeWorkspaceAggregateViewActive,
  workspaceAggregateExternalServerKey,
} from '../src/workspace-aggregate.js';

function makeServer(overrides: Partial<UnifiedServerItem> & { id: string; name: string }): UnifiedServerItem {
  return {
    status: 'online',
    lastHeartbeatAt: Date.now(),
    createdAt: 1000,
    isSharedIn: false,
    online: true,
    ...overrides,
  };
}

describe('workspace-aggregate pure helpers', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('normalizes, deduplicates by (serverId, sessionName), filters invalid/sub-sessions, and preserves distinct servers with same sessionName', () => {
    const raw = {
      version: 1,
      items: [
        { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', label: 'CodeDeck', addedAt: 100 },
        { serverId: 'srv-1', sessionName: 'deck_cd_brain', serverName: 'k1-srv', label: 'Dup', addedAt: 200 },
        { serverId: 'srv-2', sessionName: 'deck_cd_brain', serverName: 'mini', label: 'CodeDeck Mini', addedAt: 300 },
        { serverId: 'srv-1', sessionName: 'deck_sub_abc', addedAt: 400 },
        { serverId: 'srv-1', sessionName: 'deck_cdn-m_w131', addedAt: 450 },
        { serverId: 'srv-1', sessionName: 'deck_cd_w1', addedAt: 460 },
        { serverId: '', sessionName: 'deck_x_brain', addedAt: 500 },
        null,
        { serverId: 'srv-1', sessionName: '   ' },
      ],
    };
    expect(isWorkspaceAggregateEligibleSessionName('deck_cd_brain')).toBe(true);
    expect(isWorkspaceAggregateEligibleSessionName('deck_sub_abc')).toBe(false);
    expect(isWorkspaceAggregateEligibleSessionName('deck_cdn-m_w131')).toBe(false);
    expect(isWorkspaceAggregateEligibleSessionName('deck_cd_w1')).toBe(false);
    const pref = normalizeWorkspaceAggregatePreference(raw);
    expect(pref.version).toBe(1);
    expect(pref.items).toHaveLength(2);
    expect(pref.items[0]).toMatchObject({ serverId: 'srv-1', sessionName: 'deck_cd_brain', label: 'CodeDeck' });
    expect(pref.items[1]).toMatchObject({ serverId: 'srv-2', sessionName: 'deck_cd_brain', label: 'CodeDeck Mini' });
    expect(normalizeWorkspaceAggregatePreference(null)).toEqual(DEFAULT_WORKSPACE_AGGREGATE_PREFERENCE);
  });

  it('enforces WORKSPACE_AGGREGATE_MAX_ITEMS cap', () => {
    const many = Array.from({ length: WORKSPACE_AGGREGATE_MAX_ITEMS + 10 }, (_, idx) => ({
      serverId: `srv-${idx}`,
      sessionName: `deck_p${idx}_brain`,
      addedAt: idx,
    }));
    const normalized = normalizeWorkspaceAggregateItems(many);
    expect(normalized).toHaveLength(WORKSPACE_AGGREGATE_MAX_ITEMS);
  });

  it('adds idempotently, toggles, and removes strictly by (serverId, sessionName)', () => {
    let items = addWorkspaceAggregateItem([], {
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      serverName: 'k1-srv',
      label: 'Brain 1',
      addedAt: 10,
    });
    items = addWorkspaceAggregateItem(items, {
      serverId: 'srv-2',
      sessionName: 'deck_cd_brain',
      serverName: 'mini',
      label: 'Brain 2',
      addedAt: 20,
    });
    // Re-adding existing item updates metadata without duplicating or moving
    items = addWorkspaceAggregateItem(items, {
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      serverName: 'k1-srv',
      label: 'Brain 1 Renamed',
      addedAt: 999,
    });
    expect(items).toHaveLength(2);
    expect(items[0]?.label).toBe('Brain 1 Renamed');
    expect(items[0]?.addedAt).toBe(10);
    expect(hasWorkspaceAggregateItem(items, 'srv-1', 'deck_cd_brain')).toBe(true);
    expect(hasWorkspaceAggregateItem(items, 'srv-2', 'deck_cd_brain')).toBe(true);

    // Removing srv-1 leaves srv-2 intact
    const removed = removeWorkspaceAggregateItem(items, 'srv-1', 'deck_cd_brain');
    expect(removed).toHaveLength(1);
    expect(removed[0]?.serverId).toBe('srv-2');

    const toggled = toggleWorkspaceAggregateItem(removed, {
      serverId: 'srv-2',
      sessionName: 'deck_cd_brain',
    });
    expect(toggled.added).toBe(false);
    expect(toggled.items).toHaveLength(0);
  });

  it('reorders items cleanly forward and backward using composite tabId encode/decode', () => {
    const items = [
      { serverId: 'srv-1', sessionName: 'deck_cd_brain', addedAt: 1 },
      { serverId: 'srv-2', sessionName: 'deck_cd_brain', addedAt: 2 },
      { serverId: 'srv-3', sessionName: 'deck_ops_brain', addedAt: 3 },
    ];
    const id1 = encodeWorkspaceAggregateTabId('srv-1', 'deck_cd_brain');
    const id2 = encodeWorkspaceAggregateTabId('srv-2', 'deck_cd_brain');
    const id3 = encodeWorkspaceAggregateTabId('srv-3', 'deck_ops_brain');
    expect(id1).not.toBe(id2);
    expect(decodeWorkspaceAggregateTabId(id1)).toEqual({ serverId: 'srv-1', sessionName: 'deck_cd_brain' });

    const movedForward = reorderWorkspaceAggregateItems(
      items,
      decodeWorkspaceAggregateTabId(id1)!,
      decodeWorkspaceAggregateTabId(id3)!,
      true,
    );
    expect(movedForward.map((it) => `${it.serverId}:${it.sessionName}`)).toEqual([
      'srv-2:deck_cd_brain',
      'srv-3:deck_ops_brain',
      'srv-1:deck_cd_brain',
    ]);

    const movedBack = reorderWorkspaceAggregateItems(
      movedForward,
      decodeWorkspaceAggregateTabId(id1)!,
      decodeWorkspaceAggregateTabId(id2)!,
      false,
    );
    expect(movedBack.map((it) => `${it.serverId}:${it.sessionName}`)).toEqual([
      'srv-1:deck_cd_brain',
      'srv-2:deck_cd_brain',
      'srv-3:deck_ops_brain',
    ]);
  });

  it('resolves live active sessions, cross-server brains, and degrades gracefully for offline/deleted servers or stopped sessions', () => {
    const servers: UnifiedServerItem[] = [
      makeServer({ id: 'srv-1', name: 'k1-srv', online: true }),
      makeServer({ id: 'srv-2', name: 'mini', online: false, status: 'offline', lastHeartbeatAt: null }),
    ];
    const brains: GlobalTaskBrainSummary[] = [
      {
        serverId: 'srv-2',
        serverName: 'mini',
        serverOnline: false,
        sessionName: 'deck_cd_brain',
        projectName: 'imcodes',
        label: 'Mini Brain',
        state: 'idle',
        agentType: 'codex-sdk',
      },
    ];
    const activeSessions: SessionInfo[] = [
      {
        name: 'deck_cd_brain',
        project: 'imcodes',
        role: 'brain',
        agentType: 'claude-code',
        state: 'running',
        label: 'Primary Brain',
      },
    ];
    const resolved = resolveWorkspaceAggregateTabs({
      items: [
        { serverId: 'srv-1', sessionName: 'deck_cd_brain', addedAt: 1 },
        { serverId: 'srv-2', sessionName: 'deck_cd_brain', addedAt: 2 },
        { serverId: 'srv-1', sessionName: 'deck_gone_brain', label: 'Gone', addedAt: 3 },
        { serverId: 'srv-deleted', sessionName: 'deck_old_brain', serverName: 'old-box', label: 'Old', addedAt: 4 },
      ],
      servers,
      serversLoaded: true,
      brains,
      activeServerId: 'srv-1',
      activeServerSessions: activeSessions,
      activeServerSessionsLoaded: true,
    });

    expect(resolved[0]).toMatchObject({
      serverId: 'srv-1',
      serverName: 'k1-srv',
      serverOnline: true,
      serverMissing: false,
      sessionMissing: false,
      displayLabel: 'Primary Brain',
      state: 'running',
    });
    expect(resolved[1]).toMatchObject({
      serverId: 'srv-2',
      serverName: 'mini',
      serverOnline: false,
      serverMissing: false,
      sessionMissing: false,
      displayLabel: 'Mini Brain',
      state: 'stopped',
    });
    expect(resolved[2]).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'deck_gone_brain',
      serverMissing: false,
      sessionMissing: true,
      state: 'stopped',
    });
    expect(resolved[3]).toMatchObject({
      serverId: 'srv-deleted',
      serverName: 'old-box',
      serverOnline: false,
      serverMissing: true,
      sessionMissing: true,
      state: 'stopped',
    });
  });

  it('isolates persisted aggregate active state per account scope', () => {
    writeWorkspaceAggregateViewActive('user-a', true);
    expect(readWorkspaceAggregateViewActive('user-a')).toBe(true);
    expect(readWorkspaceAggregateViewActive('user-b')).toBe(false);
    writeWorkspaceAggregateViewActive('user-a', false);
    expect(readWorkspaceAggregateViewActive('user-a')).toBe(false);
  });

  it('prefers live globalTaskModeStore brain state over stale REST cache on non-active servers and degrades offline/stopped', () => {
    const servers: UnifiedServerItem[] = [
      makeServer({ id: 'srv-1', name: 'k1-srv', online: true }),
      makeServer({ id: 'srv-2', name: 'mini', online: true }),
      makeServer({ id: 'srv-3', name: 'down', status: 'offline', online: false, lastHeartbeatAt: null }),
    ];
    const cached = new Map<string, SessionInfo[]>([
      ['srv-2', [{ name: 'deck_mini_brain', project: 'mini', role: 'brain', agentType: 'codex-sdk', state: 'idle', label: 'Cached Mini' }]],
      ['srv-3', [{ name: 'deck_down_brain', project: 'down', role: 'brain', agentType: 'claude-code', state: 'running', label: 'Stale Down' }]],
    ]);
    const brains: GlobalTaskBrainSummary[] = [
      { serverId: 'srv-2', serverName: 'mini', serverOnline: true, sessionName: 'deck_mini_brain', projectName: 'mini', label: 'Live Mini', state: 'running', agentType: 'codex-sdk' },
      { serverId: 'srv-3', serverName: 'down', serverOnline: false, sessionName: 'deck_down_brain', projectName: 'down', label: 'Down', state: 'running', agentType: 'claude-code' },
    ];
    const resolved = resolveWorkspaceAggregateTabs({
      items: [
        { serverId: 'srv-2', sessionName: 'deck_mini_brain', addedAt: 1 },
        { serverId: 'srv-3', sessionName: 'deck_down_brain', addedAt: 2 },
      ],
      servers,
      serversLoaded: true,
      brains,
      activeServerId: 'srv-1',
      activeServerSessions: [],
      activeServerSessionsLoaded: true,
      cachedServerSessions: cached,
    });
    // Live brain 'running' overrides stale REST 'idle'
    expect(resolved[0]).toMatchObject({ serverId: 'srv-2', state: 'running', displayLabel: 'Live Mini' });
    // Offline server degrades 'running' to 'stopped'
    expect(resolved[1]).toMatchObject({ serverId: 'srv-3', serverOnline: false, state: 'stopped' });
  });

  it('resolves independent grants on the same shared server without cross-grant leakage and flags revoked grants', () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      makeServer({
        id: 'srv-shared',
        name: 'Partner Box',
        isSharedIn: true,
        status: 'active',
        online: true,
        lastHeartbeatAt: now,
      }),
    ];
    const sharedEntries = [
      {
        id: 'entry-a',
        role: 'participant' as const,
        status: 'active' as const,
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main' as const, sessionName: 'deck_a_brain' },
        targetLabel: 'Session A',
      },
      {
        id: 'entry-b',
        role: 'participant' as const,
        status: 'revoked' as const,
        serverId: 'srv-shared',
        serverName: 'Partner Box',
        target: { kind: 'main' as const, sessionName: 'deck_b_brain' },
        targetLabel: 'Session B',
      },
    ];
    const resolved = resolveWorkspaceAggregateTabs({
      items: [
        { serverId: 'srv-shared', sessionName: 'deck_a_brain', addedAt: 1 },
        { serverId: 'srv-shared', sessionName: 'deck_b_brain', addedAt: 2 },
      ],
      servers,
      serversLoaded: true,
      brains: [],
      activeServerId: 'srv-other',
      activeServerSessions: [],
      activeServerSessionsLoaded: true,
      sharedEntries,
      sharedEntriesLoaded: true,
    });
    expect(resolved[0]).toMatchObject({ sessionName: 'deck_a_brain', sessionMissing: false, displayLabel: 'Session A' });
    expect(resolved[1]).toMatchObject({ sessionName: 'deck_b_brain', sessionMissing: true, state: 'stopped' });
  });

  it('excludes org_oversight brains and does not bypass serverMissing when server is absent from servers', () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      makeServer({ id: 'srv-own', name: 'Own Box', online: true, lastHeartbeatAt: now }),
      makeServer({ id: 'srv-single', name: 'Single Share Box', isSharedIn: true, status: 'active', online: true, lastHeartbeatAt: now }),
    ];
    const sharedEntries = [
      {
        id: 'e-single',
        role: 'participant' as const,
        status: 'active' as const,
        serverId: 'srv-single',
        serverName: 'Single Share Box',
        target: { kind: 'main' as const, sessionName: 'deck_allowed_brain' },
        targetLabel: 'Allowed Main',
      },
    ];
    const brains: GlobalTaskBrainSummary[] = [
      { serverId: 'srv-own', serverName: 'Own Box', serverOnline: true, sessionName: 'deck_own_brain', projectName: 'own', label: 'Own Main', state: 'running', agentType: 'claude-code', accessScope: 'owner' },
      { serverId: 'srv-single', serverName: 'Single Share Box', serverOnline: true, sessionName: 'deck_allowed_brain', projectName: 'allowed', label: 'Allowed Live', state: 'running', agentType: 'codex-sdk', accessScope: 'session_share' },
      { serverId: 'srv-single', serverName: 'Single Share Box', serverOnline: true, sessionName: 'deck_oversight_sibling_brain', projectName: 'sib', label: 'Oversight Sibling', state: 'running', agentType: 'codex-sdk', accessScope: 'org_oversight' },
      { serverId: 'srv-org-only', serverName: 'Org Other User', serverOnline: true, sessionName: 'deck_other_user_brain', projectName: 'other', label: 'Other User', state: 'running', agentType: 'claude-code', accessScope: 'org_oversight' },
    ];
    const resolved = resolveWorkspaceAggregateTabs({
      items: [
        { serverId: 'srv-own', sessionName: 'deck_own_brain', addedAt: 1 },
        { serverId: 'srv-single', sessionName: 'deck_allowed_brain', addedAt: 2 },
        { serverId: 'srv-single', sessionName: 'deck_oversight_sibling_brain', addedAt: 3 },
        { serverId: 'srv-org-only', sessionName: 'deck_other_user_brain', addedAt: 4 },
        { serverId: 'srv-own', sessionName: 'deck_cdn-m_w131', addedAt: 5 },
      ],
      servers,
      serversLoaded: true,
      brains,
      activeServerId: 'srv-own',
      activeServerSessions: [],
      sharedEntries,
      sharedEntriesLoaded: true,
    });

    // Worker item deck_cdn-m_w131 is dropped completely
    expect(resolved).toHaveLength(4);
    expect(resolved[0]).toMatchObject({ serverId: 'srv-own', serverMissing: false, state: 'running' });
    expect(resolved[1]).toMatchObject({ serverId: 'srv-single', sessionName: 'deck_allowed_brain', sessionMissing: false, displayLabel: 'Allowed Live', state: 'running' });
    // Unshared sibling on single-session shared server is denied (org_oversight stripped, grant missing)
    expect(resolved[2]).toMatchObject({ serverId: 'srv-single', sessionName: 'deck_oversight_sibling_brain', sessionMissing: true, state: 'stopped' });
    // Org-oversight server absent from servers is strictly serverMissing (no brain bypass!)
    expect(resolved[3]).toMatchObject({
      serverId: 'srv-org-only',
      serverMissing: true,
      serverOnline: false,
      sessionMissing: true,
      state: 'stopped',
      displayLabel: 'deck_other_user_brain',
    });
  });

  it('rejects subsession-only shares and strips cached/live metadata when grant is revoked or absent', () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      makeServer({
        id: 'srv-sub-only',
        name: 'Subsession Share Box',
        isSharedIn: true,
        status: 'active',
        online: true,
        lastHeartbeatAt: now,
      }),
    ];
    const subOnlyEntries = [
      {
        id: 'entry-sub',
        role: 'participant' as const,
        status: 'active' as const,
        serverId: 'srv-sub-only',
        serverName: 'Subsession Share Box',
        target: { kind: 'subsession' as const, subSessionId: 'sub-1' },
        parentSessionName: 'deck_a_brain',
        targetLabel: 'Only child',
      },
      {
        id: 'entry-revoked-main',
        role: 'participant' as const,
        status: 'revoked' as const,
        serverId: 'srv-sub-only',
        serverName: 'Subsession Share Box',
        target: { kind: 'main' as const, sessionName: 'deck_a_brain' },
        targetLabel: 'Revoked Main',
      },
    ];

    expect(
      resolveSharedEntryForWorkspaceSession(subOnlyEntries, 'srv-sub-only', 'deck_a_brain'),
    ).toBeNull();

    const cached = new Map<string, SessionInfo[]>([
      ['srv-sub-only', [
        {
          name: 'deck_a_brain',
          project: 'private-proj',
          role: 'brain',
          agentType: 'claude-code',
          runtimeType: 'transport',
          state: 'running',
          label: 'Cached private main',
        },
      ]],
    ]);
    const activeSessions: SessionInfo[] = [
      {
        name: 'deck_a_brain',
        project: 'private-proj',
        role: 'brain',
        agentType: 'claude-code',
        runtimeType: 'transport',
        state: 'running',
        label: 'Live private main',
      },
    ];
    const brains: GlobalTaskBrainSummary[] = [
      {
        serverId: 'srv-sub-only',
        serverName: 'Subsession Share Box',
        serverOnline: true,
        sessionName: 'deck_a_brain',
        projectName: 'private-proj',
        label: 'Brain private main',
        state: 'running',
        agentType: 'claude-code',
        accessScope: 'session_share',
      },
    ];

    // Non-active server with subsession-only + cached private main
    const resolvedCached = resolveWorkspaceAggregateTabs({
      items: [{ serverId: 'srv-sub-only', sessionName: 'deck_a_brain', addedAt: 1 }],
      servers,
      serversLoaded: true,
      brains,
      activeServerId: 'srv-other',
      activeServerSessions: [],
      cachedServerSessions: cached,
      sharedEntries: subOnlyEntries,
      sharedEntriesLoaded: true,
    });
    expect(resolvedCached[0]).toMatchObject({
      serverId: 'srv-sub-only',
      sessionName: 'deck_a_brain',
      sessionMissing: true,
      state: 'stopped',
      displayLabel: 'deck_a_brain',
    });
    expect(resolvedCached[0]?.displayLabel).not.toBe('Only child');
    expect(resolvedCached[0]?.displayLabel).not.toBe('Cached private main');
    expect(resolvedCached[0]?.liveSession).toBeUndefined();
    expect(resolvedCached[0]?.runtimeType).toBeUndefined();

    // Active server with cleared grants must also hide cached/live metadata
    const resolvedCleared = resolveWorkspaceAggregateTabs({
      items: [{ serverId: 'srv-sub-only', sessionName: 'deck_a_brain', addedAt: 1 }],
      servers,
      serversLoaded: true,
      brains,
      activeServerId: 'srv-sub-only',
      activeServerSessions: activeSessions,
      activeServerSessionsLoaded: true,
      cachedServerSessions: cached,
      sharedEntries: [],
      sharedEntriesLoaded: true,
    });
    expect(resolvedCleared[0]).toMatchObject({
      sessionMissing: true,
      state: 'stopped',
      displayLabel: 'deck_a_brain',
    });
    expect(resolvedCleared[0]?.liveSession).toBeUndefined();
    expect(resolvedCleared[0]?.runtimeType).toBeUndefined();
  });

  it('requires server_share scope for brains on whole-server shared servers and rejects owner/org_oversight', () => {
    const now = Date.now();
    const sharedWholeServer = makeServer({
      id: 'srv-whole',
      name: 'Whole Share Box',
      isSharedIn: true,
      status: 'active',
      online: true,
      lastHeartbeatAt: now,
    });
    const sharedEntries = [
      {
        id: 'e-whole',
        role: 'participant' as const,
        status: 'active' as const,
        serverId: 'srv-whole',
        serverName: 'Whole Share Box',
        target: { kind: 'server' as const, serverId: 'srv-whole' },
      },
    ];
    const ownerScopedBrain: GlobalTaskBrainSummary = {
      serverId: 'srv-whole',
      serverName: 'Whole Share Box',
      serverOnline: true,
      sessionName: 'deck_spoofed_brain',
      projectName: 'spoofed',
      label: 'Spoofed Owner Brain',
      state: 'running',
      agentType: 'claude-code',
      accessScope: 'owner',
    };
    const orgScopedBrain: GlobalTaskBrainSummary = {
      serverId: 'srv-whole',
      serverName: 'Whole Share Box',
      serverOnline: true,
      sessionName: 'deck_org_brain',
      projectName: 'org',
      label: 'Org Oversight Brain',
      state: 'running',
      agentType: 'codex-sdk',
      accessScope: 'org_oversight',
    };
    const serverShareBrain: GlobalTaskBrainSummary = {
      serverId: 'srv-whole',
      serverName: 'Whole Share Box',
      serverOnline: true,
      sessionName: 'deck_real_shared_brain',
      projectName: 'shared',
      label: 'Real Server Share Brain',
      state: 'running',
      agentType: 'codex-sdk',
      accessScope: 'server_share',
    };

    expect(isAuthorizedWorkspaceBrain(ownerScopedBrain, sharedWholeServer, { hasWholeServerGrant: true })).toBe(false);
    expect(isAuthorizedWorkspaceBrain(orgScopedBrain, sharedWholeServer, { hasWholeServerGrant: true })).toBe(false);
    expect(isAuthorizedWorkspaceBrain(serverShareBrain, sharedWholeServer, { hasWholeServerGrant: true })).toBe(true);

    const resolved = resolveWorkspaceAggregateTabs({
      items: [
        { serverId: 'srv-whole', sessionName: 'deck_spoofed_brain', addedAt: 1 },
        { serverId: 'srv-whole', sessionName: 'deck_org_brain', addedAt: 2 },
        { serverId: 'srv-whole', sessionName: 'deck_real_shared_brain', addedAt: 3 },
      ],
      servers: [sharedWholeServer],
      serversLoaded: true,
      brains: [ownerScopedBrain, orgScopedBrain, serverShareBrain],
      activeServerId: 'srv-other',
      activeServerSessions: [],
      sharedEntries,
      sharedEntriesLoaded: true,
    });

    // Owner and org_oversight brains are ignored -> fallback to placeholder label/unknown state
    expect(resolved[0]).toMatchObject({
      sessionName: 'deck_spoofed_brain',
      displayLabel: 'deck_spoofed_brain',
      state: 'unknown',
    });
    expect(resolved[1]).toMatchObject({
      sessionName: 'deck_org_brain',
      displayLabel: 'deck_org_brain',
      state: 'unknown',
    });
    // Genuine server_share brain resolves live label & state
    expect(resolved[2]).toMatchObject({
      sessionName: 'deck_real_shared_brain',
      displayLabel: 'Real Server Share Brain',
      state: 'running',
    });
  });

  it('resolves direct pinned main sessions and child sub-sessions whose parentSession is pinned while rejecting unlisted or unlinked targets', () => {
    const items = [
      { serverId: 'srv-1', sessionName: 'deck_alpha_brain', addedAt: 1 },
      { serverId: 'srv-2', sessionName: 'deck_beta_brain', addedAt: 2 },
    ];
    const subSessions = [
      { id: 'w1', sessionName: 'deck_sub_w1', parentSession: 'deck_alpha_brain' },
      { id: 'w2', sessionName: 'deck_sub_w2', parentSession: 'deck_unlisted_brain' },
      { id: 'orphan', sessionName: 'deck_sub_orphan', parentSession: null },
    ];

    expect(resolveWorkspaceAggregateTargetForSession(items, 'srv-1', 'deck_alpha_brain', subSessions)).toEqual({
      serverId: 'srv-1',
      mainSessionName: 'deck_alpha_brain',
      subSessionName: null,
    });
    expect(resolveWorkspaceAggregateTargetForSession(items, 'srv-1', 'deck_sub_w1', subSessions)).toEqual({
      serverId: 'srv-1',
      mainSessionName: 'deck_alpha_brain',
      subSessionName: 'deck_sub_w1',
    });
    expect(resolveWorkspaceAggregateTargetForSession(items, 'srv-1', 'w1', subSessions)).toEqual({
      serverId: 'srv-1',
      mainSessionName: 'deck_alpha_brain',
      subSessionName: 'deck_sub_w1',
    });

    // Wrong server, unlisted parent, orphan sub, empty items, or ineligible sub in items all return null.
    expect(resolveWorkspaceAggregateTargetForSession(items, 'srv-2', 'deck_alpha_brain', subSessions)).toBeNull();
    expect(resolveWorkspaceAggregateTargetForSession(items, 'srv-1', 'deck_sub_w2', subSessions)).toBeNull();
    expect(resolveWorkspaceAggregateTargetForSession(items, 'srv-1', 'deck_sub_orphan', subSessions)).toBeNull();
    expect(resolveWorkspaceAggregateTargetForSession(items, 'srv-1', 'deck_sub_w1', undefined)).toBeNull();
    expect(resolveWorkspaceAggregateTargetForSession([], 'srv-1', 'deck_alpha_brain', subSessions)).toBeNull();
    expect(resolveWorkspaceAggregateTargetForSession(
      [{ serverId: 'srv-1', sessionName: 'deck_sub_w1', addedAt: 1 }],
      'srv-1',
      'deck_sub_w1',
      subSessions,
    )).toBeNull();
  });

  it('formats aggregate server badges preserving <= 8 chars and middle-truncating longer names with >= 6 real codepoints', () => {
    expect(formatWorkspaceAggregateServerBadge('')).toBe('');
    expect(formatWorkspaceAggregateServerBadge('   ')).toBe('');
    expect(formatWorkspaceAggregateServerBadge('mini')).toBe('mini');
    expect(formatWorkspaceAggregateServerBadge('k1-srv')).toBe('k1-srv');
    expect(formatWorkspaceAggregateServerBadge('Alpha')).toBe('Alpha');
    expect(formatWorkspaceAggregateServerBadge('Server 2')).toBe('Server 2');
    expect(formatWorkspaceAggregateServerBadge('100管理机')).toBe('100管理机');
    expect(formatWorkspaceAggregateServerBadge('🚀srv1')).toBe('🚀srv1');

    expect(formatWorkspaceAggregateServerBadge('prod-east-cluster-01')).toBe('prod..01');
    expect(formatWorkspaceAggregateServerBadge('  prod-east-cluster-01  ')).toBe('prod..01');
    expect(formatWorkspaceAggregateServerBadge('生产环境核心管理主机')).toBe('生产环境..主机');
    const bmpEmojiShort = formatWorkspaceAggregateServerBadge('⚡⚡⚡⚡⚡A');
    expect(bmpEmojiShort).toBe('⚡⚡⚡⚡⚡A');
    const bmpEmojiLong = formatWorkspaceAggregateServerBadge('⚡⚡⚡⚡-host-⚡⚡');
    expect(bmpEmojiLong).toBe('⚡⚡⚡⚡..⚡⚡');
    const emojiTruncated = formatWorkspaceAggregateServerBadge('🚀alpha-beta-01');
    expect(emojiTruncated).toBe('🚀alp..01');
    expect(Array.from(emojiTruncated.replace('..', '')).length).toBeGreaterThanOrEqual(6);
  });

  it('prefers live brain state over active-server placeholder unknown while loading and syncs non-active idle states over stale cached running', () => {
    const items = [
      { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', project: 'alpha', agentType: 'claude-code', addedAt: 1 },
      { serverId: 'srv-2', sessionName: 'deck_beta_brain', serverName: 'mini', label: 'Beta', project: 'beta', agentType: 'codex-sdk', addedAt: 2 },
    ];
    const servers = [
      makeServer({ id: 'srv-1', name: 'k1-srv', online: true }),
      makeServer({ id: 'srv-2', name: 'mini', online: true }),
    ];
    const cachedSessions = new Map<string, readonly SessionInfo[]>([
      ['srv-2', [{
        name: 'deck_beta_brain',
        project: 'beta',
        role: 'brain' as const,
        agentType: 'codex-sdk',
        state: 'running' as const,
        label: 'Beta',
      }]],
    ]);
    const placeholderAlpha: SessionInfo = {
      name: 'deck_alpha_brain',
      project: 'alpha',
      role: 'brain',
      agentType: 'claude-code',
      state: 'unknown',
      label: 'Alpha',
    };
    const brains: GlobalTaskBrainSummary[] = [
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        sessionName: 'deck_alpha_brain',
        projectName: 'alpha',
        label: 'Alpha',
        state: 'idle',
        agentType: 'claude-code',
      },
      {
        serverId: 'srv-2',
        serverName: 'mini',
        serverOnline: true,
        sessionName: 'deck_beta_brain',
        projectName: 'beta',
        label: 'Beta',
        state: 'idle',
        agentType: 'codex-sdk',
      },
    ];

    // While active server sessions have not loaded yet, active placeholder 'unknown' uses brain state ('idle'),
    // and non-active tab uses authoritative brain state ('idle') over stale cached 'running'.
    const loadingTabs = resolveWorkspaceAggregateTabs({
      items,
      servers,
      brains,
      activeServerId: 'srv-1',
      activeServerSessions: [placeholderAlpha],
      activeServerSessionsLoaded: false,
      cachedServerSessions: cachedSessions,
    });
    expect(loadingTabs.map((t) => [t.sessionName, t.state])).toEqual([
      ['deck_alpha_brain', 'idle'],
      ['deck_beta_brain', 'idle'],
    ]);

    // Once active server sessions load, live state takes precedence on the active tab
    const loadedTabs = resolveWorkspaceAggregateTabs({
      items,
      servers,
      brains,
      activeServerId: 'srv-1',
      activeServerSessions: [{ ...placeholderAlpha, state: 'running' }],
      activeServerSessionsLoaded: true,
      cachedServerSessions: cachedSessions,
    });
    expect(loadedTabs.map((t) => [t.sessionName, t.state])).toEqual([
      ['deck_alpha_brain', 'running'],
      ['deck_beta_brain', 'idle'],
    ]);
  });

  it('assigns deterministic, order-independent, and collision-free per-server accent colors up to palette capacity', () => {
    const paletteSize = WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE.length;
    expect(paletteSize).toBe(8);

    // High-clarity chromatic palette must exclude gray/washed-out slots, garish primaries, and duplicate reddish-pinks
    const ids = WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE.map((c) => c.id);
    const rgbs = WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE.map((c) => c.rgb);
    expect(new Set(ids).size).toBe(8);
    expect(new Set(rgbs).size).toBe(8);
    for (const excluded of ['fuchsia', 'rose', 'pink', 'lime', 'emerald', 'red', 'green', 'titanium', 'sage']) {
      expect(ids).not.toContain(excluded);
    }

    // Real 3-server cluster hashes must resolve to sharply distinct warm/cool hues
    const clusterColors = resolveWorkspaceAggregateServerColors([
      '6f380811d06730a7d21cba1c876185ac',
      'adef966cde7ce9f2b2f6c199fe10453b',
      '5a2e4b8b9b8d41f5670c3d9122464e1a',
    ]);
    expect(clusterColors.get('6f380811d06730a7d21cba1c876185ac')?.id).toBe('cobalt');
    expect(clusterColors.get('adef966cde7ce9f2b2f6c199fe10453b')?.id).toBe('amber');
    expect(clusterColors.get('5a2e4b8b9b8d41f5670c3d9122464e1a')?.id).toBe('coral');

    // Slot-4 colliding sequence must step cerulean -> amethyst -> teal -> coral (no consecutive blue-greens)
    const slot4Colliding = ['srv-1', 'srv-10', 'srv-18', 'srv-9'] as const;
    expect(slot4Colliding.map((id) => hashWorkspaceServerId(id) % paletteSize)).toEqual([4, 4, 4, 4]);
    const resolvedSlot4 = resolveWorkspaceAggregateServerColors(slot4Colliding);
    expect(slot4Colliding.map((id) => resolvedSlot4.get(id)?.id)).toEqual([
      'cerulean',
      'amethyst',
      'teal',
      'coral',
    ]);

    // Every adjacent step around the +5 mod 8 ring (including wrap-around) must differ by >= 73deg rounded hue
    const hueDeg = (rgbStr: string): number => {
      const [r, g, b] = rgbStr.split(',').map((s) => Number(s.trim()) / 255);
      const max = Math.max(r!, g!, b!);
      const min = Math.min(r!, g!, b!);
      const d = max - min;
      let h = 0;
      if (d !== 0) {
        if (max === r) h = ((g! - b!) / d) % 6;
        else if (max === g) h = (b! - r!) / d + 2;
        else h = (r! - g!) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
      }
      return Math.round(h);
    };
    const ringHues = Array.from({ length: paletteSize }, (_, k) =>
      hueDeg(WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE[(k * 5) % paletteSize]!.rgb),
    );
    for (let i = 0; i < paletteSize; i += 1) {
      const a = ringHues[i]!;
      const b = ringHues[(i + 1) % paletteSize]!;
      const diff = Math.abs(a - b);
      const circularGap = Math.min(diff, 360 - diff);
      expect(circularGap, `+5 ring step ${i}->${(i + 1) % paletteSize} hue gap ${circularGap}deg`).toBeGreaterThanOrEqual(73);
    }

    // Same serverId hashes consistently across repeated calls
    expect(hashWorkspaceServerId('srv-alpha')).toBe(hashWorkspaceServerId(' srv-alpha '));

    // Confirm real hash-colliding IDs share the same modulo-8 slot before collision resolution
    const collidingIds = ['srv-alpha', 'srv-4', 'srv-15', 'srv-24'] as const;
    const preferredSlots = collidingIds.map((id) => hashWorkspaceServerId(id) % paletteSize);
    expect(new Set(preferredSlots).size).toBe(1);

    const resolvedColliding = resolveWorkspaceAggregateServerColors(collidingIds);
    expect(resolvedColliding.size).toBe(4);
    expect(new Set(Array.from(resolvedColliding.values()).map((c) => c.id)).size).toBe(4);
    expect(new Set(Array.from(resolvedColliding.values()).map((c) => c.rgb)).size).toBe(4);

    // Order-independence across tab drag/reorder and duplicate tabs for the same server
    const orderA = resolveWorkspaceAggregateServerColors([
      'srv-alpha',
      'srv-4',
      'srv-alpha',
      'srv-15',
      'srv-beta',
      'srv-4',
    ]);
    const orderB = resolveWorkspaceAggregateServerColors([
      'srv-beta',
      'srv-15',
      'srv-4',
      'srv-alpha',
    ]);
    expect(Array.from(orderA.entries())).toEqual(Array.from(orderB.entries()));

    // Edge & scale boundaries: empty/blank -> empty map; 8 servers -> 8 distinct colors; 12/20 servers -> all defined
    expect(resolveWorkspaceAggregateServerColors(['', '   ']).size).toBe(0);
    const eight = Array.from({ length: 8 }, (_, idx) => `server-${idx + 1}`);
    const resolvedEight = resolveWorkspaceAggregateServerColors(eight);
    expect(resolvedEight.size).toBe(8);
    expect(new Set(Array.from(resolvedEight.values()).map((c) => c.id)).size).toBe(8);

    const twelve = Array.from({ length: 12 }, (_, idx) => `server-${idx + 1}`);
    const resolvedTwelve = resolveWorkspaceAggregateServerColors(twelve);
    expect(resolvedTwelve.size).toBe(12);

    const twenty = Array.from({ length: 20 }, (_, idx) => `server-${idx + 1}`);
    const resolvedTwenty = resolveWorkspaceAggregateServerColors(twenty);
    expect(resolvedTwenty.size).toBe(20);
    for (const id of twenty) {
      const color = resolvedTwenty.get(id);
      expect(color).toBeDefined();
      expect(color?.rgb).toMatch(/^\d+,\s*\d+,\s*\d+$/);
    }
  });
});

describe('resolveWorkspaceAggregateNavigationTarget', () => {
  const items: WorkspaceAggregateItem[] = [
    { serverId: 'srv-1', sessionName: 'deck_alpha_brain', addedAt: 1 },
    { serverId: 'srv-2', sessionName: 'deck_beta_brain', addedAt: 2 },
  ];

  const subSessions = [
    { id: 's1', sessionName: 'deck_sub_alpha1', parentSession: 'deck_alpha_brain' },
    { id: 's2', sessionName: 'deck_sub_beta1', parentSession: 'deck_beta_brain' },
    { id: 's_unparented', sessionName: 'deck_sub_legacy', parentSession: null },
    { id: 's_other_main', sessionName: 'deck_sub_other', parentSession: 'deck_alpha_other' },
  ];

  it('resolves pinned main sessions and parented sub-sessions across servers', () => {
    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
      subSessions,
      inAggregateView: true,
      preferWorkspaceAggregate: true,
    })).toEqual({
      serverId: 'srv-1',
      mainSessionName: 'deck_alpha_brain',
      subSessionName: null,
    });

    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-2',
      sessionName: 'deck_sub_beta1',
      subSessions,
      inAggregateView: true,
      preferWorkspaceAggregate: true,
    })).toEqual({
      serverId: 'srv-2',
      mainSessionName: 'deck_beta_brain',
      subSessionName: 'deck_sub_beta1',
    });
  });

  it('keeps unparented sub-sessions on the active pinned main session while in aggregate view', () => {
    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_legacy',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: true,
    })).toEqual({
      serverId: 'srv-1',
      mainSessionName: 'deck_alpha_brain',
      subSessionName: 'deck_sub_legacy',
    });

    // Does not fabricate a cross-tab attachment when activeMainSessionName is not pinned on that server
    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_legacy',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_beta_brain',
      preferWorkspaceAggregate: true,
    })).toBeNull();
  });

  it('returns null when unparented fallback is disabled, explicitly unpinned parent, unpinned main, or opted out', () => {
    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_legacy',
      subSessions,
      inAggregateView: false,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: true,
    })).toBeNull();

    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_other',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: true,
    })).toBeNull();

    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_alpha_other',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: true,
    })).toBeNull();

    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_alpha1',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: false,
    })).toBeNull();
  });

  it('persists, isolates by user scope, validates, and clears last active Workspace aggregate target', () => {
    expect(readWorkspaceAggregateLastTarget('user-a')).toBeNull();

    writeWorkspaceAggregateLastTarget('user-a', { serverId: 'srv-2', sessionName: 'deck_beta_brain' });
    writeWorkspaceAggregateLastTarget('user-b', { serverId: 'srv-9', sessionName: 'deck_omega_brain' });

    expect(readWorkspaceAggregateLastTarget('user-a')).toEqual({
      serverId: 'srv-2',
      sessionName: 'deck_beta_brain',
    });
    expect(readWorkspaceAggregateLastTarget('user-b')).toEqual({
      serverId: 'srv-9',
      sessionName: 'deck_omega_brain',
    });

    // Rejects invalid / sub-session names and malformed JSON without throwing
    writeWorkspaceAggregateLastTarget('user-a', { serverId: 'srv-2', sessionName: 'deck_sub_child1' });
    expect(readWorkspaceAggregateLastTarget('user-a')).toEqual({
      serverId: 'srv-2',
      sessionName: 'deck_beta_brain',
    });
    localStorage.setItem(`${WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX}user-bad`, '{not-json');
    expect(readWorkspaceAggregateLastTarget('user-bad')).toBeNull();

    clearWorkspaceAggregateLastTarget('user-a');
    expect(readWorkspaceAggregateLastTarget('user-a')).toBeNull();
    expect(readWorkspaceAggregateLastTarget('user-b')).toEqual({
      serverId: 'srv-9',
      sessionName: 'deck_omega_brain',
    });
  });

  it('holds missing/shared saved targets during initial shared discovery or bounded retry, but releases on block/failure/settled discovery', () => {
    const [tab] = resolveWorkspaceAggregateTabs({
      items: [{ serverId: 'srv-shared', sessionName: 'deck_shared_b', serverName: 'Partner', addedAt: 1 }],
      servers: [],
      brains: [],
      sharedEntries: [],
      sharedEntriesLoaded: true,
      serversLoaded: true,
      activeServerId: null,
      activeServerSessions: [],
      activeServerSessionsLoaded: false,
    });
    expect(tab?.serverMissing).toBe(true);

    // 1. Initial discovery not yet loaded
    expect(shouldHoldWorkspaceAggregateTargetForDiscovery({
      tab,
      sharedEntriesLoaded: false,
      sharedDiscoveryRetryPending: false,
      isKnownSharedServer: false,
    })).toBe(true);

    // 2. First /api/shares failed -> sharedEntriesLoaded=true, retry scheduled -> STILL HOLD
    expect(shouldHoldWorkspaceAggregateTargetForDiscovery({
      tab,
      sharedEntriesLoaded: true,
      sharedDiscoveryRetryPending: true,
      isKnownSharedServer: false,
    })).toBe(true);

    // 3. All retries exhausted -> release so fallback can proceed
    expect(shouldHoldWorkspaceAggregateTargetForDiscovery({
      tab,
      sharedEntriesLoaded: true,
      sharedDiscoveryRetryPending: false,
      isKnownSharedServer: false,
    })).toBe(false);

    // 4. Explicit block or failure (403/denied) releases immediately even if retryPending is true
    expect(shouldHoldWorkspaceAggregateTargetForDiscovery({
      tab,
      sharedEntriesLoaded: true,
      sharedDiscoveryRetryPending: true,
      isKnownSharedServer: true,
      blockedTargetKeys: new Set([workspaceAggregateItemKey('srv-shared', 'deck_shared_b')]),
    })).toBe(false);
    expect(shouldHoldWorkspaceAggregateTargetForDiscovery({
      tab,
      sharedEntriesLoaded: true,
      sharedDiscoveryRetryPending: true,
      isKnownSharedServer: true,
      failedTarget: { serverId: 'srv-shared', sessionName: 'deck_shared_b' },
    })).toBe(false);
  });

  it('supports multi-relay composite keys, tab IDs, backwards compatibility, and externalRelayUnsupported on plain web', () => {
    const primaryRelay = 'https://relay-primary.example';
    const extRelay = 'https://relay-b.example';

    // Primary format stays byte-for-byte identical
    expect(workspaceAggregateItemKey('srv-1', 'deck_cd_brain')).toBe('srv-1\0deck_cd_brain');
    expect(workspaceAggregateItemKey('srv-1', 'deck_cd_brain', primaryRelay, primaryRelay)).toBe('srv-1\0deck_cd_brain');
    expect(encodeWorkspaceAggregateTabId('srv-1', 'deck_cd_brain', primaryRelay, primaryRelay)).toBe('srv-1::deck_cd_brain');
    expect(decodeWorkspaceAggregateTabId('srv-1::deck_cd_brain')).toEqual({ serverId: 'srv-1', sessionName: 'deck_cd_brain' });

    // External format never collides with same serverId/sessionName
    const extKey = workspaceAggregateItemKey('srv-1', 'deck_cd_brain', extRelay, primaryRelay);
    expect(extKey).toBe('relay:https://relay-b.example\0srv-1\0deck_cd_brain');
    const extTabId = encodeWorkspaceAggregateTabId('srv-1', 'deck_cd_brain', extRelay, primaryRelay);
    expect(extTabId).toBe(`relay::${encodeURIComponent(extRelay)}::srv-1::deck_cd_brain`);
    expect(decodeWorkspaceAggregateTabId(extTabId)).toEqual({
      relayUrl: extRelay,
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
    });
    expect(decodeWorkspaceAggregateTabId('relay::only-two-parts::x')).toBeNull();

    let items = normalizeWorkspaceAggregateItems([
      { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: primaryRelay, label: 'Primary' },
      { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay, relayLabel: 'Relay B', label: 'External' },
    ], primaryRelay);
    expect(items).toHaveLength(2);
    expect(items[0]?.relayUrl).toBeUndefined();
    expect(items[1]).toMatchObject({ relayUrl: extRelay, relayLabel: 'Relay B' });

    expect(hasWorkspaceAggregateItem(items, 'srv-1', 'deck_cd_brain', undefined, primaryRelay)).toBe(true);
    expect(hasWorkspaceAggregateItem(items, 'srv-1', 'deck_cd_brain', extRelay, primaryRelay)).toBe(true);
    expect(hasWorkspaceAggregateItem(items, 'srv-1', 'deck_cd_brain', 'https://relay-c.example', primaryRelay)).toBe(false);

    // Toggling/removing external item leaves primary intact
    const toggled = toggleWorkspaceAggregateItem(items, {
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      relayUrl: extRelay,
    }, primaryRelay);
    expect(toggled.added).toBe(false);
    expect(toggled.items).toHaveLength(1);
    expect(toggled.items[0]?.label).toBe('Primary');

    // Reordering external + primary items
    items = reorderWorkspaceAggregateItems(
      items,
      { serverId: 'srv-1', sessionName: 'deck_cd_brain', relayUrl: extRelay },
      { serverId: 'srv-1', sessionName: 'deck_cd_brain' },
      false,
      primaryRelay,
    );
    expect(items[0]?.relayUrl).toBe(extRelay);

    // Plain web browser flags external tab gracefully as unsupported
    const primaryServer = makeServer({ id: 'srv-1', name: 'Local Srv' });
    const webTabs = resolveWorkspaceAggregateTabs({
      items,
      servers: [primaryServer],
      brains: [],
      activeServerId: 'srv-1',
      activeServerSessions: [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'claude-code', state: 'running' } as SessionInfo],
      activeServerSessionsLoaded: true,
      primaryRelayUrl: primaryRelay,
      multiRelaySupported: false,
    });
    expect(webTabs[0]).toMatchObject({
      relayUrl: extRelay,
      isExternalRelay: true,
      externalRelayUnsupported: true,
      serverOnline: false,
      serverMissing: true,
      sessionMissing: true,
      state: 'unknown',
    });
    expect(isWorkspaceAggregateTabUnavailableForShare(webTabs[0])).toBe(true);
    expect(shouldHoldWorkspaceAggregateTargetForDiscovery({
      tab: webTabs[0],
      sharedEntriesLoaded: false,
      sharedDiscoveryRetryPending: true,
      isKnownSharedServer: true,
    })).toBe(false);
    expect(webTabs[1]).toMatchObject({
      isExternalRelay: false,
      state: 'running',
    });

    // Supported client resolves external server + cached session without leaking primary activeServerSessions
    const extTabs = resolveWorkspaceAggregateTabs({
      items,
      servers: [primaryServer],
      brains: [],
      activeServerId: 'srv-1',
      activeServerSessions: [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'claude-code', state: 'running' } as SessionInfo],
      activeServerSessionsLoaded: true,
      externalRelayServers: new Map([[extRelay, [makeServer({ id: 'srv-1', name: 'Ext Srv' })]]]),
      externalRelayCachedSessions: new Map([[
        workspaceAggregateExternalServerKey(extRelay, 'srv-1'),
        [{ name: 'deck_cd_brain', project: 'ext-proj', role: 'brain', agentType: 'codex-sdk', state: 'idle' } as SessionInfo],
      ]]),
      primaryRelayUrl: primaryRelay,
      multiRelaySupported: true,
    });
    expect(extTabs[0]).toMatchObject({
      isExternalRelay: true,
      serverName: 'Ext Srv',
      serverOnline: true,
      project: 'ext-proj',
      agentType: 'codex-sdk',
      state: 'idle',
    });
  });

  it('rejects parentless legacy sub-sessions when requirePinnedParent is true while keeping default deck:navigate attachment', () => {
    const items = [
      { serverId: 'srv-1', sessionName: 'deck_alpha_brain', addedAt: 1 },
    ];
    const subSessions = [
      { id: 'orphan1', sessionName: 'deck_sub_orphan1', parentSession: null },
      { id: 'pinned1', sessionName: 'deck_sub_pinned1', parentSession: 'deck_alpha_brain' },
    ];

    // Default behavior preserved (attaches parentless sub-session to active pinned main tab)
    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_orphan1',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: true,
    })).toEqual({
      serverId: 'srv-1',
      mainSessionName: 'deck_alpha_brain',
      subSessionName: 'deck_sub_orphan1',
    });

    // Collab jump with requirePinnedParent: true rejects parentless sub-session
    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_orphan1',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: true,
      requirePinnedParent: true,
    })).toBeNull();

    // Explicit pinned parent still matches under requirePinnedParent: true
    expect(resolveWorkspaceAggregateNavigationTarget({
      items,
      serverId: 'srv-1',
      sessionName: 'deck_sub_pinned1',
      subSessions,
      inAggregateView: true,
      activeMainSessionName: 'deck_alpha_brain',
      preferWorkspaceAggregate: true,
      requirePinnedParent: true,
    })).toEqual({
      serverId: 'srv-1',
      mainSessionName: 'deck_alpha_brain',
      subSessionName: 'deck_sub_pinned1',
    });
  });
});
