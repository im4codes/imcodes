import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import {
  REMOTE_DESKTOP_ACCESS_LIMITS,
  clampRemoteDesktopSavedDeviceCustomName,
  normalizeRemoteDesktopSavedDeviceCustomName,
} from '../../shared/remote-desktop-access.js';
import {
  renameRemoteDesktopSavedDevice,
  type SavedRemoteDesktopDevice,
} from '../src/services/remote-desktop-saved-devices.js';

const mockAccountSession = vi.hoisted(() => ({
  ok: true as boolean,
  userId: 'user-a',
}));

vi.mock('../src/routes/remote-desktop-account-session.js', () => ({
  requireRemoteDesktopAccountSession: async (c: { json: (body: unknown, status: number) => Response }) => (
    mockAccountSession.ok
      ? { ok: true, session: { kind: 'web', id: 'sess-1', userId: mockAccountSession.userId } }
      : { ok: false, response: c.json({ error: 'auth_required' }, 401) }
  ),
}));

import { remoteDesktopGuestAccessRoutes } from '../src/routes/remote-desktop-guest-access.js';

interface FakeSavedRow {
  id: string;
  user_id: string;
  host_id: string;
  public_id: string;
  display_name: string | null;
  custom_name: string | null;
  created_at: number;
  eligible: boolean;
}

function createFakeSavedDeviceDb(initialRows: FakeSavedRow[]): Database {
  const rows = initialRows.map((row) => ({ ...row }));
  const exec = {
    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
      if (sql.includes('FROM remote_desktop_saved_devices')) {
        const userId = String(params[0]);
        const id = String(params[1]);
        const found = rows.find((r) => r.user_id === userId && r.id === id && r.eligible);
        return (found ? {
          id: found.id,
          host_id: found.host_id,
          public_id: found.public_id,
          display_name: found.display_name,
          custom_name: found.custom_name,
          created_at: found.created_at,
        } : null) as T | null;
      }
      return null;
    },
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      if (sql.includes('FROM remote_desktop_saved_devices')) {
        const userId = String(params[0]);
        return rows
          .filter((r) => r.user_id === userId && r.eligible)
          .map((found) => ({
            id: found.id,
            host_id: found.host_id,
            public_id: found.public_id,
            display_name: found.display_name,
            custom_name: found.custom_name,
            created_at: found.created_at,
          })) as T[];
      }
      return [];
    },
    async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
      if (sql.includes('UPDATE remote_desktop_saved_devices')) {
        const id = String(params[0]);
        const userId = String(params[1]);
        const customName = params[2] === null ? null : String(params[2]);
        const found = rows.find((r) => r.id === id && r.user_id === userId);
        if (!found) return { changes: 0 };
        found.custom_name = customName;
        return { changes: 1 };
      }
      if (sql.includes('DELETE FROM remote_desktop_saved_devices')) {
        const id = String(params[0]);
        const userId = String(params[1]);
        const idx = rows.findIndex((r) => r.id === id && r.user_id === userId);
        if (idx === -1) return { changes: 0 };
        rows.splice(idx, 1);
        return { changes: 1 };
      }
      return { changes: 0 };
    },
  };
  return {
    ...exec,
    transaction: async <T>(fn: (tx: typeof exec) => Promise<T>) => fn(exec),
  } as unknown as Database;
}

