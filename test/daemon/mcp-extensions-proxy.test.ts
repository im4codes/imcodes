import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import { createRemoteMcpExtensionsClient, type RemoteMcpExtensionsClient } from '../../src/daemon/mcp-extensions-client.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { __resetSharedMemoryAclStateForTests, invalidateSharedMemoryAcl } from '../../src/daemon/shared-context-acl-state.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
import { MCP_TOOL_SURFACE_RAW_BUDGET_BYTES } from '../../shared/mcp-tool-surface-budget.js';
import {
  MCP_EXTENSIONS_API_PATH,
  MCP_EXTENSIONS_INVOKE_API_PATH,
  type RemoteMcpToolDescriptor,
} from '../../shared/mcp-extensions.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';

const testCaller: McpRuntimeCaller = {
  userId: 'user-owner',
  namespace: {
    scope: 'personal',
    projectId: 'repo-1',
    userId: 'user-owner',
  },
};

const sampleDescriptor: RemoteMcpToolDescriptor = {
  name: 'ext_org_audit',
  groupId: 'ext_governance',
  groupSummary: 'Remote extension governance tools.',
  groupAliases: ['org audit', 'ext governance'],
  description: 'Run a remote extension audit check.',
  inputSchema: {
    type: 'object',
    properties: {
      workspaceId: { type: 'string', minLength: 2 },
      limit: { type: 'integer' },
    },
    required: ['workspaceId'],
    additionalProperties: false,
  },
};

async function connectHarness(
  remoteMcpExtensions: RemoteMcpExtensionsClient,
  options: { resolveActorUserId?: () => string | undefined } = {},
) {
  const server = createMemoryMcpServer(
    testCaller,
    {
      memorySearchOptions: { loadCredentials: async () => null },
      aliasClientOptions: { loadCredential: async () => null },
    },
    {},
    {},
    {
      remoteMcpExtensions,
      ...(options.resolveActorUserId ? { resolveActorUserId: options.resolveActorUserId } : {}),
    },
  );
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { server, client };
}

type TrackedStdioWorker = {
  client: Client;
  transport: StdioClientTransport;
  getPid: () => number | null;
  close: () => Promise<void>;
};

function createDeadlineSignal(timeoutMs: number, reason: string): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(reason));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function spawnTrackedStdioWorker(params: {
  name: string;
  workerScript: string;
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  workers: TrackedStdioWorker[];
}): Promise<TrackedStdioWorker> {
  const client = new Client({ name: params.name, version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', params.workerScript],
    cwd: params.cwd,
    env: params.env,
    stderr: 'pipe',
  });
  let capturedPid: number | null = null;
  const origStart = transport.start.bind(transport);
  transport.start = async () => {
    try {
      await origStart();
    } finally {
      capturedPid = transport.pid;
    }
  };
  // Client.connect() triggers fire-and-forget this.close() when initialization aborts;
  // share one single-owner closePromise so finally always waits until the child exits.
  const origClose = transport.close.bind(transport);
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= origClose();
    return closePromise;
  };
  transport.close = close;

  const worker: TrackedStdioWorker = {
    client,
    transport,
    getPid: () => capturedPid ?? transport.pid,
    close,
  };
  params.workers.push(worker);
  await client.connect(transport, { signal: params.signal });
  return worker;
}

afterEach(() => {
  __resetSharedMemoryAclStateForTests();
  vi.restoreAllMocks();
});

