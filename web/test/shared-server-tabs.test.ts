import { describe, expect, it } from 'vitest';
import type { SharedEntrySummary } from '../src/api.js';
import type { SubSession } from '../src/hooks/useSubSessions.js';
import type { SessionInfo } from '../src/types.js';
import {
  buildSharedServerSubSessionStates,
  findSharedEntryForHash,
  findSharedEntryForServerSubSession,
  findSharedEntryForServerTab,
  getDirectSharedSubSessions,
  mergeSharedServerSessions,
  mergeSharedServerSubSessions,
  preferCoveringServerEntry,
  resolveHashSharedEntryPlan,
  resolvePreferredSharedEntryForServer,
  resolvePreferredSharedEntryPlan,
  resolveRestrictedSubSessionClick,
  resolveRevokedSharedEntryRecoveryPlan,
} from '../src/shared-server-tabs.js';

function makeMainEntry(overrides: Partial<SharedEntrySummary> & { id: string; sessionName: string }): SharedEntrySummary {
  const { id, sessionName, ...rest } = overrides;
  return {
    id,
    serverId: 'srv-shared',
    serverName: 'Shared Server',
    role: 'viewer',
    status: 'active',
    target: { kind: 'main', serverId: 'srv-shared', sessionName },
    targetLabel: sessionName,
    ...rest,
  };
}

function makeSubEntry(overrides: Partial<SharedEntrySummary> & { id: string; subSessionId: string }): SharedEntrySummary {
  const { id, subSessionId, ...rest } = overrides;
  return {
    id,
    serverId: 'srv-shared',
    serverName: 'Shared Server',
    role: 'viewer',
    status: 'active',
    target: { kind: 'subsession', serverId: 'srv-shared', subSessionId },
    targetLabel: `Sub ${subSessionId}`,
    ...rest,
  };
}

function makeSubSession(id: string, parentSession: string | null): SubSession {
  return {
    id,
    serverId: 'srv-shared',
    type: 'shell',
    runtimeType: 'process',
    providerId: null,
    providerSessionId: null,
    shellBin: null,
    cwd: null,
    label: `Sub ${id}`,
    closedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ccSessionId: null,
    geminiSessionId: null,
    parentSession,
    description: null,
    ccPresetId: null,
    supervisionMode: null,
    sessionName: `deck_sub_${id}`,
    state: 'idle',
  };
}

