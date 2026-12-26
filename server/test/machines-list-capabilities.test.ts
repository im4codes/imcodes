import { describe, expect, it } from 'vitest';
import {
  NODE_ROLE,
  MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY,
  MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE,
  MACHINE_LIST_MAX_ITEMS_ENV,
  MACHINE_LIST_MAX_ITEMS_HARD_CAP,
  MACHINE_LIST_MAX_ITEMS_QUERY,
  MACHINE_PRESENCE_STALENESS_MS,
  MACHINE_PRESENCE_STATUS,
} from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { KVM_CAPABILITY } from '../../shared/kvm.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { listAccessibleControlledMachines, listHostCliControlledMachines } from '../src/share/machine-access.js';
import {
  __setLoadedEnterpriseServerPluginForTests,
  resolveEnterpriseAccountMachineListLimit,
} from '../src/enterprise-host.js';

describe('GET /api/machines daemon capabilities opt-in', () => {
  it('omits capabilities for legacy daemons and includes them only when includeCapabilities=1', async () => {
    const token = 'daemon-secret-caps-test';
    const now = Date.now();
    const queryOne = async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from servers')) {
        return {
          owner_status: USER_STATUS.ACTIVE,
          id: 'srv-full-1',
          token_hash: sha256Hex(token),
          user_id: 'user-1',
          team_id: null,
          node_role: NODE_ROLE.FULL,
          revoked_at: null,
        };
      }
      if (lower.includes('from users')) {
        return { id: 'user-1', username: 'owner', status: USER_STATUS.ACTIVE, sessions_valid_after: 0 };
      }
      return null;
    };
    const query = async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('node_role') && lower.includes('controlled')) {
        return [{
          id: 'srv-kvm-1',
          node_id: '9789066679',
          ref_name: 'onecloud',
          display_name: 'onecloud (linux)',
          os: 'linux',
          last_heartbeat_at: now,
          exec_enabled: true,
          exec_granted: true,
          access_role: 'owner',
          access_source: 'owner',
          controlled_capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.ATX],
          team_ids: ['team-1'],
          team_names: ['Lab'],
          created_at: now - 10_000,
        }];
      }
      return [];
    };
    const env = {
      DB: { queryOne, query, execute: async () => ({ changes: 1 }), exec: async () => {}, close: async () => {} },
      JWT_SIGNING_KEY: 'fixture-jwt-signing-key-padding-32',
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    const app = buildApp(env);
    const headers = { Authorization: `Bearer ${token}`, [SERVER_ID_HEADER]: 'srv-full-1' };

    const legacyRes = await app.request('/api/machines?serverId=srv-full-1', { headers });
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json() as { machines: Array<Record<string, unknown>> };
    expect(legacyBody.machines).toHaveLength(1);
    expect(legacyBody.machines[0]).not.toHaveProperty('capabilities');
    expect(legacyBody.machines[0]).not.toHaveProperty('teamIds');

    const optInRes = await app.request(
      `/api/machines?serverId=srv-full-1&${MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY}=${MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE}`,
      { headers },
    );
    expect(optInRes.status).toBe(200);
    const optInBody = await optInRes.json() as { machines: Array<Record<string, unknown>> };
    expect(optInBody.machines).toHaveLength(1);
    expect(optInBody.machines[0]).toMatchObject({
      serverId: 'srv-kvm-1',
      nodeId: '9789066679',
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.ATX],
    });
    expect(optInBody.machines[0]).not.toHaveProperty('teamIds');
  });

  it('gracefully truncates to HTTP 200 with online-first ordering and honors IMCODES_MACHINE_LIST_MAX_ITEMS for UI and daemon callers', async () => {
    const token = 'daemon-secret-env-cap-test';
    const jwtKey = 'fixture-jwt-signing-key-padding-32';
    const now = Date.now();
    const makeRow = (
      index: number,
      displayName: string,
      status: string,
      lastHeartbeatAt: number,
    ) => ({
      id: `srv-ctl-${index}`,
      node_id: String(1_000_000_000 + index),
      ref_name: `ctl-${index}`,
      display_name: displayName,
      os: 'linux',
      status,
      last_heartbeat_at: lastHeartbeatAt,
      exec_enabled: true,
      exec_granted: true,
      access_role: 'owner',
      access_source: 'owner',
      team_ids: [],
      team_names: [],
      created_at: now - 10_000,
    });
    // Alphabetically first is offline; middle has status='online' but stale heartbeat; last is fresh online.
    const rows = [
      makeRow(1, 'aaa-offline', MACHINE_PRESENCE_STATUS.OFFLINE, now),
      makeRow(2, 'mmm-stale-online', MACHINE_PRESENCE_STATUS.ONLINE, now - MACHINE_PRESENCE_STALENESS_MS - 1_000),
      makeRow(3, 'zzz-fresh-online', MACHINE_PRESENCE_STATUS.ONLINE, now),
    ];
    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const queryOne = async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from servers')) {
        return {
          owner_status: USER_STATUS.ACTIVE,
          id: 'srv-full-env',
          token_hash: sha256Hex(token),
          user_id: 'user-env',
          team_id: null,
          node_role: NODE_ROLE.FULL,
          revoked_at: null,
        };
      }
      if (lower.includes('from users')) {
        return { id: 'user-env', username: 'owner', status: USER_STATUS.ACTIVE, sessions_valid_after: 0 };
      }
      return null;
    };
    const isEffectivelyOnline = (row: ReturnType<typeof makeRow>, atNow: number, staleness: number) =>
      row.status === MACHINE_PRESENCE_STATUS.ONLINE && atNow - row.last_heartbeat_at < staleness ? 0 : 1;
    const query = async (sql: string, params: unknown[] = []) => {
      capturedQueries.push({ sql, params });
      const lower = sql.toLowerCase();
      if (lower.includes('node_role') && lower.includes('controlled')) {
        const atNow = typeof params[1] === 'number' ? params[1] : now;
        const limit = typeof params[3] === 'number' ? params[3] : rows.length;
        const staleness = typeof params[6] === 'number' ? params[6] : MACHINE_PRESENCE_STALENESS_MS;
        return [...rows]
          .sort((a, b) =>
            isEffectivelyOnline(a, atNow, staleness) - isEffectivelyOnline(b, atNow, staleness)
            || a.display_name.localeCompare(b.display_name)
            || a.id.localeCompare(b.id),
          )
          .slice(0, limit);
      }
      return [];
    };
    const env = {
      DB: { queryOne, query, execute: async () => ({ changes: 1 }), exec: async () => {}, close: async () => {} },
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    const app = buildApp(env);
    const daemonHeaders = { Authorization: `Bearer ${token}`, [SERVER_ID_HEADER]: 'srv-full-env' };
    const uiHeaders = { Authorization: `Bearer ${signJwt({ sub: 'user-env', type: 'web' }, jwtKey, 3600)}` };

    const prev = process.env[MACHINE_LIST_MAX_ITEMS_ENV];
    try {
      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '2';

      // Daemon caller over limit: HTTP 200, strict { machines } envelope, fresh online node kept first.
      const daemonOverRes = await app.request('/api/machines?serverId=srv-full-env', { headers: daemonHeaders });
      expect(daemonOverRes.status).toBe(200);
      const daemonOverBody = await daemonOverRes.json() as { machines: Array<{ serverId: string; online: boolean }> };
      expect(Object.keys(daemonOverBody)).toEqual(['machines']);
      expect(daemonOverBody.machines.map((m) => m.serverId)).toEqual(['srv-ctl-3', 'srv-ctl-1']);
      expect(daemonOverBody.machines[0]!.online).toBe(true);

      // UI caller over limit: HTTP 200 with truncation metadata, fresh online node kept first.
      const uiOverRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(uiOverRes.status).toBe(200);
      const uiOverBody = await uiOverRes.json() as {
        machines: Array<{ serverId: string; online: boolean }>;
        truncated?: boolean;
        maxItems?: number;
      };
      expect(uiOverBody.truncated).toBe(true);
      expect(uiOverBody.maxItems).toBe(2);
      expect(uiOverBody.machines.map((m) => m.serverId)).toEqual(['srv-ctl-3', 'srv-ctl-1']);

      // Verify SQL ORDER BY prioritizes effective online status BEFORE LIMIT.
      const listSql = capturedQueries.find((q) => q.sql.toLowerCase().includes('from servers s') && q.sql.toLowerCase().includes('order by'))!;
      expect(listSql.sql).toContain("CASE WHEN s.status = 'online' AND s.last_heartbeat_at IS NOT NULL AND ($2::bigint - s.last_heartbeat_at) < $7::bigint THEN 0 ELSE 1 END");
      expect(listSql.params[6]).toBe(MACHINE_PRESENCE_STALENESS_MS);

      // At limit: HTTP 200 with all 3 machines and no truncation metadata.
      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '3';
      const uiOkRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(uiOkRes.status).toBe(200);
      const uiOkBody = await uiOkRes.json() as { machines: unknown[]; truncated?: boolean; maxItems?: number };
      expect(uiOkBody.machines).toHaveLength(3);
      expect(uiOkBody).not.toHaveProperty('truncated');
      expect(uiOkBody).not.toHaveProperty('maxItems');

      // Also verify listHostCliControlledMachines uses the same online-first SQL ordering BEFORE LIMIT.
      const cliQueries: Array<{ sql: string; params: unknown[] }> = [];
      const cliDb = {
        query: async (sql: string, params: unknown[] = []) => {
          cliQueries.push({ sql, params });
          return [];
        },
      };
      await listHostCliControlledMachines(
        cliDb as never,
        { enabled: true, mode: 'owner_and_teams', ownerUserId: 'user-env', authorizedTeamIds: ['team-1'] } as never,
        3,
        now,
      );
      expect(cliQueries[0]!.sql).toContain("CASE WHEN s.status = 'online' AND s.last_heartbeat_at IS NOT NULL AND ($5::bigint - s.last_heartbeat_at) < $6::bigint THEN 0 ELSE 1 END");
      expect(cliQueries[0]!.params[3]).toEqual(['team-1']);
      expect(cliQueries[0]!.params[4]).toBe(now);
      expect(cliQueries[0]!.params[5]).toBe(MACHINE_PRESENCE_STALENESS_MS);
    } finally {
      if (prev === undefined) delete process.env[MACHINE_LIST_MAX_ITEMS_ENV];
      else process.env[MACHINE_LIST_MAX_ITEMS_ENV] = prev;
    }
  });

  it('honors optional plugin resolveAccountMachineListLimit hook with safe fallback and hard-cap clamping', async () => {
    const token = 'daemon-secret-plugin-cap-test';
    const jwtKey = 'fixture-jwt-signing-key-padding-32';
    const now = Date.now();
    const rows = [1, 2, 3].map((index) => ({
      id: `srv-plug-${index}`,
      node_id: String(2_000_000_000 + index),
      ref_name: `plug-${index}`,
      display_name: `plug-${index}`,
      os: 'linux',
      status: MACHINE_PRESENCE_STATUS.ONLINE,
      last_heartbeat_at: now,
      exec_enabled: true,
      exec_granted: true,
      access_role: 'owner',
      access_source: 'owner',
      team_ids: [],
      team_names: [],
      created_at: now - 10_000,
    }));
    const db = {
      queryOne: async (sql: string) => {
        const lower = sql.toLowerCase();
        if (lower.includes('from servers')) {
          return {
            owner_status: USER_STATUS.ACTIVE,
            id: 'srv-full-plug',
            token_hash: sha256Hex(token),
            user_id: 'user-plug',
            team_id: null,
            node_role: NODE_ROLE.FULL,
            revoked_at: null,
          };
        }
        if (lower.includes('from users')) {
          return { id: 'user-plug', username: 'owner', status: USER_STATUS.ACTIVE, sessions_valid_after: 0 };
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        const lower = sql.toLowerCase();
        if (lower.includes('node_role') && lower.includes('controlled')) {
          const limit = typeof params[3] === 'number' ? params[3] : rows.length;
          return rows.slice(0, limit);
        }
        return [];
      },
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      close: async () => {},
    };
    const env = {
      DB: db,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    const app = buildApp(env);
    const uiHeaders = { Authorization: `Bearer ${signJwt({ sub: 'user-plug', type: 'web' }, jwtKey, 3600)}` };
    const daemonHeaders = { Authorization: `Bearer ${token}`, [SERVER_ID_HEADER]: 'srv-full-plug' };
    const setHook = (fn: (d: unknown, ctx: { userId: string; defaultMaxItems: number }) => Promise<number | null | undefined>) => {
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-limit-plugin',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        registerRoutes: () => {},
        resolveAccountMachineListLimit: fn,
      });
    };

    try {
      // Hook overrides down to 2: UI sees truncated metadata, daemon sees strict { machines }.
      setHook(async (_d, ctx) => {
        expect(ctx.userId).toBe('user-plug');
        return 2;
      });
      const uiRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(uiRes.status).toBe(200);
      expect(await uiRes.json()).toMatchObject({ truncated: true, maxItems: 2 });
      const daemonRes = await app.request('/api/machines?serverId=srv-full-plug', { headers: daemonHeaders });
      expect(daemonRes.status).toBe(200);
      const daemonBody = await daemonRes.json() as { machines: unknown[] };
      expect(Object.keys(daemonBody)).toEqual(['machines']);
      expect(daemonBody.machines).toHaveLength(2);

      // Hook returns 3: full list returned without truncation metadata.
      setHook(async () => 3);
      const fullRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(fullRes.status).toBe(200);
      const fullBody = await fullRes.json() as { machines: unknown[] };
      expect(fullBody.machines).toHaveLength(3);
      expect(fullBody).not.toHaveProperty('truncated');

      // Invalid values safely fall back to defaultMaxItems.
      for (const bad of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
        setHook(async () => bad as number | null | undefined);
        expect(await resolveEnterpriseAccountMachineListLimit(db as never, { userId: 'user-plug', defaultMaxItems: 200 })).toBe(200);
      }

      // Hook throwing safely falls back to defaultMaxItems.
      setHook(async () => {
        throw new Error('boom');
      });
      expect(await resolveEnterpriseAccountMachineListLimit(db as never, { userId: 'user-plug', defaultMaxItems: 200 })).toBe(200);
      const fallbackRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(fallbackRes.status).toBe(200);
      expect(((await fallbackRes.json()) as { machines: unknown[] }).machines).toHaveLength(3);

      // Huge valid integer clamps to MACHINE_LIST_MAX_ITEMS_HARD_CAP.
      setHook(async () => MACHINE_LIST_MAX_ITEMS_HARD_CAP + 999);
      expect(await resolveEnterpriseAccountMachineListLimit(db as never, { userId: 'user-plug', defaultMaxItems: 200 }))
        .toBe(MACHINE_LIST_MAX_ITEMS_HARD_CAP);
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('negotiates min(accountLimit, daemonDeclaredMaxItems) on GET /api/machines so raised plugin limits never break default or legacy daemons', async () => {
    const token = 'daemon-secret-neg-cap-test';
    const jwtKey = 'fixture-jwt-signing-key-padding-32';
    const now = Date.now();
    const rows = Array.from({ length: 220 }, (_, i) => ({
      id: `srv-neg-${i}`,
      node_id: String(4_000_000_000 + i),
      ref_name: `neg-${i}`,
      display_name: `neg-${String(i).padStart(3, '0')}`,
      os: 'linux',
      status: MACHINE_PRESENCE_STATUS.ONLINE,
      last_heartbeat_at: now,
      exec_enabled: true,
      exec_granted: true,
      access_role: 'owner',
      access_source: 'owner',
      team_ids: [],
      team_names: [],
      created_at: now - 10_000,
    }));
    const db = {
      queryOne: async (sql: string) => {
        const lower = sql.toLowerCase();
        if (lower.includes('from servers')) {
          return { owner_status: USER_STATUS.ACTIVE, id: 'srv-full-neg', token_hash: sha256Hex(token), user_id: 'user-neg', team_id: null, node_role: NODE_ROLE.FULL, revoked_at: null };
        }
        if (lower.includes('from users')) {
          return { id: 'user-neg', username: 'owner', status: USER_STATUS.ACTIVE, sessions_valid_after: 0 };
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        const lower = sql.toLowerCase();
        if (lower.includes('node_role') && lower.includes('controlled')) {
          const limit = typeof params[3] === 'number' ? params[3] : rows.length;
          return rows.slice(0, limit);
        }
        return [];
      },
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      close: async () => {},
    };
    const env = {
      DB: db,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    const app = buildApp(env);
    const daemonHeaders = { Authorization: `Bearer ${token}`, [SERVER_ID_HEADER]: 'srv-full-neg' };
    const uiHeaders = { Authorization: `Bearer ${signJwt({ sub: 'user-neg', type: 'web' }, jwtKey, 3600)}` };
    try {
      // Account plugin raises limit to 2000 for this account (220 machines total).
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-neg-plugin',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        registerRoutes: () => {},
        resolveAccountMachineListLimit: async () => 2000,
      });

      // Legacy daemon omits ?maxItems= -> safely capped at 200 with strict { machines }.
      const legacyRes = await app.request('/api/machines?serverId=srv-full-neg', { headers: daemonHeaders });
      expect(legacyRes.status).toBe(200);
      const legacyBody = await legacyRes.json() as { machines: unknown[] };
      expect(Object.keys(legacyBody)).toEqual(['machines']);
      expect(legacyBody.machines).toHaveLength(200);

      // Default daemon declares ?maxItems=200 -> receives 200, never rejected by local limit.
      const defaultDaemonRes = await app.request(
        `/api/machines?serverId=srv-full-neg&${MACHINE_LIST_MAX_ITEMS_QUERY}=200`,
        { headers: daemonHeaders },
      );
      expect(defaultDaemonRes.status).toBe(200);
      expect(((await defaultDaemonRes.json()) as { machines: unknown[] }).machines).toHaveLength(200);

      // Malformed ?maxItems= falls back safely to 200.
      for (const bad of ['abc', '0', '-5']) {
        const badRes = await app.request(
          `/api/machines?serverId=srv-full-neg&${MACHINE_LIST_MAX_ITEMS_QUERY}=${bad}`,
          { headers: daemonHeaders },
        );
        expect(badRes.status).toBe(200);
        expect(((await badRes.json()) as { machines: unknown[] }).machines).toHaveLength(200);
      }

      // Daemon configured with ?maxItems=2000 -> receives all 220 machines.
      const highDaemonRes = await app.request(
        `/api/machines?serverId=srv-full-neg&${MACHINE_LIST_MAX_ITEMS_QUERY}=2000`,
        { headers: daemonHeaders },
      );
      expect(highDaemonRes.status).toBe(200);
      expect(((await highDaemonRes.json()) as { machines: unknown[] }).machines).toHaveLength(220);

      // UI caller is not constrained by daemon query param -> receives all 220 with no truncation.
      const uiRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(uiRes.status).toBe(200);
      const uiBody = await uiRes.json() as { machines: unknown[] };
      expect(uiBody.machines).toHaveLength(220);
      expect(uiBody).not.toHaveProperty('truncated');

      // Account plugin limit (50) still wins when lower than daemon's declared maxItems (200).
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-neg-plugin',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        registerRoutes: () => {},
        resolveAccountMachineListLimit: async () => 50,
      });
      const cappedRes = await app.request(
        `/api/machines?serverId=srv-full-neg&${MACHINE_LIST_MAX_ITEMS_QUERY}=200`,
        { headers: daemonHeaders },
      );
      expect(cappedRes.status).toBe(200);
      expect(((await cappedRes.json()) as { machines: unknown[] }).machines).toHaveLength(50);
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('sorts equal-to-limit stale online rows by lease presence and scans remaining online rows by immutable id cursor even under concurrent flips to offline', async () => {
    const token = 'daemon-secret-lease-cap-test';
    const jwtKey = 'fixture-jwt-signing-key-padding-32';
    const now = Date.now();
    const staleHb = now - MACHINE_PRESENCE_STALENESS_MS - 30_000;
    const makeStaleRow = (id: string, nodeId: string, displayName: string, status = MACHINE_PRESENCE_STATUS.ONLINE, hb = staleHb) => ({
      id,
      node_id: nodeId,
      ref_name: id,
      display_name: displayName,
      os: 'linux',
      status,
      last_heartbeat_at: hb,
      exec_enabled: true,
      exec_granted: true,
      access_role: 'owner',
      access_source: 'owner',
      team_ids: [],
      team_names: [],
      created_at: now - 10_000,
    });
    let activeRows: ReturnType<typeof makeStaleRow>[] = [];
    let flipFirstOfflineOnSecondQuery = false;
    const leaseLookups = new Map<string, number>();
    const tier = (r: ReturnType<typeof makeStaleRow>) =>
      r.status === MACHINE_PRESENCE_STATUS.ONLINE && now - r.last_heartbeat_at < MACHINE_PRESENCE_STALENESS_MS
        ? 0
        : r.status === MACHINE_PRESENCE_STATUS.ONLINE
          ? 1
          : 2;
    const pageCalls: Array<{ limit: number; statusOnlineOnly: boolean; afterServerId: string | undefined; sql: string }> = [];
    const db = {
      queryOne: async (sql: string) => {
        const lower = sql.toLowerCase();
        if (lower.includes('from servers')) {
          return { owner_status: USER_STATUS.ACTIVE, id: 'srv-full-lease', token_hash: sha256Hex(token), user_id: 'user-lease', team_id: null, node_role: NODE_ROLE.FULL, revoked_at: null };
        }
        if (lower.includes('from users')) {
          return { id: 'user-lease', username: 'owner', status: USER_STATUS.ACTIVE, sessions_valid_after: 0 };
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        const lower = sql.toLowerCase();
        if (lower.includes('node_role') && lower.includes('controlled')) {
          if (flipFirstOfflineOnSecondQuery && pageCalls.length === 1) {
            // Simulate concurrent state change that previously caused OFFSET paging to skip srv-stale-live.
            flipFirstOfflineOnSecondQuery = false;
            const target = activeRows.find((r) => r.id === 'srv-stale-exp-1');
            if (target) target.status = MACHINE_PRESENCE_STATUS.OFFLINE;
          }
          const limit = typeof params[3] === 'number' ? params[3] : activeRows.length;
          const statusOnlineOnly = lower.includes("and s.status = 'online'");
          const afterServerId = lower.includes('and s.id >') && typeof params[6] === 'string' ? params[6] : undefined;
          // Assert contiguous PostgreSQL placeholder numbering matching params.length.
          const used = new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
          expect(used.size).toBe(params.length);
          for (let idx = 1; idx <= params.length; idx += 1) expect(used.has(idx)).toBe(true);
          pageCalls.push({ limit, statusOnlineOnly, afterServerId, sql });
          if (statusOnlineOnly) {
            return [...activeRows]
              .filter((r) => r.status === MACHINE_PRESENCE_STATUS.ONLINE && (afterServerId === undefined || r.id > afterServerId))
              .sort((a, b) => a.id.localeCompare(b.id))
              .slice(0, limit);
          }
          return [...activeRows]
            .sort((a, b) => tier(a) - tier(b) || a.display_name.localeCompare(b.display_name) || a.id.localeCompare(b.id))
            .slice(0, limit);
        }
        return [];
      },
      execute: async () => ({ changes: 1 }),
      exec: async () => {},
      close: async () => {},
    };
    const env = {
      DB: db,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    const app = buildApp(env);
    const uiHeaders = { Authorization: `Bearer ${signJwt({ sub: 'user-lease', type: 'web' }, jwtKey, 3600)}` };
    const prev = process.env[MACHINE_LIST_MAX_ITEMS_ENV];
    __setLoadedEnterpriseServerPluginForTests({
      name: 'test-presence-plugin',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes: () => {},
      presenceRouteStore: {
        recordLease: () => {},
        getRoute: async (serverId) => {
          leaseLookups.set(serverId, (leaseLookups.get(serverId) ?? 0) + 1);
          if (serverId === 'srv-stale-live') {
            return {
              serverId,
              nodeId: '3000000009',
              podId: 'pod-1',
              status: MACHINE_PRESENCE_STATUS.ONLINE,
              generation: 1,
              updatedAt: now - 5_000,
              ttlMs: 60_000,
            };
          }
          return null;
        },
      },
    });
    try {
      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '2';

      // Case A: Equal-to-limit (2 rows, maxItems=2), both DB stale-online;
      // alphabetically first lease is expired, second lease is live -> MUST return [online, offline].
      activeRows = [
        makeStaleRow('srv-stale-exp-first', '3000000001', 'aaa-expired'),
        makeStaleRow('srv-stale-live', '3000000009', 'zzz-live'),
      ];
      const equalRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(equalRes.status).toBe(200);
      const equalBody = await equalRes.json() as { machines: Array<{ serverId: string; online: boolean }> };
      expect(equalBody).not.toHaveProperty('truncated');
      expect(equalBody.machines.map((m) => m.serverId)).toEqual(['srv-stale-live', 'srv-stale-exp-first']);
      expect(equalBody.machines.map((m) => m.online)).toEqual([true, false]);

      // Case B: Over-limit with concurrent flip of first stale row -> offline between queries;
      // immutable s.id keyset scan MUST still discover and return srv-stale-live ahead of offline rows.
      leaseLookups.clear();
      pageCalls.length = 0;
      flipFirstOfflineOnSecondQuery = true;
      activeRows = [
        makeStaleRow('srv-offline', '3000000000', 'aaa-offline', MACHINE_PRESENCE_STATUS.OFFLINE, now),
        makeStaleRow('srv-stale-exp-1', '3000000002', 'bbb-stale-exp-1'),
        makeStaleRow('srv-stale-exp-2', '3000000003', 'ccc-stale-exp-2'),
        makeStaleRow('srv-stale-exp-3', '3000000004', 'ddd-stale-exp-3'),
        makeStaleRow('srv-stale-live', '3000000009', 'zzz-stale-live'),
      ];
      const pagedRes = await app.request('/api/machines', { headers: uiHeaders });
      expect(pagedRes.status).toBe(200);
      const pagedBody = await pagedRes.json() as {
        machines: Array<{ serverId: string; online: boolean }>;
        truncated?: boolean;
        maxItems?: number;
      };
      expect(pagedBody.truncated).toBe(true);
      expect(pagedBody.maxItems).toBe(2);
      expect(pagedBody.machines[0]).toMatchObject({ serverId: 'srv-stale-live', online: true });
      expect(pagedBody.machines[1]!.online).toBe(false);
      // Keyset scan uses immutable s.id cursor (never OFFSET over mutable online ordering).
      expect(pageCalls[0]!.sql).toContain("WHEN s.status = 'online' THEN 1 ELSE 2 END");
      expect(pageCalls[1]).toMatchObject({ limit: 2, statusOnlineOnly: true, afterServerId: undefined });
      expect(pageCalls[2]).toMatchObject({ limit: 2, statusOnlineOnly: true, afterServerId: 'srv-stale-exp-3' });
      expect(pageCalls.every((c) => !c.sql.toLowerCase().includes('offset'))).toBe(true);
      for (const count of leaseLookups.values()) expect(count).toBe(1);

      // Verify contiguous SQL placeholder binding across all 4 branches x 3 modes (normal, online-only page 1, online-only cursor).
      const assertContiguous = async (run: (captured: Array<{ sql: string; params: unknown[] }>) => Promise<unknown>) => {
        const captured: Array<{ sql: string; params: unknown[] }> = [];
        await run(captured);
        const listQuery = captured.at(-1)!;
        const used = new Set([...listQuery.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
        expect(used.size, listQuery.sql).toBe(listQuery.params.length);
        for (let idx = 1; idx <= listQuery.params.length; idx += 1) {
          expect(used.has(idx), `missing $${idx} in ${listQuery.sql}`).toBe(true);
        }
      };

      const stubFor = (captured: Array<{ sql: string; params: unknown[] }>, hasPrivateBlock = false) => ({
        queryOne: async (sql: string) => (hasPrivateBlock && sql.includes('server_private_device_blocks') ? { block_private_devices: true } : null),
        query: async (sql: string, params: unknown[] = []) => {
          captured.push({ sql, params });
          return hasPrivateBlock && sql.includes('machine_groups') ? [{ team_id: 'team-1' }] : [];
        },
      });

      for (const scanOpts of [
        { includeLeaseCandidates: true },
        { includeLeaseCandidates: true, statusOnlineOnly: true },
        { includeLeaseCandidates: true, statusOnlineOnly: true, afterServerId: 'srv-cursor' },
      ]) {
        await assertContiguous(async (c) => {
          await listAccessibleControlledMachines(stubFor(c) as never, 'user-lease', now, 2, false, scanOpts);
        });
        await assertContiguous(async (c) => {
          await listAccessibleControlledMachines(stubFor(c, true) as never, 'user-lease', now, 2, false, {
            excludePrivateOnSourceServerId: 'srv-src',
            ...scanOpts,
          });
        });
        await assertContiguous(async (c) => {
          await listHostCliControlledMachines(
            stubFor(c) as never,
            { enabled: true, mode: 'owner', ownerUserId: 'user-lease', authorizedTeamIds: [] } as never,
            2,
            now,
            scanOpts,
          );
        });
        await assertContiguous(async (c) => {
          await listHostCliControlledMachines(
            stubFor(c) as never,
            { enabled: true, mode: 'owner_and_teams', ownerUserId: 'user-lease', authorizedTeamIds: ['team-1'] } as never,
            2,
            now,
            scanOpts,
          );
        });
      }
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      if (prev === undefined) delete process.env[MACHINE_LIST_MAX_ITEMS_ENV];
      else process.env[MACHINE_LIST_MAX_ITEMS_ENV] = prev;
    }
  });
});
