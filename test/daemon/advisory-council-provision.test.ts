import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADVISORY_COUNCIL_ACTION,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_WIRE_MSG,
  getAdvisorMetadataFromSession,
  getAdvisoryCouncilConfigFromSession,
  isAdvisoryAdvisorSubSession,
} from '../../shared/advisory-council.js';
import { isSubSessionPinned } from '../../shared/subsession-pin.js';
import { sessionIdentitySessionKey } from '../../shared/session-identity.js';
import {
  __resetAdvisoryCouncilProvisionStateForTests,
  applyAdvisoryCouncilConfig,
  executeAdvisoryCouncilManage,
  flushPendingAdvisoryCouncilSyncs,
  getAdvisoryCouncilConfig,
  handleAdvisoryCouncilWsApplyRequest,
  removeAdvisoryCouncilSlot,
} from '../../src/daemon/advisory-council-provision.js';
import {
  createSubSessionFromMcp,
  type CreateSubSessionFromMcpDeps,
} from '../../src/daemon/subsession-mcp-create.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeBrainSession(overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    name: 'deck_app_brain',
    projectName: 'app',
    role: 'brain',
    agentType: 'claude-code',
    requestedModel: 'opus',
    projectDir: '/tmp/app',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

/**
 * Deliberately separates `localStore` (read by getSession/listSessions, written ONLY by upsertSession)
 * from `remoteSynced` (written by send-only persistSession) to prove P0-1 cannot regress.
 */
