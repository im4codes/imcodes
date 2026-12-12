/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, beforeEach } from 'vitest';

import {
  getDaemonBadgeState,
  getSelectedServerName,
  mergeServerNavigation,
  hasResolvedActiveSession,
  hasSelectedServer,
  isServerOnline,
  pickAutoEntryServer,
  pickMostRecentMainSession,
  resolveServerSessionSnapshot,
  shouldResetSelectedServer,
  shouldShowInitialConnectingGate,
} from '../src/server-selection.js';
import { readServerSession, serverSessionStorageKey, writeServerSession } from '../src/server-tab-state.js';

describe('getSelectedServerName', () => {
  it('uses the persisted fallback before the server list is loaded', () => {
    expect(getSelectedServerName('srv-2', [], 'Server Two')).toBe('Server Two');
  });

  it('switches to the current server name once the server list is available', () => {
    expect(getSelectedServerName(
      'srv-2',
      [
        { id: 'srv-1', name: 'Server One' },
        { id: 'srv-2', name: 'Server Two' },
      ],
      'Server One',
    )).toBe('Server Two');
  });

  it('drops a stale fallback when the selected server is not in the loaded list', () => {
    expect(getSelectedServerName(
      'srv-2',
      [{ id: 'srv-1', name: 'Server One' }],
      'Server One',
    )).toBeNull();
  });
});

describe('server-scoped tab snapshots', () => {
  beforeEach(() => localStorage.clear());
  it('keeps each server tab independent, including same-named sessions', () => {
    localStorage.clear();
    writeServerSession('server-a', 'deck_shared_brain');
    writeServerSession('server-b', 'deck_shared_brain');
    expect(serverSessionStorageKey('server-a')).not.toBe(serverSessionStorageKey('server-b'));
    expect(readServerSession('server-a')).toBe('deck_shared_brain');
    expect(readServerSession('server-b')).toBe('deck_shared_brain');
    writeServerSession('server-a', 'deck_other_brain');
    expect(readServerSession('server-a')).toBe('deck_other_brain');
    expect(readServerSession('server-b')).toBe('deck_shared_brain');
  });

  it('drops invalid or removed snapshots instead of restoring them', () => {
    localStorage.clear();
    writeServerSession('server-a', '');
    expect(readServerSession('server-a')).toBeNull();
    localStorage.setItem(serverSessionStorageKey('server-a'), 'x'.repeat(1025));
    expect(readServerSession('server-a')).toBeNull();
    writeServerSession('server-a', null);
    expect(localStorage.getItem(serverSessionStorageKey('server-a'))).toBeNull();
  });
});

describe('hasSelectedServer', () => {
  it('returns true when the selected server exists in the loaded list', () => {
    expect(hasSelectedServer('srv-2', [
      { id: 'srv-1', name: 'Server One' },
      { id: 'srv-2', name: 'Server Two' },
    ])).toBe(true);
  });

  it('returns false when the selected server is missing', () => {
    expect(hasSelectedServer('srv-2', [{ id: 'srv-1', name: 'Server One' }])).toBe(false);
  });
});

describe('shouldResetSelectedServer', () => {
  it('does not clear the selection before the server list has loaded', () => {
    expect(shouldResetSelectedServer('srv-2', [], false)).toBe(false);
  });

  it('clears a stale selected server once the server list has loaded', () => {
    expect(shouldResetSelectedServer('srv-2', [{ id: 'srv-1', name: 'Server One' }], true)).toBe(true);
  });

  it('clears the selection when there are no servers after loading', () => {
    expect(shouldResetSelectedServer('srv-2', [], true)).toBe(true);
  });
});

describe('shouldShowInitialConnectingGate', () => {
  it('keeps the gate visible until websocket or session data resolves', () => {
    expect(shouldShowInitialConnectingGate(true, 'srv-1', false, false)).toBe(true);
    expect(shouldShowInitialConnectingGate(true, 'srv-1', true, false)).toBe(false);
    expect(shouldShowInitialConnectingGate(true, 'srv-1', false, true)).toBe(false);
  });

  it('does not show the gate without a selected server or after a connection is established', () => {
    expect(shouldShowInitialConnectingGate(true, null, false, false)).toBe(false);
    expect(shouldShowInitialConnectingGate(false, 'srv-1', false, false)).toBe(false);
  });
});

