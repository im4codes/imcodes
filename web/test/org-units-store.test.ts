import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ORG_UNIT_KINDS, ORG_UNIT_WS, type OrgUnitRecord, type OrgUnitTreeSnapshot } from '@shared/org-units.js';

const mockFetch = vi.fn();

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: (...args: unknown[]) => mockFetch(...args),
}));

import {
  __resetOrgUnitsStoreForTests,
  applyOrgUnitsSnapshot,
  buildOrgUnitTreeNodes,
  getOrgUnitsStoreState,
  getSelectableParentUnits,
  handleOrgUnitsWsChanged,
  refreshOrgUnitsSnapshot,
  resetOrgUnitsStore,
} from '../src/stores/org-units-store.js';

function makeUnit(id: string, parentId: string | null, name = id, sortOrder = 0): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind: parentId === null ? ORG_UNIT_KINDS.GROUP : ORG_UNIT_KINDS.DEPARTMENT,
    name,
    icon: null,
    sortOrder,
    headServerId: null,
    headSessionKey: null,
    identityContent: '',
    identityHash: '',
    identityRevision: 0,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeSnapshot(version: number, units: OrgUnitRecord[] = []): OrgUnitTreeSnapshot {
  return {
    version,
    updatedAt: 1000 + version,
    units,
    bindings: [],
  };
}

