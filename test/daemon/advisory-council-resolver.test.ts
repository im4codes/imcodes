import { beforeEach, describe, expect, it } from 'vitest';
import {
  ADVISORY_COUNCIL_ACTION,
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  type AdvisoryCouncilConfig,
} from '../../shared/advisory-council.js';
import { sessionIdentitySessionKey } from '../../shared/session-identity.js';
import {
  __resetAdvisoryCouncilProvisionStateForTests,
  adoptSubSessionIntoCouncil,
  applyAdvisoryCouncilConfig,
  detachAdvisoryCouncilSlot,
  executeAdvisoryCouncilManage,
  unbindRemovedAdvisorSession,
  type AdvisoryCouncilProvisionDeps,
} from '../../src/daemon/advisory-council-provision.js';
import { resetPendingSubSessionPinSyncsForTests } from '../../src/daemon/subsession-pin.js';
import {
  resolveDriftedSessionIdentitiesWithSnapshot,
  resolveEffectiveIdentitiesWithSnapshot,
} from '../../src/daemon/session-identity-resolver.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeBrain(council?: AdvisoryCouncilConfig): SessionRecord {
  return {
    name: 'deck_opc_brain',
    projectName: 'opc',
    role: 'brain',
    agentType: 'claude-code-sdk',
    requestedModel: 'opus',
    projectDir: '/tmp/opc',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...(council ? { transportConfig: { advisoryCouncil: council } } : {}),
  };
}

