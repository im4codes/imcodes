import { beforeEach, describe, expect, it } from 'vitest';
import {
  ADVISORY_COUNCIL_ACTION,
  ADVISORY_COUNCIL_ERRORS,
} from '../../shared/advisory-council.js';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_KINDS,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { normalizeAdvisoryCouncilMcpInput } from '../../src/daemon/advisory-council-mcp.js';
import {
  __resetAdvisoryCouncilProvisionStateForTests,
  executeAdvisoryCouncilManage,
  type AdvisoryCouncilProvisionDeps,
} from '../../src/daemon/advisory-council-provision.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeBrain(name: string): SessionRecord {
  return {
    name,
    projectName: name,
    role: 'brain',
    agentType: 'agy-sdk',
    requestedModel: 'gemini-pro',
    projectDir: `/tmp/${name}`,
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeUnit(id: string, parentId: string | null, headSessionKey: string): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind: parentId ? ORG_UNIT_KINDS.DEPARTMENT : ORG_UNIT_KINDS.GROUP,
    name: id,
    icon: null,
    sortOrder: 0,
    headServerId: 'srv1',
    headSessionKey,
    identityContent: '',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('advisory_council_manage subtree-authorized targetSession', () => {
  beforeEach(() => {
    __resetAdvisoryCouncilProvisionStateForTests();
  });

  const baseSnapshot: OrgUnitTreeSnapshot = {
    userId: 'u1',
    serverId: 'srv1',
    version: 1,
    updatedAt: 1,
    units: [
      makeUnit('hq', null, 'deck_hq_brain'),
      makeUnit('sales', 'hq', 'deck_sales_brain'),
      makeUnit('ops', 'hq', 'deck_ops_brain'),
      makeUnit('team', 'sales', 'deck_team_brain'),
    ],
    bindings: [
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_hq_brain', unitId: 'hq', updatedAt: 1 },
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_sales_brain', unitId: 'sales', updatedAt: 1 },
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_ops_brain', unitId: 'ops', updatedAt: 1 },
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_team_brain', unitId: 'team', updatedAt: 1 },
    ],
  };

  function makeDeps(snapshot: OrgUnitTreeSnapshot | null = baseSnapshot): AdvisoryCouncilProvisionDeps {
    const sessions = new Map<string, SessionRecord>([
      ['deck_hq_brain', makeBrain('deck_hq_brain')],
      ['deck_sales_brain', makeBrain('deck_sales_brain')],
      ['deck_ops_brain', makeBrain('deck_ops_brain')],
      ['deck_team_brain', makeBrain('deck_team_brain')],
      ['deck_unbound_brain', makeBrain('deck_unbound_brain')],
      ['deck_sub_worker', { ...makeBrain('deck_sub_worker'), role: 'worker', parentSession: 'deck_hq_brain' }],
    ]);
    return {
      getSession: (name) => sessions.get(name),
      listSessions: () => [...sessions.values()],
      upsertSession: (rec) => { sessions.set(rec.name, rec); },
      persistSession: () => {},
      resolveServerId: async () => 'srv1',
      getOrgUnitsSnapshot: () => snapshot,
    };
  }

  it('forwards optional targetSession through MCP input normalization', () => {
    expect(normalizeAdvisoryCouncilMcpInput({
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: '  deck_sales_brain  ',
    })).toEqual({
      ok: true,
      value: {
        action: ADVISORY_COUNCIL_ACTION.GET,
        targetSession: 'deck_sales_brain',
      },
    });
  });

  it('allows ancestor head -> strict descendant and rejects superior, peer, unrelated, unbound, sub-session, and bad snapshots fail-closed', async () => {
    const deps = makeDeps();

    // Superior -> direct child and grandchild allowed.
    expect(await executeAdvisoryCouncilManage('deck_hq_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_sales_brain',
    }, deps)).toMatchObject({ ok: true });
    expect(await executeAdvisoryCouncilManage('deck_hq_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_team_brain',
    }, deps)).toMatchObject({ ok: true });
    expect(await executeAdvisoryCouncilManage('deck_sales_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_team_brain',
    }, deps)).toMatchObject({ ok: true });

    // Negative matrix: all rejected fail-closed with SCOPE_FORBIDDEN.
    const deniedCases: Array<[string, string, OrgUnitTreeSnapshot | null]> = [
      ['deck_sales_brain', 'deck_hq_brain', baseSnapshot],      // subordinate -> superior
      ['deck_sales_brain', 'deck_ops_brain', baseSnapshot],     // peer -> peer
      ['deck_hq_brain', 'deck_unbound_brain', baseSnapshot],    // ancestor -> unbound
      ['deck_unbound_brain', 'deck_sales_brain', baseSnapshot], // unrelated -> bound
      ['deck_sub_worker', 'deck_sales_brain', baseSnapshot],    // sub-session caller
      ['deck_hq_brain', 'deck_sub_worker', baseSnapshot],       // sub-session target
      ['deck_hq_brain', 'deck_sales_brain', null],              // missing snapshot
      ['deck_hq_brain', 'deck_sales_brain', { ...baseSnapshot, userId: '' }],          // missing owner
      ['deck_hq_brain', 'deck_sales_brain', { ...baseSnapshot, serverId: 'srv-other' }], // server mismatch
    ];
    for (const [caller, target, snap] of deniedCases) {
      const res = await executeAdvisoryCouncilManage(caller, {
        action: ADVISORY_COUNCIL_ACTION.GET,
        targetSession: target,
      }, makeDeps(snap));
      expect(res, `${caller} -> ${target}`).toMatchObject({
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN,
      });
    }

    // Same-server stale local cache must NOT grant access when fresh authoritative snapshot revokes hierarchy.
    const revokedSnapshot: OrgUnitTreeSnapshot = {
      ...baseSnapshot,
      version: 2,
      units: [
        makeUnit('hq', null, 'deck_hq_brain'),
        makeUnit('sales', null, 'deck_sales_brain'), // detached from hq
      ],
    };
    expect(await executeAdvisoryCouncilManage('deck_hq_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_sales_brain',
    }, {
      ...makeDeps(baseSnapshot),
      fetchOrgUnitsSnapshot: async () => revokedSnapshot,
      getCurrentOwnerUserId: async () => 'u1',
    })).toMatchObject({ ok: false, error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN });

    // Owner mismatch on same server must fail closed.
    expect(await executeAdvisoryCouncilManage('deck_hq_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_sales_brain',
    }, {
      ...makeDeps(baseSnapshot),
      fetchOrgUnitsSnapshot: async () => ({ ...baseSnapshot, userId: 'u2' }),
      getCurrentOwnerUserId: async () => 'u1',
    })).toMatchObject({ ok: false, error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN });

    // Stale version older than known local cache for same server+owner must fail closed.
    expect(await executeAdvisoryCouncilManage('deck_hq_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_sales_brain',
    }, {
      ...makeDeps({ ...baseSnapshot, version: 5 }),
      fetchOrgUnitsSnapshot: async () => ({ ...baseSnapshot, version: 3 }),
      getCurrentOwnerUserId: async () => 'u1',
    })).toMatchObject({ ok: false, error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN });

    // Server snapshot unavailable must fail closed even when local cache exists.
    expect(await executeAdvisoryCouncilManage('deck_hq_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_sales_brain',
    }, {
      ...makeDeps(baseSnapshot),
      fetchOrgUnitsSnapshot: async () => null,
      getCurrentOwnerUserId: async () => 'u1',
    })).toMatchObject({ ok: false, error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN });

    // Fresh authoritative snapshot with matching owner and valid version succeeds.
    expect(await executeAdvisoryCouncilManage('deck_hq_brain', {
      action: ADVISORY_COUNCIL_ACTION.GET,
      targetSession: 'deck_sales_brain',
    }, {
      ...makeDeps(baseSnapshot),
      fetchOrgUnitsSnapshot: async () => ({ ...baseSnapshot, version: 2 }),
      getCurrentOwnerUserId: async () => 'u1',
    })).toMatchObject({ ok: true });
  });
});
