import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';
import {
  ensureContextNamespace,
  writeContextObservation,
  getContextObservationById,
  getProcessedProjectionById,
  writeProcessedProjection,
  listProcessedProjections,
  listStartupContextObservations,
} from '../../src/store/context-store.js';
import { getContextStoreClient } from '../../src/store/context-store-worker-client.js';
import { registerMemoryShortRef } from '../../src/context/memory-short-ref.js';

describe('save_observation atomic replacesRef and active state', () => {
  let tempDir: string;
  const namespace = { scope: 'personal' as const, projectId: 'repo-test', userId: 'user-1' };
  const caller: McpRuntimeCaller = {
    transport: 'stdio',
    userId: 'user-1',
    namespace,
    sessionName: 'deck_proj_brain',
    projectName: 'repo-test',
    projectRoot: '/tmp/repo-test',
    serverId: 'srv-1',
    providerId: 'codex-sdk',
  };

  beforeEach(async () => {
    tempDir = await createIsolatedSharedContextDb('save-obs-atomic');
  });

  afterEach(async () => {
    await cleanupIsolatedSharedContextDb(tempDir);
  });

  it('preserves existing observation when saveObservation fails (atomic replacesRef)', async () => {
    const now = Date.now();
    const nsRow = ensureContextNamespace(namespace, now);
    const existingObs = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-old',
      content: { text: 'Important existing fact' },
      state: 'active',
      now,
    });

    const shortRef = registerMemoryShortRef({ kind: 'observation', id: existingObs.id, namespace });

    // Mock saveObservation to fail
    const failingSaveObs = vi.fn(async () => {
      return { status: 'error', error: 'Database write failed simulated' };
    });

    const server = createMemoryMcpServer(caller, {
      saveObservation: failingSaveObs as any,
    }, {}, {}, { toolCatalogMode: 'static_full' });

    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const callResult = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'New replacement fact',
        replacesRef: shortRef,
      },
    });

    // The tool call failed
    const content = JSON.parse((callResult.content[0] as any).text);
    expect(content.status).toBe('error');

    // CRITICAL: The existing observation MUST still be alive!
    const stillAlive = getContextObservationById(existingObs.id);
    expect(stillAlive).not.toBeNull();
    expect(stillAlive?.id).toBe(existingObs.id);

    await client.close();
  });

  it('deletes replacesRef only after write succeeds, and returns state: active', async () => {
    const now = Date.now();
    const nsRow = ensureContextNamespace(namespace, now);
    const existingObs = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-old-2',
      content: { text: 'Old fact to be retired' },
      state: 'active',
      now,
    });

    const shortRef = registerMemoryShortRef({ kind: 'observation', id: existingObs.id, namespace });

    const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });

    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const callResult = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Brand new observation that replaces the old one',
        replacesRef: shortRef,
      },
    });

    const content = JSON.parse((callResult.content[0] as any).text);
    expect(content.status).toBe('ok');
    expect(content.observationId).toBeDefined();
    expect(content.state).toBe('active');

    // Old observation must now be deleted
    expect(getContextObservationById(existingObs.id)).toBeNull();

    // New observation must be in active state in DB
    const newObs = getContextObservationById(content.observationId);
    expect(newObs).not.toBeNull();
    expect(newObs?.state).toBe('active');

    await client.close();
  });

  it('prevents self-deletion on idempotent retry with replacesRef pointing to itself', async () => {
    const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });

    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    // 1. First save
    const firstCall = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Idempotent observation content',
        idempotencyKey: 'idemp-key-123',
      },
    });
    const firstContent = JSON.parse((firstCall.content[0] as any).text);
    expect(firstContent.status).toBe('ok');
    const observationId = firstContent.observationId;
    const shortRef = registerMemoryShortRef({ kind: 'observation', id: observationId, namespace });

    // 2. Retry with replacesRef pointing to the same observation
    const retryCall = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Idempotent observation content',
        idempotencyKey: 'idemp-key-123',
        replacesRef: shortRef,
      },
    });
    const retryContent = JSON.parse((retryCall.content[0] as any).text);
    expect(retryContent.status).toBe('ok');
    expect(retryContent.observationId).toBe(observationId);

    // It MUST NOT have deleted itself!
    const saved = getContextObservationById(observationId);
    expect(saved).not.toBeNull();
    expect(saved?.state).toBe('active');

    await client.close();
  });

  it('rejects unknown replacesRef before invoking saveObservation writer', async () => {
    const mockWriter = vi.fn();
    const server = createMemoryMcpServer(caller, {
      saveObservation: mockWriter as any,
    }, {}, {}, { toolCatalogMode: 'static_full' });

    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const callResult = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Should not be written',
        replacesRef: 'obs:nonexistent-unknown-ref',
      },
    });

    const content = JSON.parse((callResult.content[0] as any).text);
    expect(content.status).toBe('error');
    expect(content.reason).toBe(MCP_ERROR_REASONS.PROJECTION_UNAVAILABLE);
    // Writer MUST NOT be called!
    expect(mockWriter).not.toHaveBeenCalled();

    await client.close();
  });

  it('rejects cross-namespace replacesRef before invoking saveObservation writer', async () => {
    const otherNamespace = { scope: 'personal' as const, projectId: 'different-project', userId: 'user-2' };
    const shortRef = registerMemoryShortRef({ kind: 'observation', id: 'obs-foreign-1', namespace: otherNamespace });

    const mockWriter = vi.fn();
    const server = createMemoryMcpServer(caller, {
      saveObservation: mockWriter as any,
    }, {}, {}, { toolCatalogMode: 'static_full' });

    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const callResult = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Should not be written',
        replacesRef: shortRef,
      },
    });

    const content = JSON.parse((callResult.content[0] as any).text);
    expect(content.status).toBe('error');
    // Writer MUST NOT be called!
    expect(mockWriter).not.toHaveBeenCalled();

    await client.close();
  });

  it('preserves old observation and old projection when activation throws (rejects)', async () => {
    const now = Date.now();
    const nsRow = ensureContextNamespace(namespace, now);
    const existingObs = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-old-activate-throws',
      content: { text: 'Old observation to preserve on activate failure' },
      state: 'active',
      now,
    });
    const shortRef = registerMemoryShortRef({ kind: 'observation', id: existingObs.id, namespace });

    const clientInstance = getContextStoreClient();
    const originalRun = clientInstance.run.bind(clientInstance);
    const spy = vi.spyOn(clientInstance, 'run').mockImplementation(async (op: any, ...args: any[]) => {
      if (op === 'activateContextObservation') {
        throw new Error('Database locked / activation failed');
      }
      return (originalRun as any)(op, ...args);
    });

    try {
      const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });
      const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

      const callResult = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'New content whose activation will fail',
          replacesRef: shortRef,
        },
      });

      const content = JSON.parse((callResult.content[0] as any).text);
      // State is candidate (not active) because activation failed
      expect(content.state).not.toBe('active');

      // CRITICAL: old observation must STILL be preserved in DB!
      const oldStillThere = getContextObservationById(existingObs.id);
      expect(oldStillThere).not.toBeNull();
      expect(oldStillThere?.state).toBe('active');

      await client.close();
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves old observation when activation returns false', async () => {
    const now = Date.now();
    const nsRow = ensureContextNamespace(namespace, now);
    const existingObs = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-old-activate-false',
      content: { text: 'Old observation to preserve when activate returns false' },
      state: 'active',
      now,
    });
    const shortRef = registerMemoryShortRef({ kind: 'observation', id: existingObs.id, namespace });

    const clientInstance = getContextStoreClient();
    const originalRun = clientInstance.run.bind(clientInstance);
    const spy = vi.spyOn(clientInstance, 'run').mockImplementation(async (op: any, ...args: any[]) => {
      if (op === 'activateContextObservation') {
        return false;
      }
      return (originalRun as any)(op, ...args);
    });

    try {
      const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });
      const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

      const callResult = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'New content whose activation returns false',
          replacesRef: shortRef,
        },
      });

      const content = JSON.parse((callResult.content[0] as any).text);
      expect(content.state).not.toBe('active');

      // CRITICAL: old observation must STILL be preserved in DB!
      const oldStillThere = getContextObservationById(existingObs.id);
      expect(oldStillThere).not.toBeNull();
      expect(oldStillThere?.state).toBe('active');

      await client.close();
    } finally {
      spy.mockRestore();
    }
  });

  it('retires old projection cleanly on activation success', async () => {
    const now = Date.now();
    const oldProj = writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-proj-replace'],
      summary: 'Old projection to replace',
      content: { text: 'old projection text' },
      createdAt: now,
      updatedAt: now,
    });
    const shortRef = registerMemoryShortRef({ kind: 'projection', id: oldProj.id, namespace });

    const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const callResult = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'New observation replacing projection',
        replacesRef: shortRef,
      },
    });

    const content = JSON.parse((callResult.content[0] as any).text);
    expect(content.status).toBe('ok');
    expect(content.state).toBe('active');

    // Old projection should now be deleted
    const all = listProcessedProjections(namespace);
    const foundOld = all.find((p) => p.id === oldProj.id);
    expect(foundOld).toBeUndefined();

    await client.close();
  });

  it('returns internal_error when retirement of old observation throws', async () => {
    const now = Date.now();
    const nsRow = ensureContextNamespace(namespace, now);
    const existingObs = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-old-retire-throws',
      content: { text: 'Old observation whose deletion fails' },
      state: 'active',
      now,
    });
    const shortRef = registerMemoryShortRef({ kind: 'observation', id: existingObs.id, namespace });

    const clientInstance = getContextStoreClient();
    const originalRun = clientInstance.run.bind(clientInstance);
    const spy = vi.spyOn(clientInstance, 'run').mockImplementation(async (op: any, ...args: any[]) => {
      if (op === 'deleteContextObservation') {
        throw new Error('Simulated deletion failure');
      }
      return (originalRun as any)(op, ...args);
    });

    try {
      const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });
      const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

      const callResult = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'New content whose replacesRef retirement will throw',
          replacesRef: shortRef,
        },
      });

      const content = JSON.parse((callResult.content[0] as any).text);
      expect(content.status).toBe('error');
      expect(content.reason).toBe('internal_error');

      await client.close();
    } finally {
      spy.mockRestore();
    }
  });

  it('self-replacement idempotent retry when activation rejects preserves active state and startup visibility', async () => {
    const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    // 1. Initial save: succeeds and becomes active
    const save1 = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Original observation to be preserved on retry activation failure',
        idempotencyKey: 'idemp-protect-active',
      },
    });
    const content1 = JSON.parse((save1.content[0] as any).text);
    expect(content1.status).toBe('ok');
    expect(content1.state).toBe('active');
    const observationId = content1.observationId;

    // Verify DB state is active and startup visibility includes it
    const obsBefore = getContextObservationById(observationId);
    expect(obsBefore?.state).toBe('active');
    const startupBefore = listStartupContextObservations([obsBefore!.namespaceId], 50);
    expect(startupBefore.some((item) => item.id === observationId)).toBe(true);

    const shortRef = registerMemoryShortRef({ kind: 'observation', id: observationId, namespace });

    // 2. Simulate activation rejection on idempotent retry with replacesRef pointing to itself
    const clientInstance = getContextStoreClient();
    const originalRun = clientInstance.run.bind(clientInstance);
    const spy = vi.spyOn(clientInstance, 'run').mockImplementation(async (op: any, ...args: any[]) => {
      if (op === 'activateContextObservation') {
        throw new Error('Database busy / activation failed on retry');
      }
      return (originalRun as any)(op, ...args);
    });

    try {
      const retryCall = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'Original observation to be preserved on retry activation failure',
          idempotencyKey: 'idemp-protect-active',
          replacesRef: shortRef,
        },
      });
      const retryContent = JSON.parse((retryCall.content[0] as any).text);
      expect(retryContent.status).toBe('error');
      expect(retryContent.reason).toBe('internal_error');

      // CRITICAL: The existing observation MUST NOT be downgraded to candidate!
      // It must STAY active in SQLite and STAY visible in startup memory!
      const observationAfter = getContextObservationById(observationId);
      expect(observationAfter?.state).toBe('active');

      const startupAfter = listStartupContextObservations([obsBefore!.namespaceId], 50);
      expect(startupAfter.some((item) => item.id === observationId)).toBe(true);
    } finally {
      spy.mockRestore();
    }

    // 3. Subsequent retry without mock failure completes cleanly and stays active
    const retrySucceeds = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Original observation to be preserved on retry activation failure',
        idempotencyKey: 'idemp-protect-active',
        replacesRef: shortRef,
      },
    });
    const successContent = JSON.parse((retrySucceeds.content[0] as any).text);
    expect(successContent.status).toBe('ok');
    expect(successContent.state).toBe('active');
    expect(getContextObservationById(observationId)?.state).toBe('active');

    await client.close();
  });

  it('two different IDs: existing active observation is NOT retired when activation of new observation rejects', async () => {
    const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    // 1. Save old observation: active
    const saveOld = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'Old observation to be protected from retirement on activation failure',
        idempotencyKey: 'old-obs-protect',
      },
    });
    const oldContent = JSON.parse((saveOld.content[0] as any).text);
    expect(oldContent.status).toBe('ok');
    expect(oldContent.state).toBe('active');
    const oldId = oldContent.observationId;
    const oldShortRef = registerMemoryShortRef({ kind: 'observation', id: oldId, namespace });

    // 2. Mock activation failure for the new observation
    const clientInstance = getContextStoreClient();
    const originalRun = clientInstance.run.bind(clientInstance);
    const spy = vi.spyOn(clientInstance, 'run').mockImplementation(async (op: any, ...args: any[]) => {
      if (op === 'activateContextObservation') {
        throw new Error('Simulated activation error on new observation');
      }
      return (originalRun as any)(op, ...args);
    });

    try {
      const saveNew = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'New observation replacing old one with failed activation',
          idempotencyKey: 'new-obs-fail-activate',
          replacesRef: oldShortRef,
        },
      });
      const newContent = JSON.parse((saveNew.content[0] as any).text);
      expect(newContent.status).toBe('error');
      expect(newContent.reason).toBe('internal_error');

      // CRITICAL: The old observation MUST NOT be deleted or retired!
      const oldObsAfter = getContextObservationById(oldId);
      expect(oldObsAfter).not.toBeNull();
      expect(oldObsAfter?.state).toBe('active');
    } finally {
      spy.mockRestore();
    }

    // 3. Clean activation without mock failure succeeds and retires the old observation
    const saveNewRetry = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'New observation replacing old one with failed activation',
        idempotencyKey: 'new-obs-fail-activate',
        replacesRef: oldShortRef,
      },
    });
    const successContent = JSON.parse((saveNewRetry.content[0] as any).text);
    expect(successContent.status).toBe('ok');
    expect(successContent.state).toBe('active');

    // Now old observation is cleanly deleted/retired
    expect(getContextObservationById(oldId)).toBeNull();

    await client.close();
  });

  it('two different IDs: existing active projection is NOT retired when activation of new observation rejects', async () => {
    const now = Date.now();
    const oldProj = writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-proj-replace-active-thresh'],
      summary: 'Old projection to protect on activation failure',
      content: { text: 'old projection content text' },
      createdAt: now,
      updatedAt: now,
    });
    const projShortRef = registerMemoryShortRef({ kind: 'projection', id: oldProj.id, namespace });

    const server = createMemoryMcpServer(caller, {}, {}, {}, { toolCatalogMode: 'static_full' });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    // Mock activation failure
    const clientInstance = getContextStoreClient();
    const originalRun = clientInstance.run.bind(clientInstance);
    const spy = vi.spyOn(clientInstance, 'run').mockImplementation(async (op: any, ...args: any[]) => {
      if (op === 'activateContextObservation') {
        throw new Error('Simulated activation error on observation replacing projection');
      }
      return (originalRun as any)(op, ...args);
    });

    try {
      const saveNew = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'New observation replacing projection with failed activation',
          idempotencyKey: 'new-obs-proj-fail-activate',
          replacesRef: projShortRef,
        },
      });
      const newContent = JSON.parse((saveNew.content[0] as any).text);
      expect(newContent.status).toBe('error');
      expect(newContent.reason).toBe('internal_error');

      // CRITICAL: The old projection MUST NOT be archived or deleted!
      const projAfter = getProcessedProjectionById(oldProj.id);
      expect(projAfter).toBeDefined();
      expect(projAfter?.archivedAt).toBeUndefined();
    } finally {
      spy.mockRestore();
    }

    // Clean activation without mock failure succeeds and retires the old projection
    const saveNewRetry = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
      arguments: {
        content: 'New observation replacing projection with failed activation',
        idempotencyKey: 'new-obs-proj-fail-activate',
        replacesRef: projShortRef,
      },
    });
    const successContent = JSON.parse((saveNewRetry.content[0] as any).text);
    expect(successContent.status).toBe('ok');
    expect(successContent.state).toBe('active');

    // Old projection is now cleanly deleted
    const projFinal = getProcessedProjectionById(oldProj.id);
    expect(projFinal).toBeUndefined();

    await client.close();
  });
});
