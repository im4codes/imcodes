import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import { createRemoteMcpExtensionsClient, type RemoteMcpExtensionsClient } from '../../src/daemon/mcp-extensions-client.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
import {
  MCP_EXTENSIONS_API_PATH,
  MCP_EXTENSIONS_INVOKE_API_PATH,
  type RemoteMcpExtensionCatalogResponse,
  type RemoteMcpToolDescriptor,
} from '../../shared/mcp-extensions.js';
import { matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

const testCaller: McpRuntimeCaller = {
  userId: 'user-owner',
  namespace: {
    scope: 'personal',
    projectId: 'repo-1',
    userId: 'user-owner',
  },
};

function makeRemoteTool(targetMachines: RemoteMcpToolDescriptor['targetMachines']): RemoteMcpToolDescriptor {
  return {
    name: 'node_ping_tool',
    groupId: 'node_tools',
    groupSummary: 'Controlled node external tools.',
    description: 'Ping a local external provider.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        machine: { type: 'string', description: 'Optional target node ID or server ID.' },
      },
      additionalProperties: false,
    },
    targetMachines,
  };
}

async function connectHarness(remoteMcpExtensions: RemoteMcpExtensionsClient) {
  const server = createMemoryMcpServer(
    testCaller,
    {
      memorySearchOptions: { loadCredentials: async () => null },
      aliasClientOptions: { loadCredential: async () => null },
    },
    {},
    {},
    { remoteMcpExtensions },
  );
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { server, client };
}

