import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_ERRORS,
  ORG_UNIT_KINDS,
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
});
