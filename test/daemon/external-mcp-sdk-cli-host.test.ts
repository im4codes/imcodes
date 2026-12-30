import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  type ExternalMcpCatalogFrame,
  type ExternalMcpResultFrame,
} from '../../shared/external-mcp.js';
import { runExternalMcpCli } from '../../src/cli/external-mcp-cli.js';
import { ExternalMcpHost } from '../../src/daemon/external-mcp-host.js';
import * as sdk from '../../src/sdk/index.js';

function sendRawNdjson(endpoint: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let buf = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw ndjson timeout'));
    }, 5_000);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        socket.destroy();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function startInProcessHttpMcpServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.startsWith('/mcp')) {
      const mcpServer = new McpServer({ name: 'test-http-mcp', version: '1.0.0' });
      mcpServer.registerTool(
        'http-echo.v1',
        {
          description: 'Echo over Streamable HTTP MCP',
          inputSchema: { text: z.string() },
        },
        async ({ text }) => ({
          content: [{ type: 'text', text: `http:${text}` }],
        }),
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on('close', () => {
        void transport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      });
      try {
        await mcpServer.connect(transport);
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
        await transport.handleRequest(req, res, parsedBody);
      } catch {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end('internal error');
        }
      }
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

async function writeStdioMcpScript(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'stdio-mcp.mjs');
  const mcpServerUrl = new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js', import.meta.url).href;
  const stdioUrl = new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js', import.meta.url).href;
  const zodUrl = new URL('../../node_modules/zod/index.js', import.meta.url).href;
  const script = [
    `import { McpServer } from ${JSON.stringify(mcpServerUrl)};`,
    `import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};`,
    `import { z } from ${JSON.stringify(zodUrl)};`,
    `const server = new McpServer({ name: 'test-stdio-mcp', version: '1.0.0' });`,
    `server.registerTool('Stdio-Add.V1', { description: 'Add two numbers', inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }));`,
    `const transport = new StdioServerTransport();`,
    `await server.connect(transport);`,
  ].join('\n');
  await writeFile(scriptPath, script, 'utf8');
  await chmod(scriptPath, 0o600);
  return scriptPath;
}