describe('org-units-store', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    __resetOrgUnitsStoreForTests();
  });

  it('hydrates with referential stability and ignores stale lower-version snapshots', async () => {
    const snapV2 = makeSnapshot(2, [makeUnit('g1', null, 'Group')]);
    mockFetch.mockResolvedValueOnce(snapV2);

    const res = await refreshOrgUnitsSnapshot({ accountUserId: 'u1' });
    expect(res?.version).toBe(2);

    const state1 = getOrgUnitsStoreState({ accountUserId: 'u1' });
    expect(state1.loaded).toBe(true);
    expect(state1.snapshot?.units).toHaveLength(1);

    // Repeating non-force refresh keeps exact object reference.
    await refreshOrgUnitsSnapshot({ accountUserId: 'u1' });
    const state2 = getOrgUnitsStoreState({ accountUserId: 'u1' });
    expect(state2).toBe(state1);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Stale lower-version snapshot is rejected.
    expect(applyOrgUnitsSnapshot(makeSnapshot(1, []), { accountUserId: 'u1' })).toBe(false);
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.version).toBe(2);
  });

  it('refreshes on ORG_UNIT_WS.CHANGED only when version advances', async () => {
    applyOrgUnitsSnapshot(makeSnapshot(3, [makeUnit('g1', null, 'Group')]), { accountUserId: 'u1' });
    mockFetch.mockResolvedValueOnce(makeSnapshot(4, [makeUnit('g1', null, 'Group'), makeUnit('d1', 'g1', 'Eng')]));

    // Same version is ignored.
    expect(handleOrgUnitsWsChanged({ type: ORG_UNIT_WS.CHANGED, version: 3 }, { accountUserId: 'u1' })).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();

    // Newer version triggers force refresh.
    expect(handleOrgUnitsWsChanged({ type: ORG_UNIT_WS.CHANGED, version: 4 }, { accountUserId: 'u1' })).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.version).toBe(4);
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.units).toHaveLength(2);
  });

  it('clears state on account reset and discards in-flight responses from previous account', async () => {
    let resolveStale!: (snap: OrgUnitTreeSnapshot) => void;
    mockFetch.mockReturnValueOnce(new Promise<OrgUnitTreeSnapshot>((res) => { resolveStale = res; }));

    const stalePromise = refreshOrgUnitsSnapshot({ accountUserId: 'u_old' });
    resetOrgUnitsStore();

    // Resolve stale response AFTER account switch/reset.
    resolveStale(makeSnapshot(99, [makeUnit('secret_old', null, 'Old Account')]));
    const staleOutcome = await stalePromise;
    expect(staleOutcome).toBeNull();
    expect(getOrgUnitsStoreState({ accountUserId: 'u_old' }).snapshot).toBeNull();
    expect(getOrgUnitsStoreState({ accountUserId: 'u_new' }).snapshot).toBeNull();
  });

  it('builds 6-level trees safely and excludes self, descendants, and depth-exceeding parents', () => {
    const units: OrgUnitRecord[] = [
      makeUnit('u1', null, 'L1'),
      makeUnit('u2', 'u1', 'L2'),
      makeUnit('u3', 'u2', 'L3'),
      makeUnit('u4', 'u3', 'L4'),
      makeUnit('u5', 'u4', 'L5'),
      makeUnit('u6', 'u5', 'L6'),
      makeUnit('other', null, 'Other Root'),
    ];
    const tree = buildOrgUnitTreeNodes(units);
    expect(tree).toHaveLength(2);
    expect(tree[0]?.depth).toBe(1);
    expect(tree[0]?.children[0]?.children[0]?.children[0]?.children[0]?.children[0]?.depth).toBe(6);

    // Reparenting u2 (subtree height 5) cannot go under self, descendants, or even other? Actually other (depth 1) + 5 = 6 is OK!
    const validForU2 = getSelectableParentUnits(units, 'u2').map((u) => u.id);
    expect(validForU2).toContain('u1');
    expect(validForU2).toContain('other');
    expect(validForU2).not.toContain('u2');
    expect(validForU2).not.toContain('u3');
    expect(validForU2).not.toContain('u6');

    // Creating a new child cannot attach under u6 (depth 6).
    const validForCreate = getSelectableParentUnits(units, null).map((u) => u.id);
    expect(validForCreate).toContain('u5');
    expect(validForCreate).not.toContain('u6');
  });

  it('does not let an older write response cancel a newer in-flight WS refresh (v1 -> WS v3 -> write v2)', async () => {
    applyOrgUnitsSnapshot(makeSnapshot(1, [makeUnit('g1', null, 'V1')]), { accountUserId: 'u1' });

    let resolveGetV3!: (snap: OrgUnitTreeSnapshot) => void;
    mockFetch.mockReturnValueOnce(new Promise<OrgUnitTreeSnapshot>((res) => { resolveGetV3 = res; }));

    // WS notifies v3 while store is at v1 -> starts GET #1.
    expect(handleOrgUnitsWsChanged({ type: ORG_UNIT_WS.CHANGED, version: 3 }, { accountUserId: 'u1' })).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Before GET #1 resolves, a mutation response for v2 arrives.
    expect(applyOrgUnitsSnapshot(makeSnapshot(2, [makeUnit('g1', null, 'V2')]), { accountUserId: 'u1' })).toBe(true);
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.version).toBe(2);

    // Now GET #1 resolves with v3 -> MUST land v3 instead of being discarded!
    resolveGetV3(makeSnapshot(3, [makeUnit('g1', null, 'V3')]));
    await new Promise((r) => setTimeout(r, 0));
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.version).toBe(3);
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.units[0]?.name).toBe('V3');
    // No redundant second GET needed because v3 already satisfied maxNotifiedVersion.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('schedules a follow-up GET if an in-flight GET returns older v2 while WS already notified v3', async () => {
    applyOrgUnitsSnapshot(makeSnapshot(1, [makeUnit('g1', null, 'V1')]), { accountUserId: 'u1' });

    let resolveGet1!: (snap: OrgUnitTreeSnapshot) => void;
    mockFetch
      .mockReturnValueOnce(new Promise<OrgUnitTreeSnapshot>((res) => { resolveGet1 = res; }))
      .mockResolvedValueOnce(makeSnapshot(3, [makeUnit('g1', null, 'V3')]));

    handleOrgUnitsWsChanged({ type: ORG_UNIT_WS.CHANGED, version: 3 }, { accountUserId: 'u1' });
    applyOrgUnitsSnapshot(makeSnapshot(2, [makeUnit('g1', null, 'V2')]), { accountUserId: 'u1' });

    // GET #1 returns stale v1 (< v2); store stays at v2 and triggers GET #2 for v3.
    resolveGet1(makeSnapshot(1, [makeUnit('g1', null, 'V1-stale')]));
    await new Promise((r) => setTimeout(r, 10));
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.version).toBe(3);
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).snapshot?.units[0]?.name).toBe('V3');
  });

  it('maps fetch errors to stable error codes instead of raw English strings', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network exploded'));
    await refreshOrgUnitsSnapshot({ accountUserId: 'u1' }, { force: true });
    expect(getOrgUnitsStoreState({ accountUserId: 'u1' }).error).toBe('generic');
  });
});