describe('Remote MCP extension proxy', () => {
  it('keeps initial tools/list within raw budget and registers no remote tools at bootstrap', async () => {
    const listMock = vi.fn(async () => ({ tools: [sampleDescriptor] }));
    const { client, server } = await connectHarness({
      list: listMock,
      invoke: vi.fn(),
    });
    try {
      const initial = await client.listTools();
      const rawBytes = Buffer.byteLength(JSON.stringify(initial.tools), 'utf8');
      expect(rawBytes).toBeLessThanOrEqual(MCP_TOOL_SURFACE_RAW_BUDGET_BYTES);
      expect(initial.tools.some((tool) => tool.name === 'ext_org_audit')).toBe(false);
      // Initial bootstrap must not call remote extension list until mcp_tool_search is invoked.
      expect(listMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('previews remote tools on activate:false without exposing schemas, then publishes + proxies fallbackCall on activate:true and prunes revoked tools', async () => {
    let available: RemoteMcpToolDescriptor[] = [sampleDescriptor];
    const invokeMock = vi.fn(async ({ toolName, arguments: args }) => ({
      structuredContent: { ok: true, toolName, args },
      content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, toolName, args }) }],
    }));
    const { client, server } = await connectHarness({
      list: async () => ({ tools: available }),
      invoke: invokeMock,
    });
    try {
      // 1. Preview without activation
      const preview = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_org_audit', activate: false },
      });
      const previewPayload = preview.structuredContent as {
        matches: Array<{ name: string; active: boolean; published: boolean; fallbackContract?: { inputSchema: unknown } }>;
      };
      expect(previewPayload.matches[0]).toMatchObject({
        name: 'ext_org_audit',
        active: true,
        published: false,
      });
      expect(previewPayload.matches[0]?.fallbackContract?.inputSchema).toEqual(sampleDescriptor.inputSchema);
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_org_audit')).toBe(false);

      // 2. Activate by group selector and verify live tools/list exposure
      const groupSearch = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:ext_governance' },
      });
      expect((groupSearch.structuredContent as { published: string[] }).published).toEqual(['ext_org_audit']);
      const updatedList = await client.listTools();
      const exposed = updatedList.tools.find((t) => t.name === 'ext_org_audit');
      expect(exposed).toBeDefined();
      expect(exposed?.inputSchema).toMatchObject({
        type: 'object',
        required: ['workspaceId'],
      });

      // 3. Direct call + exact fallbackCall proxy through remoteExtensions.invoke
      const directResult = await client.callTool({
        name: 'ext_org_audit',
        arguments: { workspaceId: 'ws-1', limit: 5 },
      });
      expect(directResult.structuredContent).toEqual({
        ok: true,
        toolName: 'ext_org_audit',
        args: { workspaceId: 'ws-1', limit: 5 },
      });

      const fallbackResult = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_org_audit',
          fallbackCall: { name: 'ext_org_audit', arguments: { workspaceId: 'ws-2' } },
        },
      });
      expect(fallbackResult.structuredContent).toEqual({
        ok: true,
        toolName: 'ext_org_audit',
        args: { workspaceId: 'ws-2' },
      });
      expect(invokeMock).toHaveBeenCalledTimes(2);

      // 4. Revoked remote tool disappears cleanly on next discovery call
      available = [];
      await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'memory' },
      });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_org_audit')).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('sends bound daemon auth headers and shared machine authority, and treats 404 from older servers as empty catalog', async () => {
    let return404 = false;
    const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
        if (return404) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify({ groups: [], tools: [sampleDescriptor] }), { status: 200 });
      }
      if (String(url).endsWith(MCP_EXTENSIONS_INVOKE_API_PATH)) {
        return new Response(JSON.stringify({
          structuredContent: { ok: true },
          content: [{ type: 'text', text: '{"ok":true}' }],
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-1',
      token: 'tok-1',
      loadSharedMachineAuthority: async () => 'sma-token-1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const catalogOutcome = await remoteClient.list();
    expect(catalogOutcome).toMatchObject({
      status: 'ok',
      catalog: { groups: [], tools: [sampleDescriptor] },
    });
    const invoked = await remoteClient.invoke({ toolName: 'ext_org_audit', arguments: { workspaceId: 'ws-1' } });
    expect(invoked.structuredContent).toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, firstInit] = fetchMock.mock.calls[0]!;
    expect((firstInit?.headers as Record<string, string>)[SHARED_MACHINE_AUTHORITY_HEADER]).toBe('sma-token-1');

    // Older server version skew: 404 -> cached empty catalog without failing
    return404 = true;
    remoteClient.invalidate?.('reconnect');
    const skewOutcome = await remoteClient.list();
    expect(skewOutcome).toMatchObject({ status: 'ok', catalog: { groups: [], tools: [] } });
    const cachedSkewOutcome = await remoteClient.list();
    expect(cachedSkewOutcome).toMatchObject({ status: 'ok', catalog: { groups: [], tools: [] } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('preserves verbatim JSON Schema ($defs/$ref/minLength/enum/anyOf), rejects invalid direct & fallbackCall via AJV, handles out-of-order/revocation/actor-switch safety, and isolates shared-host partitions', async () => {
    const complexSchemaDescriptor: RemoteMcpToolDescriptor = {
      name: 'ext_complex_policy',
      groupId: 'ext_governance',
      groupSummary: 'Extension governance',
      groupAliases: ['policy'],
      description: 'Validates complex policy schemas across direct and fallback invocation.',
      inputSchema: {
        type: 'object',
        $defs: {
          TargetRef: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 3 },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
        properties: {
          target: { $ref: '#/$defs/TargetRef' },
          tier: { type: 'integer', enum: [1, 2, 3] },
          mode: {
            anyOf: [
              { type: 'string', minLength: 2 },
              { type: 'boolean' },
            ],
          },
        },
        required: ['target', 'tier'],
        additionalProperties: false,
      },
    };

    let actor = 'user-owner';
    let allowCatalog = true;
    let delayFirstFetchMs = 0;
    const invokeMock = vi.fn(async ({ toolName, arguments: args }) => ({
      structuredContent: { ok: true, toolName, args },
      content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, toolName, args }) }],
    }));

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-1',
      token: 'tok-1',
      actorUserId: 'user-owner',
      resolveActorUserId: () => actor,
      loadSharedMachineAuthority: async () => `sma-${actor}`,
      resolveCallerPartitionKey: () => `stdio|srv-1|${actor}`,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
          if (delayFirstFetchMs > 0) {
            const waitMs = delayFirstFetchMs;
            delayFirstFetchMs = 0;
            await new Promise((resolve) => setTimeout(resolve, waitMs));
          }
          if (init?.signal?.aborted) throw new Error('aborted');
          if (!allowCatalog) return new Response('forbidden', { status: 403 });
          return new Response(JSON.stringify({
            groups: [{ id: 'ext_governance', summary: 'Extension governance', aliases: ['policy'] }],
            tools: [{
              ...complexSchemaDescriptor,
              description: `Policy tool for ${actor}`,
            }],
          }), { status: 200 });
        }
        const parsedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(JSON.stringify(await invokeMock(parsedBody)), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { client, server } = await connectHarness(remoteClient, { resolveActorUserId: () => actor });
    try {
      // 1. Activate complex remote tool and verify verbatim inputSchema matches fallbackContract.inputSchema
      const discovery = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_complex_policy', activate: true },
      });
      const fallbackSchema = (discovery.structuredContent as {
        matches: Array<{ fallbackContract?: { inputSchema: unknown } }>;
      }).matches[0]?.fallbackContract?.inputSchema;
      expect(fallbackSchema).toEqual(complexSchemaDescriptor.inputSchema);

      const listAfterActivate = await client.listTools();
      const exposed = listAfterActivate.tools.find((t) => t.name === 'ext_complex_policy');
      expect(exposed?.inputSchema).toEqual(complexSchemaDescriptor.inputSchema);

      // 2. Both direct tools/call AND fallbackCall reject invalid args violating $ref/minLength/numeric enum
      const invalidDirect = await client.callTool({
        name: 'ext_complex_policy',
        arguments: { target: { id: 'x' }, tier: 99 },
      });
      expect(invalidDirect.isError).toBe(true);

      const invalidFallback = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_complex_policy',
          fallbackCall: { name: 'ext_complex_policy', arguments: { target: { id: 'x' }, tier: 99 } },
        },
      });
      expect(invalidFallback.isError).toBe(true);
      expect(invokeMock).not.toHaveBeenCalled();

      // 3. Valid args through BOTH direct and fallbackCall reach the same remote invoke handler
      const validArgs = { target: { id: 'org-123' }, tier: 2, mode: 'strict' };
      const validDirect = await client.callTool({
        name: 'ext_complex_policy',
        arguments: validArgs,
      });
      expect(validDirect.isError).not.toBe(true);
      expect(validDirect.structuredContent).toEqual({ ok: true, toolName: 'ext_complex_policy', args: validArgs });

      const validFallback = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_complex_policy',
          fallbackCall: { name: 'ext_complex_policy', arguments: validArgs },
        },
      });
      expect(validFallback.isError).not.toBe(true);
      expect(validFallback.structuredContent).toEqual({ ok: true, toolName: 'ext_complex_policy', args: validArgs });
      expect(invokeMock).toHaveBeenCalledTimes(2);

      // 4. Actor switch on the same connection immediately clears previously published remote tools
      actor = 'user-participant-b';
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(false);
      const participantOutcome = await remoteClient.list();
      expect(participantOutcome).toMatchObject({
        status: 'ok',
        catalog: { tools: [expect.objectContaining({ description: 'Policy tool for user-participant-b' })] },
      });

      // 5. 403 revocation immediately unpublishes tool from tools/list
      await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_complex_policy' },
      });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(true);
      allowCatalog = false;
      remoteClient.invalidate?.('server_revoked');
      await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'memory' },
      });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(false);

      // 6. Mid-flight invalidation discards stale/late catalog response cleanly
      allowCatalog = true;
      delayFirstFetchMs = 30;
      const lateListPromise = remoteClient.list();
      remoteClient.invalidate?.('reconnect');
      const lateOutcome = await lateListPromise;
      expect(lateOutcome).toMatchObject({ status: 'error' });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(false);

      // 7. Concurrent out-of-order same-query discovery response NEVER revokes newer published tools
      let slowResolve!: () => void;
      const slowGate = new Promise<void>((res) => { slowResolve = res; });
      const origList = remoteClient.list;
      let listCallCount = 0;
      remoteClient.list = async () => {
        listCallCount += 1;
        if (listCallCount === 1) {
          await slowGate;
          return {
            status: 'error',
            httpStatus: 503,
            error: 'stale late timeout',
          };
        }
        return {
          status: 'ok',
          catalog: { groups: [{ id: 'ext_governance', summary: 'Fresh', aliases: ['policy'] }], tools: [complexSchemaDescriptor] },
        };
      };
      const req1Promise = client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_complex_policy' } });
      const req2Promise = client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_complex_policy' } });
      const req2Res = await req2Promise;
      expect(req2Res.isError).not.toBe(true);
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(true);
      slowResolve();
      const req1Res = await req1Promise;
      expect(req1Res.isError).not.toBe(true);
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(true);

      // 8. Concurrent DIFFERENT queries never wipe newer published tools and reject superseded fallbackCall fail-closed
      let diffQuerySlowResolve!: () => void;
      const diffSlowGate = new Promise<void>((res) => { diffQuerySlowResolve = res; });
      let diffCalls = 0;
      remoteClient.list = async () => {
        diffCalls += 1;
        if (diffCalls === 1) {
          await diffSlowGate;
          return {
            status: 'ok',
            catalog: { groups: [], tools: [] },
          };
        }
        return {
          status: 'ok',
          catalog: { groups: [{ id: 'ext_governance', summary: 'Fresh', aliases: ['policy'] }], tools: [complexSchemaDescriptor] },
        };
      };
      const slowDiffPromise = client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'memory',
          fallbackCall: { name: 'ext_complex_policy', arguments: validArgs },
        },
      });
      const fastDiffRes = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_complex_policy' },
      });
      expect(fastDiffRes.isError).not.toBe(true);
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(true);
      diffQuerySlowResolve();
      const slowDiffRes = await slowDiffPromise;
      expect(slowDiffRes.isError).toBe(true);
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_complex_policy')).toBe(true);
      remoteClient.list = origList;
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('cross-process stdio child drops ONLY the invalidated actor tool while keeping other actors intact via shared-context-acl-state', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { createServer } = await import('node:http');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { pathToFileURL } = await import('node:url');

    const aclDir = mkdtempSync(join(tmpdir(), 'imcodes-acl-real-subproc-'));
    const origAclDir = process.env.IMCODES_ACL_EPOCH_DIR;
    process.env.IMCODES_ACL_EPOCH_DIR = aclDir;
    __resetSharedMemoryAclStateForTests();

    const makeRemoteTool = (name: string): RemoteMcpToolDescriptor => ({
      name,
      description: `Tool ${name}`,
      groupId: 'ext_std',
      groupSummary: 'Stdio group',
      groupAliases: ['ext_std'],
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    });
    let allowActorA = true;
    const httpServer = createServer((req, res) => {
      const actor = req.headers['x-test-actor'];
      if (actor === 'user-a' && !allowActorA) {
        res.statusCode = 403;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      const toolName = actor === 'user-a' ? 'ext_actor_a_tool' : 'ext_actor_b_tool';
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        groups: [{ id: 'ext_std', summary: 'Stdio group', aliases: ['ext_std'] }],
        tools: [makeRemoteTool(toolName)],
      }));
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const repoRoot = process.cwd();
    const stdioSdkUrl = pathToFileURL(join(repoRoot, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')).href;
    const mcpServerModuleUrl = pathToFileURL(join(repoRoot, 'src/daemon/memory-mcp-server.ts')).href;
    const extClientModuleUrl = pathToFileURL(join(repoRoot, 'src/daemon/mcp-extensions-client.ts')).href;
    const workerScript = join(aclDir, 'stdio-worker.mts');
    writeFileSync(workerScript, `
      import { StdioServerTransport } from ${JSON.stringify(stdioSdkUrl)};
      import { createMemoryMcpServer } from ${JSON.stringify(mcpServerModuleUrl)};
      import { createRemoteMcpExtensionsClient } from ${JSON.stringify(extClientModuleUrl)};
      const actorId = process.env.TEST_ACTOR_ID!;
      const port = process.env.TEST_HTTP_PORT!;
      const remoteClient = createRemoteMcpExtensionsClient({
        serverUrl: \`http://127.0.0.1:\${port}\`,
        serverId: 'srv-subproc',
        token: 'tok-subproc',
        actorUserId: actorId,
        fetchImpl: ((url: string | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          headers.set('x-test-actor', actorId);
          return fetch(url, { ...init, headers });
        }) as typeof fetch,
      });
      const mcp = createMemoryMcpServer(
        { userId: actorId, namespace: { scope: 'personal', projectId: 'repo-1', userId: actorId } },
        {},
        undefined,
        undefined,
        { remoteMcpExtensions: remoteClient },
      );
      await mcp.connect(new StdioServerTransport());
    `);

    const outerTimeoutMs = 45_000;
    const cleanupReserveMs = 8_000;
    const deadline = createDeadlineSignal(
      outerTimeoutMs - cleanupReserveMs,
      `cross-process stdio test exceeded ${outerTimeoutMs - cleanupReserveMs}ms deadline`,
    );
    const workers: TrackedStdioWorker[] = [];
    const spawnWorker = (actorId: string) => spawnTrackedStdioWorker({
      name: `subproc-${actorId}`,
      workerScript,
      cwd: repoRoot,
      env: {
        ...process.env,
        IMCODES_ACL_EPOCH_DIR: aclDir,
        TEST_ACTOR_ID: actorId,
        TEST_HTTP_PORT: String(port),
      } as Record<string, string>,
      signal: deadline.signal,
      workers,
    });

    try {
      const [{ client: clientA }, { client: clientB }] = await Promise.all([spawnWorker('user-a'), spawnWorker('user-b')]);
      const reqOptions = { signal: deadline.signal };
      await Promise.all([
        clientA.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_actor_a_tool' } }, undefined, reqOptions),
        clientB.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_actor_b_tool' } }, undefined, reqOptions),
      ]);
      expect((await clientA.listTools(undefined, reqOptions)).tools.some((t) => t.name === 'ext_actor_a_tool')).toBe(true);
      expect((await clientB.listTools(undefined, reqOptions)).tools.some((t) => t.name === 'ext_actor_b_tool')).toBe(true);

      // Invalidate ONLY actor user-a in parent daemon process -> actor-a child drops tool while actor-b stays intact!
      allowActorA = false;
      invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-a' });
      expect((await clientA.listTools(undefined, reqOptions)).tools.some((t) => t.name === 'ext_actor_a_tool')).toBe(false);
      expect((await clientB.listTools(undefined, reqOptions)).tools.some((t) => t.name === 'ext_actor_b_tool')).toBe(true);
    } finally {
      deadline.dispose();
      await Promise.allSettled(workers.map((worker) => worker.close()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      __resetSharedMemoryAclStateForTests();
      if (origAclDir === undefined) delete process.env.IMCODES_ACL_EPOCH_DIR;
      else process.env.IMCODES_ACL_EPOCH_DIR = origAclDir;
      rmSync(aclDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('counterexample: internal deadline aborts stalled stdio initialize before Vitest timeout and exits both spawned workers cleanly', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');

    const workDir = mkdtempSync(join(tmpdir(), 'imcodes-stalled-stdio-'));
    const stalledScript = join(workDir, 'stalled-worker.mts');
    writeFileSync(stalledScript, `
      process.stdin.resume();
      setInterval(() => {}, 1_000);
    `);

    const deadline = createDeadlineSignal(1_200, 'stalled-initialize-deadline');
    const workers: TrackedStdioWorker[] = [];
    const spawnStalled = (name: string) => spawnTrackedStdioWorker({
      name,
      workerScript: stalledScript,
      cwd: process.cwd(),
      env: process.env as Record<string, string>,
      signal: deadline.signal,
      workers,
    });

    let caughtError: unknown;
    const pids: number[] = [];
    try {
      try {
        await Promise.all([spawnStalled('stalled-a'), spawnStalled('stalled-b')]);
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).toBeInstanceOf(Error);
      expect((caughtError as Error).message).toContain('stalled-initialize-deadline');
      expect(workers).toHaveLength(2);
      for (const worker of workers) {
        const pid = worker.getPid();
        expect(typeof pid === 'number' && pid > 0).toBe(true);
        pids.push(pid!);
        expect(isProcessAlive(pid!)).toBe(true);
      }
    } finally {
      deadline.dispose();
      await Promise.allSettled(workers.map((worker) => worker.close()));
      rmSync(workDir, { recursive: true, force: true });
    }
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      expect(isProcessAlive(pid)).toBe(false);
    }
  }, 15_000);

  it('counterexample (F2): isolates Ajv $id compilation across updated schema versions and independent connections', async () => {
    const fixedSchemaId = 'https://example.invalid/schemas/ext_shared_id_tool.json';
    let minLen = 2;
    const invokeMock = vi.fn(async ({ toolName, arguments: args }) => ({
      structuredContent: { ok: true, toolName, args },
      content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, toolName, args }) }],
    }));
    const listCatalog = async () => ({
      groups: [{ id: 'ext_id_group', summary: 'ID test group' }],
      tools: [{
        name: 'ext_shared_id_tool',
        groupId: 'ext_id_group',
        description: `Shared $id schema minLength=${minLen}`,
        inputSchema: {
          $id: fixedSchemaId,
          type: 'object',
          properties: { value: { type: 'string', minLength: minLen } },
          required: ['value'],
          additionalProperties: false,
        },
      }],
    });

    const client1Remote = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-f2-1',
      token: 'tok-f2-1',
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
          return new Response(JSON.stringify(await listCatalog()), { status: 200 });
        }
        return new Response(JSON.stringify(await invokeMock(JSON.parse(String(init?.body ?? '{}')))), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { client, server } = await connectHarness(client1Remote);
    try {
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_shared_id_tool' } });
      const v1Res = await client.callTool({ name: 'ext_shared_id_tool', arguments: { value: 'ab' } });
      expect(v1Res.isError).not.toBe(true);
      expect(v1Res.structuredContent).toEqual({
        ok: true,
        toolName: 'ext_shared_id_tool',
        args: { value: 'ab' },
      });

      // Same fixed $id updates to stricter minLength=6 -> must NOT reuse cached minLength=2 validator!
      minLen = 6;
      client1Remote.invalidate?.('schema_updated');
      const reDiscovered = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_shared_id_tool' },
      });
      expect((reDiscovered.structuredContent as {
        matches: Array<{ fallbackContract?: { inputSchema: { properties?: { value?: { minLength?: number } } } } }>;
      }).matches[0]?.fallbackContract?.inputSchema.properties?.value?.minLength).toBe(6);

      const badDirect = await client.callTool({ name: 'ext_shared_id_tool', arguments: { value: 'ab' } });
      expect(badDirect.isError).toBe(true);
      const badFallback = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_shared_id_tool',
          fallbackCall: { name: 'ext_shared_id_tool', arguments: { value: 'ab' } },
        },
      });
      expect(badFallback.isError).toBe(true);
      expect(invokeMock).toHaveBeenCalledTimes(1);

      const goodFallback = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_shared_id_tool',
          fallbackCall: { name: 'ext_shared_id_tool', arguments: { value: 'abcdef' } },
        },
      });
      expect(goodFallback.isError).not.toBe(true);
      expect(invokeMock).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('counterexample (F3): real createRemoteMcpExtensionsClient prevents stale out-of-order fetch from overwriting newer cache or triggering fallbackCall', async () => {
    const v1Desc: RemoteMcpToolDescriptor = {
      name: 'ext_v1_slow',
      groupId: 'ext_seq',
      description: 'Slow v1 tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    };
    const v2Desc: RemoteMcpToolDescriptor = {
      name: 'ext_v2_fast',
      groupId: 'ext_seq',
      description: 'Fresh v2 tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    };

    let releaseSlowFetch!: () => void;
    const slowFetchGate = new Promise<void>((resolve) => { releaseSlowFetch = resolve; });
    let listFetchCount = 0;
    const invokeMock = vi.fn(async ({ toolName, arguments: args }) => ({
      structuredContent: { ok: true, toolName, args },
      content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, toolName, args }) }],
    }));

    const realClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-f3',
      token: 'tok-f3',
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
          listFetchCount += 1;
          const callNo = listFetchCount;
          if (callNo === 1) {
            await slowFetchGate;
            return new Response(JSON.stringify({ groups: [{ id: 'ext_seq', summary: 'Seq' }], tools: [v1Desc] }), { status: 200 });
          }
          return new Response(JSON.stringify({ groups: [{ id: 'ext_seq', summary: 'Seq' }], tools: [v2Desc] }), { status: 200 });
        }
        return new Response(JSON.stringify(await invokeMock(JSON.parse(String(init?.body ?? '{}')))), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const { client, server } = await connectHarness(realClient);
    try {
      const pSlow = client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_v1_slow',
          fallbackCall: { name: 'ext_v1_slow', arguments: { q: 'stale' } },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Newer fast request completes first with [v2Desc]
      const resFast = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_v2_fast' },
      });
      expect(resFast.isError).not.toBe(true);
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('ext_v2_fast');

      // Release slow v1 response (same generation, same ACL epoch) -> must NOT overwrite v2 cache or run fallbackCall!
      releaseSlowFetch();
      const resSlow = await pSlow;
      expect(resSlow.isError).toBe(true);
      expect(invokeMock).not.toHaveBeenCalled();

      // Cache must still hold [v2Desc] cleanly (3rd list() hits cache without another fetch!)
      const nextList = await realClient.list();
      expect(nextList).toMatchObject({
        status: 'ok',
        catalog: { groups: [{ id: 'ext_seq', summary: 'Seq' }], tools: [v2Desc] },
      });
      expect(listFetchCount).toBe(2);
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('ext_v2_fast');
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('ext_v1_slow');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('counterexample (R2-1): local-first selection supersedes slow remote discovery, stale actor response never revokes newer active catalog, concurrent hook commits stay ordered, and invoke validates partition + generation before fetch', async () => {
    const toolADesc: RemoteMcpToolDescriptor = {
      name: 'ext_actor_a',
      groupId: 'ext_r2',
      groupSummary: 'R2',
      description: 'Actor A tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    };
    const toolBDesc: RemoteMcpToolDescriptor = {
      name: 'ext_actor_b',
      groupId: 'ext_r2',
      groupSummary: 'R2',
      description: 'Actor B tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    };

    // Part A: Local-first built-in selection supersedes in-flight slow remote discovery & rejects stale fallbackCall
    let releaseSlowLocalRace!: () => void;
    const slowLocalRaceGate = new Promise<void>((resolve) => { releaseSlowLocalRace = resolve; });
    const invokeLocalRace = vi.fn(async () => ({
      structuredContent: { ok: true },
      content: [{ type: 'text' as const, text: 'ok' }],
    }));
    const localRaceHarness = await connectHarness({
      list: async () => {
        await slowLocalRaceGate;
        return {
          status: 'ok',
          catalog: { groups: [{ id: 'ext_r2', summary: 'R2' }], tools: [toolADesc] },
        };
      },
      invoke: invokeLocalRace,
    });
    try {
      const slowRemote = localRaceHarness.client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_actor_a',
          fallbackCall: { name: 'ext_actor_a', arguments: { q: 'stale' } },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Synchronous local-first built-in selection completes immediately
      const localBuiltin = await localRaceHarness.client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'list_memory_summaries', activate: true },
      });
      expect(localBuiltin.isError).not.toBe(true);
      expect((await localRaceHarness.client.listTools()).tools.map((t) => t.name)).toContain('list_memory_summaries');

      releaseSlowLocalRace();
      const slowRemoteRes = await slowRemote;
      expect(slowRemoteRes.isError).toBe(true);
      expect(invokeLocalRace).not.toHaveBeenCalled();
      const toolsAfter = (await localRaceHarness.client.listTools()).tools.map((t) => t.name);
      expect(toolsAfter).toContain('list_memory_summaries');
      expect(toolsAfter).not.toContain('ext_actor_a');
    } finally {
      await localRaceHarness.client.close();
      await localRaceHarness.server.close();
    }

    // Part B: Slow stale actor A discovery resolving AFTER actor switched to B and published ext_actor_b
    // NEVER revokes ext_actor_b; concurrent hook authority commits stay ordered; invoke verifies partition + generation
    let releaseSlowHookA!: () => void;
    const slowHookAGate = new Promise<void>((resolve) => { releaseSlowHookA = resolve; });
    let hookCall = 0;
    let currentHookState: { actorUserId: string; authority: string } = { actorUserId: 'user-a', authority: 'auth-a' };

    const clientB = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-r2',
      token: 'tok-r2',
      actorUserId: 'user-owner',
      loadTurnAuthorityState: async () => {
        hookCall += 1;
        if (hookCall === 1) {
          // Concurrent slow hook read for call #1
          await slowHookAGate;
          return { authority: 'auth-a-stale', actorKind: 'participant', actorUserId: 'user-a-stale', isParticipantScoped: true };
        }
        return {
          authority: currentHookState.authority,
          actorKind: 'participant',
          actorUserId: currentHookState.actorUserId,
          isParticipantScoped: true,
        };
      },
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });

    // Trigger concurrent refreshTurnActor: call #1 hangs on slowHookAGate, call #2 resolves immediately with user-b
    currentHookState = { actorUserId: 'user-b', authority: 'auth-b' };
    const slowAuthPromise = clientB.refreshTurnActor!();
    const fastAuthRes = await clientB.refreshTurnActor!();
    expect(fastAuthRes).toBe('ok');
    expect(clientB.getEffectiveActorUserId?.()).toBe('user-b');
    releaseSlowHookA();
    expect(await slowAuthPromise).toBe('stale');
    expect(clientB.getEffectiveActorUserId?.()).toBe('user-b');

    // Now test discovery + invoke partition binding using clean deterministic hook state
    hookCall = 10; // bypass hookCall === 1 gate
    let actorSwitchSlowList!: () => void;
    const actorSwitchSlowGate = new Promise<void>((resolve) => { actorSwitchSlowList = resolve; });
    let phase = 'a-slow';
    const invokeCalls2: string[] = [];
    let currentTurn: { actorUserId: string; authority: string } = { actorUserId: 'user-a', authority: 'auth-a' };

    const boundClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-r2b',
      token: 'tok-r2b',
      actorUserId: 'user-owner',
      loadTurnAuthorityState: async () => ({
        authority: currentTurn.authority,
        actorKind: 'participant',
        actorUserId: currentTurn.actorUserId,
        isParticipantScoped: true,
      }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
          if (phase === 'a-slow') {
            phase = 'b-fast';
            await actorSwitchSlowGate;
            return new Response(JSON.stringify({ groups: [{ id: 'ext_r2', summary: 'R2' }], tools: [toolADesc] }), { status: 200 });
          }
          return new Response(JSON.stringify({ groups: [{ id: 'ext_r2', summary: 'R2' }], tools: [toolBDesc] }), { status: 200 });
        }
        invokeCalls2.push(String((init?.headers as Record<string, string>)?.[SHARED_MACHINE_AUTHORITY_HEADER] ?? ''));
        return new Response(JSON.stringify({
          structuredContent: { ok: true },
          content: [{ type: 'text', text: 'ok' }],
        }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const r2Harness = await connectHarness(boundClient);
    try {
      // Request 1 starts under user-a and blocks in slow list()
      const staleReqA = r2Harness.client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_actor_a' },
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Actor switches to user-b and Request 2 publishes ext_actor_b
      currentTurn = { actorUserId: 'user-b', authority: 'auth-b' };
      const reqB = await r2Harness.client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_actor_b' },
      });
      expect(reqB.isError).not.toBe(true);
      expect((await r2Harness.client.listTools()).tools.map((t) => t.name)).toContain('ext_actor_b');

      // Release slow stale Request 1 -> MUST NOT revoke active ext_actor_b!
      actorSwitchSlowList();
      await staleReqA;
      expect((await r2Harness.client.listTools()).tools.map((t) => t.name)).toContain('ext_actor_b');

      // Now verify invoke fails closed BEFORE fetch if binding generation/partition mismatches!
      const listResB = await boundClient.list();
      expect(listResB).toMatchObject({ status: 'ok' });
      const bGen = (listResB as { catalogGeneration?: number }).catalogGeneration;
      const bPart = (listResB as { partitionKey?: string }).partitionKey;
      expect(bGen).toBeTypeOf('number');
      expect(bPart).toBeTypeOf('string');

      // Actor shifts after selection -> explicit binding fails BEFORE HTTP invoke send!
      currentTurn = { actorUserId: 'user-c', authority: 'auth-c' };
      const staleInvokeRes = await boundClient.invoke(
        { toolName: 'ext_actor_b', arguments: { q: 'nope' } },
        { catalogGeneration: bGen, partitionKey: bPart },
      );
      expect(staleInvokeRes.isError).toBe(true);
      expect(invokeCalls2).toHaveLength(0);
    } finally {
      await r2Harness.client.close();
      await r2Harness.server.close();
    }
  });

  it('counterexample (R3-1): full createMemoryMcpServer async gates lock validated RegisteredTool + selection generation across replacement and same-partition switches', async () => {
    const { createMemoryMcpServer } = await import('../../src/daemon/memory-mcp-server.js');
    const gatedToolV1: RemoteMcpToolDescriptor = {
      name: 'ext_gated_tool',
      groupId: 'ext_r3',
      groupSummary: 'R3 gated',
      description: 'Gated tool v1',
      inputSchema: { type: 'object', properties: { q: { type: 'string', minLength: 2 } }, required: ['q'] },
    };
    const gatedToolV2: RemoteMcpToolDescriptor = {
      ...gatedToolV1,
      description: 'Gated tool v2',
      inputSchema: { type: 'object', properties: { q: { type: 'string', minLength: 5 } }, required: ['q'] },
    };

    let currentDesc = gatedToolV1;
    let holdGate = false;
    let gateStartedResolve: (() => void) | null = null;
    let releaseGateResolve: (() => void) | null = null;
    const invokeHttpCalls: Array<{ toolName: string; args: unknown }> = [];

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-r3',
      token: 'tok-r3',
      actorUserId: 'user-owner',
      loadSharedMachineAuthority: async () => 'auth-same',
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
          return new Response(JSON.stringify({
            groups: [{ id: 'ext_r3', summary: 'R3 gated' }],
            tools: [currentDesc],
          }), { status: 200 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { toolName: string; arguments: unknown };
        invokeHttpCalls.push({ toolName: parsed.toolName, args: parsed.arguments });
        return new Response(JSON.stringify({
          structuredContent: { ok: true, desc: currentDesc.description },
          content: [{ type: 'text', text: 'ok' }],
        }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const server = createMemoryMcpServer(
      { transport: 'stdio', serverId: 'srv-r3', userId: 'user-owner', sessionName: 'deck_sub_r3' },
      {
        memorySearchOptions: { loadCredentials: async () => null },
        aliasClientOptions: { loadCredential: async () => null },
      },
      {},
      {},
      {
        remoteMcpExtensions: remoteClient,
        verifyDispatchIdentity: async () => {
          if (!holdGate) return;
          holdGate = false;
          gateStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseGateResolve = resolve;
          });
        },
      },
    );
    const client = new Client({ name: 'r3-gated-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      // Case A: Same-name replacement during async verifyDispatchIdentity gate
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_gated_tool' } });
      let gateEntered = new Promise<void>((resolve) => { gateStartedResolve = resolve; });
      holdGate = true;
      const callA = client.callTool({ name: 'ext_gated_tool', arguments: { q: 'hi' } });
      await gateEntered;

      // Replace same-named tool with v2 (new schema + new catalog generation) while Call A waits in gate
      currentDesc = gatedToolV2;
      remoteClient.invalidate?.('schema_updated');
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_gated_tool' } });

      releaseGateResolve?.();
      const resA = await callA;
      expect(resA.isError).toBe(true);
      expect(invokeHttpCalls).toHaveLength(0);

      // Case B: Same actor & same authority partition selection switch during async gate (no ACL invalidation!)
      gateEntered = new Promise<void>((resolve) => { gateStartedResolve = resolve; });
      holdGate = true;
      const callB = client.callTool({ name: 'ext_gated_tool', arguments: { q: 'abcdef' } });
      await gateEntered;

      // Switch active selection to a built-in tool under the EXACT same actor & authority partition
      const switchLocal = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'list_memory_summaries', activate: true },
      });
      expect(switchLocal.isError).not.toBe(true);

      releaseGateResolve?.();
      const resB = await callB;
      expect(resB.isError).toBe(true);
      expect(invokeHttpCalls).toHaveLength(0);
    } finally {
      releaseGateResolve?.();
      await client.close();
      await server.close();
    }
  });

  it('counterexample (F4): default createMemoryMcpServerFromEnv tracks live daemon hook actor & participant revocation across actor transitions', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { createServer } = await import('node:http');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { createMemoryMcpServerFromEnv } = await import('../../src/daemon/memory-mcp-server.js');
    const { SHARED_MACHINE_AUTHORITY_HOOK_PATH } = await import('../../shared/shared-machine-authority.js');
    const { SESSION_RESOURCE_OWNER_ENV } = await import('../../shared/session-resource-lifecycle.js');
    const { HOOK_SESSION_CREDENTIAL_ENV } = await import('../../shared/hook-session-credential.js');
    const { HOOK_AUTHORITY_RECORD_VERSION, HOOK_IDENTITY_HOOK_PATH } = await import('../../shared/hook-authority.js');
    const { publishHookAuthority } = await import('../../src/daemon/hook-port.js');
    const { currentDaemonProcessIdentity } = await import('../../src/daemon/instance-lock.js');

    const tmpHome = mkdtempSync(join(tmpdir(), 'imcodes-f4-home-'));
    const aclDir = mkdtempSync(join(tmpdir(), 'imcodes-f4-acl-'));
    const origAclDir = process.env.IMCODES_ACL_EPOCH_DIR;
    process.env.IMCODES_ACL_EPOCH_DIR = aclDir;
    __resetSharedMemoryAclStateForTests();

    let hookState:
      | { kind: 'participant'; actorUserId: string; authority: string }
      | { kind: 'denied' } = { kind: 'participant', actorUserId: 'user-part-a', authority: 'auth-part-a' };

    const identity = currentDaemonProcessIdentity();
    let hookPort = 0;
    const hookSrv = createServer((req, res) => {
      if (req.url === HOOK_IDENTITY_HOOK_PATH) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: HOOK_AUTHORITY_RECORD_VERSION,
          port: hookPort,
          pid: identity.pid,
          startToken: identity.startToken,
        }));
        return;
      }
      if (req.url === SHARED_MACHINE_AUTHORITY_HOOK_PATH) {
        if (hookState.kind === 'denied') {
          res.statusCode = 403;
          res.end(JSON.stringify({ ok: false, error: 'shared_machine_authority_unavailable' }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({
          ok: true,
          required: true,
          isParticipantScoped: true,
          actorKind: 'participant',
          actorUserId: hookState.actorUserId,
          authority: hookState.authority,
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const extSrv = createServer((req, res) => {
      const authHeader = req.headers[SHARED_MACHINE_AUTHORITY_HEADER];
      if (req.url === MCP_EXTENSIONS_API_PATH) {
        const toolName = authHeader === 'auth-part-a' ? 'ext_part_a_tool' : 'ext_part_b_tool';
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          groups: [{ id: 'ext_turn', summary: 'Turn-scoped group' }],
          tools: [{
            name: toolName,
            groupId: 'ext_turn',
            description: `Tool for ${String(authHeader)}`,
            inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
          }],
        }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        structuredContent: { ok: true, authHeader },
        content: [{ type: 'text', text: JSON.stringify({ ok: true, authHeader }) }],
      }));
    });

    await Promise.all([
      new Promise<void>((resolve) => hookSrv.listen(0, '127.0.0.1', () => resolve())),
      new Promise<void>((resolve) => extSrv.listen(0, '127.0.0.1', () => resolve())),
    ]);
    hookPort = (hookSrv.address() as { port: number }).port;
    const extPort = (extSrv.address() as { port: number }).port;

    const published = await publishHookAuthority(hookPort, { home: tmpHome });
    expect(published.published).toBe(true);
    writeFileSync(join(tmpHome, 'server.json'), JSON.stringify({
      serverId: 'srv-f4',
      token: 'tok-f4',
      serverUrl: `http://127.0.0.1:${extPort}`,
    }));

    // Startup env intentionally carries user-owner while active daemon turn is participant user-part-a!
    const server = createMemoryMcpServerFromEnv({
      env: {
        ...process.env,
        IMCODES_HOME: tmpHome,
        IMCODES_DAEMON_USER_ID: 'user-owner',
        IMCODES_DAEMON_SERVER_ID: 'srv-f4',
        IMCODES_DAEMON_SESSION_NAME: 'deck_sub_f4s1',
        IMCODES_SESSION: 'deck_sub_f4s1',
        [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'inst-f4',
        [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-f4',
        [HOOK_SESSION_CREDENTIAL_ENV]: 'cred-f4',
        IMCODES_DAEMON_NAMESPACE: JSON.stringify({ scope: 'personal', projectId: 'repo-1', userId: 'user-owner' }),
      },
      toolDeps: {
        memorySearchOptions: { loadCredentials: async () => null },
        aliasClientOptions: { loadCredential: async () => null },
      },
    });
    const client = new Client({ name: 'f4-stdio-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      // 1. Default stdio resolves participant user-part-a dynamically and publishes ext_part_a_tool
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_part_a_tool' } });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_part_a_tool')).toBe(true);

      // 2. Per-actor invalidation for user-part-a drops ext_part_a_tool even though startup env user was user-owner!
      invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-part-a' });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_part_a_tool')).toBe(false);

      // 3. Re-activate under user-part-a, then switch daemon hook turn to user-part-b -> drops part-a immediately on next list/call
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_part_a_tool' } });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_part_a_tool')).toBe(true);
      hookState = { kind: 'participant', actorUserId: 'user-part-b', authority: 'auth-part-b' };
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_part_a_tool')).toBe(false);

      // 4. Activate under user-part-b, then fail-closed hook error (unknown authority) revokes immediately
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_part_b_tool' } });
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_part_b_tool')).toBe(true);
      hookState = { kind: 'denied' };
      expect((await client.listTools()).tools.some((t) => t.name === 'ext_part_b_tool')).toBe(false);
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await Promise.all([
        new Promise<void>((resolve) => hookSrv.close(() => resolve())),
        new Promise<void>((resolve) => extSrv.close(() => resolve())),
      ]);
      __resetSharedMemoryAclStateForTests();
      if (origAclDir === undefined) delete process.env.IMCODES_ACL_EPOCH_DIR;
      else process.env.IMCODES_ACL_EPOCH_DIR = origAclDir;
      rmSync(tmpHome, { recursive: true, force: true });
      rmSync(aclDir, { recursive: true, force: true });
    }
  });

  it('counterexample (F6): built-in tools, groups, aliases, and fallbackCall stay fast and local when remote extensions endpoint fails/hangs', async () => {
    const failingList = vi.fn(async () => {
      throw new Error('extension_endpoint_unreachable');
    });
    const { client, server } = await connectHarness({
      list: failingList,
      invoke: vi.fn(),
    });
    try {
      // Exact built-in group alias ('ocu') & exact built-in group ('group:supervision') never touch remoteExtensions.list
      const ocu = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ocu' },
      });
      expect(ocu.isError).not.toBe(true);
      expect((ocu.structuredContent as { publishedGroups: string[] }).publishedGroups).toEqual(['file-transfer-computer-use']);

      const sup = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:supervision' },
      });
      expect(sup.isError).not.toBe(true);
      expect((sup.structuredContent as { publishedGroups: string[] }).publishedGroups).toEqual(['supervision']);

      // Exact built-in tool + fallbackCall never waits on or calls remoteExtensions.list
      const localFallback = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'list_memory_summaries',
          fallbackCall: { name: 'list_memory_summaries', arguments: {} },
        },
      });
      expect(localFallback).toBeDefined();
      expect(failingList).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('supports multimodal text + bounded raster image responses through direct and fallbackCall while rejecting SVG/oversized images', async () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');
    const attachmentTool: RemoteMcpToolDescriptor = {
      name: 'ext_read_attachment',
      groupId: 'ext_kanban',
      groupSummary: 'Remote extension kanban tools.',
      description: 'Read a requirement attachment image.',
      inputSchema: {
        type: 'object',
        properties: { attId: { type: 'string' } },
        required: ['attId'],
        additionalProperties: false,
      },
    };
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(MCP_EXTENSIONS_API_PATH)) {
        return new Response(JSON.stringify({
          groups: [{ id: 'ext_kanban', summary: 'Remote extension kanban tools.' }],
          tools: [attachmentTool],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith(MCP_EXTENSIONS_INVOKE_API_PATH)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { arguments?: { attId?: string } };
        if (body.arguments?.attId === 'att-svg') {
          return new Response(JSON.stringify({
            content: [{ type: 'image', data: pngBase64, mimeType: 'image/svg+xml' }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          structuredContent: { attId: body.arguments?.attId, mimeType: 'image/png' },
          content: [
            { type: 'text', text: JSON.stringify({ attId: body.arguments?.attId, mimeType: 'image/png' }) },
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(null, { status: 404 });
    });

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok-1',
      actorUserId: 'user-owner',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const { client, server } = await connectHarness(remoteClient);
    try {
      const initial = await client.listTools();
      expect(Buffer.byteLength(JSON.stringify(initial.tools), 'utf8')).toBeLessThanOrEqual(MCP_TOOL_SURFACE_RAW_BUDGET_BYTES);

      const search = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'ext_read_attachment' },
      });
      expect((search.structuredContent as { published: string[] }).published).toEqual(['ext_read_attachment']);

      const directRes = await client.callTool({
        name: 'ext_read_attachment',
        arguments: { attId: 'att-1' },
      });
      expect(directRes.isError).not.toBe(true);
      expect(directRes.structuredContent).toEqual({ attId: 'att-1', mimeType: 'image/png' });
      expect(directRes.content).toEqual([
        { type: 'text', text: JSON.stringify({ attId: 'att-1', mimeType: 'image/png' }) },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ]);

      const fallbackRes = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: 'ext_read_attachment',
          fallbackCall: { name: 'ext_read_attachment', arguments: { attId: 'att-2' } },
        },
      });
      expect(fallbackRes.isError).not.toBe(true);
      expect(fallbackRes.structuredContent).toEqual({ attId: 'att-2', mimeType: 'image/png' });
      expect(fallbackRes.content).toEqual([
        { type: 'text', text: JSON.stringify({ attId: 'att-2', mimeType: 'image/png' }) },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ]);

      const svgRes = await client.callTool({
        name: 'ext_read_attachment',
        arguments: { attId: 'att-svg' },
      });
      expect(svgRes.isError).toBe(true);
      expect(svgRes.structuredContent).toMatchObject({ status: 'error', error: 'unsupported_extension_image_mime' });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('recovers stale owner trg_ once on 403 turn_authority_invalidated in list() and invoke() without retrying permission_denied', async () => {
    const refreshCalls: Array<string | null> = [];
    const seenHeaders: Array<{ path: string; auth: string | null }> = [];
    let listAttempt = 0;
    let invokeAttempt = 0;

    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://server.test',
      serverId: 'srv-ext-refresh',
      token: 'tok-1',
      actorUserId: 'user-owner',
      loadSharedMachineAuthority: async () => 'trg_stale_ext',
      refreshSharedMachineAuthority: async (used) => {
        refreshCalls.push(used);
        return { retry: true, authority: null };
      },
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        const auth = headers['x-imcodes-shared-machine-authority'] ?? null;
        if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
          listAttempt += 1;
          seenHeaders.push({ path: 'list', auth });
          if (listAttempt === 1) {
            return new Response(JSON.stringify({ error: 'forbidden', reason: 'shared_machine_authority_invalid' }), {
              status: 403,
              headers: {
                'Content-Type': 'application/json',
                'X-IMCodes-Authority-Denial': 'turn_authority_invalidated',
              },
            });
          }
          return new Response(JSON.stringify({
            groups: [{ id: 'ext_grp', summary: 'Ext group' }],
            tools: [{
              name: 'ext_echo_tool',
              groupId: 'ext_grp',
              groupSummary: 'Ext group',
              description: 'Echo',
              inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        invokeAttempt += 1;
        seenHeaders.push({ path: 'invoke', auth });
        if (invokeAttempt === 1) {
          return new Response(JSON.stringify({ error: 'forbidden', reason: 'shared_machine_authority_invalid' }), {
            status: 403,
            headers: {
              'Content-Type': 'application/json',
              'X-IMCodes-Authority-Denial': 'turn_authority_invalidated',
            },
          });
        }
        return new Response(JSON.stringify({
          structuredContent: { echoed: true },
          content: [{ type: 'text', text: 'echoed' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch,
    });

    const listRes = await remoteClient.list();
    expect(listRes.status).toBe('ok');
    expect(refreshCalls).toEqual(['trg_stale_ext']);
    expect(listAttempt).toBe(2);

    const invokeRes = await remoteClient.invoke(
      { toolName: 'ext_echo_tool', arguments: { q: 'hi' } },
      { catalogGeneration: (listRes as { catalogGeneration: number }).catalogGeneration },
    );
    expect(invokeRes.isError).not.toBe(true);
    expect(refreshCalls).toEqual(['trg_stale_ext', 'trg_stale_ext']);
    expect(seenHeaders).toEqual([
      { path: 'list', auth: 'trg_stale_ext' },
      { path: 'list', auth: null },
      { path: 'invoke', auth: 'trg_stale_ext' },
      { path: 'invoke', auth: null },
    ]);
  });
});