describe('External MCP v1 SDK, CLI, and FULL daemon host', () => {
  const cleanupDirs: string[] = [];
  const cleanupCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      const fn = cleanupCallbacks.pop()!;
      await fn().catch(() => {});
    }
    await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeShortTempDir(prefix = 'emcp-'): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  }

  it('exposes the reusable External MCP SDK from src/sdk/index.ts', () => {
    expect(typeof sdk.createExternalMcpProvider).toBe('function');
    expect(typeof sdk.createStandardMcpExternalBridge).toBe('function');
    expect(typeof sdk.registerExternalMcp).toBe('function');
    expect(typeof sdk.unregisterExternalMcp).toBe('function');
    expect(typeof sdk.listExternalMcpRegistrations).toBe('function');
    expect(typeof sdk.inspectLocalExternalMcpProviders).toBe('function');
  });

  it('runs native createExternalMcpProvider round-trip over real IPC and cleans up on stop', async () => {
    const dir = await makeShortTempDir();
    const provider = await sdk.createExternalMcpProvider({
      sourceId: 'native_src',
      groupId: 'native_grp',
      groupSummary: 'Native provider tools',
      groupAliases: ['native'],
      dir,
      tools: [
        {
          name: 'greet_user',
          description: 'Greet a user by name',
          accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
          inputSchema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
          },
          handler: async ({ name }) => ({
            content: [{ type: 'text', text: `hello ${String(name)}` }],
          }),
        },
      ],
    });
    cleanupCallbacks.push(() => provider.stop());

    const listRes = await sendRawNdjson(provider.endpoint, {
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      id: 'l1',
      method: 'tools/list',
    });
    expect(listRes).toMatchObject({
      version: 1,
      id: 'l1',
      ok: true,
      result: {
        group: { id: 'native_grp', summary: 'Native provider tools', aliases: ['native'] },
      },
    });

    const callRes = await sendRawNdjson(provider.endpoint, {
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      id: 'c1',
      method: 'tools/call',
      params: { toolName: 'greet_user', arguments: { name: 'Ada' }, timeoutMs: 5_000 },
    });
    expect(callRes).toMatchObject({
      version: 1,
      id: 'c1',
      ok: true,
      result: { content: [{ type: 'text', text: 'hello Ada' }] },
    });

    const badMethod = await sendRawNdjson(provider.endpoint, {
      version: 1,
      id: 'b1',
      method: 'unknown/op',
    });
    expect(badMethod).toMatchObject({ ok: false, error: 'unsupported_method' });

    await provider.stop();
    await expect(readFile(provider.descriptorPath, 'utf8')).rejects.toThrow();
  });

  it('bridges a real stdio MCP server and Streamable HTTP MCP server to local v1 IPC', async () => {
    const dir = await makeShortTempDir();
    const scriptDir = await makeShortTempDir('emcp-s-');
    const stdioScript = await writeStdioMcpScript(scriptDir);

    const stdioBridge = await sdk.createStandardMcpExternalBridge({
      sourceId: 'stdio_bridge',
      groupId: 'stdio_grp',
      groupSummary: 'Stdio MCP bridge',
      dir,
      accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
      transport: {
        type: 'stdio',
        command: process.execPath,
        args: [stdioScript],
      },
    });
    cleanupCallbacks.push(() => stdioBridge.stop());

    expect(stdioBridge.tools.map((t) => t.name)).toEqual(['stdio_add_v1']);
    const stdioCall = await sendRawNdjson(stdioBridge.endpoint, {
      version: 1,
      id: 'stdio1',
      method: 'tools/call',
      params: { toolName: 'stdio_add_v1', arguments: { a: 19, b: 23 } },
    });
    expect(stdioCall).toMatchObject({
      ok: true,
      result: { content: [{ type: 'text', text: '42' }] },
    });

    const httpSrv = await startInProcessHttpMcpServer();
    cleanupCallbacks.push(() => httpSrv.close());

    const httpBridge = await sdk.createStandardMcpExternalBridge({
      sourceId: 'http_bridge',
      groupId: 'http_grp',
      groupSummary: 'HTTP MCP bridge',
      dir,
      transport: {
        type: 'http',
        url: httpSrv.url,
      },
    });
    cleanupCallbacks.push(() => httpBridge.stop());

    expect(httpBridge.tools.map((t) => t.name)).toEqual(['http_echo_v1']);
    const httpCall = await sendRawNdjson(httpBridge.endpoint, {
      version: 1,
      id: 'http1',
      method: 'tools/call',
      params: { toolName: 'http_echo_v1', arguments: { text: 'world' } },
    });
    expect(httpCall).toMatchObject({
      ok: true,
      result: { content: [{ type: 'text', text: 'http:world' }] },
    });
  });

  it('registers, lists (with redacted secrets), and unregisters via CLI', async () => {
    const dir = await makeShortTempDir();
    const regStdio = await runExternalMcpCli([
      'register',
      '--id', 'cli_stdio',
      '--group', 'cli_grp',
      '--summary', 'CLI registered stdio server',
      '--aliases', 'cli,tools',
      '--access-class', 'view',
      '--command', 'node',
      '--arg', 'mcp.js',
      '--env', 'SECRET_TOKEN=never-leak-me',
      '--dir', dir,
      '--json',
    ]);
    expect(regStdio.exitCode).toBe(0);
    expect(regStdio.stdout).not.toContain('never-leak-me');

    const regHttp = await runExternalMcpCli([
      'register',
      '--id', 'cli_http',
      '--group', 'cli_grp',
      '--summary', 'CLI registered http server',
      '--url', 'https://example.invalid/mcp',
      '--header', 'Authorization=Bearer top-secret-jwt',
      '--dir', dir,
      '--json',
    ]);
    expect(regHttp.exitCode).toBe(0);
    expect(regHttp.stdout).not.toContain('top-secret-jwt');

    const listRes = await runExternalMcpCli(['list', '--dir', dir, '--json']);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).not.toContain('never-leak-me');
    expect(listRes.stdout).not.toContain('top-secret-jwt');
    const parsedList = JSON.parse(listRes.stdout) as { registrations: Array<{ sourceId: string; transport: Record<string, unknown> }> };
    expect(parsedList.registrations.map((r) => r.sourceId).sort()).toEqual(['cli_http', 'cli_stdio']);

    const badUnreg = await runExternalMcpCli(['unregister', '../evil', '--dir', dir]);
    expect(badUnreg.exitCode).toBe(1);

    const unreg = await runExternalMcpCli(['unregister', 'cli_stdio', '--dir', dir, '--json']);
    expect(unreg.exitCode).toBe(0);
    expect(JSON.parse(unreg.stdout).removed).toBe(true);
  });

  it('FULL daemon ExternalMcpHost discovers providers, supervises registrations, enforces security, and invokes tools', async () => {
    const dir = await makeShortTempDir();
    const httpSrv = await startInProcessHttpMcpServer();
    cleanupCallbacks.push(() => httpSrv.close());

    // 1. Register a declarative HTTP MCP server for supervision.
    await sdk.registerExternalMcp({
      version: 1,
      sourceId: 'sup_http',
      groupId: 'sup_grp',
      groupSummary: 'Supervised HTTP bridge',
      transport: { type: 'http', url: httpSrv.url },
    }, { dir });

    // 2. Drop a dead-PID descriptor and a symlinked descriptor — both MUST be ignored fail-closed.
    await writeFile(
      path.join(dir, 'dead_src.json'),
      JSON.stringify({ version: 1, sourceId: 'dead_src', pid: 999999, groupId: 'dead', groupSummary: 'Dead' }),
      'utf8',
    );
    const targetOutside = path.join(await makeShortTempDir('emcp-o-'), 'outside.json');
    await writeFile(
      targetOutside,
      JSON.stringify({ version: 1, sourceId: 'sym_src', pid: process.pid, groupId: 'sym', groupSummary: 'Sym' }),
      'utf8',
    );
    if (process.platform !== 'win32') {
      await symlink(targetOutside, path.join(dir, 'sym_src.json'));
    }

    // 3. Also run a native provider directly.
    const native = await sdk.createExternalMcpProvider({
      sourceId: 'nat_host',
      groupId: 'nat_grp',
      groupSummary: 'Native on FULL daemon',
      dir,
      tools: [
        {
          name: 'nat_echo',
          description: 'Echo from native provider',
          accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
          handler: async ({ value }) => `nat:${String(value)}`,
        },
      ],
    });
    cleanupCallbacks.push(() => native.stop());

    const sentFrames: Array<ExternalMcpCatalogFrame | ExternalMcpResultFrame> = [];
    const host = new ExternalMcpHost({
      dirOverride: dir,
      refreshIntervalMs: 60_000,
      send: (frame) => {
        sentFrames.push(frame);
        return true;
      },
    });
    cleanupCallbacks.push(() => host.stop());

    await host.refreshNow();

    const catalogs = sentFrames.filter((f): f is ExternalMcpCatalogFrame => f.type === DAEMON_MSG.EXTERNAL_MCP_CATALOG);
    expect(catalogs.length).toBe(1);
    const sourceIds = catalogs[0]!.sources.map((s) => s.sourceId).sort();
    expect(sourceIds).toEqual(['nat_host', 'sup_http']);

    // Re-running refresh with unchanged catalog must NOT re-emit duplicate catalog frames.
    await host.refreshNow();
    expect(sentFrames.filter((f) => f.type === DAEMON_MSG.EXTERNAL_MCP_CATALOG)).toHaveLength(1);

    // Invoke both the supervised HTTP bridge tool and the native tool.
    await host.handleInvoke({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: 1,
      correlationId: 'inv-http-1',
      sourceId: 'sup_http',
      toolName: 'http_echo_v1',
      arguments: { text: 'daemon' },
      timeoutMs: 10_000,
    });
    await host.handleInvoke({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: 1,
      correlationId: 'inv-nat-1',
      sourceId: 'nat_host',
      toolName: 'nat_echo',
      arguments: { value: 7 },
      timeoutMs: 10_000,
    });

    const results = sentFrames.filter((f): f is ExternalMcpResultFrame => f.type === DAEMON_MSG.EXTERNAL_MCP_RESULT);
    expect(results.find((r) => r.correlationId === 'inv-http-1')).toMatchObject({
      ok: true,
      result: { content: [{ type: 'text', text: 'http:daemon' }] },
    });
    expect(results.find((r) => r.correlationId === 'inv-nat-1')).toMatchObject({
      ok: true,
      result: { content: [{ type: 'text', text: 'nat:7' }] },
    });

    await host.stop();
    const lastFrame = sentFrames[sentFrames.length - 1];
    expect(lastFrame).toEqual({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: 1,
      sources: [],
    });
  });

  it('ExternalMcpHost fails closed when the discovery directory is a symlink', async () => {
    if (process.platform === 'win32') return;
    const realDir = await makeShortTempDir('emcp-r-');
    const linkParent = await makeShortTempDir('emcp-l-');
    const symDir = path.join(linkParent, 'ext-link');
    await symlink(realDir, symDir);

    const native = await sdk.createExternalMcpProvider({
      sourceId: 'under_real',
      groupId: 'grp',
      groupSummary: 'Under real dir',
      dir: realDir,
      tools: [{ name: 'ping_op', description: 'Ping', handler: async () => 'pong' }],
    });
    cleanupCallbacks.push(() => native.stop());

    const sent: Array<ExternalMcpCatalogFrame | ExternalMcpResultFrame> = [];
    const host = new ExternalMcpHost({
      dirOverride: `${symDir}/`,
      superviseRegistrations: false,
      send: (frame) => { sent.push(frame); },
    });
    cleanupCallbacks.push(() => host.stop());
    await host.refreshNow();
    expect(sent).toEqual([
      { type: DAEMON_MSG.EXTERNAL_MCP_CATALOG, version: 1, sources: [] },
    ]);
  });
});
