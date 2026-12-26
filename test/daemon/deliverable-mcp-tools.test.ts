import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ContextNamespace } from '../../shared/context-types.js';
import {
  DELIVERABLE_ERRORS,
  DELIVERABLE_MCP_TOOLS,
  DELIVERABLE_MCP_TOOL_NAME_LIST,
  type DeliverableRecord,
} from '../../shared/deliverables.js';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE } from '../../shared/mcp-tool-discovery.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { createDeliverableMcpToolHandlers } from '../../src/daemon/deliverable-mcp-tools.js';
import {
  deliverableMcpDelete,
  deliverableMcpList,
  deliverableMcpRecord,
  type DeliverableServerEndpoint,
} from '../../src/daemon/deliverable-mcp-client.js';

function makeCaller(projectRoot: string | null, overrides: Partial<McpRuntimeCaller> = {}): McpRuntimeCaller {
  const namespace: ContextNamespace = { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' };
  return {
    userId: 'user-1',
    namespace,
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    projectRoot,
    serverId: 'srv-1',
    transport: 'in_process',
    ...overrides,
  };
}

function sampleRecord(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  return {
    id: 'del-1',
    serverId: 'srv-1',
    serverName: 'DevBox',
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    projectDir: '/tmp/proj',
    sourceEventId: null,
    sourceEventTs: null,
    title: 'Demo',
    summary: '',
    tags: [],
    dedupKey: null,
    source: 'mcp',
    pinned: false,
    pinnedAt: null,
    createdAt: 1,
    updatedAt: 2,
    items: [],
    ...overrides,
  };
}

const ENDPOINT: DeliverableServerEndpoint = {
  serverId: 'srv-1',
  workerUrl: 'https://example.test/',
  token: 'owner-token',
};

describe('deliverable MCP tools', () => {
  let root = '';
  let videoPath = '';
  let bundleDir = '';

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'imcodes-deliverables-test-'));
    videoPath = path.join(root, 'demo.mp4');
    bundleDir = path.join(root, 'assets');
    await writeFile(videoPath, '0123456789');
    await mkdir(bundleDir);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('publishes all 3 deliverables tools directly in core MCP without discovery', async () => {
    for (const name of DELIVERABLE_MCP_TOOL_NAME_LIST) {
      expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).toContain(name);
    }
    const server = createMemoryMcpServer(makeCaller(root));
    const client = new Client({ name: 'deliv-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const tools = (await client.listTools()).tools;
      const listed = tools.map((t) => t.name);
      for (const name of DELIVERABLE_MCP_TOOL_NAME_LIST) {
        expect(listed).toContain(name);
      }
      const recordTool = tools.find((t) => t.name === DELIVERABLE_MCP_TOOLS.RECORD);
      expect(recordTool?.description).toContain('MANDATORY');
      expect(recordTool?.description).toContain('before replying');
      expect(recordTool?.description).toContain('create/update/rework');
      expect(recordTool?.description).toContain('deliverableId/groupKey');
      expect(recordTool?.description).toContain('re-anchor');
    } finally {
      await client.close();
    }
  });

  it('records current timestamp without prior eventId on create/re-delivery, preserves origin on metadata-only update, and supports groupKey without title', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_735_117_740_000);
    try {
      const recordDeliverable = vi.fn<typeof deliverableMcpRecord>(async (input) => ({
        status: 'ok',
        deliverable: sampleRecord({ title: input.title ?? 'Demo' }),
        created: true,
      }));
      const handlers = createDeliverableMcpToolHandlers(makeCaller(root), { recordDeliverable });

      // Create without explicit eventId -> records current call timestamp with explicit sourceEventId: null
      const created = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
        title: 'Mid-turn Deliverable',
        path: 'demo.mp4',
      });
      expect(created.status).toBe('ok');
      expect(recordDeliverable).toHaveBeenLastCalledWith(expect.objectContaining({
        sourceEventId: null,
        sourceEventTs: 1_735_117_740_000,
        serverId: 'srv-1',
        sessionName: 'deck_proj_brain',
      }), {});

      // Metadata-only update by groupKey WITHOUT title/items preserves original origin/event (does NOT inject caller session/server/event!)
      const pinOnly = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
        groupKey: 'release-v1',
        pinned: true,
      });
      expect(pinOnly.status).toBe('ok');
      const pinPayload = recordDeliverable.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(pinPayload.dedupKey).toBe('release-v1');
      expect(pinPayload.pinned).toBe(true);
      expect(pinPayload).not.toHaveProperty('serverId');
      expect(pinPayload).not.toHaveProperty('sessionName');
      expect(pinPayload).not.toHaveProperty('sourceEventId');
      expect(pinPayload).not.toHaveProperty('sourceEventTs');

      // appendItems by groupKey without title/eventId sends sourceEventId: null + current timestamp
      nowSpy.mockReturnValue(1_735_117_800_000);
      const appendByKey = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
        groupKey: 'release-v1',
        appendItems: true,
        items: [{ url: 'https://im.codes/demo', name: 'Live Demo' }],
      });
      expect(appendByKey.status).toBe('ok');
      expect(recordDeliverable).toHaveBeenLastCalledWith(expect.objectContaining({
        dedupKey: 'release-v1',
        appendItems: true,
        sourceEventId: null,
        sourceEventTs: 1_735_117_800_000,
      }), {});
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('resolves relative local paths, stats size/type, rejects missing paths and unsafe URLs', async () => {
    const recordDeliverable = vi.fn<typeof deliverableMcpRecord>(async (input) => ({
      status: 'ok',
      deliverable: sampleRecord({ title: input.title ?? 'Demo' }),
      created: true,
    }));
    const handlers = createDeliverableMcpToolHandlers(makeCaller(root), {
      recordDeliverable,
    });

    const single = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
      title: 'Demo Video',
      path: 'demo.mp4',
      summary: 'Final cut',
      tags: ['video'],
      eventId: 'evt-42',
      eventTs: 12345,
    });
    expect(single.status).toBe('ok');
    expect(recordDeliverable).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Demo Video',
      summary: 'Final cut',
      tags: ['video'],
      sourceEventId: 'evt-42',
      sourceEventTs: 12345,
      items: [expect.objectContaining({
        kind: 'local_file',
        targetPath: videoPath,
        mediaCategory: 'video',
        sizeBytes: 10,
      })],
    }), {});

    const group = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
      title: 'Bundle',
      groupKey: 'release-v1',
      appendItems: true,
      items: [
        { path: 'assets', note: 'Asset folder' },
        { docId: 'cdoc_abc', name: 'Spec Doc' },
        { url: 'https://im.codes/demo', name: 'Live Demo' },
      ],
    });
    expect(group.status).toBe('ok');
    expect(recordDeliverable).toHaveBeenLastCalledWith(expect.objectContaining({
      dedupKey: 'release-v1',
      appendItems: true,
      items: [
        expect.objectContaining({ kind: 'local_dir', mediaCategory: 'dir', targetPath: bundleDir, sizeBytes: null }),
        expect.objectContaining({ kind: 'cloud_doc', mediaCategory: 'cloud_doc', cloudDocId: 'cdoc_abc' }),
        expect.objectContaining({ kind: 'url', mediaCategory: 'url', targetUrl: 'https://im.codes/demo' }),
      ],
    }), {});

    const callsBefore = recordDeliverable.mock.calls.length;
    const missing = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
      title: 'Ghost',
      path: 'does-not-exist.mp4',
    });
    expect(missing).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(String((missing as { message: string }).message)).toContain(DELIVERABLE_ERRORS.FILE_NOT_FOUND);

    const badUrl = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
      title: 'XSS',
      url: 'javascript:alert(1)',
    });
    expect(badUrl).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(recordDeliverable.mock.calls.length).toBe(callsBefore);
  });

  it('rejects scoped list_deliverables when caller lacks required context coordinates', async () => {
    const listDeliverables = vi.fn<typeof deliverableMcpList>();
    const noCtx = createDeliverableMcpToolHandlers(
      makeCaller(null, { sessionName: null, serverId: null }),
      { listDeliverables },
    );
    expect(await noCtx[DELIVERABLE_MCP_TOOLS.LIST]({ scope: 'session' })).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(await noCtx[DELIVERABLE_MCP_TOOLS.LIST]({ scope: 'project' })).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(await noCtx[DELIVERABLE_MCP_TOOLS.LIST]({ scope: 'server' })).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(listDeliverables).not.toHaveBeenCalled();
  });

  it('lists and deletes deliverables via client options cleanly', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        items: [sampleRecord()],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        counts: { total: 1, pinned: 0 },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ deleted: false }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }));

    const listRes = await deliverableMcpList({ query: 'demo', page: 1, pageSize: 20 }, { endpoint: ENDPOINT, fetchImpl: fetchMock });
    expect(listRes).toMatchObject({ status: 'ok', total: 1 });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('serverId=srv-1');
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('q=demo');

    const del1 = await deliverableMcpDelete('missing-1', { endpoint: ENDPOINT, fetchImpl: fetchMock });
    expect(del1).toEqual({ status: 'ok', deleted: false, id: 'missing-1', reason: DELIVERABLE_ERRORS.NOT_FOUND });

    const del2 = await deliverableMcpDelete('missing-2', { endpoint: ENDPOINT, fetchImpl: fetchMock });
    expect(del2).toEqual({ status: 'ok', deleted: false, id: 'missing-2', reason: DELIVERABLE_ERRORS.NOT_FOUND });
  });

  it('keeps query routing serverId separate from body.serverId through real deliverableMcpRecord', async () => {
    const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      sentBodies.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ deliverable: sampleRecord(), created: false }), { status: 200 });
    });
    const endpointB: DeliverableServerEndpoint = {
      serverId: 'srv-b',
      workerUrl: 'https://example.test/',
      token: 'owner-token',
    };
    const handlers = createDeliverableMcpToolHandlers(
      makeCaller(root, { serverId: 'srv-b', sessionName: 'deck_b_brain' }),
      {
        clientOptions: { endpoint: endpointB, fetchImpl: fetchMock },
      },
    );

    // Metadata-only update by deliverableId from machine B
    const pinRes = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({ deliverableId: 'del-a', pinned: true });
    expect(pinRes.status).toBe('ok');
    expect(sentBodies[0]!.url).toContain('serverId=srv-b');
    expect(sentBodies[0]!.body).not.toHaveProperty('serverId');
    expect(sentBodies[0]!.body).not.toHaveProperty('sessionName');
    expect(sentBodies[0]!.body).not.toHaveProperty('sourceEventId');
    expect(sentBodies[0]!.body).not.toHaveProperty('sourceEventTs');

    // Metadata-only rename by groupKey from machine B
    const renameRes = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({ groupKey: 'grp-a', title: 'Renamed From B' });
    expect(renameRes.status).toBe('ok');
    expect(sentBodies[1]!.url).toContain('serverId=srv-b');
    expect(sentBodies[1]!.body).not.toHaveProperty('serverId');
    expect(sentBodies[1]!.body).not.toHaveProperty('sessionName');

    // Explicit null serverId is preserved verbatim; create without target defaults to endpoint.serverId
    await deliverableMcpRecord(
      { deliverableId: 'del-a', serverId: null, pinned: false },
      { endpoint: endpointB, fetchImpl: fetchMock },
    );
    expect(sentBodies[2]!.body.serverId).toBeNull();

    await deliverableMcpRecord(
      { title: 'Brand New', items: [{ kind: 'url', name: 'Site', targetUrl: 'https://im.codes' }] },
      { endpoint: endpointB, fetchImpl: fetchMock },
    );
    expect(sentBodies[3]!.body.serverId).toBe('srv-b');
  });
});
