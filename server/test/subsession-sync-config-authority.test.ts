import { describe, expect, it, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import type { DbSubSession } from '../src/db/queries.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { SUBSESSION_CREATED_BATCH_MSG, SUBSESSION_SYNC_BATCH_MSG } from '../../shared/scale-limits.js';

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: any, next: any) => {
    c.set('userId', 'owner-1');
    c.set('role', 'owner');
    return next();
  },
  resolveServerRole: vi.fn().mockResolvedValue('owner'),
  resolveServerMembershipRole: vi.fn().mockResolvedValue('owner'),
}));

vi.mock('../src/routes/share-http-auth.js', () => ({
  resolveServerMemberAccessOrShareDeny: vi.fn().mockResolvedValue({ ok: true, role: 'owner' }),
  resolveHttpShareAccess: vi.fn().mockResolvedValue({ actor: { kind: 'server-member', membership: 'owner' } }),
  resolveHttpShareAccessForCoveredSession: vi.fn().mockResolvedValue({ actor: { kind: 'server-member', membership: 'owner' } }),
}));

import { subSessionRoutes } from '../src/routes/sub-sessions.js';
import { WsBridge } from '../src/ws/bridge.js';
import { handleWebCommand } from '../../src/daemon/command-handler.js';
import type { ServerLink } from '../../src/daemon/server-link.js';
import { getSession, listSessions, removeSession, upsertSession } from '../../src/store/session-store.js';

class MockWs extends EventEmitter {
  readyState = 1;
  OPEN = 1;
  bufferedAmount = 0;
  sentFrames: string[] = [];
  send(data: string): void {
    this.sentFrames.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.emit('close', 1000, Buffer.from(''));
  }
  ping(): void {}
}

/**
 * Stateful in-memory DB adapter faithfully executing the SQL semantics of
 * `createSubSession`, `createSubSessionsBatch`, `updateSubSession`,
 * `getSubSessionById`, `getSubSessionsByIds`, and `getSubSessionsByServer`.
 */
