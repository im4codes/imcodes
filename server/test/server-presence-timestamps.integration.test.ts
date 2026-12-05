import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser, updateServerHeartbeat, updateServerStatus } from '../src/db/queries.js';
import { healthCheckCron } from '../src/cron/health-check.js';
import type { Env } from '../src/env.js';
import { listControlledMachines } from '../src/routes/machines.js';
import { MACHINE_PRESENCE_STALENESS_MS, NODE_ROLE, pickDaemonMachineListItem } from '../../shared/remote-exec.js';

let db: Database;
beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});
afterAll(async () => { await db.close(); });

async function newOwner() {
  const ownerId = randomUUID();
  await createUser(db, ownerId);
  return ownerId;
}

async function newNode(ownerId: string) {
  const id = randomUUID();
  return createServer(db, id, ownerId, id, 'test-token-hash', undefined, NODE_ROLE.CONTROLLED);
}

function state(id: string) {
  return db.queryOne<{
    status: string;
    last_heartbeat_at: number | null;
    last_online_at: number | null;
    last_offline_at: number | null;
    daemon_version: string | null;
    controlled_capabilities: string[];
    arch: string | null;
  }>('SELECT status, last_heartbeat_at, last_online_at, last_offline_at, daemon_version, controlled_capabilities, arch FROM servers WHERE id = $1', [id]);
}

