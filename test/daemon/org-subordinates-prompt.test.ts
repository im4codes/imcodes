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
import {
  isLocalOrgHeadToSubordinateHead,
  isLocalOrgHierarchyDirectPair,
  isLocalOrgSubordinateToAncestorHead,
} from '../../src/daemon/session-identity-resolver.js';
import * as sessionStore from '../../src/store/session-store.js';
import { resolveTarget, handleStop } from '../../src/daemon/hook-server.js';
import * as hookCred from '../../src/daemon/hook-session-credential.js';
import * as commandHandler from '../../src/daemon/command-handler.js';
import { HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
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
    expect(ceo!.content).toContain('Autonomous / Advisory Council tier');
    expect(ceo!.content).toMatch(/quick_collab_vote\(action="create",\s*reviewKind="council",\s*visibility="blind",\s*includeHost=true/);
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
        allowOrgSubordinateDelegation: true,
        isOrgSubordinateTarget: (from, to) => from === 'deck_ceo_brain' && to === 'deck_eng_brain',
      });
      expect(allowed.ok).toBe(true);
      if (allowed.ok) {
        expect(allowed.orgSubordinateDelegation).toBe(true);
        expect(allowed.actualCrossProject).toBe(true);
        expect(allowed.targets.map((t) => t.name)).toEqual(['deck_eng_brain']);
      }

      // Default (opt-in flag omitted, e.g. /stop) must NOT bypass cross-project rejection.
      const defaultDenied = resolveTarget('deck_ceo_brain', 'deck_eng_brain', ceoSession, {
        isOrgSubordinateTarget: (from, to) => from === 'deck_ceo_brain' && to === 'deck_eng_brain',
      });
      expect(defaultDenied.ok).toBe(false);

      // Non-subordinate cross-project target without --force still rejected.
      const denied = resolveTarget('deck_ceo_brain', 'deck_eng_brain', ceoSession, {
        allowOrgSubordinateDelegation: true,
        isOrgSubordinateTarget: () => false,
      });
      expect(denied.ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects cross-project /stop via handleStop even for a direct org subordinate head and allows same-project stop', async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'imcodes-org-stop-'));
    const prevHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = tmpRoot;
    closeOrgUnitsLocalStoreForTests();
    const ceoSession = {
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
    const engSession = { ...ceoSession, name: 'deck_eng_brain', projectName: 'eng' };
    const peerSameProj = { ...ceoSession, name: 'deck_ceo_w1', projectName: 'ceo', role: 'w1' as const, parentSession: 'deck_ceo_brain' };
    const all = [ceoSession, engSession, peerSameProj];
    const spy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue(all);
    const getSpy = vi.spyOn(sessionStore, 'getSession').mockImplementation((name) => all.find((s) => s.name === name));
    const credSpy = vi.spyOn(hookCred, 'getEffectiveHookCredential').mockReturnValue('test-hook-cred');
    const matchSpy = vi.spyOn(hookCred, 'hookCredentialMatches').mockImplementation((name, headers) => (
      name === 'deck_ceo_brain' && headers[HOOK_SESSION_CREDENTIAL_HEADER] === 'test-hook-cred'
    ));
    const stopSpy = vi.spyOn(commandHandler, 'stopSessionNow').mockReturnValue(true);
    try {
      replaceLocalOrgUnitsSnapshot({
        userId: 'u_owner',
        serverId: 'srv_local',
        version: 1,
        updatedAt: 1000,
        bindings: [],
        units: [
          makeUnit({ id: 'u_ceo', name: 'CEO', kind: 'group', headServerId: 'srv_local', headSessionKey: 'deck_ceo_brain' }),
          makeUnit({ id: 'u_eng', name: 'Eng', parentId: 'u_ceo', headServerId: 'srv_local', headSessionKey: 'deck_eng_brain' }),
        ],
      }, { serverId: 'srv_local' });

      const headers = { [HOOK_SESSION_CREDENTIAL_HEADER]: 'test-hook-cred' };
      const crossStop = await handleStop({ from: 'deck_ceo_brain', to: 'deck_eng_brain' }, headers);
      expect(crossStop.status).toBe(404);
      expect(crossStop.body.ok).toBe(false);
      expect(stopSpy).not.toHaveBeenCalled();

      const sameProjStop = await handleStop({ from: 'deck_ceo_brain', to: 'deck_ceo_w1' }, headers);
      expect(sameProjStop.status).toBe(200);
      expect(sameProjStop.body.ok).toBe(true);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledWith('deck_ceo_w1');
    } finally {
      stopSpy.mockRestore();
      matchSpy.mockRestore();
      credSpy.mockRestore();
      getSpy.mockRestore();
      spy.mockRestore();
      closeOrgUnitsLocalStoreForTests();
      if (prevHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevHome;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps full verbatim coordinates and non-empty duties for every displayed department in a normal 12-department org', () => {
    const fakeServerId = '0123456789abcdef0123456789abcdef';
    const ceo = makeUnit({
      id: 'u_ceo',
      name: 'CEO Office',
      kind: 'group',
      headServerId: fakeServerId,
      headSessionKey: 'deck_ceo_brain',
    });
    const children = Array.from({ length: 12 }, (_, idx) => makeUnit({
      id: `u_dept_${idx}`,
      name: `Department ${idx}`,
      parentId: 'u_ceo',
      sortOrder: idx,
      headServerId: fakeServerId,
      headSessionKey: `deck_department_${idx}_head_session`,
      identityContent: `Duty ${idx} workflows, quality checks, and deliveries.`,
    }));
    const sec = buildOrgSubordinatesSection({
      userId: 'u_owner',
      serverId: fakeServerId,
      version: 1,
      updatedAt: 1000,
      bindings: [],
      units: [ceo, ...children],
    }, { serverId: fakeServerId, sessionName: 'deck_ceo_brain' });

    expect(sec).not.toBeNull();
    expect(Buffer.byteLength(sec!.content, 'utf8')).toBeLessThanOrEqual(ORG_SUBORDINATES_MAX_BYTES);
    expect(sec!.subordinateCount).toBe(12);
    expect(sec!.truncatedCount).toBe(0);
    expect(sec!.content.trimEnd().endsWith('</org_subordinates>')).toBe(true);
    for (let i = 0; i < sec!.subordinateCount; i++) {
      expect(sec!.content).toContain(`u_dept_${i}`);
      expect(sec!.content).toContain(`${fakeServerId}:deck_department_${i}_head_session`);
    }
    expect(sec!.content).toContain('report_dispatch');
    expect(sec!.content).toContain('parent/ancestor heads');
  });

  it('preserves ALL 12 realistic long-named department coordinates verbatim within 2048 UTF-8 bytes alongside tiered rules', () => {
    const fakeServerId = '0123456789abcdef0123456789abcdef';
    const ceo = makeUnit({
      id: 'ou_012345678901234567890123',
      name: '董事长办公室与集团总指挥部',
      kind: 'group',
      headServerId: fakeServerId,
      headSessionKey: 'deck_ceo_brain',
    });
    const children = Array.from({ length: 12 }, (_, idx) => {
      const seq = String(idx + 1).padStart(2, '0');
      return makeUnit({
        id: `ou_0123456789012345678900${seq}`,
        name: `海外跨境电商运营与供应链中心第${seq}事业部`,
        parentId: ceo.id,
        sortOrder: idx,
        headServerId: fakeServerId,
        headSessionKey: `deck_dept_${seq}_brain`,
        identityContent: `负责第${seq}事业部的日常经营分析、客户跟进、成本核算、履约风险管控与周报汇报。`,
      });
    });

    const sec = buildOrgSubordinatesSection({
      userId: 'u_owner',
      serverId: fakeServerId,
      version: 1,
      updatedAt: 1000,
      bindings: [],
      units: [ceo, ...children],
    }, { serverId: fakeServerId, sessionName: 'deck_ceo_brain' });

    expect(sec).not.toBeNull();
    expect(Buffer.byteLength(sec!.content, 'utf8')).toBeLessThanOrEqual(ORG_SUBORDINATES_MAX_BYTES);
    expect(sec!.subordinateCount).toBe(12);
    expect(sec!.truncatedCount).toBe(0);
    expect(sec!.content.trimEnd().endsWith('</org_subordinates>')).toBe(true);
    expect(sec!.content).toContain('Autonomous / Advisory Council tier');
    expect(sec!.content).toContain('Category D');
    expect(sec!.content).toContain('never re-dispatch on receipts');
    expect(sec!.content).not.toMatch(/\b(online|offline|busy|running|idle|version)\b/i);
    for (let idx = 0; idx < 12; idx++) {
      const seq = String(idx + 1).padStart(2, '0');
      expect(sec!.content).toContain(`ou_0123456789012345678900${seq}`);
      expect(sec!.content).toContain(`${fakeServerId}:deck_dept_${seq}_brain`);
    }
  });

  it('allows bidirectional org-hierarchy reporting (subordinate -> parent/ancestor) while blocking unrelated branches, clones, and cross-project /stop', async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'imcodes-org-upward-'));
    const prevHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = tmpRoot;
    closeOrgUnitsLocalStoreForTests();
    const snapshot: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      serverId: 'srv_local',
      version: 2,
      updatedAt: 1000,
      bindings: [],
      units: [
        makeUnit({ id: 'u_root', name: 'Chairman Office', kind: 'group', headServerId: 'srv_local', headSessionKey: 'deck_chair_brain' }),
        makeUnit({ id: 'u_div_a', name: 'Div A', kind: 'group', parentId: 'u_root', headServerId: 'srv_local', headSessionKey: 'deck_diva_brain' }),
        makeUnit({ id: 'u_dept_a1', name: 'Dept A1', parentId: 'u_div_a', headServerId: 'srv_local', headSessionKey: 'deck_a1_brain' }),
        makeUnit({ id: 'u_div_b', name: 'Div B', kind: 'group', parentId: 'u_root', headServerId: 'srv_local', headSessionKey: 'deck_divb_brain' }),
        makeUnit({ id: 'u_dept_b1', name: 'Dept B1', parentId: 'u_div_b', headServerId: 'srv_local', headSessionKey: 'deck_b1_brain' }),
      ],
    };

    // Pure predicates (multi-level upward + direct downward; sibling/unrelated/self/server-mismatch rejected).
    expect(isLocalOrgSubordinateToAncestorHead('deck_a1_brain', 'deck_diva_brain', snapshot, 'srv_local')).toBe(true);
    expect(isLocalOrgSubordinateToAncestorHead('deck_a1_brain', 'deck_chair_brain', snapshot, 'srv_local')).toBe(true);
    expect(isLocalOrgSubordinateToAncestorHead('deck_diva_brain', 'deck_chair_brain', snapshot, 'srv_local')).toBe(true);
    expect(isLocalOrgSubordinateToAncestorHead('deck_chair_brain', 'deck_a1_brain', snapshot, 'srv_local')).toBe(false);
    expect(isLocalOrgSubordinateToAncestorHead('deck_b1_brain', 'deck_diva_brain', snapshot, 'srv_local')).toBe(false);
    expect(isLocalOrgSubordinateToAncestorHead('deck_a1_brain', 'deck_b1_brain', snapshot, 'srv_local')).toBe(false);
    expect(isLocalOrgSubordinateToAncestorHead('deck_random_brain', 'deck_chair_brain', snapshot, 'srv_local')).toBe(false);
    expect(isLocalOrgSubordinateToAncestorHead('deck_a1_brain', 'deck_a1_brain', snapshot, 'srv_local')).toBe(false);
    expect(isLocalOrgSubordinateToAncestorHead('deck_a1_brain', 'deck_chair_brain', snapshot, 'srv_other')).toBe(false);

    // Cycle safety: A <-> B cycle terminates without infinite loop.
    const cyclic: OrgUnitTreeSnapshot = {
      ...snapshot,
      units: [
        makeUnit({ id: 'c1', name: 'C1', parentId: 'c2', headServerId: 'srv_local', headSessionKey: 'deck_c1_brain' }),
        makeUnit({ id: 'c2', name: 'C2', parentId: 'c1', headServerId: 'srv_local', headSessionKey: 'deck_c2_brain' }),
      ],
    };
    expect(isLocalOrgSubordinateToAncestorHead('deck_c1_brain', 'deck_c2_brain', cyclic, 'srv_local')).toBe(true);
    expect(isLocalOrgSubordinateToAncestorHead('deck_c1_brain', 'deck_nobody_brain', cyclic, 'srv_local')).toBe(false);

    // Combined bidirectional helper.
    expect(isLocalOrgHierarchyDirectPair('deck_chair_brain', 'deck_diva_brain', snapshot, 'srv_local')).toBe(true);
    expect(isLocalOrgHierarchyDirectPair('deck_a1_brain', 'deck_diva_brain', snapshot, 'srv_local')).toBe(true);
    expect(isLocalOrgHierarchyDirectPair('deck_a1_brain', 'deck_chair_brain', snapshot, 'srv_local')).toBe(true);
    expect(isLocalOrgHierarchyDirectPair('deck_b1_brain', 'deck_diva_brain', snapshot, 'srv_local')).toBe(false);

    const makeSess = (name: string, projectName: string, extra: Record<string, unknown> = {}) => ({
      name,
      projectName,
      role: 'brain' as const,
      agentType: 'claude-code-sdk' as const,
      projectDir: tmpRoot,
      state: 'idle' as const,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
      updatedAt: 1000,
      ...extra,
    });
    const chair = makeSess('deck_chair_brain', 'chair');
    const divA = makeSess('deck_diva_brain', 'diva');
    const a1 = makeSess('deck_a1_brain', 'a1');
    const b1 = makeSess('deck_b1_brain', 'b1');
    const unrelated = makeSess('deck_random_brain', 'random');
    const cloneSess = makeSess('deck_clone_brain', 'clone', { executionClone: { kind: 'execution_clone', ephemeral: true, creatorSessionName: 'deck_chair_brain' } });
    const all = [chair, divA, a1, b1, unrelated, cloneSess];

    const listSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue(all as any);
    const getSpy = vi.spyOn(sessionStore, 'getSession').mockImplementation((name) => (all as any).find((s: any) => s.name === name));
    const delivered: Array<{ target: string; message: string }> = [];
    try {
      replaceLocalOrgUnitsSnapshot(snapshot, { serverId: 'srv_local' });

      // hook-server resolveTarget allows upward reporting without --force.
      expect(resolveTarget('deck_a1_brain', 'deck_diva_brain', a1 as any, { allowOrgSubordinateDelegation: true }).ok).toBe(true);
      expect(resolveTarget('deck_a1_brain', 'deck_chair_brain', a1 as any, { allowOrgSubordinateDelegation: true }).ok).toBe(true);
      expect(resolveTarget('deck_b1_brain', 'deck_diva_brain', b1 as any, { allowOrgSubordinateDelegation: true }).ok).toBe(false);
      expect(resolveTarget('deck_random_brain', 'deck_chair_brain', unrelated as any, { allowOrgSubordinateDelegation: true }).ok).toBe(false);
      expect(resolveTarget('deck_a1_brain', 'deck_clone_brain', a1 as any, { allowOrgSubordinateDelegation: true }).ok).toBe(false);

      // send-tool dispatchSendMessage allows upward reporting without force=true, blocks unrelated/sibling/clone/cross-project /stop.
      const sendDeps = {
        boundServerId: 'srv_local',
        listSessions: () => all as any,
        dispatchMessage: async (target: { name: string }, message: string) => {
          delivered.push({ target: target.name, message });
          return 'sent' as const;
        },
        cancelSession: async () => true,
        isDispatchEnabled: () => true,
        exactTargetOnly: true,
      };
      const upToParent = await dispatchSendMessage(
        { sessionName: 'deck_a1_brain', projectName: 'a1', projectRoot: tmpRoot },
        { target: 'deck_diva_brain', message: 'Status report to Div A' },
        sendDeps as any,
      );
      expect(upToParent.status).toBe('accepted');
      const upToChair = await dispatchSendMessage(
        { sessionName: 'deck_a1_brain', projectName: 'a1', projectRoot: tmpRoot },
        { target: 'deck_chair_brain', message: 'Status report to Chairman' },
        sendDeps as any,
      );
      expect(upToChair.status).toBe('accepted');
      expect(delivered.map((d) => d.target)).toEqual(['deck_diva_brain', 'deck_chair_brain']);
      const blockedStop = await dispatchSendMessage(
        { sessionName: 'deck_a1_brain', projectName: 'a1', projectRoot: tmpRoot },
        { target: 'deck_chair_brain', message: '/stop' },
        sendDeps as any,
      );
      expect(blockedStop.status).toBe('error');
      const blockedSibling = await dispatchSendMessage(
        { sessionName: 'deck_b1_brain', projectName: 'b1', projectRoot: tmpRoot },
        { target: 'deck_diva_brain', message: 'Unauthorized sibling report' },
        sendDeps as any,
      );
      expect(blockedSibling.status).toBe('error');
      const blockedUnrelated = await dispatchSendMessage(
        { sessionName: 'deck_random_brain', projectName: 'random', projectRoot: tmpRoot },
        { target: 'deck_chair_brain', message: 'Unauthorized cross-project send' },
        sendDeps as any,
      );
      expect(blockedUnrelated.status).toBe('error');
      const blockedClone = await dispatchSendMessage(
        { sessionName: 'deck_a1_brain', projectName: 'a1', projectRoot: tmpRoot },
        { target: 'deck_clone_brain', message: 'Must not reach clone' },
        sendDeps as any,
      );
      expect(blockedClone.status).toBe('error');
      expect(delivered).toHaveLength(2);
    } finally {
      listSpy.mockRestore();
      getSpy.mockRestore();
      closeOrgUnitsLocalStoreForTests();
      if (prevHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevHome;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
