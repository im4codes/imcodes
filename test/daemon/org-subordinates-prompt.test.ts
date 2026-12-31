import { describe, expect, it, vi } from 'vitest';
import {
  ORG_SUBORDINATES_MAX_BYTES,
  ORG_SUBORDINATES_MAX_ITEMS,
  ORG_SUBORDINATE_DUTY_MAX_CHARS,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import {
  buildOrgSubordinatesSection,
  summarizeOrgUnitDuty,
} from '../../src/daemon/org-subordinates-prompt.js';
import { isLocalOrgHeadToSubordinateHead } from '../../src/daemon/session-identity-resolver.js';
import * as sessionStore from '../../src/store/session-store.js';
import { resolveTarget } from '../../src/daemon/hook-server.js';

function makeUnit(overrides: Partial<OrgUnitRecord> & Pick<OrgUnitRecord, 'id' | 'name'>): OrgUnitRecord {
  return {
    userId: 'u_owner',
    parentId: null,
    kind: 'department',
    icon: null,
    sortOrder: 0,
    headServerId: null,
    headSessionKey: null,
    identityContent: '',
    identityHash: 'h_0',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('org-subordinates-prompt & prefix-cache invariants', () => {
  it('activates only for exact headServerId:headSessionKey with direct subordinates', () => {
    const snapshot: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      serverId: 'srv_1',
      version: 3,
      updatedAt: 1000,
      bindings: [],
      units: [
        makeUnit({
          id: 'u_ceo',
          name: 'CEO Office',
          kind: 'group',
          headServerId: 'srv_1',
          headSessionKey: 'deck_ceo_brain',
        }),
        makeUnit({
          id: 'u_eng',
          name: 'Engineering',
          parentId: 'u_ceo',
          headServerId: 'srv_1',
          headSessionKey: 'deck_eng_brain',
          identityContent: '# Build and ship backend services reliably with thorough tests.',
        }),
        makeUnit({
          id: 'u_mkt',
          name: 'Marketing',
          parentId: 'u_ceo',
          identityContent: 'Launch campaigns and brand materials.',
        }),
      ],
    };

    const ceo = buildOrgSubordinatesSection(snapshot, { serverId: 'srv_1', sessionName: 'deck_ceo_brain' });
    expect(ceo).not.toBeNull();
    expect(ceo!.subordinateCount).toBe(2);
    expect(ceo!.content).toContain('<org_subordinates headUnitId="u_ceo" headUnitName="CEO Office">');
    expect(ceo!.content).toContain('Engineering');
    expect(ceo!.content).toContain('srv_1:deck_eng_brain');
    expect(ceo!.content).toContain('unstarted');
    expect(ceo!.content).toContain('Category A');
    expect(ceo!.content).toContain('Category B');
    expect(ceo!.content).toContain('Category C');
    expect(ceo!.content).toContain('Category D');
    expect(ceo!.content).toContain('never re-dispatch on receipts');
    expect(ceo!.content).not.toMatch(/\b(online|offline|busy|running|idle|version)\b/i);

    // Leaf head & non-head sessions receive null (zero overhead).
    expect(buildOrgSubordinatesSection(snapshot, { serverId: 'srv_1', sessionName: 'deck_eng_brain' })).toBeNull();
    expect(buildOrgSubordinatesSection(snapshot, { serverId: 'srv_1', sessionName: 'deck_random_brain' })).toBeNull();
    // Different serverId does NOT match.
    expect(buildOrgSubordinatesSection(snapshot, { serverId: 'srv_other', sessionName: 'deck_ceo_brain' })).toBeNull();

    // Direct subordinate head predicate matches downward head->head only.
    expect(isLocalOrgHeadToSubordinateHead('deck_ceo_brain', 'deck_eng_brain', snapshot)).toBe(true);
    expect(isLocalOrgHeadToSubordinateHead('deck_eng_brain', 'deck_ceo_brain', snapshot)).toBe(false);
    expect(isLocalOrgHeadToSubordinateHead('deck_ceo_brain', 'deck_random_brain', snapshot)).toBe(false);
  });

  it('caps items at 12, duty summary at 40 chars, and total size at <= 2048 bytes even with 30 large units', () => {
    const ceo = makeUnit({
      id: 'u_ceo',
      name: 'Executive Office',
      kind: 'group',
      headServerId: 'srv_1',
      headSessionKey: 'deck_ceo_brain',
    });
    const children = Array.from({ length: 30 }, (_, idx) => makeUnit({
      id: `u_dept_${String(idx).padStart(2, '0')}`,
      name: `部门名称超长测试_${idx}`,
      parentId: 'u_ceo',
      sortOrder: idx,
      headServerId: 'srv_1',
      headSessionKey: `deck_dept_${idx}_brain`,
      identityContent: `# ${'超长职责说明'.repeat(900)}`,
    }));
    const snapshot: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      serverId: 'srv_1',
      version: 1,
      updatedAt: 1000,
      bindings: [],
      units: [ceo, ...children],
    };

    expect([...summarizeOrgUnitDuty('x'.repeat(200))].length).toBe(ORG_SUBORDINATE_DUTY_MAX_CHARS);
    const sec = buildOrgSubordinatesSection(snapshot, { serverId: 'srv_1', sessionName: 'deck_ceo_brain' });
    expect(sec).not.toBeNull();
    expect(sec!.subordinateCount).toBeLessThanOrEqual(ORG_SUBORDINATES_MAX_ITEMS);
    expect(sec!.truncatedCount).toBeGreaterThanOrEqual(30 - ORG_SUBORDINATES_MAX_ITEMS);
    expect(Buffer.byteLength(sec!.content, 'utf8')).toBeLessThanOrEqual(ORG_SUBORDINATES_MAX_BYTES);
    expect(sec!.content).toContain('more)');
  });

  it('keeps prompt hash identical when unrelated trailing identity text or snapshot version changes', () => {
    const baseDuty = 'Own backend APIs, database migrations, and CI stability.';
    const makeSnap = (version: number, extraProse: string): OrgUnitTreeSnapshot => ({
      userId: 'u_owner',
      serverId: 'srv_1',
      version,
      updatedAt: 1000 + version * 100,
      bindings: [],
      units: [
        makeUnit({ id: 'u_ceo', name: 'CEO', headServerId: 'srv_1', headSessionKey: 'deck_ceo_brain' }),
        makeUnit({
          id: 'u_eng',
          name: 'Engineering',
          parentId: 'u_ceo',
          headServerId: 'srv_1',
          headSessionKey: 'deck_eng_brain',
          identityContent: `${baseDuty}\n\n${extraProse}`,
        }),
      ],
    });
    const first = buildOrgSubordinatesSection(makeSnap(1, 'Detail A updated'), { serverId: 'srv_1', sessionName: 'deck_ceo_brain' });
    const second = buildOrgSubordinatesSection(makeSnap(99, 'Completely different detail B'), { serverId: 'srv_1', sessionName: 'deck_ceo_brain' });
    expect(first?.hash).toBe(second?.hash);
    expect(first?.content).toBe(second?.content);
  });

  it('allows org-unit head to address subordinate head across projects without --force while marking actualCrossProject', () => {
    const ceoSession = {
      name: 'deck_ceo_brain',
      projectName: 'ceo',
      role: 'brain' as const,
      agentType: 'claude-code-sdk' as const,
      projectDir: '/tmp/ceo',
      state: 'idle' as const,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
      updatedAt: 1000,
    };
    const engSession = {
      name: 'deck_eng_brain',
      projectName: 'eng',
      role: 'brain' as const,
      agentType: 'codex-sdk' as const,
      projectDir: '/tmp/eng',
      state: 'idle' as const,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
      updatedAt: 1000,
    };
    const spy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([ceoSession, engSession]);
    try {
      const allowed = resolveTarget('deck_ceo_brain', 'deck_eng_brain', ceoSession, {
        isOrgSubordinateTarget: (from, to) => from === 'deck_ceo_brain' && to === 'deck_eng_brain',
      });
      expect(allowed.ok).toBe(true);
      if (allowed.ok) {
        expect(allowed.orgSubordinateDelegation).toBe(true);
        expect(allowed.actualCrossProject).toBe(true);
        expect(allowed.targets.map((t) => t.name)).toEqual(['deck_eng_brain']);
      }

      // Non-subordinate cross-project target without --force still rejected.
      const denied = resolveTarget('deck_ceo_brain', 'deck_eng_brain', ceoSession, {
        isOrgSubordinateTarget: () => false,
      });
      expect(denied.ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
