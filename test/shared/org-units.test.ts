import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_ERRORS,
  ORG_UNIT_KINDS,
  ORG_UNIT_IDENTITY_MAX_CHARS,
  ORG_UNIT_MAX_DEPTH,
  ORG_UNIT_MAX_UNITS_PER_USER,
  allocateOrgUnitProjectSlug,
  buildOrgUnitIdentitySections,
  collectOrgUnitSubtreeIds,
  computeOrgUnitIdentityHash,
  deriveIdempotentOrgUnitId,
  isOrgUnitInSubtree,
  isStrictOrgUnitSubtreeTarget,
  orgUnitIdempotencyKeyError,
  orgUnitIdentityContentError,
  renderOrgUnitIdentitySections,
  resolveOrgUnitAncestorChain,
  resolveSessionOrgUnitId,
  validateAndOrderOrgUnitBatchInit,
  validateOrgUnitTreeOperation,
  type OrgUnitBinding,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import {
  ORG_INIT_BLUEPRINTS,
  ORG_INIT_BLUEPRINT_IDS,
  getOrgInitBlueprintById,
  validateOrgInitBlueprint,
} from '../../shared/org-init-blueprints.js';
import { getMcpToolGroupById } from '../../shared/mcp-tool-discovery.js';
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

    expect(ORG_INIT_BLUEPRINTS.length).toBe(10);
    for (const bp of ORG_INIT_BLUEPRINTS) {
      expect(validateOrgInitBlueprint(bp)).toEqual({ ok: true });
    }
    expect(getOrgInitBlueprintById('two_tier_subsidiary_departments')?.nodes.some(
      (n) => n.kind === ORG_UNIT_KINDS.SUBSIDIARY,
    )).toBe(true);
  });

  it('defines 6 researched OPC 2.0 blueprints with <=3 launch nodes, workbenchRefIds, 3 starterPrompts, and 7-locale parity', () => {
    const opcIds = [
      ORG_INIT_BLUEPRINT_IDS.FOREIGN_TRADE_SOHO,
      ORG_INIT_BLUEPRINT_IDS.ECOMMERCE_STORE,
      ORG_INIT_BLUEPRINT_IDS.CONTENT_MEDIA,
      ORG_INIT_BLUEPRINT_IDS.CONSULTING_AGENCY,
      ORG_INIT_BLUEPRINT_IDS.INDIE_SAAS,
      ORG_INIT_BLUEPRINT_IDS.GENERAL_OWNER,
    ];
    const localesDir = join(dirname(fileURLToPath(import.meta.url)), '../../web/src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'].map((code) => ({
      code,
      data: JSON.parse(readFileSync(join(localesDir, `${code}.json`), 'utf8')) as Record<string, unknown>,
    }));
    const lookupKey = (obj: Record<string, unknown>, path: string): unknown => {
      let cur: unknown = obj;
      for (const part of path.split('.')) {
        if (!cur || typeof cur !== 'object') return undefined;
        cur = (cur as Record<string, unknown>)[part];
      }
      return cur;
    };

    for (const id of opcIds) {
      const bp = getOrgInitBlueprintById(id);
      expect(bp, `blueprint ${id}`).toBeDefined();
      expect(bp!.audience).toBe('opc_business');
      expect(bp!.defaultRootCouncilTemplateId).toBe('lightweight_1');
      const launchNodes = bp!.nodes.filter((n) => n.recommendedSpawnMain);
      expect(launchNodes.length).toBeGreaterThanOrEqual(1);
      expect(launchNodes.length).toBeLessThanOrEqual(3);
      expect(bp!.workbenchRefIds).toEqual(launchNodes.map((n) => n.refId));
      expect(bp!.starterPromptKeys).toHaveLength(3);

      const keysToCheck = [
        bp!.titleKey,
        bp!.descriptionKey,
        ...bp!.starterPromptKeys!,
        ...bp!.nodes.flatMap((n) => [n.nameKey, n.identityKey]),
      ];
      for (const locale of locales) {
        for (const key of keysToCheck) {
          const val = lookupKey(locale.data, key);
          expect(typeof val === 'string' && val.trim().length > 0, `${locale.code} missing ${key}`).toBe(true);
        }
      }
    }
  });

  it('derives user-scoped deterministic idempotency IDs, allocates collision-free project slugs, checks strict subtree targets, and exposes OPC aliases', () => {
    expect(orgUnitIdempotencyKeyError(undefined)).toBeNull();
    expect(orgUnitIdempotencyKeyError('dept-sales-1')).toBeNull();
    expect(orgUnitIdempotencyKeyError('x'.repeat(129))).toBe(ORG_UNIT_ERRORS.INVALID_REQUEST);

    const a1 = deriveIdempotentOrgUnitId('user-a', 'sales-key');
    const a2 = deriveIdempotentOrgUnitId('user-a', '  sales-key  ');
    const b1 = deriveIdempotentOrgUnitId('user-b', 'sales-key');
    expect(a1).toMatch(/^ou_idem_[0-9a-f]{24}$/);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);

    const used = new Set<string>(['sales_dept', 'sales_dept_2']);
    expect(allocateOrgUnitProjectSlug('Sales Dept', used)).toBe('sales_dept_3');
    expect(allocateOrgUnitProjectSlug('!!!', new Set())).toBe('proj');
    expect(allocateOrgUnitProjectSlug('!!!', new Set(['proj']))).toBe('proj_2');

    const snap: OrgUnitTreeSnapshot = {
      userId: 'u1',
      serverId: 'srv1',
      version: 1,
      updatedAt: 1,
      units: [
        makeUnit({ id: 'hq', parentId: null, kind: ORG_UNIT_KINDS.GROUP, name: 'HQ', headServerId: 'srv1', headSessionKey: 'deck_hq' }),
        makeUnit({ id: 'd1', parentId: 'hq', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'D1', headServerId: 'srv1', headSessionKey: 'deck_d1' }),
        makeUnit({ id: 'd2', parentId: 'hq', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'D2', headServerId: 'srv1', headSessionKey: 'deck_d2' }),
        makeUnit({ id: 't1', parentId: 'd1', kind: ORG_UNIT_KINDS.TEAM, name: 'T1', headServerId: 'srv1', headSessionKey: 'deck_t1' }),
      ],
      bindings: [
        { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_hq', unitId: 'hq', updatedAt: 1 },
        { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_d1', unitId: 'd1', updatedAt: 1 },
        { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_d2', unitId: 'd2', updatedAt: 1 },
        { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv1:deck_t1', unitId: 't1', updatedAt: 1 },
      ],
    };
    expect(isStrictOrgUnitSubtreeTarget(snap, 'srv1', 'deck_hq', 'deck_d1')).toBe(true);
    expect(isStrictOrgUnitSubtreeTarget(snap, 'srv1', 'deck_hq', 'deck_t1')).toBe(true);
    expect(isStrictOrgUnitSubtreeTarget(snap, 'srv1', 'deck_d1', 'deck_t1')).toBe(true);
    expect(isStrictOrgUnitSubtreeTarget(snap, 'srv1', 'deck_hq', 'deck_hq')).toBe(false);
    expect(isStrictOrgUnitSubtreeTarget(snap, 'srv1', 'deck_d1', 'deck_hq')).toBe(false);
    expect(isStrictOrgUnitSubtreeTarget(snap, 'srv1', 'deck_d1', 'deck_d2')).toBe(false);
    expect(isStrictOrgUnitSubtreeTarget(snap, 'srv1', 'deck_hq', 'deck_unbound')).toBe(false);

    const orgGroup = getMcpToolGroupById('org-units');
    expect(orgGroup?.aliases).toEqual(
      expect.arrayContaining(['OPC', '一人集团', '一人公司', '建部门', '董事长办公室', '董办', '董事长', 'Chairman', "Chairman's Office", '总经理办公室']),
    );
  });

  it('uses Chairman / Chairman\'s Office terminology across all 7 locales for OPC blueprints, hub, and capabilities', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const expectedHqByLocale: Record<string, string> = {
      'en': "Chairman's Office",
      'zh-CN': '董事长办公室',
      'zh-TW': '董事長辦公室',
      'ja': '会長室',
      'ko': '회장실',
      'es': 'Oficina de Presidencia',
      'ru': 'Офис председателя',
    };
    const opcBlueprints = [
      'foreignTradeSoho',
      'ecommerceStore',
      'contentMedia',
      'consultingAgency',
      'indieSaas',
      'generalOwner',
    ];
    const forbidden = /总经理办公室|總經理辦公室|CEO Office|社長室|사장실|Dirección General|Офис директора|老板|老闆|オーナー|오너|\bthe owner\b/i;

    for (const [loc, expectedHq] of Object.entries(expectedHqByLocale)) {
      const raw = fs.readFileSync(path.resolve(process.cwd(), `web/src/i18n/locales/${loc}.json`), 'utf8');
      const data = JSON.parse(raw);
      for (const bp of opcBlueprints) {
        const blueprint = data.orgUnits.blueprints[bp];
        expect(blueprint.nodes.hq.name, `${loc}.${bp}.hq.name`).toBe(expectedHq);
        expect(blueprint.description, `${loc}.${bp}.description`).not.toMatch(forbidden);
        for (const [nodeKey, node] of Object.entries(blueprint.nodes as Record<string, { identity?: string }>)) {
          if (node.identity) {
            expect(node.identity, `${loc}.${bp}.nodes.${nodeKey}.identity`).not.toMatch(forbidden);
          }
        }
      }
      expect(data.opcHub.sections.ceoStarters, `${loc}.ceoStarters`).not.toMatch(forbidden);
      expect(data.opcHub.wizard.subhead, `${loc}.wizard.subhead`).not.toMatch(forbidden);
      expect(data.opcHub.wizard.councilReadyBadge, `${loc}.wizard.councilReadyBadge`).not.toMatch(forbidden);
      expect(data.opcHub.wizard.starterPromptsTitle, `${loc}.wizard.starterPromptsTitle`).not.toMatch(forbidden);
      expect(data.opcCapabilities.actions.askLeadToConfigure, `${loc}.askLeadToConfigure`).not.toMatch(forbidden);
      expect(data.opcCapabilities.blueprints.general_owner.title, `${loc}.general_owner.title`).not.toMatch(forbidden);
      // Task assignee "Owner" in runningTasks must remain intact.
      expect(data.opcHub.sections.runningTasks).toBeTruthy();
    }
  });
});
