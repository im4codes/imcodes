/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_ACCESS_LIMITS } from '../../shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_CONNECT_HISTORY_MAX,
  REMOTE_DESKTOP_SAVED_BOOKMARKS_MAX,
  clearRemoteDesktopConnectHistory,
  loadRemoteDesktopConnectHistory,
  loadRemoteDesktopLocalBookmarks,
  recordRemoteDesktopConnectHistory,
  removeRemoteDesktopConnectHistoryEntry,
  removeRemoteDesktopLocalBookmark,
  renameRemoteDesktopLocalBookmark,
  saveRemoteDesktopLocalBookmark,
} from '../src/remote-desktop-connect-history.js';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('remote-desktop-connect-history', () => {
  it('isolates connection history and bookmarks per serverUrl and userId', () => {
    const scopeA = { serverUrl: 'https://srv-a.example', userId: 'user-1' };
    const scopeB = { serverUrl: 'https://srv-a.example', userId: 'user-2' };
    const scopeC = { serverUrl: 'https://srv-b.example', userId: 'user-1' };

    recordRemoteDesktopConnectHistory(scopeA, {
      publicNodeId: '5123456789',
      name: 'User1 Desk',
      mode: 'consent',
      lastOutcome: 'approved',
      connectedAt: 1000,
    });
    saveRemoteDesktopLocalBookmark(scopeA, { publicNodeId: '5123456789', name: 'User1 Desk', now: 1000 });

    expect(loadRemoteDesktopConnectHistory(scopeA)).toHaveLength(1);
    expect(loadRemoteDesktopLocalBookmarks(scopeA)).toHaveLength(1);
    expect(loadRemoteDesktopConnectHistory(scopeB)).toEqual([]);
    expect(loadRemoteDesktopLocalBookmarks(scopeB)).toEqual([]);
    expect(loadRemoteDesktopConnectHistory(scopeC)).toEqual([]);
    expect(loadRemoteDesktopLocalBookmarks(scopeC)).toEqual([]);
  });

  it('deduplicates history, moves latest to top, preserves existing name, and enforces max 20 cap', () => {
    const scope = { serverUrl: 'https://srv.example', userId: 'u1' };
    for (let i = 0; i < REMOTE_DESKTOP_CONNECT_HISTORY_MAX + 5; i += 1) {
      const id = String(5_000_000_000 + i);
      recordRemoteDesktopConnectHistory(scope, {
        publicNodeId: id,
        name: i === 10 ? 'Named Ten' : undefined,
        mode: 'consent',
        lastOutcome: 'approved',
        connectedAt: 1000 + i,
      });
    }
    const capped = loadRemoteDesktopConnectHistory(scope);
    expect(capped).toHaveLength(REMOTE_DESKTOP_CONNECT_HISTORY_MAX);
    expect(capped[0]?.publicNodeId).toBe(String(5_000_000_000 + REMOTE_DESKTOP_CONNECT_HISTORY_MAX + 4));

    // Reconnecting an existing named entry without passing name preserves its alias and moves it to top.
    const namedId = String(5_000_000_000 + 10);
    const updated = recordRemoteDesktopConnectHistory(scope, {
      publicNodeId: namedId,
      mode: 'password',
      lastOutcome: 'cancelled',
      connectedAt: 9999,
    });
    expect(updated[0]).toEqual({
      publicNodeId: namedId,
      name: 'Named Ten',
      mode: 'password',
      lastOutcome: 'cancelled',
      connectedAt: 9999,
    });
    expect(updated).toHaveLength(REMOTE_DESKTOP_CONNECT_HISTORY_MAX);

    expect(removeRemoteDesktopConnectHistoryEntry(scope, namedId).some((e) => e.publicNodeId === namedId)).toBe(false);
    clearRemoteDesktopConnectHistory(scope);
    expect(loadRemoteDesktopConnectHistory(scope)).toEqual([]);
  });

  it('rejects invalid node IDs and strips secret properties from persisted history', () => {
    const scope = { serverUrl: 'https://srv.example', userId: 'u1' };
    recordRemoteDesktopConnectHistory(scope, {
      publicNodeId: '0123456789',
      mode: 'consent',
      lastOutcome: 'approved',
    });
    recordRemoteDesktopConnectHistory(scope, {
      publicNodeId: 'Invited desktop',
      mode: 'invite',
      lastOutcome: 'approved',
    });
    expect(loadRemoteDesktopConnectHistory(scope)).toEqual([]);

    const extra = {
      publicNodeId: '5123456789',
      name: '<b>Safe</b>',
      mode: 'password' as const,
      lastOutcome: 'approved' as const,
      connectedAt: 1234,
      password: 'super-secret-password',
      bootstrapTicket: 'T'.repeat(43),
      token: 'I'.repeat(43),
      browserKeyThumbprint: 'K'.repeat(43),
    };
    recordRemoteDesktopConnectHistory(scope, extra);
    const raw = JSON.stringify({ ...Object.fromEntries(Object.entries(localStorage)) });
    expect(raw).not.toContain('super-secret-password');
    expect(raw).not.toContain('T'.repeat(43));
    expect(raw).not.toContain('I'.repeat(43));
    expect(raw).not.toContain('K'.repeat(43));
  });

  it('supports bookmark CRUD, clamps oversized names, and enforces max 50 cap', () => {
    const scope = { serverUrl: 'https://srv.example', userId: 'u1' };
    const overlong = '😀'.repeat(REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS + 12);
    saveRemoteDesktopLocalBookmark(scope, { publicNodeId: '5123456789', name: `  ${overlong}\n `, now: 100 });
    const [first] = loadRemoteDesktopLocalBookmarks(scope);
    expect([...(first?.name ?? '')]).toHaveLength(REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS);
    expect(first?.savedAt).toBe(100);

    const renamed = renameRemoteDesktopLocalBookmark(scope, '5123456789', 'Renamed Desk', 200);
    expect(renamed?.[0]).toEqual({
      publicNodeId: '5123456789',
      name: 'Renamed Desk',
      savedAt: 100,
      updatedAt: 200,
    });
    expect(renameRemoteDesktopLocalBookmark(scope, '5999999999', 'Missing', 300)).toBeNull();
    expect(removeRemoteDesktopLocalBookmark(scope, '5123456789')).toEqual([]);

    for (let i = 0; i < REMOTE_DESKTOP_SAVED_BOOKMARKS_MAX + 5; i += 1) {
      saveRemoteDesktopLocalBookmark(scope, { publicNodeId: String(6_000_000_000 + i), name: `Host ${i}`, now: i });
    }
    expect(loadRemoteDesktopLocalBookmarks(scope)).toHaveLength(REMOTE_DESKTOP_SAVED_BOOKMARKS_MAX);
  });

  it('recovers cleanly from corrupt localStorage payloads and throwing storage APIs', () => {
    const scope = { serverUrl: 'https://srv.example', userId: 'u1' };
    for (const key of [
      'imcodes_rd_connect_history_v1:https%3A%2F%2Fsrv.example:u1',
      'imcodes_rd_saved_bookmarks_v1:https%3A%2F%2Fsrv.example:u1',
    ]) {
      localStorage.setItem(key, '{not valid json');
    }
    expect(loadRemoteDesktopConnectHistory(scope)).toEqual([]);
    expect(loadRemoteDesktopLocalBookmarks(scope)).toEqual([]);

    vi.stubGlobal('localStorage', {
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
      removeItem() { throw new Error('blocked'); },
    });
    expect(() => loadRemoteDesktopConnectHistory(scope)).not.toThrow();
    expect(() => recordRemoteDesktopConnectHistory(scope, {
      publicNodeId: '5123456789',
      mode: 'consent',
      lastOutcome: 'approved',
    })).not.toThrow();
    expect(() => saveRemoteDesktopLocalBookmark(scope, { publicNodeId: '5123456789', name: 'Blocked' })).not.toThrow();
  });
});