describe('server presence timestamps', () => {
  it('backfills existing online/offline/never-connected and revoked nodes, tolerating partial DDL and replay', async () => {
    const schema = `imcodes_test_presence_${randomUUID().replaceAll('-', '')}`;
    try {
      await db.exec(`CREATE SCHEMA ${schema}`);
      await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path TO ${schema}`);
        await tx.exec(`
          CREATE TABLE servers (id TEXT PRIMARY KEY, created_at BIGINT, status TEXT, last_heartbeat_at BIGINT, revoked_at BIGINT);
          INSERT INTO servers VALUES
            ('online', 10, 'online', 100, NULL),
            ('offline', 10, 'offline', 200, NULL),
            ('never', 10, 'offline', NULL, NULL),
            ('revoked', 10, 'offline', 300, 400),
            ('known', 10, 'online', 500, NULL);
          ALTER TABLE servers ADD COLUMN last_online_at BIGINT;
          UPDATE servers SET last_online_at = 450 WHERE id = 'known';
        `);
        const sql = await readFile(new URL('../src/db/migrations/138_server_presence_timestamps.sql', import.meta.url), 'utf8');
        await tx.exec(sql);
        await tx.exec(sql);
        expect(await tx.query('SELECT id, created_at, revoked_at, last_online_at, last_offline_at FROM servers ORDER BY id')).toEqual([
          { id: 'known', created_at: 10, revoked_at: null, last_online_at: 450, last_offline_at: null },
          { id: 'never', created_at: 10, revoked_at: null, last_online_at: null, last_offline_at: null },
          { id: 'offline', created_at: 10, revoked_at: null, last_online_at: null, last_offline_at: 200 },
          { id: 'online', created_at: 10, revoked_at: null, last_online_at: 100, last_offline_at: null },
          { id: 'revoked', created_at: 10, revoked_at: 400, last_online_at: null, last_offline_at: 300 },
        ]);
      });
    } finally {
      await db.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it('tracks all heartbeat shapes, stale-pod guards, exact presence boundary and duplicate status updates', async () => {
    const { id } = await newNode(await newOwner());
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      expect(await state(id)).toMatchObject({ status: 'offline', last_online_at: null, last_offline_at: null });
      await updateServerHeartbeat(db, id, '2026.9.1-dev.1', ['cap.a'], 'x64');
      clock.mockReturnValue(start + 20_000);
      await updateServerHeartbeat(db, id);
      clock.mockReturnValue(start + 30_000);
      await updateServerHeartbeat(db, id, '2026.9.2-dev.1');
      expect(await state(id)).toMatchObject({
        status: 'online', last_online_at: start, last_heartbeat_at: start + 30_000, last_offline_at: null,
        daemon_version: '2026.9.2-dev.1', controlled_capabilities: ['cap.a'], arch: 'x64',
      });

      // A late write captured by a previous pod cannot move the timeline back.
      clock.mockReturnValue(start + 25_000);
      await updateServerHeartbeat(db, id, '2026.1.1-dev.1', [], 'arm64');
      expect(await state(id)).toMatchObject({
        last_online_at: start, last_heartbeat_at: start + 30_000, daemon_version: '2026.9.2-dev.1',
        controlled_capabilities: ['cap.a'], arch: 'x64',
      });

      const offlineAt = start + 40_000;
      await updateServerStatus(db, id, 'offline', offlineAt);
      await updateServerStatus(db, id, 'offline', offlineAt + 1_000);
      expect(await state(id)).toMatchObject({ status: 'offline', last_online_at: start, last_offline_at: offlineAt });

      const reconnectAt = offlineAt + 2_000;
      clock.mockReturnValue(reconnectAt);
      await updateServerHeartbeat(db, id);
      clock.mockReturnValue(reconnectAt + MACHINE_PRESENCE_STALENESS_MS - 1);
      await updateServerHeartbeat(db, id);
      expect(await state(id)).toMatchObject({ last_online_at: reconnectAt, last_offline_at: offlineAt });

      // The API considers elapsed == 90s stale, so the next period starts here
      // even if the ten-minute health check has not transitioned the DB row.
      const staleReconnect = reconnectAt + 2 * MACHINE_PRESENCE_STALENESS_MS - 1;
      clock.mockReturnValue(staleReconnect);
      await updateServerHeartbeat(db, id, '2026.9.2-dev.1');
      expect(await state(id)).toMatchObject({ last_online_at: staleReconnect, last_offline_at: offlineAt });

      await updateServerStatus(db, id, 'offline', staleReconnect + 1);
      await updateServerStatus(db, id, 'online', staleReconnect + 2);
      await updateServerStatus(db, id, 'online', staleReconnect + 3);
      expect(await state(id)).toMatchObject({
        status: 'online', last_online_at: staleReconnect + 2, last_offline_at: staleReconnect + 1,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('health check records the last observed time once, falling back to now if no heartbeat is known', async () => {
    const ownerId = await newOwner();
    const timedOut = await newNode(ownerId);
    const missing = await newNode(ownerId);
    const healthy = await newNode(ownerId);
    const now = Date.now();
    const old = now - 10 * 60_000 - 1;
    await db.execute("UPDATE servers SET status = 'online', last_online_at = $2, last_heartbeat_at = $3 WHERE id = $1", [timedOut.id, old - 1000, old]);
    await db.execute("UPDATE servers SET status = 'online' WHERE id = $1", [missing.id]);
    await db.execute("UPDATE servers SET status = 'online', last_online_at = $2, last_heartbeat_at = $2 WHERE id = $1", [healthy.id, now]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await healthCheckCron({ DB: db } as Env);
      clock.mockReturnValue(now + 1_000);
      await healthCheckCron({ DB: db } as Env);
    } finally {
      clock.mockRestore();
    }
    expect(await state(timedOut.id)).toMatchObject({ status: 'offline', last_online_at: old - 1000, last_offline_at: old });
    expect(await state(missing.id)).toMatchObject({ status: 'offline', last_offline_at: now });
    expect(await state(healthy.id)).toMatchObject({ status: 'online', last_online_at: now, last_offline_at: null });
  });

  it('projects bound time and active-duration timestamp for fresh, stale and legacy machines without changing the daemon DTO', async () => {
    const ownerId = await newOwner();
    const online = await newNode(ownerId);
    const stale = await newNode(ownerId);
    const offline = await newNode(ownerId);
    const legacy = await newNode(ownerId);
    const never = await newNode(ownerId);
    const now = Date.now();
    const staleHb = now - MACHINE_PRESENCE_STALENESS_MS;
    await db.execute("UPDATE servers SET status = 'online', last_heartbeat_at = $2, last_online_at = $3, last_offline_at = $4 WHERE id = $1", [online.id, now - 1, now - 100, now - 200]);
    await db.execute("UPDATE servers SET status = 'online', last_heartbeat_at = $2, last_online_at = $3, last_offline_at = $4 WHERE id = $1", [stale.id, staleHb, staleHb - 100, staleHb - 500]);
    await db.execute("UPDATE servers SET status = 'offline', last_heartbeat_at = $2, last_offline_at = $3 WHERE id = $1", [offline.id, now - 500, now - 400]);
    await db.execute("UPDATE servers SET status = 'online', last_heartbeat_at = $2 WHERE id = $1", [legacy.id, now - 1]);
    const { machines } = await listControlledMachines(db, ownerId, now);
    const byId = new Map(machines.map(m => [m.serverId, m]));
    expect(byId.get(online.id)).toMatchObject({ online: true, boundAtMs: online.created_at, onlineSinceMs: now - 100, lastOfflineAtMs: now - 200 });
    expect(byId.get(stale.id)).toMatchObject({ online: false, lastOfflineAtMs: staleHb });
    expect(byId.get(stale.id)).not.toHaveProperty('onlineSinceMs');
    expect(byId.get(offline.id)).toMatchObject({ online: false, lastOfflineAtMs: now - 400 });
    expect(byId.get(offline.id)).not.toHaveProperty('onlineSinceMs');
    expect(byId.get(legacy.id)).toMatchObject({ online: true, onlineSinceMs: now - 1 });
    expect(byId.get(legacy.id)).not.toHaveProperty('lastOfflineAtMs');
    expect(byId.get(never.id)).toMatchObject({ online: false, boundAtMs: never.created_at });
    expect(byId.get(never.id)).not.toHaveProperty('lastOfflineAtMs');
    for (const m of machines) {
      const picked = pickDaemonMachineListItem(m);
      expect(picked).not.toHaveProperty('boundAtMs');
      expect(picked).not.toHaveProperty('onlineSinceMs');
      expect(picked).not.toHaveProperty('lastOfflineAtMs');
    }
  });
});
