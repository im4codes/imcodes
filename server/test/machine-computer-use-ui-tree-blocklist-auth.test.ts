import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY } from '../../shared/computer-use.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import type { Database } from '../src/db/client.js';
import { createMachineComputerUseRoutes } from '../src/routes/machine-computer-use.js';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('GET /api/machine/computer-use/ui-tree-blocklist with real daemon auth middleware', () => {
  it('rejects bare Bearer daemon token (missing X-Server-Id) and accepts daemonServerAuthHeaders for custom and empty lists', async () => {
    const rawToken = 'tok_daemon_blocklist_auth_test';
    const tokenHash = sha256Hex(rawToken);
    const prefs = new Map<string, string>();
    prefs.set(`owner_real:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: ['Telegram'] }));

    const mockDb = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM user_preferences') && sql.includes('key IN')) {
          const userId = String(params[0]);
          const out: Array<{ key: string; value: string }> = [];
          for (const rawKey of params.slice(1)) {
            const key = String(rawKey);
            const val = prefs.get(`${userId}:${key}`);
            if (val !== undefined) out.push({ key, value: val });
          }
          return out;
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM servers') && sql.includes('id = $1')) {
          if (params[0] === 'srv_real_1') {
            return {
              token_hash: tokenHash,
              user_id: 'owner_real',
              node_role: NODE_ROLE.FULL,
              revoked_at: null,
              owner_status: 'active',
            };
          }
          return null;
        }
        if (sql.includes('FROM user_preferences')) {
          const val = prefs.get(`${String(params[0])}:${String(params[1])}`);
          return val !== undefined ? { value: val } : null;
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
    } as unknown as Database;

    const app = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: mockDb, JWT_SIGNING_KEY: 'test-signing-key-32-chars-minimum!' };
      await next();
    });
    app.route('/api/machine/computer-use', createMachineComputerUseRoutes());

    // Bare Bearer without X-Server-Id fails real auth
    const bareRes = await app.request(COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, {
      method: 'GET',
      headers: { Authorization: `Bearer ${rawToken}` },
    });
    expect(bareRes.status).toBe(401);

    // daemonServerAuthHeaders authenticates properly and reads owner custom list
    const customRes = await app.request(COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, {
      method: 'GET',
      headers: daemonServerAuthHeaders({ serverId: 'srv_real_1', token: rawToken }),
    });
    expect(customRes.status).toBe(200);
    expect(await customRes.json()).toEqual({ ok: true, apps: ['Telegram'], defaults: ['WeChat'] });

    // Explicit empty list is preserved
    prefs.set(`owner_real:${COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY}`, JSON.stringify({ version: 1, apps: [] }));
    const emptyRes = await app.request(COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, {
      method: 'GET',
      headers: daemonServerAuthHeaders({ serverId: 'srv_real_1', token: rawToken }),
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ ok: true, apps: [], defaults: ['WeChat'] });
  });
});
