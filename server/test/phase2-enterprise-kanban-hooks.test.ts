import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildEnterpriseHostDeps } from '../src/index.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type {
  EnterpriseDelegationReceipt,
  EnterpriseServerPlugin,
  TaskPairAuditEventContext,
} from '../src/enterprise-contract.js';
import { WsBridge } from '../src/ws/bridge.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { mcpExtensionsRoutes } from '../src/routes/mcp-extensions.js';
import { taskPairsRoutes } from '../src/routes/task-pairs.js';
import { signJwt } from '../src/security/crypto.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import { TASK_PAIR_TIMELINE_EVENT } from '../../shared/task-pair.js';
import { TASK_PAIR_CLOSE_MSG } from '../../shared/task-pair-close.js';
import { ENTERPRISE_DELEGATION_MSG } from '../../shared/enterprise-delegation.js';
import { REMOTE_MCP_EXTENSION_MAX_IMAGE_BYTES } from '../../shared/mcp-extensions.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import type { GlobalTaskSummaryRow } from '../../shared/global-task-mode.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_KEY = 'phase2-enterprise-kanban-hooks-key-32b!';
const DAEMON_TOKEN = 'daemon-secret-token';
const DAEMON_TOKEN_HASH = createHash('sha256').update(DAEMON_TOKEN).digest('hex');

