import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADVISORY_COUNCIL_ACTION,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_WIRE_MSG,
  getAdvisorMetadataFromSession,
  getAdvisoryCouncilConfigFromSession,
  isAdvisoryAdvisorSubSession,
  normalizeAdvisorMetadata,
  normalizeAdvisoryCouncilConfig,
} from '../../shared/advisory-council.js';
import { isSubSessionPinned } from '../../shared/subsession-pin.js';
import { sessionIdentitySessionKey } from '../../shared/session-identity.js';
import {
  __resetAdvisoryCouncilProvisionStateForTests,
  adoptSubSessionIntoCouncil,
  applyAdvisoryCouncilConfig,
  detachAdvisoryCouncilSlot,
  executeAdvisoryCouncilManage,
  handleAdvisoryCouncilWsApplyRequest,
  listAdoptableSubSessions,
  removeAdvisoryCouncilSlot,
  type AdvisoryCouncilProvisionDeps,
} from '../../src/daemon/advisory-council-provision.js';
import {
  mapAdvisoryCouncilErrorReason,
  normalizeAdvisoryCouncilMcpInput,
} from '../../src/daemon/advisory-council-mcp.js';
import { resetPendingSubSessionPinSyncsForTests } from '../../src/daemon/subsession-pin.js';
import * as localIdentityStore from '../../src/daemon/session-identity-local-store.js';
import { isDefaultSecondarySession, poolOfSession } from '../../src/daemon/task-pairs/pool.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeBrain(overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    name: 'deck_app_brain',
    projectName: 'app',
    role: 'brain',
    agentType: 'claude-code-sdk',
    requestedModel: 'opus',
    projectDir: '/tmp/app',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1000,
    updatedAt: 1000,
    transportConfig: {
      supervision: {
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: {
            configs: [{
              capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet',
              agentType: 'claude-code-sdk',
              runtimeType: 'transport',
              providerFamily: 'anthropic',
              model: 'sonnet',
              role: 'executor',
            }],
            controls: { leaseMs: 1_800_000, maxSpawned: 2, changeBudget: 200, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 },
          },
          economyTaskPool: {
            configs: [],
            controls: { leaseMs: 900_000, maxSpawned: 2, changeBudget: 40, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 },
          },
        },
      },
    },
    ...overrides,
  };
}

