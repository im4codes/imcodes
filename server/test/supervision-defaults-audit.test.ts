import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import {
  SUPERVISION_AUDIT_ACTIONS,
  SUPERVISION_AUDIT_ACTOR_KINDS,
  SUPERVISION_AUDIT_SOURCE_TOOL_NAMES,
  sanitizeSupervisionDefaultsAuditSource,
} from '../../shared/supervision-audit.js';
import { SUPERVISION_AUTO_RESOLVE_MSG } from '../../shared/supervision-auto-resolve.js';
import {
  EXECUTION_POOL_SWITCH_MODELS_MSG,
  applyExecutionPoolModelSwitches,
  buildDirectSessionSwitchEntries,
  validateExecutionPoolBatchSwitchRequest,
} from '../../shared/execution-pool-mcp.js';
import {
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_MODE,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  normalizeSupervisorDefaultConfig,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';
import { buildSupervisionExecutionCapabilityId } from '../../shared/supervision-execution-pool.js';

const prefsStore = new Map<string, string>();
const auditInserts: Array<{ sql: string; params: unknown[] }> = [];
const auditState = {
  failInsert: false,
  actorUserId: 'owner-1',
  shareKind: 'owner' as 'owner' | 'share',
  shareRole: 'owner' as 'owner' | 'participant' | 'viewer',
  daemonAuthorityKind: 'owner' as 'owner' | 'participant' | 'absent' | 'invalid',
};
const loggerInfoCalls: Array<{ payload: unknown; msg?: string }> = [];
const loggerErrorCalls: Array<{ payload: unknown; msg?: string }> = [];
const sendMachineConfigRequestMock = vi.fn();
const sendToDaemonMock = vi.fn(() => true);

vi.mock('../src/util/logger.js', async () => {
  const actual = await vi.importActual<typeof import('../src/util/logger.js')>('../src/util/logger.js');
  const wrapped = {
    ...actual.default,
    info: vi.fn((payload: unknown, msg?: string) => {
      loggerInfoCalls.push({ payload, msg });
    }),
    error: vi.fn((payload: unknown, msg?: string) => {
      loggerErrorCalls.push({ payload, msg });
    }),
    warn: vi.fn(),
    debug: vi.fn(),
  };
  return {
    ...actual,
    default: wrapped,
  };
});

vi.mock('../src/security/authorization.js', async () => {
  const actual = await vi.importActual<typeof import('../src/security/authorization.js')>('../src/security/authorization.js');
  return {
    ...actual,
    requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
      c.set('userId', auditState.actorUserId);
      c.set('role', auditState.shareKind === 'share' ? 'participant' : 'owner');
      await next();
    },
    resolveServerRole: vi.fn(async () => (auditState.shareKind === 'share' ? 'participant' : 'owner')),
    resolveServerMembershipRole: vi.fn(async () => (auditState.shareKind === 'share' ? 'participant' : 'owner')),
  };
});

vi.mock('../src/security/daemon-auth.js', () => ({
  authenticateDaemonServer: vi.fn(async (_c: unknown, serverId: string) => ({
    ok: true,
    auth: { serverId, userId: 'owner-1', role: 'owner', nodeRole: NODE_ROLE.FULL },
  })),
  daemonAuthFailure: vi.fn((c: { json: (body: unknown, status: number) => Response }) => c.json({ error: 'unauthorized' }, 401)),
}));

vi.mock('../src/share/shared-machine-authority.js', () => ({
  resolveSharedMachineAuthority: vi.fn(async () => (
    auditState.daemonAuthorityKind === 'participant'
      ? { kind: 'participant', actorUserId: 'participant-1' }
      : auditState.daemonAuthorityKind === 'owner'
        ? { kind: 'owner', actorUserId: 'owner-1' }
        : auditState.daemonAuthorityKind === 'invalid'
          ? { kind: 'invalid' }
          : { kind: 'absent' }
  )),
}));

vi.mock('../src/security/daemon-scope.js', async () => {
  const actual = await vi.importActual<typeof import('../src/security/daemon-scope.js')>('../src/security/daemon-scope.js');
  return {
    ...actual,
    isSharedOrContributedServer: vi.fn(async () => false),
  };
});

vi.mock('../src/share/host-cli-control.js', async () => {
  const actual = await vi.importActual<typeof import('../src/share/host-cli-control.js')>('../src/share/host-cli-control.js');
  return {
    ...actual,
    isHostCliControlEnabled: vi.fn(async () => false),
  };
});

vi.mock('../src/routes/share-http-auth.js', async () => {
  const actual = await vi.importActual<typeof import('../src/routes/share-http-auth.js')>('../src/routes/share-http-auth.js');
  return {
    ...actual,
    resolveHttpShareAccess: vi.fn(async () => ({
      membership: auditState.shareKind === 'share' ? 'none' : 'owner',
      actor: auditState.shareKind === 'share'
        ? { kind: 'share', effectiveActorRole: auditState.shareRole, actorUserId: auditState.actorUserId }
        : { kind: 'server-member', effectiveActorRole: 'server-manager', actorUserId: auditState.actorUserId },
      serverAccess: { role: auditState.shareKind === 'share' ? 'participant' : 'owner' },
    })),
    resolveHttpShareAccessForCoveredSession: vi.fn(async () => ({
      membership: auditState.shareKind === 'share' ? 'none' : 'owner',
      actor: auditState.shareKind === 'share'
        ? { kind: 'share', effectiveActorRole: auditState.shareRole, actorUserId: auditState.actorUserId }
        : { kind: 'server-member', effectiveActorRole: 'server-manager', actorUserId: auditState.actorUserId },
    })),
    resolveServerMemberAccessOrShareDeny: vi.fn(async () => ({ ok: true })),
  };
});

vi.mock('../src/db/queries.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db/queries.js')>('../src/db/queries.js');
  return {
    ...actual,
    getUserPref: vi.fn(async (_db: unknown, userId: string, key: string) => prefsStore.get(`${userId}:${key}`) ?? null),
    setUserPref: vi.fn(async (_db: unknown, userId: string, key: string, value: string) => {
      prefsStore.set(`${userId}:${key}`, value);
    }),
    deleteUserPref: vi.fn(async (_db: unknown, userId: string, key: string) => {
      prefsStore.delete(`${userId}:${key}`);
    }),
    getFullServersByUserId: vi.fn(async () => [
      { id: 'srv-1', user_id: 'owner-1', name: 'M3' },
    ]),
    getServerById: vi.fn(async (_db: unknown, id: string) => ({ id, user_id: 'owner-1', name: 'M3' })),
    getDbSessionByName: vi.fn(async () => null),
    getDbSessionsByServer: vi.fn(async () => []),
    getSubSessionById: vi.fn(async () => null),
    getSubSessionsByServer: vi.fn(async () => []),
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    find: vi.fn(() => ({
      isFullDaemonConnected: () => true,
      isDaemonConnected: () => true,
      sendToDaemon: sendToDaemonMock,
      sendMachineConfigRequest: sendMachineConfigRequestMock,
    })),
    get: vi.fn(() => ({
      sendToDaemon: sendToDaemonMock,
      sendMachineConfigRequest: sendMachineConfigRequestMock,
      isTaskPairEngineEnvDisabled: () => false,
    })),
  },
}));