describe('hasResolvedActiveSession', () => {
  it('returns false for a stale active session restored before the session list arrives', () => {
    expect(hasResolvedActiveSession('deck_proj_brain', [])).toBe(false);
  });

  it('returns true once the active session exists in the current session list', () => {
    expect(hasResolvedActiveSession('deck_proj_brain', [
      { name: 'deck_proj_brain' },
      { name: 'deck_proj_w1' },
    ])).toBe(true);
  });
});

describe('pickMostRecentMainSession', () => {
  it('chooses the main session with the latest preview timestamp', () => {
    expect(pickMostRecentMainSession([
      { serverId: 'srv-1', sessionName: 'deck_old_brain', previewUpdatedAt: 10 },
      { serverId: 'srv-2', sessionName: 'deck_new_brain', previewUpdatedAt: 30 },
      { serverId: 'srv-1', sessionName: 'deck_sub_child', previewUpdatedAt: 50, isSubSession: true },
    ])).toEqual({ serverId: 'srv-2', sessionName: 'deck_new_brain' });
  });

  it('returns null when only sub-sessions are present', () => {
    expect(pickMostRecentMainSession([
      { serverId: 'srv-1', sessionName: 'deck_sub_child', previewUpdatedAt: 50, isSubSession: true },
    ])).toBeNull();
  });

  it('does not auto-enter worker sessions as independent main windows', () => {
    expect(pickMostRecentMainSession([
      { serverId: 'srv-1', sessionName: 'deck_proj_w1', previewUpdatedAt: 50 },
      { serverId: 'srv-1', sessionName: 'deck_proj_brain', previewUpdatedAt: 20 },
    ])).toEqual({ serverId: 'srv-1', sessionName: 'deck_proj_brain' });
  });
});