class MockSocket extends EventEmitter {
  sent: string[] = [];
  readyState = 1;
  closed = false;
  send(data: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void) {
    if (this.closed || this.readyState !== 1) {
      const err = new Error('socket closed');
      if (cb) {
        cb(err);
        return;
      }
      throw err;
    }
    this.sent.push(typeof data === 'string' ? data : data.toString());
    cb?.();
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  parsed(): Array<Record<string, unknown>> {
    return this.sent.flatMap((raw) => {
      try {
        return [JSON.parse(raw) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
  }
}

function makeBridgeDb(
  serverOwners: Record<string, string> = { 'srv-1': 'user-owner' },
  controlledServers: Set<string> = new Set(),
) {
  const summaries = new Map<string, Record<string, unknown>>();
  const pgNotifies: Array<{ channel: string; payload: string }> = [];

  const db = {
    query: async () => [],
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as never;
      const norm = sql.toLowerCase().replace(/\s+/g, ' ');
      if (norm.includes('from servers where id')) {
        const serverId = String(params[0] ?? '');
        const isControlled = controlledServers.has(serverId);
        return {
          id: serverId,
          name: `Server ${serverId}`,
          token_hash: DAEMON_TOKEN_HASH,
          owner_status: 'active',
          actor_status: 'active',
          user_id: serverOwners[serverId] ?? 'user-owner',
          node_role: isControlled ? NODE_ROLE.CONTROLLED : NODE_ROLE.FULL,
          abi_profile: isControlled ? 'modern' : null,
          node_id: isControlled ? '1000000001' : null,
          revoked_at: null,
          os: isControlled ? 'linux' : null,
        } as T;
      }
      if (norm.includes('from global_task_pair_summaries where server_id')) {
        return (summaries.get(`${params[0]}:${params[1]}`) ?? null) as T | null;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const norm = sql.toLowerCase().replace(/\s+/g, ' ');
      if (norm.startsWith('insert into global_task_pair_summaries')) {
        const [
          serverId, taskId, projectName, brainSession, brainLabel, title,
          status, flagsJson, round,
          checklistTotal, checklistImplemented, checklistAudited,
          executorLabel, auditorLabel, auditor, liveSummaryParam,
          isTerminal, needsAttention, createdAt, updatedAt, startedAt, endedAt,
          executorModel, auditorModel, lastAuditParam, schedulingParam, hasChecklistParam,
        ] = params;
        const key = `${serverId}:${taskId}`;
        const prev = summaries.get(key);
        const incomingUpdatedAt = Number(updatedAt ?? 0);
        const prevUpdatedAt = Number(prev?.updated_at ?? 0);
        const applyTimeGated = !prev || incomingUpdatedAt >= prevUpdatedAt;
        const isChecklistAuthoritative = hasChecklistParam !== undefined
          ? Number(hasChecklistParam) === 1
          : Number(checklistTotal) > 0;
        const resolveNullable = (val: unknown, oldVal: unknown) => {
          if (val === '__NULL__') return null;
          if (val === '') return oldVal ?? null;
          return val;
        };
        summaries.set(key, {
          server_id: serverId,
          task_id: taskId,
          project_name: (projectName as string) || (prev?.project_name ?? ''),
          brain_session: (brainSession as string) || (prev?.brain_session ?? ''),
          brain_label: (brainLabel as string) || (prev?.brain_label ?? ''),
          title: (title as string) || (prev?.title ?? ''),
          status: applyTimeGated ? status : prev.status,
          flags_json: applyTimeGated
            ? ((flagsJson as string) || (prev?.flags_json ?? '[]'))
            : (prev?.flags_json ?? '[]'),
          round: applyTimeGated
            ? ((Number(round) > 0 || Number(prev?.round ?? 0) === 0) ? round : prev.round)
            : prev.round,
          checklist_total: applyTimeGated && isChecklistAuthoritative
            ? checklistTotal
            : (prev?.checklist_total ?? 0),
          checklist_implemented: applyTimeGated && isChecklistAuthoritative
            ? checklistImplemented
            : (prev?.checklist_implemented ?? 0),
          checklist_audited: applyTimeGated && isChecklistAuthoritative
            ? checklistAudited
            : (prev?.checklist_audited ?? 0),
          executor_label: (executorLabel as string) || (prev?.executor_label ?? null),
          auditor_label: (auditorLabel as string) || (prev?.auditor_label ?? null),
          auditor: (auditor as string) || (prev?.auditor ?? null),
          live_summary: applyTimeGated
            ? resolveNullable(liveSummaryParam, prev?.live_summary)
            : (prev?.live_summary ?? null),
          is_terminal: applyTimeGated ? isTerminal : prev.is_terminal,
          needs_attention: applyTimeGated ? needsAttention : prev.needs_attention,
          created_at: prev?.created_at ?? createdAt,
          updated_at: !prev || incomingUpdatedAt > prevUpdatedAt ? updatedAt : prev.updated_at,
          started_at: prev?.started_at ?? startedAt,
          ended_at: applyTimeGated ? endedAt : (prev?.ended_at ?? null),
          executor_model: (executorModel as string) || (prev?.executor_model ?? null),
          auditor_model: (auditorModel as string) || (prev?.auditor_model ?? null),
          last_audit_json: applyTimeGated
            ? resolveNullable(lastAuditParam, prev?.last_audit_json)
            : (prev?.last_audit_json ?? null),
          scheduling_json: applyTimeGated
            ? resolveNullable(schedulingParam, prev?.scheduling_json)
            : (prev?.scheduling_json ?? null),
        });
        return { changes: 1 };
      }
      if (norm.includes('pg_notify')) {
        pgNotifies.push({ channel: String(params[0]), payload: String(params[1]) });
      }
      return { changes: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
  } as unknown as Database;

  return { db, pgNotifies };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: 'a'.repeat(32),
    SERVER_URL: 'http://localhost:3000',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'development',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
  } as Env;
}

function makeStubPlugin(overrides: Partial<EnterpriseServerPlugin> = {}): EnterpriseServerPlugin {
  return {
    name: 'test-enterprise-plugin',
    schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 5 },
    registerRoutes: () => {},
    ...overrides,
  };
}

async function connectAuthenticatedDaemon(serverId: string, db: Database, env: Env) {
  const bridge = WsBridge.get(serverId);
  const ws = new MockSocket();
  const browser = new MockSocket();
  bridge.handleDaemonConnection(ws as never, db, env);
  (bridge as unknown as { browserSockets: Set<unknown> }).browserSockets.add(browser);
  ws.emit('message', JSON.stringify({
    type: 'auth',
    serverId,
    token: DAEMON_TOKEN,
    daemonVersion: '0.1.2',
  }));
  await new Promise((r) => setTimeout(r, 25));
  return { bridge, ws, browser };
}

afterEach(() => {
  __setLoadedEnterpriseServerPluginForTests(null);
  WsBridge.disposeAll();
  vi.restoreAllMocks();
});

describe('Phase 2 public core contracts for Enterprise Kanban', () => {
  it('exposes exact isAppliedVerdictEvent + participant context on onTaskPairSummaryUpdated and suppresses non-verdict/held replays', async () => {
    const events: Array<{ summary: GlobalTaskSummaryRow; ctx?: TaskPairAuditEventContext }> = [];
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      onTaskPairSummaryUpdated: async (_db, summary, eventContext) => {
        events.push({ summary, ctx: eventContext });
      },
    }));

    const { db } = makeBridgeDb();
    const env = makeEnv(db);
    const { ws } = await connectAuthenticatedDaemon('srv-1', db, env);

    const lastAudit = {
      verb: 'PASS',
      round: 1,
      counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
      blocking: ['P0'],
      blockingCount: 0,
      findingsCount: 0,
      summary: 'All criteria passed',
    };

    // 1. Applied PASS verdict -> isAppliedVerdictEvent === true
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: Date.now(),
        payload: {
          taskId: 'tsk_p2_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec1',
          auditor: 'deck_sub_aud1',
          verb: 'PASS',
          effect: 'verdict',
          verdictJudgement: 'consistent',
          toStatus: 'passed',
          round: 1,
          lastAudit,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(1);
    expect(events[0]?.ctx).toMatchObject({
      isAppliedVerdictEvent: true,
      verb: 'PASS',
      effect: 'verdict',
      executorSession: 'deck_sub_exec1',
      auditorSession: 'deck_sub_aud1',
      verdictJudgement: 'consistent',
      lastAudit,
    });

    // 2. Subsequent non-verdict CHECK replay after reassign still carries historical lastAudit
    //    AND reassigned executor/auditor, MUST emit isAppliedVerdictEvent === false
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: Date.now() + 10,
        payload: {
          taskId: 'tsk_p2_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec2',
          auditor: 'deck_sub_aud2',
          verb: 'CHECK',
          effect: 'recorded',
          verdictJudgement: 'consistent',
          toStatus: 'passed',
          round: 1,
          lastAudit,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(2);
    expect(events[1]?.ctx?.isAppliedVerdictEvent).toBe(false);
    expect(events[1]?.ctx?.verb).toBe('CHECK');
    expect(events[1]?.ctx?.auditorSession).toBe('deck_sub_aud2');

    // 3. Held / recorded PASS verdict MUST emit isAppliedVerdictEvent === false
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: Date.now() + 20,
        payload: {
          taskId: 'tsk_p2_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec2',
          auditor: 'deck_sub_aud2',
          verb: 'PASS',
          effect: 'verdict_held',
          verdictJudgement: 'missing_counts',
          toStatus: 'in_audit',
          round: 2,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(3);
    expect(events[2]?.ctx?.isAppliedVerdictEvent).toBe(false);

    // 4. NEXT_ROUND clears lastAudit to null and sets isAppliedVerdictEvent === false
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: Date.now() + 30,
        payload: {
          taskId: 'tsk_p2_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec2',
          auditor: 'deck_sub_aud2',
          verb: 'NEXT_ROUND',
          effect: 'next_round',
          toStatus: 'working',
          round: 2,
          deliveryRound: 2,
          lastAudit: null,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(4);
    expect(events[3]?.ctx?.isAppliedVerdictEvent).toBe(false);
    expect(events[3]?.ctx?.lastAudit).toBeNull();
    expect(events[3]?.ctx?.deliveryRound).toBe(2);

    // 5. Applied REWORK verdict -> isAppliedVerdictEvent === true
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: Date.now() + 40,
        payload: {
          taskId: 'tsk_p2_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec2',
          auditor: 'deck_sub_aud2',
          verb: 'REWORK',
          effect: 'verdict',
          verdictJudgement: 'implicit_zero',
          toStatus: 'rework',
          round: 2,
          lastAudit: { ...lastAudit, verb: 'REWORK', round: 2 },
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(5);
    expect(events[4]?.ctx?.isAppliedVerdictEvent).toBe(true);
    expect(events[4]?.ctx?.verb).toBe('REWORK');
    expect(events[4]?.ctx?.verdictJudgement).toBe('implicit_zero');

    // 6. task-pairs route close triggers onTaskPairSummaryUpdated on changed summary
    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.route('/api/server', taskPairsRoutes);
    const jwt = signJwt({ sub: 'user-owner', role: 'user', type: ACCOUNT_SESSION_JWT_TYPE }, JWT_KEY);
    vi.spyOn(WsBridge.prototype, 'sendMachineConfigRequest').mockResolvedValueOnce({
      type: TASK_PAIR_CLOSE_MSG.RESPONSE,
      requestId: 'r1',
      ok: true,
      taskId: 'tsk_p2_1',
      status: 'done',
      projectName: 'proj',
      brainSession: 'deck_proj_brain',
      title: 'Closed from UI',
      updatedAt: Date.now() + 50,
    });
    const closeRes = await app.request(
      '/api/server/srv-1/task-pairs/tsk_p2_1/close',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${COOKIE_SESSION}=${jwt}`,
        },
        body: JSON.stringify({ action: 'done', accept: true }),
      },
      env,
    );
    expect(closeRes.status).toBe(200);
    expect(events).toHaveLength(6);
    expect(events[5]?.summary.status).toBe('done');
    expect(events[5]?.ctx).toBeUndefined();
  });

  it('populates eventUpdatedAt, eventStatus, eventRound, and summaryChanged on fresh, stale out-of-order, and duplicate replay frames', async () => {
    const events: Array<{ summary: GlobalTaskSummaryRow; ctx?: TaskPairAuditEventContext }> = [];
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      onTaskPairSummaryUpdated: async (_db, summary, eventContext) => {
        events.push({ summary, ctx: eventContext });
      },
    }));

    const { db } = makeBridgeDb();
    const env = makeEnv(db);
    const { ws } = await connectAuthenticatedDaemon('srv-1', db, env);

    const baseTs = Date.now();
    const newerTs = baseTs + 200;
    const staleTs = baseTs + 100;

    // 1. Fresh timeline event -> eventContext matches saved row and summaryChanged === true
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: newerTs,
        payload: {
          taskId: 'tsk_same_source_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec2',
          auditor: 'deck_sub_aud2',
          verb: 'PASS',
          effect: 'verdict',
          verdictJudgement: 'consistent',
          toStatus: 'passed',
          round: 2,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(1);
    expect(events[0]?.summary).toMatchObject({
      taskId: 'tsk_same_source_1',
      status: 'passed',
      round: 2,
      updatedAt: newerTs,
    });
    expect(events[0]?.ctx).toMatchObject({
      isAppliedVerdictEvent: true,
      executorSession: 'deck_sub_exec2',
      auditorSession: 'deck_sub_aud2',
      eventUpdatedAt: newerTs,
      eventStatus: 'passed',
      eventRound: 2,
      summaryChanged: true,
    });

    // 2. Out-of-order stale frame (staleTs < newerTs) carrying old status/round/executor:
    //    saved row preserves newerTs values, while eventContext exposes stale frame version/status/round and summaryChanged === false.
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: staleTs,
        payload: {
          taskId: 'tsk_same_source_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec_stale',
          verb: 'STARTED',
          effect: 'started',
          toStatus: 'working',
          round: 1,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(2);
    expect(events[1]?.summary).toMatchObject({
      taskId: 'tsk_same_source_1',
      status: 'passed',
      round: 2,
      updatedAt: newerTs,
    });
    expect(events[1]?.ctx).toMatchObject({
      isAppliedVerdictEvent: false,
      executorSession: 'deck_sub_exec_stale',
      auditorSession: null,
      eventUpdatedAt: staleTs,
      eventStatus: 'working',
      eventRound: 1,
      summaryChanged: false,
    });
    expect(events[1]!.ctx!.eventUpdatedAt!).toBeLessThan(events[1]!.summary.updatedAt);

    // 3. Same-timestamp idempotent replay (newerTs === saved.updatedAt, no field changes):
    //    eventUpdatedAt === saved.updatedAt, eventStatus/eventRound match saved, summaryChanged === false.
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: newerTs,
        payload: {
          taskId: 'tsk_same_source_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec2',
          auditor: 'deck_sub_aud2',
          verb: 'PASS',
          effect: 'verdict',
          verdictJudgement: 'consistent',
          toStatus: 'passed',
          round: 2,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(3);
    expect(events[2]?.ctx).toMatchObject({
      eventUpdatedAt: newerTs,
      eventStatus: 'passed',
      eventRound: 2,
      summaryChanged: false,
    });
    expect(events[2]?.ctx?.eventUpdatedAt).toBe(events[2]?.summary.updatedAt);

    // 4. Out-of-order stale frame carrying a different non-empty auditor + executor:
    //    real SQL COALESCE updates `auditor` without timestamp gating, so summaryChanged is true even though
    //    saved row retains newer timestamp/status/round while eventContext reflects the stale frame.
    ws.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: staleTs,
        payload: {
          taskId: 'tsk_same_source_1',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec_stale2',
          auditor: 'deck_sub_aud_stale2',
          verb: 'WORKING',
          effect: 'working',
          toStatus: 'working',
          round: 1,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(events).toHaveLength(4);
    expect(events[3]?.summary).toMatchObject({
      taskId: 'tsk_same_source_1',
      status: 'passed',
      round: 2,
      updatedAt: newerTs,
      auditor: 'deck_sub_aud_stale2',
    });
    expect(events[3]?.ctx).toMatchObject({
      isAppliedVerdictEvent: false,
      executorSession: 'deck_sub_exec_stale2',
      auditorSession: 'deck_sub_aud_stale2',
      eventUpdatedAt: staleTs,
      eventStatus: 'working',
      eventRound: 1,
      summaryChanged: true,
    });
    expect(events[3]!.ctx!.eventUpdatedAt!).toBeLessThan(events[3]!.summary.updatedAt);
    expect(events[3]!.ctx!.eventStatus).not.toBe(events[3]!.summary.status);
    expect(events[3]!.ctx!.eventRound).not.toBe(events[3]!.summary.round);
  });

  it('delivers enterprise.delegation strictly via FULL daemon WS and binds enterprise.delegation.receipt to authenticated (serverId, userId)', async () => {
    const receipts: EnterpriseDelegationReceipt[] = [];
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      onDelegationReceipt: async (_db, receipt) => {
        receipts.push(receipt);
      },
    }));

    const { db } = makeBridgeDb(
      { 'srv-full': 'user-alice', 'srv-ctrl': 'user-bob' },
      new Set(['srv-ctrl']),
    );
    const env = makeEnv(db);
    const deps = buildEnterpriseHostDeps({ env });

    // Offline daemon returns daemon_offline and never queues generic frames
    const offline = await deps.deliverEnterpriseDelegationToDaemon(db, {
      serverId: 'srv-offline',
      sessionName: 'deck_proj_brain',
      delegation: { dispatchId: 'disp-0', title: 'Offline', brief: '- [ ][ ] 1. check' },
    });
    expect(offline).toEqual({ ok: false, reason: 'daemon_offline' });

    const { ws: fullWs, browser: fullBrowser, bridge: fullBridge } = await connectAuthenticatedDaemon('srv-full', db, env);
    const { ws: ctrlWs, browser: ctrlBrowser } = await connectAuthenticatedDaemon('srv-ctrl', db, env);

    // Controlled node cannot receive enterprise delegations
    const ctrlDelivery = await deps.deliverEnterpriseDelegationToDaemon(db, {
      serverId: 'srv-ctrl',
      sessionName: 'deck_proj_brain',
      delegation: { dispatchId: 'disp-ctrl', title: 'Ctrl', brief: '- [ ][ ] 1. check' },
    });
    expect(ctrlDelivery).toEqual({ ok: false, reason: 'daemon_not_full' });
    expect(ctrlWs.parsed().some((m) => m.type === ENTERPRISE_DELEGATION_MSG.DELEGATION)).toBe(false);

    // Generic sendToDaemon drops enterprise.delegation instead of queueing it
    fullBridge.sendToDaemon(JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
      sessionName: 'deck_proj_brain',
      delegation: { dispatchId: 'disp-dropped', title: 'Drop', brief: 'b' },
    }));
    expect(fullWs.parsed().some((m) => m.type === ENTERPRISE_DELEGATION_MSG.DELEGATION)).toBe(false);

    // Valid delivery through EnterpriseHostDeps reaches FULL daemon WS
    const okDelivery = await deps.deliverEnterpriseDelegationToDaemon(db, {
      serverId: 'srv-full',
      sessionName: 'deck_proj_brain',
      delegation: {
        dispatchId: 'disp-1',
        title: 'Implement auth check',
        brief: '- [ ][ ] 1. Verify hook',
        workspace: 'worktree',
      },
    });
    expect(okDelivery).toEqual({ ok: true });
    expect(fullWs.parsed().filter((m) => m.type === ENTERPRISE_DELEGATION_MSG.DELEGATION)).toEqual([{
      type: ENTERPRISE_DELEGATION_MSG.DELEGATION,
      sessionName: 'deck_proj_brain',
      delegation: {
        dispatchId: 'disp-1',
        title: 'Implement auth check',
        brief: '- [ ][ ] 1. Verify hook',
        workspace: 'worktree',
      },
    }]);

    // Controlled node receipt attempt is dropped at 10.2 gate
    ctrlWs.emit('message', JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
      serverId: 'srv-full',
      userId: 'user-alice',
      dispatchId: 'disp-spoof-ctrl',
      project: 'proj',
      taskId: 'tsk_forged',
      brainSession: 'deck_proj_brain',
      executorSession: null,
      auditorSession: null,
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(receipts).toHaveLength(0);
    expect(ctrlBrowser.parsed().some((m) => m.type === ENTERPRISE_DELEGATION_MSG.RECEIPT)).toBe(false);

    // Authenticated FULL daemon receipt overrides spoofed serverId/userId with authenticated values and does NOT relay to browsers
    fullWs.emit('message', JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
      serverId: 'srv-other-spoofed',
      userId: 'user-victim-spoofed',
      dispatchId: 'disp-1',
      project: 'proj',
      taskId: 'tsk_real_123',
      brainSession: 'deck_proj_brain',
      executorSession: 'deck_sub_exec',
      auditorSession: 'deck_sub_aud',
      pairStatus: 'working',
      eventId: 'mcp:pair-create:proj:ee_dispatch:disp-1',
    }));
    await new Promise((r) => setTimeout(r, 25));

    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      serverId: 'srv-full',
      userId: 'user-alice',
      dispatchId: 'disp-1',
      project: 'proj',
      taskId: 'tsk_real_123',
      brainSession: 'deck_proj_brain',
      executorSession: 'deck_sub_exec',
      auditorSession: 'deck_sub_aud',
      pairStatus: 'working',
      eventId: 'mcp:pair-create:proj:ee_dispatch:disp-1',
    });
    expect(fullBrowser.parsed().some((m) => m.type === ENTERPRISE_DELEGATION_MSG.RECEIPT)).toBe(false);

    // Send failure during closed socket returns send_failed instead of throwing
    fullWs.close();
    const afterClose = await deps.deliverEnterpriseDelegationToDaemon(db, {
      serverId: 'srv-full',
      sessionName: 'deck_proj_brain',
      delegation: { dispatchId: 'disp-2', title: 'Closed', brief: '- [ ][ ] 1. check' },
    });
    expect(afterClose).toEqual({ ok: false, reason: 'daemon_offline' });
  });

  it('supports multimodal text + bounded raster image responses on POST /api/mcp/extensions/invoke and rejects SVG/oversized images', async () => {
    const { db } = makeBridgeDb();
    const env = makeEnv(db);
    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.route('/api', mcpExtensionsRoutes);
    const jwt = signJwt({ sub: 'user-owner', role: 'user', type: ACCOUNT_SESSION_JWT_TYPE }, JWT_KEY);

    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
    const hugeBase64 = Buffer.alloc(REMOTE_MCP_EXTENSION_MAX_IMAGE_BYTES + 4, 0xab).toString('base64');

    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      invokeRemoteMcpExtension: async (_db, _caller, req) => {
        if (req.toolName === 'ext_svg_spoof') {
          return {
            content: [{ type: 'image', data: pngBase64, mimeType: 'image/svg+xml' }],
          };
        }
        if (req.toolName === 'ext_huge_image') {
          return {
            content: [{ type: 'image', data: hugeBase64, mimeType: 'image/png' }],
          };
        }
        return {
          structuredContent: { attachmentId: 'att_1', mimeType: 'image/png' },
          content: [
            { type: 'text', text: JSON.stringify({ attachmentId: 'att_1', mimeType: 'image/png' }) },
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
          ],
        };
      },
    }));

    const okRes = await app.request(
      '/api/mcp/extensions/invoke',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE_SESSION}=${jwt}` },
        body: JSON.stringify({ toolName: 'ext_read_att', arguments: { attId: 'att_1' } }),
      },
      env,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      structuredContent: { attachmentId: 'att_1', mimeType: 'image/png' },
      content: [
        { type: 'text', text: JSON.stringify({ attachmentId: 'att_1', mimeType: 'image/png' }) },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ],
    });

    const svgRes = await app.request(
      '/api/mcp/extensions/invoke',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE_SESSION}=${jwt}` },
        body: JSON.stringify({ toolName: 'ext_svg_spoof', arguments: {} }),
      },
      env,
    );
    expect(svgRes.status).toBe(502);
    expect(await svgRes.json()).toEqual({ error: 'unsupported_extension_image_mime' });

    const hugeRes = await app.request(
      '/api/mcp/extensions/invoke',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE_SESSION}=${jwt}` },
        body: JSON.stringify({ toolName: 'ext_huge_image', arguments: {} }),
      },
      env,
    );
    expect(hugeRes.status).toBe(413);
    expect(await hugeRes.json()).toEqual({ error: 'extension_image_too_large' });
  });

  it('freezes auth snapshot at WS arrival across disconnect/reconnect and keeps enterprise queue isolated from assistant.text & non-enterprise frames', async () => {
    const serverOwners: Record<string, string> = { 'srv-reauth': 'user-alice' };
    const { db } = makeBridgeDb(serverOwners);
    const env = makeEnv(db);

    let releaseFirstReceipt!: () => void;
    const firstReceiptGate = new Promise<void>((resolve) => {
      releaseFirstReceipt = resolve;
    });
    let enterFirstReceipt!: () => void;
    const enteredFirstReceipt = new Promise<void>((resolve) => {
      enterFirstReceipt = resolve;
    });

    const deliveredReceipts: EnterpriseDelegationReceipt[] = [];
    const deliveredSummaries: Array<{ taskId: string; status: string }> = [];
    let callCount = 0;
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      onDelegationReceipt: async (_db, receipt) => {
        callCount += 1;
        if (callCount === 1) {
          enterFirstReceipt();
          await firstReceiptGate;
        }
        deliveredReceipts.push(receipt);
      },
      onTaskPairSummaryUpdated: async (_db, summary) => {
        deliveredSummaries.push({ taskId: summary.taskId, status: summary.status });
      },
    }));

    const notifyBrainTextSpy = vi.spyOn(globalTaskHub, 'notifyBrainText').mockResolvedValue();
    const notifyTaskUpdatedSpy = vi.spyOn(globalTaskHub, 'notifyTaskUpdated').mockResolvedValue();

    // 1. Connect ws1 authenticated as user-alice
    const { ws: ws1 } = await connectAuthenticatedDaemon('srv-reauth', db, env);

    // Emit receipt 1 (stalls queue on firstReceiptGate) and receipt 2 while stalled
    ws1.emit('message', JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
      dispatchId: 'disp-alice-1',
      project: 'proj',
      taskId: 'tsk_alice_1',
      brainSession: 'deck_proj_brain',
      executorSession: null,
      auditorSession: null,
    }));
    await enteredFirstReceipt;

    ws1.emit('message', JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
      dispatchId: 'disp-alice-2',
      project: 'proj',
      taskId: 'tsk_alice_2',
      brainSession: 'deck_proj_brain',
      executorSession: null,
      auditorSession: null,
    }));

    // 2. While enterpriseNotificationQueue is STILL stalled on ws1's first receipt:
    //    - Close ws1 (resets authenticated=false, daemonOwnerUserId=null on bridge)
    //    - Emit assistant.text & task_pair.event on reconnected ws2 (owner changed to user-bob!)
    //    - Verify assistant.text and globalTaskHub.notifyTaskUpdated complete IMMEDIATELY without waiting for queue
    ws1.close();
    serverOwners['srv-reauth'] = 'user-bob';
    const { ws: ws2 } = await connectAuthenticatedDaemon('srv-reauth', db, env);

    // Emit receipt 3 under new user-bob connection while queue is still stalled by receipt 1
    ws2.emit('message', JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
      dispatchId: 'disp-bob-3',
      project: 'proj',
      taskId: 'tsk_bob_3',
      brainSession: 'deck_proj_brain',
      executorSession: null,
      auditorSession: null,
    }));

    // assistant.text & task_pair.event globalTaskHub delivery must NOT be blocked by stalled enterprise queue
    ws2.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'assistant.text',
        sessionId: 'deck_proj_brain',
        ts: Date.now(),
        eventId: 'evt-brain-text-unblocked',
        payload: {
          text: 'Brain response should not wait on enterprise queue',
          projectName: 'proj',
        },
      },
    }));
    ws2.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: TASK_PAIR_TIMELINE_EVENT,
        sessionId: 'deck_proj_brain',
        ts: Date.now(),
        payload: {
          taskId: 'tsk_unblocked_hub',
          projectName: 'proj',
          brain: 'deck_proj_brain',
          executor: 'deck_sub_exec1',
          auditor: 'none',
          verb: 'DISPATCH',
          effect: 'created',
          toStatus: 'working',
          round: 1,
        },
      },
    }));
    await new Promise((r) => setTimeout(r, 30));

    expect(notifyBrainTextSpy).toHaveBeenCalledTimes(1);
    expect(notifyTaskUpdatedSpy).toHaveBeenCalledTimes(1);
    // Enterprise hooks are still blocked behind receipt 1
    expect(deliveredReceipts).toHaveLength(0);
    expect(deliveredSummaries).toHaveLength(0);

    // 3. Unblock queue -> ws1 receipts preserve frozen user-alice (never dropped on disconnect or hijacked by user-bob),
    //    ws2 receipt uses user-bob, and task_pair.event summary hook follows in queue order.
    releaseFirstReceipt();
    await new Promise((r) => setTimeout(r, 40));

    expect(deliveredReceipts.map((r) => ({ dispatchId: r.dispatchId, userId: r.userId, serverId: r.serverId }))).toEqual([
      { dispatchId: 'disp-alice-1', userId: 'user-alice', serverId: 'srv-reauth' },
      { dispatchId: 'disp-alice-2', userId: 'user-alice', serverId: 'srv-reauth' },
      { dispatchId: 'disp-bob-3', userId: 'user-bob', serverId: 'srv-reauth' },
    ]);
    expect(deliveredSummaries).toEqual([{ taskId: 'tsk_unblocked_hub', status: 'working' }]);

    // 4. Isolated disconnect test without reconnect: closed ws1 still delivers queued authenticated receipt with frozen snapshot
    let releaseSolo!: () => void;
    const soloGate = new Promise<void>((resolve) => {
      releaseSolo = resolve;
    });
    let enterSolo!: () => void;
    const enteredSolo = new Promise<void>((resolve) => {
      enterSolo = resolve;
    });
    const soloReceipts: EnterpriseDelegationReceipt[] = [];
    let soloCount = 0;
    __setLoadedEnterpriseServerPluginForTests(makeStubPlugin({
      onDelegationReceipt: async (_db, receipt) => {
        soloCount += 1;
        if (soloCount === 1) {
          enterSolo();
          await soloGate;
        }
        soloReceipts.push(receipt);
      },
    }));
    serverOwners['srv-solo-close'] = 'user-carol';
    const { ws: soloWs } = await connectAuthenticatedDaemon('srv-solo-close', db, env);
    soloWs.emit('message', JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
      dispatchId: 'disp-carol-1',
      project: 'proj',
      taskId: 'tsk_carol_1',
      brainSession: 'deck_proj_brain',
      executorSession: null,
      auditorSession: null,
    }));
    await enteredSolo;
    soloWs.emit('message', JSON.stringify({
      type: ENTERPRISE_DELEGATION_MSG.RECEIPT,
      dispatchId: 'disp-carol-2',
      project: 'proj',
      taskId: 'tsk_carol_2',
      brainSession: 'deck_proj_brain',
      executorSession: null,
      auditorSession: null,
    }));
    soloWs.close();
    releaseSolo();
    await new Promise((r) => setTimeout(r, 30));

    expect(soloReceipts.map((r) => ({ dispatchId: r.dispatchId, userId: r.userId, serverId: r.serverId }))).toEqual([
      { dispatchId: 'disp-carol-1', userId: 'user-carol', serverId: 'srv-solo-close' },
      { dispatchId: 'disp-carol-2', userId: 'user-carol', serverId: 'srv-solo-close' },
    ]);
  });
});