function makeHarness(extraSessions: SessionRecord[] = []) {
  const localStore = new Map<string, SessionRecord>();
  const remoteSynced: Array<{ name: string; record: SessionRecord }> = [];
  const brain = makeBrainSession();
  localStore.set(brain.name, brain);
  for (const s of extraSessions) localStore.set(s.name, s);

  let nextId = 1;
  const sentFrames: Record<string, unknown>[] = [];
  const stopped: string[] = [];
  const rosterAdds: Array<{ host: string; target: string; alias: string }> = [];
  const identityStore = new Map<string, string>();
  const identityUpdates: Array<{ scopeKey: string; identity: string }> = [];
  let failCreateAtCall = -1;
  let createCalls = 0;
  let failIdentityWrite = false;
  let failStopFor = new Set<string>();
  let rosterResultOverride: { ok: boolean; message?: string } | null = null;

  const subDeps: CreateSubSessionFromMcpDeps = {
    getSession: (name) => localStore.get(name),
    listSessions: () => [...localStore.values()],
    upsertSession: (rec) => {
      localStore.set(rec.name, rec);
    },
    resolveServerId: async () => 'srv_1',
    startSubSession: async (sub) => {
      const rec: SessionRecord = {
        name: `deck_sub_${sub.id}`,
        projectName: 'app',
        role: 'worker',
        agentType: sub.type,
        requestedModel: sub.requestedModel ?? undefined,
        effort: sub.effort ?? undefined,
        label: sub.label ?? undefined,
        parentSession: sub.parentSession ?? 'deck_app_brain',
        projectDir: sub.cwd,
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: 1000 + nextId,
        updatedAt: 1000 + nextId,
      };
      nextId += 1;
      localStore.set(rec.name, rec);
    },
    stopSubSession: async (sessionName) => {
      if (failStopFor.has(sessionName)) {
        return { ok: false, failed: [{ sessionName, message: 'stop failed' }] };
      }
      stopped.push(sessionName);
      const rec = localStore.get(sessionName);
      if (rec) localStore.set(sessionName, { ...rec, state: 'stopped' });
      return { ok: true };
    },
    setPin: async ({ target, pinned }) => {
      const rec = localStore.get(target);
      if (rec) {
        const tc = (rec.transportConfig && typeof rec.transportConfig === 'object')
          ? { ...(rec.transportConfig as Record<string, unknown>) }
          : {};
        if (pinned) tc.pinned = true;
        else delete tc.pinned;
        localStore.set(target, { ...rec, transportConfig: tc });
      }
      return { ok: true, target, pinned, updatedAt: 50000 };
    },
    announce: async () => ({ ok: true, delivered: true }) as never,
    // Send-only remote sync: deliberately does NOT write to localStore!
    persistSession: (record, name) => {
      remoteSynced.push({ name, record });
    },
    putIdentity: async ({ scopeKey, content }) => {
      if (failIdentityWrite) throw new Error('identity disk write failed');
      identityStore.set(scopeKey, content);
      identityUpdates.push({ scopeKey, identity: content });
      return { ok: true };
    },
    removeIdentity: async () => true,
    getServerLink: () => ({
      send: (frame: Record<string, unknown>) => { sentFrames.push(frame); },
      trySend: (frame: Record<string, unknown>) => { sentFrames.push(frame); return true; },
      isConnected: () => true,
    }) as unknown as ReturnType<NonNullable<CreateSubSessionFromMcpDeps['getServerLink']>>,
  };

  let clock = 50000;
  const deps = {
    getSession: (name: string) => localStore.get(name),
    listSessions: () => [...localStore.values()],
    upsertSession: (record: SessionRecord) => { localStore.set(record.name, record); },
    // Send-only remote sync: deliberately does NOT write to localStore!
    persistSession: (record: SessionRecord, name: string) => { remoteSynced.push({ name, record }); },
    getIdentity: async (_scope: string, scopeKey: string) => {
      const content = identityStore.get(scopeKey);
      return content !== undefined ? { content } : null;
    },
    putIdentity: async ({ scopeKey, content }: { scopeKey: string; content: string }) => {
      if (failIdentityWrite) throw new Error('identity disk write failed');
      identityStore.set(scopeKey, content);
      identityUpdates.push({ scopeKey, identity: content });
      return { ok: true };
    },
    refreshSessionIdentity: async () => ({ ok: true }),
    createSubSession: async (input: Parameters<typeof createSubSessionFromMcp>[0]) => {
      createCalls += 1;
      if (failCreateAtCall > 0 && createCalls === failCreateAtCall) {
        return { ok: false as const, error: 'session_create_internal_error' as const, message: 'boom' };
      }
      return createSubSessionFromMcp(input, subDeps);
    },
    createSubSessionDeps: subDeps,
    stopSubSession: async (sessionName: string) => {
      if (failStopFor.has(sessionName)) {
        return { ok: false, message: 'stop refused' };
      }
      stopped.push(sessionName);
      const rec = localStore.get(sessionName);
      if (rec) localStore.set(sessionName, { ...rec, state: 'stopped' });
      return { ok: true };
    },
    addToQuickCollab: async (host: string, target: string, alias: string) => {
      rosterAdds.push({ host, target, alias });
      if (rosterResultOverride) return rosterResultOverride;
      return { ok: true };
    },
    listAvailableModels: async () => [
      { agentType: 'codex-sdk', providerFamily: 'openai', model: 'gpt-5' },
      { agentType: 'agy-sdk', providerFamily: 'google', model: 'gemini-pro' },
      { agentType: 'deepseek-harness', providerFamily: 'deepseek', model: 'deepseek-r1' },
    ],
    getServerLink: () => ({
      send: (frame: Record<string, unknown>) => { sentFrames.push(frame); },
      trySend: (frame: Record<string, unknown>) => { sentFrames.push(frame); return true; },
      isConnected: () => true,
    }) as unknown as ReturnType<NonNullable<CreateSubSessionFromMcpDeps['getServerLink']>>,
    resolveServerId: async () => 'srv_1',
    now: () => (clock += 1),
  };

  return {
    sessions: localStore,
    remoteSynced,
    sentFrames,
    stopped,
    rosterAdds,
    identityStore,
    identityUpdates,
    subDeps,
    deps,
    setFailCreateAt: (n: number) => { failCreateAtCall = n; createCalls = 0; },
    setFailIdentityWrite: (v: boolean) => { failIdentityWrite = v; },
    setFailStopFor: (names: string[]) => { failStopFor = new Set(names); },
    setRosterResult: (res: { ok: boolean; message?: string } | null) => { rosterResultOverride = res; },
  };
}

