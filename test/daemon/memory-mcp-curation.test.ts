import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { MEMORY_MCP_TOOL_NAMES as TOOLS } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS as REASONS } from '../../shared/memory-mcp-errors.js';
import { MEMORY_RETIREMENT_ALLOW, MEMORY_RETIREMENT_EVENT } from '../../shared/memory-scope.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { registerMemoryShortRef } from '../../src/context/memory-short-ref.js';
import { subscribeRuntimeMemoryCacheInvalidation } from '../../src/context/runtime-memory-cache-bus.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import { createMemoryMcpToolHandlers, type MemoryMcpToolDeps } from '../../src/daemon/memory-mcp-tools.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { projectionOwnerCache } from '../../src/daemon/memory-projection-owner-cache.js';
import {
  getContextObservationById,
  getProcessedProjectionById,
  getReplicationState,
  setReplicationState,
  writeProcessedProjection,
} from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

const namespace = { scope: 'personal' as const, projectId: 'repo-curation', userId: 'user-curation' };
const caller: McpRuntimeCaller = { transport: 'stdio', userId: namespace.userId, namespace };
const credentials = { workerUrl: 'https://fixture.invalid/', serverId: 'srv-test', token: 'fixture-token' };
const cloudId = 'proj:from another daemon';

function localProjection(ns = namespace) {
  const now = Date.now();
  return writeProcessedProjection({
    namespace: ns, class: 'durable_memory_candidate', sourceEventIds: [randomUUID()],
    summary: `Deployment rollback notes from curation fixture ${randomUUID()}`, content: {}, createdAt: now, updatedAt: now,
  });
}

vi.mock('../../src/context/memory-recall-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/context/memory-recall-client.js')>(),
  searchLocalMemorySemanticForManagement: async () => ({ items: [] }),
}));

const curationTools = [
  { tool: TOOLS.ARCHIVE_MEMORY, action: 'archive', args: {}, reason: undefined },
  { tool: TOOLS.DELETE_MEMORY, action: 'delete', args: {}, reason: undefined },
  { tool: TOOLS.MEMORY_FEEDBACK, action: 'archive', args: { feedback: 'not_relevant' }, reason: 'not_relevant' },
] as const;