describe('shared-server-tabs projection & routing', () => {
  it('merges all active sibling main shares on a non-owned server and preserves them across narrow live updates', () => {
    const entryA = makeMainEntry({
      id: 'g-a',
      sessionName: 'deck_projA_brain',
      role: 'participant',
      targetLabel: 'Project A',
      sessionState: 'running',
      agentType: 'claude-code',
    });
    const entryB = makeMainEntry({
      id: 'g-b',
      sessionName: 'deck_projB_brain',
      role: 'viewer',
      targetLabel: 'Project B',
      sessionState: 'idle',
      agentType: 'codex-sdk',
    });
    const entryC = makeMainEntry({
      id: 'g-c',
      sessionName: 'deck_projC_brain',
      role: 'viewer',
      targetLabel: 'Project C',
    });

    const liveA: SessionInfo = {
      name: 'deck_projA_brain',
      project: 'projA',
      role: 'brain',
      agentType: 'claude-code',
      state: 'running',
      label: 'Project A Live',
      sharedState: {
        targetKind: 'main',
        effectiveRole: 'participant',
        status: 'active',
        scopeLabel: 'Project A',
      },
    };
    const cachedB: SessionInfo = {
      name: 'deck_projB_brain',
      project: 'projB',
      role: 'brain',
      agentType: 'codex-sdk',
      state: 'idle',
      label: 'Project B Cached',
    };

    const merged = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      sharedEntries: [entryA, entryB, entryC],
      liveSessions: [liveA],
      cachedSessions: new Map([[cachedB.name, cachedB]]),
    });

    expect(merged.map((s) => s.name)).toEqual([
      'deck_projA_brain',
      'deck_projB_brain',
      'deck_projC_brain',
    ]);
    expect(merged[0]?.label).toBe('Project A Live');
    expect(merged[0]?.sharedState?.effectiveRole).toBe('participant');
    // Preserves previously cached live label for inactive sibling B
    expect(merged[1]?.label).toBe('Project B Cached');
    expect(merged[1]?.sharedState?.effectiveRole).toBe('viewer');
    // Unvisited sibling C still shows metadata from discovery entry (falling back cleanly if state omitted)
    expect(merged[2]?.agentType).toBe('unknown');
    expect(merged[2]?.state).toBe('unknown');
    expect(merged[2]?.sharedState?.effectiveRole).toBe('viewer');
  });

  it('does not synthesize duplicate tabs for owned servers or full kind=server shares', () => {
    const entryA = makeMainEntry({ id: 'g-a', sessionName: 'deck_projA_brain' });
    const entryB = makeMainEntry({ id: 'g-b', sessionName: 'deck_projB_brain' });
    const liveA: SessionInfo = {
      name: 'deck_projA_brain',
      project: 'projA',
      role: 'brain',
      agentType: 'codex',
      state: 'idle',
    };

    expect(mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'server', serverId: 'srv-shared' },
      sharedEntries: [entryA, entryB],
      liveSessions: [liveA],
    })).toEqual([liveA]);

    expect(mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: true,
      activeTarget: null,
      sharedEntries: [entryA, entryB],
      liveSessions: [liveA],
    })).toEqual([liveA]);

    // Before /api/shares/open authorizes a share target for this server (activeTarget === null
    // or activeTarget belongs to a different server), discovery entries must NEVER synthesize panes.
    expect(mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: null,
      sharedEntries: [entryA, entryB],
      liveSessions: [],
    })).toEqual([]);
    expect(mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-other', sessionName: 'deck_other_brain' },
      sharedEntries: [entryA, entryB],
      liveSessions: [],
    })).toEqual([]);
  });

  it('deduplicates multiple grants for the same session/subsession preferring participant over viewer', () => {
    const viewerMain = makeMainEntry({ id: 'g-v', sessionName: 'deck_alpha_brain', role: 'viewer' });
    const participantMain = makeMainEntry({ id: 'g-p', sessionName: 'deck_alpha_brain', role: 'participant' });
    const viewerSub = makeSubEntry({ id: 's-v', subSessionId: 'sub1', role: 'viewer', parentSessionName: 'deck_alpha_brain' });
    const participantSub = makeSubEntry({ id: 's-p', subSessionId: 'sub1', role: 'participant', parentSessionName: 'deck_alpha_brain' });

    const merged = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_alpha_brain' },
      sharedEntries: [viewerMain, participantMain],
      liveSessions: [],
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]?.sharedState?.effectiveRole).toBe('participant');
    expect(findSharedEntryForServerTab([viewerMain, participantMain], 'srv-shared', 'deck_alpha_brain')?.id).toBe('g-p');
    expect(findSharedEntryForServerSubSession([viewerSub, participantSub], 'srv-shared', 'sub1')?.id).toBe('s-p');
  });

  it('merges subsession-only grants into SessionTree with synthetic parent rows and accurate role states', () => {
    const mainEntry = makeMainEntry({ id: 'g-main', sessionName: 'deck_projA_brain', role: 'viewer' });
    const subOnlyEntry = makeSubEntry({
      id: 'g-sub',
      subSessionId: 'subB1',
      role: 'participant',
      targetLabel: 'Sub B1',
      agentType: 'codex-sdk',
      parentSessionName: 'deck_projB_brain',
    });

    const mergedSessions = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      sharedEntries: [mainEntry, subOnlyEntry],
      liveSessions: [],
    });
    expect(mergedSessions.map((s) => s.name)).toEqual(['deck_projA_brain', 'deck_projB_brain']);
    expect(mergedSessions[1]?.sharedState).toMatchObject({
      targetKind: 'subsession',
      effectiveRole: 'participant',
    });

    const mergedSubs = mergeSharedServerSubSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      sharedEntries: [mainEntry, subOnlyEntry],
      liveSubSessions: [],
    });
    expect(mergedSubs.map((s) => s.id)).toEqual(['subB1']);
    expect(mergedSubs[0]?.parentSession).toBe('deck_projB_brain');

    const states = buildSharedServerSubSessionStates({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      sharedEntries: [mainEntry, subOnlyEntry],
      subSessions: mergedSubs,
      baseStates: new Map(),
      activeDispatchIds: new Map(),
    });
    expect(states.get('subB1')?.effectiveRole).toBe('participant');
    // Clicking the synthetic parent tab resolves to its child subsession grant
    expect(findSharedEntryForServerTab([mainEntry, subOnlyEntry], 'srv-shared', 'deck_projB_brain')?.id).toBe('g-sub');
  });

  it('drops revoked sibling tabs and caches immediately on discovery refresh', () => {
    const entryA = makeMainEntry({ id: 'g-a', sessionName: 'deck_projA_brain' });
    const entryB = makeMainEntry({ id: 'g-b', sessionName: 'deck_projB_brain' });
    const cachedA: SessionInfo = {
      name: 'deck_projA_brain',
      project: 'projA',
      role: 'brain',
      agentType: 'codex',
      state: 'idle',
    };
    const cachedB: SessionInfo = {
      name: 'deck_projB_brain',
      project: 'projB',
      role: 'brain',
      agentType: 'codex',
      state: 'idle',
    };

    // Counterexample: cachedB must NOT survive once entryB is removed from active sharedEntries
    const mergedAfterRevoke = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      sharedEntries: [entryA],
      liveSessions: [cachedA],
      cachedSessions: new Map([[cachedA.name, cachedA], [cachedB.name, cachedB]]),
    });
    expect(mergedAfterRevoke.map((s) => s.name)).toEqual(['deck_projA_brain']);
    expect(entryB.id).toBe('g-b');
  });

  it('remembers last valid entry on server revisit and falls back cleanly when revoked', () => {
    const entryA = makeMainEntry({ id: 'g-a', sessionName: 'deck_projA_brain', role: 'participant' });
    const entryB = makeMainEntry({ id: 'g-b', sessionName: 'deck_projB_brain', role: 'viewer' });

    const remembered = resolvePreferredSharedEntryForServer([entryA, entryB], 'srv-shared', 'g-b', entryA);
    expect(remembered?.id).toBe('g-b');

    const fallbackAfterRevoke = resolvePreferredSharedEntryForServer([entryA], 'srv-shared', 'g-b', entryB);
    expect(fallbackAfterRevoke?.id).toBe('g-a');
  });

  it('routes subsession clicks accurately for sibling grants and viewer->participant privilege upgrades', () => {
    const mainViewer = makeMainEntry({ id: 'g-main-v', sessionName: 'deck_projA_brain', role: 'viewer' });
    const childViewer = makeSubSession('sub1', 'deck_projA_brain');
    const directParticipantSub = makeSubEntry({
      id: 'g-sub-p',
      subSessionId: 'sub1',
      role: 'participant',
      parentSessionName: 'deck_projA_brain',
    });
    const otherParentChild = makeSubSession('subB', 'deck_projB_brain');
    const mainB = makeMainEntry({ id: 'g-main-b', sessionName: 'deck_projB_brain', role: 'viewer' });

    // On viewer main share, clicking child covered by a higher-role direct participant grant switches share target
    expect(resolveRestrictedSubSessionClick({
      entries: [mainViewer, directParticipantSub, mainB],
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      activeEntryId: 'g-main-v',
      subSessionId: 'sub1',
      subSessions: [childViewer, otherParentChild],
    })).toEqual({ action: 'open', entry: directParticipantSub });

    // On participant main share, clicking covered child without higher grant opens locally
    expect(resolveRestrictedSubSessionClick({
      entries: [{ ...mainViewer, role: 'participant' }],
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      activeEntryId: 'g-main-v',
      subSessionId: 'sub1',
      subSessions: [childViewer, otherParentChild],
    })).toEqual({ action: 'local' });

    // Clicking child of an inactive main grant switches to that parent main grant with openSubSessionId
    expect(resolveRestrictedSubSessionClick({
      entries: [mainViewer, mainB],
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      activeEntryId: 'g-main-v',
      subSessionId: 'subB',
      subSessions: [childViewer, otherParentChild],
    })).toEqual({ action: 'open', entry: mainB, openSubSessionId: 'subB' });
  });

  it('surfaces parentless, legacy-omitted, and nested deck_sub_* subsession shares via getDirectSharedSubSessions', () => {
    const orphanSub = makeSubEntry({
      id: 'g-orphan',
      subSessionId: 'subOrphan',
      role: 'participant',
      targetLabel: 'Orphan Sub',
    });
    const nestedSub = makeSubEntry({
      id: 'g-nested',
      subSessionId: 'subNested',
      role: 'viewer',
      targetLabel: 'Nested Sub',
      parentSessionName: 'deck_sub_parentOnly',
    });

    const mergedSessions = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'subOrphan' },
      sharedEntries: [orphanSub, nestedSub],
      liveSessions: [],
    });
    expect(mergedSessions).toEqual([]);

    const mergedSubs = mergeSharedServerSubSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'subOrphan' },
      sharedEntries: [orphanSub, nestedSub],
      liveSubSessions: [],
    });
    expect(mergedSubs.map((s) => s.id)).toEqual(['subOrphan', 'subNested']);

    const directSubs = getDirectSharedSubSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'subOrphan' },
      sessions: mergedSessions,
      subSessions: mergedSubs,
    });
    expect(directSubs.map((s) => s.id)).toEqual(['subOrphan', 'subNested']);
  });

  it('preserves authoritative participant coverage over narrower overlapping viewer grant and evicts on empty loaded discovery', () => {
    const narrowViewer = makeMainEntry({ id: 'g-v', sessionName: 'deck_projA_brain', role: 'viewer' });
    const liveAuthorized: SessionInfo = {
      name: 'deck_projA_brain',
      project: 'projA',
      role: 'brain',
      agentType: 'claude-code',
      state: 'running',
      sharedState: {
        targetKind: 'main',
        effectiveRole: 'participant',
        status: 'active',
        scopeLabel: 'Project A',
      },
    };

    const mergedOverlapping = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      activeCoverageRole: 'participant',
      sharedEntries: [narrowViewer],
      activeEntryRevoked: false,
      liveSessions: [liveAuthorized],
    });
    expect(mergedOverlapping[0]?.sharedState?.effectiveRole).toBe('participant');

    // When active entry is confirmed revoked and zero active grants remain, stale live rows are evicted
    expect(mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      sharedEntries: [],
      activeEntryRevoked: true,
      liveSessions: [liveAuthorized],
    })).toEqual([]);

    // Excluded denied IDs are skipped in fallback resolution
    const entryC = makeMainEntry({ id: 'g-c', sessionName: 'deck_projC_brain', role: 'viewer' });
    expect(resolvePreferredSharedEntryForServer(
      [narrowViewer, entryC],
      'srv-shared',
      'g-v',
      narrowViewer,
      new Set(['g-v']),
    )?.id).toBe('g-c');

    // Counterexample (P0): confirmed viewer coverage is NEVER upgraded by a stale participant discovery summary
    const staleParticipant = makeMainEntry({ id: 'g-stale-p', sessionName: 'deck_projA_brain', role: 'participant' });
    const downgradedMain = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      activeCoverageRole: 'viewer',
      sharedEntries: [staleParticipant],
      liveSessions: [liveAuthorized],
    });
    expect(downgradedMain[0]?.sharedState?.effectiveRole).toBe('viewer');

    const staleSubParticipant = makeSubEntry({
      id: 'g-sub-stale',
      subSessionId: 'subStale',
      role: 'participant',
      parentSessionName: 'deck_projA_brain',
    });
    const downgradedSubStates = buildSharedServerSubSessionStates({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'subStale' },
      activeCoverageRole: 'viewer',
      sharedEntries: [staleSubParticipant],
      subSessions: [makeSubSession('subStale', 'deck_projA_brain')],
      baseStates: new Map(),
      activeDispatchIds: new Map(),
    });
    expect(downgradedSubStates.get('subStale')?.effectiveRole).toBe('viewer');

    // Counterexample (P0): revoked live tab/subsession drops immediately while sibling entry C remains active
    const mergedWithoutRevokedLive = mergeSharedServerSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projA_brain' },
      sharedEntries: [entryC],
      revokedSessionNames: new Set(['deck_projA_brain']),
      liveSessions: [liveAuthorized],
    });
    expect(mergedWithoutRevokedLive.map((s) => s.name)).toEqual(['deck_projC_brain']);

    const mergedSubsWithoutRevokedLive = mergeSharedServerSubSessions({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'subsession', serverId: 'srv-shared', subSessionId: 'subStale' },
      sharedEntries: [entryC],
      revokedSubSessionIds: new Set(['subStale']),
      liveSubSessions: [makeSubSession('subStale', 'deck_projA_brain')],
    });
    expect(mergedSubsWithoutRevokedLive).toEqual([]);

    // Uncovered/revoked restricted subsession returns 'none' instead of opening locally
    expect(resolveRestrictedSubSessionClick({
      entries: [entryC],
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projC_brain' },
      activeEntryId: 'g-c',
      authorizedScopedSubIds: new Set(),
      subSessionId: 'subStale',
      subSessions: [makeSubSession('subStale', 'deck_projA_brain')],
    })).toEqual({ action: 'none' });

    // Counterexample (Round 3 P0 #1): recursively covered nested subsession M -> X -> Y
    // without a direct grant opens locally and inherits activeCoverageRole
    const subX = makeSubSession('subX', 'deck_projC_brain');
    const subY = makeSubSession('subY', 'deck_sub_subX');
    const subOutside = makeSubSession('subOutside', 'deck_sub_other');
    const scopedIds = new Set(['subX', 'subY']);
    expect(resolveRestrictedSubSessionClick({
      entries: [entryC],
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projC_brain' },
      activeEntryId: 'g-c',
      activeCoverageRole: 'viewer',
      authorizedScopedSubIds: scopedIds,
      subSessionId: 'subY',
      subSessions: [subX, subY, subOutside],
    })).toEqual({ action: 'local' });

    expect(resolveRestrictedSubSessionClick({
      entries: [entryC],
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projC_brain' },
      activeEntryId: 'g-c',
      activeCoverageRole: 'viewer',
      authorizedScopedSubIds: scopedIds,
      subSessionId: 'subOutside',
      subSessions: [subX, subY, subOutside],
    })).toEqual({ action: 'none' });

    const nestedStates = buildSharedServerSubSessionStates({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_projC_brain' },
      activeCoverageRole: 'viewer',
      authorizedScopedSubIds: scopedIds,
      sharedEntries: [entryC],
      subSessions: [subX, subY, subOutside],
      baseStates: new Map(),
      activeDispatchIds: new Map(),
    });
    expect(nestedStates.get('subY')?.effectiveRole).toBe('viewer');
    expect(nestedStates.has('subOutside')).toBe(false);

    // Counterexample (Round 4 P0): open subsession covered by main after main downgrades to viewer
    // MUST report 'viewer' connection role even when an independent 'participant' grant remains in sharedEntries
    const mainTarget = { kind: 'main' as const, serverId: 'srv-shared', sessionName: 'deck_projC_brain' };
    const indPartSub = makeSubEntry({
      id: 'g-subX-part',
      subSessionId: 'subX',
      role: 'participant',
      parentSessionName: 'deck_projC_brain',
    });
    const downgradedConnectionStates = buildSharedServerSubSessionStates({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: mainTarget,
      activeCoverageRole: 'viewer',
      authorizedScopedSubIds: scopedIds,
      sharedEntries: [entryC, indPartSub],
      subSessions: [subX, subY],
      baseStates: new Map(),
      activeDispatchIds: new Map(),
    });
    expect(downgradedConnectionStates.get('subX')?.effectiveRole).toBe('viewer');

    const downgradedNavStates = buildSharedServerSubSessionStates({
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: mainTarget,
      activeCoverageRole: 'viewer',
      authorizedScopedSubIds: scopedIds,
      sharedEntries: [entryC, indPartSub],
      subSessions: [subX, subY],
      baseStates: new Map(),
      activeDispatchIds: new Map(),
      mode: 'navigation',
    });
    expect(downgradedNavStates.get('subX')?.effectiveRole).toBe('participant');
    expect(resolveRestrictedSubSessionClick({
      entries: [entryC, indPartSub],
      serverId: 'srv-shared',
      isOwnedServer: false,
      activeTarget: mainTarget,
      activeEntryId: 'g-c',
      activeCoverageRole: 'viewer',
      authorizedScopedSubIds: scopedIds,
      subSessionId: 'subX',
      subSessions: [subX, subY],
    })).toEqual({ action: 'open', entry: indPartSub });
  });

  it('prefers covering server share of equal or higher role over narrower main grant without downgrading viewer+participant or hijacking subsession routes', () => {
    const serverPart: SharedEntrySummary = {
      id: 'srv-part',
      serverId: 'srv-shared',
      serverName: 'Shared Server',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-shared' },
      targetLabel: 'Shared Server',
    };
    const serverViewer: SharedEntrySummary = {
      ...serverPart,
      id: 'srv-view',
      role: 'viewer',
    };
    const mainPart = makeMainEntry({ id: 'g-main-p', sessionName: 'deck_rules_brain', role: 'participant' });
    const mainViewer = makeMainEntry({ id: 'g-main-v', sessionName: 'deck_rules_brain', role: 'viewer' });
    const subPart = makeSubEntry({ id: 'g-sub-p', subSessionId: 'sub_direct', role: 'participant' });

    // Server participant + main participant/viewer -> prefer server participant
    expect(findSharedEntryForHash([mainPart, serverPart], 'srv-shared', 'deck_rules_brain')?.id).toBe('srv-part');
    expect(findSharedEntryForHash([mainViewer, serverPart], 'srv-shared', 'deck_rules_brain')?.id).toBe('srv-part');
    expect(preferCoveringServerEntry([mainPart, serverPart], mainPart)?.id).toBe('srv-part');
    expect(resolvePreferredSharedEntryForServer([mainPart, serverPart], 'srv-shared', 'g-main-p', mainPart)?.id).toBe('srv-part');

    // Server viewer + main viewer -> prefer server viewer
    expect(findSharedEntryForHash([mainViewer, serverViewer], 'srv-shared', 'deck_rules_brain')?.id).toBe('srv-view');

    // Boundary: server viewer + main participant -> MUST preserve main participant (never downgrade to viewer)
    expect(findSharedEntryForHash([mainPart, serverViewer], 'srv-shared', 'deck_rules_brain')?.id).toBe('g-main-p');
    expect(preferCoveringServerEntry([mainPart, serverViewer], mainPart)?.id).toBe('g-main-p');
    expect(resolvePreferredSharedEntryForServer([mainPart, serverViewer], 'srv-shared', 'g-main-p', mainPart)?.id).toBe('g-main-p');

    // Boundary: subsession entry remains subsession even when server participant exists
    expect(findSharedEntryForHash([subPart, serverPart], 'srv-shared', 'deck_sub_sub_direct')?.id).toBe('g-sub-p');
    expect(preferCoveringServerEntry([subPart, serverPart], subPart)?.id).toBe('g-sub-p');

    // Boundary: revoked/inactive server share falls back cleanly to active main share
    const revokedServer: SharedEntrySummary = { ...serverPart, status: 'revoked' };
    expect(findSharedEntryForHash([mainPart, revokedServer], 'srv-shared', 'deck_rules_brain')?.id).toBe('g-main-p');
    expect(preferCoveringServerEntry([mainPart, revokedServer], mainPart)?.id).toBe('g-main-p');

    // Denied server share exclusion + preserved fallbackEntry/preferredSessionName in open plans
    const deniedServer = new Set(['srv-part']);
    expect(findSharedEntryForHash([mainPart, serverPart], 'srv-shared', 'deck_rules_brain', deniedServer)?.id).toBe('g-main-p');
    expect(resolveHashSharedEntryPlan({
      entries: [mainPart, serverPart],
      serverId: 'srv-shared',
      sessionName: null,
      sharedEntryId: 'g-main-p',
    })).toEqual({
      entry: serverPart,
      fallbackEntry: mainPart,
      preferredSessionName: 'deck_rules_brain',
    });
    expect(resolveHashSharedEntryPlan({
      entries: [mainPart, serverPart],
      serverId: 'srv-shared',
      sessionName: 'deck_rules_brain',
      sharedEntryId: null,
      excludedEntryIds: deniedServer,
    })).toEqual({
      entry: mainPart,
      fallbackEntry: null,
      preferredSessionName: 'deck_rules_brain',
    });
    expect(resolvePreferredSharedEntryPlan([mainPart, serverPart], 'srv-shared', 'g-main-p')).toEqual({
      entry: serverPart,
      fallbackEntry: mainPart,
      preferredSessionName: 'deck_rules_brain',
    });
    expect(resolvePreferredSharedEntryPlan([mainPart, serverPart], 'srv-shared', 'g-main-p', null, deniedServer)).toEqual({
      entry: mainPart,
      fallbackEntry: null,
      preferredSessionName: 'deck_rules_brain',
    });

    // Post-upgrade server revocation preserves exact active main tab even when another main grant appears first
    const gammaFirst = makeMainEntry({ id: 'g-gamma', sessionName: 'deck_gamma_brain', role: 'participant' });
    expect(resolveRevokedSharedEntryRecoveryPlan({
      entries: [gammaFirst, mainPart],
      serverId: 'srv-shared',
      activeTarget: { kind: 'server', serverId: 'srv-shared' },
      activeSessionName: 'deck_rules_brain',
      preferredEntryId: 'srv-part',
      excludedEntryIds: deniedServer,
    })).toEqual({
      entry: mainPart,
      fallbackEntry: null,
      preferredSessionName: 'deck_rules_brain',
    });
    // When exact active main is also gone, falls back cleanly to generic sibling entry
    expect(resolveRevokedSharedEntryRecoveryPlan({
      entries: [gammaFirst],
      serverId: 'srv-shared',
      activeTarget: { kind: 'main', serverId: 'srv-shared', sessionName: 'deck_rules_brain' },
      activeSessionName: 'deck_rules_brain',
      preferredEntryId: mainPart.id,
      excludedEntryIds: new Set(['srv-part', mainPart.id]),
    })?.entry.id).toBe('g-gamma');
  });
});