describe('saved remote desktop custom names', () => {
  it('defines a shared max-length constant and normalizes Unicode/emoji/whitespace/control chars', () => {
    const max = REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS;
    expect(max).toBe(80);
    expect(normalizeRemoteDesktopSavedDeviceCustomName(undefined)).toEqual({ ok: true, value: null });
    expect(normalizeRemoteDesktopSavedDeviceCustomName(null)).toEqual({ ok: true, value: null });
    expect(normalizeRemoteDesktopSavedDeviceCustomName('   ')).toEqual({ ok: true, value: null });
    expect(normalizeRemoteDesktopSavedDeviceCustomName('  办公室 PC  ')).toEqual({ ok: true, value: '办公室 PC' });
    expect(normalizeRemoteDesktopSavedDeviceCustomName('😀'.repeat(max))).toEqual({
      ok: true,
      value: '😀'.repeat(max),
    });
    expect(normalizeRemoteDesktopSavedDeviceCustomName('a'.repeat(max + 1))).toEqual({ ok: false });
    expect(normalizeRemoteDesktopSavedDeviceCustomName('😀'.repeat(max + 1))).toEqual({ ok: false });
    expect(normalizeRemoteDesktopSavedDeviceCustomName('bad\nname')).toEqual({ ok: false });
    expect(normalizeRemoteDesktopSavedDeviceCustomName('bad\u0000name')).toEqual({ ok: false });
    expect(normalizeRemoteDesktopSavedDeviceCustomName(123)).toEqual({ ok: false });

    expect(clampRemoteDesktopSavedDeviceCustomName('  hello\tworld  ')).toBe('helloworld');
    expect([...clampRemoteDesktopSavedDeviceCustomName('😀'.repeat(max + 10))]).toHaveLength(max);
    expect(clampRemoteDesktopSavedDeviceCustomName(null)).toBe('');
  });

  it('ships an idempotent additive migration keeping existing rows nullable', () => {
    const sql = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations', '157_remote_desktop_saved_devices_custom_name.sql'),
      'utf8',
    );
    expect(sql).toMatch(/ALTER TABLE remote_desktop_saved_devices/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS custom_name TEXT/i);
    expect(sql).not.toMatch(/NOT NULL/i);
  });

  it('renames eligible saved devices for the owning user only and falls back cleanly when cleared', async () => {
    const id1 = '11111111-1111-4111-8111-111111111111';
    const idStale = '22222222-2222-4222-8222-222222222222';
    const db = createFakeSavedDeviceDb([
      {
        id: id1,
        user_id: 'user-a',
        host_id: 'host-internal-secret',
        public_id: '5123456789',
        display_name: 'Owner Secret Server',
        custom_name: null,
        created_at: 1000,
        eligible: true,
      },
      {
        id: idStale,
        user_id: 'user-a',
        host_id: 'host-stale',
        public_id: '5987654321',
        display_name: 'Rotated',
        custom_name: null,
        created_at: 1000,
        eligible: false,
      },
    ]);

    const renamed: SavedRemoteDesktopDevice | null = await renameRemoteDesktopSavedDevice(
      db,
      'user-a',
      id1,
      '  Home Lab  ',
      2000,
    );
    expect(renamed?.displayName).toBe('Home Lab');
    expect(renamed?.customName).toBe('Home Lab');

    // Cross-user rename returns null.
    expect(await renameRemoteDesktopSavedDevice(db, 'user-b', id1, 'Hijacked', 2001)).toBeNull();
    // Stale/rotated password row cannot be renamed.
    expect(await renameRemoteDesktopSavedDevice(db, 'user-a', idStale, 'Stale', 2002)).toBeNull();
    // Invalid length/control chars rejected.
    expect(await renameRemoteDesktopSavedDevice(db, 'user-a', id1, 'x'.repeat(81), 2003)).toBeNull();
    expect(await renameRemoteDesktopSavedDevice(db, 'user-a', id1, 'bad\nname', 2004)).toBeNull();

    // Whitespace clears custom_name back to null and falls back cleanly.
    const cleared = await renameRemoteDesktopSavedDevice(db, 'user-a', id1, '   ', 2005);
    expect(cleared?.customName).toBeNull();
    expect(cleared?.displayName).toBe('Owner Secret Server');
  });

  it('serves PATCH /api/remote-desktop/guest/saved-devices/:id with strict auth, scoping, validation, and privacy allowlist', async () => {
    const id1 = '11111111-1111-4111-8111-111111111111';
    const db = createFakeSavedDeviceDb([
      {
        id: id1,
        user_id: 'user-a',
        host_id: 'host-internal-secret',
        public_id: '5123456789',
        display_name: 'Owner Secret Server',
        custom_name: null,
        created_at: 1000,
        eligible: true,
      },
    ]);
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', remoteDesktopGuestAccessRoutes);

    const request = (path: string, init: RequestInit = {}) => app.request(
      path,
      {
        ...init,
        headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      },
      { DB: db } as unknown as Env,
    );

    // 1. Existing row with custom_name IS NULL never leaks hostId or owner's server display_name.
    mockAccountSession.ok = true;
    mockAccountSession.userId = 'user-a';
    const initialList = await request('/api/remote-desktop/guest/saved-devices');
    expect(initialList.status).toBe(200);
    expect(await initialList.json()).toEqual({
      devices: [{
        id: id1,
        publicNodeId: '5123456789',
        displayName: '5123456789',
        customName: null,
        savedAt: 1000,
      }],
    });

    // 2. Auth required.
    mockAccountSession.ok = false;
    const unauth = await request(`/api/remote-desktop/guest/saved-devices/${id1}`, {
      method: 'PATCH',
      body: JSON.stringify({ customName: 'Office' }),
    });
    expect(unauth.status).toBe(401);

    // 3. Cross-user 404.
    mockAccountSession.ok = true;
    mockAccountSession.userId = 'user-b';
    const crossUser = await request(`/api/remote-desktop/guest/saved-devices/${id1}`, {
      method: 'PATCH',
      body: JSON.stringify({ customName: 'Office' }),
    });
    expect(crossUser.status).toBe(404);

    // 4. Strict validation: extra keys, >80 chars, control chars, invalid id.
    mockAccountSession.userId = 'user-a';
    for (const badBody of [
      { customName: 'Office', extra: true },
      { customName: 'a'.repeat(REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS + 1) },
      { customName: 'bad\nname' },
      {},
    ]) {
      const bad = await request(`/api/remote-desktop/guest/saved-devices/${id1}`, {
        method: 'PATCH',
        body: JSON.stringify(badBody),
      });
      expect(bad.status).toBe(400);
    }
    const badId = await request('/api/remote-desktop/guest/saved-devices/not%20valid%20id!', {
      method: 'PATCH',
      body: JSON.stringify({ customName: 'Office' }),
    });
    expect(badId.status).toBe(400);

    // 5. Valid rename sets custom alias without leaking hostId or owner's server display_name.
    const okRename = await request(`/api/remote-desktop/guest/saved-devices/${id1}`, {
      method: 'PATCH',
      body: JSON.stringify({ customName: '  Office Mac 🖥️  ' }),
    });
    expect(okRename.status).toBe(200);
    expect(okRename.headers.get('cache-control')).toBe('no-store');
    const renamedJson = await okRename.json();
    expect(renamedJson).toEqual({
      device: {
        id: id1,
        publicNodeId: '5123456789',
        displayName: 'Office Mac 🖥️',
        customName: 'Office Mac 🖥️',
        savedAt: 1000,
      },
    });
    expect(JSON.stringify(renamedJson)).not.toContain('host-internal-secret');
    expect(JSON.stringify(renamedJson)).not.toContain('Owner Secret Server');

    // 6. Empty string clears back to publicNodeId.
    const cleared = await request(`/api/remote-desktop/guest/saved-devices/${id1}`, {
      method: 'PATCH',
      body: JSON.stringify({ customName: '   ' }),
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({
      device: {
        id: id1,
        publicNodeId: '5123456789',
        displayName: '5123456789',
        customName: null,
        savedAt: 1000,
      },
    });
  });
});