describe('daemon/advisory-council-provision', () => {
  beforeEach(() => {
    __resetAdvisoryCouncilProvisionStateForTests();
  });

  it('persists locally via upsertSession before send-only persistSession across apply -> get -> retry -> remove', async () => {
    const h = makeHarness();

    const first = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'general_3' }, h.deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.createdSlots).toEqual(['slot_1', 'slot_2', 'slot_3']);
    expect(first.rosterSynced).toBe(true);
    expect(h.remoteSynced.length).toBeGreaterThanOrEqual(4); // 3 advisors + brain config

    const got = getAdvisoryCouncilConfig('deck_app_brain', h.deps);
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.config?.slots).toHaveLength(3);

    const advisorRecords = [...h.sessions.values()].filter((s) => s.parentSession === 'deck_app_brain');
    expect(advisorRecords).toHaveLength(3);
    for (const adv of advisorRecords) {
      expect(isSubSessionPinned(adv)).toBe(true);
      expect(isAdvisoryAdvisorSubSession(adv)).toBe(true);
      expect(getAdvisorMetadataFromSession(adv)?.parentBrainSession).toBe('deck_app_brain');
    }
    expect(advisorRecords.map((a) => a.agentType)).toEqual(['codex-sdk', 'agy-sdk', 'deepseek-harness']);

    const storedConfig = getAdvisoryCouncilConfigFromSession(h.sessions.get('deck_app_brain'));
    expect(storedConfig?.templateId).toBe('general_3');
    expect(h.sentFrames.some((f) => f.type === ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC)).toBe(true);

    // Re-applying reuses all 3 advisors (and compensates roster idempotently).
    const second = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'general_3' }, h.deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.createdSlots).toEqual([]);
    expect(second.reusedSlots).toEqual(['slot_1', 'slot_2', 'slot_3']);
    expect(second.removedSlots).toEqual([]);
    expect(h.stopped).toEqual([]);
  });

  it('updates reused slot canonical identity key on template switch, guidance-only edit, and write-failure retry', async () => {
    const h = makeHarness();

    const solo = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'lightweight_1' }, h.deps);
    expect(solo.ok).toBe(true);
    if (!solo.ok) return;
    const slot1Name = solo.config!.slots[0]!.sessionName!;
    const canonicalKey = sessionIdentitySessionKey('srv_1', slot1Name);
    expect(h.identityStore.get(canonicalKey)).toContain('Risk Challenger (devils_advocate)');

    const triad = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'general_3' }, h.deps);
    expect(triad.ok).toBe(true);
    if (!triad.ok) return;
    expect(triad.reusedSlots).toEqual(['slot_1']);
    expect(triad.createdSlots).toEqual(['slot_2', 'slot_3']);

    // Resolver-canonical key (`srv_1:<sessionName>`) is updated, NOT bare session name.
    expect(h.identityStore.get(canonicalKey)).toContain('Architecture Advisor (architect)');
    expect(h.identityStore.has(slot1Name)).toBe(false);

    // roleGuidance-only change MUST trigger canonical identity update.
    const guidanceOnly = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [{ slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Architecture Advisor', stance: 'Guard boundaries', roleGuidance: 'Focus strictly on DB locks' }],
      },
      h.deps,
    );
    expect(guidanceOnly.ok).toBe(true);
    expect(h.identityStore.get(canonicalKey)).toContain('Focus strictly on DB locks');

    // Failed identity write MUST fail closed without advancing metadata, and heal on retry.
    h.setFailIdentityWrite(true);
    const failedWrite = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [{ slotId: 'slot_1', roleKey: 'security_lead', roleLabel: 'Security Lead', roleGuidance: 'Audit authz' }],
      },
      h.deps,
    );
    expect(failedWrite.ok).toBe(false);
    expect(getAdvisorMetadataFromSession(h.sessions.get(slot1Name))?.roleKey).toBe('architect');
    expect(h.identityStore.get(canonicalKey)).toContain('Focus strictly on DB locks');

    h.setFailIdentityWrite(false);
    const healed = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [{ slotId: 'slot_1', roleKey: 'security_lead', roleLabel: 'Security Lead', roleGuidance: 'Audit authz' }],
      },
      h.deps,
    );
    expect(healed.ok).toBe(true);
    expect(getAdvisorMetadataFromSession(h.sessions.get(slot1Name))?.roleKey).toBe('security_lead');
    expect(h.identityStore.get(canonicalKey)).toContain('Audit authz');
  });

  it('handles full-5 replacement, >=30 ordinary sub-sessions, and rejects a 6th advisor', async () => {
    const ordinarySubs: SessionRecord[] = Array.from({ length: 30 }, (_, i) => ({
      name: `deck_sub_ord_${i + 1}`,
      projectName: 'app',
      role: 'worker',
      agentType: 'claude-code',
      parentSession: 'deck_app_brain',
      projectDir: '/tmp/app',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 100 + i,
      updatedAt: 100 + i,
    }));
    const h = makeHarness(ordinarySubs);

    const exec5 = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'executive_5' }, h.deps);
    expect(exec5.ok).toBe(true);
    if (!exec5.ok) return;
    expect(exec5.createdSlots).toHaveLength(5);

    const sixth = await createSubSessionFromMcp(
      {
        callerName: 'deck_app_brain',
        agentType: 'codex-sdk',
        label: 'Sixth Advisor',
        pin: true,
        advisorMetadata: {
          slotId: 'slot_6',
          roleKey: 'extra',
          roleLabel: 'Sixth Advisor',
          parentBrainSession: 'deck_app_brain',
        },
      },
      h.subDeps,
    );
    expect(sixth.ok).toBe(false);

    // Replace all 5 with 5 completely new slotIds — stops dropped slots FIRST so cap=5 never collides.
    const replaced = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: Array.from({ length: 5 }, (_, i) => ({
          slotId: `new_${i + 1}`,
          roleKey: `role_${i + 1}`,
          roleLabel: `New Advisor ${i + 1}`,
        })),
      },
      h.deps,
    );
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.removedSlots).toHaveLength(5);
    expect(replaced.createdSlots).toHaveLength(5);

    const overSlots = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: Array.from({ length: 6 }, (_, i) => ({
          slotId: `s_${i + 1}`,
          roleKey: `r_${i + 1}`,
          roleLabel: `Role ${i + 1}`,
        })),
      },
      h.deps,
    );
    expect(overSlots.ok).toBe(false);
    if (!overSlots.ok) expect(overSlots.error).toBe(ADVISORY_COUNCIL_ERRORS.LIMIT_EXCEEDED);
  });

  it('serializes concurrent applies, rolls back mid-flight failures, and does not inherit foreign model', async () => {
    const h = makeHarness();

    const [a, b] = await Promise.all([
      applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'general_3' }, h.deps),
      applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'general_3' }, h.deps),
    ]);
    expect(a.ok && b.ok).toBe(true);
    const liveAdvisors = [...h.sessions.values()].filter((s) => s.parentSession === 'deck_app_brain' && s.state !== 'stopped');
    expect(liveAdvisors).toHaveLength(3);

    // Explicit agentType not in availableModels must NOT inherit another vendor's model.
    const customModel = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [{ slotId: 'c1', roleKey: 'custom', roleLabel: 'Custom Advisor', agentType: 'qwen' }],
      },
      h.deps,
    );
    expect(customModel.ok).toBe(true);
    if (!customModel.ok) return;
    expect(customModel.config?.slots[0]?.agentType).toBe('qwen');
    expect(customModel.config?.slots[0]?.model).toBeUndefined();

    // Non-empty full-5 replacement failing on 2nd create converges config to 0 live advisors (never points to stopped sessions).
    const hReplace = makeHarness();
    const initial5 = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'executive_5' }, hReplace.deps);
    expect(initial5.ok).toBe(true);
    hReplace.setFailCreateAt(2);
    const failedReplace = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: Array.from({ length: 5 }, (_, i) => ({
          slotId: `rep_${i + 1}`,
          roleKey: `rk_${i + 1}`,
          roleLabel: `Rep ${i + 1}`,
          agentType: 'claude-code',
        })),
      },
      hReplace.deps,
    );
    expect(failedReplace.ok).toBe(false);
    const afterFailedReplace = getAdvisoryCouncilConfig('deck_app_brain', hReplace.deps);
    expect(afterFailedReplace.ok).toBe(true);
    if (afterFailedReplace.ok) expect(afterFailedReplace.config?.slots).toEqual([]);
    expect([...hReplace.sessions.values()].filter((s) => s.parentSession === 'deck_app_brain' && s.state !== 'stopped')).toHaveLength(0);

    // Retry after failed non-empty replacement succeeds cleanly.
    hReplace.setFailCreateAt(-1);
    const recovered = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'ops_infra_2' }, hReplace.deps);
    expect(recovered.ok).toBe(true);
    if (recovered.ok) expect(recovered.config?.slots).toHaveLength(2);
  });

  it('never syncs advisors into quick_collab_agents and converges config on partial stop failure', async () => {
    const h = makeHarness();
    h.setRosterResult({ ok: false, message: 'roster offline' });

    const first = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'ops_infra_2' }, h.deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // Advisors stay strictly isolated from quick_collab_agents so apply never calls addToQuickCollab.
    expect(h.rosterAdds).toHaveLength(0);
    expect(first.rosterSynced).toBe(true);
    expect(first.rosterErrors).toBeUndefined();

    // Retry reuses both slots cleanly and still never writes into quick_collab_agents.
    h.setRosterResult({ ok: true });
    const retried = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'ops_infra_2' }, h.deps);
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.reusedSlots).toEqual(['slot_1', 'slot_2']);
    expect(h.rosterAdds).toHaveLength(0);
    expect(retried.rosterSynced).toBe(true);

    // Stop failure on slot_2 while slot_1 succeeds converges Brain config to only surviving slot_2.
    const slot2Session = retried.config!.slots.find((s) => s.slotId === 'slot_2')!.sessionName!;
    h.setFailStopFor([slot2Session]);
    const partialStop = await applyAdvisoryCouncilConfig('deck_app_brain', { slots: [] }, h.deps);
    expect(partialStop.ok).toBe(false);
    const afterPartialStop = getAdvisoryCouncilConfig('deck_app_brain', h.deps);
    expect(afterPartialStop.ok).toBe(true);
    if (afterPartialStop.ok) {
      expect(afterPartialStop.config?.slots.map((s) => s.slotId)).toEqual(['slot_2']);
    }

    // Once stop succeeds, remove works cleanly.
    h.setFailStopFor([]);
    const okRemove = await removeAdvisoryCouncilSlot('deck_app_brain', 'slot_2', h.deps);
    expect(okRemove.ok).toBe(true);
    if (!okRemove.ok) return;
    expect(okRemove.removedSlots).toEqual(['slot_2']);
    expect(okRemove.config?.slots).toEqual([]);
  });

  it('forbids sub-sessions, emits single APPLY_RESULT (no duplicate CONFIG_SYNC), and replays pending syncs on reconnect', async () => {
    const worker: SessionRecord = {
      name: 'deck_sub_worker_1',
      projectName: 'app',
      role: 'worker',
      agentType: 'claude-code',
      parentSession: 'deck_app_brain',
      projectDir: '/tmp/app',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 500,
      updatedAt: 500,
    };
    const h = makeHarness([worker]);

    const denied = await executeAdvisoryCouncilManage(
      'deck_sub_worker_1',
      { action: ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE, templateId: 'lightweight_1' },
      h.deps,
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toBe(ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN);

    const wsFrames: Record<string, unknown>[] = [];
    const sendSpy = vi.fn((f: Record<string, unknown>) => { wsFrames.push(f); return true; });
    await handleAdvisoryCouncilWsApplyRequest(
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST,
        requestId: 'acr_test_1',
        sessionName: 'deck_app_brain',
        action: 'apply',
        templateId: 'lightweight_1',
      },
      {
        ...h.deps,
        getServerLink: () => ({ send: sendSpy, trySend: sendSpy, isConnected: () => true }) as unknown as ReturnType<NonNullable<CreateSubSessionFromMcpDeps['getServerLink']>>,
      },
    );
    expect(wsFrames).toHaveLength(1);
    expect(wsFrames[0]).toEqual(
      expect.objectContaining({
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
        requestId: 'acr_test_1',
        sessionName: 'deck_app_brain',
        result: expect.objectContaining({ ok: true, rosterSynced: true }),
      }),
    );

    // Partial stop failure on custom slots with roleGuidance + effort:
    // WS APPLY_RESULT carries ok:false WITH converged config preserving roleGuidance & effort,
    // and subsequent remove_slot keeps survivor's custom roleGuidance in its canonical identity.
    const hCustom = makeHarness();
    const customInit = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [
          { slotId: 'c1', roleKey: 'db', roleLabel: 'DB Advisor', roleGuidance: 'Guard PG lock order', effort: 'high' },
          { slotId: 'c2', roleKey: 'sec', roleLabel: 'Sec Advisor', roleGuidance: 'Check tenant ACL', effort: 'medium' },
        ],
      },
      hCustom.deps,
    );
    expect(customInit.ok).toBe(true);
    if (!customInit.ok) return;
    const c2Session = customInit.config!.slots.find((s) => s.slotId === 'c2')!.sessionName!;
    hCustom.setFailStopFor([c2Session]);
    const wsOut: Record<string, unknown>[] = [];
    const wsSend = (f: Record<string, unknown>) => { wsOut.push(f); return true; };
    await handleAdvisoryCouncilWsApplyRequest(
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST,
        requestId: 'acr_partial_1',
        sessionName: 'deck_app_brain',
        action: 'apply',
        slots: [],
      },
      {
        ...hCustom.deps,
        getServerLink: () => ({ send: wsSend, trySend: wsSend, isConnected: () => true }) as unknown as ReturnType<NonNullable<CreateSubSessionFromMcpDeps['getServerLink']>>,
      },
    );
    expect(wsOut).toHaveLength(1);
    const partialResult = wsOut[0]?.result as { ok: boolean; config?: { slots: Array<{ slotId: string; roleGuidance?: string; effort?: string }> } };
    expect(partialResult.ok).toBe(false);
    expect(partialResult.config?.slots).toEqual([
      expect.objectContaining({ slotId: 'c2', roleGuidance: 'Check tenant ACL', effort: 'medium' }),
    ]);

    // Adding/removing another slot preserves c2's custom roleGuidance & effort in canonical identity.
    hCustom.setFailStopFor([]);
    const addC3 = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [
          ...partialResult.config!.slots,
          { slotId: 'c3', roleKey: 'ops', roleLabel: 'Ops Advisor', roleGuidance: 'Verify rollback' },
        ],
      },
      hCustom.deps,
    );
    expect(addC3.ok).toBe(true);
    const removeC3 = await removeAdvisoryCouncilSlot('deck_app_brain', 'c3', hCustom.deps);
    expect(removeC3.ok).toBe(true);
    expect(hCustom.identityStore.get(sessionIdentitySessionKey('srv_1', c2Session))).toContain('Check tenant ACL');
    expect(getAdvisoryCouncilConfigFromSession(hCustom.sessions.get('deck_app_brain'))?.slots[0]).toEqual(
      expect.objectContaining({ slotId: 'c2', roleGuidance: 'Check tenant ACL', effort: 'medium' }),
    );

    // Offline local apply queues pending sync; reconnect replays it cleanly.
    const offlineApply = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1' },
      { ...h.deps, getServerLink: () => null },
    );
    expect(offlineApply.ok).toBe(true);
    const replayFrames: Record<string, unknown>[] = [];
    const replayed = flushPendingAdvisoryCouncilSyncs({
      send: (f) => { replayFrames.push(f as Record<string, unknown>); },
      trySend: (f) => { replayFrames.push(f as Record<string, unknown>); return true; },
      isConnected: () => true,
    });
    expect(replayed).toBe(1);
    expect(replayFrames[0]?.type).toBe(ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC);
  });

  it('persists, validates, forwards, and preserves defaultVisibility and timeoutSec across updates and remove_slot', async () => {
    const h = makeHarness();

    // Rejects invalid visibility or out-of-range timeoutSec cleanly.
    const badVis = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1', defaultVisibility: 'loud' as 'public' },
      h.deps,
    );
    expect(badVis.ok).toBe(false);
    if (!badVis.ok) expect(badVis.error).toBe(ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST);

    const badTimeout = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1', timeoutSec: 999 },
      h.deps,
    );
    expect(badTimeout.ok).toBe(false);
    if (!badTimeout.ok) expect(badTimeout.error).toBe(ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST);

    // WS APPLY_REQUEST forwards defaultVisibility & timeoutSec and returns persisted values.
    const wsOut: Record<string, unknown>[] = [];
    const wsSend = (f: Record<string, unknown>) => { wsOut.push(f); return true; };
    await handleAdvisoryCouncilWsApplyRequest(
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST,
        requestId: 'acr_adv_1',
        sessionName: 'deck_app_brain',
        action: 'apply',
        templateId: 'ops_infra_2',
        defaultVisibility: 'public',
        timeoutSec: 240,
      },
      {
        ...h.deps,
        getServerLink: () => ({ send: wsSend, trySend: wsSend, isConnected: () => true }) as unknown as ReturnType<NonNullable<CreateSubSessionFromMcpDeps['getServerLink']>>,
      },
    );
    expect(wsOut).toHaveLength(1);
    const applyResult = wsOut[0]?.result as { ok: boolean; config?: { defaultVisibility?: string; timeoutSec?: number } };
    expect(applyResult.ok).toBe(true);
    expect(applyResult.config?.defaultVisibility).toBe('public');
    expect(applyResult.config?.timeoutSec).toBe(240);

    // remove_slot preserves persisted defaultVisibility & timeoutSec.
    const removed = await removeAdvisoryCouncilSlot('deck_app_brain', 'slot_2', h.deps);
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      expect(removed.config?.defaultVisibility).toBe('public');
      expect(removed.config?.timeoutSec).toBe(240);
    }

    // Advanced-only update preserves existing templateId and slots.
    const updatedOnlyAdv = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { defaultVisibility: 'blind', timeoutSec: 120 },
      h.deps,
    );
    expect(updatedOnlyAdv.ok).toBe(true);
    if (updatedOnlyAdv.ok) {
      expect(updatedOnlyAdv.config?.slots).toHaveLength(1);
      expect(updatedOnlyAdv.config?.defaultVisibility).toBe('blind');
      expect(updatedOnlyAdv.config?.timeoutSec).toBe(120);
    }

    // GET returns persisted values.
    const got = getAdvisoryCouncilConfig('deck_app_brain', h.deps);
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.config?.defaultVisibility).toBe('blind');
      expect(got.config?.timeoutSec).toBe(120);
    }
  });

  it('forwards driftWatchdogMode through executeAdvisoryCouncilManage, rejects invalid values, and preserves mode on partial updates', async () => {
    const h = makeHarness();

    // Explicit driftWatchdogMode='on' persisted via apply_template.
    const applied = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: 'apply_template', templateId: 'lightweight_1', driftWatchdogMode: 'on' },
      h.deps,
    );
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.config?.driftWatchdogMode).toBe('on');
      expect(applied.config?.effectiveDriftWatchdog).toEqual({ enabled: true, source: 'explicit_on' });
    }

    // Invalid driftWatchdogMode rejected cleanly.
    const bad = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: 'apply_template', templateId: 'lightweight_1', driftWatchdogMode: 'bogus' as 'on' },
      h.deps,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe(ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST);

    // Partial update via provision_custom omitting driftWatchdogMode preserves 'on'.
    const customPreserved = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: 'provision_custom', slots: [{ slotId: 's1', roleKey: 'risk', roleLabel: 'Risk' }] },
      h.deps,
    );
    expect(customPreserved.ok).toBe(true);
    if (customPreserved.ok) {
      expect(customPreserved.config?.driftWatchdogMode).toBe('on');
    }

    // Explicit override to 'off' via provision_custom persists and GET reflects it.
    const customOff = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: 'provision_custom', slots: [{ slotId: 's1', roleKey: 'risk', roleLabel: 'Risk' }], driftWatchdogMode: 'off' },
      h.deps,
    );
    expect(customOff.ok).toBe(true);
    if (customOff.ok) {
      expect(customOff.config?.driftWatchdogMode).toBe('off');
      expect(customOff.config?.effectiveDriftWatchdog).toEqual({ enabled: false, source: 'explicit_off' });
    }

    const got = await executeAdvisoryCouncilManage('deck_app_brain', { action: 'get' }, h.deps);
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.config?.driftWatchdogMode).toBe('off');
    }
  });

  it('defaultListAvailableModels keeps every valid model per logged-in SDK so single-account setups pick distinct models', async () => {
    const h = makeHarness();
    h.sessions.set('deck_app_brain', makeBrainSession({
      agentType: 'agy-sdk',
      requestedModel: 'gemini-pro',
    }));
    const probeModule = await import('../../src/daemon/sdk-execution-pool-probe.js');
    const spy = vi.spyOn(probeModule, 'probeExecutionPoolSdks').mockResolvedValue({
      currentBrain: { agentType: 'agy-sdk', model: 'gemini-pro' },
      sdks: [
        {
          provider: 'agy-sdk',
          providerFamily: 'google',
          loggedIn: true,
          models: ['gemini-pro', 'claude-sonnet', 'gemini-flash'],
        },
      ],
    } as never);
    try {
      const depsWithoutListOverride = { ...h.deps };
      delete depsWithoutListOverride.listAvailableModels;
      const res = await applyAdvisoryCouncilConfig(
        'deck_app_brain',
        { templateId: 'lightweight_1' },
        depsWithoutListOverride,
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const advisor = [...h.sessions.values()].find((s) => s.parentSession === 'deck_app_brain');
      expect(advisor?.agentType).toBe('agy-sdk');
      expect(advisor?.requestedModel).toBe('claude-sonnet');
    } finally {
      spy.mockRestore();
    }
  });

  it('excludes opencode-sdk from auto-selection, allows explicit opencode-sdk, and falls back to next candidate on create failure', async () => {
    const h = makeHarness();
    h.sessions.set('deck_app_brain', makeBrainSession({
      agentType: 'agy-sdk',
      requestedModel: 'gemini-pro',
    }));
    const probeModule = await import('../../src/daemon/sdk-execution-pool-probe.js');
    const spy = vi.spyOn(probeModule, 'probeExecutionPoolSdks').mockResolvedValue({
      currentBrain: { agentType: 'agy-sdk', model: 'gemini-pro' },
      sdks: [
        { provider: 'opencode-sdk', providerFamily: 'opencode', loggedIn: true, models: ['opencode/big-pickle'] },
        { provider: 'codex-sdk', providerFamily: 'openai', loggedIn: true, models: ['gpt-broken'] },
        { provider: 'claude-code-sdk', providerFamily: 'anthropic', loggedIn: true, models: ['claude-ok'] },
      ],
    } as never);
    try {
      const depsNoOverride = { ...h.deps };
      delete depsNoOverride.listAvailableModels;
      const tried: string[] = [];
      const baseCreate = depsNoOverride.createSubSession!;
      depsNoOverride.createSubSession = async (input, createDeps) => {
        tried.push(`${input.agentType}:${input.model ?? ''}`);
        if (input.agentType === 'codex-sdk') {
          return { ok: false, error: 'provider_unavailable', message: 'codex down' };
        }
        return baseCreate(input, createDeps);
      };

      const autoRes = await applyAdvisoryCouncilConfig('deck_app_brain', { templateId: 'lightweight_1' }, depsNoOverride);
      expect(autoRes.ok).toBe(true);
      if (!autoRes.ok) return;
      // opencode-sdk must NEVER be auto-picked; codex failure falls back cleanly to claude-code-sdk.
      expect(tried.some((t) => t.startsWith('opencode-sdk:'))).toBe(false);
      expect(tried).toEqual(['codex-sdk:gpt-broken', 'claude-code-sdk:claude-ok']);
      expect(autoRes.config?.slots[0]?.agentType).toBe('claude-code-sdk');
      expect(autoRes.config?.slots[0]?.model).toBe('claude-ok');

      // Explicit slot.agentType = 'opencode-sdk' MUST still be honored when requested by the user.
      const explicitRes = await applyAdvisoryCouncilConfig(
        'deck_app_brain',
        {
          slots: [{ slotId: 'slot_oc', roleKey: 'custom', roleLabel: 'OC Slot', agentType: 'opencode-sdk', model: 'opencode/big-pickle' }],
        },
        depsNoOverride,
      );
      expect(explicitRes.ok).toBe(true);
      if (!explicitRes.ok) return;
      expect(explicitRes.config?.slots[0]?.agentType).toBe('opencode-sdk');
      expect(explicitRes.config?.slots[0]?.model).toBe('opencode/big-pickle');
    } finally {
      spy.mockRestore();
    }
  });

  it('never falls back to opencode-sdk when Brain itself is opencode-sdk and aborts before stopping live seats', async () => {
    const h = makeHarness();
    h.sessions.set('deck_app_brain', makeBrainSession({
      agentType: 'opencode-sdk',
      requestedModel: 'opencode/big-pickle',
    }));

    // First seed one live explicit advisor slot so we can prove pre-stop abort preserves it.
    const seeded = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: [{ slotId: 'live_1', roleKey: 'architect', roleLabel: 'Live Adv', agentType: 'claude-code-sdk', model: 'claude-ok' }] },
      {
        ...h.deps,
        listAvailableModels: async () => [],
      },
    );
    expect(seeded.ok).toBe(true);
    h.stopped.length = 0;

    // Case A: Brain is opencode-sdk and availableModels has NO eligible models (empty or only opencode-sdk).
    // Must abort BEFORE stopping live_1 and never spawn opencode-sdk.
    const triedA: string[] = [];
    const noEligibleRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2' },
      {
        ...h.deps,
        listAvailableModels: async () => [
          { agentType: 'opencode-sdk', providerFamily: 'opencode', model: 'opencode/big-pickle' },
        ],
        createSubSession: async (input, createDeps) => {
          triedA.push(`${input.agentType}:${input.model ?? ''}`);
          return h.deps.createSubSession(input, createDeps);
        },
      },
    );
    expect(noEligibleRes.ok).toBe(false);
    if (!noEligibleRes.ok) expect(noEligibleRes.error).toBe(ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST);
    expect(h.stopped).toEqual([]);
    expect(triedA).toEqual([]);
    expect(getAdvisoryCouncilConfig('deck_app_brain', h.deps)).toMatchObject({
      ok: true,
      config: { slots: [expect.objectContaining({ slotId: 'live_1' })] },
    });

    // Case B: Brain is opencode-sdk and only eligible model (codex-sdk) fails to spawn -> must NOT fall back to opencode-sdk.
    const triedB: string[] = [];
    const brokenOnlyRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1' },
      {
        ...h.deps,
        listAvailableModels: async () => [
          { agentType: 'opencode-sdk', providerFamily: 'opencode', model: 'opencode/big-pickle' },
          { agentType: 'codex-sdk', providerFamily: 'openai', model: 'gpt-broken' },
        ],
        createSubSession: async (input) => {
          triedB.push(`${input.agentType}:${input.model ?? ''}`);
          return { ok: false, error: 'provider_unavailable', message: 'codex down' };
        },
      },
    );
    expect(brokenOnlyRes.ok).toBe(false);
    expect(triedB).toEqual(['codex-sdk:gpt-broken']);
    expect(triedB.some((t) => t.startsWith('opencode-sdk:'))).toBe(false);

    // Case C: Explicit slot.agentType='opencode-sdk' STILL works when explicitly requested.
    const explicitOc = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: [{ slotId: 'explicit_oc', roleKey: 'custom', roleLabel: 'Explicit OC', agentType: 'opencode-sdk', model: 'opencode/big-pickle' }] },
      {
        ...h.deps,
        listAvailableModels: async () => [],
      },
    );
    expect(explicitOc.ok).toBe(true);
    if (explicitOc.ok) {
      expect(explicitOc.config?.slots[0]?.agentType).toBe('opencode-sdk');
      expect(explicitOc.config?.slots[0]?.model).toBe('opencode/big-pickle');
    }
  });
});