function createStatefulSubSessionDb(
  serverId: string,
  tokenHash: string,
  opts?: {
    dropSingleReturning?: () => boolean;
    omitBatchReturningId?: () => string | null;
    onBeforeUpdateSubSession?: (args: { id: string; sql: string }) => Promise<void> | void;
  },
): {
  db: Database;
  rows: Map<string, DbSubSession>;
} {
  const rows = new Map<string, DbSubSession>();

  const applyConflictUpsert = (
    incoming: {
      id: string;
      serverId: string;
      type: string;
      shellBin: string | null;
      cwd: string | null;
      label: string | null;
      ccSessionId: string | null;
      geminiSessionId: string | null;
      parentSession: string | null;
      runtimeType: string | null;
      providerId: string | null;
      providerSessionId: string | null;
      description: string | null;
      createdAt: number;
      updatedAt: number;
      ccPresetId: string | null;
      requestedModel: string | null;
      activeModel: string | null;
      effort: string | null;
      transportConfig: Record<string, unknown>;
      executionCloneMetadata: Record<string, unknown> | null;
    },
  ): DbSubSession => {
    const existing = rows.get(incoming.id);
    if (!existing) {
      const inserted: DbSubSession = {
        id: incoming.id,
        server_id: incoming.serverId,
        type: incoming.type,
        shell_bin: incoming.shellBin,
        cwd: incoming.cwd,
        label: incoming.label,
        closed_at: null,
        created_at: incoming.createdAt,
        updated_at: incoming.updatedAt,
        cc_session_id: incoming.ccSessionId,
        gemini_session_id: incoming.geminiSessionId,
        parent_session: incoming.parentSession,
        sort_order: null,
        runtime_type: incoming.runtimeType,
        provider_id: incoming.providerId,
        provider_session_id: incoming.providerSessionId,
        description: incoming.description,
        cc_preset_id: incoming.ccPresetId,
        requested_model: incoming.requestedModel,
        active_model: incoming.activeModel,
        effort: incoming.effort,
        transport_config: incoming.transportConfig,
        execution_clone_metadata: incoming.executionCloneMetadata,
      };
      rows.set(incoming.id, inserted);
      return inserted;
    }

    const nextUpdatedAt = Math.max(
      existing.updated_at + 1,
      incoming.updatedAt,
    );
    const updated: DbSubSession = {
      ...existing,
      type: incoming.type,
      shell_bin: incoming.shellBin,
      cwd: incoming.cwd,
      label: incoming.label ?? existing.label,
      closed_at: null,
      cc_session_id: incoming.ccSessionId ?? existing.cc_session_id,
      gemini_session_id: incoming.geminiSessionId ?? existing.gemini_session_id,
      parent_session: incoming.parentSession ?? existing.parent_session,
      runtime_type: incoming.runtimeType ?? existing.runtime_type,
      provider_id: incoming.providerId ?? existing.provider_id,
      provider_session_id: incoming.providerSessionId ?? existing.provider_session_id,
      description: incoming.description ?? existing.description,
      updated_at: nextUpdatedAt,
      cc_preset_id: incoming.ccPresetId ?? existing.cc_preset_id,
      requested_model: incoming.requestedModel ?? existing.requested_model,
      active_model: incoming.activeModel ?? existing.active_model,
      effort: incoming.effort ?? existing.effort,
      // Existing sub_sessions.transport_config is ALWAYS preserved on sync conflict.
      transport_config: existing.transport_config as Record<string, unknown>,
      execution_clone_metadata: incoming.executionCloneMetadata,
    };
    rows.set(incoming.id, updated);
    return updated;
  };

  const parseSubSessionParams = (params: unknown[], offset = 0) => ({
    id: String(params[offset]),
    serverId: String(params[offset + 1]),
    type: String(params[offset + 2]),
    shellBin: params[offset + 3] as string | null,
    cwd: params[offset + 4] as string | null,
    label: params[offset + 5] as string | null,
    ccSessionId: params[offset + 6] as string | null,
    geminiSessionId: params[offset + 7] as string | null,
    parentSession: params[offset + 8] as string | null,
    runtimeType: params[offset + 9] as string | null,
    providerId: params[offset + 10] as string | null,
    providerSessionId: params[offset + 11] as string | null,
    description: params[offset + 12] as string | null,
    createdAt: Number(params[offset + 13]),
    updatedAt: Number(params[offset + 14]),
    ccPresetId: params[offset + 15] as string | null,
    requestedModel: params[offset + 16] as string | null,
    activeModel: params[offset + 17] as string | null,
    effort: params[offset + 18] as string | null,
    transportConfig: JSON.parse(String(params[offset + 19])) as Record<string, unknown>,
    executionCloneMetadata: params[offset + 20] == null ? null : JSON.parse(String(params[offset + 20])) as Record<string, unknown>,
  });

  const db = {
    queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
      if (sql.includes('token_hash')) {
        return { token_hash: tokenHash, owner_status: 'active', node_role: 'full', user_id: 'owner-1', revoked_at: null } as T;
      }
      if (sql.includes('INSERT INTO sub_sessions') && sql.includes('RETURNING')) {
        const upserted = applyConflictUpsert(parseSubSessionParams(params, 0));
        if (opts?.dropSingleReturning?.()) return null;
        return { ...upserted } as T;
      }
      if (sql.startsWith('SELECT * FROM sub_sessions WHERE id = $1 AND server_id = $2')) {
        const id = String(params[0]);
        const row = rows.get(id);
        return (row && row.server_id === params[1] ? { ...row } : null) as T | null;
      }
      if (sql.startsWith('UPDATE sub_sessions SET ') && sql.includes('RETURNING updated_at')) {
        const id = String(params[params.length - 2]);
        const srv = String(params[params.length - 1]);
        await opts?.onBeforeUpdateSubSession?.({ id, sql });
        const existing = rows.get(id);
        if (!existing || existing.server_id !== srv) return null;
        const setClause = sql.slice('UPDATE sub_sessions SET '.length, sql.indexOf(' WHERE '));
        const assignments = setClause.split(/,\s*(?=[a-z_]+\s*=)/i).map((s) => s.trim());
        const next: DbSubSession = { ...existing };
        for (const a of assignments) {
          const match = a.match(/\$(\d+)/);
          if (!match) continue;
          const val = params[Number(match[1]) - 1];
          if (a.startsWith('transport_config')) {
            next.transport_config = JSON.parse(String(val));
          } else if (a.startsWith('updated_at')) {
            next.updated_at = Math.max(existing.updated_at + 1, Number(val));
          } else if (a.startsWith('label')) {
            next.label = val as string | null;
          } else if (a.startsWith('cc_preset_id')) {
            next.cc_preset_id = val as string | null;
          } else if (a.startsWith('requested_model')) {
            next.requested_model = val as string | null;
          } else if (a.startsWith('active_model')) {
            next.active_model = val as string | null;
          }
        }
        rows.set(id, next);
        return { updated_at: next.updated_at } as T;
      }
      return null;
    },
    query: async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
      if (sql.includes('INSERT INTO sub_sessions') && sql.includes('RETURNING')) {
        const omitId = opts?.omitBatchReturningId?.() ?? null;
        const returned: Array<{ id: string; transport_config: Record<string, unknown>; updated_at: number }> = [];
        for (let offset = 0; offset < params.length; offset += 21) {
          const upserted = applyConflictUpsert(parseSubSessionParams(params, offset));
          if (omitId && upserted.id === omitId) continue;
          returned.push({
            id: upserted.id,
            transport_config: upserted.transport_config as Record<string, unknown>,
            updated_at: upserted.updated_at,
          });
        }
        return returned as T[];
      }
      if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND closed_at IS NULL')) {
        return Array.from(rows.values())
          .filter((r) => r.server_id === params[0] && r.closed_at == null)
          .map((r) => ({ ...r })) as T[];
      }
      if (sql.includes('FROM sub_sessions WHERE server_id = $1 AND id IN')) {
        const wanted = new Set(params.slice(1).map(String));
        return Array.from(rows.values())
          .filter((r) => r.server_id === params[0] && wanted.has(r.id))
          .map((r) => ({ ...r })) as T[];
      }
      return [];
    },
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO sub_sessions')) {
        for (let offset = 0; offset < params.length; offset += 21) {
          applyConflictUpsert(parseSubSessionParams(params, offset));
        }
        return { changes: Math.max(1, Math.floor(params.length / 21)) };
      }
      return { changes: 0 };
    },
    exec: async () => {},
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
    close: () => {},
  } as unknown as Database;

  return { db, rows };
}

