import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADVISORY_COUNCIL_ACTION,
  IMCODES_COUNCIL_SHARED_IDENTITY_END,
  IMCODES_COUNCIL_SHARED_IDENTITY_START,
  extractCouncilSharedIdentity,
  getAdvisoryCouncilConfigFromSession,
  stripCouncilSharedIdentityBlock,
} from '../../shared/advisory-council.js';
import { sessionIdentitySessionKey } from '../../shared/session-identity.js';
import {
  __resetAdvisoryCouncilProvisionStateForTests,
  adoptSubSessionIntoCouncil,
  applyAdvisoryCouncilConfig,
  detachAdvisoryCouncilSlot,
  executeAdvisoryCouncilManage,
  handleAdvisoryCouncilWsApplyRequest,
  type AdvisoryCouncilProvisionDeps,
} from '../../src/daemon/advisory-council-provision.js';
import { normalizeAdvisoryCouncilMcpInput } from '../../src/daemon/advisory-council-mcp.js';
import { resetPendingSubSessionPinSyncsForTests } from '../../src/daemon/subsession-pin.js';
import { SessionIdentityRevisionConflictError } from '../../src/daemon/session-identity-local-store.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeBrain(): SessionRecord {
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
  };
}

function makeSub(name: string, label: string, state: SessionRecord['state'] = 'idle'): SessionRecord {
  return {
    name,
    projectName: 'app',
    role: 'worker',
    parentSession: 'deck_app_brain',
    agentType: 'codex-sdk',
    runtimeType: 'transport',
    requestedModel: 'gpt',
    label,
    projectDir: '/tmp/app',
    state,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeHarness(extraSessions: SessionRecord[] = []) {
  const localStore = new Map<string, SessionRecord>();
  const brain = makeBrain();
  localStore.set(brain.name, brain);
  for (const s of extraSessions) localStore.set(s.name, s);

  const identities = new Map<string, { content: string; revision: number; contentHash: string }>();
  const refreshed: string[] = [];
  const stopped: string[] = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  let createdSeq = 0;
  let nowTick = 5000;
  let hashSeq = 0;

  const setIdentityDirect = (scopeKey: string, content: string) => {
    const prev = identities.get(scopeKey);
    const revision = (prev?.revision ?? 0) + 1;
    hashSeq += 1;
    const entry = { content, revision, contentHash: `h_${revision}_${hashSeq}` };
    identities.set(scopeKey, entry);
    return entry;
  };

  const deps: AdvisoryCouncilProvisionDeps = {
    getSession: (name) => localStore.get(name),
    listSessions: () => [...localStore.values()],
    upsertSession: (rec) => {
      localStore.set(rec.name, rec);
    },
    persistSession: () => {},
    getIdentity: async (_scope, scopeKey) => {
      const entry = identities.get(scopeKey);
      return entry ? { ...entry } : null;
    },
    putIdentity: async ({ scopeKey, content, expectedRevision, expectedContentHash }) => {
      const existing = identities.get(scopeKey);
      if (expectedRevision !== undefined) {
        const currentRev = existing?.revision ?? 0;
        if (currentRev !== expectedRevision) {
          throw new SessionIdentityRevisionConflictError(
            `Revision conflict for ${scopeKey}: expected ${expectedRevision}, got ${currentRev}`,
          );
        }
      }
      if (expectedContentHash !== undefined && existing?.contentHash !== expectedContentHash) {
        throw new SessionIdentityRevisionConflictError(
          `Content hash conflict for ${scopeKey}: expected ${expectedContentHash}, got ${existing?.contentHash}`,
        );
      }
      return { ...setIdentityDirect(scopeKey, content) };
    },
    removeIdentity: async (_scope, scopeKey, expected) => {
      const existing = identities.get(scopeKey);
      if (expected?.expectedRevision !== undefined) {
        const currentRev = existing?.revision ?? 0;
        if (currentRev !== expected.expectedRevision) {
          throw new SessionIdentityRevisionConflictError(
            `Revision conflict on remove for ${scopeKey}`,
          );
        }
      }
      if (expected?.expectedContentHash !== undefined && existing?.contentHash !== expected.expectedContentHash) {
        throw new SessionIdentityRevisionConflictError(
          `Content hash conflict on remove for ${scopeKey}`,
        );
      }
      return identities.delete(scopeKey);
    },
    refreshSessionIdentity: async (sessionName) => {
      refreshed.push(sessionName);
      return { ok: true };
    },
    createSubSession: async (req) => {
      createdSeq += 1;
      const name = `deck_sub_created_${createdSeq}`;
      const rec: SessionRecord = {
        ...makeSub(name, req.label ?? name),
        agentType: req.agentType,
        requestedModel: req.model,
        transportConfig: {
          pinned: true,
          ...(req.advisorMetadata ? { advisor: req.advisorMetadata } : {}),
        },
      };
      localStore.set(name, rec);
      if (req.identity) {
        setIdentityDirect(sessionIdentitySessionKey('srv_1', name), req.identity);
      }
      return {
        ok: true,
        sessionName: name,
        agentType: req.agentType,
        model: req.model ?? null,
        effort: req.effort ?? null,
        pinned: true,
      } as Awaited<ReturnType<NonNullable<AdvisoryCouncilProvisionDeps['createSubSession']>>>;
    },
    stopSubSession: async (name) => {
      stopped.push(name);
      const existing = localStore.get(name);
      if (existing) localStore.set(name, { ...existing, state: 'stopped' });
      return { ok: true };
    },
    listAvailableModels: async () => [
      { agentType: 'codex-sdk', providerFamily: 'openai', model: 'gpt-x' },
      { agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet-x' },
    ],
    getServerLink: () => ({
      send: (frame: unknown) => { sentFrames.push(frame as Record<string, unknown>); },
      trySend: (frame: unknown) => { sentFrames.push(frame as Record<string, unknown>); return true; },
      isConnected: () => true,
    }),
    resolveServerId: async () => 'srv_1',
    getOpenPairs: () => [],
    now: () => {
      nowTick += 10;
      return nowTick;
    },
  };

  return {
    deps,
    localStore,
    identities,
    refreshed,
    stopped,
    sentFrames,
    setIdentityDirect,
    getContent: (name: string) => identities.get(sessionIdentitySessionKey('srv_1', name))?.content,
  };
}

describe('daemon two-layer Advisory Council identities', () => {
  beforeEach(() => {
    __resetAdvisoryCouncilProvisionStateForTests();
    resetPendingSubSessionPinSyncsForTests();
  });

  it('propagates sharedIdentity across created and adopted advisors while preserving individual identities and without restarting', async () => {
    const adoptedSub = makeSub('deck_sub_adopted', 'Adopted Expert');
    const customText = 'Custom adopted instructions: check SQLite WAL locks first.';
    const h = makeHarness([adoptedSub]);
    h.setIdentityDirect(sessionIdentitySessionKey('srv_1', adoptedSub.name), customText);

    const applyRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1', sharedIdentity: 'Rule V1: verify exact files.' },
      h.deps,
    );
    expect(applyRes.ok).toBe(true);
    const createdName = applyRes.config!.slots[0]!.sessionName!;
    expect(applyRes.config?.sharedIdentity).toBe('Rule V1: verify exact files.');
    expect(extractCouncilSharedIdentity(h.getContent(createdName))).toBe('Rule V1: verify exact files.');

    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: adoptedSub.name, roleLabel: 'Adopted Expert' },
      h.deps,
    );
    expect(adoptRes.ok).toBe(true);
    expect(adoptRes.config?.sharedIdentity).toBe('Rule V1: verify exact files.');
    expect(extractCouncilSharedIdentity(h.getContent(adoptedSub.name))).toBe('Rule V1: verify exact files.');
    expect(stripCouncilSharedIdentityBlock(h.getContent(adoptedSub.name))).toBe(customText);

    // P0 #3: get_identities returns the adopted slot's custom individual text.
    const adoptedSlotId = adoptRes.config!.slots.find((s) => s.sessionName === adoptedSub.name)!.slotId;
    h.sentFrames.length = 0;
    await handleAdvisoryCouncilWsApplyRequest(
      {
        type: 'advisory_council.apply_request',
        requestId: 'req_get_ids_1',
        sessionName: 'deck_app_brain',
        action: 'get_identities',
      },
      h.deps,
    );
    const getIdsFrame = h.sentFrames.find((f) => f.requestId === 'req_get_ids_1') as {
      result?: { ok?: boolean; slotIdentities?: Record<string, unknown> };
    } | undefined;
    expect(getIdsFrame?.result?.ok).toBe(true);
    expect(getIdsFrame?.result?.slotIdentities?.[adoptedSlotId]).toEqual({
      content: customText,
      source: 'custom',
      overLimit: false,
      sessionName: adoptedSub.name,
    });

    // Re-applying template without sharedIdentity preserves existing sharedIdentity.
    const tplRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1' },
      h.deps,
    );
    expect(tplRes.ok).toBe(true);
    expect(tplRes.config?.sharedIdentity).toBe('Rule V1: verify exact files.');

    // Update sharedIdentity via update_identities without stopping/recreating.
    const stopsBefore = h.stopped.length;
    const updShared = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Rule V2: check boundary cases.' },
      h.deps,
    );
    expect(updShared.ok).toBe(true);
    expect(h.stopped.length).toBe(stopsBefore);
    expect(updShared.config?.sharedIdentity).toBe('Rule V2: check boundary cases.');
    expect(extractCouncilSharedIdentity(h.getContent(createdName))).toBe('Rule V2: check boundary cases.');

    // P0 #3: edit individual roleGuidance then explicitly clear it ("") -> old guidance is gone!
    const slot1Id = updShared.config!.slots.find((s) => s.sessionName === createdName)!.slotId;
    const updInd = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, slotId: slot1Id, roleGuidance: 'TEMP SECRET GUIDANCE' },
      h.deps,
    );
    expect(updInd.ok).toBe(true);
    expect(h.getContent(createdName)).toContain('TEMP SECRET GUIDANCE');
    expect(updInd.config?.slots.find((s) => s.slotId === slot1Id)?.roleGuidance).toBe('TEMP SECRET GUIDANCE');

    const clrInd = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, slotId: slot1Id, roleGuidance: '' },
      h.deps,
    );
    expect(clrInd.ok).toBe(true);
    expect(clrInd.config?.slots.find((s) => s.slotId === slot1Id)?.roleGuidance).toBeUndefined();
    expect(h.getContent(createdName)).not.toContain('TEMP SECRET GUIDANCE');
    expect(extractCouncilSharedIdentity(h.getContent(createdName))).toBe('Rule V2: check boundary cases.');

    // Clear sharedIdentity -> removes ONLY shared block from all live advisors.
    const clrRes = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: '' },
      h.deps,
    );
    expect(clrRes.ok).toBe(true);
    expect(clrRes.config?.sharedIdentity).toBeUndefined();
    expect(h.getContent(createdName)).not.toContain(IMCODES_COUNCIL_SHARED_IDENTITY_END);
  });

  it('preserves paired markers verbatim on adopt and restores byte-for-byte on detach (P0 #2)', async () => {
    const sub = makeSub('deck_sub_markers', 'Marker Sub');
    const original = [
      'Prefix line',
      IMCODES_COUNCIL_SHARED_IDENTITY_START,
      'Important text inside paired markers.',
      IMCODES_COUNCIL_SHARED_IDENTITY_END,
      'Suffix line',
    ].join('\n');
    const h = makeHarness([sub]);
    h.setIdentityDirect(sessionIdentitySessionKey('srv_1', sub.name), original);

    await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE, templateId: 'lightweight_1', sharedIdentity: 'Shared council norm.' },
      h.deps,
    );
    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: sub.name, roleLabel: 'Marker Sub' },
      h.deps,
    );
    expect(adoptRes.ok).toBe(true);
    expect(h.getContent(sub.name)).toContain('Shared council norm.');
    expect(h.getContent(sub.name)).toContain('Important text inside paired markers.');
    expect(h.localStore.get(sub.name)?.transportConfig?.advisor?.sharedMarkersEscaped).toBe(true);

    // Updating sharedIdentity keeps paired marker body intact.
    const updRes = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Shared V2' },
      h.deps,
    );
    expect(updRes.ok).toBe(true);
    expect(extractCouncilSharedIdentity(h.getContent(sub.name))).toBe('Shared V2');
    expect(h.getContent(sub.name)).toContain('Important text inside paired markers.');

    // Detach restores exact original text byte-for-byte.
    const detachRes = await detachAdvisoryCouncilSlot('deck_app_brain', { subSessionName: sub.name }, h.deps);
    expect(detachRes.ok).toBe(true);
    expect(h.getContent(sub.name)).toBe(original);
  });

  it('recovers stale live advisor on apply retry and heals missing roster entries (P0 #4)', async () => {
    const h = makeHarness();
    const initial = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2', sharedIdentity: 'Old Shared' },
      h.deps,
    );
    expect(initial.ok).toBe(true);
    const [slot1, slot2] = initial.config!.slots;
    const sub1 = slot1!.sessionName!;
    const sub2 = slot2!.sessionName!;

    // Simulate missing roster on Brain config while both live advisor records still exist.
    const brain = h.localStore.get('deck_app_brain')!;
    const tc = { ...(brain.transportConfig ?? {}) };
    delete tc.advisoryCouncil;
    h.localStore.set('deck_app_brain', { ...brain, transportConfig: tc });

    // Inject transient write failure on the second advisor during update_identities.
    const origPut = h.deps.putIdentity!;
    let failSecond = true;
    h.deps.putIdentity = async (args) => {
      if (failSecond && args.scopeKey === sessionIdentitySessionKey('srv_1', sub2)) {
        failSecond = false;
        throw new Error('simulated disk error');
      }
      return origPut(args);
    };

    const failedUpdate = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'New Shared' },
      h.deps,
    );
    expect(failedUpdate.ok).toBe(false);
    // Rollback restored sub1 back to Old Shared!
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('Old Shared');

    // Retry converges both advisors even though roster was previously missing.
    const retryUpdate = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'New Shared' },
      h.deps,
    );
    expect(retryUpdate.ok).toBe(true);
    expect(retryUpdate.config?.slots.map((s) => s.sessionName).sort()).toEqual([sub1, sub2].sort());
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('New Shared');
    expect(extractCouncilSharedIdentity(h.getContent(sub2))).toBe('New Shared');
  });

  it('strips persistent shared block when detaching a stopped adopted advisor without runtime refresh (P0 #5)', async () => {
    const sub = makeSub('deck_sub_stopped_adopt', 'Stopped Advisor');
    const original = 'Keep my custom identity even when stopped.';
    const h = makeHarness([sub]);
    h.setIdentityDirect(sessionIdentitySessionKey('srv_1', sub.name), original);

    await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE, templateId: 'lightweight_1', sharedIdentity: 'Shared council norm.' },
      h.deps,
    );
    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: sub.name, roleLabel: 'Stopped Advisor' },
      h.deps,
    );
    expect(adoptRes.ok).toBe(true);
    expect(h.getContent(sub.name)).toContain('Shared council norm.');

    // Stop the advisor before detaching.
    const current = h.localStore.get(sub.name)!;
    h.localStore.set(sub.name, { ...current, state: 'stopped' });
    h.refreshed.length = 0;

    const detachRes = await detachAdvisoryCouncilSlot('deck_app_brain', { subSessionName: sub.name }, h.deps);
    expect(detachRes.ok).toBe(true);
    expect(h.getContent(sub.name)).toBe(original);
    expect(h.localStore.get(sub.name)?.transportConfig?.advisor).toBeUndefined();
    expect(h.localStore.get(sub.name)?.transportConfig?.pinned).toBeUndefined();
    expect(h.refreshed).not.toContain(sub.name);
  });

  it('uses CAS retry to preserve concurrent individual edits and never clobbers newer edits on rollback (P0 #6)', async () => {
    const h = makeHarness();
    const initial = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2', sharedIdentity: 'Shared V1' },
      h.deps,
    );
    expect(initial.ok).toBe(true);
    const sub1 = initial.config!.slots[0]!.sessionName!;
    const sub2 = initial.config!.slots[1]!.sessionName!;
    const key1 = sessionIdentitySessionKey('srv_1', sub1);
    const key2 = sessionIdentitySessionKey('srv_1', sub2);

    const origPut = h.deps.putIdentity!;
    let injectedConflict = false;
    h.deps.putIdentity = async (args) => {
      if (!injectedConflict && args.scopeKey === key1) {
        injectedConflict = true;
        // Simulate another session-identity editor saving a concurrent personal edit before CAS write lands.
        const current = h.identities.get(key1)!;
        h.setIdentityDirect(key1, `${current.content}\nCONCURRENT USER RULE`);
      }
      return origPut(args);
    };

    const res = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Shared V2' },
      h.deps,
    );
    expect(res.ok).toBe(true);
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('Shared V2');
    expect(h.getContent(sub1)).toContain('CONCURRENT USER RULE');

    // Now test rollback safety: sub1 writes V3, concurrent edit modifies sub1 before sub2 fails -> rollback MUST NOT clobber sub1's concurrent edit!
    let injectedRollbackRace = false;
    h.deps.putIdentity = async (args) => {
      if (!injectedRollbackRace && args.scopeKey === key2) {
        injectedRollbackRace = true;
        const cur1 = h.identities.get(key1)!;
        h.setIdentityDirect(key1, `${cur1.content}\nNEWER CONCURRENT EDIT`);
        throw new Error('sub2 write failed');
      }
      return origPut(args);
    };

    const failRes = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Shared V3' },
      h.deps,
    );
    expect(failRes.ok).toBe(false);
    expect(h.getContent(sub1)).toContain('NEWER CONCURRENT EDIT');
  });

  it('reports runtime refresh failure honestly and retries refresh even when disk bytes already match (P0 #7)', async () => {
    const h = makeHarness();
    const initial = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1', sharedIdentity: 'Rule R1' },
      h.deps,
    );
    expect(initial.ok).toBe(true);
    const sub1 = initial.config!.slots[0]!.sessionName!;

    let shouldFailRefresh = true;
    h.deps.refreshSessionIdentity = async (sessionName) => {
      h.refreshed.push(sessionName);
      if (shouldFailRefresh) {
        return { ok: false, message: 'runtime disconnected' };
      }
      return { ok: true };
    };

    const failed = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Rule R2' },
      h.deps,
    );
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain('runtime disconnected');
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('Rule R2');

    // Retry with identical value: MUST still call refreshSessionIdentity and succeed!
    shouldFailRefresh = false;
    h.refreshed.length = 0;
    const retried = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Rule R2' },
      h.deps,
    );
    expect(retried.ok).toBe(true);
    expect(h.refreshed).toContain(sub1);
  });

  it('preserves user text starting at offset 0 with paired markers + CRLF across adopt, shared update, apply clear, re-inject, and detach (R3 P0 #1)', async () => {
    const sub = makeSub('deck_sub_offset0', 'Offset0 Sub');
    const original = [
      IMCODES_COUNCIL_SHARED_IDENTITY_START,
      'KEEP',
      IMCODES_COUNCIL_SHARED_IDENTITY_END,
      'SUFFIX',
    ].join('\r\n');
    const h = makeHarness([sub]);
    h.setIdentityDirect(sessionIdentitySessionKey('srv_1', sub.name), original);

    // Path A: adopt with NO shared -> detach keeps KEEP & CRLF byte-for-byte.
    const adoptA = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: sub.name, roleLabel: 'Offset0 Sub' },
      h.deps,
    );
    expect(adoptA.ok).toBe(true);
    expect(h.getContent(sub.name)).toBe(original);
    const detachA = await detachAdvisoryCouncilSlot('deck_app_brain', { subSessionName: sub.name }, h.deps);
    expect(detachA.ok).toBe(true);
    expect(h.getContent(sub.name)).toBe(original);

    // Path B: adopt with NO shared -> first set shared -> clear via apply -> verify ZERO leftover escapes -> re-inject -> detach.
    expect((await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: sub.name, roleLabel: 'Offset0 Sub' }, h.deps)).ok).toBe(true);
    expect((await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Managed Shared V1' },
      h.deps,
    )).ok).toBe(true);
    expect(h.getContent(sub.name)).toContain('KEEP');

    // Clear via applyAdvisoryCouncilConfig -> must unescape cleanly (zero `<!--\`).
    const clearedViaApply = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { sharedIdentity: '' },
      h.deps,
    );
    expect(clearedViaApply.ok).toBe(true);
    expect(h.getContent(sub.name)).toBe(original);
    expect(h.getContent(sub.name)).not.toContain('<!--\\');

    // Re-inject shared -> update V2 -> V3 (no double-escaping!) -> detach restores exact original byte-for-byte.
    expect((await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Managed Shared V2' },
      h.deps,
    )).ok).toBe(true);
    expect((await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Managed Shared V3' },
      h.deps,
    )).ok).toBe(true);
    expect(h.getContent(sub.name)).not.toContain('<!--\\\\');
    expect((await detachAdvisoryCouncilSlot('deck_app_brain', { subSessionName: sub.name }, h.deps)).ok).toBe(true);
    expect(h.getContent(sub.name)).toBe(original);
  });

  it('keeps prevConfig.sharedIdentity on failed apply rollback so omitted-shared re-apply and single-slot edit never diverge (R4 P0 #1)', async () => {
    const h = makeHarness();
    const initial = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2', sharedIdentity: 'V1' },
      h.deps,
    );
    expect(initial.ok).toBe(true);
    const [s1, s2] = initial.config!.slots;
    const sub1 = s1!.sessionName!;
    const sub2 = s2!.sessionName!;

    // Fail on slot 2 while applying V2.
    const origPut = h.deps.putIdentity!;
    let failSlot2 = true;
    h.deps.putIdentity = async (args) => {
      if (failSlot2 && args.scopeKey === sessionIdentitySessionKey('srv_1', sub2)) {
        failSlot2 = false;
        throw new Error('slot2 write failed');
      }
      return origPut(args);
    };
    const failed = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2', sharedIdentity: 'V2' },
      h.deps,
    );
    expect(failed.ok).toBe(false);
    // Persisted config AND both live advisors must stay on V1!
    expect(failed.config?.sharedIdentity).toBe('V1');
    expect(getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))?.sharedIdentity).toBe('V1');
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('V1');
    expect(extractCouncilSharedIdentity(h.getContent(sub2))).toBe('V1');

    // Re-applying same template while omitting sharedIdentity preserves consistent V1 everywhere.
    const reApplyOmit = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2' },
      h.deps,
    );
    expect(reApplyOmit.ok).toBe(true);
    expect(reApplyOmit.config?.sharedIdentity).toBe('V1');
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('V1');
    expect(extractCouncilSharedIdentity(h.getContent(sub2))).toBe('V1');

    // Editing only slot 1's individual identity keeps V1 on both advisors (never V2/V1 split).
    const editOne = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, slotId: s1!.slotId, roleGuidance: 'Focus rollback safety.' },
      h.deps,
    );
    expect(editOne.ok).toBe(true);
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('V1');
    expect(extractCouncilSharedIdentity(h.getContent(sub2))).toBe('V1');
  });

  it('never escapes system-generated individual block or leaks boilerplate snapshot when setting sharedIdentity on a blank created advisor (R4 P0 #2)', async () => {
    const h = makeHarness();
    const initial = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      {
        slots: [{ slotId: 'slot_1', roleKey: 'custom_role', roleLabel: 'Custom Role' }],
      },
      h.deps,
    );
    expect(initial.ok).toBe(true);
    const sub1 = initial.config!.slots[0]!.sessionName!;
    const originalIndividualBlock = h.getContent(sub1)!;
    expect(originalIndividualBlock).toContain('<!-- IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START -->');
    expect(originalIndividualBlock).not.toContain('<!--\\');

    // First-time sharedIdentity injection via update_identities.
    const updShared = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'First Council Rule' },
      h.deps,
    );
    expect(updShared.ok).toBe(true);
    const afterInject = h.getContent(sub1)!;
    expect(extractCouncilSharedIdentity(afterInject)).toBe('First Council Rule');
    expect(afterInject).not.toContain('<!--\\');
    expect(stripCouncilSharedIdentityBlock(afterInject, { isManaged: true })).toBe(originalIndividualBlock);
    expect(updShared.slotIdentities?.slot_1).toEqual({
      content: '',
      source: 'empty',
      overLimit: false,
      sessionName: sub1,
    });

    // Clearing sharedIdentity restores the exact original individual wrapper bytes and keeps snapshot empty.
    const clrShared = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: '' },
      h.deps,
    );
    expect(clrShared.ok).toBe(true);
    expect(h.getContent(sub1)).toBe(originalIndividualBlock);
    expect(clrShared.slotIdentities?.slot_1).toEqual({
      content: '',
      source: 'empty',
      overLimit: false,
      sessionName: sub1,
    });

    // Editing individual identity once produces exactly ONE role description block.
    const editOnce = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, slotId: 'slot_1', roleGuidance: 'Focus on SQL locks.' },
      h.deps,
    );
    expect(editOnce.ok).toBe(true);
    expect(h.getContent(sub1)!.split('# Advisory Council Member')).toHaveLength(2);
    expect(editOnce.slotIdentities?.slot_1?.content).toBe('Focus on SQL locks.');
  });

  it('rolls back newly created advisors before a failing reused slot and converges surviving stop failures on omitted-shared retry (R5 P0 #1)', async () => {
    const h = makeHarness();
    const initial = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2', sharedIdentity: 'V1' },
      h.deps,
    );
    expect(initial.ok).toBe(true);
    const secondSlot = initial.config!.slots[1]!;
    const sub2 = secondSlot.sessionName!;

    // Case A: [new_review, reused slot_2] with V2, failing once on slot_2 write -> new_review is stopped!
    const origPut = h.deps.putIdentity!;
    let failSlot2 = true;
    h.deps.putIdentity = async (args) => {
      if (failSlot2 && args.scopeKey === sessionIdentitySessionKey('srv_1', sub2)) {
        failSlot2 = false;
        throw new Error('slot2 write failed');
      }
      return origPut(args);
    };
    const mixedSlots = [
      { slotId: 'new_review', roleKey: 'reviewer', roleLabel: 'New Review' },
      { ...secondSlot },
    ];
    const failedA = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: mixedSlots, sharedIdentity: 'V2' },
      h.deps,
    );
    expect(failedA.ok).toBe(false);
    expect(failedA.config?.sharedIdentity).toBe('V1');
    const createdA = h.stopped.find((n) => n !== initial.config!.slots[0]!.sessionName && n !== sub2);
    expect(createdA).toBeTruthy();
    expect(h.localStore.get(createdA!)?.state).toBe('stopped');
    expect(extractCouncilSharedIdentity(h.getContent(sub2))).toBe('V1');

    // Retry omitting sharedIdentity -> succeeds and ALL live seats match V1.
    const retryA = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: mixedSlots },
      h.deps,
    );
    expect(retryA.ok).toBe(true);
    expect(retryA.config?.sharedIdentity).toBe('V1');
    for (const slot of retryA.config!.slots) {
      expect(extractCouncilSharedIdentity(h.getContent(slot.sessionName!))).toBe('V1');
    }

    // Case B: stop failure on newly created advisor during reused write failure -> surviving seat reverted to V1!
    const origStop = h.deps.stopSubSession!;
    h.deps.stopSubSession = async (name) => {
      if (name.startsWith('deck_sub_created_')) {
        const rec = h.localStore.get(name);
        if (rec && rec.transportConfig?.advisor?.slotId === 'new_review_2') {
          return { ok: false, message: 'stop denied' };
        }
      }
      return origStop(name);
    };
    let failSlot2Again = true;
    h.deps.putIdentity = async (args) => {
      if (failSlot2Again && args.scopeKey === sessionIdentitySessionKey('srv_1', sub2)) {
        failSlot2Again = false;
        throw new Error('slot2 write failed again');
      }
      return origPut(args);
    };
    const mixedSlotsB = [
      { slotId: 'new_review_2', roleKey: 'reviewer2', roleLabel: 'New Review 2' },
      { ...secondSlot },
    ];
    const failedB = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: mixedSlotsB, sharedIdentity: 'V2' },
      h.deps,
    );
    expect(failedB.ok).toBe(false);
    expect(failedB.config?.sharedIdentity).toBe('V1');
    for (const slot of failedB.config!.slots) {
      expect(extractCouncilSharedIdentity(h.getContent(slot.sessionName!))).toBe('V1');
    }

    // Subsequent omitted-shared apply keeps EVERY live advisor strictly on V1.
    const retryB = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: mixedSlotsB },
      h.deps,
    );
    expect(retryB.ok).toBe(true);
    expect(retryB.config?.sharedIdentity).toBe('V1');
    for (const slot of retryB.config!.slots) {
      expect(extractCouncilSharedIdentity(h.getContent(slot.sessionName!))).toBe('V1');
    }
  });

  it('rolls back reused slot metadata/applied config on apply failure and retries refresh for guidance-only apply (R3 P0 #3)', async () => {
    const h = makeHarness();
    const initial = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'ops_infra_2', sharedIdentity: 'V1' },
      h.deps,
    );
    expect(initial.ok).toBe(true);
    const [s1, s2] = initial.config!.slots;
    const sub1 = s1!.sessionName!;
    const sub2 = s2!.sessionName!;

    // Inject write failure on slot 2 while BOTH slots update shared + roleGuidance.
    const origPut = h.deps.putIdentity!;
    let failSlot2 = true;
    h.deps.putIdentity = async (args) => {
      if (failSlot2 && args.scopeKey === sessionIdentitySessionKey('srv_1', sub2)) {
        failSlot2 = false;
        throw new Error('slot2 write failed');
      }
      return origPut(args);
    };
    const nextSlots = [
      { ...s1!, roleGuidance: 'NEW0' },
      { ...s2!, roleGuidance: 'NEW1' },
    ];
    const failedApply = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: nextSlots, sharedIdentity: 'V2' },
      h.deps,
    );
    expect(failedApply.ok).toBe(false);
    // Converged config MUST NOT retain NEW0 after rollback!
    expect(failedApply.config?.slots.find((s) => s.slotId === s1!.slotId)?.roleGuidance).not.toBe('NEW0');
    expect(h.getContent(sub1)).not.toContain('NEW0');

    // Retry identical apply -> BOTH NEW0 and V2 must land on disk!
    const retryApply = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { slots: nextSlots, sharedIdentity: 'V2' },
      h.deps,
    );
    expect(retryApply.ok).toBe(true);
    expect(h.getContent(sub1)).toContain('NEW0');
    expect(extractCouncilSharedIdentity(h.getContent(sub1))).toBe('V2');
    expect(h.getContent(sub2)).toContain('NEW1');

    // Guidance-only apply where runtime refresh fails -> identical retry MUST re-run refresh!
    let failRefresh = true;
    h.deps.refreshSessionIdentity = async (name) => {
      h.refreshed.push(name);
      if (failRefresh) return { ok: false, message: 'transient refresh fail' };
      return { ok: true };
    };
    const guidSlots = [
      { ...s1!, roleGuidance: 'GUID_ONLY' },
      { ...s2!, roleGuidance: 'NEW1' },
    ];
    const refreshFailRes = await applyAdvisoryCouncilConfig('deck_app_brain', { slots: guidSlots }, h.deps);
    // Post-save runtime identity refresh failure is non-fatal (returns ok: true with refreshWarnings, never HTTP 502).
    expect(refreshFailRes.ok).toBe(true);
    if (refreshFailRes.ok) {
      expect(refreshFailRes.refreshWarnings?.some((w) => w.includes('transient refresh fail'))).toBe(true);
    }

    failRefresh = false;
    h.refreshed.length = 0;
    const refreshRetryRes = await applyAdvisoryCouncilConfig('deck_app_brain', { slots: guidSlots }, h.deps);
    expect(refreshRetryRes.ok).toBe(true);
    if (refreshRetryRes.ok) {
      expect(refreshRetryRes.refreshWarnings).toBeUndefined();
    }
    expect(h.refreshed).toContain(sub1);
  });

  it('skips stopped advisors during update_identities refresh and rolls back online detach when refresh fails (R3 P0 #4)', async () => {
    const onlineSub = makeSub('deck_sub_online', 'Online');
    const stoppedSub = makeSub('deck_sub_stopped_roster', 'Stopped');
    const h = makeHarness([onlineSub, stoppedSub]);
    h.setIdentityDirect(sessionIdentitySessionKey('srv_1', onlineSub.name), 'Online custom');
    h.setIdentityDirect(sessionIdentitySessionKey('srv_1', stoppedSub.name), 'Stopped custom');

    await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE, templateId: 'lightweight_1', sharedIdentity: 'Norm V1' },
      h.deps,
    );
    expect((await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: onlineSub.name, roleLabel: 'Online' }, h.deps)).ok).toBe(true);
    expect((await adoptSubSessionIntoCouncil('deck_app_brain', { subSessionName: stoppedSub.name, roleLabel: 'Stopped' }, h.deps)).ok).toBe(true);

    // Stop stoppedSub while leaving it in Brain roster.
    const st = h.localStore.get(stoppedSub.name)!;
    h.localStore.set(stoppedSub.name, { ...st, state: 'stopped' });

    h.deps.refreshSessionIdentity = async (name) => {
      h.refreshed.push(name);
      if (name === stoppedSub.name) return { ok: false, message: 'session identity target is unavailable' };
      return { ok: true };
    };
    h.refreshed.length = 0;
    const updRes = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Norm V2' },
      h.deps,
    );
    expect(updRes.ok).toBe(true);
    expect(h.refreshed).toContain(onlineSub.name);
    expect(h.refreshed).not.toContain(stoppedSub.name);

    // Online detach where refresh fails -> MUST return ok=false, keep slot in roster, and restore identity!
    const beforeDetachContent = h.getContent(onlineSub.name);
    h.deps.refreshSessionIdentity = async () => ({ ok: false, message: 'runtime stuck' });
    const badDetach = await detachAdvisoryCouncilSlot('deck_app_brain', { subSessionName: onlineSub.name }, h.deps);
    expect(badDetach.ok).toBe(false);
    expect(h.getContent(onlineSub.name)).toBe(beforeDetachContent);
    expect(
      getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))?.slots.some((s) => s.sessionName === onlineSub.name),
    ).toBe(true);
  });

  it('validates MCP update_identities input cleanly', () => {
    expect(normalizeAdvisoryCouncilMcpInput({ action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, slotId: 'slot_1' }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: '' })).toEqual({
      ok: true,
      value: { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: '' },
    });
    expect(normalizeAdvisoryCouncilMcpInput({
      action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES,
      slotId: 'slot_1',
      roleGuidance: 'Verify SQL migrations.',
    })).toEqual({
      ok: true,
      value: {
        action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES,
        slotId: 'slot_1',
        roleGuidance: 'Verify SQL migrations.',
      },
    });
  });
});
