import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { expandTilde } from '../../src/util/expand-tilde.js';
import {
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MCP_GROUP_ID,
  ADVISORY_COUNCIL_MCP_TOOL,
} from '../../shared/advisory-council.js';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_ERRORS,
  ORG_UNIT_KINDS,
  ORG_UNIT_MCP_GROUP,
  ORG_UNIT_MCP_TOOL,
  ORG_UNIT_PROVISION_HOOK_PATH,
  type OrgUnitBinding,
  type OrgUnitRecord,
} from '../../shared/org-units.js';
import { sessionIdentitySessionKey } from '../../shared/session-identity.js';
import {
  __resetOrgUnitProvisionLocksForTests,
  provisionDepartmentOnDaemon,
  type ProvisionDepartmentDeps,
} from '../../src/daemon/org-units-provision.js';
import { closeHookServer, startHookServer } from '../../src/daemon/hook-server.js';
import { createMemoryMcpServer, mergeDefaultToolDeps } from '../../src/daemon/memory-mcp-server.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeSession(overrides: Partial<SessionRecord> & Pick<SessionRecord, 'name'>): SessionRecord {
  return {
    projectName: 'hq',
    role: 'brain',
    agentType: 'agy-sdk',
    projectDir: '/tmp/hq',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeHarness() {
  const sessions = new Map<string, SessionRecord>([
    ['deck_hq_brain', makeSession({ name: 'deck_hq_brain', projectName: 'hq' })],
  ]);
  const units = new Map<string, OrgUnitRecord>();
  const bindings = new Map<string, OrgUnitBinding>();
  let createSessionCalls = 0;
  let patchCalls = 0;
  let bindCalls = 0;
  let councilCalls = 0;
  let failPatchOnce = false;
  let failBindOnce = false;
  let failCouncilOnce = false;
  let sessionCreateDelayMs = 0;
  let availableAgent: string | null = 'agy-sdk';

  const makeUnit = (id: string, kind: OrgUnitRecord['kind'], name: string, parentId: string | null): OrgUnitRecord => ({
    id,
    userId: 'u1',
    parentId,
    kind,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: null,
    headSessionKey: null,
    identityContent: '',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1,
    updatedAt: 1,
  });

  const deps: ProvisionDepartmentDeps = {
    getSession: (name) => sessions.get(name),
    listSessions: () => [...sessions.values()],
    resolveServerId: async () => 'srv1',
    detectDefaultAgentType: async () => availableAgent,
    invokeOrgUnits: async (rawArgs) => {
      const args = rawArgs as Record<string, unknown>;
      if (args.action === 'list') {
        return {
          status: 'ok',
          userId: 'u1',
          version: 1,
          updatedAt: 1,
          units: [...units.values()],
          bindings: [...bindings.values()],
        };
      }
      if (args.action === 'create') {
        const key = String(args.idempotencyKey ?? '');
        const existing = [...units.values()].find((u) => u.id === `ou_${key}`);
        if (existing) {
          return { status: 'ok', unit: existing, idempotentReused: true };
        }
        const unit = makeUnit(
          key ? `ou_${key}` : `ou_${units.size + 1}`,
          args.kind as OrgUnitRecord['kind'],
          String(args.name),
          (args.parentId as string | null | undefined) ?? null,
        );
        units.set(unit.id, unit);
        return { status: 'ok', unit };
      }
      if (args.action === 'update') {
        patchCalls += 1;
        if (failPatchOnce) {
          failPatchOnce = false;
          return { status: 'error', reason: 'internal_error', message: 'patch boom' };
        }
        const unit = units.get(String(args.id));
        if (!unit) return { status: 'error', errorCode: ORG_UNIT_ERRORS.NOT_FOUND, message: 'not found' };
        const updated: OrgUnitRecord = {
          ...unit,
          headServerId: (args.headServerId as string | null | undefined) ?? unit.headServerId,
          headSessionKey: (args.headSessionKey as string | null | undefined) ?? unit.headSessionKey,
        };
        units.set(unit.id, updated);
        return { status: 'ok', unit: updated };
      }
      if (args.action === 'bind') {
        bindCalls += 1;
        if (failBindOnce) {
          failBindOnce = false;
          return { status: 'error', reason: 'internal_error', message: 'bind boom' };
        }
        const bKey = `${args.targetType}:${args.targetKey}`;
        bindings.set(bKey, {
          userId: 'u1',
          targetType: args.targetType as OrgUnitBinding['targetType'],
          targetKey: String(args.targetKey),
          unitId: String(args.unitId),
          updatedAt: 2,
        });
        return { status: 'ok' };
      }
      return { status: 'error', message: `unexpected action ${String(args.action)}` };
    },
    createMainSession: async (input) => {
      createSessionCalls += 1;
      if (sessionCreateDelayMs > 0) {
        await new Promise((r) => setTimeout(r, sessionCreateDelayMs));
      }
      const sessionName = `deck_${input.project}_brain`;
      sessions.set(sessionName, makeSession({
        name: sessionName,
        projectName: input.project,
        projectDir: input.dir,
        agentType: input.agentType,
      }));
      return { ok: true, sessionName, project: input.project, dir: input.dir, agentType: input.agentType } as never;
    },
    applyCouncilTemplate: async () => {
      councilCalls += 1;
      if (failCouncilOnce) {
        failCouncilOnce = false;
        return { ok: false, message: 'council boom' };
      }
      return { ok: true };
    },
  };

  return {
    sessions,
    units,
    bindings,
    deps,
    counts: () => ({ createSessionCalls, patchCalls, bindCalls, councilCalls }),
    setFailPatchOnce: (v: boolean) => { failPatchOnce = v; },
    setFailBindOnce: (v: boolean) => { failBindOnce = v; },
    setFailCouncilOnce: (v: boolean) => { failCouncilOnce = v; },
    setDelayMs: (ms: number) => { sessionCreateDelayMs = ms; },
    setAvailableAgent: (agent: string | null) => { availableAgent = agent; },
    seedUnit: (unit: OrgUnitRecord) => { units.set(unit.id, unit); },
  };
}

describe('daemon/org-units-provision', () => {
  beforeEach(() => {
    __resetOrgUnitProvisionLocksForTests();
  });

  it('rejects non-main callers, manual head conflicts, and missing available agents', async () => {
    const h = makeHarness();
    h.sessions.set('deck_sub_worker', makeSession({ name: 'deck_sub_worker', parentSession: 'deck_hq_brain', role: 'worker' }));

    const subCaller = await provisionDepartmentOnDaemon('deck_sub_worker', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
    }, h.deps);
    expect(subCaller).toMatchObject({ ok: false, error: ORG_UNIT_ERRORS.FORBIDDEN });

    const conflictManual = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      headSessionKey: 'deck_existing_brain',
    }, h.deps);
    expect(conflictManual).toMatchObject({ ok: false, error: ORG_UNIT_ERRORS.INVALID_REQUEST });

    h.setAvailableAgent(null);
    const noAgent = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      idempotencyKey: 'no-agent',
    }, h.deps);
    expect(noAgent).toMatchObject({ ok: false, error: 'no_available_agent', failedStage: 'session_started', unitId: 'ou_no-agent' });
    expect(h.counts().createSessionCalls).toBe(0);
  });

  it('serializes concurrent provision calls for the same unitId and reuses the single launched session', async () => {
    const h = makeHarness();
    h.seedUnit({
      id: 'ou_sales',
      userId: 'u1',
      parentId: 'ou_hq',
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      icon: null,
      sortOrder: 0,
      headServerId: null,
      headSessionKey: null,
      identityContent: '',
      identityHash: '',
      identityRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    h.setDelayMs(25);

    const [r1, r2] = await Promise.all([
      provisionDepartmentOnDaemon('deck_hq_brain', { unitId: 'ou_sales' }, h.deps),
      provisionDepartmentOnDaemon('deck_hq_brain', { unitId: 'ou_sales' }, h.deps),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(h.counts().createSessionCalls).toBe(1);
    if (r1.ok && r2.ok) {
      expect(r1.sessionName).toBe(r2.sessionName);
      expect(r2.reusedSession).toBe(true);
    }
    expect(h.bindings.get(`${ORG_UNIT_BINDING_TARGET_TYPES.SESSION}:${sessionIdentitySessionKey('srv1', r1.ok ? r1.sessionName! : '')}`)?.unitId).toBe('ou_sales');
  });

  it('resumes cleanly after Stage 3 patch failure, Stage 3 bind failure, and Stage 4 council failure without duplicating units or sessions', async () => {
    const h = makeHarness();
    h.sessions.set('deck_sales_brain', makeSession({ name: 'deck_sales_brain', projectName: 'sales' }));

    // Stage 3 patch failure -> retry reuses pending session & slug gets collision suffix (_2).
    h.setFailPatchOnce(true);
    const failPatch = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      idempotencyKey: 'sales-key',
    }, h.deps);
    expect(failPatch).toMatchObject({
      ok: false,
      failedStage: 'head_bound',
      unitId: 'ou_sales-key',
      sessionName: 'deck_sales_2_brain',
      bound: false,
    });
    expect(h.units.size).toBe(1);
    expect(h.counts().createSessionCalls).toBe(1);

    // Retry resumes strictly at Stage 3 without creating a second session; fail bind once to verify bind recovery too.
    h.setFailBindOnce(true);
    const failBind = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      idempotencyKey: 'sales-key',
    }, h.deps);
    expect(failBind).toMatchObject({
      ok: false,
      failedStage: 'head_bound',
      unitId: 'ou_sales-key',
      sessionName: 'deck_sales_2_brain',
      bound: false,
    });
    expect(h.counts().createSessionCalls).toBe(1);

    // Retry after bind failure finds live head on unit, repairs missing binding, then fails Stage 4 council once.
    h.setFailCouncilOnce(true);
    const failCouncil = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      idempotencyKey: 'sales-key',
      councilTemplateId: 'lightweight_1',
    }, h.deps);
    expect(failCouncil).toMatchObject({
      ok: false,
      failedStage: 'council_applied',
      unitId: 'ou_sales-key',
      sessionName: 'deck_sales_2_brain',
      bound: true,
    });
    expect(h.counts().createSessionCalls).toBe(1);
    expect(h.bindings.get(`${ORG_UNIT_BINDING_TARGET_TYPES.SESSION}:${sessionIdentitySessionKey('srv1', 'deck_sales_2_brain')}`)?.unitId).toBe('ou_sales-key');

    // Final retry succeeds cleanly, applying council without spawning anything new.
    const ok = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      idempotencyKey: 'sales-key',
      councilTemplateId: 'lightweight_1',
    }, h.deps);
    expect(ok).toMatchObject({
      ok: true,
      stage: 'ready',
      unitId: 'ou_sales-key',
      sessionName: 'deck_sales_2_brain',
      reusedUnit: true,
      reusedSession: true,
      bound: true,
      councilApplied: true,
    });
    expect(h.units.size).toBe(1);
    expect(h.counts().createSessionCalls).toBe(1);
    expect(h.counts().councilCalls).toBe(2);
  });

  it('hook-server /org-units/provision enforces authenticated sender header matching body.from', async () => {
    const provisionSpy = vi.fn(async () => ({
      ok: true as const,
      stage: 'ready' as const,
      unitId: 'ou_1',
      sessionName: 'deck_sales_brain',
      bound: true,
    }));
    const { server, port, token } = await startHookServer(async () => ({ ok: true }), {
      provisionDepartment: provisionSpy,
    });
    try {
      const spoofed = await fetch(`http://127.0.0.1:${port}${ORG_UNIT_PROVISION_HOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'x-imcodes-session': 'deck_sub_attacker',
        },
        body: JSON.stringify({ from: 'deck_hq_brain', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Sales' }),
      });
      expect(spoofed.status).toBe(400);
      expect(provisionSpy).not.toHaveBeenCalled();

      const valid = await fetch(`http://127.0.0.1:${port}${ORG_UNIT_PROVISION_HOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'x-imcodes-session': 'deck_hq_brain',
        },
        body: JSON.stringify({ from: 'deck_hq_brain', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Sales' }),
      });
      expect(valid.status).toBe(200);
      expect(provisionSpy).toHaveBeenCalledWith('deck_hq_brain', {
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Sales',
      });
    } finally {
      await closeHookServer(server);
    }
  });

  it('derives stable default idempotencyKey when omitted so lost-reply retries do not duplicate units', async () => {
    const h = makeHarness();
    // Simulate lost reply from the first call.
    await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Finance',
      parentId: 'ou_hq',
    }, h.deps);
    const replay = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: '  Finance  ',
      parentId: 'ou_hq',
    }, h.deps);
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.reusedUnit).toBe(true);
      expect(replay.reusedSession).toBe(true);
    }
    expect(h.units.size).toBe(1);
    expect(h.counts().createSessionCalls).toBe(1);
  });

  it('serializes interleaved create-by-key and wake-by-unitId by refreshing latest unit+bindings inside the unit lock', async () => {
    const h = makeHarness();
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const baseInvoke = h.deps.invokeOrgUnits!;
    let wakeStarted = false;
    const wakeReady = new Promise<void>((resolve) => {
      const check = () => { if (wakeStarted) resolve(); else setTimeout(check, 5); };
      check();
    });

    h.deps.invokeOrgUnits = async (rawArgs) => {
      const args = rawArgs as Record<string, unknown>;
      if (args.action === 'create') {
        const created = await baseInvoke(rawArgs);
        // Let wake-by-unitId run after create returns a head-less unit snapshot.
        await wakeReady;
        await createGate;
        return created;
      }
      if (args.action === 'list' && !wakeStarted) {
        wakeStarted = true;
      }
      return baseInvoke(rawArgs);
    };

    const pCreate = provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Logistics',
      idempotencyKey: 'log-key',
    }, h.deps);
    // Wait briefly so create stores unit in h.units without a head.
    await new Promise((r) => setTimeout(r, 15));
    const pWake = provisionDepartmentOnDaemon('deck_hq_brain', {
      unitId: 'ou_log-key',
    }, h.deps);
    releaseCreate();

    const [rCreate, rWake] = await Promise.all([pCreate, pWake]);
    expect(rCreate.ok && rWake.ok).toBe(true);
    expect(h.counts().createSessionCalls).toBe(1);
    if (rCreate.ok && rWake.ok) {
      expect(rCreate.sessionName).toBe(rWake.sessionName);
      expect(rCreate.reusedSession).toBe(true);
    }
  });

  it('recovers a landed session with tilde-expanded dir when createMainSession throws or returns internal_error (no _2 duplicate)', async () => {
    for (const mode of ['throw', 'internal_error'] as const) {
      __resetOrgUnitProvisionLocksForTests();
      const h = makeHarness();
      let firstCall = true;
      let createCalls = 0;
      h.deps.createMainSession = async (input) => {
        createCalls += 1;
        const expandedDir = expandTilde(input.dir);
        const sessionName = `deck_${input.project}_brain`;
        if (firstCall) {
          firstCall = false;
          h.sessions.set(sessionName, makeSession({
            name: sessionName,
            projectName: input.project,
            projectDir: expandedDir,
            agentType: input.agentType,
          }));
          if (mode === 'throw') throw new Error('post-start timeout');
          return { ok: false, error: 'internal_error', message: 'post-start refresh failed' } as never;
        }
        h.sessions.set(sessionName, makeSession({
          name: sessionName,
          projectName: input.project,
          projectDir: expandedDir,
          agentType: input.agentType,
        }));
        return { ok: true, sessionName, project: input.project, dir: expandedDir, agentType: input.agentType } as never;
      };

      const failed = await provisionDepartmentOnDaemon('deck_hq_brain', {
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Customs',
        idempotencyKey: `customs-${mode}`,
      }, h.deps);
      expect(failed, mode).toMatchObject({
        ok: false,
        failedStage: 'head_bound',
        unitId: `ou_customs-${mode}`,
        sessionName: 'deck_customs_brain',
        bound: false,
      });

      const retried = await provisionDepartmentOnDaemon('deck_hq_brain', {
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Customs',
        idempotencyKey: `customs-${mode}`,
      }, h.deps);
      expect(retried, mode).toMatchObject({
        ok: true,
        stage: 'ready',
        unitId: `ou_customs-${mode}`,
        sessionName: 'deck_customs_brain',
        reusedSession: true,
        bound: true,
      });
      expect(createCalls, mode).toBe(1);
    }
  });

  it('defaultDetectAgentType returns null when SDK probe succeeds with zero logged-in agents', async () => {
    const h = makeHarness();
    const probeModule = await import('../../src/daemon/sdk-execution-pool-probe.js');
    const spy = vi.spyOn(probeModule, 'probeExecutionPoolSdks').mockResolvedValue({
      currentBrain: { agentType: 'agy-sdk', model: 'gemini-pro' },
      sdks: [{ provider: 'agy-sdk', providerFamily: 'google', loggedIn: false, models: [] }],
    } as never);
    try {
      const depsWithDefaultDetect = { ...h.deps };
      delete depsWithDefaultDetect.detectDefaultAgentType;
      const res = await provisionDepartmentOnDaemon('deck_hq_brain', {
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'ZeroAgent',
        idempotencyKey: 'zero-agent',
      }, depsWithDefaultDetect);
      expect(res).toMatchObject({ ok: false, error: 'no_available_agent', failedStage: 'session_started' });
      expect(h.counts().createSessionCalls).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves structured errors across real MCP -> hook-server round-trips and distinguishes handler throws & legacy 404', async () => {
    const { server, port, token } = await startHookServer(async () => ({ ok: true }), {
      provisionDepartment: async (_caller, req) => {
        if (req.name === 'ThrowMe') throw new Error('boom inside handler');
        return {
          ok: false as const,
          error: 'council_apply_failed',
          message: 'council template failed',
          failedStage: 'council_applied' as const,
          unitId: 'ou_stage4',
          sessionName: 'deck_stage4_brain',
          bound: true,
        };
      },
      manageAdvisoryCouncil: async () => ({
        ok: false as const,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
        message: 'not an ancestor',
      }),
    });

    const caller = { transport: 'stdio' as const, sessionName: 'deck_hq_brain', serverId: 'srv1', userId: 'u1', isProjectBrain: true };
    const mcpServer = createMemoryMcpServer(
      caller,
      mergeDefaultToolDeps(caller, {}, null, {
        resolveHookPort: async () => port,
        hookCredential: token,
      }),
    );
    const client = new Client({ name: 'mcp-hook-roundtrip', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), mcpServer.connect(st)]);

    const oldServer = createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
    await new Promise<void>((resolve) => oldServer.listen(0, '127.0.0.1', () => resolve()));
    const oldPort = (oldServer.address() as { port: number }).port;
    const oldMcp = createMemoryMcpServer(
      caller,
      mergeDefaultToolDeps(caller, {}, null, {
        resolveHookPort: async () => oldPort,
        hookCredential: token,
      }),
    );
    const oldClient = new Client({ name: 'mcp-old-daemon', version: '1' });
    const [oct, ost] = InMemoryTransport.createLinkedPair();
    await Promise.all([oldClient.connect(oct), oldMcp.connect(ost)]);

    try {
      await client.callTool({ name: 'mcp_tool_search', arguments: { query: `group:${ORG_UNIT_MCP_GROUP}` } });
      const staged = await client.callTool({
        name: ORG_UNIT_MCP_TOOL,
        arguments: { action: 'provision_department', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Stage4' },
      });
      expect(staged.isError).toBe(true);
      const stagedPayload = JSON.parse((staged.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
      expect(stagedPayload).toMatchObject({
        status: 'error',
        error: 'council_apply_failed',
        failedStage: 'council_applied',
        unitId: 'ou_stage4',
        sessionName: 'deck_stage4_brain',
        bound: true,
      });

      const thrown = await client.callTool({
        name: ORG_UNIT_MCP_TOOL,
        arguments: { action: 'provision_department', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'ThrowMe', unitId: 'ou_t' },
      });
      expect(thrown.isError).toBe(true);
      const thrownPayload = JSON.parse((thrown.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
      expect(thrownPayload).toMatchObject({
        status: 'error',
        error: 'provision_failed',
        failedStage: 'unit_created',
        unitId: 'ou_t',
      });

      await client.callTool({ name: 'mcp_tool_search', arguments: { query: `group:${ADVISORY_COUNCIL_MCP_GROUP_ID}` } });
      const forbidden = await client.callTool({
        name: ADVISORY_COUNCIL_MCP_TOOL,
        arguments: { action: 'get', targetSession: 'deck_other_brain' },
      });
      expect(forbidden.isError).toBe(true);
      const forbiddenText = (forbidden.content as Array<{ text: string }>)[0]!.text;
      expect(forbiddenText).toContain('scope_forbidden');

      // Legacy 404 still triggers explicit upgrade message.
      await oldClient.callTool({ name: 'mcp_tool_search', arguments: { query: `group:${ORG_UNIT_MCP_GROUP}` } });
      const legacyOrg = await oldClient.callTool({
        name: ORG_UNIT_MCP_TOOL,
        arguments: { action: 'provision_department', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Old' },
      });
      expect(legacyOrg.isError).toBe(true);
      expect((legacyOrg.content as Array<{ text: string }>)[0]!.text).toContain('upgrade the daemon');

      await oldClient.callTool({ name: 'mcp_tool_search', arguments: { query: `group:${ADVISORY_COUNCIL_MCP_GROUP_ID}` } });
      const legacyCouncil = await oldClient.callTool({
        name: ADVISORY_COUNCIL_MCP_TOOL,
        arguments: { action: 'get', targetSession: 'deck_other_brain' },
      });
      expect(legacyCouncil.isError).toBe(true);
      expect((legacyCouncil.content as Array<{ text: string }>)[0]!.text).toContain('upgrade the daemon');
    } finally {
      await client.close();
      await oldClient.close();
      await closeHookServer(server);
      await closeHookServer(oldServer);
    }
  });

  it('never hijacks an existing main session on duplicate_active_session or concurrent same-project collision', async () => {
    const h = makeHarness();
    h.seedUnit({
      id: 'ou_sales',
      userId: 'u1',
      parentId: 'ou_hq',
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Sales',
      icon: null,
      sortOrder: 0,
      headServerId: null,
      headSessionKey: null,
      identityContent: '',
      identityHash: '',
      identityRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    // Exact Round 2 counterexample: unitId=ou_sales with explicit project='hq' where deck_hq_brain already exists.
    h.deps.createMainSession = async () => ({
      ok: false,
      error: 'duplicate_active_session',
      message: 'Session already exists for project hq.',
    } as never);

    const first = await provisionDepartmentOnDaemon('deck_hq_brain', {
      unitId: 'ou_sales',
      project: 'hq',
    }, h.deps);
    expect(first).toMatchObject({
      ok: false,
      error: 'duplicate_active_session',
      failedStage: 'session_started',
      unitId: 'ou_sales',
    });
    expect('sessionName' in first && first.sessionName).toBeFalsy();

    const retry = await provisionDepartmentOnDaemon('deck_hq_brain', {
      unitId: 'ou_sales',
      project: 'hq',
    }, h.deps);
    expect(retry).toMatchObject({
      ok: false,
      error: 'duplicate_active_session',
      failedStage: 'session_started',
      unitId: 'ou_sales',
    });
    expect(h.counts().patchCalls).toBe(0);
    expect(h.counts().bindCalls).toBe(0);

    // Concurrent distinct departments sharing the same explicit project name must NEVER share a reservation.
    h.seedUnit({
      id: 'ou_a',
      userId: 'u1',
      parentId: 'ou_hq',
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Dept A',
      icon: null,
      sortOrder: 1,
      headServerId: null,
      headSessionKey: null,
      identityContent: '',
      identityHash: '',
      identityRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    h.seedUnit({
      id: 'ou_b',
      userId: 'u1',
      parentId: 'ou_hq',
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Dept B',
      icon: null,
      sortOrder: 2,
      headServerId: null,
      headSessionKey: null,
      identityContent: '',
      identityHash: '',
      identityRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    let spawned = 0;
    h.deps.createMainSession = async (input) => {
      spawned += 1;
      await new Promise((r) => setTimeout(r, 25));
      const sessionName = `deck_${input.project}_brain`;
      h.sessions.set(sessionName, makeSession({
        name: sessionName,
        projectName: input.project,
        projectDir: input.dir,
        agentType: input.agentType,
      }));
      return { ok: true, sessionName, project: input.project, dir: input.dir, agentType: input.agentType } as never;
    };
    const [ra, rb] = await Promise.all([
      provisionDepartmentOnDaemon('deck_hq_brain', { unitId: 'ou_a', project: 'shared_slug' }, h.deps),
      provisionDepartmentOnDaemon('deck_hq_brain', { unitId: 'ou_b', project: 'shared_slug' }, h.deps),
    ]);
    expect(ra.ok).toBe(true);
    expect(rb).toMatchObject({ ok: false, error: 'duplicate_active_session', failedStage: 'session_started', unitId: 'ou_b' });
    expect(spawned).toBe(1);

    // Retrying ou_b with explicit occupied project still refuses to hijack ou_a's session.
    const rbRetry = await provisionDepartmentOnDaemon('deck_hq_brain', { unitId: 'ou_b', project: 'shared_slug' }, h.deps);
    expect(rbRetry).toMatchObject({ ok: false, error: 'duplicate_active_session', failedStage: 'session_started', unitId: 'ou_b' });
    expect(h.units.get('ou_b')?.headSessionKey).toBeNull();

    // Concurrent auto-allocated distinct departments with the same display name get distinct slugs (_2).
    h.seedUnit({
      id: 'ou_c',
      userId: 'u1',
      parentId: 'ou_hq',
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Growth',
      icon: null,
      sortOrder: 3,
      headServerId: null,
      headSessionKey: null,
      identityContent: '',
      identityHash: '',
      identityRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    h.seedUnit({
      id: 'ou_d',
      userId: 'u1',
      parentId: 'ou_hq',
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Growth',
      icon: null,
      sortOrder: 4,
      headServerId: null,
      headSessionKey: null,
      identityContent: '',
      identityHash: '',
      identityRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const [rc, rd] = await Promise.all([
      provisionDepartmentOnDaemon('deck_hq_brain', { unitId: 'ou_c' }, h.deps),
      provisionDepartmentOnDaemon('deck_hq_brain', { unitId: 'ou_d' }, h.deps),
    ]);
    expect(rc.ok && rd.ok).toBe(true);
    if (rc.ok && rd.ok) {
      expect(rc.sessionName).not.toBe(rd.sessionName);
      expect(new Set([rc.sessionName, rd.sessionName])).toEqual(new Set(['deck_growth_brain', 'deck_growth_2_brain']));
    }
  });

  it('resolves councilTemplateId="auto" by org role, keeps omitted as no-council, and preserves explicit IDs verbatim', async () => {
    const applied: Array<{ sessionName: string; templateId: string }> = [];
    const h = makeHarness();
    const customDeps = {
      ...h.deps,
      applyCouncilTemplate: async (sessionName: string, templateId: string) => {
        applied.push({ sessionName, templateId });
        return { ok: true };
      },
    };

    // Omitted councilTemplateId -> no council applied.
    const noCouncil = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Finance',
      idempotencyKey: 'fin-key',
    }, customDeps);
    expect(noCouncil.ok).toBe(true);
    expect(noCouncil.ok && noCouncil.councilApplied).toBeFalsy();
    expect(applied).toHaveLength(0);

    // Explicit templateId -> passed verbatim.
    const explicit = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Ops Team',
      idempotencyKey: 'ops-explicit-key',
      councilTemplateId: 'lightweight_1',
    }, customDeps);
    expect(explicit.ok).toBe(true);
    expect(explicit.ok && explicit.councilApplied).toBe(true);
    expect(applied.at(-1)?.templateId).toBe('lightweight_1');

    // Auto templateId -> role-aware resolution via shared helper.
    const autoOps = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: '运维安全部',
      idempotencyKey: 'auto-ops-key',
      councilTemplateId: 'auto',
    }, customDeps);
    expect(autoOps.ok).toBe(true);
    expect(applied.at(-1)?.templateId).toBe('ops_infra_2');

    const autoEng = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: 'Engineering R&D',
      idempotencyKey: 'auto-eng-key',
      councilTemplateId: 'AUTO',
    }, customDeps);
    expect(autoEng.ok).toBe(true);
    expect(applied.at(-1)?.templateId).toBe('engineering_3');

    const autoGrowth = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.DEPARTMENT,
      name: '外贸拓客部',
      idempotencyKey: 'auto-growth-key',
      councilTemplateId: 'auto',
    }, customDeps);
    expect(autoGrowth.ok).toBe(true);
    expect(applied.at(-1)?.templateId).toBe('product_growth_3');

    const autoGroup = await provisionDepartmentOnDaemon('deck_hq_brain', {
      kind: ORG_UNIT_KINDS.GROUP,
      name: '综合总办',
      idempotencyKey: 'auto-group-key',
      councilTemplateId: 'auto',
    }, customDeps);
    expect(autoGroup.ok).toBe(true);
    expect(applied.at(-1)?.templateId).toBe('general_3');
  });
});
