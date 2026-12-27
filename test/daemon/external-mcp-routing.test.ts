import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import {
  DEFAULT_REMOTE_MCP_NODE_INVOKE_TIMEOUT_MS,
  createRemoteMcpExtensionsClient,
  type RemoteMcpExtensionsClient,
} from '../../src/daemon/mcp-extensions-client.js';
import { buildHeterogeneousExternalMcpSchema } from '../../shared/external-mcp.js';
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

  it('isolates uncompilable tool schemas without throwing or retaining stale registrations while keeping valid siblings', async () => {
    let phase: 'valid' | 'broken' = 'valid';
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === MCP_EXTENSIONS_API_PATH) {
        return new Response(JSON.stringify({
          groups: [{ id: 'grp_s', summary: 'Schema test group' }],
          tools: phase === 'valid'
            ? [
                { name: 'flaky_schema_tool', groupId: 'grp_s', description: 'Valid first', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
                { name: 'good_sibling', groupId: 'grp_s', description: 'Always valid', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
              ]
            : [
                { name: 'flaky_schema_tool', groupId: 'grp_s', description: 'Broken now', inputSchema: { type: 'object', properties: { x: { type: 'strng' } } } },
                { name: 'bad_req_sibling', groupId: 'grp_s', description: 'Broken req', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: 'x' } },
                { name: 'good_sibling', groupId: 'grp_s', description: 'Always valid', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
              ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'sibling-ok' }] }), { status: 200 });
    });

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.test',
      serverId: 'srv-full-1',
      token: 'tok-123',
      catalogTtlMs: 0,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const { client, server } = await connectHarness(remoteClient);
    try {
      // First publish valid version of flaky_schema_tool
      const first = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'flaky_schema_tool' },
      });
      expect(first.isError).toBeUndefined();

      // Now switch to broken schema: MUST NOT throw, MUST drop stale registration
      phase = 'broken';
      const brokenSearch = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'flaky_schema_tool',
          fallbackCall: { name: 'flaky_schema_tool', arguments: { x: 'old' } },
        },
      });
      expect(brokenSearch.isError).toBe(true);

      const badReqSearch = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'bad_req_sibling' },
      });
      expect(badReqSearch.isError).toBeUndefined();

      // Valid sibling remains fully discoverable and callable
      const goodCall = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'good_sibling',
          fallbackCall: { name: 'good_sibling', arguments: { x: 'hello' } },
        },
      });
      expect(goodCall.isError).toBeUndefined();
      expect(JSON.stringify(goodCall.content)).toContain('sibling-ok');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('validates heterogeneous multi-node tool arguments against the chosen machine schema', async () => {
    const targetMachines = [
      {
        serverId: 'srv-a',
        nodeId: 'node-a',
        sourceId: 'src-1',
        inputSchema: {
          type: 'object',
          properties: { x: { type: 'string' }, machine: { type: 'string' } },
          required: ['x'],
          additionalProperties: false,
        },
      },
      {
        serverId: 'srv-b',
        nodeId: 'node-b',
        sourceId: 'src-1',
        inputSchema: {
          type: 'object',
          properties: { y: { type: 'number' }, machine: { type: 'string' } },
          required: ['y'],
          additionalProperties: false,
        },
      },
    ];
    const seen: Array<{ serverId: string | undefined; args: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === MCP_EXTENSIONS_API_PATH) {
        return new Response(JSON.stringify({
          groups: [{ id: 'node_tools', summary: 'Hetero' }],
          tools: [{
            name: 'hetero_op',
            groupId: 'node_tools',
            description: 'Different schemas per node',
            inputSchema: buildHeterogeneousExternalMcpSchema(targetMachines),
            targetMachines,
          }],
        } satisfies RemoteMcpExtensionCatalogResponse), { status: 200 });
      }
      if (url.pathname === MCP_EXTENSIONS_INVOKE_API_PATH) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { arguments?: Record<string, unknown> };
        seen.push({ serverId: url.searchParams.get('serverId') ?? undefined, args: body.arguments ?? {} });
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.test',
      serverId: 'srv-full-1',
      token: 'tok-123',
      catalogTtlMs: 0,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const { client, server } = await connectHarness(remoteClient);
    try {
      // Node B with valid `y` MUST succeed on both fallbackCall and direct call
      const fbB = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'hetero_op',
          fallbackCall: { name: 'hetero_op', arguments: { machine: 'node-b', y: 42 } },
        },
      });
      expect(fbB.isError).toBeUndefined();
      expect(seen.at(-1)?.serverId).toBe('srv-b');

      const directB = await client.callTool({
        name: 'hetero_op',
        arguments: { machine: 'node-b', y: 7 },
      });
      expect(directB.isError).toBeUndefined();
      expect(seen.at(-1)?.serverId).toBe('srv-b');

      // Node B with Node A's `x` MUST fail validation
      const wrongB = await client.callTool({
        name: 'hetero_op',
        arguments: { machine: 'node-b', x: 'wrong' },
      });
      expect(wrongB.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('compiles and routes heterogeneous multi-node tools that use colliding local definitions and $defs $ref pointers', async () => {
    const targetMachines = [
      {
        serverId: 'srv-a',
        nodeId: 'node-a',
        sourceId: 'src-1',
        inputSchema: {
          type: 'object',
          definitions: { value: { type: 'string' } },
          properties: { x: { $ref: '#/definitions/value' }, machine: { type: 'string' } },
          required: ['x'],
          additionalProperties: false,
        },
      },
      {
        serverId: 'srv-b',
        nodeId: 'node-b',
        sourceId: 'src-1',
        inputSchema: {
          type: 'object',
          $defs: { value: { type: 'number' } },
          properties: { x: { $ref: '#/$defs/value' }, machine: { type: 'string' } },
          required: ['x'],
          additionalProperties: false,
        },
      },
    ];
    const seen: Array<{ serverId: string | undefined; args: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === MCP_EXTENSIONS_API_PATH) {
        return new Response(JSON.stringify({
          groups: [{ id: 'ref_tools', summary: 'Ref tools' }],
          tools: [{
            name: 'ref_op',
            groupId: 'ref_tools',
            description: 'Local $ref per node',
            inputSchema: buildHeterogeneousExternalMcpSchema(targetMachines),
            targetMachines,
          }],
        } satisfies RemoteMcpExtensionCatalogResponse), { status: 200 });
      }
      if (url.pathname === MCP_EXTENSIONS_INVOKE_API_PATH) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { arguments?: Record<string, unknown> };
        seen.push({ serverId: url.searchParams.get('serverId') ?? undefined, args: body.arguments ?? {} });
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ref-ok' }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.test',
      serverId: 'srv-full-1',
      token: 'tok-123',
      catalogTtlMs: 0,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const { client, server } = await connectHarness(remoteClient);
    try {
      const fbA = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ref_op',
          fallbackCall: { name: 'ref_op', arguments: { machine: 'node-a', x: 'hello' } },
        },
      });
      expect(fbA.isError).toBeUndefined();
      expect(seen.at(-1)?.serverId).toBe('srv-a');

      const fbB = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ref_op',
          fallbackCall: { name: 'ref_op', arguments: { machine: 'node-b', x: 99 } },
        },
      });
      expect(fbB.isError).toBeUndefined();
      expect(seen.at(-1)?.serverId).toBe('srv-b');

      const directA = await client.callTool({
        name: 'ref_op',
        arguments: { machine: 'node-a', x: 'world' },
      });
      expect(directA.isError).toBeUndefined();
      expect(seen.at(-1)?.serverId).toBe('srv-a');

      const directB = await client.callTool({
        name: 'ref_op',
        arguments: { machine: 'node-b', x: 7 },
      });
      expect(directB.isError).toBeUndefined();
      expect(seen.at(-1)?.serverId).toBe('srv-b');

      const wrongA = await client.callTool({
        name: 'ref_op',
        arguments: { machine: 'node-a', x: 123 },
      });
      expect(wrongA.isError).toBe(true);

      const wrongB = await client.callTool({
        name: 'ref_op',
        arguments: { machine: 'node-b', x: 'nope' },
      });
      expect(wrongB.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('uses extended nodeInvokeTimeoutMs for targetServerId invokes (11s succeeds) while keeping legacy timeoutMs and active abort', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(_input));
      const delayMs = url.searchParams.get('serverId') === 'srv-slow-11s' ? 11_000 : 120_000;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response(JSON.stringify({ content: [{ type: 'text', text: 'slow-ok' }] }), { status: 200 }));
        }, delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        }, { once: true });
      });
    });

    const client = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.test',
      serverId: 'srv-full-1',
      token: 'tok-123',
      timeoutMs: 10_000,
      fetchImpl: fetchImpl as typeof fetch,
    });

    // 1. Node-bridged call completing at 11s succeeds (exceeds legacy 10s limit!)
    const p11s = client.invoke({ toolName: 'slow_tool', arguments: {}, targetServerId: 'srv-slow-11s' });
    await vi.advanceTimersByTimeAsync(11_100);
    const res11s = await p11s;
    expect(res11s.isError).toBeUndefined();
    expect(res11s.content[0]).toEqual({ type: 'text', text: 'slow-ok' });

    // 2. Node-bridged call exceeding nodeInvokeTimeoutMs times out cleanly
    const pTimeout = client.invoke({ toolName: 'hang_tool', arguments: {}, targetServerId: 'srv-hang' });
    await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_MCP_NODE_INVOKE_TIMEOUT_MS + 100);
    const resTimeout = await pTimeout;
    expect(resTimeout.isError).toBe(true);

    // 3. Active invalidation aborts in-flight node invoke immediately
    const pAbort = client.invoke({ toolName: 'abort_tool', arguments: {}, targetServerId: 'srv-hang' });
    await vi.advanceTimersByTimeAsync(100);
    client.invalidate?.('acl_invalidated');
    const resAbort = await pAbort;
    expect(resAbort.isError).toBe(true);
  });
});
