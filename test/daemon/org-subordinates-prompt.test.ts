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
import { dispatchSendMessage } from '../../src/daemon/send-tool.js';
import {
  closeOrgUnitsLocalStoreForTests,
  localOrgUnitsDbPath,
  replaceLocalOrgUnitsSnapshot,
} from '../../src/daemon/org-units-local-store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
    expect(isLocalOrgHeadToSubordinateHead('deck_ceo_brain', 'deck_eng_brain', snapshot, 'srv_1')).toBe(true);
    expect(isLocalOrgHeadToSubordinateHead('deck_ceo_brain', 'deck_eng_brain', snapshot, 'srv_other')).toBe(false);
    expect(isLocalOrgHeadToSubordinateHead('deck_ceo_brain', 'deck_eng_brain', snapshot, '')).toBe(false);
  });

  it('collects direct subordinates across all units led by a multi-hatted head', () => {
    const snapshot: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      serverId: 'srv_1',
      version: 5,
      updatedAt: 2000,
      bindings: [],
      units: [
        makeUnit({ id: 'u_div_a', name: 'Product Div', kind: 'group', sortOrder: 1, headServerId: 'srv_1', headSessionKey: 'deck_multi_head' }),
        makeUnit({ id: 'u_div_b', name: 'Growth Div', kind: 'group', sortOrder: 2, headServerId: 'srv_1', headSessionKey: 'deck_multi_head' }),
        makeUnit({ id: 'u_design', name: 'Design', parentId: 'u_div_a', sortOrder: 1, headServerId: 'srv_1', headSessionKey: 'deck_design_brain', identityContent: 'Own UX specs.' }),
        makeUnit({ id: 'u_sales', name: 'Sales', parentId: 'u_div_b', sortOrder: 2, headServerId: 'srv_1', headSessionKey: 'deck_sales_brain', identityContent: 'Close enterprise deals.' }),
      ],
    };

    const sec = buildOrgSubordinatesSection(snapshot, { serverId: 'srv_1', sessionName: 'deck_multi_head' });
    expect(sec).not.toBeNull();
    expect(sec!.subordinateCount).toBe(2);
    expect(sec!.truncatedCount).toBe(0);
    expect(sec!.content).toContain('headUnitIds="u_div_a,u_div_b"');
    expect(sec!.content).toContain('Design');
    expect(sec!.content).toContain('via:Product Div');
    expect(sec!.content).toContain('Sales');
    expect(sec!.content).toContain('via:Growth Div');
    expect(sec!.content).toContain('</org_subordinates>');
  });

  it('never truncates delegation rules or closing tag under extreme multi-byte coordinates', () => {
    const ceo = makeUnit({
      id: 'u_ceo_超长'.repeat(6),
      name: '总部办公室'.repeat(12),
      kind: 'group',
      headServerId: 'srv_1',
      headSessionKey: 'deck_ceo_brain',
    });
    const children = Array.from({ length: 16 }, (_, idx) => makeUnit({
      id: `u_部门_${idx}_${'编号'.repeat(12)}`,
      name: `极端多字节超长部门名称_${idx}_测试`.repeat(6),
      parentId: ceo.id,
      sortOrder: idx,
      headServerId: `节点_${'长'.repeat(30)}`,
      headSessionKey: `会话_${idx}_${'标'.repeat(40)}`,
      identityContent: '负责非常关键的核心研发和交付工作。'.repeat(20),
    }));
    const snapshot: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      serverId: 'srv_1',
      version: 1,
      updatedAt: 1000,
      bindings: [],
      units: [ceo, ...children],
    };

    const sec1 = buildOrgSubordinatesSection(snapshot, { serverId: 'srv_1', sessionName: 'deck_ceo_brain' });
    const sec2 = buildOrgSubordinatesSection({ ...snapshot, version: 42 }, { serverId: 'srv_1', sessionName: 'deck_ceo_brain' });
    expect(sec1).not.toBeNull();
    expect(sec1!.hash).toBe(sec2!.hash);
    expect(Buffer.byteLength(sec1!.content, 'utf8')).toBeLessThanOrEqual(ORG_SUBORDINATES_MAX_BYTES);
    expect(sec1!.content).toContain('Delegation & Reporting Rules:');
    expect(sec1!.content).toContain('never re-dispatch on receipts');
    expect(sec1!.content.trimEnd().endsWith('</org_subordinates>')).toBe(true);
    expect(sec1!.content).toContain(`(+${sec1!.truncatedCount} more)`);
    expect(sec1!.subordinateCount + sec1!.truncatedCount).toBe(16);
  });

  it('allows real dispatchSendMessage (exactTargetOnly, no force) for org-head -> subordinate-head and blocks non-subordinates & cross-project /stop', async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'imcodes-org-send-'));
    const prevHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = tmpRoot;
    closeOrgUnitsLocalStoreForTests();
    try {
      replaceLocalOrgUnitsSnapshot({
        userId: 'u_owner',
        serverId: 'srv_local',
        version: 2,
        updatedAt: 1000,
        bindings: [],
        units: [
          makeUnit({ id: 'u_ceo', name: 'CEO', kind: 'group', headServerId: 'srv_local', headSessionKey: 'deck_ceo_brain' }),
          makeUnit({ id: 'u_eng', name: 'Eng', parentId: 'u_ceo', headServerId: 'srv_local', headSessionKey: 'deck_eng_brain' }),
          makeUnit({ id: 'u_peer', name: 'Peer', headServerId: 'srv_local', headSessionKey: 'deck_peer_brain' }),
        ],
      }, { serverId: 'srv_local' });
      expect(localOrgUnitsDbPath().startsWith(tmpRoot)).toBe(true);

      const ceo = {
        name: 'deck_ceo_brain',
        projectName: 'ceo',
        role: 'brain' as const,
        agentType: 'claude-code-sdk' as const,
        projectDir: tmpRoot,
        state: 'idle' as const,
        restarts: 0,
        restartTimestamps: [],
        createdAt: 1000,
        updatedAt: 1000,
      };
      const eng = { ...ceo, name: 'deck_eng_brain', projectName: 'eng' };
      const peer = { ...ceo, name: 'deck_peer_brain', projectName: 'peer' };
      const delivered: Array<{ to: string; force?: boolean }> = [];
      const stopped: string[] = [];

      const baseDeps = {
        listSessions: () => [ceo, eng, peer],
        getSession: (name: string) => [ceo, eng, peer].find((s) => s.name === name),
        hasLiveRuntime: () => true,
        isDispatchEnabled: () => true,
        exactTargetOnly: true,
        boundServerId: 'srv_local',
        dispatchMessage: async (target: typeof ceo, _msg: string, opts: { force?: boolean }) => {
          delivered.push({ to: target.name, ...(opts.force ? { force: true } : {}) });
          return 'sent' as const;
        },
        cancelSession: async (target: typeof ceo) => {
          stopped.push(target.name);
          return true;
        },
      };
      const caller = {
        userId: 'u_owner',
        sessionName: 'deck_ceo_brain',
        projectName: 'ceo',
        projectRoot: tmpRoot,
        transport: 'stdio' as const,
      };

      // 1. Direct subordinate arrives once without force.
      const okRes = await dispatchSendMessage(caller, { target: 'deck_eng_brain', message: 'Please ship X' }, baseDeps);
      expect(okRes.status).toBe('accepted');
      expect(delivered).toEqual([{ to: 'deck_eng_brain' }]);

      // 2. Non-subordinate cross-project target rejected unchanged.
      const peerRes = await dispatchSendMessage(caller, { target: 'deck_peer_brain', message: 'Hi peer' }, baseDeps);
      expect(peerRes.status).toBe('error');
      expect((peerRes as { reason?: string }).reason).toBe('identity_rejected');
      expect(delivered).toHaveLength(1);

      // 3. Mismatched boundServerId fails closed.
      const wrongSrvRes = await dispatchSendMessage(caller, { target: 'deck_eng_brain', message: 'Wrong srv' }, {
        ...baseDeps,
        boundServerId: 'srv_different',
      });
      expect(wrongSrvRes.status).toBe('error');
      expect((wrongSrvRes as { reason?: string }).reason).toBe('identity_rejected');
      expect(delivered).toHaveLength(1);

      // 4. Cross-project /stop delivers 0 times (both with and without force).
      const stopNoForce = await dispatchSendMessage(caller, { target: 'deck_eng_brain', message: '/stop' }, baseDeps);
      expect(stopNoForce.status).toBe('error');
      const stopForced = await dispatchSendMessage(caller, { target: 'deck_eng_brain', message: '/stop', force: true }, baseDeps);
      expect(stopForced.status).toBe('error');
      expect(stopped).toHaveLength(0);
    } finally {
      closeOrgUnitsLocalStoreForTests();
      if (prevHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevHome;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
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