function makeSub(name: string, label: string, state: SessionRecord['state'] = 'idle'): SessionRecord {
  return {
    name,
    projectName: 'opc',
    role: 'worker',
    parentSession: 'deck_opc_brain',
    agentType: 'codex-sdk',
    runtimeType: 'transport',
    requestedModel: 'gpt-6.2-sol',
    label,
    projectDir: '/tmp/opc',
    state,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeCouncilHarness(options?: { failCreateAt?: number; extraSessions?: SessionRecord[] }) {
  const localStore = new Map<string, SessionRecord>();
  const brain = makeBrain();
  localStore.set(brain.name, brain);
  for (const s of options?.extraSessions ?? []) localStore.set(s.name, s);

  const identities = new Map<string, { content: string; revision: number; contentHash: string }>();
  const refreshed: string[] = [];
  let createdSeq = 0;
  let nowTick = 5000;
  let hashSeq = 0;

  const setIdentity = (scopeKey: string, content: string) => {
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
    upsertSession: (rec) => { localStore.set(rec.name, rec); },
    persistSession: () => {},
    getIdentity: async (_scope, scopeKey) => {
      const entry = identities.get(scopeKey);
      return entry ? { ...entry } : null;
    },
    putIdentity: async ({ scopeKey, content }) => ({ ...setIdentity(scopeKey, content) }),
    removeIdentity: async (_scope, scopeKey) => identities.delete(scopeKey),
    refreshSessionIdentity: async (sessionName) => {
      refreshed.push(sessionName);
      return { ok: true };
    },
    createSubSession: async (req) => {
      createdSeq += 1;
      if (options?.failCreateAt === createdSeq) {
        return { ok: false, error: 'simulated spawn failure' } as Awaited<
          ReturnType<NonNullable<AdvisoryCouncilProvisionDeps['createSubSession']>>
        >;
      }
      const name = `deck_sub_adv_${createdSeq}`;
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
        setIdentity(sessionIdentitySessionKey('srv_1', name), req.identity);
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
      const existing = localStore.get(name);
      if (existing) localStore.set(name, { ...existing, state: 'stopped' });
      return { ok: true };
    },
    listAvailableModels: async () => [
      { agentType: 'codex-sdk', providerFamily: 'openai', model: 'gpt-6.2-sol' },
      { agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet-x' },
    ],
    getServerLink: () => ({
      send: () => {},
      trySend: () => true,
      isConnected: () => true,
    }),
    resolveServerId: async () => 'srv_1',
    getOpenPairs: () => [],
    now: () => {
      nowTick += 10;
      return nowTick;
    },
  };

  return { deps, localStore, refreshed, setIdentity };
}

describe('advisory council resolver integration & host Brain refresh', () => {
  beforeEach(() => {
    __resetAdvisoryCouncilProvisionStateForTests();
    resetPendingSubSessionPinSyncsForTests();
  });

  it('injects <advisory_council> for a council-only session, keeps hash stable across volatile state, and triggers drift on mutation', async () => {
    const advisorV1 = makeSub('deck_sub_adv_a', 'Architect', 'idle');
    const councilV1: AdvisoryCouncilConfig = {
      templateId: 'lightweight_1',
      defaultVisibility: ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND,
      timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
      updatedAt: 1000,
      slots: [
        {
          slotId: 'slot_1',
          roleKey: 'architect',
          roleLabel: 'Architect',
          stance: 'Check modularity',
          agentType: 'codex-sdk',
          model: 'gpt-6.2-sol',
          sessionName: advisorV1.name,
        },
      ],
    };
    const brainV1 = makeBrain(councilV1);
    const sessions = new Map<string, SessionRecord>([
      [brainV1.name, brainV1],
      [advisorV1.name, advisorV1],
    ]);

    const resolved1 = await resolveEffectiveIdentitiesWithSnapshot(
      [{ name: brainV1.name, projectName: 'opc', transportConfig: brainV1.transportConfig }],
      {
        listProfiles: async () => [],
        getOrgUnitsSnapshot: () => null,
        getSession: (name) => sessions.get(name),
        boundServerId: async () => 'srv_1',
      },
    );
    const entry1 = resolved1.identities.get(brainV1.name)!;
    expect(entry1.prompt).toContain('<imcodes-agent-identity>');
    expect(entry1.prompt).toContain('<advisory_council ');
    expect(entry1.prompt).toContain('quick_collab_vote(action="create", reviewKind="council", visibility="blind", includeHost=true, ...)');
    expect(entry1.prompt).toContain('deck_sub_adv_a');

    // Volatile advisor state flip + updatedAt change must NOT drift or alter hash.
    sessions.set(advisorV1.name, { ...advisorV1, state: 'running' });
    const brainVolatile = makeBrain({ ...councilV1, updatedAt: 99999 });
    const driftNone = await resolveDriftedSessionIdentitiesWithSnapshot(
      [{
        name: brainVolatile.name,
        projectName: 'opc',
        transportConfig: brainVolatile.transportConfig,
        appliedIdentityHash: entry1.hash,
      }],
      {
        listProfiles: async () => [],
        getOrgUnitsSnapshot: () => null,
        getSession: (name) => sessions.get(name),
        boundServerId: async () => 'srv_1',
      },
    );
    expect(driftNone.drifted.size).toBe(0);

    // Council visibility change MUST drift and recompute hash.
    const brainPublic = makeBrain({
      ...councilV1,
      defaultVisibility: ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC,
    });
    const driftChanged = await resolveDriftedSessionIdentitiesWithSnapshot(
      [{
        name: brainPublic.name,
        projectName: 'opc',
        transportConfig: brainPublic.transportConfig,
        appliedIdentityHash: entry1.hash,
      }],
      {
        listProfiles: async () => [],
        getOrgUnitsSnapshot: () => null,
        getSession: (name) => sessions.get(name),
        boundServerId: async () => 'srv_1',
      },
    );
    expect(driftChanged.drifted.size).toBe(1);
    const updated = driftChanged.drifted.get(brainPublic.name)!;
    expect(updated.hash).not.toBe(entry1.hash);
    expect(updated.prompt).toContain('visibility="public"');

    // When advisor stops, council-only session drifts back to empty (no <advisory_council>).
    sessions.set(advisorV1.name, { ...advisorV1, state: 'stopped' });
    const driftStopped = await resolveDriftedSessionIdentitiesWithSnapshot(
      [{
        name: brainPublic.name,
        projectName: 'opc',
        transportConfig: brainPublic.transportConfig,
        appliedIdentityHash: updated.hash,
      }],
      {
        listProfiles: async () => [],
        getOrgUnitsSnapshot: () => null,
        getSession: (name) => sessions.get(name),
        boundServerId: async () => 'srv_1',
      },
    );
    expect(driftStopped.drifted.size).toBe(1);
    const emptyAfterStop = driftStopped.drifted.get(brainPublic.name)!;
    expect(emptyAfterStop.prompt ?? '').not.toContain('<advisory_council');
  });

  it('refreshes the host Brain on apply, adopt_subsession, detach_slot, remove_slot, and rollback convergence', async () => {
    const adoptedSub = makeSub('deck_sub_existing', 'Existing Advisor');
    const h = makeCouncilHarness({ extraSessions: [adoptedSub] });

    // 1. Apply template -> host Brain refreshed.
    const applyRes = await applyAdvisoryCouncilConfig(
      'deck_opc_brain',
      { templateId: 'lightweight_1' },
      h.deps,
    );
    expect(applyRes.ok).toBe(true);
    expect(h.refreshed).toContain('deck_opc_brain');

    // 2. Adopt existing sub-session -> host Brain refreshed.
    h.refreshed.length = 0;
    const adoptRes = await adoptSubSessionIntoCouncil(
      'deck_opc_brain',
      { subSessionName: adoptedSub.name, roleLabel: 'Existing Advisor' },
      h.deps,
    );
    expect(adoptRes.ok).toBe(true);
    expect(h.refreshed).toContain('deck_opc_brain');
    const adoptedSlotId = adoptRes.config!.slots.find((s) => s.sessionName === adoptedSub.name)!.slotId;

    // 3. Detach slot -> host Brain refreshed.
    h.refreshed.length = 0;
    const detachRes = await detachAdvisoryCouncilSlot('deck_opc_brain', { slotId: adoptedSlotId }, h.deps);
    expect(detachRes.ok).toBe(true);
    expect(h.refreshed).toContain('deck_opc_brain');

    // 4. Remove slot -> host Brain refreshed.
    const remainingSlotId = detachRes.config!.slots[0]!.slotId;
    h.refreshed.length = 0;
    const removeRes = await executeAdvisoryCouncilManage(
      'deck_opc_brain',
      { action: ADVISORY_COUNCIL_ACTION.REMOVE_SLOT, slotId: remainingSlotId },
      h.deps,
    );
    expect(removeRes.ok).toBe(true);
    expect(h.refreshed).toContain('deck_opc_brain');

    // 5. Partial-failure rollback convergence (persistConvergedCouncilState) -> host Brain refreshed.
    const hFail = makeCouncilHarness({ failCreateAt: 2 });
    const failRes = await applyAdvisoryCouncilConfig(
      'deck_opc_brain',
      {
        slots: [
          { roleKey: 'r1', roleLabel: 'R1', agentType: 'codex-sdk', model: 'gpt-6.2-sol' },
          { roleKey: 'r2', roleLabel: 'R2', agentType: 'claude-code-sdk', model: 'sonnet-x' },
        ],
      },
      hFail.deps,
    );
    expect(failRes.ok).toBe(false);
    expect(hFail.refreshed).toContain('deck_opc_brain');
  });

  it('unbinds removed advisor seats from parent Brain, guards concurrent replacement, and drifts last-seat deletion to empty', async () => {
    const h = makeCouncilHarness();
    const applyRes = await applyAdvisoryCouncilConfig(
      'deck_opc_brain',
      { templateId: 'general_3' },
      h.deps,
    );
    expect(applyRes.ok).toBe(true);
    const createdNames = applyRes.config!.slots.map((s) => s.sessionName!).filter(Boolean);
    expect(createdNames).toHaveLength(3);

    // Initial OPC identity includes all 3 seats and blind-vote contract.
    const initialId = await resolveEffectiveIdentitiesWithSnapshot(
      [{ name: 'deck_opc_brain', projectName: 'opc', transportConfig: h.localStore.get('deck_opc_brain')!.transportConfig }],
      {
        listProfiles: async () => [],
        getOrgUnitsSnapshot: () => null,
        getSession: (name) => h.localStore.get(name),
        boundServerId: async () => 'srv_1',
      },
    );
    const initialEntry = initialId.identities.get('deck_opc_brain')!;
    expect(initialEntry.prompt).toContain('<advisory_council ');
    expect(initialEntry.prompt).toContain('visibility="blind"');
    for (const sName of createdNames) {
      expect(initialEntry.prompt).toContain(sName);
    }

    // Delete first advisor from authoritative store (simulating stopSubSession.removeSession).
    const firstRemoved = createdNames[0]!;
    h.localStore.delete(firstRemoved);
    h.refreshed.length = 0;
    const unbind1 = await unbindRemovedAdvisorSession('deck_opc_brain', firstRemoved, h.deps);
    expect(unbind1?.ok).toBe(true);
    expect(unbind1?.config?.slots).toHaveLength(2);
    expect(h.refreshed).toContain('deck_opc_brain');

    // Concurrent replacement guard: calling unbind for a stale sessionName no longer in slots is a safe no-op.
    const staleRes = await unbindRemovedAdvisorSession('deck_opc_brain', firstRemoved, h.deps);
    expect(staleRes).toBeNull();
    expect(h.localStore.get('deck_opc_brain')?.transportConfig).toBeTruthy();

    // Remove remaining 2 seats -> drifts immediately to no <advisory_council>.
    for (const name of createdNames.slice(1)) {
      h.localStore.delete(name);
      const res = await unbindRemovedAdvisorSession('deck_opc_brain', name, h.deps);
      expect(res?.ok).toBe(true);
    }
    const afterAllRemoved = await resolveDriftedSessionIdentitiesWithSnapshot(
      [{
        name: 'deck_opc_brain',
        projectName: 'opc',
        transportConfig: h.localStore.get('deck_opc_brain')!.transportConfig,
        appliedIdentityHash: initialEntry.hash,
      }],
      {
        listProfiles: async () => [],
        getOrgUnitsSnapshot: () => null,
        getSession: (name) => h.localStore.get(name),
        boundServerId: async () => 'srv_1',
      },
    );
    expect(afterAllRemoved.drifted.size).toBe(1);
    expect(afterAllRemoved.drifted.get('deck_opc_brain')!.prompt ?? '').not.toContain('<advisory_council');

    // Even if config record still held a deleted sessionName, authoritative resolver lookup excludes it immediately.
    const staleConfig = {
      templateId: 'lightweight_1',
      defaultVisibility: ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND,
      timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
      updatedAt: 2000,
      slots: [
        { slotId: 'slot_ghost', roleKey: 'architect', roleLabel: 'Architecture Advisor', agentType: 'codex-sdk', model: 'gpt-6.2-sol', sessionName: 'deck_sub_ghost' },
      ],
    };
    const ghostResolved = await resolveEffectiveIdentitiesWithSnapshot(
      [{ name: 'deck_opc_brain', projectName: 'opc', transportConfig: { advisoryCouncil: staleConfig } }],
      {
        listProfiles: async () => [],
        getOrgUnitsSnapshot: () => null,
        getSession: (name) => h.localStore.get(name),
        boundServerId: async () => 'srv_1',
      },
    );
    expect(ghostResolved.identities.get('deck_opc_brain')?.prompt ?? '').not.toContain('<advisory_council');
  });
});
