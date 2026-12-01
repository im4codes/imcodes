import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/context/embedding.js', () => ({
  generateEmbedding: vi.fn(async () => null),
  cosineSimilarity: () => 0,
  encodeEmbedding: (vec: Float32Array) => Buffer.from(new Uint8Array(vec.buffer.slice(0))),
  decodeEmbedding: () => null,
}));
import { stripPinnedNotesSection } from '../../src/util/redact-with-pinned-region.js';
import { searchMcpMemoryRecall, listMcpMemorySummaries } from '../../src/daemon/memory-mcp-search.js';
import { getMemorySourcesOrchestrated } from '../../src/daemon/memory-get-sources-orchestrator.js';
import {
  __resetSharedMemoryAclStateForTests,
  invalidateSharedMemoryAcl,
} from '../../src/daemon/shared-context-acl-state.js';
import { buildTransportStartupMemory } from '../../src/agent/runtime-context-bootstrap.js';
import {
  ensureContextNamespace,
  getReplicationState,
  listContextObservations,
  listProcessedProjections,
  retireProcessedProjectionsByIds,
  writeContextObservation,
  writeProcessedProjection,
} from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';
import type { MemoryToolCaller } from '../../src/context/memory-read-tools.js';

let dbDir: string | null = null;

beforeEach(async () => {
  __resetSharedMemoryAclStateForTests();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __resetSharedMemoryAclStateForTests();
  if (dbDir) {
    await cleanupIsolatedSharedContextDb(dbDir);
    dbDir = null;
  }
});