function makePoolConfig(opts: {
  backend?: string;
  model: string;
  role?: 'executor' | 'auditor' | 'both';
  mode?: 'off' | 'supervised' | 'supervised_audit';
  pairEngine?: 'pairs' | 'legacy';
  concurrency?: number;
  customInstructions?: string;
}) {
  const base = {
    agentType: opts.backend ?? 'codex-sdk',
    providerFamily: opts.backend === 'claude-code-sdk' ? 'anthropic' : 'openai',
    runtimeType: 'transport' as const,
    model: opts.model,
  };
  return normalizeSupervisorDefaultConfig({
    backend: (opts.backend ?? 'codex-sdk') as 'codex-sdk',
    model: opts.model,
    ...(opts.mode ? { mode: opts.mode } : { mode: SUPERVISION_MODE.SUPERVISED_AUDIT }),
    ...(opts.pairEngine ? { pairEngine: opts.pairEngine } : { pairEngine: 'pairs' }),
    ...(opts.concurrency !== undefined ? { pairMaxConcurrency: opts.concurrency } : { pairMaxConcurrency: 4 }),
    ...(opts.customInstructions !== undefined ? { customInstructions: opts.customInstructions } : {}),
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [{ ...base, role: opts.role ?? 'both', capabilityId: buildSupervisionExecutionCapabilityId(base) }],
        controls: { maxConcurrency: opts.concurrency ?? 4 },
      },
      economyTaskPool: { configs: [], controls: { maxConcurrency: 2 } },
    },
  });
}

function makeMockDb() {
  return {
    queryOne: vi.fn(async () => null),
    query: vi.fn(async () => []),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO audit_log')) {
        if (auditState.failInsert) {
          throw new Error('simulated audit DB failure');
        }
        auditInserts.push({ sql, params });
      }
      return { changes: 1 };
    }),
    exec: vi.fn(async () => {}),
    transaction: async <T>(fn: (tx: ReturnType<typeof makeMockDb>) => Promise<T>) => fn(makeMockDb()),
  };
}

function parseLastAuditRow() {
  const last = auditInserts[auditInserts.length - 1];
  expect(last).toBeDefined();
  const [, userId, serverId, action, detailsRaw, ip, platform, appVersion, bundleVersion, outcomeCode, createdAt] = last!.params;
  return {
    userId,
    serverId,
    action,
    details: JSON.parse(String(detailsRaw)) as Record<string, unknown>,
    ip,
    platform,
    appVersion,
    bundleVersion,
    outcomeCode,
    createdAt,
  };
}