function makeSub(name: string, overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    name,
    projectName: 'app',
    role: 'worker',
    parentSession: 'deck_app_brain',
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    requestedModel: 'sonnet',
    label: `Worker ${name}`,
    projectDir: '/tmp/app',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeHarness(extraSessions: SessionRecord[] = [], openPairsBySession: Record<string, Array<{ taskId: string; title?: string; status: string }>> = {}) {
  const localStore = new Map<string, SessionRecord>();
  const remoteSynced: Array<{ name: string; record: SessionRecord }> = [];
  const brain = makeBrain();
  localStore.set(brain.name, brain);
  for (const s of extraSessions) localStore.set(s.name, s);

  const sentFrames: Record<string, unknown>[] = [];
  const identities = new Map<string, string>();
  const stopped: string[] = [];
  let nowTick = 5000;

  const deps: AdvisoryCouncilProvisionDeps = {
    getSession: (name) => localStore.get(name),
    listSessions: () => [...localStore.values()],
    upsertSession: (rec) => {
      localStore.set(rec.name, rec);
    },
    persistSession: (rec, name) => {
      remoteSynced.push({ name, record: rec });
    },
    getIdentity: async (_scope, scopeKey) => {
      const content = identities.get(scopeKey);
      return content !== undefined ? { content } : null;
    },
    putIdentity: async ({ scopeKey, content }) => {
      identities.set(scopeKey, content);
    },
    refreshSessionIdentity: async () => ({ ok: true }),
    stopSubSession: async (sessionName) => {
      stopped.push(sessionName);
      const rec = localStore.get(sessionName);
      if (rec) localStore.set(sessionName, { ...rec, state: 'stopped' });
      return { ok: true };
    },
    resolveServerId: async () => 'srv_1',
    getOpenPairs: (sessionName) => openPairsBySession[sessionName] ?? [],
    getServerLink: () => ({
      send: (frame: unknown) => {
        sentFrames.push(frame as Record<string, unknown>);
      },
      trySend: (frame: unknown) => {
        sentFrames.push(frame as Record<string, unknown>);
        return true;
      },
      isConnected: () => true,
    }) as never,
    now: () => {
      nowTick += 10;
      return nowTick;
    },
  };

  return { deps, localStore, remoteSynced, sentFrames, identities, stopped };
}

describe('daemon/advisory-council-adopt', () => {
  beforeEach(() => {
    __resetAdvisoryCouncilProvisionStateForTests();
    resetPendingSubSessionPinSyncsForTests();
  });

  it('lists only live non-advisor own sub-sessions with idle sorted before inOpenPair', () => {
    const idleSub = makeSub('deck_sub_idle', { label: 'Alpha Idle' });
    const busySub = makeSub('deck_sub_busy', { label: 'AAA Busy' });
    const stoppedSub = makeSub('deck_sub_stopped', { state: 'stopped' });
    const otherBrainSub = makeSub('deck_sub_other', { parentSession: 'deck_other_brain' });
    const otherMain = makeBrain({ name: 'deck_other_brain', projectName: 'other' });
    const existingAdvisor = makeSub('deck_sub_adv', {
      transportConfig: {
        pinned: true,
        advisor: { slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Architect', parentBrainSession: 'deck_app_brain' },
      },
    });

    const h = makeHarness(
      [idleSub, busySub, stoppedSub, otherBrainSub, otherMain, existingAdvisor],
      { deck_sub_busy: [{ taskId: 'tsk_1', title: 'Active Fix', status: 'working' }] },
    );

    const res = listAdoptableSubSessions('deck_app_brain', h.deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.adoptableSubSessions?.map((s) => s.sessionName)).toEqual(['deck_sub_idle', 'deck_sub_busy']);
    expect(res.adoptableSubSessions?.[0]?.inOpenPair).toBe(false);
    expect(res.adoptableSubSessions?.[1]?.inOpenPair).toBe(true);
    expect(res.adoptableSubSessions?.[1]?.openPairTitle).toBe('Active Fix');
  });

  it('adopts idle sub-session, auto-pins away from Task Pair/pool dispatch, preserves custom identity, and detaches back without stopping', async () => {
    const sub = makeSub('deck_sub_worker1', { label: 'Scout' });
    const h = makeHarness([sub]);
    const scopeKey = sessionIdentitySessionKey('srv_1', sub.name);
    h.identities.set(scopeKey, '# Custom User Identity\nKeep me intact.');

    // Before adopt: eligible for Task Pair pool & default secondary dispatch.
    expect(poolOfSession('deck_app_brain', sub.name, { getSession: (n) => h.localStore.get(n) })).toBe('primary');
    expect(isDefaultSecondarySession(h.localStore.get('deck_app_brain')!, h.localStore.get(sub.name)!)).toBe(true);

    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: sub.name },
      h.deps,
    );
    expect(adoptRes.ok).toBe(true);
    if (!adoptRes.ok) return;

    const adoptedRec = h.localStore.get(sub.name)!;
    expect(isSubSessionPinned(adoptedRec)).toBe(true);
    expect(isAdvisoryAdvisorSubSession(adoptedRec)).toBe(true);
    expect(getAdvisorMetadataFromSession(adoptedRec)?.adopted).toBe(true);
    expect(adoptedRec.state).toBe('idle');
    // Preserved existing non-empty session identity!
    expect(h.identities.get(scopeKey)).toBe('# Custom User Identity\nKeep me intact.');
    // Immediately excluded from Task Pair / execution-pool dispatch!
    expect(poolOfSession('deck_app_brain', sub.name, { getSession: (n) => h.localStore.get(n) })).toBeUndefined();
    expect(isDefaultSecondarySession(h.localStore.get('deck_app_brain')!, adoptedRec)).toBe(false);
    // Emitted pin sync + config sync.
    expect(h.sentFrames.some((f) => f.type === 'subsession.pin_sync' && f.pinned === true)).toBe(true);
    expect(h.sentFrames.some((f) => f.type === ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC)).toBe(true);

    const slotId = adoptRes.config!.slots[0]!.slotId;
    expect(adoptRes.config!.slots[0]?.adopted).toBe(true);

    // Detach back to ordinary sub-session without stopping it.
    const detachRes = await detachAdvisoryCouncilSlot(
      'deck_app_brain',
      { slotId },
      h.deps,
    );
    expect(detachRes.ok).toBe(true);
    if (!detachRes.ok) return;
    expect(detachRes.config!.slots).toHaveLength(0);
    expect(detachRes.config!.templateId).toBeNull();
    expect(h.stopped).toEqual([]);

    const detachedRec = h.localStore.get(sub.name)!;
    expect(detachedRec.state).toBe('idle');
    expect(isSubSessionPinned(detachedRec)).toBe(false);
    expect(getAdvisorMetadataFromSession(detachedRec)).toBeNull();
    // Immediately re-eligible for Task Pair / execution-pool dispatch!
    expect(poolOfSession('deck_app_brain', sub.name, { getSession: (n) => h.localStore.get(n) })).toBe('primary');
    expect(isDefaultSecondarySession(h.localStore.get('deck_app_brain')!, detachedRec)).toBe(true);
    expect(h.sentFrames.some((f) => f.type === 'subsession.pin_sync' && f.pinned === false)).toBe(true);
  });

  it('populates default advisor identity when existing session identity is empty', async () => {
    const sub = makeSub('deck_sub_empty_id', { label: 'Fresh Sub' });
    const h = makeHarness([sub]);

    const res = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: sub.name }, h.deps);
    expect(res.ok).toBe(true);
    const scopeKey = sessionIdentitySessionKey('srv_1', sub.name);
    expect(h.identities.get(scopeKey)).toContain('# Advisory Council Member: Fresh Sub');
  });

  it('hard-rejects inOpenPair sub-sessions and allows sub-sessions with only terminal pairs', async () => {
    const busy = makeSub('deck_sub_busy');
    const done = makeSub('deck_sub_done');
    const h = makeHarness(
      [busy, done],
      {
        deck_sub_busy: [{ taskId: 'tsk_active', title: 'Ship Feature', status: 'in_audit' }],
        deck_sub_done: [{ taskId: 'tsk_old', title: 'Finished Task', status: 'done' }],
      },
    );

    const busyRes = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: busy.name }, h.deps);
    expect(busyRes.ok).toBe(false);
    if (!busyRes.ok) expect(busyRes.error).toBe(ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR);

    const doneRes = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: done.name }, h.deps);
    expect(doneRes.ok).toBe(true);
  });

  it('rejects duplicate adopt, cross-main sub-session, main session target, and enforces cap=5 under concurrency', async () => {
    const existingAdvisors = Array.from({ length: 4 }, (_, i) =>
      makeSub(`deck_sub_adv_${i + 1}`, {
        transportConfig: {
          pinned: true,
          advisor: {
            slotId: `slot_${i + 1}`,
            roleKey: `advisor_${i + 1}`,
            roleLabel: `Advisor ${i + 1}`,
            parentBrainSession: 'deck_app_brain',
          },
        },
      }),
    );
    const candA = makeSub('deck_sub_cand_a');
    const candB = makeSub('deck_sub_cand_b');
    const otherSub = makeSub('deck_sub_foreign', { parentSession: 'deck_other_brain' });
    const otherMain = makeBrain({ name: 'deck_other_brain' });

    const h = makeHarness([...existingAdvisors, candA, candB, otherSub, otherMain]);
    const brain = h.localStore.get('deck_app_brain')!;
    h.localStore.set(brain.name, {
      ...brain,
      transportConfig: {
        ...(brain.transportConfig as Record<string, unknown>),
        advisoryCouncil: {
          templateId: null,
          slots: existingAdvisors.map((a, i) => ({
            slotId: `slot_${i + 1}`,
            roleKey: `advisor_${i + 1}`,
            roleLabel: `Advisor ${i + 1}`,
            sessionName: a.name,
          })),
          updatedAt: 1000,
        },
      },
    });

    // Duplicate adopt rejected.
    const dup = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: 'deck_sub_adv_1' }, h.deps);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toBe(ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR);

    // Cross-main sub-session rejected.
    const foreign = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: otherSub.name }, h.deps);
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.error).toBe(ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN);

    // Main session target rejected.
    const mainTarget = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: otherMain.name }, h.deps);
    expect(mainTarget.ok).toBe(false);
    if (!mainTarget.ok) expect(mainTarget.error).toBe(ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION);

    // Concurrent adopts at 4/5 slots: mutex ensures exactly 1 succeeds and final count <= 5.
    const [resA, resB] = await Promise.all([
      adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: candA.name }, h.deps),
      adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: candB.name }, h.deps),
    ]);
    const okCount = [resA, resB].filter((r) => r.ok).length;
    const maxErrCount = [resA, resB].filter((r) => !r.ok && r.error === ADVISORY_COUNCIL_ERRORS.MAX_ADVISORS_REACHED).length;
    expect(okCount).toBe(1);
    expect(maxErrCount).toBe(1);
    expect(getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))?.slots).toHaveLength(ADVISORY_COUNCIL_MAX_ADVISORS);
  });

  it('wires MCP input validation, executeAdvisoryCouncilManage, WS apply request, and version-skew normalization', async () => {
    const sub = makeSub('deck_sub_mcp');
    const h = makeHarness([sub]);

    expect(normalizeAdvisoryCouncilMcpInput({ action: ADVISORY_COUNCIL_ACTION.ADOPT_SUBSESSION }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: ADVISORY_COUNCIL_ACTION.DETACH_SLOT }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: ADVISORY_COUNCIL_ACTION.ADOPT_SUBSESSION, subSessionName: sub.name }).ok).toBe(true);
    expect(mapAdvisoryCouncilErrorReason({ ok: false, error: ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR, message: 'busy' })).toBe('validation_failed');

    const adopted = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.ADOPT_SUBSESSION, subSessionName: sub.name, roleLabel: 'Advisor MCP' },
      h.deps,
    );
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) return;
    expect(adopted.adoptedSessionName).toBe(sub.name);

    await handleAdvisoryCouncilWsApplyRequest(
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST,
        requestId: 'req_list_1',
        sessionName: 'deck_app_brain',
        action: 'list_adoptable',
      },
      h.deps,
    );
    const listReply = h.sentFrames.find((f) => f.requestId === 'req_list_1');
    expect(listReply?.type).toBe(ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT);
    expect((listReply?.result as { ok: boolean; adoptableSubSessions: unknown[] }).ok).toBe(true);
    expect((listReply?.result as { adoptableSubSessions: unknown[] }).adoptableSubSessions).toEqual([]);

    const detached = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.DETACH_SLOT, subSessionName: sub.name },
      h.deps,
    );
    expect(detached.ok).toBe(true);

    // Version skew: older payloads without `adopted` normalize cleanly.
    const oldMeta = normalizeAdvisorMetadata({ slotId: 'slot_1', roleKey: 'arch', roleLabel: 'Arch' });
    expect(oldMeta?.adopted).toBeUndefined();
    const oldCfg = normalizeAdvisoryCouncilConfig({
      templateId: null,
      slots: [{ slotId: 'slot_1', roleKey: 'arch', roleLabel: 'Arch', sessionName: 'deck_sub_1' }],
      updatedAt: 100,
    });
    expect(oldCfg?.slots[0]?.adopted).toBeUndefined();
  });

  it('counterexample (P0-2): template apply and remove_slot detach/unpin adopted advisors without stopping them while still stopping auto-created advisors', async () => {
    const adopted = makeSub('deck_sub_adopted', { label: 'My Sub' });
    const autoCreated = makeSub('deck_sub_auto', {
      label: 'Auto Adv',
      transportConfig: {
        pinned: true,
        advisor: { slotId: 'slot_auto', roleKey: 'risk', roleLabel: 'Auto Adv', parentBrainSession: 'deck_app_brain' },
      },
    });
    const h = makeHarness([adopted, autoCreated]);
    const adoptRes = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: adopted.name }, h.deps);
    expect(adoptRes.ok).toBe(true);
    if (!adoptRes.ok) return;
    const adoptedSlotId = adoptRes.config!.slots.find((s) => s.sessionName === adopted.name)!.slotId;

    // remove_slot on adopted advisor detaches/unpins without stopping it (and leaves auto-created untouched).
    const rmRes = await removeAdvisoryCouncilSlot('deck_app_brain', adoptedSlotId, h.deps);
    expect(rmRes.ok).toBe(true);
    expect(h.stopped).toEqual([]);
    expect(h.localStore.get(adopted.name)?.state).toBe('idle');
    expect(isSubSessionPinned(h.localStore.get(adopted.name)!)).toBe(false);
    expect(getAdvisorMetadataFromSession(h.localStore.get(adopted.name)!)).toBeNull();

    // Re-adopt, attach auto-created advisor too, then apply template replacing both:
    // adopted MUST stay alive & unpinned; auto-created MUST still be stopped.
    const reAdopt = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: adopted.name }, h.deps);
    expect(reAdopt.ok).toBe(true);
    let createdIdx = 0;
    const applyRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1' },
      {
        ...h.deps,
        listAvailableModels: async () => [{ agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet' }],
        createSubSession: async (input) => {
          createdIdx += 1;
          const name = `deck_sub_tpl_${createdIdx}`;
          h.localStore.set(name, makeSub(name, {
            label: input.label,
            transportConfig: { pinned: true, advisor: input.advisorMetadata },
          }));
          return { ok: true, sessionName: name, agentType: input.agentType, model: input.model, effort: null, pinned: true, label: input.label };
        },
      },
    );
    expect(applyRes.ok).toBe(true);
    expect(h.stopped).toEqual(['deck_sub_auto']);
    expect(h.localStore.get(adopted.name)?.state).toBe('idle');
    expect(isSubSessionPinned(h.localStore.get(adopted.name)!)).toBe(false);
    expect(getAdvisorMetadataFromSession(h.localStore.get(adopted.name)!)).toBeNull();
  });

  it('counterexample (P0-3): unrelated config update keeps adopted custom identity, and identity read/write failures never overwrite or leave pinned=true', async () => {
    const sub = makeSub('deck_sub_custom_id', { label: 'Keeper' });
    const h = makeHarness([sub]);
    const scopeKey = sessionIdentitySessionKey('srv_1', sub.name);
    h.identities.set(scopeKey, '# Owner Custom Identity\nNEVER OVERWRITE');

    const adoptRes = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: sub.name }, h.deps);
    expect(adoptRes.ok).toBe(true);

    // Updating driftWatchdogMode reuses the adopted slot and must NOT overwrite its custom identity.
    const cfgRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { driftWatchdogMode: 'on' },
      h.deps,
    );
    expect(cfgRes.ok).toBe(true);
    expect(h.identities.get(scopeKey)).toBe('# Owner Custom Identity\nNEVER OVERWRITE');

    // Read error during adopt: rejects BEFORE pinning, zero mutations.
    const readFailSub = makeSub('deck_sub_read_fail');
    h.localStore.set(readFailSub.name, readFailSub);
    const readFailRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: readFailSub.name },
      {
        ...h.deps,
        getIdentity: async () => {
          throw new Error('identity store unavailable');
        },
      },
    );
    expect(readFailRes.ok).toBe(false);
    expect(isSubSessionPinned(h.localStore.get(readFailSub.name)!)).toBe(false);
    expect(getAdvisorMetadataFromSession(h.localStore.get(readFailSub.name)!)).toBeNull();

    // Write error during adopt: rolls back pin to false, no advisor metadata, no slot added.
    const writeFailSub = makeSub('deck_sub_write_fail');
    h.localStore.set(writeFailSub.name, writeFailSub);
    const slotsBefore = getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))?.slots.length ?? 0;
    const writeFailRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: writeFailSub.name },
      {
        ...h.deps,
        putIdentity: async () => {
          throw new Error('identity disk full');
        },
      },
    );
    expect(writeFailRes.ok).toBe(false);
    expect(isSubSessionPinned(h.localStore.get(writeFailSub.name)!)).toBe(false);
    expect(getAdvisorMetadataFromSession(h.localStore.get(writeFailSub.name)!)).toBeNull();
    expect(getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))?.slots.length ?? 0).toBe(slotsBefore);
  });

  it('counterexample (P0-4): task store failure rejects adopt with zero writes and refuses false-idle list', async () => {
    const sub = makeSub('deck_sub_store_err');
    const h = makeHarness([sub]);
    const throwingDeps: AdvisoryCouncilProvisionDeps = {
      ...h.deps,
      getOpenPairs: () => {
        throw new Error('task store locked');
      },
    };

    const listRes = listAdoptableSubSessions('deck_app_brain', throwingDeps);
    expect(listRes.ok).toBe(false);

    const adoptRes = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: sub.name }, throwingDeps);
    expect(adoptRes.ok).toBe(false);
    expect(isSubSessionPinned(h.localStore.get(sub.name)!)).toBe(false);
    expect(getAdvisorMetadataFromSession(h.localStore.get(sub.name)!)).toBeNull();
    expect(getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))).toBeNull();
    expect(h.remoteSynced).toHaveLength(0);
  });

  it('counterexample (R2 P0-1): default identity reader uses strict store read and rejects with zero writes when underlying DB throws', async () => {
    const sub = makeSub('deck_sub_default_strict');
    const h = makeHarness([sub]);
    const putSpy = vi.fn(async () => undefined);
    const strictSpy = vi.spyOn(localIdentityStore, 'getLocalSessionIdentityProfileStrict').mockRejectedValueOnce(
      new Error('SQLITE_BUSY: identity store locked'),
    );
    try {
      const depsWithoutCustomGetter: AdvisoryCouncilProvisionDeps = {
        ...h.deps,
        putIdentity: putSpy,
      };
      delete depsWithoutCustomGetter.getIdentity;

      const res = await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: sub.name }, depsWithoutCustomGetter);
      expect(res.ok).toBe(false);
      expect(strictSpy).toHaveBeenCalledTimes(1);
      expect(putSpy).not.toHaveBeenCalled();
      expect(isSubSessionPinned(h.localStore.get(sub.name)!)).toBe(false);
      expect(getAdvisorMetadataFromSession(h.localStore.get(sub.name)!)).toBeNull();
      expect(getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))).toBeNull();
    } finally {
      strictSpy.mockRestore();
    }
  });

  it('counterexample (R2 P0-2): re-checks open pairs after async identity read and rejects with zero writes when claimed mid-flight', async () => {
    const sub = makeSub('deck_sub_race');
    const openPairsBySession: Record<string, Array<{ taskId: string; title?: string; status: string }>> = {};
    const h = makeHarness([sub], openPairsBySession);
    const putSpy = vi.fn(async () => undefined);

    const res = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: sub.name },
      {
        ...h.deps,
        putIdentity: putSpy,
        getIdentity: async () => {
          // Simulate Task Pair claiming this idle sub-session while identity read is awaited.
          openPairsBySession[sub.name] = [{ taskId: 'tsk_race', title: 'Raced Task', status: 'working' }];
          return null;
        },
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe(ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR);
    expect(putSpy).not.toHaveBeenCalled();
    expect(isSubSessionPinned(h.localStore.get(sub.name)!)).toBe(false);
    expect(getAdvisorMetadataFromSession(h.localStore.get(sub.name)!)).toBeNull();
    expect(getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))).toBeNull();
    expect(h.remoteSynced).toHaveLength(0);
  });

  it('counterexample (R1 P0-1): switching auto slot A preserves adopted slot B with aliased requestedModel and clears adopted on replacement', async () => {
    const adoptedSub = makeSub('deck_sub_adopted', {
      agentType: 'claude-code-sdk',
      requestedModel: 'sonnet',
      activeModel: 'claude-sonnet-4-6',
    });
    const h = makeHarness([adoptedSub]);
    let seq = 0;
    const createSubSession = vi.fn(async (input: {
      agentType: string;
      model?: string;
      label?: string;
      advisorMetadata?: Record<string, unknown>;
    }) => {
      seq += 1;
      const name = `deck_sub_repl_${seq}`;
      const rec = makeSub(name, {
        agentType: input.agentType,
        requestedModel: input.model,
        label: input.label ?? name,
        transportConfig: {
          advisor: input.advisorMetadata,
          pinned: true,
        },
      });
      h.localStore.set(name, rec);
      return {
        ok: true as const,
        sessionName: name,
        agentType: input.agentType,
        model: input.model,
        label: input.label ?? name,
      };
    });
    const deps: AdvisoryCouncilProvisionDeps = {
      ...h.deps,
      createSubSession: createSubSession as never,
      listAvailableModels: async () => [
        { agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'claude-sonnet-4-6' },
        { agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'claude-opus-4-6' },
      ],
    };

    // Provision auto slot A first.
    const initialRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [{
          slotId: 'slot_a',
          roleKey: 'arch',
          roleLabel: 'Architect',
          agentType: 'claude-code-sdk',
          model: 'claude-sonnet-4-6',
        }],
      },
      deps,
    );
    expect(initialRes.ok).toBe(true);

    // Adopt existing sub-session B (requestedModel='sonnet', activeModel='claude-sonnet-4-6').
    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: adoptedSub.name, roleLabel: 'Security', roleKey: 'security' },
      deps,
    );
    expect(adoptRes.ok).toBe(true);
    const afterAdopt = getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))!;
    expect(afterAdopt.slots).toHaveLength(2);
    const slotB = afterAdopt.slots.find((s) => s.sessionName === adoptedSub.name)!;
    expect(slotB.adopted).toBe(true);
    expect(slotB.model).toBe('claude-sonnet-4-6');

    // Case 1: switch ONLY slot A to opus -> adopted slot B MUST remain untouched (same session, identity, adopted=true).
    const switchARes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        templateId: afterAdopt.templateId,
        slots: afterAdopt.slots.map((s) => (
          s.slotId === 'slot_a' ? { ...s, model: 'claude-opus-4-6' } : s
        )),
      },
      deps,
    );
    expect(switchARes.ok).toBe(true);
    const afterSwitchA = getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))!;
    const slotBAfterA = afterSwitchA.slots.find((s) => s.slotId === slotB.slotId)!;
    expect(slotBAfterA.sessionName).toBe(adoptedSub.name);
    expect(slotBAfterA.adopted).toBe(true);
    expect(slotBAfterA.model).toBe('claude-sonnet-4-6');
    expect(getAdvisorMetadataFromSession(h.localStore.get(adoptedSub.name)!)?.adopted).toBe(true);

    // Case 2: switch adopted slot B directly to opus -> original session is detached (unpinned, no advisor metadata),
    // and replacement session + config MUST NOT inherit adopted=true even if caller left adopted=true in payload.
    const switchBRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        templateId: afterSwitchA.templateId,
        slots: afterSwitchA.slots.map((s) => (
          s.slotId === slotB.slotId ? { ...s, model: 'claude-opus-4-6', adopted: true } : s
        )),
      },
      deps,
    );
    expect(switchBRes.ok).toBe(true);
    const afterSwitchB = getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))!;
    const slotBAfterB = afterSwitchB.slots.find((s) => s.slotId === slotB.slotId)!;
    expect(slotBAfterB.sessionName).not.toBe(adoptedSub.name);
    expect(slotBAfterB.adopted).toBeUndefined();
    expect(getAdvisorMetadataFromSession(h.localStore.get(slotBAfterB.sessionName!)!)?.adopted).toBeUndefined();
    // Original adopted session is preserved & detached cleanly.
    expect(h.localStore.has(adoptedSub.name)).toBe(true);
    expect(isSubSessionPinned(h.localStore.get(adoptedSub.name)!)).toBe(false);
    expect(getAdvisorMetadataFromSession(h.localStore.get(adoptedSub.name)!)).toBeNull();
  });
});
