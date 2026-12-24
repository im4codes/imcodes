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

function makeCaller(projectRoot: string): McpRuntimeCaller {
  const namespace: ContextNamespace = { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' };
  return {
    userId: 'user-1',
    namespace,
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    projectRoot,
    serverId: 'srv-1',
    transport: 'in_process',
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
      const listed = (await client.listTools()).tools.map((t) => t.name);
      for (const name of DELIVERABLE_MCP_TOOL_NAME_LIST) {
        expect(listed).toContain(name);
      }
    } finally {
      await client.close();
    }
  });

  it('resolves relative local paths, stats size/type, rejects missing paths and unsafe URLs', async () => {
    const recordDeliverable = vi.fn<typeof deliverableMcpRecord>(async (input) => ({
      status: 'ok',
      deliverable: sampleRecord({ title: input.title ?? 'Demo' }),
      created: true,
    }));
    const handlers = createDeliverableMcpToolHandlers(makeCaller(root), { recordDeliverable });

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
    expect(missing).toMatchObject({
      status: 'error',
      reason: 'validation_failed',
    });
    expect(String((missing as { message: string }).message)).toContain(DELIVERABLE_ERRORS.FILE_NOT_FOUND);

    const badUrl = await handlers[DELIVERABLE_MCP_TOOLS.RECORD]({
      title: 'XSS',
      url: 'javascript:alert(1)',
    });
    expect(badUrl).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(recordDeliverable.mock.calls.length).toBe(callsBefore);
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
});
