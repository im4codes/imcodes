/**
 * Real PostgreSQL integration tests for server and controlled-node remarks
 * (`140_server_remark.sql`, `GET/PATCH /api/server/:id/remark`, `GET /api/machines`,
 * `POST /api/machines/:serverId/remark`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createHash, randomBytes } from 'node:crypto';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser } from '../src/db/queries.js';
import { serverRoutes } from '../src/routes/server.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { signJwt } from '../src/security/crypto.js';
import { generateControlledNodeId } from '../src/services/controlled-node-identity.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { DAEMON_MACHINE_LIST_SENT_KEYS, NODE_ROLE } from '../../shared/remote-exec.js';
import { SERVER_REMARK_ERROR } from '../../shared/server-remark.js';

let db: Database;
const hex = (n: number) => randomBytes(n).toString('hex');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const KEY = 'server-remark-integration-signing-key-0123456789';
const tag = hex(3);

const ACTORS = ['owner', 'participant', 'groupAdmin', 'stranger'] as const;
type ActorName = (typeof ACTORS)[number];
const userIds = {} as Record<ActorName, string>;
let teamId = '';

function app() {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    (c as unknown as { env: unknown }).env = {
      DB: db,
      JWT_SIGNING_KEY: KEY,
      SERVER_URL: 'https://relay.example',
    };
    await next();
  });
  hono.route('/api/server', serverRoutes);
  hono.route('/api/machines', machinesRoutes);
  return hono;
}

const asUser = (name: ActorName) => ({
  authorization: `Bearer ${signJwt({ sub: userIds[name], type: 'web' }, KEY, 3600)}`,
  'content-type': 'application/json',
});

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
  for (const name of ACTORS) {
    userIds[name] = `u_rem_${name}_${tag}`;
    await createUser(db, userIds[name]);
  }
  teamId = `t_rem_${tag}`;
  await db.execute(
    'INSERT INTO teams (id, name, owner_id, created_at) VALUES ($1,$2,$3,$4)',
    [teamId, 'remark-ops', userIds.owner, Date.now()],
  );
  await db.execute(
    'INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1,$2,$3,$4)',
    [teamId, userIds.groupAdmin, 'admin', Date.now()],
  );
});

afterAll(async () => {
  await db.close();
});

describe('server & controlled-node remark PG integration', () => {
  it('applies 140_server_remark migration and enforces owner-only PATCH/GET /api/server/:id/remark', async () => {
    const col = await db.queryOne<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'servers' AND column_name = 'remark'`,
    );
    expect(col?.column_name).toBe('remark');

    const srvId = `srv_${hex(5)}`;
    const daemonToken = `tok_${hex(12)}`;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, last_heartbeat_at)
       VALUES ($1,$2,'Main Daemon',$3,'online',$4,$5,$4)`,
      [srvId, userIds.owner, sha(daemonToken), Date.now(), NODE_ROLE.FULL],
    );
    await db.execute(
      `INSERT INTO server_shares (id, server_id, target_user_id, role, created_by, created_at, updated_at, exec_granted)
       VALUES ($1,$2,$3,'participant',$4,$5,$5,true)`,
      [hex(8), srvId, userIds.participant, userIds.owner, Date.now()],
    );

    const h = app();

    // Non-owner participant & groupAdmin/stranger are rejected (404).
    for (const actor of ['participant', 'groupAdmin', 'stranger'] as const) {
      const denied = await h.request(`/api/server/${srvId}/remark`, {
        method: 'PATCH',
        headers: asUser(actor),
        body: JSON.stringify({ remark: 'denied' }),
      });
      expect(denied.status, actor).toBe(404);
    }

    // >20 codepoints rejected cleanly without modifying DB.
    const invalid = await h.request(`/api/server/${srvId}/remark`, {
      method: 'PATCH',
      headers: asUser('owner'),
      body: JSON.stringify({ remark: '一二三四五六七八九十一二三四五六七八九十一' }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: SERVER_REMARK_ERROR });

    // Exactly 20 CJK codepoints persisted and returned via GET /api/server without altering name/id.
    const cjk20 = '测试主节点二十个字一二三四五六七八九十';
    const ok = await h.request(`/api/server/${srvId}/remark`, {
      method: 'PATCH',
      headers: asUser('owner'),
      body: JSON.stringify({ remark: `  ${cjk20}  ` }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, remark: cjk20 });

    const listRes = await h.request('/api/server', { headers: asUser('owner') });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { servers: Array<{ id: string; name: string; remark?: string }> };
    const found = listBody.servers.find((s) => s.id === srvId);
    expect(found).toMatchObject({ id: srvId, name: 'Main Daemon', remark: cjk20 });

    // Empty string clears remark back to NULL.
    const cleared = await h.request(`/api/server/${srvId}/remark`, {
      method: 'PATCH',
      headers: asUser('owner'),
      body: JSON.stringify({ remark: '   ' }),
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true, remark: null });
    const row = await db.queryOne<{ remark: string | null; name: string }>('SELECT name, remark FROM servers WHERE id = $1', [srvId]);
    expect(row).toEqual({ name: 'Main Daemon', remark: null });
  });

  it('persists controlled-node remark via rename ACL and hides remark from authenticated daemons on GET /api/machines', async () => {
    const fullId = `full_${hex(5)}`;
    const fullToken = `fulltok_${hex(12)}`;
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, last_heartbeat_at)
       VALUES ($1,$2,'Host Daemon',$3,'online',$4,$5,$4)`,
      [fullId, userIds.owner, sha(fullToken), Date.now(), NODE_ROLE.FULL],
    );

    const ctlId = `ctl_${hex(5)}`;
    const nodeId = generateControlledNodeId();
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, ref_name, display_name, os, node_id, last_heartbeat_at)
       VALUES ($1,$2,'ctl',$3,'online',$4,$5,true,$6,'Original Node','linux',$7,$4)`,
      [ctlId, userIds.owner, sha(hex(8)), Date.now(), NODE_ROLE.CONTROLLED, `ref-${hex(4)}`, nodeId],
    );
    await db.execute('INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1,$2,$3)', [ctlId, teamId, Date.now()]);

    const h = app();

    // Group admin can set remark; direct participant/stranger cannot.
    const groupRes = await h.request(`/api/machines/${ctlId}/remark`, {
      method: 'POST',
      headers: asUser('groupAdmin'),
      body: JSON.stringify({ remark: '  GPU\nWorker 01  ' }),
    });
    expect(groupRes.status).toBe(200);
    expect(await groupRes.json()).toEqual({ ok: true, remark: 'GPU Worker 01' });

    const strangerRes = await h.request(`/api/machines/${ctlId}/remark`, {
      method: 'POST',
      headers: asUser('stranger'),
      body: JSON.stringify({ remark: 'bad' }),
    });
    expect(strangerRes.status).toBe(404);

    // Browser GET /api/machines includes remark while preserving displayName, nodeId, refName.
    const browserRes = await h.request('/api/machines', { headers: asUser('owner') });
    expect(browserRes.status).toBe(200);
    const browserMachines = (await browserRes.json() as { machines: Array<Record<string, unknown>> }).machines;
    const browserCtl = browserMachines.find((m) => m.serverId === ctlId);
    expect(browserCtl).toMatchObject({
      serverId: ctlId,
      nodeId,
      displayName: 'Original Node',
      remark: 'GPU Worker 01',
    });

    // Authenticated daemon GET /api/machines MUST NOT receive remark (version-skew guard).
    const daemonRes = await h.request('/api/machines', {
      headers: daemonServerAuthHeaders({ serverId: fullId, token: fullToken }),
    });
    expect(daemonRes.status).toBe(200);
    const daemonMachines = (await daemonRes.json() as { machines: Array<Record<string, unknown>> }).machines;
    const daemonCtl = daemonMachines.find((m) => m.serverId === ctlId);
    expect(daemonCtl).toBeTruthy();
    expect('remark' in daemonCtl!).toBe(false);
    for (const key of Object.keys(daemonCtl!)) {
      expect((DAEMON_MACHINE_LIST_SENT_KEYS as readonly string[]).includes(key)).toBe(true);
    }
  });
});
