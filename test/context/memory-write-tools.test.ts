import { describe, expect, it, vi } from 'vitest';
import type { ContextNamespace } from '../../shared/context-types.js';
import { PREFERENCE_MAX_BYTES } from '../../shared/preference-ingest.js';
import { MEMORY_MCP_CAPS } from '../../shared/memory-mcp-contracts.js';
import { createMemoryToolCaller } from '../../src/context/memory-read-tools.js';
import { saveObservation, savePreference } from '../../src/context/memory-write-tools.js';
import type { ContextNamespaceRow, ContextObservationRow } from '../../src/store/context-store.js';

function namespaceRow(overrides: Partial<ContextNamespaceRow> = {}): ContextNamespaceRow {
  return {
    id: 'ns-1',
    localTenant: 'local',
    scope: 'user_private',
    key: 'scope:user_private/user:user-1',
    visibility: 'private',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function observationRow(overrides: Partial<ContextObservationRow> = {}): ContextObservationRow {
  return {
    id: 'obs-1',
    namespaceId: 'ns-1',
    scope: 'user_private',
    class: 'note',
    origin: 'agent_learned',
    fingerprint: 'fp',
    content: {},
    textHash: 'hash',
    sourceEventIds: [],
    state: 'candidate',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('memory MCP write tools', () => {
  const namespace: ContextNamespace = { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' };
  const caller = createMemoryToolCaller({
    userId: 'user-1',
    namespace,
    sourceSessionName: 'deck_sub_worker',
    sourceProjectName: 'proj',
    sourceServerId: 'srv-1',
  });

  it('saves observations with fixed identity fields and computed fingerprint', async () => {
    const ensureContextNamespace = vi.fn(() => namespaceRow());
    const writeContextObservation = vi.fn((input) => observationRow({
      id: 'obs-1',
      fingerprint: input.fingerprint,
      content: input.content,
      sourceEventIds: input.sourceEventIds ?? [],
    }));

    const result = await saveObservation({
      content: 'Use the MCP caller boundary',
      tags: ['mcp'],
      turnId: 'turn-1',
      userId: 'mallory',
      namespace: { scope: 'org_shared' },
      scope: 'project_shared',
      state: 'active',
      origin: 'user_note',
      fingerprint: 'forged',
      sourceSessionName: 'deck_sub_forged',
      sourceProjectName: 'other',
      sourceServerId: 'srv-forged',
      projectRoot: '/tmp/secret',
    }, caller, { ensureContextNamespace, writeContextObservation, now: () => 123 });

    expect(result).toMatchObject({ status: 'ok', observationId: 'obs-1', state: 'candidate' });
    expect(ensureContextNamespace).toHaveBeenCalledWith({
      scope: 'user_private',
      projectId: 'github.com/acme/repo',
      userId: 'user-1',
    }, 123);
    expect(writeContextObservation).toHaveBeenCalledWith(expect.objectContaining({
      namespaceId: 'ns-1',
      scope: 'user_private',
      class: 'note',
      origin: 'agent_learned',
      state: 'candidate',
      sourceEventIds: ['turn-1'],
      content: expect.objectContaining({
        text: 'Use the MCP caller boundary',
        tags: ['mcp'],
        ownerUserId: 'user-1',
        sourceSessionName: 'deck_sub_worker',
        sourceProjectName: 'proj',
        sourceServerId: 'srv-1',
      }),
    }));
    expect(writeContextObservation.mock.calls[0][0].fingerprint).not.toBe('forged');
    expect(JSON.stringify(writeContextObservation.mock.calls[0][0])).not.toContain('mallory');
    expect(JSON.stringify(writeContextObservation.mock.calls[0][0])).not.toContain('deck_sub_forged');
    expect(JSON.stringify(writeContextObservation.mock.calls[0][0])).not.toContain('/tmp/secret');
  });

  it('rejects observation caps before persistence', async () => {
    const writeContextObservation = vi.fn();
    const oversized = 'a'.repeat(MEMORY_MCP_CAPS.OBSERVATION_CONTENT_MAX_BYTES + 1);
    expect(await saveObservation({ content: oversized }, caller, { writeContextObservation })).toMatchObject({
      status: 'error',
      reason: 'write_quota_exceeded',
    });
    expect(await saveObservation({ content: 'ok', tags: Array.from({ length: 9 }, (_, index) => `t${index}`) }, caller, { writeContextObservation })).toMatchObject({
      reason: 'write_quota_exceeded',
    });
    expect(await saveObservation({ content: 'ok', tags: ['x'.repeat(65)] }, caller, { writeContextObservation })).toMatchObject({
      reason: 'write_quota_exceeded',
    });
    expect(writeContextObservation).not.toHaveBeenCalled();
  });

  it('rejects agent observations when the caller has no project scope', async () => {
    const scopedOutCaller = createMemoryToolCaller({
      userId: 'user-1',
      namespace: { scope: 'personal', userId: 'user-1' },
    });
    const writeContextObservation = vi.fn();

    expect(await saveObservation({ content: 'projectless observation' }, scopedOutCaller, { writeContextObservation })).toMatchObject({
      status: 'error',
      reason: 'scope_forbidden',
    });
    expect(writeContextObservation).not.toHaveBeenCalled();
  });

  it('routes explicit targetScope=project_shared to shared projection write & replication without tripping forbidden scope firewall', async () => {
    const sharedCaller = createMemoryToolCaller({
      userId: 'user-1',
      sourceSessionName: 'deck_sub_worker',
      sourceProjectName: 'proj',
      sourceServerId: 'srv-1',
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
        workspaceId: 'ws-1',
        userId: 'user-1',
      },
    });
    const writeProcessedProjection = vi.fn((input) => ({
      id: input.id ?? 'proj-shared-1',
      namespace: input.namespace,
      scope: input.namespace.scope,
      class: input.class,
      sourceEventIds: input.sourceEventIds,
      summary: input.summary,
      content: input.content,
      createdAt: input.createdAt ?? 100,
      updatedAt: input.updatedAt ?? 100,
      hitCount: 0,
    }));
    const replicateSharedDirect = vi.fn(async (_creds, payload) => ({
      acceptedIds: [payload.projection.id],
      retiredIds: [],
    }));
    const result = await saveObservation(
      { content: 'Shared architectural decision', targetScope: 'project_shared', tags: ['arch'] },
      sharedCaller,
      {
        writeProcessedProjection,
        replicateSharedDirect,
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-1', token: 'tok-1' }),
      },
    );
    expect(result).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
    expect(replicateSharedDirect).toHaveBeenCalledTimes(1);
    const replicatedProjId = replicateSharedDirect.mock.calls[0]![1].projection.id;
    expect(result).toMatchObject({ projectionId: replicatedProjId });
    expect(writeProcessedProjection).toHaveBeenCalledWith(expect.objectContaining({
      id: replicatedProjId,
      namespace: expect.objectContaining({
        scope: 'project_shared',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
        workspaceId: 'ws-1',
      }),
    }));

    // Offline / no-credentials shared save MUST fail closed and NEVER write local 'active' projection
    const offlineWriteSpy = vi.fn();
    const offline = await saveObservation(
      { content: 'Offline shared attempt', targetScope: 'project_shared' },
      sharedCaller,
      {
        writeProcessedProjection: offlineWriteSpy,
        loadCredentials: async () => null,
      },
    );
    expect(offline).toMatchObject({ status: 'error' });
    expect(offlineWriteSpy).not.toHaveBeenCalled();

    // Unconfirmed replication (acceptedIds omits id) must fail closed BEFORE any local SQLite write
    const unconfirmedWriteSpy = vi.fn();
    const unconfirmed = await saveObservation(
      { content: 'Unconfirmed shared write', targetScope: 'project_shared' },
      sharedCaller,
      {
        writeProcessedProjection: unconfirmedWriteSpy,
        replicateSharedDirect: vi.fn(async () => ({
          acceptedIds: [],
          retiredIds: [],
        })),
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-1', token: 'tok-1' }),
      },
    );
    expect(unconfirmed).toMatchObject({ status: 'error' });
    expect(unconfirmedWriteSpy).not.toHaveBeenCalled();

    const deniedWriteSpy = vi.fn();
    const denied = await saveObservation(
      { content: 'Denied shared decision', targetScope: 'workspace_shared' },
      sharedCaller,
      {
        writeProcessedProjection: deniedWriteSpy,
        replicateSharedDirect: vi.fn(async () => {
          throw new Error('processed_remote_replication_failed:403:forbidden');
        }),
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-1', token: 'tok-1' }),
      },
    );
    expect(denied).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(deniedWriteSpy).not.toHaveBeenCalled();
  });

  it('counterexample (Round 3 P0): converges duplicate/lost-ACK shared saves to one projection ID, merges sourceEventIds, and isolates projection IDs across publishing hosts', async () => {
    const baseNamespace: ContextNamespace = {
      scope: 'personal',
      projectId: 'github.com/acme/repo',
      enterpriseId: 'ent-1',
      workspaceId: 'ws-1',
      userId: 'user-1',
    };
    const callerHostA = createMemoryToolCaller({
      userId: 'user-1',
      sourceSessionName: 'deck_sub_worker',
      sourceProjectName: 'proj',
      sourceServerId: 'srv-host-a',
      namespace: baseNamespace,
    });
    const callerHostB = createMemoryToolCaller({
      userId: 'user-1',
      sourceSessionName: 'deck_sub_worker',
      sourceProjectName: 'proj',
      sourceServerId: 'srv-host-b',
      namespace: baseNamespace,
    });

    const localStore = new Map<string, any>();
    const writeProcessedProjection = vi.fn((input) => {
      const existing = input.id ? localStore.get(input.id) : undefined;
      const merged = existing
        ? Array.from(new Set([...existing.sourceEventIds, ...input.sourceEventIds]))
        : input.sourceEventIds;
      const row = {
        id: input.id,
        namespace: input.namespace,
        scope: input.namespace.scope,
        class: input.class,
        sourceEventIds: merged,
        summary: input.summary,
        content: input.content,
        createdAt: existing?.createdAt ?? input.createdAt ?? 100,
        updatedAt: input.updatedAt ?? 100,
        hitCount: 0,
      };
      localStore.set(row.id, row);
      return row;
    });
    const findPriorSharedProjection = vi.fn(async (_ns: ContextNamespace, summary: string) => {
      for (const row of localStore.values()) {
        if (row.summary === summary) return row;
      }
      return null;
    });

    // 1. Omitted idempotencyKey + lost ACK -> zero local write; retry converges to identical ID
    let dropAck = true;
    const lostAckIds: string[] = [];
    const replicateLostAck = vi.fn(async (_creds: any, payload: any) => {
      lostAckIds.push(payload.projection.id);
      if (dropAck) throw new Error('ECONNRESET');
      return { acceptedIds: [payload.projection.id], retiredIds: [] };
    });
    const lostRes = await saveObservation(
      { content: 'Duplicate & lost-ACK invariant', targetScope: 'project_shared', turnId: 'turn-1' },
      callerHostA,
      {
        writeProcessedProjection,
        findPriorSharedProjection,
        replicateSharedDirect: replicateLostAck,
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-host-a', token: 'tok-a' }),
      },
    );
    expect(lostRes).toMatchObject({ status: 'error' });
    expect(localStore.size).toBe(0);

    dropAck = false;
    const retryRes = await saveObservation(
      { content: 'Duplicate & lost-ACK invariant', targetScope: 'project_shared', turnId: 'turn-1' },
      callerHostA,
      {
        writeProcessedProjection,
        findPriorSharedProjection,
        replicateSharedDirect: replicateLostAck,
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-host-a', token: 'tok-a' }),
      },
    );
    expect(retryRes).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
    expect(lostAckIds[0]).toBe(lostAckIds[1]);

    // 2. Duplicate content without idempotencyKey reuses the exact same projection ID and merges sourceEventIds
    const secondSave = await saveObservation(
      { content: 'Duplicate & lost-ACK invariant', targetScope: 'project_shared', turnId: 'turn-2' },
      callerHostA,
      {
        writeProcessedProjection,
        findPriorSharedProjection,
        replicateSharedDirect: vi.fn(async (_creds, payload) => ({ acceptedIds: [payload.projection.id], retiredIds: [] })),
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-host-a', token: 'tok-a' }),
      },
    );
    expect(secondSave).toMatchObject({
      status: 'ok',
      projectionId: (retryRes as { projectionId: string }).projectionId,
      fingerprint: (retryRes as { fingerprint: string }).fingerprint,
    });
    expect(localStore.get((retryRes as { projectionId: string }).projectionId)?.sourceEventIds).toEqual(['turn-1', 'turn-2']);

    // 3. Two publishing hosts with identical user, scope, content, AND explicit idempotencyKey produce distinct IDs
    const hostAExplicit = await saveObservation(
      { content: 'Cross-host explicit key note', targetScope: 'project_shared', idempotencyKey: 'shared-k1' },
      callerHostA,
      {
        writeProcessedProjection,
        findPriorSharedProjection: async () => null,
        replicateSharedDirect: vi.fn(async (_creds, payload) => ({ acceptedIds: [payload.projection.id], retiredIds: [] })),
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-host-a', token: 'tok-a' }),
      },
    );
    const hostBExplicit = await saveObservation(
      { content: 'Cross-host explicit key note', targetScope: 'project_shared', idempotencyKey: 'shared-k1' },
      callerHostB,
      {
        writeProcessedProjection,
        findPriorSharedProjection: async () => null,
        replicateSharedDirect: vi.fn(async (_creds, payload) => ({ acceptedIds: [payload.projection.id], retiredIds: [] })),
        loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-host-b', token: 'tok-b' }),
      },
    );
    expect(hostAExplicit).toMatchObject({ status: 'ok' });
    expect(hostBExplicit).toMatchObject({ status: 'ok' });
    expect((hostAExplicit as { projectionId: string }).projectionId).not.toBe(
      (hostBExplicit as { projectionId: string }).projectionId,
    );

    // 4. Concurrent first-publish on same host with different idempotencyKey & casing/whitespace:
    // both read-only lookups see null before first confirm, yet derive the exact same projection ID and merge sources.
    const concurrentStore = new Map<string, any>();
    let lookupArrivals = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    const concurrentFind = vi.fn(async () => {
      lookupArrivals += 1;
      if (lookupArrivals === 2) releaseBarrier();
      await barrier;
      return null;
    });
    const concurrentWrite = vi.fn((input) => {
      const existing = concurrentStore.get(input.id);
      const merged = existing
        ? Array.from(new Set([...existing.sourceEventIds, ...input.sourceEventIds]))
        : input.sourceEventIds;
      const row = {
        id: input.id,
        namespace: input.namespace,
        scope: input.namespace.scope,
        class: input.class,
        sourceEventIds: merged,
        summary: input.summary,
        content: input.content,
        createdAt: existing?.createdAt ?? input.createdAt ?? 100,
        updatedAt: input.updatedAt ?? 100,
        hitCount: 0,
      };
      concurrentStore.set(row.id, row);
      return row;
    });
    const concurrentReplicateIds: string[] = [];
    const concurrentReplicate = vi.fn(async (_creds: any, payload: any) => {
      concurrentReplicateIds.push(payload.projection.id);
      return { acceptedIds: [payload.projection.id], retiredIds: [] };
    });
    const [conc1, conc2] = await Promise.all([
      saveObservation(
        { content: '  Concurrent First Rule  ', targetScope: 'project_shared', idempotencyKey: 'conc-k1' },
        callerHostA,
        {
          writeProcessedProjection: concurrentWrite,
          findPriorSharedProjection: concurrentFind,
          replicateSharedDirect: concurrentReplicate,
          loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-host-a', token: 'tok-a' }),
        },
      ),
      saveObservation(
        { content: 'concurrent first rule', targetScope: 'project_shared', idempotencyKey: 'conc-k2' },
        callerHostA,
        {
          writeProcessedProjection: concurrentWrite,
          findPriorSharedProjection: concurrentFind,
          replicateSharedDirect: concurrentReplicate,
          loadCredentials: async () => ({ workerUrl: 'https://worker.example', serverId: 'srv-host-a', token: 'tok-a' }),
        },
      ),
    ]);
    expect(conc1).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
    expect(conc2).toMatchObject({ status: 'ok', scope: 'project_shared', state: 'active' });
    expect(concurrentReplicateIds[0]).toBe(concurrentReplicateIds[1]);
    expect(concurrentStore.size).toBe(1);
    expect(concurrentStore.get(concurrentReplicateIds[0]!)?.sourceEventIds).toEqual(['conc-k1', 'conc-k2']);
  });

  it('saves preferences through explicit observation writes without @pref parsing authority', async () => {
    const ensureContextNamespace = vi.fn(() => namespaceRow());
    const writeContextObservation = vi.fn((input) => observationRow({
      id: 'pref-1',
      class: input.class,
      origin: input.origin,
      state: input.state,
      fingerprint: input.fingerprint,
      content: input.content,
    }));

    const result = await savePreference({
      text: '@pref: Keep tests focused',
      idempotencyKey: 'pref-key',
      origin: 'agent_learned',
      state: 'candidate',
      sourceSessionName: 'deck_sub_forged',
    }, caller, { ensureContextNamespace, writeContextObservation });

    expect(result).toMatchObject({ status: 'ok', observationId: 'pref-1', state: 'active' });
    expect(ensureContextNamespace).toHaveBeenCalledWith({
      scope: 'user_private',
      userId: 'user-1',
      name: 'preferences',
    }, undefined);
    expect(writeContextObservation).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'user_private',
      class: 'preference',
      origin: 'user_note',
      state: 'active',
      content: expect.objectContaining({
        text: '@pref: Keep tests focused',
        idempotencyKey: 'pref-key',
        sourceSessionName: 'deck_sub_worker',
        sourceProjectName: 'proj',
        sourceServerId: 'srv-1',
      }),
    }));
  });

  it('caps preference text by shared preference max bytes', async () => {
    const writeContextObservation = vi.fn();
    expect(await savePreference({ text: 'a'.repeat(PREFERENCE_MAX_BYTES + 1) }, caller, { writeContextObservation })).toMatchObject({
      status: 'error',
      reason: 'write_quota_exceeded',
    });
    expect(writeContextObservation).not.toHaveBeenCalled();
  });
});