describe('pickAutoEntryServer', () => {
  it('prefers a saved server that still exists', () => {
    expect(pickAutoEntryServer([
      { id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
      { id: 'srv-2', name: 'Server Two', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 2 },
    ], 'srv-1')).toEqual({ serverId: 'srv-1', sessionName: null });
  });

  it('falls back to online newest server', () => {
    expect(pickAutoEntryServer([
      { id: 'srv-off', name: 'Offline', status: 'offline', lastHeartbeatAt: Date.now(), createdAt: 100 },
      { id: 'srv-on', name: 'Online', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 },
    ], null)).toEqual({ serverId: 'srv-on', sessionName: null });
  });
});

describe('resolveServerSessionSnapshot', () => {
  it('falls back when the saved tab was deleted or is no longer navigable', () => {
    const sessions = [
      { serverId: 'srv-a', sessionName: 'deck_deleted_brain', isSubSession: true, previewUpdatedAt: 100 },
      { serverId: 'srv-a', sessionName: 'deck_project_w1', previewUpdatedAt: 90 },
      { serverId: 'srv-a', sessionName: 'deck_project_brain', previewUpdatedAt: 10 },
      { serverId: 'srv-b', sessionName: 'deck_other_brain', previewUpdatedAt: 999 },
    ];

    expect(resolveServerSessionSnapshot('srv-a', 'deck_deleted_brain', sessions)).toBe('deck_project_brain');
    expect(resolveServerSessionSnapshot('srv-a', 'deck_missing_brain', sessions)).toBe('deck_project_brain');
    expect(resolveServerSessionSnapshot('srv-a', 'deck_other_brain', sessions)).toBe('deck_project_brain');
  });

  it('restores a valid snapshot only for its own server', () => {
    const sessions = [
      { serverId: 'srv-a', sessionName: 'deck_shared_brain', previewUpdatedAt: 10 },
      { serverId: 'srv-b', sessionName: 'deck_shared_brain', previewUpdatedAt: 20 },
    ];
    expect(resolveServerSessionSnapshot('srv-a', 'deck_shared_brain', sessions)).toBe('deck_shared_brain');
    expect(resolveServerSessionSnapshot('srv-a', 'deck_missing_brain', sessions)).toBe('deck_shared_brain');
  });

  it('prefers pinnedTabs and tabOrder over alphabetical or recent fallback when tabPreference is provided', () => {
    const sessions = [
      { serverId: 'srv-a', sessionName: 'deck_alpha_brain', previewUpdatedAt: 10 },
      { serverId: 'srv-a', sessionName: 'deck_welcome_brain', previewUpdatedAt: 999 },
      { serverId: 'srv-a', sessionName: 'deck_hotwave_brain', previewUpdatedAt: 5 },
    ];

    expect(resolveServerSessionSnapshot(
      'srv-a',
      null,
      sessions,
      null,
      {
        tabOrder: ['deck_welcome_brain', 'deck_alpha_brain', 'deck_hotwave_brain'],
        pinnedTabs: new Set(['deck_hotwave_brain']),
      },
    )).toBe('deck_hotwave_brain');

    expect(resolveServerSessionSnapshot(
      'srv-a',
      'deck_deleted_brain',
      sessions,
      null,
      {
        tabOrder: ['deck_welcome_brain', 'deck_alpha_brain', 'deck_hotwave_brain'],
        pinnedTabs: new Set(),
      },
    )).toBe('deck_welcome_brain');
  });
});

describe('isServerOnline', () => {
  it('returns true for a recent non-offline heartbeat', () => {
    expect(isServerOnline({
      id: 'srv-1',
      name: 'Server One',
      status: 'online',
      lastHeartbeatAt: Date.now() - 5_000,
    })).toBe(true);
  });

  it('returns false for explicit offline or stale heartbeats', () => {
    expect(isServerOnline({
      id: 'srv-1',
      name: 'Server One',
      status: 'offline',
      lastHeartbeatAt: Date.now(),
    })).toBe(false);
    expect(isServerOnline({
      id: 'srv-1',
      name: 'Server One',
      status: 'online',
      lastHeartbeatAt: Date.now() - 125_000,
    })).toBe(false);
  });

  it('keeps server online across 45s-75s DB throttling and 30s polling intervals (up to 120s)', () => {
    const now = Date.now();
    expect(isServerOnline({ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: now - 45_000 }, now)).toBe(true);
    expect(isServerOnline({ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: now - 75_000 }, now)).toBe(true);
    expect(isServerOnline({ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: now - 95_000 }, now)).toBe(true);
  });
});

describe('getDaemonBadgeState', () => {
  it('stays online when the selected server heartbeat still proves the daemon is up', () => {
    expect(getDaemonBadgeState(true, false, false, {
      id: 'srv-1',
      name: 'Server One',
      status: 'online',
      lastHeartbeatAt: Date.now() - 5_000,
    })).toBe('online');
  });

  it('falls back to offline only when both websocket state and server heartbeat say offline', () => {
    expect(getDaemonBadgeState(true, false, false, {
      id: 'srv-1',
      name: 'Server One',
      status: 'offline',
      lastHeartbeatAt: Date.now() - 61_000,
    })).toBe('offline');
  });

  it('uses connecting when the browser websocket itself is still reconnecting', () => {
    expect(getDaemonBadgeState(false, true, false, null)).toBe('connecting');
  });
});

describe('mergeServerNavigation', () => {
  it('preserves visited active shares while refreshing owned metadata and removing deleted servers', () => {
    const previous = [{ id: 'own', name: 'Old' }, { id: 'shared', name: '本机' }, { id: 'deleted', name: 'Deleted' }];
    const incoming = [{ id: 'own', name: 'Renamed' }];
    expect(mergeServerNavigation(incoming, previous, new Set(['shared']))).toEqual([
      { id: 'own', name: 'Renamed' }, { id: 'shared', name: '本机' },
    ]);
    expect(previous).toHaveLength(3);
    expect(incoming).toHaveLength(1);
  });
  it('never duplicates ids or retains revoked shares, and supports empty full-server inventories', () => {
    const shared = { id: 'shared', name: '本机' };
    expect(mergeServerNavigation([], [shared, shared], new Set(['shared']))).toEqual([shared]);
    expect(mergeServerNavigation([], [shared], new Set())).toEqual([]);
    expect(mergeServerNavigation([shared], [shared], new Set(['shared']))).toEqual([shared]);
  });

  it('does not regress fresh live heartbeat with older REST timestamps for non-offline servers', () => {
    const previous = [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: 200_000 }];
    const incoming = [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: 150_000 }];
    const result = mergeServerNavigation(incoming, previous, new Set());
    expect(result[0].lastHeartbeatAt).toBe(200_000);
  });

  it('applies explicit offline status immediately without being overridden by previous heartbeat', () => {
    const previous = [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: 200_000 }];
    const incoming = [{ id: 'srv-1', name: 'Server One', status: 'offline', lastHeartbeatAt: 150_000 }];
    const result = mergeServerNavigation(incoming, previous, new Set());
    expect(result[0].status).toBe('offline');
    expect(result[0].lastHeartbeatAt).toBe(150_000);
  });

  it('keeps server offline when in-flight REST request was started before local offline event', () => {
    // Local offline event happened at t = 170_000 (statusObservedAt = 170_000, lastHeartbeatAt = 170_000)
    const previous = [{ id: 'srv-1', name: 'Server One', status: 'offline', lastHeartbeatAt: 170_000, statusObservedAt: 170_000 }];
    // In-flight REST request started at t = 160_000 (< 170_000) returning online
    const incomingInFlight = [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: 165_000 }];
    const result = mergeServerNavigation(incomingInFlight, previous, new Set(), { requestStartedAt: 160_000 });
    expect(result[0].status).toBe('offline');
    expect(result[0].lastHeartbeatAt).toBe(170_000);
  });

  it('allows fresh REST request started after local offline event to restore online even if server clock lags behind local heartbeat', () => {
    // Local offline event happened at t = 170_000 (statusObservedAt = 170_000, lastHeartbeatAt = 170_000)
    const previous = [{ id: 'srv-1', name: 'Server One', status: 'offline', lastHeartbeatAt: 170_000, statusObservedAt: 170_000 }];
    // Fresh REST request dispatched at t = 180_000 (>= 170_000); server Pod clock is slow so its heartbeat is 150_000 (< 170_000)
    const incomingFresh = [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: 150_000 }];
    const result = mergeServerNavigation(incomingFresh, previous, new Set(), { requestStartedAt: 180_000 });
    expect(result[0].status).toBe('online');
    expect(result[0].lastHeartbeatAt).toBe(150_000);
  });

  it('preserves statusObservedAt across intermediate offline REST responses and rejects in-flight online while accepting fresh online', () => {
    // 1. Initial state: locally disconnected at t = 170_000
    const state0 = [{ id: 'srv-1', name: 'Server One', status: 'offline', lastHeartbeatAt: 170_000, statusObservedAt: 170_000 }];

    // 2. An older REST response (started at t = 160_000) returns offline without statusObservedAt
    const incomingOffline = [{ id: 'srv-1', name: 'Server One', status: 'offline', lastHeartbeatAt: 155_000 }];
    const state1 = mergeServerNavigation(incomingOffline, state0, new Set(), { requestStartedAt: 160_000 });
    expect(state1[0].status).toBe('offline');
    expect(state1[0].statusObservedAt).toBe(170_000); // Must preserve the local statusObservedAt!

    // 3. Another in-flight REST response (started at t = 165_000 < 170_000) arrives returning online
    const incomingInFlightOnline = [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: 164_000 }];
    const state2 = mergeServerNavigation(incomingInFlightOnline, state1, new Set(), { requestStartedAt: 165_000 });
    expect(state2[0].status).toBe('offline'); // Must NOT resurrect to online!
    expect(state2[0].statusObservedAt).toBe(170_000);

    // 4. A fresh REST response (started at t = 180_000 >= 170_000) arrives returning online
    const incomingFreshOnline = [{ id: 'srv-1', name: 'Server One', status: 'online', lastHeartbeatAt: 175_000 }];
    const state3 = mergeServerNavigation(incomingFreshOnline, state2, new Set(), { requestStartedAt: 180_000 });
    expect(state3[0].status).toBe('online');
    expect(state3[0].lastHeartbeatAt).toBe(175_000);
  });
});
