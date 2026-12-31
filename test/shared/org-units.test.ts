import { describe, expect, it } from 'vitest';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_ERRORS,
  ORG_UNIT_KINDS,
  ORG_UNIT_IDENTITY_MAX_CHARS,
  ORG_UNIT_MAX_DEPTH,
  ORG_UNIT_MAX_UNITS_PER_USER,
  buildOrgUnitIdentitySections,
  collectOrgUnitSubtreeIds,
  computeOrgUnitIdentityHash,
  isOrgUnitInSubtree,
  orgUnitIdentityContentError,
  renderOrgUnitIdentitySections,
  resolveOrgUnitAncestorChain,
  resolveSessionOrgUnitId,
  validateAndOrderOrgUnitBatchInit,
  validateOrgUnitTreeOperation,
  type OrgUnitBinding,
  type OrgUnitRecord,
} from '../../shared/org-units.js';
import {
  ORG_INIT_BLUEPRINTS,
  getOrgInitBlueprintById,
  validateOrgInitBlueprint,
} from '../../shared/org-init-blueprints.js';
import {
  SESSION_IDENTITY_SCOPES,
  renderSessionIdentityProfiles,
  type SessionIdentityProfile,
} from '../../shared/session-identity.js';

function makeUnit(overrides: Partial<OrgUnitRecord> & Pick<OrgUnitRecord, 'id' | 'kind' | 'name'>): OrgUnitRecord {
  const content = overrides.identityContent ?? '';
  return {
    userId: 'u1',
    parentId: null,
    icon: null,
    sortOrder: 0,
    headServerId: null,
    headSessionKey: null,
    identityContent: content,
    identityHash: computeOrgUnitIdentityHash(content),
    identityRevision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeProfile(scope: SessionIdentityProfile['scope'], scopeKey: string, content: string): SessionIdentityProfile {
  return {
    scope,
    scopeKey,
    content,
    contentHash: `h-${scope}`,
    revision: 1,
    updatedAt: 1,
    source: 'web',
  };
}

describe('shared/org-units contracts & helpers', () => {
  it('enforces cycle prevention, max depth 6, and max count 100', () => {
    const units = [
      makeUnit({ id: 'n1', parentId: null, kind: ORG_UNIT_KINDS.GROUP, name: 'G' }),
      makeUnit({ id: 'n2', parentId: 'n1', kind: ORG_UNIT_KINDS.SUBSIDIARY, name: 'S' }),
      makeUnit({ id: 'n3', parentId: 'n2', kind: ORG_UNIT_KINDS.DIVISION, name: 'D' }),
      makeUnit({ id: 'n4', parentId: 'n3', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Dept' }),
      makeUnit({ id: 'n5', parentId: 'n4', kind: ORG_UNIT_KINDS.TEAM, name: 'T1' }),
      makeUnit({ id: 'n6', parentId: 'n5', kind: ORG_UNIT_KINDS.CUSTOM, name: 'T2' }),
    ];

    // Self-parent and reparent under own descendant fail with CYCLE.
    expect(validateOrgUnitTreeOperation(units, { type: 'reparent', unitId: 'n2', newParentId: 'n2' }))
      .toEqual({ ok: false, code: ORG_UNIT_ERRORS.CYCLE });
    expect(validateOrgUnitTreeOperation(units, { type: 'reparent', unitId: 'n1', newParentId: 'n4' }))
      .toEqual({ ok: false, code: ORG_UNIT_ERRORS.CYCLE });

    // Depth 6 allowed; creating depth 7 fails.
    expect(validateOrgUnitTreeOperation(units.slice(0, 5), { type: 'create', parentId: 'n5' }))
      .toEqual({ ok: true });
    expect(validateOrgUnitTreeOperation(units, { type: 'create', parentId: 'n6' }))
      .toEqual({ ok: false, code: ORG_UNIT_ERRORS.MAX_DEPTH });

    // Reparenting a 3-node subtree under a depth-4 node would reach depth 7.
    const extraParent = makeUnit({ id: 'alt', parentId: 'n3', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Alt' });
    expect(validateOrgUnitTreeOperation([...units, extraParent], { type: 'reparent', unitId: 'n4', newParentId: 'alt' }))
      .toEqual({ ok: false, code: ORG_UNIT_ERRORS.MAX_DEPTH });

    // Exactly 100 units prevents adding the 101st.
    const hundred = Array.from({ length: ORG_UNIT_MAX_UNITS_PER_USER }, (_, i) => (
      makeUnit({ id: `u${i}`, parentId: null, kind: ORG_UNIT_KINDS.DEPARTMENT, name: `U${i}` })
    ));
    expect(validateOrgUnitTreeOperation(hundred.slice(0, ORG_UNIT_MAX_UNITS_PER_USER - 1), { type: 'create', parentId: null }))
      .toEqual({ ok: true });
    expect(validateOrgUnitTreeOperation(hundred, { type: 'create', parentId: null }))
      .toEqual({ ok: false, code: ORG_UNIT_ERRORS.MAX_COUNT });
  });

  it('validates identity length by raw Unicode code points and preserves verbatim text', () => {
    expect(orgUnitIdentityContentError('')).toBeNull();
    expect(orgUnitIdentityContentError('   ')).toBeNull();
    expect(orgUnitIdentityContentError('a'.repeat(ORG_UNIT_IDENTITY_MAX_CHARS))).toBeNull();
    expect(orgUnitIdentityContentError('😀'.repeat(ORG_UNIT_IDENTITY_MAX_CHARS))).toBeNull();
    expect(orgUnitIdentityContentError(`${'a'.repeat(ORG_UNIT_IDENTITY_MAX_CHARS)} `))
      .toBe(ORG_UNIT_ERRORS.IDENTITY_TOO_LARGE);
    expect(orgUnitIdentityContentError('😀'.repeat(ORG_UNIT_IDENTITY_MAX_CHARS + 1)))
      .toBe(ORG_UNIT_ERRORS.IDENTITY_TOO_LARGE);
    expect(orgUnitIdentityContentError('bad\0text')).toBe(ORG_UNIT_ERRORS.IDENTITY_INVALID);

    // Indentation, trailing spaces, and combining sequences remain intact in hash and render.
    const indented = '  line1  \n    line2';
    const trimmed = 'line1  \n    line2';
    const nfd = 'Cafe\u0301';
    const nfc = 'Caf\u00e9';
    expect(computeOrgUnitIdentityHash(indented)).not.toBe(computeOrgUnitIdentityHash(trimmed));
    expect(computeOrgUnitIdentityHash(nfd)).not.toBe(computeOrgUnitIdentityHash(nfc));
    expect(computeOrgUnitIdentityHash('   ')).toBe('');

    const sections = buildOrgUnitIdentitySections([
      makeUnit({ id: 'ind', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Indented', identityContent: indented }),
      makeUnit({ id: 'nfd', kind: ORG_UNIT_KINDS.TEAM, name: 'NFD', identityContent: nfd }),
    ]);
    expect(renderOrgUnitIdentitySections(sections)).toEqual([
      `<org_unit id="ind" kind="department" name="Indented">\n${indented}\n</org_unit>`,
      `<org_unit id="nfd" kind="team" name="NFD">\n${nfd}\n</org_unit>`,
    ]);
  });

  it('resolves root-to-leaf ancestor chain and handles corrupted cycles safely', () => {
    const chainUnits = [
      makeUnit({ id: 'g', parentId: null, kind: ORG_UNIT_KINDS.GROUP, name: 'Group' }),
      makeUnit({ id: 's', parentId: 'g', kind: ORG_UNIT_KINDS.SUBSIDIARY, name: 'Sub' }),
      makeUnit({ id: 'd', parentId: 's', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Dept' }),
    ];
    expect(resolveOrgUnitAncestorChain(chainUnits, 'd').map((u) => u.id)).toEqual(['g', 's', 'd']);
    expect(isOrgUnitInSubtree(chainUnits, 'g', 'd')).toBe(true);
    expect(isOrgUnitInSubtree(chainUnits, 'd', 'd')).toBe(true);
    expect(isOrgUnitInSubtree(chainUnits, 'd', 'g')).toBe(false);
    expect(collectOrgUnitSubtreeIds(chainUnits, 's').sort()).toEqual(['d', 's']);

    const cyclic = [
      makeUnit({ id: 'a', parentId: 'b', kind: ORG_UNIT_KINDS.GROUP, name: 'A' }),
      makeUnit({ id: 'b', parentId: 'a', kind: ORG_UNIT_KINDS.GROUP, name: 'B' }),
    ];
    expect(resolveOrgUnitAncestorChain(cyclic, 'a').length).toBeLessThanOrEqual(ORG_UNIT_MAX_DEPTH);
    expect(isOrgUnitInSubtree(cyclic, 'c', 'a')).toBe(false);
  });

  it('applies exact binding precedence: session > parentSession > canonicalProject > project', () => {
    const bindings: OrgUnitBinding[] = [
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, targetKey: 'app', unitId: 'proj-unit', updatedAt: 1 },
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, targetKey: 'github.com/org/app', unitId: 'canon-unit', updatedAt: 1 },
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_app_brain', unitId: 'parent-unit', updatedAt: 1 },
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_sub_1', unitId: 'sub-unit', updatedAt: 1 },
    ];

    expect(resolveSessionOrgUnitId(bindings, {
      serverId: 'srv1', sessionName: 'deck_sub_1', parentSession: 'deck_app_brain',
      canonicalProjectKey: 'github.com/org/app', projectKey: 'app',
    })).toBe('sub-unit');

    expect(resolveSessionOrgUnitId(bindings, {
      serverId: 'srv1', sessionName: 'deck_sub_2', parentSession: 'deck_app_brain',
      canonicalProjectKey: 'github.com/org/app', projectKey: 'app',
    })).toBe('parent-unit');

    expect(resolveSessionOrgUnitId(bindings, {
      serverId: 'srv1', sessionName: 'deck_other', parentSession: null,
      canonicalProjectKey: 'github.com/org/app', projectKey: 'app',
    })).toBe('canon-unit');

    expect(resolveSessionOrgUnitId(bindings, {
      serverId: 'srv1', sessionName: 'deck_other', parentSession: null,
      canonicalProjectKey: '', projectKey: 'app',
    })).toBe('proj-unit');

    expect(resolveSessionOrgUnitId(bindings, {
      serverId: 'srv2', sessionName: 'deck_other', parentSession: null,
      canonicalProjectKey: 'github.com/org/unknown', projectKey: 'unknown',
    })).toBeNull();
  });

  it('renders org_unit XML sections strictly between user and project with escaped attributes', () => {
    const baseProfiles = [
      makeProfile(SESSION_IDENTITY_SCOPES.SESSION, 's1:deck_a', 'SESSION_RULE'),
      makeProfile(SESSION_IDENTITY_SCOPES.USER, '', 'USER_RULE'),
      makeProfile(SESSION_IDENTITY_SCOPES.PAIR, 'tsk_1', 'PAIR_RULE'),
      makeProfile(SESSION_IDENTITY_SCOPES.PROJECT, 'proj', 'PROJECT_RULE'),
    ];
    const chain = [
      makeUnit({ id: 'g', kind: ORG_UNIT_KINDS.GROUP, name: 'HQ "Core" & <1>', identityContent: 'GROUP_RULE' }),
      makeUnit({ id: 's', parentId: 'g', kind: ORG_UNIT_KINDS.SUBSIDIARY, name: 'Sub', identityContent: 'SUB_RULE' }),
      makeUnit({ id: 'empty', parentId: 's', kind: ORG_UNIT_KINDS.DIVISION, name: 'Empty', identityContent: '   ' }),
      makeUnit({ id: 'd', parentId: 'empty', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Dept', identityContent: 'DEPT_RULE' }),
    ];
    const sections = buildOrgUnitIdentitySections(chain);
    expect(renderOrgUnitIdentitySections(sections)[0])
      .toBe('<org_unit id="g" kind="group" name="HQ &quot;Core&quot; &amp; &lt;1&gt;">\nGROUP_RULE\n</org_unit>');

    const rendered = renderSessionIdentityProfiles(baseProfiles, sections)!;
    const positions = [
      rendered.indexOf('<user>'),
      rendered.indexOf('<org_unit id="g"'),
      rendered.indexOf('<org_unit id="s"'),
      rendered.indexOf('<org_unit id="d"'),
      rendered.indexOf('<project>'),
      rendered.indexOf('<pair>'),
      rendered.indexOf('<session>'),
    ];
    expect(positions.every((pos) => pos > 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(rendered).not.toContain('id="empty"');

    // Backward compatibility: omitting or passing empty orgUnitSections matches 1-arg output bit-for-bit.
    expect(renderSessionIdentityProfiles(baseProfiles, [])).toBe(renderSessionIdentityProfiles(baseProfiles));
  });

  it('validates and topologically orders batch-init nodes and neutral blueprints', () => {
    const ordered = validateAndOrderOrgUnitBatchInit([], [
      { refId: 'dept', parentRefId: 'sub', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Dept' },
      { refId: 'sub', parentRefId: 'grp', kind: ORG_UNIT_KINDS.SUBSIDIARY, name: 'Sub' },
      { refId: 'grp', parentRefId: null, kind: ORG_UNIT_KINDS.GROUP, name: 'Group' },
    ]);
    expect(ordered.ok).toBe(true);
    if (ordered.ok) {
      expect(ordered.nodes.map((n) => n.refId)).toEqual(['grp', 'sub', 'dept']);
    }

    expect(validateAndOrderOrgUnitBatchInit([], [
      { refId: 'a', parentRefId: 'b', kind: ORG_UNIT_KINDS.GROUP, name: 'A' },
      { refId: 'b', parentRefId: 'a', kind: ORG_UNIT_KINDS.GROUP, name: 'B' },
    ])).toMatchObject({ ok: false, code: ORG_UNIT_ERRORS.BATCH_CYCLE });

    expect(validateAndOrderOrgUnitBatchInit([], [
      { refId: 'a', parentRefId: 'missing', kind: ORG_UNIT_KINDS.GROUP, name: 'A' },
    ])).toMatchObject({ ok: false, code: ORG_UNIT_ERRORS.BATCH_PARENT_MISSING });

    expect(ORG_INIT_BLUEPRINTS.length).toBeGreaterThanOrEqual(4);
    for (const bp of ORG_INIT_BLUEPRINTS) {
      expect(validateOrgInitBlueprint(bp)).toEqual({ ok: true });
    }
    expect(getOrgInitBlueprintById('two_tier_subsidiary_departments')?.nodes.some(
      (n) => n.kind === ORG_UNIT_KINDS.SUBSIDIARY,
    )).toBe(true);
  });
});