describe('daemon external MCP routing & TTL refresh', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('appends pod-sticky ?serverId= on invoke and refreshes list() cache after catalogTtlMs', async () => {
    vi.useFakeTimers();
    const seenUrls: string[] = [];
    let listCalls = 0;

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes(MCP_EXTENSIONS_API_PATH) && !url.includes(MCP_EXTENSIONS_INVOKE_API_PATH)) {
        listCalls += 1;
        return new Response(JSON.stringify({
          groups: [{ id: 'node_tools', summary: 'Node tools' }],
          tools: [makeRemoteTool([{ serverId: listCalls === 1 ? 'srv-a' : 'srv-b', nodeId: listCalls === 1 ? 'node-a' : 'node-b', sourceId: 'src-1' }])],
        } satisfies RemoteMcpExtensionCatalogResponse), { status: 200 });
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'pong' }] }), { status: 200 });
    });

    const client = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.test',
      serverId: 'srv-full-1',
      token: 'tok-123',
      catalogTtlMs: 5_000,
      fetchImpl: fetchImpl as typeof fetch,
    });

    const first = await client.list();
    expect(first && 'status' in first && first.status === 'ok').toBe(true);
    const second = await client.list();
    expect(second && 'status' in second && second.status === 'ok').toBe(true);
    expect(listCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(5_001);
    const third = await client.list();
    expect(third && 'status' in third && third.status === 'ok').toBe(true);
    expect(listCalls).toBe(2);

    const invokeUrl = `${MCP_EXTENSIONS_INVOKE_API_PATH}?serverId=srv-b`;
    expect(matchDaemonTokenRoute('POST', invokeUrl, NODE_ROLE.FULL)).toBeDefined();

    const invokeRes = await client.invoke({
      toolName: 'node_ping_tool',
      arguments: { label: 'hi' },
      targetServerId: 'srv-b',
    });
    expect(invokeRes.isError).toBeUndefined();
    expect(seenUrls.at(-1)).toBe(`https://example.test${invokeUrl}`);
  });

  it('auto-routes single node, disambiguates multi-node, and replaces stale proxy closure when TTL switches A->B or single->multi with identical schema', async () => {
    let currentTargets: NonNullable<RemoteMcpToolDescriptor['targetMachines']> = [
      { serverId: 'srv-a', nodeId: 'node-a', sourceId: 'src-1' },
    ];
    const invoked: Array<{ serverId: string | undefined; args: Record<string, unknown> }> = [];
    let nowMs = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === MCP_EXTENSIONS_API_PATH) {
        return new Response(JSON.stringify({
          groups: [{ id: 'node_tools', summary: 'Controlled node external tools.' }],
          tools: [makeRemoteTool(currentTargets)],
        } satisfies RemoteMcpExtensionCatalogResponse), { status: 200 });
      }
      if (url.pathname === MCP_EXTENSIONS_INVOKE_API_PATH) {
        const serverId = url.searchParams.get('serverId') ?? undefined;
        const body = JSON.parse(String(init?.body ?? '{}')) as { arguments?: Record<string, unknown> };
        invoked.push({ serverId, args: body.arguments ?? {} });
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: `ran-on:${serverId}` }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    });

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.test',
      serverId: 'srv-full-1',
      token: 'tok-123',
      catalogTtlMs: 1_000,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const { client, server } = await connectHarness(remoteClient);

    try {
      // 1. Single node A: auto-routes via fallbackCall and direct call
      const fbA = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: { name: 'node_ping_tool', arguments: { label: 'one' } },
        },
      });
      expect(fbA.isError).toBeUndefined();
      expect(invoked.at(-1)?.serverId).toBe('srv-a');

      const directA = await client.callTool({
        name: 'node_ping_tool',
        arguments: { label: 'two' },
      });
      expect(directA.isError).toBeUndefined();
      expect(invoked.at(-1)?.serverId).toBe('srv-a');

      // 2. TTL expires; EXACT same name, description, and schema now point ONLY to node B
      currentTargets = [{ serverId: 'srv-b', nodeId: 'node-b', sourceId: 'src-1' }];
      nowMs += 2_000;

      const fbB = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: { name: 'node_ping_tool', arguments: { label: 'three' } },
        },
      });
      expect(fbB.isError).toBeUndefined();
      expect(invoked.at(-1)?.serverId).toBe('srv-b');

      const directB = await client.callTool({
        name: 'node_ping_tool',
        arguments: { label: 'four' },
      });
      expect(directB.isError).toBeUndefined();
      expect(invoked.at(-1)?.serverId).toBe('srv-b');

      // 3. TTL expires; single (B) -> multi ([A, B]) forces `machine` disambiguation on BOTH fallbackCall and direct call
      currentTargets = [
        { serverId: 'srv-a', nodeId: 'node-a', sourceId: 'src-1' },
        { serverId: 'srv-b', nodeId: 'node-b', sourceId: 'src-1' },
      ];
      nowMs += 2_000;

      const fbMissing = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: { name: 'node_ping_tool', arguments: { label: 'five' } },
        },
      });
      expect(fbMissing.isError).toBe(true);
      expect(JSON.stringify(fbMissing.content)).toContain('node-a');
      expect(JSON.stringify(fbMissing.content)).toContain('node-b');

      const directMissing = await client.callTool({
        name: 'node_ping_tool',
        arguments: { label: 'six' },
      });
      expect(directMissing.isError).toBe(true);

      const directBad = await client.callTool({
        name: 'node_ping_tool',
        arguments: { label: 'seven', machine: 'node-missing' },
      });
      expect(directBad.isError).toBe(true);
      expect(JSON.stringify(directBad.content)).toContain('node-a, node-b');

      const directByNodeId = await client.callTool({
        name: 'node_ping_tool',
        arguments: { label: 'eight', machine: 'node-a' },
      });
      expect(directByNodeId.isError).toBeUndefined();
      expect(invoked.at(-1)?.serverId).toBe('srv-a');

      const directByServerId = await client.callTool({
        name: 'node_ping_tool',
        arguments: { label: 'nine', machine: 'srv-b' },
      });
      expect(directByServerId.isError).toBeUndefined();
      expect(invoked.at(-1)?.serverId).toBe('srv-b');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