describe('sub-session config authority across HTTP PATCH, delayed sync/batch, browser broadcast, and REST read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const s of listSessions()) removeSession(s.name);
  });

  it('keeps HTTP PATCH config B (and explicit clear {}) across delayed stale/unversioned subsession.sync and subsession.sync.batch while still creating new rows', async () => {
    const serverId = `srv-auth-${Date.now()}`;
    const tokenHash = createHash('sha256').update('tok-auth').digest('hex');
    const { db } = createStatefulSubSessionDb(serverId, tokenHash);
    const bridge = WsBridge.get(serverId);
    const env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
      BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'test',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      DATABASE_URL: '',
    } as Env;

    const app = new Hono();
    app.use('/api/server/*', async (c, next) => {
      (c as any).env = { DB: db };
      return next();
    });
    app.route('/api/server', subSessionRoutes);

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db, env);
    daemonWs.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token: 'tok-auth', serverId })));
    await new Promise((r) => setTimeout(r, 25));

    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'owner-1', db);
    browserWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.rebuild_all',
      subSessions: [],
      supportsCreatedBatch: true,
    })));

    // 1. Create initial sub-sessions (single, cleared-explicit, batch-stale, batch-unversioned) with config A.
    const createSub = async (label: string) => {
      const res = await app.request(`/api/server/${serverId}/sub-sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'qwen',
          cwd: '/proj',
          label,
          parent_session: 'deck_proj_brain',
          transport_config: { customFlag: 'config-A' },
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json() as { id: string }).id;
    };

    const idSingle = await createSub('single');
    const idCleared = await createSub('cleared');
    const idBatchStale = await createSub('batch-stale');
    const idBatchUnver = await createSub('batch-unver');

    // Seed matching daemon store records (initial config A) and wire real handleWebCommand.
    for (const [id, label] of [
      [idSingle, 'single'],
      [idCleared, 'cleared'],
      [idBatchStale, 'batch-stale'],
      [idBatchUnver, 'batch-unver'],
    ] as const) {
      upsertSession({
        name: `deck_sub_${id}`,
        projectName: 'proj',
        role: 'w1',
        agentType: 'qwen',
        runtimeType: 'transport',
        providerId: 'qwen',
        providerSessionId: `prov-${id}`,
        projectDir: '/proj',
        parentSession: 'deck_proj_brain',
        label,
        state: 'idle',
        transportConfig: { customFlag: 'config-A' },
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    const daemonOutbound: Array<Record<string, unknown>> = [];
    const daemonLink = {
      send: (msg: Record<string, unknown>) => daemonOutbound.push(msg),
      supportsIncognitoSessions: () => true,
    } as unknown as ServerLink;

    // 2. Explicit HTTP PATCH updates them to config B (and `{}` for idCleared), then relay
    //    the bridge-emitted SUBSESSION_UPDATE_TRANSPORT_CONFIG commands into real daemon handleWebCommand.
    const patchSub = async (id: string, transportConfig: Record<string, unknown>) => {
      const res = await app.request(`/api/server/${serverId}/sub-sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transportConfig }),
      });
      expect(res.status).toBe(200);
    };

    await patchSub(idSingle, { customFlag: 'config-B-single' });
    await patchSub(idCleared, {});
    await patchSub(idBatchStale, { customFlag: 'config-B-batch' });
    await patchSub(idBatchUnver, { customFlag: 'config-B-unver' });

    const daemonRelayedUpdates = daemonWs.sentFrames
      .map((f) => JSON.parse(f) as Record<string, unknown>)
      .filter((f) => f.type === DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG);
    for (const relayedCmd of daemonRelayedUpdates) {
      handleWebCommand(relayedCmd, daemonLink);
    }
    await vi.waitFor(() => {
      expect(getSession(`deck_sub_${idSingle}`)?.transportConfig).toEqual({ customFlag: 'config-B-single' });
      expect(getSession(`deck_sub_${idCleared}`)?.transportConfig).toEqual({});
      expect(getSession(`deck_sub_${idBatchStale}`)?.transportConfig).toEqual({ customFlag: 'config-B-batch' });
      expect(getSession(`deck_sub_${idBatchUnver}`)?.transportConfig).toEqual({ customFlag: 'config-B-unver' });
    });
    const patchVersionSingle = daemonRelayedUpdates.find((f) => f.sessionName === `deck_sub_${idSingle}`)?.configVersion as number;
    const patchVersionBatch = daemonRelayedUpdates.find((f) => f.sessionName === `deck_sub_${idBatchStale}`)?.configVersion as number;
    expect(patchVersionSingle).toBeGreaterThan(0);
    expect(patchVersionBatch).toBeGreaterThan(0);

    // 3. Delayed single `subsession.sync` (older version & unversioned) carrying stale config A arrives.
    browserWs.sentFrames = [];
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.sync',
      id: idSingle,
      sessionType: 'qwen',
      cwd: '/proj',
      label: 'single-meta-updated',
      parentSession: 'deck_proj_brain',
      transportConfig: { customFlag: 'config-A' },
      transportConfigVersion: patchVersionSingle - 1,
      state: 'idle',
    })));
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.sync',
      id: idCleared,
      sessionType: 'qwen',
      cwd: '/proj',
      label: 'cleared-meta-updated',
      parentSession: 'deck_proj_brain',
      transportConfig: { customFlag: 'config-A' },
      state: 'idle',
    })));

    await vi.waitFor(() => {
      const created = browserWs.sentFrames
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .filter((f) => f.type === 'subsession.created');
      expect(created.some((f) => f.id === idSingle)).toBe(true);
      expect(created.some((f) => f.id === idCleared)).toBe(true);
    });

    const singleFrames = browserWs.sentFrames
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .filter((f) => f.type === 'subsession.created');
    const broadcastSingle = singleFrames.find((f) => f.id === idSingle)!;
    const broadcastCleared = singleFrames.find((f) => f.id === idCleared)!;
    expect(broadcastSingle.label).toBe('single-meta-updated');
    expect(broadcastSingle.transportConfig).toEqual({ customFlag: 'config-B-single' });
    expect(broadcastCleared.label).toBe('cleared-meta-updated');
    expect(broadcastCleared.transportConfig).toEqual({});

    // 4. Delayed `subsession.sync.batch` carrying stale A (older version + unversioned) AND a brand-new daemon sub-session.
    browserWs.sentFrames = [];
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: SUBSESSION_SYNC_BATCH_MSG,
      items: [
        {
          id: idBatchStale,
          sessionType: 'qwen',
          cwd: '/proj',
          label: 'batch-stale-meta',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'config-A' },
          transportConfigVersion: patchVersionBatch - 1,
          state: 'idle',
        },
        {
          id: idBatchUnver,
          sessionType: 'qwen',
          cwd: '/proj',
          label: 'batch-unver-meta',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'config-A' },
          state: 'idle',
        },
        {
          id: 'fresh-legacy-daemon-sub',
          sessionType: 'qwen',
          cwd: '/proj',
          label: 'fresh-sub',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'initial-from-daemon' },
          state: 'idle',
        },
      ],
    })));

    await vi.waitFor(() => {
      const batches = browserWs.sentFrames
        .map((s) => JSON.parse(s) as { type: string; items?: Array<Record<string, unknown>> })
        .filter((f) => f.type === SUBSESSION_CREATED_BATCH_MSG);
      expect(batches).toHaveLength(1);
    });

    const batchItems = (JSON.parse(browserWs.sentFrames.at(-1)!) as { items: Array<Record<string, unknown>> }).items;
    expect(batchItems.find((i) => i.id === idBatchStale)?.transportConfig).toEqual({ customFlag: 'config-B-batch' });
    expect(batchItems.find((i) => i.id === idBatchUnver)?.transportConfig).toEqual({ customFlag: 'config-B-unver' });
    expect(batchItems.find((i) => i.id === 'fresh-legacy-daemon-sub')?.transportConfig).toEqual({ customFlag: 'initial-from-daemon' });

    // 5. Re-read REST GET /sub-sessions: persisted DB rows & versions match the authoritative broadcasts (never config-A).
    const getRes = await app.request(`/api/server/${serverId}/sub-sessions`);
    expect(getRes.status).toBe(200);
    const { subSessions } = await getRes.json() as { subSessions: DbSubSession[] };
    const byId = new Map(subSessions.map((s) => [s.id, s] as const));

    expect(byId.get(idSingle)?.transport_config).toEqual({ customFlag: 'config-B-single' });
    expect(byId.get(idSingle)?.updated_at).toBe(broadcastSingle.transportConfigVersion);
    expect(byId.get(idCleared)?.transport_config).toEqual({});
    expect(byId.get(idCleared)?.updated_at).toBe(broadcastCleared.transportConfigVersion);
    expect(byId.get(idBatchStale)?.transport_config).toEqual({ customFlag: 'config-B-batch' });
    expect(byId.get(idBatchStale)?.updated_at).toBe(batchItems.find((i) => i.id === idBatchStale)?.transportConfigVersion);
    expect(byId.get(idBatchUnver)?.transport_config).toEqual({ customFlag: 'config-B-unver' });
    expect(byId.get(idBatchUnver)?.updated_at).toBe(batchItems.find((i) => i.id === idBatchUnver)?.transportConfigVersion);
    expect(byId.get('fresh-legacy-daemon-sub')?.transport_config).toEqual({ customFlag: 'initial-from-daemon' });

    // 6. Drive reconnect `subsession.rebuild_all` from REST rows (plus an unversioned stale browser
    //    projection carrying config-A) through real WsBridge -> real daemon handleWebCommand.
    daemonWs.sentFrames = [];
    daemonOutbound.length = 0;
    const rebuildPayload = [idSingle, idCleared, idBatchStale, idBatchUnver].map((id) => {
      const row = byId.get(id)!;
      return {
        id,
        type: row.type,
        cwd: row.cwd,
        parentSession: row.parent_session,
        transportConfig: row.transport_config as Record<string, unknown>,
        transportConfigVersion: row.updated_at,
      };
    });
    browserWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.rebuild_all',
      subSessions: [
        ...rebuildPayload,
        // Simulate another stale legacy client omitting version while replaying old config A:
        {
          id: idBatchStale,
          type: 'qwen',
          cwd: '/proj',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'config-A' },
        },
      ],
      supportsCreatedBatch: true,
    })));
    const relayedRebuilds = daemonWs.sentFrames
      .map((f) => JSON.parse(f) as Record<string, unknown>)
      .filter((f) => f.type === 'subsession.rebuild_all');
    expect(relayedRebuilds).toHaveLength(1);
    handleWebCommand(relayedRebuilds[0]!, daemonLink);

    await vi.waitFor(() => {
      expect(daemonOutbound.some((f) => f.type === SUBSESSION_SYNC_BATCH_MSG || f.type === 'subsession.sync')).toBe(true);
    });
    expect(getSession(`deck_sub_${idSingle}`)?.transportConfig).toEqual({ customFlag: 'config-B-single' });
    expect(getSession(`deck_sub_${idCleared}`)?.transportConfig).toEqual({});
    expect(getSession(`deck_sub_${idBatchStale}`)?.transportConfig).toEqual({ customFlag: 'config-B-batch' });
    expect(getSession(`deck_sub_${idBatchUnver}`)?.transportConfig).toEqual({ customFlag: 'config-B-unver' });

    // 7. Even a strictly newer transportConfigVersion in single or batch sync CANNOT overwrite
    //    existing sub_sessions.transport_config (nor resurrect cleared {}); only explicit HTTP PATCH writes config.
    browserWs.sentFrames = [];
    const newerVersion = (byId.get(idSingle)?.updated_at ?? 0) + 10_000;
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.sync',
      id: idSingle,
      sessionType: 'qwen',
      cwd: '/proj',
      label: 'high-ver-sync-single',
      parentSession: 'deck_proj_brain',
      transportConfig: { customFlag: 'uninvited-sync-C' },
      transportConfigVersion: newerVersion,
      state: 'idle',
    })));
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: SUBSESSION_SYNC_BATCH_MSG,
      items: [
        {
          id: idCleared,
          sessionType: 'qwen',
          cwd: '/proj',
          label: 'high-ver-sync-cleared',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'uninvited-sync-C' },
          transportConfigVersion: 999_999_999,
          state: 'idle',
        },
        {
          id: idBatchStale,
          sessionType: 'qwen',
          cwd: '/proj',
          label: 'high-ver-sync-batch',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'uninvited-sync-C' },
          transportConfigVersion: 999_999_999,
          state: 'idle',
        },
      ],
    })));
    await vi.waitFor(() => {
      const frames = browserWs.sentFrames.map((s) => JSON.parse(s) as { type: string; id?: string; items?: Array<{ id: string }> });
      const gotSingle = frames.some((f) => f.type === 'subsession.created' && f.id === idSingle);
      const gotBatch = frames.some((f) => f.type === SUBSESSION_CREATED_BATCH_MSG && f.items?.some((i) => i.id === idCleared));
      expect(gotSingle && gotBatch).toBe(true);
    });

    const highVerSingleBroadcast = browserWs.sentFrames
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((f) => f.type === 'subsession.created' && f.id === idSingle)!;
    const highVerBatchItems = browserWs.sentFrames
      .map((s) => JSON.parse(s) as { type: string; items?: Array<Record<string, unknown>> })
      .find((f) => f.type === SUBSESSION_CREATED_BATCH_MSG)!.items!;
    expect(highVerSingleBroadcast.transportConfig).toEqual({ customFlag: 'config-B-single' });
    expect(highVerBatchItems.find((i) => i.id === idCleared)?.transportConfig).toEqual({});
    expect(highVerBatchItems.find((i) => i.id === idBatchStale)?.transportConfig).toEqual({ customFlag: 'config-B-batch' });

    const checkRes = await app.request(`/api/server/${serverId}/sub-sessions`);
    const { subSessions: afterHighVer } = await checkRes.json() as { subSessions: DbSubSession[] };
    expect(afterHighVer.find((s) => s.id === idSingle)?.transport_config).toEqual({ customFlag: 'config-B-single' });
    expect(afterHighVer.find((s) => s.id === idCleared)?.transport_config).toEqual({});
    expect(afterHighVer.find((s) => s.id === idBatchStale)?.transport_config).toEqual({ customFlag: 'config-B-batch' });

    // Explicit HTTP PATCH remains the sole way to change existing config to C:
    await patchSub(idSingle, { customFlag: 'config-C-explicit-patch' });
    const afterPatchRes = await app.request(`/api/server/${serverId}/sub-sessions`);
    const { subSessions: afterPatch } = await afterPatchRes.json() as { subSessions: DbSubSession[] };
    expect(afterPatch.find((s) => s.id === idSingle)?.transport_config).toEqual({ customFlag: 'config-C-explicit-patch' });
  });

  it('omits transportConfig and transportConfigVersion rather than broadcasting raw sync payload when RETURNING is absent', async () => {
    const serverId = `srv-noret-${Date.now()}`;
    const tokenHash = createHash('sha256').update('tok-noret').digest('hex');
    let dropSingle = false;
    let omitBatchId: string | null = null;
    const { db } = createStatefulSubSessionDb(serverId, tokenHash, {
      dropSingleReturning: () => dropSingle,
      omitBatchReturningId: () => omitBatchId,
    });
    const bridge = WsBridge.get(serverId);
    const env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
      BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'test',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      DATABASE_URL: '',
    } as Env;

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db, env);
    daemonWs.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token: 'tok-noret', serverId })));
    await new Promise((r) => setTimeout(r, 25));

    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'owner-1', db);
    browserWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.rebuild_all',
      subSessions: [],
      supportsCreatedBatch: true,
    })));
    browserWs.sentFrames = [];

    // 1. Single subsession.sync where RETURNING returns null: metadata still broadcasts, raw transportConfig/version MUST NOT leak.
    dropSingle = true;
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.sync',
      id: 'single-no-returning',
      sessionType: 'qwen',
      cwd: '/proj',
      label: 'no-returning-meta',
      parentSession: 'deck_proj_brain',
      transportConfig: { customFlag: 'raw-unconfirmed-single' },
      transportConfigVersion: 777,
      state: 'running',
    })));

    await vi.waitFor(() => {
      const f = browserWs.sentFrames
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .find((m) => m.type === 'subsession.created' && m.id === 'single-no-returning');
      expect(f).toBeDefined();
    });
    const singleBroadcast = browserWs.sentFrames
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((m) => m.type === 'subsession.created' && m.id === 'single-no-returning')!;
    expect(singleBroadcast.label).toBe('no-returning-meta');
    expect(singleBroadcast.state).toBe('running');
    expect('transportConfig' in singleBroadcast).toBe(false);
    expect('transportConfigVersion' in singleBroadcast).toBe(false);

    // 2. Partial batch RETURNING: confirmed item broadcasts DB config+version; unreturned item broadcasts metadata only.
    browserWs.sentFrames = [];
    omitBatchId = 'batch-missing-returning';
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: SUBSESSION_SYNC_BATCH_MSG,
      items: [
        {
          id: 'batch-confirmed',
          sessionType: 'qwen',
          cwd: '/proj',
          label: 'confirmed-meta',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'confirmed-config' },
          state: 'idle',
        },
        {
          id: 'batch-missing-returning',
          sessionType: 'qwen',
          cwd: '/proj',
          label: 'missing-returning-batch',
          parentSession: 'deck_proj_brain',
          transportConfig: { customFlag: 'raw-unconfirmed-batch' },
          transportConfigVersion: 888,
          state: 'idle',
        },
      ],
    })));

    await vi.waitFor(() => {
      expect(
        browserWs.sentFrames.some((s) => (JSON.parse(s) as { type: string }).type === SUBSESSION_CREATED_BATCH_MSG),
      ).toBe(true);
    });
    const batchBroadcast = browserWs.sentFrames
      .map((s) => JSON.parse(s) as { type: string; items?: Array<Record<string, unknown>> })
      .find((f) => f.type === SUBSESSION_CREATED_BATCH_MSG)!;
    const confirmedItem = batchBroadcast.items!.find((i) => i.id === 'batch-confirmed')!;
    const missingItem = batchBroadcast.items!.find((i) => i.id === 'batch-missing-returning')!;
    expect(confirmedItem.transportConfig).toEqual({ customFlag: 'confirmed-config' });
    expect(typeof confirmedItem.transportConfigVersion).toBe('number');
    expect(missingItem.label).toBe('missing-returning-batch');
    expect(missingItem.state).toBe('idle');
    expect('transportConfig' in missingItem).toBe(false);
    expect('transportConfigVersion' in missingItem).toBe(false);
  });

  it('never pairs stale upsert config A with newer metadata-clear updated_at when HTTP PATCH interleaves before metadata clear (single and batch)', async () => {
    const serverId = `srv-interleave-${Date.now()}`;
    const tokenHash = createHash('sha256').update('tok-interleave').digest('hex');
    let onClearHook: ((args: { id: string; sql: string }) => Promise<void> | void) | undefined;
    const { db, rows } = createStatefulSubSessionDb(serverId, tokenHash, {
      onBeforeUpdateSubSession: async (args) => {
        await onClearHook?.(args);
      },
    });
    const bridge = WsBridge.get(serverId);
    const env = {
      DB: db,
      JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
      BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'test',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      DATABASE_URL: '',
    } as Env;

    const app = new Hono();
    app.use('/api/server/*', async (c, next) => {
      (c as any).env = { DB: db };
      return next();
    });
    app.route('/api/server', subSessionRoutes);

    const daemonWs = new MockWs();
    bridge.handleDaemonConnection(daemonWs as never, db, env);
    daemonWs.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token: 'tok-interleave', serverId })));
    await new Promise((r) => setTimeout(r, 25));

    const browserWs = new MockWs();
    bridge.handleBrowserConnection(browserWs as never, 'owner-1', db);
    browserWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.rebuild_all',
      subSessions: [],
      supportsCreatedBatch: true,
    })));

    const createSub = async (label: string) => {
      const res = await app.request(`/api/server/${serverId}/sub-sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'claude-code-sdk',
          cwd: '/proj',
          label,
          parent_session: 'deck_proj_brain',
          cc_preset_id: 'PresetA',
          requested_model: 'model-a',
          transport_config: { customFlag: 'config-A' },
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json() as { id: string }).id;
    };

    const singleId = await createSub('interleave-single');
    const batchId = await createSub('interleave-batch');
    const interleavedPatchVersions = new Map<string, number>();

    const patchDuringClear = async (id: string) => {
      const res = await app.request(`/api/server/${serverId}/sub-sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transportConfig: { customFlag: 'concurrent-patch-B' } }),
      });
      expect(res.status).toBe(200);
      interleavedPatchVersions.set(id, rows.get(id)!.updated_at);
    };

    // 1) Single subsession.sync with explicit metadata clear (ccPresetId: null).
    // Between upsert RETURNING (which saw A/vUpsert) and explicitClear UPDATE, run concurrent PATCH (B/vPatch > vUpsert).
    browserWs.sentFrames = [];
    let singleHookFired = false;
    onClearHook = async ({ id, sql }) => {
      if (id === singleId && sql.includes('cc_preset_id =') && !singleHookFired) {
        singleHookFired = true;
        await patchDuringClear(singleId);
      }
    };
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: 'subsession.sync',
      id: singleId,
      sessionType: 'claude-code-sdk',
      cwd: '/proj',
      label: 'interleave-single',
      parentSession: 'deck_proj_brain',
      ccPresetId: null,
      transportConfig: { customFlag: 'config-A' },
      state: 'idle',
    })));

    await vi.waitFor(() => {
      const created = browserWs.sentFrames
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .find((f) => f.type === 'subsession.created' && f.id === singleId);
      expect(created).toBeDefined();
    });
    expect(singleHookFired).toBe(true);
    const singleBroadcast = browserWs.sentFrames
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((f) => f.type === 'subsession.created' && f.id === singleId)!;
    const patchVerSingle = interleavedPatchVersions.get(singleId)!;
    const clearVerSingle = rows.get(singleId)!.updated_at;
    expect(clearVerSingle).toBeGreaterThan(patchVerSingle);
    expect(singleBroadcast.transportConfig).toEqual({ customFlag: 'config-A' });
    expect(Number(singleBroadcast.transportConfigVersion)).toBeLessThan(patchVerSingle);
    expect(rows.get(singleId)!.transport_config).toEqual({ customFlag: 'concurrent-patch-B' });
    expect(rows.get(singleId)!.cc_preset_id).toBeNull();

    // 2) Batch subsession.sync.batch with explicit metadata clear (requestedModel: null).
    browserWs.sentFrames = [];
    let batchHookFired = false;
    onClearHook = async ({ id, sql }) => {
      if (id === batchId && sql.includes('requested_model =') && !batchHookFired) {
        batchHookFired = true;
        await patchDuringClear(batchId);
      }
    };
    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: SUBSESSION_SYNC_BATCH_MSG,
      items: [
        {
          id: batchId,
          sessionType: 'claude-code-sdk',
          cwd: '/proj',
          label: 'interleave-batch',
          parentSession: 'deck_proj_brain',
          requestedModel: null,
          transportConfig: { customFlag: 'config-A' },
          state: 'idle',
        },
      ],
    })));

    await vi.waitFor(() => {
      const batch = browserWs.sentFrames
        .map((s) => JSON.parse(s) as { type: string; items?: Array<Record<string, unknown>> })
        .find((f) => f.type === SUBSESSION_CREATED_BATCH_MSG && f.items?.some((i) => i.id === batchId));
      expect(batch).toBeDefined();
    });
    expect(batchHookFired).toBe(true);
    const batchItem = browserWs.sentFrames
      .map((s) => JSON.parse(s) as { type: string; items?: Array<Record<string, unknown>> })
      .find((f) => f.type === SUBSESSION_CREATED_BATCH_MSG)!
      .items!.find((i) => i.id === batchId)!;
    const patchVerBatch = interleavedPatchVersions.get(batchId)!;
    const clearVerBatch = rows.get(batchId)!.updated_at;
    expect(clearVerBatch).toBeGreaterThan(patchVerBatch);
    expect(batchItem.transportConfig).toEqual({ customFlag: 'config-A' });
    expect(Number(batchItem.transportConfigVersion)).toBeLessThan(patchVerBatch);
    expect(rows.get(batchId)!.transport_config).toEqual({ customFlag: 'concurrent-patch-B' });
    expect(rows.get(batchId)!.requested_model).toBeNull();
  });
});