describe('MCP projection retirement', () => {
  let scratchDir: string;
  let invalidate: ReturnType<typeof vi.fn>;
  let unsubscribe: () => void;

  beforeEach(async () => {
    scratchDir = await createIsolatedSharedContextDb('mcp-curation');
    vi.stubEnv('IMCODES_MEMORY_SHORT_REF_LEGACY_PATH', join(scratchDir, 'no-legacy-refs.json'));
    invalidate = vi.fn();
    unsubscribe = subscribeRuntimeMemoryCacheInvalidation(invalidate);
  });

  afterEach(async () => {
    unsubscribe();
    configureSharedContextRuntime(null);
    projectionOwnerCache.clear();
    await cleanupIsolatedSharedContextDb(scratchDir);
    vi.unstubAllEnvs();
  });

  function handlers(fetchImpl: typeof fetch, deps: MemoryMcpToolDeps = {}, actor = caller) {
    const scopedFetch: typeof fetch = (input, init) => init?.method === 'GET' && String(input).endsWith('/retire')
      ? Promise.resolve(new Response(null, { status: 204, headers: { Allow: MEMORY_RETIREMENT_ALLOW } }))
      : fetchImpl(input, init);
    return createMemoryMcpToolHandlers(actor, {
      isMemoryFeatureEnabled: () => true,
      ...deps,
      memorySearchOptions: { credentials, fetchImpl: scopedFetch, ...deps.memorySearchOptions },
    });
  }

  it.each(curationTools)('syncs $tool before retiring the local copy', async ({ tool, action, args, reason }) => {
    const projection = localProjection();
    projectionOwnerCache.set(projection.id, 'origin-srv');
    const fetchImpl = vi.fn(async () => {
      expect(getProcessedProjectionById(projection.id)?.status ?? 'active').toBe('active');
      return Response.json({ ok: true, id: projection.id });
    });
    const result = await handlers(fetchImpl)[tool]({ projectionId: projection.id, ...args });
    expect(result).toMatchObject({ status: 'ok', projectionId: projection.id, changed: true });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      `https://fixture.invalid/api/shared-context/memory/${encodeURIComponent(projection.id)}/retire`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer fixture-token', [SERVER_ID_HEADER]: 'srv-test' }),
        body: JSON.stringify({ action, expectedProjectId: namespace.projectId, expectedScope: 'personal', ...(reason ? { reason } : {}) }),
      }),
    );
    if (action === 'delete') expect(getProcessedProjectionById(projection.id)).toBeUndefined();
    else expect(getProcessedProjectionById(projection.id)?.status).toBe('archived');
    expect(projectionOwnerCache.get(projection.id)).toBeUndefined();
    expect(invalidate).toHaveBeenCalledWith({ kind: 'projection', projectionId: projection.id, namespace });
  });

  it.each(curationTools)('retires a cloud-only projection returned by list_memory_summaries via $tool', async ({ tool, action, args, reason }) => {
    let retired = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/personal-memory')) {
        if (retired) return Response.json({ records: [] });
        return Response.json({ records: [{ id: cloudId, projectId: namespace.projectId, summary: 'Cloud-only runbook' }] });
      }
      if (url.pathname.endsWith('/memory/recall')) {
        return Response.json({ results: retired ? [] : [{ id: cloudId, projectId: namespace.projectId, summary: 'Cloud-only runbook', source: 'personal' }] });
      }
      expect(url.pathname).toBe(`/api/shared-context/memory/${encodeURIComponent(cloudId)}/retire`);
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({
        action, expectedProjectId: namespace.projectId, ...(reason ? { reason } : {}),
      });
      const changed = !retired;
      retired = true;
      return Response.json({ ok: true, id: cloudId, changed });
    });
    const mcp = handlers(fetchImpl);
    const summary = await mcp[TOOLS.LIST_MEMORY_SUMMARIES]({});
    const [hit] = summary.items as Array<{ ref: string; source: string }>;
    expect(hit?.source).toBe('cloud');
    projectionOwnerCache.set(cloudId, 'origin-srv');
    expect(await mcp[tool]({ ref: hit!.ref, ...args })).toMatchObject({ status: 'ok', projectionId: cloudId, changed: true });
    expect(await mcp[tool]({ ref: hit!.ref, ...args })).toMatchObject({ status: 'ok', changed: false });
    expect(await mcp[TOOLS.LIST_MEMORY_SUMMARIES]({})).toMatchObject({ items: [] });
    expect(await mcp[TOOLS.SEARCH_MEMORY]({ query: 'Cloud-only runbook' })).toMatchObject({ items: [] });
    expect(projectionOwnerCache.get(cloudId)).toBeUndefined();
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'projection', projectionId: cloudId }));
  });

  it.each(curationTools)('keeps $tool local when unbound or not yet replicated, and refuses missing projections', async ({ tool, args }) => {
    const missing = vi.fn(async () => new Response(null, { status: 404 }));
    const unbound = handlers(missing, { memorySearchOptions: { credentials: null } });
    const pending = localProjection();
    setReplicationState(namespace, { pendingProjectionIds: [pending.id] });
    expect(await unbound[tool]({ projectionId: pending.id, ...args })).toMatchObject({ status: 'ok', changed: true });
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual([]);
    expect(missing).not.toHaveBeenCalled();
    expect(await unbound[tool]({ projectionId: cloudId, ...args })).toMatchObject({ reason: REASONS.PROJECTION_UNAVAILABLE });
    const mcp = handlers(missing);
    expect(await mcp[tool]({ projectionId: localProjection().id, ...args })).toMatchObject({ status: 'ok', changed: true });
    expect(await mcp[tool]({ projectionId: cloudId, ...args })).toMatchObject({ reason: REASONS.PROJECTION_UNAVAILABLE });
  });

  it.each([401, 403, 409, 500, 'offline'] as const)('keeps local memory intact when cloud retirement fails with %s', async (status) => {
    const projection = localProjection();
    const mcp = handlers(async () => {
      if (status === 'offline') throw new Error('fixture network error');
      return new Response(null, { status });
    });
    const reason = status === 401 || status === 403 ? REASONS.SCOPE_FORBIDDEN : REASONS.INTERNAL_ERROR;
    expect(await mcp[TOOLS.DELETE_MEMORY]({ projectionId: projection.id })).toMatchObject({ reason });
    expect(getProcessedProjectionById(projection.id)).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('rejects cross-project local projections and short refs before any cloud call', async () => {
    const otherNamespace = { ...namespace, projectId: 'other-repo' };
    const projection = localProjection(otherNamespace);
    const ref = registerMemoryShortRef({ kind: 'projection', id: 'proj:other-project-only', namespace: otherNamespace });
    const fetchImpl = vi.fn<typeof fetch>();
    const mcp = handlers(fetchImpl);
    expect(await mcp[TOOLS.ARCHIVE_MEMORY]({ projectionId: projection.id })).toMatchObject({ reason: REASONS.PROJECTION_UNAVAILABLE });
    expect(await mcp[TOOLS.DELETE_MEMORY]({ ref })).toMatchObject({ reason: REASONS.PROJECTION_UNAVAILABLE });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getProcessedProjectionById(projection.id)).toBeDefined();
  });

  it('does not issue a retirement to a server that ignores project-scoping fields', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 404 }));
    const mcp = handlers(fetchImpl, { memorySearchOptions: { fetchImpl } });
    expect(await mcp[TOOLS.DELETE_MEMORY]({ projectionId: cloudId })).toMatchObject({ reason: REASONS.INTERNAL_ERROR });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('/retire'),
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('requires a participant authority and refuses local personal retirement even when authority is available', async () => {
    const actor = { ...caller, isParticipantTurn: true };
    const projection = localProjection();
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get(SHARED_MACHINE_AUTHORITY_HEADER)).toBe('participant-authority');
      return new Response(null, { status: 403 });
    });
    expect(await handlers(fetchImpl, {}, actor)[TOOLS.DELETE_MEMORY]({ projectionId: cloudId }))
      .toMatchObject({ reason: REASONS.SCOPE_FORBIDDEN });
    const mcp = handlers(fetchImpl, { memorySearchOptions: { loadSharedMachineAuthority: async () => 'participant-authority' } }, actor);
    expect(await mcp[TOOLS.DELETE_MEMORY]({ projectionId: projection.id })).toMatchObject({ reason: REASONS.SCOPE_FORBIDDEN });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getProcessedProjectionById(projection.id)).toBeDefined();
    expect(await mcp[TOOLS.ARCHIVE_MEMORY]({ projectionId: cloudId })).toMatchObject({ reason: REASONS.SCOPE_FORBIDDEN });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['local+cloud', 'cloud-only', 'local-only', 'unbound'] as const)(
    'replaces a %s personal projection only after successfully activating the new observation',
    async (location) => {
      const id = location === 'cloud-only' ? cloudId : localProjection().id;
      const ref = registerMemoryShortRef({ kind: 'projection', id, namespace });
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/projection-owner')) {
          expect(url.searchParams.get('projectId')).toBe(namespace.projectId);
          expect(url.searchParams.get('projectionId')).toBe(id);
          return Response.json({ originServerId: 'origin-srv', scope: 'personal', projectId: namespace.projectId });
        }
        expect(JSON.parse(String(init?.body))).toMatchObject({
          action: 'delete', expectedProjectId: namespace.projectId, expectedScope: 'personal',
        });
        const activation = invalidate.mock.calls.find(([event]) => event.kind === 'observation')?.[0];
        expect(getContextObservationById(activation?.observationId)?.state).toBe('active');
        return location === 'local-only' ? new Response(null, { status: 404 }) : Response.json({ ok: true, id });
      });
      const mcp = handlers(fetchImpl, location === 'unbound' ? { memorySearchOptions: { credentials: null } } : {});
      const result = await mcp[TOOLS.SAVE_OBSERVATION]({ content: 'Replacement deployment notes', replacesRef: ref });
      expect(result).toMatchObject({ status: 'ok', state: 'active' });
      expect(getProcessedProjectionById(id)).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledTimes(location === 'cloud-only' ? 2 : location === 'unbound' ? 0 : 1);
      expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'projection', projectionId: id }));
    },
  );

  it('does not save a personal replacement for a missing cloud target', async () => {
    const ref = registerMemoryShortRef({ kind: 'projection', id: cloudId, namespace });
    const mcp = handlers(async () => new Response(null, { status: 404 }));
    expect(await mcp[TOOLS.SAVE_OBSERVATION]({ content: 'Replacement notes', replacesRef: ref }))
      .toMatchObject({ reason: REASONS.PROJECTION_UNAVAILABLE });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('applies cloud-originated personal retirement only to the originating device and matching project', async () => {
    const { handleSharedContextAclInvalidated } = await import('../../src/daemon/command-handler.js');
    configureSharedContextRuntime(credentials);
    const projection = localProjection();
    const event = {
      memoryId: projection.id,
      scope: 'personal',
      projectId: namespace.projectId,
      originServerId: credentials.serverId,
      reason: MEMORY_RETIREMENT_EVENT.archive,
    };
    await handleSharedContextAclInvalidated({ ...event, originServerId: 'other-srv' });
    await handleSharedContextAclInvalidated({ ...event, originServerId: undefined });
    await handleSharedContextAclInvalidated({ ...event, projectId: 'other-repo' });
    expect(getProcessedProjectionById(projection.id)?.status).toBe('active');

    await handleSharedContextAclInvalidated(event);
    expect(getProcessedProjectionById(projection.id)?.status).toBe('archived');
    await handleSharedContextAclInvalidated({ ...event, reason: MEMORY_RETIREMENT_EVENT.delete });
    expect(getProcessedProjectionById(projection.id)).toBeUndefined();
  });
});