describe('Phase 1 daemon offline fail-closed shared scopes, retirement purge & CloudDoc identity boundary', () => {
  it('strips User-Pinned Notes from non-personal summaries and purges retired local projections', async () => {
    const raw = '## Problem\nBuild failing\n\n## User-Pinned Notes\nsecret personal reminder\n\n## Done\nFixed flag';
    expect(stripPinnedNotesSection(raw)).toBe('## Problem\nBuild failing\n\n## Done\nFixed flag');

    dbDir = await createIsolatedSharedContextDb('phase1-retire-purge');
    const ns = { scope: 'personal' as const, projectId: 'repo-1', userId: 'user-1' };
    const kept = writeProcessedProjection({
      namespace: ns,
      class: 'recent_summary',
      sourceEventIds: ['e1'],
      summary: 'Active local projection',
      content: {},
    });
    const retired = writeProcessedProjection({
      namespace: ns,
      class: 'recent_summary',
      sourceEventIds: ['e2'],
      summary: 'Retired on server projection',
      content: {},
    });

    const removed = retireProcessedProjectionsByIds([retired.id]);
    expect(removed).toBe(1);
    const remaining = listProcessedProjections(ns, 'recent_summary');
    expect(remaining.map((p) => p.id)).toEqual([kept.id]);
  });

  it('fails closed on shared scopes offline or across aclEpoch bumps while keeping personal/user_private offline-capable', async () => {
    dbDir = await createIsolatedSharedContextDb('phase1-fail-closed-search');
    const sharedProj = writeProcessedProjection({
      namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1', userId: 'user-1' },
      class: 'recent_summary',
      sourceEventIds: ['e-shared'],
      summary: 'Enterprise alpha architecture secret summary',
      content: {},
      updatedAt: 500,
    });
    const personalProj = writeProcessedProjection({
      namespace: { scope: 'personal', projectId: 'repo-1', userId: 'user-1' },
      class: 'recent_summary',
      sourceEventIds: ['e-pers'],
      summary: 'Personal alpha architecture offline summary',
      content: {},
      updatedAt: 400,
    });
    const privateNs = ensureContextNamespace({ scope: 'user_private', projectId: 'repo-1', userId: 'user-1' });
    writeContextObservation({
      namespaceId: privateNs.id,
      scope: 'user_private',
      class: 'note',
      origin: 'agent_learned',
      fingerprint: 'fp-offline-private',
      content: { text: 'Private alpha architecture local observation' },
      text: 'Private alpha architecture local observation',
      state: 'active',
    });

    // Offline (no credentials): shared projection must NOT appear in list or recall; personal + user_private MUST work
    const offlineList = await listMcpMemorySummaries(
      { namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1' }, limit: 10 },
      { loadCredentials: async () => null },
    );
    expect(offlineList.items.some((i) => i.projectionId === sharedProj.id)).toBe(false);
    expect(offlineList.degradedReasons).toContain('shared_scope_unavailable');

    const offlineSearch = await searchMcpMemoryRecall(
      { query: 'alpha architecture', namespace: { scope: 'personal', projectId: 'repo-1', userId: 'user-1' }, limit: 10 },
      { loadCredentials: async () => null },
    );
    expect(offlineSearch.items.some((i) => i.projectionId === personalProj.id)).toBe(true);
    expect(offlineSearch.items.some((i) => i.projectionId === sharedProj.id)).toBe(false);

    // Mid-flight aclEpoch invalidation discards shared cloud hits cleanly
    const epochRes = await searchMcpMemoryRecall(
      { query: 'alpha architecture', namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1' }, limit: 10 },
      {
        loadCredentials: async () => ({ workerUrl: 'https://example.invalid', serverId: 'srv-1', token: 'tok-1' }),
        fetchImpl: (async () => {
          invalidateSharedMemoryAcl();
          return new Response(JSON.stringify({
            results: [{ id: 'cloud-shared-1', summary: 'Cloud alpha result', projectId: 'repo-1', source: 'enterprise', score: 0.9 }],
          }), { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(epochRes.items.some((i) => i.projectionId === 'cloud-shared-1' || i.projectionId === sharedProj.id)).toBe(false);
  });

  it('fails closed in getMemorySourcesOrchestrated on shared scopes when revoked/offline/aclEpoch bumped without local fallback', async () => {
    const localGetSources = vi.fn(async () => ({
      status: 'ok' as const,
      projectionId: 'shared-p1',
      sourceEventCount: 1,
      sources: [{ eventId: 'evt-secret', status: 'available' as const, content: 'SHOULD NOT LEAK' }],
    }));

    const sharedCaller: MemoryToolCaller = {
      userId: 'user-1',
      sessionName: 'deck_sub_test',
      namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1', userId: 'user-1' },
      isParticipantTurn: false,
    };

    // 1. Offline (no credentials) -> fails closed, never calls localGetSources
    const offline = await getMemorySourcesOrchestrated('shared-p1', sharedCaller, {
      loadCredentials: async () => null,
      localGetSources: localGetSources as never,
    });
    expect(offline).toMatchObject({ status: 'error' });
    expect(localGetSources).not.toHaveBeenCalled();

    // 2. Revoked (server returns 404 for projection-owner) -> returns empty, never calls localGetSources
    const revoked = await getMemorySourcesOrchestrated('shared-p1', sharedCaller, {
      loadCredentials: async () => ({ workerUrl: 'https://example.invalid', serverId: 'srv-1', token: 'tok-1' }),
      fetchImpl: (async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })) as unknown as typeof fetch,
      localGetSources: localGetSources as never,
    });
    expect(revoked).toMatchObject({ status: 'ok', sourceEventCount: 0, sources: [] });
    expect(localGetSources).not.toHaveBeenCalled();

    // 3. aclEpoch invalidated during cloud lookup -> aborts/discards, never calls localGetSources
    const invalidated = await getMemorySourcesOrchestrated('shared-p1', sharedCaller, {
      loadCredentials: async () => ({ workerUrl: 'https://example.invalid', serverId: 'srv-1', token: 'tok-1' }),
      fetchImpl: (async () => {
        invalidateSharedMemoryAcl();
        return new Response(JSON.stringify({ originServerId: 'srv-1' }), { status: 200 });
      }) as unknown as typeof fetch,
      localGetSources: localGetSources as never,
    });
    expect(invalidated).toMatchObject({ status: 'error' });
    expect(localGetSources).not.toHaveBeenCalled();
  });

  it('counterexample (Unit A ACL & empty-cloud boundary): never merges local shared rows on empty 200 cloud response and aborts in-flight shared reads', async () => {
    // 1. P0 #9: Server returns 200 empty `[]` -> local shared row must NEVER leak into recall or summaries
    dbDir = await createIsolatedSharedContextDb('phase1-empty-cloud-no-leak');
    const sharedRow = writeProcessedProjection({
      namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1', userId: 'user-1' },
      class: 'recent_summary',
      sourceEventIds: ['e-s1'],
      summary: 'Retired on server local stale shared projection',
      content: {},
    });
    const creds = { workerUrl: 'https://example.invalid', serverId: 'srv-1', token: 'tok-1' };
    const emptyCloudSearch = await searchMcpMemoryRecall(
      { query: 'Retired', namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1' }, limit: 10 },
      {
        loadCredentials: async () => creds,
        fetchImpl: (async () => new Response(JSON.stringify({ results: [] }), { status: 200 })) as unknown as typeof fetch,
      },
    );
    expect(emptyCloudSearch.items.some((i) => i.projectionId === sharedRow.id)).toBe(false);

    const emptyCloudList = await listMcpMemorySummaries(
      { namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1' }, limit: 10 },
      {
        loadCredentials: async () => creds,
        fetchImpl: (async () => new Response(JSON.stringify({ records: [] }), { status: 200 })) as unknown as typeof fetch,
      },
    );
    expect(emptyCloudList.items.some((i) => i.projectionId === sharedRow.id)).toBe(false);

    // 2. P0 #9: Direct buildTransportStartupMemory on shared scope without verified remoteItems must not inject local shared rows
    const startupArtifact = await buildTransportStartupMemory(
      { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1', userId: 'user-1' },
      { limit: 10, includeManagedSkills: false, includeCloudSkillDocs: false },
    );
    expect(startupArtifact).toBeUndefined();

    // 3. P0 #10: skipCloudLookup fails closed for shared caller, and aclEpoch bump during Step 2 aborts remote source fetch
    const sharedCaller: MemoryToolCaller = {
      userId: 'user-1',
      sessionName: 'deck_sub_test',
      namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1', userId: 'user-1' },
      isParticipantTurn: false,
    };
    const skipped = await getMemorySourcesOrchestrated('shared-p2', sharedCaller, {
      skipCloudLookup: true,
      loadCredentials: async () => creds,
      localGetSources: (async () => ({ projectionId: 'shared-p2', sourceEventCount: 1, sources: [{ eventId: 'e', status: 'archived', content: 'LEAK' }] })) as never,
    });
    expect(skipped).toMatchObject({ status: 'error' });

    const step2Aborted = await getMemorySourcesOrchestrated('shared-p2', sharedCaller, {
      loadCredentials: async () => creds,
      fetchImpl: (async (url: string) => {
        if (String(url).includes('projection-owner')) {
          return new Response(JSON.stringify({
            originServerId: 'srv-remote',
            scope: 'project_shared',
            enterpriseId: 'ent-1',
            workspaceId: null,
            userId: 'user-1',
            projectId: 'repo-1',
          }), { status: 200 });
        }
        invalidateSharedMemoryAcl();
        return new Response(JSON.stringify({ status: 'ok', projectionId: 'shared-p2', sourceEventCount: 1, sources: [{ eventId: 'e1', content: 'STALE SOURCE' }] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(step2Aborted).toMatchObject({ status: 'error' });

    // 4. Online shared list_memory_summaries queries POST /api/shared-context/memory/search with scope='project_shared',
    // preserves server scope, and isolates scoped invalidation by actor+scope without disrupting unrelated actors/personal requests.
    const sharedFetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toContain('/api/shared-context/memory/search');
      const parsedBody = JSON.parse(String(init?.body ?? '{}'));
      expect(parsedBody).toMatchObject({ mode: 'list', scope: 'project_shared', projectId: 'repo-1' });
      return new Response(JSON.stringify({
        results: [{
          id: 'cloud-shared-list-1',
          scope: 'project_shared',
          class: 'recent_summary',
          projectionClass: 'recent_summary',
          preview: 'Online shared summary hit',
          originServerId: 'srv-remote',
          projectId: 'repo-1',
          updatedAt: 999,
        }],
      }), { status: 200 });
    });
    const onlineSharedList = await listMcpMemorySummaries(
      {
        namespace: { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'repo-1', userId: 'user-a' },
        repo: 'repo-1',
        userId: 'user-a',
      },
      { fetchImpl: sharedFetch as unknown as typeof fetch, credentials: creds },
    );
    expect(onlineSharedList.items).toHaveLength(1);
    expect(onlineSharedList.items[0]).toMatchObject({
      projectionId: 'cloud-shared-list-1',
      scope: 'project_shared',
      source: 'cloud',
    });

    // Scoped invalidation for user-a + project_shared aborts user-a's in-flight shared request while leaving user-b's epoch intact
    let abortCountUserA = 0;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((res) => { markFetchStarted = res; });
    const delayedSharedFetch = vi.fn((_url: string, init?: RequestInit) => {
      markFetchStarted();
      return new Promise<Response>((resolve) => {
        init?.signal?.addEventListener('abort', () => {
          abortCountUserA += 1;
          resolve(new Response(JSON.stringify({ results: [] }), { status: 500 }));
        }, { once: true });
        setTimeout(() => {
          resolve(new Response(JSON.stringify({ results: [] }), { status: 200 }));
        }, 60);
      });
    });
    const userAPromise = listMcpMemorySummaries(
      { namespace: { scope: 'project_shared', projectId: 'repo-1', userId: 'user-a' }, repo: 'repo-1', userId: 'user-a' },
      { fetchImpl: delayedSharedFetch as unknown as typeof fetch, credentials: creds },
    );
    await fetchStarted;
    invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-a', scope: 'project_shared' });
    const userAResult = await userAPromise;
    expect(abortCountUserA).toBe(1);
    expect(userAResult.items).toEqual([]);

    // 6. Round 3 P0 #8: goLocal re-verifies cloud AFTER reading local SQLite; retiring between step 1 & step 2 fails closed.
    // Also direct memoryGetSources refuses shared local projection without verifiedSharedSourceRead.
    const { createMemoryToolCaller, memoryGetSources } = await import('../../src/context/memory-read-tools.js');
    const sharedProjDir = await createIsolatedSharedContextDb('phase1-p0-8-raw');
    const serverCfgPath = join(sharedProjDir, 'server.json');
    writeFileSync(serverCfgPath, JSON.stringify({ userId: 'user-1' }), 'utf8');
    vi.stubEnv('IMCODES_SERVER_CONFIG_PATH', serverCfgPath);
    try {
      const localShared = writeProcessedProjection({
        namespace: { scope: 'project_shared', projectId: 'repo-1', enterpriseId: 'ent-1', workspaceId: 'ws-1', userId: 'user-1' },
        class: 'durable_memory_candidate',
        sourceEventIds: ['evt-raw-1'],
        summary: 'Shared raw projection',
        content: { text: 'raw secret' },
        updatedAt: Date.now(),
      });
      const localSharedCaller = createMemoryToolCaller({ ...sharedCaller, namespace: localShared.namespace });
      const directDenied = await memoryGetSources(
        { projectionId: localShared.id },
        localSharedCaller,
      );
      expect(directDenied.sources).toEqual([]);
      const verifiedAllowed = await memoryGetSources(
        { projectionId: localShared.id },
        localSharedCaller,
        { verifiedSharedSourceRead: true },
      );
      expect(verifiedAllowed.sources).toHaveLength(1);

      let ownerCheckCall = 0;
      const raceRes = await getMemorySourcesOrchestrated(localShared.id, sharedCaller, {
        loadCredentials: async () => creds,
        getLocalProjectionScope: async () => 'project_shared',
        localGetSources: (async () => ({
          projectionId: localShared.id,
          sourceEventCount: 1,
          sources: [{ eventId: 'evt-raw-1', status: 'ok', content: 'raw event content' }],
        })) as never,
        fetchImpl: (async () => {
          ownerCheckCall += 1;
          if (ownerCheckCall === 1) {
            return new Response(JSON.stringify({
              originServerId: creds.serverId,
              scope: 'project_shared',
              enterpriseId: 'ent-1',
              workspaceId: null,
              userId: 'user-1',
              projectId: 'repo-1',
            }), { status: 200 });
          }
          // Retired in cloud right before returning local raw sources -> 404
          return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
        }) as unknown as typeof fetch,
      });
      expect(raceRes).toMatchObject({ status: 'error' });
      expect(ownerCheckCall).toBe(2);
    } finally {
      await cleanupIsolatedSharedContextDb(sharedProjDir);
    }

    // 7. Round 5 P0 #3: Atomic single-op shared supersede:
    //   - Probing old server without `atomicSupersedeSupported: true` fails closed BEFORE local/remote writes or pendingProjectionIds queueing.
    //   - Atomic 403 rejection fails without /retire fallback or orphan writes.
    //   - Lost-ACK deterministic retry reuses exact same projection ID and converges cleanly without queueing into pendingProjectionIds.
    const { createMemoryMcpToolHandlers } = await import('../../src/daemon/memory-mcp-tools.js');
    const { registerMemoryShortRef, resetMemoryShortRefsForTests } = await import('../../src/context/memory-short-ref.js');
    const supersedeDbDir = await createIsolatedSharedContextDb('phase1-p0-4-supersede');
    resetMemoryShortRefsForTests();
    try {
      const oldSharedProj = writeProcessedProjection({
        namespace: { scope: 'project_shared', projectId: 'repo-1', enterpriseId: 'ent-1', workspaceId: 'ws-1', userId: 'user-1' },
        class: 'durable_memory_candidate',
        sourceEventIds: ['evt-old-1'],
        summary: 'Old shared observation to supersede',
        content: { text: 'Old shared text' },
        updatedAt: Date.now(),
      });
      const oldRef = registerMemoryShortRef({
        kind: 'projection',
        id: oldSharedProj.id,
        namespace: oldSharedProj.namespace,
      });

      // 8a. Older server returning 404 on /shared-context/supersede: zero /processed writes, zero /retire, zero local rows, zero pendingProjectionIds!
      const oldServerCalls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        oldServerCalls.push(url);
        if (url.endsWith('/shared-context/supersede')) {
          return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        }
        throw new Error(`unexpected call against old server: ${url}`);
      }) as unknown as typeof fetch);

      const handlers = createMemoryMcpToolHandlers({
        userId: 'user-1',
        namespace: oldSharedProj.namespace,
        sessionName: 'deck_sub_test',
        projectName: 'repo-1',
        projectRoot: '/tmp/repo-1',
        serverId: 'srv-1',
        providerId: null,
        transport: 'stdio',
        isParticipantTurn: false,
      }, {
        memorySearchOptions: { loadCredentials: async () => creds },
      });

      const oldServerAborted = await handlers.save_observation({
        content: 'Aborted on legacy server',
        targetScope: 'project_shared',
        replacesRef: oldRef,
      });
      expect(oldServerAborted).toMatchObject({ status: 'error' });
      expect(oldServerCalls).toHaveLength(1);
      expect(oldServerCalls[0]).toContain('/shared-context/supersede');
      expect(listProcessedProjections(oldSharedProj.namespace).map((p) => p.id)).toEqual([oldSharedProj.id]);
      expect(getReplicationState(oldSharedProj.namespace)?.pendingProjectionIds ?? []).toEqual([]);

      // 8b. Counterexample (Round 6 P0 #1):
      // - Conflicting targetScope ('personal' or 'workspace_shared') against a project_shared replacesRef fails closed BEFORE fetch or ANY local write!
      // - Omitted targetScope with a project_shared replacesRef inherits target's shared scope (no private observation fallback!), fails cleanly on server reject, and atomically supersedes on ok!
      oldServerCalls.length = 0;
      const conflictPersonal = await handlers.save_observation({
        content: 'Conflicting personal target',
        targetScope: 'personal',
        replacesRef: oldRef,
      });
      expect(conflictPersonal).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      const conflictOtherShared = await handlers.save_observation({
        content: 'Conflicting workspace_shared target',
        targetScope: 'workspace_shared',
        replacesRef: oldRef,
      });
      expect(conflictOtherShared).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      expect(oldServerCalls).toHaveLength(0);

      // Omitted targetScope hits `/shared-context/supersede` directly; when old server 404s, ZERO private context_observations are left behind!
      const omittedScope404 = await handlers.save_observation({
        content: 'Omitted targetScope aborted on 404 server',
        replacesRef: oldRef,
      });
      expect(omittedScope404).toMatchObject({ status: 'error' });
      expect(oldServerCalls).toHaveLength(1);
      const userPrivateNsRow = ensureContextNamespace({ scope: 'user_private', projectId: 'repo-1', userId: 'user-1' });
      expect(listContextObservations({ namespaceId: userPrivateNsRow.id })).toHaveLength(0);

      // 8c. Supported server (/shared-context/supersede): 403 atomic reject + lost-ACK retry on deterministic ID (with omitted targetScope!)
      const sentSupersedeBodies: Array<{ id: string; supersedeTargetId?: string; scope?: string }> = [];
      let atomicMode: 'reject_403' | 'lost_ack' | 'ok' = 'reject_403';
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/shared-context/supersede')) {
          const payload = JSON.parse(String(init?.body ?? '{}')) as {
            namespace?: { scope?: string };
            projection?: { id: string; supersedeTargetId?: string };
            supersedeTargetId?: string;
          };
          const proj = payload.projection!;
          sentSupersedeBodies.push({
            id: proj.id,
            supersedeTargetId: payload.supersedeTargetId ?? proj.supersedeTargetId,
            scope: payload.namespace?.scope,
          });
          if (atomicMode === 'reject_403') {
            return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
          }
          if (atomicMode === 'lost_ack') {
            throw new Error('ECONNRESET');
          }
          return new Response(JSON.stringify({
            ok: true,
            acceptedIds: [proj.id],
            retiredIds: [payload.supersedeTargetId],
          }), { status: 200 });
        }
        throw new Error(`unexpected non-supersede call: ${url}`);
      }) as unknown as typeof fetch);

      const atomicDenied = await handlers.save_observation({
        content: 'Atomic rejected shared note',
        targetScope: 'project_shared',
        replacesRef: oldRef,
      });
      expect(atomicDenied).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      expect(listProcessedProjections(oldSharedProj.namespace).filter((p) => p.status === 'active').map((p) => p.id)).toContain(oldSharedProj.id);
      expect(getReplicationState(oldSharedProj.namespace)?.pendingProjectionIds ?? []).toEqual([]);

      // First attempt fails due to lost ACK; second attempt sends IDENTICAL deterministic projection ID + target and succeeds (even with omitted targetScope!)
      atomicMode = 'lost_ack';
      const lostAckRes = await handlers.save_observation({
        content: 'Deterministic atomic shared note',
        replacesRef: oldRef,
      });
      expect(lostAckRes).toMatchObject({ status: 'error' });
      expect(getReplicationState(oldSharedProj.namespace)?.pendingProjectionIds ?? []).toEqual([]);
      expect(listProcessedProjections(oldSharedProj.namespace).map((p) => p.id)).toEqual([oldSharedProj.id]);
      expect(listContextObservations({ namespaceId: userPrivateNsRow.id })).toHaveLength(0);

      atomicMode = 'ok';
      const retryAccepted = await handlers.save_observation({
        content: 'Deterministic atomic shared note',
        replacesRef: oldRef,
      });
      expect(retryAccepted).toMatchObject({ status: 'ok', scope: 'project_shared', retiredIds: [oldSharedProj.id] });
      expect(sentSupersedeBodies[1]?.id).toBe(sentSupersedeBodies[2]?.id);
      expect(sentSupersedeBodies[2]?.supersedeTargetId).toBe(oldSharedProj.id);
      expect(sentSupersedeBodies[2]?.scope).toBe('project_shared');
      expect(getReplicationState(oldSharedProj.namespace)?.pendingProjectionIds ?? []).toEqual([]);
      const remainingActiveIds = listProcessedProjections(oldSharedProj.namespace)
        .filter((p) => p.status === 'active')
        .map((p) => p.id);
      expect(remainingActiveIds).not.toContain(oldSharedProj.id);
      expect(remainingActiveIds).toContain((retryAccepted as { projectionId?: string }).projectionId);
    } finally {
      vi.unstubAllGlobals();
      resetMemoryShortRefsForTests();
      await cleanupIsolatedSharedContextDb(supersedeDbDir);
    }
  });

  it('counterexample (Round 4 P0 #6/#7/#8): 2x2 scoped ACL aborts, handleSharedContextAclInvalidated SQLite/cache purge, NULL-safe WS meta check, and forceRefresh live CloudDocs', async () => {
    const {
      createSharedMemoryAclSignal,
      getSharedMemoryAclEpoch,
    } = await import('../../src/daemon/shared-context-acl-state.js');
    const { projectionOwnerCache } = await import('../../src/daemon/memory-projection-owner-cache.js');
    const { handleSharedContextAclInvalidated, handleWebCommand } = await import('../../src/daemon/command-handler.js');
    const { MEMORY_WS } = await import('../../shared/memory-ws.js');

    dbDir = await createIsolatedSharedContextDb('phase1-r4-acl-null-binding');
    __resetSharedMemoryAclStateForTests();

    // 1. P0 #6: 2 actors x 2 scopes x 2 enterprises matrix: invalidating (user-a, project_shared, ent-1) aborts ONLY matching selector
    const sigTarget = createSharedMemoryAclSignal(undefined, { actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-1' });
    const sigDiffActor = createSharedMemoryAclSignal(undefined, { actorUserId: 'user-b', scope: 'project_shared', enterpriseId: 'ent-1' });
    const sigDiffScope = createSharedMemoryAclSignal(undefined, { actorUserId: 'user-a', scope: 'workspace_shared', enterpriseId: 'ent-1' });
    const sigDiffEnt = createSharedMemoryAclSignal(undefined, { actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-2' });
      const beforeOther = {
        actor: getSharedMemoryAclEpoch({ actorUserId: 'user-b', scope: 'project_shared', enterpriseId: 'ent-1' }),
        scope: getSharedMemoryAclEpoch({ actorUserId: 'user-a', scope: 'workspace_shared', enterpriseId: 'ent-1' }),
        ent: getSharedMemoryAclEpoch({ actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-2' }),
      };
      invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-1' });
      expect(sigTarget.signal.aborted).toBe(true);
      expect(sigDiffActor.signal.aborted).toBe(false);
      expect(sigDiffScope.signal.aborted).toBe(false);
      expect(sigDiffEnt.signal.aborted).toBe(false);
      expect(getSharedMemoryAclEpoch({ actorUserId: 'user-b', scope: 'project_shared', enterpriseId: 'ent-1' })).toBe(beforeOther.actor);
      expect(getSharedMemoryAclEpoch({ actorUserId: 'user-a', scope: 'workspace_shared', enterpriseId: 'ent-1' })).toBe(beforeOther.scope);
      expect(getSharedMemoryAclEpoch({ actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-2' })).toBe(beforeOther.ent);
    sigTarget.cleanup();
    sigDiffActor.cleanup();
    sigDiffScope.cleanup();
    sigDiffEnt.cleanup();

    // 2. P0 #6: handleSharedContextAclInvalidated retires shared SQLite projection + clears owner cache while keeping personal rows intact
    const sharedProj = writeProcessedProjection({
      namespace: { scope: 'project_shared', enterpriseId: 'ent-1', workspaceId: 'ws-1', projectId: 'repo-1', userId: 'user-a' },
      class: 'recent_summary',
      sourceEventIds: ['evt-r4-s'],
      summary: 'Retired shared row to purge',
      content: { text: 'Retired shared body' },
    });
    const personalProj = writeProcessedProjection({
      namespace: { scope: 'personal', projectId: 'repo-1', userId: 'user-a' },
      class: 'recent_summary',
      sourceEventIds: ['evt-r4-p'],
      summary: 'Personal row stays intact',
      content: { text: 'Personal body' },
    });
    projectionOwnerCache.set(sharedProj.id, 'srv-self');
    await handleSharedContextAclInvalidated({
      type: 'shared_context.acl_invalidated',
      reason: 'memory_retired',
      memoryId: sharedProj.id,
      projectId: 'repo-1',
      scope: 'project_shared',
      enterpriseId: 'ent-1',
      actorUserId: 'user-a',
    });
    expect(projectionOwnerCache.get(sharedProj.id)).toBeUndefined();
    expect(listProcessedProjections(sharedProj.namespace).map((p) => p.id)).not.toContain(sharedProj.id);
    expect(listProcessedProjections(personalProj.namespace).map((p) => p.id)).toContain(personalProj.id);

    // 3. P0 #7: NULL-safe meta binding on daemon WS handler (expectedWorkspaceId: null vs 'ws-1', shared userId mismatch)
    const wsSharedRow = writeProcessedProjection({
      namespace: { scope: 'project_shared', enterpriseId: 'ent-1', workspaceId: 'ws-1', projectId: 'repo-1', userId: 'user-author' },
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-r4-ws'],
      summary: 'Shared projection in ws-1 by user-author',
      content: { text: 'Confidential raw content', manual: true },
    });
    const sent: Array<Record<string, unknown>> = [];
    const fakeLink = { send: (msg: unknown) => sent.push(msg as Record<string, unknown>), sendBinary: () => {}, isConnected: () => true, close: () => {} };
    handleWebCommand({
      type: MEMORY_WS.GET_SOURCES_REQUEST,
      requestId: 'r4-null-ws',
      projectionId: wsSharedRow.id,
      expectedServerId: 'srv-1',
      expectedProjectId: 'repo-1',
      expectedScope: 'project_shared',
      expectedEnterpriseId: 'ent-1',
      expectedWorkspaceId: null,
      expectedUserId: 'user-author',
    }, fakeLink);
    handleWebCommand({
      type: MEMORY_WS.GET_SOURCES_REQUEST,
      requestId: 'r4-wrong-author',
      projectionId: wsSharedRow.id,
      expectedServerId: 'srv-1',
      expectedProjectId: 'repo-1',
      expectedScope: 'project_shared',
      expectedEnterpriseId: 'ent-1',
      expectedWorkspaceId: 'ws-1',
      expectedUserId: 'user-other',
    }, fakeLink);
    handleWebCommand({
      type: MEMORY_WS.GET_SOURCES_REQUEST,
      requestId: 'r4-exact-match',
      projectionId: wsSharedRow.id,
      expectedServerId: 'srv-1',
      expectedProjectId: 'repo-1',
      expectedScope: 'project_shared',
      expectedEnterpriseId: 'ent-1',
      expectedWorkspaceId: 'ws-1',
      expectedUserId: 'user-author',
    }, fakeLink);
    for (let i = 0; i < 15; i += 1) await new Promise((r) => setImmediate(r));
    expect(sent.find((r) => r.requestId === 'r4-null-ws')?.sourceEventCount).toBe(0);
    expect(sent.find((r) => r.requestId === 'r4-wrong-author')?.sourceEventCount).toBe(0);
    expect(sent.find((r) => r.requestId === 'r4-exact-match')?.sourceEventCount).toBe(1);
  });

  it('counterexample (Round 6 P0 #2 & #3): workspaceId:null vs omitted purge isolation and initiator-agnostic reader invalidation', async () => {
    const { handleSharedContextAclInvalidated } = await import('../../src/daemon/command-handler.js');
    const { createSharedMemoryAclSignal } = await import('../../src/daemon/shared-context-acl-state.js');
    dbDir = await createIsolatedSharedContextDb('phase1-r6-unit-a-purge-and-reader-acl');
    __resetSharedMemoryAclStateForTests();

      // 1. Existing concrete workspace purge preserves other workspaces, users, and personal
      const targetNs = { scope: 'project_shared' as const, projectId: 'repo-1', enterpriseId: 'ent-1', workspaceId: 'ws-1', userId: 'user-a' };
      const nullWsNs = { scope: 'project_shared' as const, projectId: 'repo-1', enterpriseId: 'ent-1', userId: 'user-b' };
      const otherWsNs = { scope: 'project_shared' as const, projectId: 'repo-1', enterpriseId: 'ent-1', workspaceId: 'ws-other', userId: 'user-a' };
      const otherUserNs = { scope: 'project_shared' as const, projectId: 'repo-1', enterpriseId: 'ent-1', workspaceId: 'ws-1', userId: 'user-b' };
      const personalNs = { scope: 'personal' as const, projectId: 'repo-1', userId: 'user-a' };

      const targetProj = writeProcessedProjection({
        namespace: targetNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-target'],
        summary: 'Target shared projection to purge',
        content: { text: 'Target shared secret' },
        updatedAt: Date.now(),
      });
      const targetNsRow = ensureContextNamespace(targetNs);
      writeContextObservation({
        namespaceId: targetNsRow.id,
        scope: 'project_shared',
        class: 'note',
        origin: 'user_note',
        fingerprint: 'obs-target-direct',
        content: { text: 'Direct shared observation to purge' },
        sourceEventIds: ['e-target-obs'],
      });
      const nullWsProj = writeProcessedProjection({
        namespace: nullWsNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-null-ws'],
        summary: 'Repo-level NULL workspace projection',
        content: { text: 'NULL workspace shared' },
        updatedAt: Date.now(),
      });
      const nullWsNsRow = ensureContextNamespace(nullWsNs);
      writeContextObservation({
        namespaceId: nullWsNsRow.id,
        scope: 'project_shared',
        class: 'note',
        origin: 'user_note',
        fingerprint: 'obs-null-ws-direct',
        content: { text: 'Repo-level NULL workspace obs' },
        sourceEventIds: ['e-null-ws-obs'],
      });
      const otherWsProj = writeProcessedProjection({
        namespace: otherWsNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-ws2'],
        summary: 'Other workspace shared projection kept',
        content: { text: 'Other workspace kept' },
        updatedAt: Date.now(),
      });
      const otherUserProj = writeProcessedProjection({
        namespace: otherUserNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-u2'],
        summary: 'Other user shared projection kept',
        content: { text: 'Other user kept' },
        updatedAt: Date.now(),
      });
      const personalProj = writeProcessedProjection({
        namespace: personalNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-pers'],
        summary: 'Personal projection always kept',
        content: { text: 'Personal kept' },
        updatedAt: Date.now(),
      });

      await handleSharedContextAclInvalidated({
        scope: 'project_shared',
        enterpriseId: 'ent-1',
        workspaceId: 'ws-1',
        projectId: 'repo-1',
        actorUserId: 'user-a',
      });

      expect(listProcessedProjections(targetNs)).toHaveLength(0);
      expect(listContextObservations({ namespaceId: targetNsRow.id })).toHaveLength(0);
      expect(listProcessedProjections(nullWsNs).map((p) => p.id)).toEqual([nullWsProj.id]);
      expect(listProcessedProjections(otherWsNs).map((p) => p.id)).toEqual([otherWsProj.id]);
      expect(listProcessedProjections(otherUserNs).map((p) => p.id)).toEqual([otherUserProj.id]);
      expect(listProcessedProjections(personalNs).map((p) => p.id)).toEqual([personalProj.id]);

      // 2. Round 6 P0 #2: Explicit `workspaceId: null` purges ONLY `workspace_id IS NULL` rows & observations, keeping concrete `workspace_id` rows intact!
      await handleSharedContextAclInvalidated({
        reason: 'project_removed',
        scope: 'project_shared',
        enterpriseId: 'ent-1',
        workspaceId: null,
        projectId: 'repo-1',
      });
      expect(listProcessedProjections(nullWsNs)).toHaveLength(0);
      expect(listContextObservations({ namespaceId: nullWsNsRow.id })).toHaveLength(0);
      expect(listProcessedProjections(otherWsNs).map((p) => p.id)).toEqual([otherWsProj.id]);
      expect(listProcessedProjections(otherUserNs).map((p) => p.id)).toEqual([otherUserProj.id]);
      expect(listProcessedProjections(personalNs).map((p) => p.id)).toEqual([personalProj.id]);

      // Removing memoryId=personalProj.id via shared invalidation never deletes personal
      await handleSharedContextAclInvalidated({
        scope: 'personal',
        projectId: 'repo-1',
        actorUserId: 'user-a',
      });
      expect(listProcessedProjections(personalNs).map((p) => p.id)).toEqual([personalProj.id]);

      // 3. Round 6 P0 #2 (omitted workspaceId) + P0 #3 (admin retirement WITHOUT actorUserId aborts Reader B):
      // Re-seed rows across ws-other and NULL workspace for user-a, plus an active reader signal for user-b!
      const reAddedOtherWs = writeProcessedProjection({
        namespace: otherWsNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-ws2-re'],
        summary: 'Other workspace re-added',
        content: { text: 'Other workspace secret' },
        updatedAt: Date.now(),
      });
      const readerBSignal = createSharedMemoryAclSignal({
        actorUserId: 'user-b',
        scope: 'project_shared',
        enterpriseId: 'ent-1',
      });
      expect(readerBSignal.signal.aborted).toBe(false);

      // Admin (`user-admin`) retired/deleted an entry: server omits `actorUserId`, so Reader B's in-flight read aborts AND B's cached projection purges!
      await handleSharedContextAclInvalidated({
        reason: 'enterprise_memory_deleted',
        memoryId: otherUserProj.id,
        scope: 'project_shared',
        enterpriseId: 'ent-1',
        workspaceId: 'ws-1',
        projectId: 'repo-1',
      });
      expect(readerBSignal.signal.aborted).toBe(true);
      expect(listProcessedProjections(otherUserNs)).toHaveLength(0);

      // Confirming `fullEnterpriseRevoked: true` on enterprise membership revocation (`actorUserId: 'user-a'`) purges ALL workspaces for user-a while keeping personal!
      await handleSharedContextAclInvalidated({
        reason: 'enterprise_membership_changed',
        enterpriseId: 'ent-1',
        actorUserId: 'user-a',
        fullEnterpriseRevoked: true,
      });
      expect(listProcessedProjections(otherWsNs)).toHaveLength(0);
      expect(listProcessedProjections(personalNs).map((p) => p.id)).toEqual([personalProj.id]);
      void targetProj;
      void reAddedOtherWs;

      // 4. Round 7 P0 #2 counterexample (two workspaces under same enterprise for same actor):
      //    - Ambiguous / cacheOnly membership change aborts in-flight reads & caches WITHOUT deleting still-authorized workspaces or pending queue.
      //    - Scoped revocation (`workspaceId: 'ws-revoked'`) purges ONLY 'ws-revoked' (projections, observations, pending queue) while preserving 'ws-kept' observations & pending queue.
      //    - Authoritative HTTP 403 during pending replication purges ONLY the denied workspace while keeping 'ws-kept' replicating.
      const { replicatePendingProcessedContext } = await import('../../src/context/processed-context-replication.js');
      const { getReplicationState: getRepl, setReplicationState: setRepl } = await import('../../src/store/context-store.js');

      const subReaderRevokedNs = { scope: 'project_shared' as const, projectId: 'repo-revoked', enterpriseId: 'ent-a', workspaceId: 'ws-revoked', userId: 'sub-reader' };
      const subReaderKeptNs = { scope: 'project_shared' as const, projectId: 'repo-kept', enterpriseId: 'ent-a', workspaceId: 'ws-kept', userId: 'sub-reader' };
      const otherMemberEntANs = { scope: 'project_shared' as const, projectId: 'repo-revoked', enterpriseId: 'ent-a', workspaceId: 'ws-revoked', userId: 'other-member' };
      const subReaderEntZNs = { scope: 'project_shared' as const, projectId: 'repo-z', enterpriseId: 'ent-z', workspaceId: 'ws-z', userId: 'sub-reader' };

      const subRevokedNsRow = ensureContextNamespace(subReaderRevokedNs);
      const subKeptNsRow = ensureContextNamespace(subReaderKeptNs);
      const subRevokedProj = writeProcessedProjection({
        namespace: subReaderRevokedNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-sub-revoked'],
        summary: 'Sub-reader ws-revoked row',
        content: { text: 'Sub-reader ws-revoked secret' },
        updatedAt: Date.now(),
      });
      const subKeptProj = writeProcessedProjection({
        namespace: subReaderKeptNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-sub-kept'],
        summary: 'Sub-reader ws-kept row',
        content: { text: 'Sub-reader ws-kept intact' },
        updatedAt: Date.now(),
      });
      writeContextObservation({
        namespaceId: subRevokedNsRow.id,
        scope: 'project_shared',
        class: 'note',
        origin: 'user_note',
        fingerprint: 'obs-sub-revoked',
        content: { text: 'Revoked dept observation' },
        sourceEventIds: ['e-sub-revoked-obs'],
        createdAt: Date.now(),
      });
      writeContextObservation({
        namespaceId: subKeptNsRow.id,
        scope: 'project_shared',
        class: 'note',
        origin: 'user_note',
        fingerprint: 'obs-sub-kept',
        content: { text: 'Kept dept observation' },
        sourceEventIds: ['e-sub-kept-obs'],
        createdAt: Date.now(),
      });
      setRepl(subReaderRevokedNs, { pendingProjectionIds: [subRevokedProj.id] });
      setRepl(subReaderKeptNs, { pendingProjectionIds: [subKeptProj.id] });

      const keptOtherMember = writeProcessedProjection({
        namespace: otherMemberEntANs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-other-ent-a'],
        summary: 'Other-member ent-a row',
        content: { text: 'Other-member ent-a secret' },
        updatedAt: Date.now(),
      });
      const keptSubReaderEntZ = writeProcessedProjection({
        namespace: subReaderEntZNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-sub-ent-z'],
        summary: 'Sub-reader ent-z row',
        content: { text: 'Sub-reader ent-z secret' },
        updatedAt: Date.now(),
      });
      const keptObsIdsBefore = listContextObservations({ namespaceId: subKeptNsRow.id }).map((o) => o.id);
      expect(keptObsIdsBefore).toHaveLength(2);

      // A) Partial/ambiguous membership invalidation without workspace/fullEnterpriseRevoked aborts in-flight read ONLY; keeps persistent rows & pending queue intact
      const subSigEntA = createSharedMemoryAclSignal({ enterpriseId: 'ent-a', actorUserId: 'sub-reader' });
      const otherSigEntA = createSharedMemoryAclSignal({ enterpriseId: 'ent-a', actorUserId: 'other-member' });
      const subSigEntZ = createSharedMemoryAclSignal({ enterpriseId: 'ent-z', actorUserId: 'sub-reader' });
      await handleSharedContextAclInvalidated({
        reason: 'enterprise_membership_changed',
        enterpriseId: 'ent-a',
        actorUserId: 'sub-reader',
        cacheOnly: true,
      });
      expect(subSigEntA.signal.aborted).toBe(true);
      expect(otherSigEntA.signal.aborted).toBe(false);
      expect(subSigEntZ.signal.aborted).toBe(false);
      expect(listProcessedProjections(subReaderRevokedNs).map((p) => p.id)).toEqual([subRevokedProj.id]);
      expect(listProcessedProjections(subReaderKeptNs).map((p) => p.id)).toEqual([subKeptProj.id]);
      expect(getRepl(subReaderKeptNs)?.pendingProjectionIds).toEqual([subKeptProj.id]);

      // B) Scoped revocation of `ws-revoked` purges ONLY `ws-revoked` (projections, observations, pending queue) while `ws-kept` observations & queue stay intact!
      await handleSharedContextAclInvalidated({
        reason: 'enterprise_membership_changed',
        enterpriseId: 'ent-a',
        workspaceId: 'ws-revoked',
        actorUserId: 'sub-reader',
      });
      expect(listProcessedProjections(subReaderRevokedNs)).toHaveLength(0);
      expect(listContextObservations({ namespaceId: subRevokedNsRow.id })).toHaveLength(0);
      expect(getRepl(subReaderRevokedNs)?.pendingProjectionIds ?? []).toEqual([]);
      expect(listProcessedProjections(subReaderKeptNs).map((p) => p.id)).toEqual([subKeptProj.id]);
      expect(listContextObservations({ namespaceId: subKeptNsRow.id }).map((o) => o.id)).toEqual(keptObsIdsBefore);
      expect(getRepl(subReaderKeptNs)?.pendingProjectionIds).toEqual([subKeptProj.id]);
      expect(listProcessedProjections(otherMemberEntANs).map((p) => p.id)).toEqual([keptOtherMember.id]);
      expect(listProcessedProjections(subReaderEntZNs).map((p) => p.id)).toEqual([keptSubReaderEntZ.id]);

      // C) Production shared-host background 403 (`shared_host_daemon_authority_required`) preserves local observations & pending queue; subsequent authorized turn retries cleanly
      const subSharedHostNs = { scope: 'project_shared' as const, projectId: 'repo-shared-host-retry', enterpriseId: 'ent-a', workspaceId: 'ws-shared-retry', userId: 'sub-reader' };
      const subSharedHostNsRow = ensureContextNamespace(subSharedHostNs);
      const subSharedHostProj = writeProcessedProjection({
        namespace: subSharedHostNs,
        class: 'durable_memory_candidate',
        sourceEventIds: ['e-sub-shared-retry'],
        summary: 'Sub-reader shared-host pending row',
        content: { text: 'Retained across shared_host_daemon_authority_required 403' },
        updatedAt: Date.now(),
      });
      writeContextObservation({
        namespaceId: subSharedHostNsRow.id,
        scope: 'project_shared',
        class: 'note',
        origin: 'user_note',
        fingerprint: 'obs-sub-shared-retry',
        content: { text: 'Retained shared-host observation' },
        sourceEventIds: ['e-sub-shared-retry-obs'],
        createdAt: Date.now(),
      });
      const sharedHostObsBefore = listContextObservations({ namespaceId: subSharedHostNsRow.id }).map((o) => o.id);
      expect(sharedHostObsBefore.length).toBeGreaterThanOrEqual(1);
      setRepl(subSharedHostNs, { pendingProjectionIds: [subSharedHostProj.id] });

      let allowAuthorizedTurn = false;
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { namespace?: { workspaceId?: string } };
        if (body.namespace?.workspaceId === 'ws-shared-retry' && !allowAuthorizedTurn) {
          return new Response(
            JSON.stringify({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' }),
            { status: 403 },
          );
        }
        const sentId = body.namespace?.workspaceId === 'ws-shared-retry' ? subSharedHostProj.id : subKeptProj.id;
        return new Response(JSON.stringify({ ok: true, projectionCount: 1, acceptedIds: [sentId] }), { status: 200 });
      }) as unknown as typeof fetch);

      // Background lifecycle tick without turn authority gets 403 shared_host_daemon_authority_required -> MUST keep observations, projections & pending queue!
      const bgFailed = await replicatePendingProcessedContext(
        { workerUrl: 'https://cloud.example.test', serverId: 'srv-1', token: 'tok-1' },
        [subSharedHostNs],
      );
      expect(bgFailed.replicatedNamespaces).toBe(0);
      expect(bgFailed.failures).toHaveLength(1);
      expect(listProcessedProjections(subSharedHostNs).map((p) => p.id)).toEqual([subSharedHostProj.id]);
      expect(listContextObservations({ namespaceId: subSharedHostNsRow.id }).map((o) => o.id)).toEqual(sharedHostObsBefore);
      expect(getRepl(subSharedHostNs)?.pendingProjectionIds).toEqual([subSharedHostProj.id]);

      // Subsequent authorized turn succeeds & drains queue cleanly
      allowAuthorizedTurn = true;
      const retryOk = await replicatePendingProcessedContext(
        { workerUrl: 'https://cloud.example.test', serverId: 'srv-1', token: 'tok-1' },
        [subSharedHostNs, subReaderKeptNs],
      );
      expect(retryOk.replicatedNamespaces).toBe(2);
      expect(retryOk.failures).toEqual([]);
      expect(getRepl(subSharedHostNs)?.pendingProjectionIds ?? []).toEqual([]);
      expect(getRepl(subReaderKeptNs)?.pendingProjectionIds ?? []).toEqual([]);
      expect(listProcessedProjections(subSharedHostNs).map((p) => p.id)).toEqual([subSharedHostProj.id]);
      expect(listContextObservations({ namespaceId: subSharedHostNsRow.id }).map((o) => o.id)).toEqual(sharedHostObsBefore);
      expect(listProcessedProjections(subReaderKeptNs).map((p) => p.id)).toEqual([subKeptProj.id]);
      expect(listContextObservations({ namespaceId: subKeptNsRow.id }).map((o) => o.id)).toEqual(keptObsIdsBefore);
  });
});
