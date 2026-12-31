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
  type AdvisoryCouncilProvisionDeps,
} from '../../src/daemon/advisory-council-provision.js';
import { normalizeAdvisoryCouncilMcpInput } from '../../src/daemon/advisory-council-mcp.js';
import { resetPendingSubSessionPinSyncsForTests } from '../../src/daemon/subsession-pin.js';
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

function makeSub(name: string, label: string): SessionRecord {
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
    state: 'idle',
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

  const identities = new Map<string, string>();
  const refreshed: string[] = [];
  const stopped: string[] = [];
  let createdSeq = 0;
  let nowTick = 5000;

  const deps: AdvisoryCouncilProvisionDeps = {
    getSession: (name) => localStore.get(name),
    listSessions: () => [...localStore.values()],
    upsertSession: (rec) => {
      localStore.set(rec.name, rec);
    },
    persistSession: () => {},
    getIdentity: async (_scope, scopeKey) => {
      const content = identities.get(scopeKey);
      return content !== undefined ? { content } : null;
    },
    putIdentity: async ({ scopeKey, content }) => {
      identities.set(scopeKey, content);
      return { content };
    },
    removeIdentity: async (_scope, scopeKey) => identities.delete(scopeKey),
    refreshSessionIdentity: async (sessionName) => {
      refreshed.push(sessionName);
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
        identities.set(sessionIdentitySessionKey('srv_1', name), req.identity);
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
    getServerLink: () => ({ send: vi.fn(), trySend: () => true, isConnected: () => true }),
    resolveServerId: async () => 'srv_1',
    getOpenPairs: () => [],
    now: () => {
      nowTick += 10;
      return nowTick;
    },
  };

  return { deps, localStore, identities, refreshed, stopped };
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
    h.identities.set(sessionIdentitySessionKey('srv_1', adoptedSub.name), customText);

    // Provision 1 created advisor with initial shared identity.
    const applyRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1', sharedIdentity: 'Rule V1: verify exact files.' },
      h.deps,
    );
    expect(applyRes.ok).toBe(true);
    const createdName = applyRes.config!.slots[0]!.sessionName!;
    expect(applyRes.config?.sharedIdentity).toBe('Rule V1: verify exact files.');
    expect(extractCouncilSharedIdentity(h.identities.get(sessionIdentitySessionKey('srv_1', createdName)))).toBe('Rule V1: verify exact files.');

    // Adopt sub-session with existing custom identity: inherits Rule V1 verbatim alongside customText.
    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: adoptedSub.name, roleLabel: 'Adopted Expert' },
      h.deps,
    );
    expect(adoptRes.ok).toBe(true);
    expect(adoptRes.config?.sharedIdentity).toBe('Rule V1: verify exact files.');
    const adoptedKey = sessionIdentitySessionKey('srv_1', adoptedSub.name);
    expect(extractCouncilSharedIdentity(h.identities.get(adoptedKey))).toBe('Rule V1: verify exact files.');
    expect(stripCouncilSharedIdentityBlock(h.identities.get(adoptedKey))).toBe(customText);

    // Re-applying a template without sharedIdentity preserves existing sharedIdentity.
    const tplRes = await applyAdvisoryCouncilConfig(
      'deck_app_brain',
      { templateId: 'lightweight_1' },
      h.deps,
    );
    expect(tplRes.ok).toBe(true);
    expect(tplRes.config?.sharedIdentity).toBe('Rule V1: verify exact files.');

    // Update sharedIdentity via update_identities: updates ALL live advisors without stopping/recreating.
    const stopsBefore = h.stopped.length;
    h.refreshed.length = 0;
    const updShared = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: 'Rule V2: check boundary cases.' },
      h.deps,
    );
    expect(updShared.ok).toBe(true);
    expect(h.stopped.length).toBe(stopsBefore);
    expect(updShared.config?.sharedIdentity).toBe('Rule V2: check boundary cases.');
    expect(extractCouncilSharedIdentity(h.identities.get(sessionIdentitySessionKey('srv_1', createdName)))).toBe('Rule V2: check boundary cases.');

    // Re-adopt another sub-session to verify adopt + shared update + detach exact restore round-trip.
    const secondSub = makeSub('deck_sub_custom2', 'Custom Two');
    h.localStore.set(secondSub.name, secondSub);
    const secondCustom = 'Original custom prompt for second advisor.';
    const secondKey = sessionIdentitySessionKey('srv_1', secondSub.name);
    h.identities.set(secondKey, secondCustom);

    const adopt2 = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: secondSub.name, roleLabel: 'Custom Two' },
      h.deps,
    );
    expect(adopt2.ok).toBe(true);
    expect(h.identities.get(secondKey)).toContain(IMCODES_COUNCIL_SHARED_IDENTITY_START);
    expect(h.identities.get(secondKey)).toContain(secondCustom);

    const slot2Id = adopt2.config!.slots.find((s) => s.sessionName === secondSub.name)!.slotId;
    const updInd = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, slotId: slot2Id, roleGuidance: 'Focus only on latency.' },
      h.deps,
    );
    expect(updInd.ok).toBe(true);
    expect(updInd.config?.sharedIdentity).toBe('Rule V2: check boundary cases.');
    expect(updInd.config?.slots.find((s) => s.slotId === slot2Id)?.roleGuidance).toBe('Focus only on latency.');
    // Other advisor slot unchanged.
    expect(h.identities.get(sessionIdentitySessionKey('srv_1', createdName))).not.toContain('Focus only on latency.');
    expect(h.identities.get(secondKey)).toContain('Focus only on latency.');
    expect(h.identities.get(secondKey)).toContain('Rule V2: check boundary cases.');

    // Clear sharedIdentity -> removes ONLY shared block from all live advisors.
    const clrRes = await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES, sharedIdentity: '' },
      h.deps,
    );
    expect(clrRes.ok).toBe(true);
    expect(clrRes.config?.sharedIdentity).toBeUndefined();
    expect(h.identities.get(sessionIdentitySessionKey('srv_1', createdName))).not.toContain(IMCODES_COUNCIL_SHARED_IDENTITY_END);
    expect(h.identities.get(secondKey)).toContain('Focus only on latency.');
    expect(h.identities.get(secondKey)).not.toContain(IMCODES_COUNCIL_SHARED_IDENTITY_START);
  });

  it('restores exact custom identity verbatim on detach_slot after shared injection', async () => {
    const sub = makeSub('deck_sub_detach_id', 'Detach Target');
    const original = 'Strictly keep this exact custom session identity.';
    const h = makeHarness([sub]);
    const key = sessionIdentitySessionKey('srv_1', sub.name);
    h.identities.set(key, original);

    await executeAdvisoryCouncilManage(
      'deck_app_brain',
      { action: ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE, templateId: 'lightweight_1', sharedIdentity: 'Shared council norm.' },
      h.deps,
    );
    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_app_brain',
      { subSessionName: sub.name, roleLabel: 'Detach Target' },
      h.deps,
    );
    expect(adoptRes.ok).toBe(true);
    expect(h.identities.get(key)).toContain('Shared council norm.');
    expect(h.identities.get(key)).toContain(original);

    const detachRes = await detachAdvisoryCouncilSlot('deck_app_brain', { subSessionName: sub.name }, h.deps);
    expect(detachRes.ok).toBe(true);
    expect(h.identities.get(key)).toBe(original);
    // Brain config keeps sharedIdentity for remaining advisor.
    expect(getAdvisoryCouncilConfigFromSession(h.localStore.get('deck_app_brain'))?.sharedIdentity).toBe('Shared council norm.');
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
