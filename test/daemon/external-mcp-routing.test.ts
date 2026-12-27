import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import {
  appendStructuredContentTextBlock,
  cloneExtraPreservingSymbols,
  readAbortSignalSafely,
} from '../../src/daemon/mcp-tool-discovery.js';
import { MemoryMcpResourceGuard } from '../../src/daemon/memory-mcp-resource-guard.js';
import { MEMORY_MCP_RESOURCE_ERROR } from '../../shared/session-resource-lifecycle.js';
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
  REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS,
  normalizeRemoteMcpExtensionInvokeResponse,
  type RemoteMcpExtensionCatalogResponse,
  type RemoteMcpExtensionContentBlock,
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

describe('stdio resource guard symbol preservation & security boundaries', () => {
  const stdioCaller: McpRuntimeCaller = {
    ...testCaller,
    transport: 'stdio',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeStdioGuard(maxConcurrent = 2, requestTimeoutMs = 5_000): MemoryMcpResourceGuard {
    return new MemoryMcpResourceGuard({
      maxConcurrent,
      maxRssBytes: Number.MAX_SAFE_INTEGER,
      requestTimeoutMs,
    });
  }

  it('cloneExtraPreservingSymbols preserves symbol descriptors without invoking getters or overriding signal unsafely', () => {
    const nonEnumSym = Symbol('nonEnum');
    const enumGetterSym = Symbol('enumGetter');
    const skippedSym = Symbol('skipped');
    let symbolGetterCalls = 0;
    let signalGetterCalls = 0;

    const rawExtra: Record<PropertyKey, unknown> = { ok: true };
    Object.defineProperty(rawExtra, 'signal', {
      enumerable: true,
      configurable: false,
      get() {
        signalGetterCalls += 1;
        throw new Error('signal getter should not be called');
      },
    });
    Object.defineProperty(rawExtra, nonEnumSym, {
      value: { lockId: 7 },
      enumerable: false,
      writable: false,
      configurable: false,
    });
    Object.defineProperty(rawExtra, enumGetterSym, {
      enumerable: true,
      configurable: true,
      get() {
        symbolGetterCalls += 1;
        return 'from-getter';
      },
    });
    Object.defineProperty(rawExtra, skippedSym, {
      value: 'old-lock',
      enumerable: false,
      writable: false,
      configurable: false,
    });

    const replacementSignal = new AbortController().signal;
    const cloned = cloneExtraPreservingSymbols(rawExtra, {
      signal: replacementSignal,
      skipSymbols: new Set([skippedSym]),
    });

    expect(signalGetterCalls).toBe(0);
    expect(symbolGetterCalls).toBe(0);
    expect(cloned.ok).toBe(true);
    expect(cloned.signal).toBe(replacementSignal);
    expect(Object.getOwnPropertyDescriptor(cloned, 'signal')).toMatchObject({
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(Object.getOwnPropertyDescriptor(cloned, nonEnumSym)).toEqual({
      value: { lockId: 7 },
      enumerable: false,
      writable: false,
      configurable: false,
    });
    expect(Object.getOwnPropertyDescriptor(cloned, enumGetterSym)?.get).toBeTypeOf('function');
    expect(Object.getOwnPropertyDescriptor(cloned, skippedSym)).toBeUndefined();
    expect(Object.keys(cloned)).toEqual(['ok', 'signal']);
    expect(JSON.stringify(cloned)).toBe('{"ok":true,"signal":{}}');
    expect(Object.getOwnPropertySymbols(cloned)).toEqual([nonEnumSym, enumGetterSym]);

    // Edge cases: readAbortSignalSafely handles non-objects, non-AbortSignal, and throwing getters
    expect(readAbortSignalSafely(undefined)).toBeUndefined();
    expect(readAbortSignalSafely(null)).toBeUndefined();
    expect(readAbortSignalSafely(['not-an-object'])).toBeUndefined();
    expect(readAbortSignalSafely({ signal: 'not-a-signal' })).toBeUndefined();
    expect(readAbortSignalSafely({
      get signal() {
        throw new Error('boom');
      },
    })).toBeUndefined();

    // Clone with no signal override preserves a non-enumerable signal getter once and handles throwing getter
    let nonEnumSignalCalls = 0;
    const abortedParent = new AbortController();
    abortedParent.abort(new Error('non-enum-abort'));
    const rawNonEnum: Record<PropertyKey, unknown> = { a: 1 };
    Object.defineProperty(rawNonEnum, 'signal', {
      enumerable: false,
      configurable: true,
      get() {
        nonEnumSignalCalls += 1;
        return abortedParent.signal;
      },
    });
    const clonedNoOverride = cloneExtraPreservingSymbols(rawNonEnum);
    expect(nonEnumSignalCalls).toBe(1);
    expect(clonedNoOverride.signal).toBe(abortedParent.signal);
    expect(Object.getOwnPropertyDescriptor(clonedNoOverride, 'signal')?.value).toBe(abortedParent.signal);

    // Clone with no signal override swallows throwing signal getter cleanly
    const throwingNoOverride = cloneExtraPreservingSymbols({
      a: 2,
      get signal() {
        throw new Error('signal-read-boom');
      },
    });
    expect(throwingNoOverride).toEqual({ a: 2 });

    // Edge cases: undefined, null, non-objects, and non-writable signal data property
    expect(cloneExtraPreservingSymbols(undefined, { signal: replacementSignal })).toEqual({ signal: replacementSignal });
    expect(cloneExtraPreservingSymbols(null, { signal: replacementSignal })).toEqual({ signal: replacementSignal });
    expect(cloneExtraPreservingSymbols(['not-an-object'], { signal: replacementSignal })).toEqual({ signal: replacementSignal });
    const nonWritableSignal: Record<string, unknown> = { a: 1 };
    Object.defineProperty(nonWritableSignal, 'signal', {
      value: new AbortController().signal,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    const clonedNonWritable = cloneExtraPreservingSymbols(nonWritableSignal, { signal: replacementSignal });
    expect(clonedNonWritable.a).toBe(1);
    expect(clonedNonWritable.signal).toBe(replacementSignal);
  });

  it('allows fallbackCall and direct remote tool calls over stdio with all 4 wrappers installed, releases guard slots, and fails closed on revocation/missing lock', async () => {
    let available = true;
    let currentGeneration = 1;
    let currentActor = 'actor-1';
    let invokeShouldError = false;
    const seenInvokes: Array<{ toolName: string; targetServerId?: string; args: Record<string, unknown> }> = [];
    const participantTurnCalls: number[] = [];
    const dispatchGateCalls: number[] = [];
    const resourceGuard = makeStdioGuard(2, 5_000);

    const remoteMcpExtensions: RemoteMcpExtensionsClient = {
      list: async () => (available ? {
        status: 'ok',
        catalogGeneration: currentGeneration,
        partitionKey: `part-${currentActor}`,
        catalog: {
          groups: [{ id: 'node_tools', summary: 'Controlled node external tools.' }],
          tools: [makeRemoteTool([
            { serverId: 'srv-a', nodeId: 'node-a', sourceId: 'src-a' },
            { serverId: 'srv-b', nodeId: 'node-b', sourceId: 'src-b' },
          ])],
        },
      } : { status: 'denied', httpStatus: 403 }),
      getEffectiveActorUserId: () => currentActor,
      invoke: async (params, binding) => {
        if (binding?.isCurrent && !binding.isCurrent()) {
          return { content: [{ type: 'text', text: 'stale binding' }], isError: true };
        }
        seenInvokes.push({
          toolName: params.toolName,
          targetServerId: params.targetServerId,
          args: params.arguments,
        });
        if (invokeShouldError) {
          throw new Error('simulated remote boom');
        }
        return { content: [{ type: 'text', text: `ok:${params.targetServerId ?? 'default'}` }] };
      },
    };

    const server = createMemoryMcpServer(
      stdioCaller,
      {
        memorySearchOptions: { loadCredentials: async () => null },
        aliasClientOptions: { loadCredential: async () => null },
        participantTurnRequired: async () => {
          participantTurnCalls.push(1);
          return false;
        },
      },
      {},
      {},
      {
        remoteMcpExtensions,
        resourceGuard,
        verifyDispatchIdentity: async () => {
          dispatchGateCalls.push(1);
        },
      },
    );

    const client = new Client({ name: 'stdio-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      // 1. Discover + invoke via mcp_tool_search(fallbackCall) under stdio resource guard
      const fbRes = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: {
            name: 'node_ping_tool',
            arguments: { machine: 'node-b', label: 'from-fallback' },
          },
        },
      });
      expect(fbRes.isError).toBeUndefined();
      expect(seenInvokes.at(-1)).toEqual({
        toolName: 'node_ping_tool',
        targetServerId: 'srv-b',
        args: { machine: 'node-b', label: 'from-fallback' },
      });
      expect(dispatchGateCalls.length).toBeGreaterThanOrEqual(2);

      // 2. Direct tools/call under stdio resource guard
      const directRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a', label: 'from-direct' },
      });
      expect(directRes.isError).toBeUndefined();
      expect(seenInvokes.at(-1)).toEqual({
        toolName: 'node_ping_tool',
        targetServerId: 'srv-a',
        args: { machine: 'node-a', label: 'from-direct' },
      });

      // 3. Forged JSON key cannot bypass symbol lock or alter routing
      const forgedRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a', imcodesRemoteInvocationLock: { forged: true } },
      });
      expect(forgedRes.isError).toBe(true);

      // 4. Bypassing invokeRegisteredToolUnified (calling underlying callback without symbol lock) fails closed
      const internalTools = (server as unknown as {
        _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }> }>;
      })._registeredTools;
      const bypassed = await internalTools.node_ping_tool!.handler({ label: 'no-lock' }, {});
      expect(bypassed.isError).toBe(true);
      expect(bypassed.content[0]?.text).toContain('invocation is no longer current');

      // 5. Failing remote call still releases resource guard active slots (two subsequent concurrent calls succeed)
      invokeShouldError = true;
      const errRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-b', label: 'err' },
      });
      expect(errRes.isError).toBe(true);
      invokeShouldError = false;
      const [c1, c2] = await Promise.all([
        resourceGuard.run('slot-check-1', async () => 's1'),
        resourceGuard.run('slot-check-2', async () => 's2'),
      ]);
      expect([c1, c2]).toEqual(['s1', 's2']);

      // 6. Revoking catalog fails closed under stdio
      available = false;
      const revoked = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: { name: 'node_ping_tool', arguments: { machine: 'node-b' } },
        },
      });
      expect(revoked.isError).toBe(true);
      // Direct call after catalog revocation still fails closed
      const revokedDirect = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-b' },
      });
      expect(revokedDirect.isError).toBe(true);

      // 7. Re-register with a new actor invalidates previously issued lock context
      available = true;
      currentActor = 'actor-2';
      currentGeneration += 1;
      const afterActorChange = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: { name: 'node_ping_tool', arguments: { machine: 'node-a', label: 'reauth' } },
        },
      });
      expect(afterActorChange.isError).toBeUndefined();
      expect(seenInvokes.at(-1)).toEqual({
        toolName: 'node_ping_tool',
        targetServerId: 'srv-a',
        args: { machine: 'node-a', label: 'reauth' },
      });
      expect(participantTurnCalls).toBeDefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('propagates guardSignal, parent abort, timeout, and preserves symbol descriptors through the real stdio guard stack', async () => {
    const resourceGuard = makeStdioGuard(1, 50);
    const server = createMemoryMcpServer(
      stdioCaller,
      {
        memorySearchOptions: { loadCredentials: async () => null },
        participantTurnRequired: async () => false,
      },
      {},
      {},
      {
        resourceGuard,
        verifyDispatchIdentity: async () => {},
      },
    );

    const lockSym = Symbol('probeLock');
    let capturedExtra: Record<PropertyKey, unknown> | undefined;
    let capturedSignalAbortedOnCancel = false;
    let resolveSlow!: () => void;
    const probeTool = server.registerTool(
      'probe_stdio_extra',
      {},
      async (extra: unknown) => {
        capturedExtra = extra as Record<PropertyKey, unknown>;
        return { content: [{ type: 'text' as const, text: 'ok' }] };
      },
    );

    const parentController = new AbortController();
    const rawExtra: Record<PropertyKey, unknown> = { ok: true, signal: parentController.signal };
    Object.defineProperty(rawExtra, lockSym, {
      value: { token: 'secret-lock' },
      enumerable: false,
      writable: false,
      configurable: false,
    });

    const probeRes = await (probeTool.handler as (extra: unknown) => Promise<{ isError?: boolean }>)(rawExtra);
    expect(probeRes.isError).toBeUndefined();
    expect(capturedExtra?.signal).toBeInstanceOf(AbortSignal);
    expect(capturedExtra?.signal).not.toBe(parentController.signal);
    expect(Object.getOwnPropertyDescriptor(capturedExtra, lockSym)).toEqual({
      value: { token: 'secret-lock' },
      enumerable: false,
      writable: false,
      configurable: false,
    });
    expect(Object.keys(capturedExtra ?? {})).toEqual(['ok', 'signal']);
    expect(JSON.stringify(capturedExtra)).toBe('{"ok":true,"signal":{}}');

    // Parent abort propagates to guardSignal
    let resolveAbortStarted!: () => void;
    const abortStarted = new Promise<void>((resolve) => {
      resolveAbortStarted = resolve;
    });
    const abortProbe = server.registerTool(
      'probe_stdio_abort',
      {},
      async (extra: unknown) => {
        const sig = (extra as { signal?: AbortSignal }).signal;
        return new Promise<{ content: Array<{ type: 'text'; text: string }> }>((resolve) => {
          resolveSlow = () => resolve({ content: [{ type: 'text', text: 'settled' }] });
          if (sig?.aborted) {
            capturedSignalAbortedOnCancel = true;
            resolveSlow();
            return;
          }
          sig?.addEventListener('abort', () => {
            capturedSignalAbortedOnCancel = true;
            resolveSlow();
          }, { once: true });
          resolveAbortStarted();
        });
      },
    );
    const abortPromise = (abortProbe.handler as (extra: unknown) => Promise<unknown>)({ signal: parentController.signal });
    await abortStarted;
    parentController.abort(new Error('caller_cancelled'));
    await abortPromise;
    expect(capturedSignalAbortedOnCancel).toBe(true);

    // Timeout aborts guardSignal and releases active slot after underlying settles
    let timedOutSignalAborted = false;
    let releaseHung!: () => void;
    const hungTool = server.registerTool(
      'probe_stdio_timeout',
      {},
      async (extra: unknown) => {
        const sig = (extra as { signal?: AbortSignal }).signal;
        sig?.addEventListener('abort', () => {
          timedOutSignalAborted = true;
        }, { once: true });
        await new Promise<void>((resolve) => {
          releaseHung = resolve;
        });
        return { content: [{ type: 'text' as const, text: 'late' }] };
      },
    );
    await expect(
      (hungTool.handler as (extra: unknown) => Promise<unknown>)({}),
    ).rejects.toThrow(MEMORY_MCP_RESOURCE_ERROR.REQUEST_TIMEOUT);
    expect(timedOutSignalAborted).toBe(true);
    releaseHung();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(await resourceGuard.run('after-timeout', async () => 'slot-free')).toBe('slot-free');

    await server.close();
  });

  it('reads signal getter at most once, survives throwing signal getter, and propagates non-enumerable parent signal after lock-clone on real stdio handler', async () => {
    const resourceGuard = makeStdioGuard(2, 5_000);
    const server = createMemoryMcpServer(
      stdioCaller,
      {
        memorySearchOptions: { loadCredentials: async () => null },
        participantTurnRequired: async () => false,
      },
      {},
      {},
      {
        resourceGuard,
        verifyDispatchIdentity: async () => {},
      },
    );

    let observedSignal: AbortSignal | undefined;
    const probeTool = server.registerTool(
      'probe_stdio_signal_getter',
      {},
      async (extra: unknown) => {
        observedSignal = (extra as { signal?: AbortSignal }).signal;
        return { content: [{ type: 'text' as const, text: 'ok' }] };
      },
    );

    try {
      // 1. First read returns aborted signal, any subsequent read returns a fresh non-aborted signal.
      const abortedCtrl = new AbortController();
      abortedCtrl.abort(new Error('first-read-aborted'));
      let singleReadCalls = 0;
      const singleReadExtra: Record<string, unknown> = {};
      Object.defineProperty(singleReadExtra, 'signal', {
        enumerable: true,
        configurable: true,
        get() {
          singleReadCalls += 1;
          return singleReadCalls === 1 ? abortedCtrl.signal : new AbortController().signal;
        },
      });
      const r1 = await (probeTool.handler as (extra: unknown) => Promise<{ isError?: boolean }>)(singleReadExtra);
      expect(r1.isError).toBeUndefined();
      expect(singleReadCalls).toBe(1);
      expect(observedSignal).toBeInstanceOf(AbortSignal);
      expect(observedSignal?.aborted).toBe(true);

      // 2. Throwing signal getter must not escape the real stdio guard handler.
      let throwingCalls = 0;
      const throwingExtra: Record<string, unknown> = {};
      Object.defineProperty(throwingExtra, 'signal', {
        enumerable: true,
        configurable: true,
        get() {
          throwingCalls += 1;
          throw new Error('signal-read');
        },
      });
      const r2 = await (probeTool.handler as (extra: unknown) => Promise<{ isError?: boolean }>)(throwingExtra);
      expect(r2.isError).toBeUndefined();
      expect(throwingCalls).toBe(1);
      expect(observedSignal).toBeInstanceOf(AbortSignal);
      expect(observedSignal?.aborted).toBe(false);

      // 3. Non-enumerable parent signal getter cloned via attachLockedInvocationExtra path (no signal override)
      // must propagate cancellation through the real stdio resource guard without evaluating twice.
      const nonEnumParent = new AbortController();
      nonEnumParent.abort(new Error('non-enum-cancelled'));
      let nonEnumCalls = 0;
      const nonEnumExtra: Record<string, unknown> = {};
      Object.defineProperty(nonEnumExtra, 'signal', {
        enumerable: false,
        configurable: true,
        get() {
          nonEnumCalls += 1;
          return nonEnumParent.signal;
        },
      });
      const lockCloned = cloneExtraPreservingSymbols(nonEnumExtra);
      const r3 = await (probeTool.handler as (extra: unknown) => Promise<{ isError?: boolean }>)(lockCloned);
      expect(r3.isError).toBeUndefined();
      expect(nonEnumCalls).toBe(1);
      expect(observedSignal).toBeInstanceOf(AbortSignal);
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('keeps maxConcurrent=1 throttling intact for nested mcp_tool_search fallbackCall under stdio', async () => {
    const resourceGuard = makeStdioGuard(1, 5_000);
    const remoteMcpExtensions: RemoteMcpExtensionsClient = {
      list: async () => ({
        status: 'ok',
        catalogGeneration: 1,
        partitionKey: 'part-1',
        catalog: {
          groups: [{ id: 'node_tools', summary: 'Controlled node external tools.' }],
          tools: [makeRemoteTool([{ serverId: 'srv-a', nodeId: 'node-a', sourceId: 'src-a' }])],
        },
      }),
      invoke: async () => ({ content: [{ type: 'text', text: 'should-not-run' }] }),
    };
    const server = createMemoryMcpServer(
      stdioCaller,
      { memorySearchOptions: { loadCredentials: async () => null } },
      {},
      {},
      { remoteMcpExtensions, resourceGuard },
    );
    const client = new Client({ name: 'stdio-max1-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: { name: 'node_ping_tool', arguments: { machine: 'node-a' } },
        },
      });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res)).toContain(MEMORY_MCP_RESOURCE_ERROR.CONCURRENCY_LIMIT);
      // Outer slot must still be released cleanly afterwards.
      expect(await resourceGuard.run('after-nested-limit', async () => 'ok')).toBe('ok');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('appendStructuredContentTextBlock and stdio remote extension JSON mirroring', () => {
  const stdioCaller: McpRuntimeCaller = {
    userId: 'user-owner',
    transport: 'stdio',
    namespace: {
      scope: 'personal',
      projectId: 'repo-1',
      userId: 'user-owner',
    },
  };

  function makeStdioGuard(maxConcurrent = 2, requestTimeoutMs = 5_000): MemoryMcpResourceGuard {
    return new MemoryMcpResourceGuard({
      maxConcurrent,
      maxRssBytes: Number.MAX_SAFE_INTEGER,
      requestTimeoutMs,
    });
  }

  it('appends serialized JSON without mutating input and deduplicates exact and equivalent JSON blocks', () => {
    const structured = { items: [{ id: 'a', ok: true }], total: 1 };
    const summaryContent: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: '1 item(s)' }];
    const appended = appendStructuredContentTextBlock(summaryContent, structured);
    expect(summaryContent).toEqual([{ type: 'text', text: '1 item(s)' }]);
    expect(appended).toEqual([
      { type: 'text', text: '1 item(s)' },
      { type: 'text', text: JSON.stringify(structured) },
    ]);

    // Empty content -> single JSON text block
    expect(appendStructuredContentTextBlock([], structured)).toEqual([
      { type: 'text', text: JSON.stringify(structured) },
    ]);

    // undefined structuredContent -> returns exact same reference untouched
    expect(appendStructuredContentTextBlock(summaryContent, undefined)).toBe(summaryContent);

    // Non-JSON text / invalid JSON brace prefix never throws and still appends
    const invalidJsonBlocks: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: '{invalid' }];
    expect(appendStructuredContentTextBlock(invalidJsonBlocks, structured)).toEqual([
      { type: 'text', text: '{invalid' },
      { type: 'text', text: JSON.stringify(structured) },
    ]);

    // Invalid JSON followed later by a valid equivalent JSON block -> deduplicates without throwing
    const invalidThenValid: RemoteMcpExtensionContentBlock[] = [
      { type: 'text', text: '{not-valid-json' },
      { type: 'text', text: '{\n  "total": 1,\n  "items": [{ "ok": true, "id": "a" }]\n}' },
    ];
    expect(appendStructuredContentTextBlock(invalidThenValid, structured)).toBe(invalidThenValid);

    // Exact JSON (and whitespace-padded exact JSON) -> deduplicates
    const exactBlock: RemoteMcpExtensionContentBlock[] = [
      { type: 'text', text: `  ${JSON.stringify(structured)}  ` },
    ];
    expect(appendStructuredContentTextBlock(exactBlock, structured)).toBe(exactBlock);

    // Serialization failure (circular ref / throwing getter) -> returns content untouched
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(appendStructuredContentTextBlock(summaryContent, circular)).toBe(summaryContent);
    const throwingObj: Record<string, unknown> = {};
    Object.defineProperty(throwingObj, 'boom', {
      enumerable: true,
      get() {
        throw new Error('serialize-boom');
      },
    });
    expect(appendStructuredContentTextBlock(summaryContent, throwingObj)).toBe(summaryContent);

    // Size ceiling: exact REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS appends; +1 skips
    const wrapperOverhead = JSON.stringify({ data: '' }).length;
    const exactPayload = { data: 'x'.repeat(REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS - wrapperOverhead) };
    expect(JSON.stringify(exactPayload).length).toBe(REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS);
    const atLimit = appendStructuredContentTextBlock(summaryContent, exactPayload);
    expect(atLimit).toHaveLength(2);
    expect(atLimit[1]).toEqual({ type: 'text', text: JSON.stringify(exactPayload) });

    const overPayload = { data: 'x'.repeat(REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS - wrapperOverhead + 1) };
    expect(JSON.stringify(overPayload).length).toBe(REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS + 1);
    expect(appendStructuredContentTextBlock(summaryContent, overPayload)).toBe(summaryContent);

    // Own "__proto__" key in JSON must NOT falsely deduplicate against an object missing it
    const withOwnProto = JSON.parse('{"__proto__":{"a":1,"b":2}}') as Record<string, unknown>;
    const emptyJsonContent: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: '{}' }];
    const protoAppended = appendStructuredContentTextBlock(emptyJsonContent, withOwnProto);
    expect(protoAppended).toHaveLength(2);
    expect(protoAppended[1]).toEqual({ type: 'text', text: '{"__proto__":{"a":1,"b":2}}' });

    const matchingProtoContent: RemoteMcpExtensionContentBlock[] = [
      { type: 'text', text: '{\n  "__proto__": { "b": 2, "a": 1 }\n}' },
    ];
    expect(appendStructuredContentTextBlock(matchingProtoContent, withOwnProto)).toBe(matchingProtoContent);

    // Array structuredContent equivalence
    const arr = [{ b: 2, a: 1 }];
    const prettyArr: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: '[ { "a": 1, "b": 2 } ]' }];
    expect(appendStructuredContentTextBlock(prettyArr, arr)).toBe(prettyArr);

    // JSON numeric equivalence: -0.0 and 0 serialize identically and must deduplicate
    const negZeroBlock: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: '{ "value": -0.0 }' }];
    expect(appendStructuredContentTextBlock(negZeroBlock, { value: 0 })).toBe(negZeroBlock);
    expect(appendStructuredContentTextBlock(negZeroBlock, { value: -0 })).toBe(negZeroBlock);

    // Own key named "hasOwnProperty" and same-length distinct "__proto__" key
    const protoOne = JSON.parse('{"__proto__":1}') as Record<string, unknown>;
    const otherKey: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: '{"b":1}' }];
    expect(appendStructuredContentTextBlock(otherKey, protoOne)).toHaveLength(2);
    const hasOwnKey = { hasOwnProperty: 1 };
    const prettyHasOwnKey: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: '{\n  "hasOwnProperty": 1\n}' }];
    expect(appendStructuredContentTextBlock(prettyHasOwnKey, hasOwnKey)).toBe(prettyHasOwnKey);

    // Deeply nested valid JSON candidate must not overflow stack or break mirroring/dedup
    const deepText = `{"rows":${'['.repeat(5000)}1${']'.repeat(5000)}}`;
    const normalizedDeep = normalizeRemoteMcpExtensionInvokeResponse({
      content: [{ type: 'text', text: deepText }],
      structuredContent: { value: 0 },
    });
    expect(normalizedDeep.ok).toBe(true);
    if (!normalizedDeep.ok) throw new Error('expected deep response to pass normalization');
    const deepAppended = appendStructuredContentTextBlock(
      normalizedDeep.value.content,
      normalizedDeep.value.structuredContent,
    );
    expect(deepAppended).toEqual([
      { type: 'text', text: deepText },
      { type: 'text', text: '{"value":0}' },
    ]);

    // Deeply nested non-matching candidate followed by a valid equivalent JSON block -> no throw & no duplicate
    const deepThenEquivalent: RemoteMcpExtensionContentBlock[] = [
      { type: 'text', text: deepText },
      { type: 'text', text: '{ "value": -0.0 }' },
    ];
    expect(appendStructuredContentTextBlock(deepThenEquivalent, { value: 0 })).toBe(deepThenEquivalent);

    // Deeply nested matching target & candidate (whitespace difference) -> iterative dedup without RangeError
    const deepPrettyText = `{ "rows": ${'['.repeat(5000)}1${']'.repeat(5000)} }`;
    const deepTarget = JSON.parse(deepText) as Record<string, unknown>;
    const deepMatchingContent: RemoteMcpExtensionContentBlock[] = [{ type: 'text', text: deepPrettyText }];
    expect(appendStructuredContentTextBlock(deepMatchingContent, deepTarget)).toBe(deepMatchingContent);
  });

  it('mirrors structuredContent into content for direct and fallbackCall stdio invocations across summary, image, dedup, empty, and error responses', async () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    type MockMode = 'summary' | 'image_summary' | 'pretty_dup' | 'empty' | 'error' | 'undefined' | 'oversized';
    let mode: MockMode = 'summary';
    const oversizedWrapper = JSON.stringify({ data: '' }).length;
    const oversizedValue = { data: 'z'.repeat(REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS - oversizedWrapper + 1) };

    const remoteMcpExtensions: RemoteMcpExtensionsClient = {
      list: async () => ({
        status: 'ok',
        catalogGeneration: 1,
        partitionKey: 'part-compat',
        catalog: {
          groups: [{ id: 'node_tools', summary: 'Controlled node external tools.' }],
          tools: [makeRemoteTool([{ serverId: 'srv-a', nodeId: 'node-a', sourceId: 'src-a' }])],
        },
      }),
      invoke: async () => {
        switch (mode) {
          case 'summary':
            return {
              content: [{ type: 'text', text: '8 item(s)' }],
              structuredContent: { items: [{ id: 'dev-1' }, { id: 'dev-2' }], total: 8 },
            };
          case 'image_summary':
            return {
              content: [
                { type: 'image', data: pngBase64, mimeType: 'image/png' },
                { type: 'text', text: 'screenshot ready' },
              ],
              structuredContent: { width: 1080, height: 1920 },
            };
          case 'pretty_dup':
            return {
              content: [{ type: 'text', text: '{\n  "total": 8,\n  "items": [\n    { "id": "dev-1" }\n  ]\n}' }],
              structuredContent: { items: [{ id: 'dev-1' }], total: 8 },
            };
          case 'empty':
            return {
              content: [],
              structuredContent: { status: 'ready', count: 3 },
            };
          case 'error':
            return {
              content: [{ type: 'text', text: 'operation failed' }],
              structuredContent: { code: 'E_BUSY', retryable: true },
              isError: true,
            };
          case 'undefined':
            return {
              content: [{ type: 'text', text: 'plain only' }],
            };
          case 'oversized':
            return {
              content: [{ type: 'text', text: 'large payload' }],
              structuredContent: oversizedValue,
            };
        }
      },
    };

    const server = createMemoryMcpServer(
      stdioCaller,
      {
        memorySearchOptions: { loadCredentials: async () => null },
        aliasClientOptions: { loadCredential: async () => null },
      },
      {},
      {},
      {
        remoteMcpExtensions,
        resourceGuard: makeStdioGuard(2, 5_000),
      },
    );
    const client = new Client({ name: 'stdio-structured-compat-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      // 1. Summary-only + structuredContent via mcp_tool_search(fallbackCall)
      mode = 'summary';
      const expectedSummary = { items: [{ id: 'dev-1' }, { id: 'dev-2' }], total: 8 };
      const fbSummary = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'node_ping_tool',
          fallbackCall: { name: 'node_ping_tool', arguments: { machine: 'node-a', label: 'fb' } },
        },
      });
      expect(fbSummary.isError).toBeUndefined();
      expect(fbSummary.structuredContent).toEqual(expectedSummary);
      expect(fbSummary.content).toEqual([
        { type: 'text', text: '8 item(s)' },
        { type: 'text', text: JSON.stringify(expectedSummary) },
      ]);

      // 2. Summary-only + structuredContent via direct tools/call
      const directSummary = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a', label: 'direct' },
      });
      expect(directSummary.isError).toBeUndefined();
      expect(directSummary.structuredContent).toEqual(expectedSummary);
      expect(directSummary.content).toEqual([
        { type: 'text', text: '8 item(s)' },
        { type: 'text', text: JSON.stringify(expectedSummary) },
      ]);

      // 3. Image + summary text + structuredContent preserves block order and appends JSON
      mode = 'image_summary';
      const imageRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a' },
      });
      expect(imageRes.content).toEqual([
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
        { type: 'text', text: 'screenshot ready' },
        { type: 'text', text: JSON.stringify({ width: 1080, height: 1920 }) },
      ]);
      expect(imageRes.structuredContent).toEqual({ width: 1080, height: 1920 });

      // 4. Pretty-printed / key-reordered equivalent JSON is not duplicated
      mode = 'pretty_dup';
      const dupRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a' },
      });
      expect(dupRes.content).toHaveLength(1);
      expect(dupRes.structuredContent).toEqual({ items: [{ id: 'dev-1' }], total: 8 });

      // 5. Empty content produces single JSON text block
      mode = 'empty';
      const emptyRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a' },
      });
      expect(emptyRes.content).toEqual([
        { type: 'text', text: JSON.stringify({ status: 'ready', count: 3 }) },
      ]);
      expect(emptyRes.structuredContent).toEqual({ status: 'ready', count: 3 });

      // 6. Error response with structuredContent mirrors structured error details into content
      mode = 'error';
      const errRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a' },
      });
      expect(errRes.isError).toBe(true);
      expect(errRes.structuredContent).toEqual({ code: 'E_BUSY', retryable: true });
      expect(errRes.content).toEqual([
        { type: 'text', text: 'operation failed' },
        { type: 'text', text: JSON.stringify({ code: 'E_BUSY', retryable: true }) },
      ]);

      // 7. Undefined structuredContent leaves content untouched
      mode = 'undefined';
      const undefRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a' },
      });
      expect(undefRes.content).toEqual([{ type: 'text', text: 'plain only' }]);
      expect(undefRes.structuredContent).toBeUndefined();

      // 8. Oversized structuredContent exceeding REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS skips appending safely
      mode = 'oversized';
      const overRes = await client.callTool({
        name: 'node_ping_tool',
        arguments: { machine: 'node-a' },
      });
      expect(overRes.content).toEqual([{ type: 'text', text: 'large payload' }]);
      expect(overRes.structuredContent).toEqual(oversizedValue);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