describe('supervision defaults & execution pool server audit logging', () => {
  beforeEach(async () => {
    prefsStore.clear();
    auditInserts.length = 0;
    loggerInfoCalls.length = 0;
    loggerErrorCalls.length = 0;
    auditState.failInsert = false;
    auditState.actorUserId = 'owner-1';
    auditState.shareKind = 'owner';
    auditState.shareRole = 'owner';
    auditState.daemonAuthorityKind = 'owner';
    sendMachineConfigRequestMock.mockReset();
    const { __resetSupervisionDefaultsSyncForTests } = await import('../src/util/supervision-defaults-sync.js');
    __resetSupervisionDefaultsSyncForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sanitizes auditSource, extracts fallback headers, and strips sensitive/free-text fields from summaries', async () => {
    expect(sanitizeSupervisionDefaultsAuditSource(null)).toBeUndefined();
    expect(sanitizeSupervisionDefaultsAuditSource(['bad'])).toBeUndefined();
    expect(sanitizeSupervisionDefaultsAuditSource({
      toolName: 'execution_pool_set\n\x00' + 'x'.repeat(120),
      sourceSessionName: 'deck_app_brain',
      sourceProjectName: 'imcodes',
      apiKey: 'secret-should-drop',
    })).toEqual({
      toolName: 'execution_pool_set' + 'x'.repeat(80 - 'execution_pool_set'.length),
      sourceSessionName: 'deck_app_brain',
      sourceProjectName: 'imcodes',
    });

    const { extractAuditRequestMetadata } = await import('../src/util/audit-request-metadata.js');
    const meta = extractAuditRequestMetadata({
      req: {
        header: (name: string) => ({
          'x-forwarded-for': '203.0.113.9, 10.0.0.1',
          'x-platform': 'IOS',
          'x-app-version': '2026.12.1',
          'x-bundle-version': 'bundle-99',
          'user-agent': 'UA-' + 'a'.repeat(250),
        })[name.toLowerCase()],
      },
    });
    expect(meta.ip).toBe('203.0.113.9');
    expect(meta.platform).toBe('ios');
    expect(meta.appVersion).toBe('2026.12.1');
    expect(meta.bundleVersion).toBe('bundle-99');
    expect(meta.userAgent).toHaveLength(200);

    const { diffSupervisionDefaultsForAudit } = await import('../src/util/supervision-defaults-audit.js');
    const before = makePoolConfig({ model: 'gpt-6-luna', customInstructions: 'SECRET_PROMPT_TOKEN_123' });
    const after = makePoolConfig({ model: 'gpt-6-sol', concurrency: 8, customInstructions: 'DIFFERENT_SECRET' });
    const diff = diffSupervisionDefaultsForAudit(before, after);
    expect(diff.changedFields).toEqual(expect.arrayContaining(['model', 'pairMaxConcurrency', 'primaryPoolMaxConcurrency', 'primaryPool']));
    expect(JSON.stringify(diff)).not.toContain('SECRET_PROMPT_TOKEN_123');
    expect(diff.before?.customInstructionsLength).toBe('SECRET_PROMPT_TOKEN_123'.length);
    expect(diff.before?.primaryPool[0]).toEqual({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: 'gpt-6-luna',
      role: 'both',
      enabled: true,
      priority: 0,
    });

    // Same-length customInstructions edit still triggers a diff without leaking text.
    const sameLenChanged = diffSupervisionDefaultsForAudit(
      makePoolConfig({ model: 'gpt-6-luna', customInstructions: 'AAA_SECRET_1' }),
      makePoolConfig({ model: 'gpt-6-luna', customInstructions: 'BBB_SECRET_2' }),
    );
    expect(sameLenChanged.changedFields).toContain('customInstructions');
    expect(JSON.stringify(sameLenChanged)).not.toContain('AAA_SECRET_1');
    expect(JSON.stringify(sameLenChanged)).not.toContain('BBB_SECRET_2');

    // Equal-count replacement past MAX_POOL_ENTRIES_IN_AUDIT (index >= 32) still surfaces in changedFields + omittedPoolChanges while preserving snapshot cap.
    const makeEntry = (idx: number) => {
      const cfg = {
        agentType: 'codex-sdk' as const,
        providerFamily: 'openai',
        runtimeType: 'transport' as const,
        model: `gpt-model-${idx}`,
      };
      return { ...cfg, role: 'both' as const, capabilityId: buildSupervisionExecutionCapabilityId(cfg) };
    };
    const pool35Before = Array.from({ length: 35 }, (_, idx) => makeEntry(idx));
    const pool35After = Array.from({ length: 35 }, (_, idx) => makeEntry(idx === 33 ? 999 : idx));
    const baseTail = makePoolConfig({ model: 'gpt-6-luna' });
    const tailBefore = {
      ...baseTail,
      executionPools: {
        ...baseTail.executionPools,
        primaryDevelopmentPool: { ...baseTail.executionPools.primaryDevelopmentPool, configs: pool35Before },
      },
    };
    const tailAfter = {
      ...baseTail,
      executionPools: {
        ...baseTail.executionPools,
        primaryDevelopmentPool: { ...baseTail.executionPools.primaryDevelopmentPool, configs: pool35After },
      },
    };
    const tailDiff = diffSupervisionDefaultsForAudit(tailBefore, tailAfter);
    expect(tailDiff.before?.primaryPool).toHaveLength(32);
    expect(tailDiff.after?.primaryPool).toHaveLength(32);
    expect(tailDiff.before?.primaryPoolCount).toBe(35);
    expect(tailDiff.after?.primaryPoolCount).toBe(35);
    expect(tailDiff.before?.primaryPoolOmittedCount).toBe(3);
    expect(tailDiff.changedFields).toContain('primaryPool');
    expect(tailDiff.omittedPoolChanges).toEqual(['primaryPool']);

    // Mutating only a non-maxConcurrency control field (leaseMs) still surfaces in changedFields.
    const controlsBefore = makePoolConfig({ model: 'gpt-6-luna', concurrency: 4 });
    const controlsAfter = {
      ...controlsBefore,
      executionPools: {
        ...controlsBefore.executionPools,
        primaryDevelopmentPool: {
          ...controlsBefore.executionPools.primaryDevelopmentPool,
          controls: {
            ...controlsBefore.executionPools.primaryDevelopmentPool.controls,
            leaseMs: controlsBefore.executionPools.primaryDevelopmentPool.controls.leaseMs + 60_000,
          },
        },
      },
    };
    const controlsDiff = diffSupervisionDefaultsForAudit(controlsBefore, controlsAfter);
    expect(controlsDiff.changedFields).toContain('primaryPoolControls');
    expect(controlsDiff.after?.primaryPoolControls.leaseMs).toBe(
      controlsBefore.executionPools.primaryDevelopmentPool.controls.leaseMs + 60_000,
    );

    // Long (>128 chars) normalized valid model, preset, and pool ccPresetId/model sharing an identical 128-char prefix
    // still produce changedFields while persisted before/after snapshots stay capped at 128 chars.
    const longPrefix = 'provider/' + 'segment-'.repeat(16); // > 128 chars
    expect(longPrefix.length).toBeGreaterThan(128);
    const makeLongCfg = (suffix: string) => {
      const basePoolEntry = {
        agentType: 'codex-sdk' as const,
        providerFamily: 'openai',
        runtimeType: 'transport' as const,
        model: `${longPrefix}pool-${suffix}`,
        ccPresetId: `${longPrefix}cc-${suffix}`,
      };
      return normalizeSupervisorDefaultConfig({
        backend: 'codex-sdk',
        model: `${longPrefix}model-${suffix}`,
        preset: `${longPrefix}preset-${suffix}`,
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        pairMaxConcurrency: 4,
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: {
            configs: [{ ...basePoolEntry, role: 'both', capabilityId: buildSupervisionExecutionCapabilityId(basePoolEntry) }],
            controls: { maxConcurrency: 4, maxSpawned: 30, leaseMs: 1_800_000, changeBudget: 200, auditHeadroomPerProviderFamily: 1 },
          },
          economyTaskPool: {
            configs: [],
            controls: { maxConcurrency: 2, maxSpawned: 15, leaseMs: 900_000, changeBudget: 40, auditHeadroomPerProviderFamily: 1 },
          },
        },
      });
    };
    const longBeforeCfg = makeLongCfg('alpha');
    const longAfterCfg = makeLongCfg('beta');
    expect(longBeforeCfg.model.length).toBeGreaterThan(128);
    expect(longBeforeCfg.preset?.length).toBeGreaterThan(128);
    const longDiff = diffSupervisionDefaultsForAudit(longBeforeCfg, longAfterCfg);
    expect(longDiff.changedFields).toEqual(expect.arrayContaining(['model', 'preset', 'primaryPool']));
    expect(longDiff.before?.model).toHaveLength(128);
    expect(longDiff.after?.model).toHaveLength(128);
    expect(longDiff.before?.preset).toHaveLength(128);
    expect(longDiff.before?.primaryPool[0].model).toHaveLength(128);
    expect(longDiff.before?.primaryPool[0].ccPresetId).toHaveLength(128);
  });

  it('audits PUT and DELETE /api/preferences/supervision_user_default with before/after diff and ignores unrelated pref keys', async () => {
    const { preferencesRoutes } = await import('../src/routes/preferences.js');
    const db = makeMockDb();
    const app = new Hono<{ Bindings: { DB: typeof db }; Variables: { userId: string } }>()
      .use('*', async (c, next) => {
        c.set('clientIp' as never, '198.51.100.42' as never);
        await next();
      })
      .route('/api/preferences', preferencesRoutes as never);

    const initial = makePoolConfig({ model: 'gpt-6-luna', concurrency: 3 });
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(initial));

    const updated = makePoolConfig({ model: 'gpt-6-sol', role: 'auditor', concurrency: 6 });
    const putRes = await app.request(
      `/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Platform': 'desktop',
          'X-App-Version': '1.2.3',
          'X-Bundle-Version': 'b42',
        },
        body: JSON.stringify({ value: updated }),
      },
      { DB: db },
    );
    expect(putRes.status).toBe(200);
    expect(auditInserts).toHaveLength(1);
    const putRow = parseLastAuditRow();
    expect(putRow).toMatchObject({
      userId: 'owner-1',
      serverId: null,
      action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_UPDATE,
      ip: '198.51.100.42',
      platform: 'desktop',
      appVersion: '1.2.3',
      bundleVersion: 'b42',
      outcomeCode: 'success',
    });
    expect(putRow.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
      actorUserId: 'owner-1',
      revision: 1,
      before: { model: 'gpt-6-luna', pairMaxConcurrency: 3 },
      after: { model: 'gpt-6-sol', pairMaxConcurrency: 6 },
      source: { route: 'PUT /api/preferences/:key' },
    });
    expect(putRow.details.changedFields).toEqual(expect.arrayContaining(['model', 'pairMaxConcurrency', 'primaryPool']));
    expect(loggerInfoCalls.some((c) => c.msg === 'Supervision defaults updated')).toBe(true);

    // Unrelated pref key must not create supervision audit entries.
    const otherRes = await app.request(
      '/api/preferences/app_theme',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'light' }),
      },
      { DB: db },
    );
    expect(otherRes.status).toBe(200);
    expect(auditInserts).toHaveLength(1);

    // DELETE captures before snapshot and null after.
    const delRes = await app.request(
      `/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`,
      { method: 'DELETE', headers: { 'X-Real-IP': '198.51.100.99' } },
      { DB: db },
    );
    expect(delRes.status).toBe(200);
    expect(auditInserts).toHaveLength(2);
    const delRow = parseLastAuditRow();
    expect(delRow.action).toBe(SUPERVISION_AUDIT_ACTIONS.DEFAULTS_DELETE);
    expect(delRow.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
      actorUserId: 'owner-1',
      revision: 2,
      before: { model: 'gpt-6-sol', pairMaxConcurrency: 6 },
      after: null,
      source: { route: 'DELETE /api/preferences/:key' },
    });
  });

  it('audits daemon PUT with sanitized auditSource, supports old daemons without auditSource, and never writes audit on 409/400/403', async () => {
    const { serverRoutes } = await import('../src/routes/server.js');
    const db = makeMockDb();
    const app = new Hono<{ Bindings: { DB: typeof db } }>().route('/api/server', serverRoutes as never);

    const cfg1 = makePoolConfig({ model: 'gpt-6-luna', concurrency: 4 });
    const putMcp = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner',
          'X-Forwarded-For': '203.0.113.55',
        },
        body: JSON.stringify({
          defaults: cfg1,
          auditSource: {
            toolName: SUPERVISION_AUDIT_SOURCE_TOOL_NAMES.EXECUTION_POOL_SET,
            sourceSessionName: 'deck_app_brain',
            sourceProjectName: 'imcodes',
            apiKey: 'must-not-leak',
          },
        }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(putMcp.status).toBe(200);
    expect(auditInserts).toHaveLength(1);
    const row1 = parseLastAuditRow();
    expect(row1).toMatchObject({
      userId: 'owner-1',
      serverId: 'srv-1',
      action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_UPDATE,
      ip: '203.0.113.55',
    });
    expect(row1.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.MCP,
      actorUserId: 'owner-1',
      revision: 1,
      before: null,
      after: { model: 'gpt-6-luna', pairMaxConcurrency: 4 },
      source: {
        route: 'PUT /api/server/:id/supervision/user-defaults/daemon',
        sourceServerId: 'srv-1',
        toolName: 'execution_pool_set',
        sourceSessionName: 'deck_app_brain',
        sourceProjectName: 'imcodes',
      },
    });
    expect(JSON.stringify(row1.details)).not.toContain('must-not-leak');

    // 409 conflict must NOT emit audit log.
    const countBeforeError = auditInserts.length;
    const conflictRes = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner' },
        body: JSON.stringify({ defaults: cfg1, expectedRevision: 99 }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(conflictRes.status).toBe(409);

    // 400 invalid defaults must NOT emit audit log.
    const badRes = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner' },
        body: JSON.stringify({ defaults: 'invalid' }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(badRes.status).toBe(400);

    // 403 invalid machine authority must NOT emit audit log.
    auditState.daemonAuthorityKind = 'invalid';
    const forbiddenRes = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SHARED_MACHINE_AUTHORITY_HEADER]: 'forged' },
        body: JSON.stringify({ defaults: cfg1, scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(forbiddenRes.status).toBe(403);
    expect(auditInserts).toHaveLength(countBeforeError);

    // Participant targeting account scope downgrades to device scope and records downgrade metadata in audit log.
    auditState.daemonAuthorityKind = 'participant';
    const downgradedRes = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_part' },
        body: JSON.stringify({ defaults: cfg1, scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(downgradedRes.status).toBe(200);
    const downgradeRow = parseLastAuditRow();
    expect(downgradeRow.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.SHARE_PARTICIPANT,
    });

    // Legacy daemon without auditSource writing device scope as participant succeeds and records actorKind='share_participant'.
    const deviceCfg = makePoolConfig({ model: 'gpt-6-sol', concurrency: 2 });
    const partRes = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_part' },
        body: JSON.stringify({ defaults: deviceCfg, auditSource: ['legacy-bad-shape'] }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(partRes.status).toBe(200);
    const row2 = parseLastAuditRow();
    expect(row2.userId).toBe('owner-1');
    expect(row2.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.SHARE_PARTICIPANT,
      actorUserId: 'participant-1',
      deviceOverrideEnabledBefore: true,
      deviceOverrideEnabledAfter: true,
      before: { model: 'gpt-6-luna' },
      after: { model: 'gpt-6-sol', pairMaxConcurrency: 2 },
    });

    // Non-shared owner explicit scope='account' writes account scope and audits actorKind='mcp' (with auditSource) / 'daemon' (without).
    auditState.daemonAuthorityKind = 'owner';
    const accountCfgMcp = makePoolConfig({ model: 'gpt-6-pro', concurrency: 5 });
    const accountMcpRes = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner' },
        body: JSON.stringify({
          defaults: accountCfgMcp,
          scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
          auditSource: {
            toolName: SUPERVISION_AUDIT_SOURCE_TOOL_NAMES.EXECUTION_POOL_SET,
            sourceSessionName: 'deck_app_brain',
            sourceProjectName: 'imcodes',
          },
        }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(accountMcpRes.status).toBe(200);
    const accountMcpRow = parseLastAuditRow();
    expect(accountMcpRow.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.MCP,
      actorUserId: 'owner-1',
      after: { model: 'gpt-6-pro', pairMaxConcurrency: 5 },
      source: {
        route: 'PUT /api/server/:id/supervision/user-defaults/daemon',
        sourceServerId: 'srv-1',
        toolName: 'execution_pool_set',
      },
    });
    expect(accountMcpRow.details).not.toHaveProperty('downgradedFromScope');

    const accountCfgDaemon = makePoolConfig({ model: 'gpt-6-luna', concurrency: 6 });
    const accountDaemonRes = await app.request(
      '/api/server/srv-1/supervision/user-defaults/daemon',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SHARED_MACHINE_AUTHORITY_HEADER]: 'trg_owner' },
        body: JSON.stringify({
          defaults: accountCfgDaemon,
          scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
        }),
      },
      { DB: db, JWT_SIGNING_KEY: 'secret' },
    );
    expect(accountDaemonRes.status).toBe(200);
    const accountDaemonRow = parseLastAuditRow();
    expect(accountDaemonRow.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.DAEMON,
      actorUserId: 'owner-1',
      before: { model: 'gpt-6-pro', pairMaxConcurrency: 5 },
      after: { model: 'gpt-6-luna', pairMaxConcurrency: 6 },
    });
    expect(accountDaemonRow.details).not.toHaveProperty('downgradedFromScope');
  });

  it('audits session-mgmt defaults updates (including share_participant actorUserId and deviceOverride toggle) and auto-resolve only when wrote=true', async () => {
    const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');
    const db = makeMockDb();
    const app = new Hono<{ Bindings: { DB: typeof db } }>().route('/api/server', sessionMgmtRoutes as never);

    // Share participant writes device override on owner's server -> user_id = owner-1, actorKind = share_participant, actorUserId = participant-1.
    auditState.actorUserId = 'participant-1';
    auditState.shareKind = 'share';
    auditState.shareRole = 'participant';
    const partDefaults = makePoolConfig({ model: 'gpt-6-sol', concurrency: 3 });
    const putPart = await app.request(
      '/api/server/srv-1/sessions/deck_app_brain/supervision/defaults',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaults: partDefaults, deviceOverrideEnabled: true }),
      },
      { DB: db },
    );
    expect(putPart.status).toBe(200);
    const rowPart = parseLastAuditRow();
    expect(rowPart.userId).toBe('owner-1');
    expect(rowPart.serverId).toBe('srv-1');
    expect(rowPart.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.SHARE_PARTICIPANT,
      actorUserId: 'participant-1',
      deviceOverrideEnabledBefore: false,
      deviceOverrideEnabledAfter: true,
    });

    // Owner turns off device override only (no explicit defaults) -> scope='device', before=device defaults, after=null, changedFields includes deviceOverrideEnabled.
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(makePoolConfig({ model: 'gpt-6-luna', concurrency: 4 })));
    auditState.actorUserId = 'owner-1';
    auditState.shareKind = 'owner';
    auditState.shareRole = 'owner';
    const putDisableOverride = await app.request(
      '/api/server/srv-1/sessions/deck_app_brain/supervision/defaults',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceOverrideEnabled: false }),
      },
      { DB: db },
    );
    expect(putDisableOverride.status).toBe(200);
    const rowDisable = parseLastAuditRow();
    expect(rowDisable.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
      actorUserId: 'owner-1',
      deviceOverrideEnabledBefore: true,
      deviceOverrideEnabledAfter: false,
      before: { model: 'gpt-6-sol', pairMaxConcurrency: 3 },
      after: null,
    });
    expect(rowDisable.details.changedFields).toContain('deviceOverrideEnabled');

    // Re-enable device override B while account is A, then disable override AND write account = B -> must audit A -> B (not B -> B) plus deviceOverrideEnabled true -> false.
    const accountA = makePoolConfig({ model: 'gpt-6-luna', concurrency: 4 });
    const deviceB = makePoolConfig({ model: 'gpt-6-sol', concurrency: 9 });
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(accountA));
    prefsStore.set(`owner-1:${supervisorServerOverridePrefKey('srv-1')}`, JSON.stringify({ enabled: true, defaults: deviceB }));
    const putDisableWithAccountWrite = await app.request(
      '/api/server/srv-1/sessions/deck_app_brain/supervision/defaults',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceOverrideEnabled: false, defaults: deviceB }),
      },
      { DB: db },
    );
    expect(putDisableWithAccountWrite.status).toBe(200);
    const rowDisableAndAccount = parseLastAuditRow();
    expect(rowDisableAndAccount.details).toMatchObject({
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.OWNER,
      actorUserId: 'owner-1',
      deviceOverrideEnabledBefore: true,
      deviceOverrideEnabledAfter: false,
      before: { model: 'gpt-6-luna', pairMaxConcurrency: 4 },
      after: { model: 'gpt-6-sol', pairMaxConcurrency: 9 },
    });
    expect(rowDisableAndAccount.details.changedFields).toEqual(
      expect.arrayContaining(['model', 'pairMaxConcurrency', 'deviceOverrideEnabled']),
    );

    // Auto-resolve when already configured -> wrote === false -> NO audit row!
    const autoCfg = makePoolConfig({ backend: 'claude-code-sdk', model: 'sonnet', concurrency: 4 });
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(autoCfg));
    const countBeforeIdempotentAuto = auditInserts.length;
    const autoHit = await app.request(
      '/api/server/srv-1/supervision/auto-resolve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentType: 'claude-code-sdk' }),
      },
      { DB: db },
    );
    expect(autoHit.status).toBe(200);
    expect(auditInserts).toHaveLength(countBeforeIdempotentAuto);

    // Auto-resolve when unconfigured -> wrote === true -> emits DEFAULTS_AUTO_RESOLVE with triggerContext.
    prefsStore.delete(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`);
    prefsStore.delete(`owner-1:${supervisorServerOverridePrefKey('srv-1')}`);
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-1',
      ok: true,
      defaults: autoCfg,
    });
    const autoWrite = await app.request(
      '/api/server/srv-1/supervision/auto-resolve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentType: 'claude-code-sdk', requestedModel: 'opus' }),
      },
      { DB: db },
    );
    expect(autoWrite.status).toBe(200);
    expect(auditInserts).toHaveLength(countBeforeIdempotentAuto + 1);
    const autoRow = parseLastAuditRow();
    expect(autoRow.action).toBe(SUPERVISION_AUDIT_ACTIONS.DEFAULTS_AUTO_RESOLVE);
    expect(autoRow.details).toMatchObject({
      actorKind: SUPERVISION_AUDIT_ACTOR_KINDS.AUTO_RESOLVE,
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      deviceOverrideEnabledAfter: true,
      source: {
        route: '/api/server/srv-1/supervision/auto-resolve',
        sourceServerId: 'srv-1',
        agentType: 'claude-code-sdk',
        requestedModel: 'opus',
      },
    });
    expect(prefsStore.has(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)).toBe(false);
    expect(JSON.parse(prefsStore.get(`owner-1:${supervisorServerOverridePrefKey('srv-1')}`)!)).toMatchObject({
      enabled: true,
      defaults: { model: 'sonnet' },
    });
  });

  it('fails open when audit_log DB insert throws while preserving HTTP 200 and logging logger.error', async () => {
    const { preferencesRoutes } = await import('../src/routes/preferences.js');
    const db = makeMockDb();
    auditState.failInsert = true;
    const app = new Hono<{ Bindings: { DB: typeof db }; Variables: { userId: string } }>()
      .route('/api/preferences', preferencesRoutes as never);

    const cfg = makePoolConfig({ model: 'gpt-6-luna', concurrency: 4 });
    const res = await app.request(
      `/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: cfg }),
      },
      { DB: db },
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, revision: 1 });
    expect(loggerErrorCalls.some((c) => c.msg === 'Supervision defaults audit log write failed')).toBe(true);
  });

  it('POST /supervision/execution-pool/switch-models supports dryRun non-mutation, persist+audit+push, daemon-offline handling, and participant downgrade', async () => {
    const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');
    const db = makeMockDb();
    const app = new Hono<{ Bindings: { DB: typeof db }; Variables: { userId: string; role: string } }>()
      .use('*', async (c, next) => {
        c.set('userId', auditState.actorUserId);
        c.set('role', 'user');
        await next();
      })
      .route('/api/server', sessionMgmtRoutes as never);

    const baseCfg = makePoolConfig({ model: 'claude-sonnet-4-5', concurrency: 4 });
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(baseCfg));
    const initialAudits = auditInserts.length;
    sendToDaemonMock.mockClear();
    sendMachineConfigRequestMock.mockClear();

    // 0. Denied share role (viewer) -> 403, zero DB write, zero audit, zero push, zero daemon RPC
    const savedActor = auditState.actorUserId;
    const savedShareKind = auditState.shareKind;
    const savedShareRole = auditState.shareRole;
    auditState.actorUserId = 'viewer-1';
    auditState.shareKind = 'share';
    auditState.shareRole = 'viewer';
    const beforeDeniedPrefs = prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`);
    const deniedRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' }],
          switchSessions: true,
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(deniedRes.status).toBe(403);
    expect(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)).toBe(beforeDeniedPrefs);
    expect(auditInserts).toHaveLength(initialAudits);
    expect(sendToDaemonMock).not.toHaveBeenCalled();
    expect(sendMachineConfigRequestMock).not.toHaveBeenCalled();
    auditState.actorUserId = savedActor;
    auditState.shareKind = savedShareKind;
    auditState.shareRole = savedShareRole;

    // 1. Invalid request (removed provider gemini) -> 400
    const badRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ switches: [{ toProvider: 'gemini', toModel: 'x' }] }),
      },
      { DB: db },
    );
    expect(badRes.status).toBe(400);

    // 2. dryRun with switchSessions=true when daemon offline -> 502, no DB/audit mutation
    sendMachineConfigRequestMock.mockRejectedValueOnce(new Error('daemon_offline'));
    const dryFailRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' }],
          switchSessions: true,
          dryRun: true,
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(dryFailRes.status).toBe(502);
    expect(auditInserts).toHaveLength(initialAudits);
    expect(sendToDaemonMock).not.toHaveBeenCalled();

    // 3. dryRun with switchSessions=false -> 200, no DB/audit/push/session mutation
    sendMachineConfigRequestMock.mockClear();
    const dryOkRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' }],
          dryRun: true,
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(dryOkRes.status).toBe(200);
    await expect(dryOkRes.json()).resolves.toMatchObject({
      ok: true,
      dryRun: true,
      configUpdated: false,
      changed: true,
    });
    expect(auditInserts).toHaveLength(initialAudits);
    expect(sendToDaemonMock).not.toHaveBeenCalled();
    expect(sendMachineConfigRequestMock).not.toHaveBeenCalled();

    // 4. Apply with switchSessions=true when daemon returns results -> persists, audits with toolName, returns sessionResults
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId: 'req-switch-1',
      ok: true,
      sessionResults: [
        {
          sessionName: 'deck_sub_1',
          pool: 'primary',
          fromProvider: 'claude-code-sdk',
          toProvider: 'claude-code-sdk',
          fromModel: 'claude-sonnet-4-5',
          toModel: 'claude-opus-4-6',
          status: 'switched',
          applied: 'live',
        },
      ],
    });
    const applyRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' }],
          switchSessions: true,
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(applyRes.status).toBe(200);
    const applyJson = await applyRes.json() as Record<string, unknown>;
    expect(applyJson).toMatchObject({
      ok: true,
      dryRun: false,
      configUpdated: true,
      changed: true,
      sessionResults: [expect.objectContaining({ sessionName: 'deck_sub_1', status: 'switched' })],
    });
    expect(auditInserts).toHaveLength(initialAudits + 1);
    const lastAudit = parseLastAuditRow();
    expect(lastAudit.details).toMatchObject({
      source: {
        toolName: SUPERVISION_AUDIT_SOURCE_TOOL_NAMES.EXECUTION_POOL_SWITCH_MODELS,
      },
    });
    expect(sendToDaemonMock).toHaveBeenCalled();
    const pushedPayloads = sendToDaemonMock.mock.calls.map((c) => JSON.parse(String(c[0])) as {
      type?: string;
      revision?: number;
      defaults?: { executionPools?: { primaryDevelopmentPool?: { configs?: Array<{ model?: string }> } } };
    });
    expect(pushedPayloads.some((p) => (
      p.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED
      && typeof p.revision === 'number'
      && p.revision >= 1
      && p.defaults?.executionPools?.primaryDevelopmentPool?.configs?.[0]?.model === 'claude-opus-4-6'
    ))).toBe(true);

    // 5. Apply with switchSessions=true when daemon is offline -> config persists, sessionSwitchError surfaced explicitly
    sendMachineConfigRequestMock.mockRejectedValueOnce(new Error('daemon_offline'));
    const offlineApply = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ fromModel: 'claude-opus-4-6', toModel: 'claude-opus-4-7' }],
          switchSessions: true,
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(offlineApply.status).toBe(200);
    await expect(offlineApply.json()).resolves.toMatchObject({
      ok: true,
      configUpdated: true,
      changed: true,
      sessionResults: [],
      sessionSwitchError: 'daemon_offline',
    });

    // 6. Participant requesting account scope downgrades to device override
    sendToDaemonMock.mockClear();
    auditState.actorUserId = 'part-1';
    auditState.shareKind = 'share';
    auditState.shareRole = 'participant';
    const partRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ fromModel: 'claude-opus-4-7', toModel: 'claude-sonnet-4-6' }],
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(partRes.status).toBe(200);
    await expect(partRes.json()).resolves.toMatchObject({
      ok: true,
      configUpdated: true,
      accountUpdateFailed: true,
      downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
    });
    const partPushes = sendToDaemonMock.mock.calls.map((c) => JSON.parse(String(c[0])) as {
      type?: string;
      revision?: number;
      defaults?: { executionPools?: { primaryDevelopmentPool?: { configs?: Array<{ model?: string }> } } };
    });
    expect(partPushes.some((p) => (
      p.type === DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED
      && typeof p.revision === 'number'
      && p.revision >= 1
      && p.defaults?.executionPools?.primaryDevelopmentPool?.configs?.[0]?.model === 'claude-sonnet-4-6'
    ))).toBe(true);
  });

  it('validates sessionsOnly and ccPresetId rules and builds direct same-provider entries', () => {
    // Rejects missing switchSessions=true, empty sessionNames, missing provider/fromModel, cross-provider, removed provider, bad ccPresetId
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ provider: 'claude-code-sdk', fromModel: 'sonnet', toModel: 'opus' }],
      sessionsOnly: true,
      sessionNames: ['deck_sub_1'],
    })).toEqual({ error: 'sessionsOnly requires switchSessions=true' });

    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ provider: 'claude-code-sdk', fromModel: 'sonnet', toModel: 'opus' }],
      sessionsOnly: true,
      switchSessions: true,
      sessionNames: [],
    })).toEqual({ error: 'sessionsOnly requires a non-empty sessionNames array' });

    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ fromModel: 'sonnet', toModel: 'opus' }],
      sessionsOnly: true,
      switchSessions: true,
      sessionNames: ['deck_sub_1'],
    })).toEqual({ error: 'switches[0] requires provider and fromModel when sessionsOnly=true' });

    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ provider: 'claude-code-sdk', fromModel: 'sonnet', toProvider: 'codex-sdk', toModel: 'gpt-5.4' }],
      sessionsOnly: true,
      switchSessions: true,
      sessionNames: ['deck_sub_1'],
    })).toEqual({ error: 'switches[0] cannot change provider when sessionsOnly=true (claude-code-sdk -> codex-sdk)' });

    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ provider: 'gemini', fromModel: 'g1', toModel: 'g2' }],
      sessionsOnly: true,
      switchSessions: true,
      sessionNames: ['deck_sub_1'],
    })).toEqual({ error: 'unsupported provider: gemini' });

    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ provider: 'claude-code-sdk', fromModel: 'sonnet', toModel: 'opus', ccPresetId: '   ' }],
    })).toEqual({ error: 'switches[0].ccPresetId must be a non-empty string' });

    // Valid request with ccPresetId and sessionsOnly passes
    const valid = validateExecutionPoolBatchSwitchRequest({
      switches: [{
        pool: 'primary',
        provider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'haiku',
        ccPresetId: ' preset-1 ',
      }],
      sessionsOnly: true,
      switchSessions: true,
      skipBusySessions: true,
      sessionNames: ['deck_sub_1', 'deck_sub_1'],
    });
    expect(valid).toEqual({
      switches: [{
        pool: 'primary',
        provider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'haiku',
        ccPresetId: 'preset-1',
      }],
      switchSessions: true,
      skipBusySessions: true,
      sessionNames: ['deck_sub_1'],
      sessionsOnly: true,
      dryRun: false,
    });

    // buildDirectSessionSwitchEntries preserves ccPresetId, recomputes capabilityId, allows excluded dev models
    const built = buildDirectSessionSwitchEntries([
      {
        pool: 'primary',
        provider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'haiku',
        ccPresetId: 'preset-1',
      },
      // No-op skipped
      {
        pool: 'economy',
        provider: 'codex-sdk',
        fromModel: 'gpt-5.4',
        toModel: 'gpt-5.4',
      },
    ]);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.matchedEntries).toHaveLength(1);
      const entry = built.matchedEntries[0]!;
      expect(entry.pool).toBe('primary');
      expect(entry.before.ccPresetId).toBe('preset-1');
      expect(entry.after.ccPresetId).toBe('preset-1');
      expect(entry.before.capabilityId).toBe(buildSupervisionExecutionCapabilityId({
        agentType: 'claude-code-sdk',
        providerFamily: entry.before.providerFamily,
        runtimeType: entry.before.runtimeType,
        model: entry.before.model,
        ccPresetId: 'preset-1',
      }));
      expect(entry.after.capabilityId).toBe(buildSupervisionExecutionCapabilityId({
        agentType: 'claude-code-sdk',
        providerFamily: entry.after.providerFamily,
        runtimeType: entry.after.runtimeType,
        model: entry.after.model,
        ccPresetId: 'preset-1',
      }));
      expect(entry.before.capabilityId).not.toBe(entry.after.capabilityId);
    }

    // Rejects preset on non-preset backend, removed provider, and cross-provider
    const badPreset = buildDirectSessionSwitchEntries([
      { provider: 'agy-sdk', fromModel: 'gemini-3.8-flash-low', toModel: 'gemini-3.8-pro-high', ccPresetId: 'preset-1' },
    ]);
    expect(badPreset.ok).toBe(false);
    const badCross = buildDirectSessionSwitchEntries([
      { provider: 'claude-code-sdk', fromModel: 'sonnet', toProvider: 'codex-sdk', toModel: 'gpt-5.4' },
    ]);
    expect(badCross.ok).toBe(false);
    const badRemoved = buildDirectSessionSwitchEntries([
      { provider: 'gemini-sdk', fromModel: 'a', toModel: 'b' },
    ]);
    expect(badRemoved.ok).toBe(false);
  });

  it('handles POST execution-pool/switch-models with sessionsOnly=true without configured pool or mutations', async () => {
    const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');
    const db = makeMockDb();
    const app = new Hono<{ Bindings: { DB: typeof db }; Variables: { userId: string; role: string } }>()
      .use('*', async (c, next) => {
        c.set('userId', auditState.actorUserId);
        c.set('role', 'user');
        await next();
      })
      .route('/api/server', sessionMgmtRoutes as never);
    // Deliberately leave prefsStore EMPTY (no configured pool!)
    prefsStore.clear();
    const initialAudits = auditInserts.length;
    sendToDaemonMock.mockClear();
    sendMachineConfigRequestMock.mockReset();

    // 1. Live sessionsOnly switch succeeds without pool config, mutation, or DEFAULTS_UPDATE audit
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId: 'req-direct-1',
      ok: true,
      sessionResults: [{
        sessionName: 'deck_sub_cx_1',
        pool: 'primary',
        fromProvider: 'codex-sdk',
        toProvider: 'codex-sdk',
        fromModel: 'gpt-5.4',
        toModel: 'gpt-5.5',
        status: 'switched',
        applied: 'live',
      }],
    });
    const liveRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ pool: 'primary', provider: 'codex-sdk', fromModel: 'gpt-5.4', toModel: 'gpt-5.5' }],
          sessionNames: ['deck_sub_cx_1'],
          sessionsOnly: true,
          switchSessions: true,
          skipBusySessions: true,
          dryRun: false,
          scope: 'device',
        }),
      },
      { DB: db },
    );
    expect(liveRes.status).toBe(200);
    await expect(liveRes.json()).resolves.toMatchObject({
      ok: true,
      dryRun: false,
      configUpdated: false,
      changed: false,
      updatedEntries: [],
      unchangedEntries: [],
      sessionResults: [expect.objectContaining({ sessionName: 'deck_sub_cx_1', status: 'switched' })],
    });
    expect(prefsStore.size).toBe(0);
    expect(auditInserts).toHaveLength(initialAudits);
    expect(sendToDaemonMock).not.toHaveBeenCalled();

    // 2. dryRun=true with daemon offline returns 502
    sendMachineConfigRequestMock.mockRejectedValueOnce(new Error('daemon_offline'));
    const dryOffline = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ pool: 'primary', provider: 'codex-sdk', fromModel: 'gpt-5.4', toModel: 'gpt-5.5' }],
          sessionNames: ['deck_sub_cx_1'],
          sessionsOnly: true,
          switchSessions: true,
          dryRun: true,
        }),
      },
      { DB: db },
    );
    expect(dryOffline.status).toBe(502);

    // 3. dryRun=false with daemon error returns 200 with sessionSwitchError surfaced
    sendMachineConfigRequestMock.mockRejectedValueOnce(new Error('daemon_offline'));
    const liveOffline = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ pool: 'primary', provider: 'codex-sdk', fromModel: 'gpt-5.4', toModel: 'gpt-5.5' }],
          sessionNames: ['deck_sub_cx_1'],
          sessionsOnly: true,
          switchSessions: true,
          dryRun: false,
        }),
      },
      { DB: db },
    );
    expect(liveOffline.status).toBe(200);
    await expect(liveOffline.json()).resolves.toMatchObject({
      ok: true,
      configUpdated: false,
      changed: false,
      sessionResults: [],
      sessionSwitchError: 'daemon_offline',
    });

    // 4. dryRun=true with daemon ok returns preview results without mutations
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId: 'req-direct-dry',
      ok: true,
      sessionResults: [{
        sessionName: 'deck_sub_cx_1',
        pool: 'primary',
        fromProvider: 'codex-sdk',
        toProvider: 'codex-sdk',
        fromModel: 'gpt-5.4',
        toModel: 'gpt-5.5',
        status: 'would_switch',
      }],
    });
    const dryOk = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{ pool: 'primary', provider: 'codex-sdk', fromModel: 'gpt-5.4', toModel: 'gpt-5.5' }],
          sessionNames: ['deck_sub_cx_1'],
          sessionsOnly: true,
          switchSessions: true,
          dryRun: true,
        }),
      },
      { DB: db },
    );
    expect(dryOk.status).toBe(200);
    await expect(dryOk.json()).resolves.toMatchObject({
      ok: true,
      dryRun: true,
      configUpdated: false,
      changed: false,
      sessionResults: [expect.objectContaining({ sessionName: 'deck_sub_cx_1', status: 'would_switch' })],
    });
    expect(prefsStore.size).toBe(0);
    expect(auditInserts).toHaveLength(initialAudits);
  });

  it('isolates preset-backed and capabilityId-targeted switches in applyExecutionPoolModelSwitches and POST switch-models', async () => {
    const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');
    const db = makeMockDb();
    const app = new Hono<{ Bindings: { DB: typeof db }; Variables: { userId: string; role: string } }>()
      .use('*', async (c, next) => {
        c.set('userId', auditState.actorUserId);
        c.set('role', 'user');
        await next();
      })
      .route('/api/server', sessionMgmtRoutes as never);

    const makeEntry = (ccPresetId?: string) => {
      const base = {
        agentType: 'claude-code-sdk',
        providerFamily: 'anthropic',
        runtimeType: 'transport' as const,
        model: 'claude-sonnet-4-5',
        ...(ccPresetId !== undefined ? { ccPresetId } : {}),
        role: 'executor' as const,
      };
      return { ...base, capabilityId: buildSupervisionExecutionCapabilityId(base) };
    };
    const presetA = makeEntry('preset-A');
    const presetB = makeEntry('preset-B');
    const noPreset = makeEntry();

    // Validation rejects empty/whitespace capabilityId, while accepting real long encoded/CJK/128+-char preset capabilityIds
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ provider: 'claude-code-sdk', fromModel: 'claude-sonnet-4-5', toModel: 'opus[1M]', capabilityId: '   ' }],
    })).toEqual({ error: 'switches[0].capabilityId must be a non-empty string' });

    const cjkPresetId = '华东研发团队内部模型服务主线路高性能专用配置';
    const cjkEntry = makeEntry(cjkPresetId);
    expect(cjkEntry.capabilityId.length).toBeGreaterThan(256);
    const specialPresetId = 'team/alpha:prod?region=cn&tier=主线路#1';
    const specialEntry = makeEntry(specialPresetId);
    const boundary128PresetId = '中'.repeat(128);
    const boundary128Entry = makeEntry(boundary128PresetId);
    const over128PresetId = '超长预设'.repeat(35);
    const over128Entry = makeEntry(over128PresetId);

    for (const longEntry of [cjkEntry, specialEntry, boundary128Entry, over128Entry]) {
      const validated = validateExecutionPoolBatchSwitchRequest({
        switches: [{
          pool: 'primary',
          capabilityId: longEntry.capabilityId,
          ccPresetId: longEntry.ccPresetId,
          provider: 'claude-code-sdk',
          fromModel: 'claude-sonnet-4-5',
          toModel: 'opus[1M]',
        }],
        switchSessions: true,
        scope: 'account',
      });
      expect(validated).not.toHaveProperty('error');
    }

    // Route POST switch-models with long CJK + encoded + 128-char preset entries updates and dispatches ONLY the exact target
    const longPools = {
      state: 'configured' as const,
      primaryDevelopmentPool: {
        configs: [cjkEntry, specialEntry, boundary128Entry, over128Entry, noPreset],
        controls: makePoolConfig({ model: 'claude-sonnet-4-5', concurrency: 4 }).executionPools.primaryDevelopmentPool.controls,
      },
      economyTaskPool: {
        configs: [],
        controls: makePoolConfig({ model: 'claude-sonnet-4-5', concurrency: 4 }).executionPools.economyTaskPool.controls,
      },
    };
    const longCfg = {
      ...makePoolConfig({ model: 'claude-sonnet-4-5', concurrency: 4 }),
      executionPools: longPools,
    };
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(longCfg));
    sendMachineConfigRequestMock.mockReset();
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId: 'req-cjk-preset',
      ok: true,
      sessionResults: [{
        sessionName: 'deck_sub_cjk',
        pool: 'primary',
        fromProvider: 'claude-code-sdk',
        toProvider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'opus[1M]',
        status: 'switched',
      }],
    });
    const cjkRes = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{
            pool: 'primary',
            capabilityId: cjkEntry.capabilityId,
            ccPresetId: cjkPresetId,
            provider: 'claude-code-sdk',
            fromModel: 'claude-sonnet-4-5',
            toModel: 'opus[1M]',
          }],
          switchSessions: true,
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(cjkRes.status).toBe(200);
    const savedLong = JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!) as typeof longCfg;
    const savedLongPrimary = savedLong.executionPools.primaryDevelopmentPool.configs;
    expect(savedLongPrimary.find((c) => c.ccPresetId === cjkPresetId)?.model).toBe('opus[1M]');
    expect(savedLongPrimary.find((c) => c.ccPresetId === specialPresetId)?.model).toBe('claude-sonnet-4-5');
    expect(savedLongPrimary.find((c) => c.ccPresetId === boundary128PresetId)?.model).toBe('claude-sonnet-4-5');
    expect(savedLongPrimary.find((c) => c.ccPresetId === over128PresetId)?.model).toBe('claude-sonnet-4-5');
    expect(savedLongPrimary.find((c) => c.ccPresetId === undefined)?.model).toBe('claude-sonnet-4-5');
    expect(sendMachineConfigRequestMock).toHaveBeenCalledTimes(1);
    const cjkRpc = sendMachineConfigRequestMock.mock.calls[0]?.[0] as { matchedEntries: Array<{ before: { capabilityId: string } }> };
    expect(cjkRpc.matchedEntries.map((m) => m.before.capabilityId)).toEqual([cjkEntry.capabilityId]);

    const pools = {
      state: 'configured' as const,
      primaryDevelopmentPool: {
        configs: [presetA, presetB, noPreset],
        controls: makePoolConfig({ model: 'claude-sonnet-4-5', concurrency: 4 }).executionPools.primaryDevelopmentPool.controls,
      },
      economyTaskPool: {
        configs: [],
        controls: makePoolConfig({ model: 'claude-sonnet-4-5', concurrency: 4 }).executionPools.economyTaskPool.controls,
      },
    };

    // 1. ccPresetId-scoped rule matches ONLY presetA
    const onlyA = applyExecutionPoolModelSwitches(pools, [{
      pool: 'primary',
      provider: 'claude-code-sdk',
      fromModel: 'claude-sonnet-4-5',
      ccPresetId: 'preset-A',
      toModel: 'opus[1M]',
    }]);
    expect(onlyA.ok).toBe(true);
    if (onlyA.ok) {
      expect(onlyA.matchedEntries.map((m) => m.before.capabilityId)).toEqual([presetA.capabilityId]);
    }

    // 2. capabilityId-scoped rule matches ONLY noPreset
    const onlyNoPreset = applyExecutionPoolModelSwitches(pools, [{
      pool: 'primary',
      capabilityId: noPreset.capabilityId,
      provider: 'claude-code-sdk',
      fromModel: 'claude-sonnet-4-5',
      toModel: 'opus[1M]',
    }]);
    expect(onlyNoPreset.ok).toBe(true);
    if (onlyNoPreset.ok) {
      expect(onlyNoPreset.matchedEntries.map((m) => m.before.capabilityId)).toEqual([noPreset.capabilityId]);
    }

    // 3. Batch wildcard rule (no ccPresetId, no capabilityId) still matches all three
    const allThree = applyExecutionPoolModelSwitches(pools, [{
      pool: 'primary',
      provider: 'claude-code-sdk',
      fromModel: 'claude-sonnet-4-5',
      toModel: 'opus[1M]',
    }]);
    expect(allThree.ok).toBe(true);
    if (allThree.ok) {
      expect(allThree.matchedEntries.map((m) => m.before.capabilityId)).toEqual([
        presetA.capabilityId,
        presetB.capabilityId,
        noPreset.capabilityId,
      ]);
    }

    // 4. Route POST switch-models with capabilityId + ccPresetId updates and dispatches ONLY presetA
    const baseCfg = {
      ...makePoolConfig({ model: 'claude-sonnet-4-5', concurrency: 4 }),
      executionPools: pools,
    };
    prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(baseCfg));
    sendMachineConfigRequestMock.mockReset();
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
      requestId: 'req-preset-a',
      ok: true,
      sessionResults: [{
        sessionName: 'deck_sub_preset_a',
        pool: 'primary',
        fromProvider: 'claude-code-sdk',
        toProvider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'opus[1M]',
        status: 'switched',
      }],
    });
    const res = await app.request(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          switches: [{
            pool: 'primary',
            capabilityId: presetA.capabilityId,
            ccPresetId: 'preset-A',
            provider: 'claude-code-sdk',
            fromModel: 'claude-sonnet-4-5',
            toModel: 'opus[1M]',
          }],
          switchSessions: true,
          scope: 'account',
        }),
      },
      { DB: db },
    );
    expect(res.status).toBe(200);
    const saved = JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!) as typeof baseCfg;
    const savedPrimary = saved.executionPools.primaryDevelopmentPool.configs;
    expect(savedPrimary.find((c) => c.ccPresetId === 'preset-A')?.model).toBe('opus[1M]');
    expect(savedPrimary.find((c) => c.ccPresetId === 'preset-B')?.model).toBe('claude-sonnet-4-5');
    expect(savedPrimary.find((c) => c.ccPresetId === undefined)?.model).toBe('claude-sonnet-4-5');
    expect(sendMachineConfigRequestMock).toHaveBeenCalledTimes(1);
    const rpcPayload = sendMachineConfigRequestMock.mock.calls[0]?.[0] as { matchedEntries: Array<{ before: { capabilityId: string } }> };
    expect(rpcPayload.matchedEntries.map((m) => m.before.capabilityId)).toEqual([presetA.capabilityId]);
  });

  it('allows shared/team-host owner to preview, switch sessionsOnly, and apply scope=account via execution-pool/switch-models without downgrade', async () => {
    const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');
    const sharedMod = await import('../src/security/daemon-scope.js');
    const db = makeMockDb();
    const app = new Hono<{ Bindings: { DB: typeof db }; Variables: { userId: string; role: string } }>()
      .use('*', async (c, next) => {
        c.set('userId', 'owner-1');
        c.set('role', 'user');
        await next();
      })
      .route('/api/server', sessionMgmtRoutes as never);

    vi.mocked(sharedMod.isSharedOrContributedServer).mockResolvedValue(true);
    try {
      const baseCfg = makePoolConfig({ backend: 'claude-code-sdk', model: 'claude-sonnet-4-5', concurrency: 4 });
      prefsStore.set(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`, JSON.stringify(baseCfg));
      const targetEntry = baseCfg.executionPools.primaryDevelopmentPool.configs[0]!;

      // 1. sessionsOnly branch returns canEditAccountDefaults=true for shared-host owner.
      sendMachineConfigRequestMock.mockResolvedValueOnce({
        type: EXECUTION_POOL_SWITCH_MODELS_MSG.RESPONSE,
        requestId: 'req-shared-so',
        ok: true,
        sessionResults: [],
      });
      const sessionsOnlyRes = await app.request(
        '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionsOnly: true,
            switchSessions: true,
            sessionNames: ['deck_sub_1'],
            dryRun: true,
            scope: 'device',
            switches: [{
              pool: 'primary',
              provider: targetEntry.agentType,
              fromModel: targetEntry.model,
              toModel: 'opus[1M]',
            }],
          }),
        },
        { DB: db },
      );
      expect(sessionsOnlyRes.status).toBe(200);
      await expect(sessionsOnlyRes.json()).resolves.toMatchObject({
        ok: true,
        canEditAccountDefaults: true,
      });

      // 2. dryRun branch with scope='account' returns canEditAccountDefaults=true with no downgrade.
      const dryRunRes = await app.request(
        '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dryRun: true,
            scope: 'account',
            switches: [{
              pool: 'primary',
              capabilityId: targetEntry.capabilityId,
              provider: targetEntry.agentType,
              fromModel: targetEntry.model,
              toModel: 'opus[1M]',
            }],
          }),
        },
        { DB: db },
      );
      expect(dryRunRes.status).toBe(200);
      const dryRunBody = await dryRunRes.json() as Record<string, unknown>;
      expect(dryRunBody).toMatchObject({
        ok: true,
        dryRun: true,
        changed: true,
        canEditAccountDefaults: true,
      });
      expect(dryRunBody.accountUpdateFailed).toBeUndefined();
      expect(dryRunBody.downgradedFromScope).toBeUndefined();

      // 3. apply branch with scope='account' persists directly to owner user_default with no downgrade.
      const applyRes = await app.request(
        '/api/server/srv-1/sessions/deck_proj_brain/supervision/execution-pool/switch-models',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dryRun: false,
            scope: 'account',
            switchSessions: false,
            switches: [{
              pool: 'primary',
              capabilityId: targetEntry.capabilityId,
              provider: targetEntry.agentType,
              fromModel: targetEntry.model,
              toModel: 'opus[1M]',
            }],
          }),
        },
        { DB: db },
      );
      expect(applyRes.status).toBe(200);
      const applyBody = await applyRes.json() as Record<string, unknown>;
      expect(applyBody).toMatchObject({
        ok: true,
        configUpdated: true,
        changed: true,
        canEditAccountDefaults: true,
      });
      expect(applyBody.accountUpdateFailed).toBeUndefined();
      expect(applyBody.downgradedFromScope).toBeUndefined();
      const saved = JSON.parse(prefsStore.get(`owner-1:${SUPERVISION_USER_DEFAULT_PREF_KEY}`)!) as typeof baseCfg;
      expect(saved.executionPools.primaryDevelopmentPool.configs[0]?.model).toBe('opus[1M]');
      expect(prefsStore.has('owner-1:supervision.server_override:srv-1')).toBe(false);
    } finally {
      vi.mocked(sharedMod.isSharedOrContributedServer).mockResolvedValue(false);
    }
  });
});
