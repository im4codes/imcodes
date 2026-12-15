import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, normalizeSharedEntrySummary, openSharedEntry } from '../src/api.js';
import { projectUnifiedServerList } from '../src/unified-server-projection.js';

describe('shared entry normalization and old-peer compatibility', () => {
  it('normalizes valid full-presence shared entry correctly', () => {
    const now = Date.now();
    const normalized = normalizeSharedEntrySummary({
      id: 'share-1',
      serverId: 'srv-1',
      serverName: 'Server One',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
      targetLabel: 'Main Server',
      serverStatus: 'online',
      lastHeartbeatAt: now - 5000,
      statusObservedAt: now - 4000,
    });

    expect(normalized).toEqual({
      id: 'share-1',
      serverId: 'srv-1',
      serverName: 'Server One',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
      targetLabel: 'Main Server',
      serverStatus: 'online',
      lastHeartbeatAt: now - 5000,
      statusObservedAt: now - 4000,
    });
  });

  it('normalizes legacy/old-peer entry with missing presence fields without inventing fake presence', () => {
    const legacy = normalizeSharedEntrySummary({
      id: 'share-legacy',
      serverId: 'srv-legacy',
      serverName: 'Legacy Server',
      role: 'viewer',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-legacy' },
    });

    expect(legacy.serverStatus).toBeNull();
    expect(legacy.lastHeartbeatAt).toBeNull();
    expect(legacy.statusObservedAt).toBeNull();

    // Projected presence for legacy missing heartbeat must classify as 'unknown' (◌), never 'online'
    const projected = projectUnifiedServerList([], [legacy], new Set());
    expect(projected[0].presence).toBe('unknown');
    expect(projected[0].online).toBe(false);
  });

  it('sanitizes invalid, non-finite, negative, or malformed heartbeat values', () => {
    const invalidHeartbeats = [NaN, Infinity, -100, 0, '2026-11-03', null, undefined];
    for (const val of invalidHeartbeats) {
      const normalized = normalizeSharedEntrySummary({
        id: 'share-invalid',
        serverId: 'srv-invalid',
        lastHeartbeatAt: val as any,
      });
      expect(normalized.lastHeartbeatAt).toBeNull();
    }
  });

  it('safely handles missing or invalid target, role, and serverName', () => {
    const minimal = normalizeSharedEntrySummary({
      id: 'share-min',
      serverId: 'srv-min',
      role: 'invalid-role' as any,
    });

    expect(minimal.role).toBe('viewer');
    expect(minimal.serverName).toBe('srv-min');
    expect(minimal.target).toEqual({ kind: 'server', serverId: 'srv-min' });
    expect(minimal.status).toBe('active');
  });

  it('verifies integration baseline ebcd22fb counterexample: fresh discovery presence now renders online instead of hardcoded offline', () => {
    const now = Date.now();
    const freshGrant = normalizeSharedEntrySummary({
      id: 'share-fresh',
      serverId: 'srv-fresh',
      serverName: 'ai-207',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-fresh' },
      serverStatus: 'online',
      lastHeartbeatAt: now - 5000,
      statusObservedAt: now - 5000,
    });

    const projected = projectUnifiedServerList([], [freshGrant], new Set(), [], [], now);
    // On HEAD: fresh heartbeat within 60s classifies as online (●)
    expect(projected[0].presence).toBe('online');
    expect(projected[0].online).toBe(true);

    // On base ebcd22fb, discovery projection hardcoded:
    // status: 'active', lastHeartbeatAt: null, online: false
    // which caused ai-207 with fresh heartbeat to be displayed as false/grey (○).
  });

  it('passes through optional sessionState, agentType, and parentSessionName when provided', () => {
    const mainEntry = normalizeSharedEntrySummary({
      id: 'share-main-1',
      serverId: 'srv-1',
      serverName: 'Server One',
      role: 'participant',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_alpha_brain' },
      targetLabel: 'Alpha',
      sessionState: 'running',
      agentType: 'claude-code',
    });
    expect(mainEntry.sessionState).toBe('running');
    expect(mainEntry.agentType).toBe('claude-code');
    expect(mainEntry.parentSessionName).toBeUndefined();

    const subEntry = normalizeSharedEntrySummary({
      id: 'share-sub-1',
      serverId: 'srv-1',
      serverName: 'Server One',
      role: 'viewer',
      status: 'active',
      target: { kind: 'subsession', serverId: 'srv-1', subSessionId: 'sub123' },
      targetLabel: 'Sub Research',
      agentType: 'codex-sdk',
      parentSessionName: 'deck_alpha_brain',
    });
    expect(subEntry.agentType).toBe('codex-sdk');
    expect(subEntry.parentSessionName).toBe('deck_alpha_brain');
    expect(subEntry.sessionState).toBeUndefined();
  });

  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('sanitizes malformed/empty ShareTarget fields in normalizeSharedEntrySummary and openSharedEntry before POST /api/shares/open', async () => {
    const emptyMain = normalizeSharedEntrySummary({
      id: 'share-bad-main',
      serverId: 'srv-1',
      target: { kind: 'main', serverId: 'srv-1', sessionName: '   ' },
    });
    expect(emptyMain.target).toEqual({ kind: 'server', serverId: 'srv-1' });

    const subWithSessionFallback = normalizeSharedEntrySummary({
      id: 'share-sub-session',
      serverId: 'srv-1',
      target: { kind: 'subsession', serverId: '', subSessionId: '', sessionName: 'deck_sub_w9', subSessionDisplayName: '   ' },
    });
    expect(subWithSessionFallback.target).toEqual({
      kind: 'subsession',
      serverId: 'srv-1',
      subSessionId: 'w9',
    });

    const emptySub = normalizeSharedEntrySummary({
      id: 'share-bad-sub',
      serverId: 'srv-1',
      target: { kind: 'subsession', serverId: 'srv-1', subSessionId: '', sessionName: '' },
    });
    expect(emptySub.target).toEqual({ kind: 'server', serverId: 'srv-1' });

    let postedBody: string | null = null;
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      postedBody = String(init?.body ?? '');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          server: { id: 'srv-1', name: 'Srv 1', status: 'online', lastHeartbeatAt: Date.now() },
          target: { kind: 'subsession', serverId: 'srv-1', subSessionId: 'sub1' },
          coverage: {
            effectiveRole: 'participant',
            historyCutoffAt: 0,
            nextCoverageRecheckAt: null,
            coveringShareIds: ['s1'],
            primaryShareId: 's1',
            authorizedAt: Date.now(),
          },
          sessions: [],
          subSessions: [],
        }),
        text: async () => '{}',
        headers: new Headers({ 'content-type': 'application/json' }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchSpy as typeof fetch;

    await openSharedEntry({
      kind: 'subsession',
      serverId: 'srv-1',
      subSessionId: 'sub1',
      sessionName: '',
      subSessionDisplayName: '   ',
    } as any);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postedBody!)).toEqual({
      target: { kind: 'subsession', serverId: 'srv-1', subSessionId: 'sub1' },
    });

    fetchSpy.mockClear();
    await expect(openSharedEntry({ kind: 'server', serverId: '   ' })).rejects.toBeInstanceOf(ApiError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
