import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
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
  EXTERNAL_MCP_MAX_ALIASES_PER_GROUP,
  EXTERNAL_MCP_MAX_CATALOG_BYTES,
  EXTERNAL_MCP_MAX_REGISTRATION_BYTES,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  serializeExternalMcpRegistration,
  type ExternalMcpCatalogFrame,
  type ExternalMcpResultFrame,
} from '../../shared/external-mcp.js';
import { runExternalMcpCli } from '../../src/cli/external-mcp-cli.js';
import { ExternalMcpHost, enforceExternalMcpCatalogLimits } from '../../src/daemon/external-mcp-host.js';
import { withCrossProcessEndpointLock } from '../../src/external-mcp/fs-security.js';
import { createBoundedNdjsonLineReader } from '../../src/external-mcp/ndjson-reader.js';
import { getMaxUnixSocketPathBytes } from '../../src/external-mcp/provider-server.js';
import * as sdk from '../../src/sdk/index.js';

function sendRawChunkedNdjson(
  endpoint: string,
  chunks: Buffer[],
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    const reader = createBoundedNdjsonLineReader(1024 * 1024);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('chunked ndjson timeout'));
    }, 5_000);
    socket.once('connect', async () => {
      for (const chunk of chunks) {
        socket.write(chunk);
        await new Promise((r) => setTimeout(r, 5));
      }
    });
    socket.on('data', (chunk: Buffer) => {
      const { lines, overflowed } = reader.push(chunk);
      if (overflowed) {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error('response overflow'));
        return;
      }
      if (lines.length > 0) {
        clearTimeout(timer);
        socket.destroy();
        resolve(JSON.parse(lines[0]!) as Record<string, unknown>);
      }
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function writeRestartableStdioMcpScript(dir: string, stateFile: string): Promise<string> {
  const scriptPath = path.join(dir, 'restartable-stdio.mjs');
  const mcpServerUrl = new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js', import.meta.url).href;
  const stdioUrl = new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js', import.meta.url).href;
  const zodUrl = new URL('../../node_modules/zod/index.js', import.meta.url).href;
  const script = [
    `import { readFileSync, writeFileSync } from 'node:fs';`,
    `import { McpServer } from ${JSON.stringify(mcpServerUrl)};`,
    `import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};`,
    `import { z } from ${JSON.stringify(zodUrl)};`,
    `let count = 0;`,
    `try { count = Number(readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim()) || 0; } catch {}`,
    `count += 1;`,
    `writeFileSync(${JSON.stringify(stateFile)}, String(count), 'utf8');`,
    `const server = new McpServer({ name: 'restartable', version: '1.0.0' });`,
    `server.registerTool('ping_gen', { description: 'Ping generation', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'gen:' + count }] }));`,
    `if (count === 1) {`,
    `  server.registerTool('crash_once', { description: 'Crash first instance', inputSchema: {} }, async () => {`,
    `    setTimeout(() => process.exit(1), 20);`,
    `    return { content: [{ type: 'text', text: 'crashing' }] };`,
    `  });`,
    `}`,
    `const transport = new StdioServerTransport();`,
    `await server.connect(transport);`,
  ].join('\n');
  await writeFile(scriptPath, script, 'utf8');
  await chmod(scriptPath, 0o600);
  return scriptPath;
}

async function writePaginatedStdioScript(dir: string, duplicateCursor: boolean): Promise<string> {
  const scriptPath = path.join(dir, duplicateCursor ? 'dup-cursor.mjs' : 'paged-stdio.mjs');
  const script = [
    `import { createInterface } from 'node:readline';`,
    `const rl = createInterface({ input: process.stdin });`,
    `rl.on('line', (line) => {`,
    `  if (!line.trim()) return;`,
    `  const msg = JSON.parse(line);`,
    `  if (msg.method === 'initialize') {`,
    `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'paged', version: '1.0.0' } } }) + '\\n');`,
    `    return;`,
    `  }`,
    `  if (msg.method === 'notifications/initialized') return;`,
    `  if (msg.method === 'tools/list') {`,
    `    const cursor = msg.params?.cursor;`,
    `    if (!cursor) {`,
    `      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'page_one_tool', description: 'First page', inputSchema: { type: 'object', properties: {} } }], nextCursor: 'c2' } }) + '\\n');`,
    `    } else if (${duplicateCursor ? 'true' : 'false'}) {`,
    `      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'page_two_tool', description: 'Dup page', inputSchema: { type: 'object', properties: {} } }], nextCursor: 'c2' } }) + '\\n');`,
    `    } else {`,
    `      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'page_two_tool', description: 'Second page', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');`,
    `    }`,
    `    return;`,
    `  }`,
    `  if (msg.method === 'tools/call') {`,
    `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'called:' + msg.params.name }] } }) + '\\n');`,
    `    return;`,
    `  }`,
    `});`,
  ].join('\n');
  await writeFile(scriptPath, script, 'utf8');
  await chmod(scriptPath, 0o600);
  return scriptPath;
}

async function writeSecretStderrStdioScript(dir: string, secret: string): Promise<string> {
  const scriptPath = path.join(dir, 'secret-stderr.mjs');
  const script = [
    `process.stderr.write(${JSON.stringify(`LEAKED_ENV=${secret}\\n`)});`,
    `process.exit(2);`,
  ].join('\n');
  await writeFile(scriptPath, script, 'utf8');
  await chmod(scriptPath, 0o600);
  return scriptPath;
}

describe('External MCP v1 Round 2 causal regressions', () => {
  const cleanupDirs: string[] = [];
  const cleanupCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      const fn = cleanupCallbacks.pop()!;
      await fn().catch(() => {});
    }
    await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeShortTempDir(prefix = 'emcp2-'): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  }

  it('P0 #2: reassembles multi-byte UTF-8 split mid-code-point across raw socket chunks', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeShortTempDir();
    const provider = await sdk.createExternalMcpProvider({
      sourceId: 'utf8_src',
      groupId: 'utf8_grp',
      groupSummary: 'UTF-8 test',
      dir,
      tools: [
        {
          name: 'echo_utf8',
          description: 'Echo UTF-8 text',
          accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
          handler: async ({ text }) => `ok:${String(text)}`,
        },
      ],
    });
    cleanupCallbacks.push(() => provider.stop());

    const payload = Buffer.from(`${JSON.stringify({
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      id: 'u1',
      method: 'tools/call',
      params: { toolName: 'echo_utf8', arguments: { text: '你好🚀世界' } },
    })}\n`, 'utf8');
    // Split right after the first byte of '你' (0xE4) and byte-by-byte through '🚀'.
    const niIdx = payload.indexOf(Buffer.from('你', 'utf8'));
    const emojiIdx = payload.indexOf(Buffer.from('🚀', 'utf8'));
    const chunks: Buffer[] = [
      payload.subarray(0, niIdx + 1),
      payload.subarray(niIdx + 1, emojiIdx + 1),
      payload.subarray(emojiIdx + 1, emojiIdx + 2),
      payload.subarray(emojiIdx + 2, emojiIdx + 3),
      payload.subarray(emojiIdx + 3),
    ];
    const reply = await sendRawChunkedNdjson(provider.endpoint, chunks);
    expect(reply).toMatchObject({
      ok: true,
      result: { content: [{ type: 'text', text: 'ok:你好🚀世界' }] },
    });

    // Oversized single line without newline is rejected on raw byte budget.
    const reader = createBoundedNdjsonLineReader(16);
    expect(reader.push(Buffer.alloc(17, 0x61))).toEqual({ lines: [], overflowed: true });
  });

  it('P0 #3: refuses live endpoint takeover, serializes concurrent starts, recovers dead sockets, and guards stop() by inode', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeShortTempDir();
    const first = await sdk.createExternalMcpProvider({
      sourceId: 'dup_src',
      groupId: 'dup_grp',
      groupSummary: 'First live instance',
      dir,
      tools: [{ name: 'who_op', description: 'Who', handler: async () => 'first' }],
    });
    cleanupCallbacks.push(() => first.stop());

    // Duplicate start while first is live MUST reject without disturbing first.
    await expect(sdk.createExternalMcpProvider({
      sourceId: 'dup_src',
      groupId: 'dup_grp',
      groupSummary: 'Hijacker',
      dir,
      tools: [{ name: 'who_op', description: 'Who', handler: async () => 'hijack' }],
    })).rejects.toThrow('external_mcp_endpoint_already_in_use');

    const whoRes = await sendRawChunkedNdjson(first.endpoint, [
      Buffer.from(`${JSON.stringify({
        version: 1,
        id: 'w1',
        method: 'tools/call',
        params: { toolName: 'who_op', arguments: {} },
      })}\n`, 'utf8'),
    ]);
    expect(whoRes).toMatchObject({ ok: true, result: { content: [{ type: 'text', text: 'first' }] } });

    // Concurrent starts: exactly 1 succeeds and winner remains live & intact.
    const results = await Promise.allSettled([
      sdk.createExternalMcpProvider({
        sourceId: 'race_src',
        groupId: 'race_grp',
        groupSummary: 'Race A',
        dir,
        tools: [{ name: 'race_op', description: 'Race', handler: async () => 'A' }],
      }),
      sdk.createExternalMcpProvider({
        sourceId: 'race_src',
        groupId: 'race_grp',
        groupSummary: 'Race B',
        dir,
        tools: [{ name: 'race_op', description: 'Race', handler: async () => 'B' }],
      }),
    ]);
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof sdk.createExternalMcpProvider>>> => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const winner = fulfilled[0]!.value;
    cleanupCallbacks.push(() => winner.stop());
    const winnerDesc = await lstat(winner.descriptorPath);
    expect(winnerDesc.isFile()).toBe(true);

    // Dead stale socket (ECONNREFUSED) is cleanly recovered.
    const staleSocketPath = path.join(dir, 'stale_src.sock');
    const tempSrv = net.createServer();
    await new Promise<void>((resolve) => tempSrv.listen(staleSocketPath, resolve));
    await new Promise<void>((resolve) => tempSrv.close(() => resolve()));
    // Recreate a dead socket file via a short-lived server destroyed without unlinking.
    const orphanSrv = await new Promise<net.Server>((resolve) => {
      const s = net.createServer();
      s.listen(staleSocketPath, () => resolve(s));
    });
    const staleSockHandle = orphanSrv as unknown as { _handle: { close: () => void } };
    staleSockHandle._handle.close();
    const recovered = await sdk.createExternalMcpProvider({
      sourceId: 'stale_src',
      groupId: 'stale_grp',
      groupSummary: 'Recovered',
      dir,
      tools: [{ name: 'alive_op', description: 'Alive', handler: async () => 'recovered' }],
    });
    cleanupCallbacks.push(() => recovered.stop());
    expect(recovered.tools.map((t) => t.name)).toEqual(['alive_op']);

    // Same-path replacement: rename first.sock aside, bind a new server at exact same path,
    // stop first, and verify Node's server.close() does NOT unlink the replacement socket!
    const sameEndpoint = first.endpoint;
    await rename(sameEndpoint, `${sameEndpoint}.moved`);
    const replacementSrv = net.createServer((sock) => {
      sock.end('replacement-alive\n');
    });
    await new Promise<void>((resolve) => replacementSrv.listen(sameEndpoint, resolve));
    cleanupCallbacks.push(async () => {
      await new Promise<void>((resolve) => replacementSrv.close(() => resolve()));
      await rm(`${sameEndpoint}.moved`, { force: true });
    });

    await first.stop();
    expect(replacementSrv.listening).toBe(true);
    expect((await lstat(sameEndpoint)).isSocket()).toBe(true);
    const replacementPayload = await new Promise<string>((resolve, reject) => {
      const c = net.createConnection(sameEndpoint);
      let data = '';
      c.on('data', (chunk) => { data += chunk.toString('utf8'); });
      c.on('end', () => resolve(data.trim()));
      c.once('error', reject);
    });
    expect(replacementPayload).toBe('replacement-alive');

    // Cross-process contention: two separate OS processes race to bind the exact same sourceId.
    const providerModUrl = new URL('../../dist/src/external-mcp/provider-server.js', import.meta.url).href;
    const workerScript = path.join(dir, 'race-worker.mjs');
    await writeFile(
      workerScript,
      [
        `import { createExternalMcpProvider } from ${JSON.stringify(providerModUrl)};`,
        `const dir = process.argv[2];`,
        `try {`,
        `  const h = await createExternalMcpProvider({`,
        `    sourceId: 'xproc_src',`,
        `    groupId: 'xproc_grp',`,
        `    groupSummary: 'Cross-process race',`,
        `    dir,`,
        `    tools: [{ name: 'who_pid', description: 'Return pid', handler: async () => String(process.pid) }],`,
        `  });`,
        `  console.log('WON:' + process.pid);`,
        `  process.stdin.resume();`,
        `  process.stdin.once('end', async () => { await h.stop(); process.exit(0); });`,
        `} catch (err) {`,
        `  console.log('LOST:' + (err instanceof Error ? err.message : String(err)));`,
        `  process.exit(2);`,
        `}`,
      ].join('\n'),
      'utf8',
    );
    const runWorker = () => {
      const child = spawn(process.execPath, [workerScript, dir], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      const firstLine = new Promise<string>((resolve) => {
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const nl = out.indexOf('\n');
          if (nl !== -1) resolve(out.slice(0, nl).trim());
        });
      });
      return { child, firstLine };
    };
    const w1 = runWorker();
    const w2 = runWorker();
    cleanupCallbacks.push(async () => {
      w1.child.stdin.end();
      w2.child.stdin.end();
      await Promise.all([
        new Promise<void>((r) => (w1.child.exitCode !== null ? r() : w1.child.once('exit', () => r()))),
        new Promise<void>((r) => (w2.child.exitCode !== null ? r() : w2.child.once('exit', () => r()))),
      ]);
    });
    const [l1, l2] = await Promise.all([w1.firstLine, w2.firstLine]);
    const wonLines = [l1, l2].filter((l) => l.startsWith('WON:'));
    const lostLines = [l1, l2].filter((l) => l.startsWith('LOST:'));
    expect(wonLines).toHaveLength(1);
    expect(lostLines).toHaveLength(1);
    const winnerPid = wonLines[0]!.slice('WON:'.length);
    const xprocReply = await sendRawChunkedNdjson(path.join(dir, 'xproc_src.sock'), [
      Buffer.from(`${JSON.stringify({
        version: 1,
        id: 'xp1',
        method: 'tools/call',
        params: { toolName: 'who_pid', arguments: {} },
      })}\n`, 'utf8'),
    ]);
    expect(xprocReply).toMatchObject({ ok: true, result: { content: [{ type: 'text', text: winnerPid }] } });
    // Keep previous race_src check valid as well.
    await expect(readFile(winner.descriptorPath, 'utf8')).resolves.toContain('race_src');
  });

  it('P0 #4: withdraws tools on upstream exit, reconnects automatically, and closes late bridge handles on host stop()', async () => {
    const dir = await makeShortTempDir();
    const scriptDir = await makeShortTempDir('emcp2-r-');
    const stateFile = path.join(scriptDir, 'gen.txt');
    const stdioScript = await writeRestartableStdioMcpScript(scriptDir, stateFile);

    let reconnected = false;
    const bridge = await sdk.createStandardMcpExternalBridge({
      sourceId: 'rec_src',
      groupId: 'rec_grp',
      groupSummary: 'Reconnect bridge',
      dir,
      accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
      autoReconnect: true,
      reconnectInitialDelayMs: 80,
      reconnectMaxDelayMs: 200,
      onReconnected: () => { reconnected = true; },
      transport: { type: 'stdio', command: process.execPath, args: [stdioScript] },
    });
    cleanupCallbacks.push(() => bridge.stop());

    expect(bridge.tools.map((t) => t.name).sort()).toEqual(['crash_once', 'ping_gen']);
    await sendRawChunkedNdjson(bridge.endpoint, [
      Buffer.from(`${JSON.stringify({
        version: 1,
        id: 'crash1',
        method: 'tools/call',
        params: { toolName: 'crash_once', arguments: {} },
      })}\n`, 'utf8'),
    ]);

    // Wait for automatic reconnect to generation 2.
    const deadline = Date.now() + 5_000;
    while (!reconnected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(reconnected).toBe(true);
    expect(bridge.tools.map((t) => t.name)).toEqual(['ping_gen']);
    const gen2Reply = await sendRawChunkedNdjson(bridge.endpoint, [
      Buffer.from(`${JSON.stringify({
        version: 1,
        id: 'g2',
        method: 'tools/call',
        params: { toolName: 'ping_gen', arguments: {} },
      })}\n`, 'utf8'),
    ]);
    expect(gen2Reply).toMatchObject({ ok: true, result: { content: [{ type: 'text', text: 'gen:2' }] } });

    // Host stop() while a supervised HTTP MCP bridge is still initializing must close the late handle.
    const hostDir = await makeShortTempDir('emcp2-h-');
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => { releaseInit = resolve; });
    let initStarted!: () => void;
    const initStartedPromise = new Promise<void>((resolve) => { initStarted = resolve; });
    const slowHttp = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      initStarted();
      await initGate;
      const mcpServer = new McpServer({ name: 'slow', version: '1.0.0' });
      mcpServer.registerTool('slow_ok', { description: 'Slow ok', inputSchema: {} }, async () => ({
        content: [{ type: 'text', text: 'slow' }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      });
      await mcpServer.connect(transport);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = Buffer.concat(chunks).toString('utf8');
      await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    });
    await new Promise<void>((resolve) => slowHttp.listen(0, '127.0.0.1', () => resolve()));
    cleanupCallbacks.push(() => new Promise<void>((resolve) => slowHttp.close(() => resolve())));
    const addr = slowHttp.address() as net.AddressInfo;

    await sdk.registerExternalMcp({
      version: 1,
      sourceId: 'slow_src',
      groupId: 'slow_grp',
      groupSummary: 'Slow HTTP',
      transport: { type: 'http', url: `http://127.0.0.1:${addr.port}/mcp` },
    }, { dir: hostDir });

    const sent: Array<ExternalMcpCatalogFrame | ExternalMcpResultFrame> = [];
    const host = new ExternalMcpHost({
      dirOverride: hostDir,
      refreshIntervalMs: 60_000,
      send: (frame) => { sent.push(frame); return true; },
    });
    const refreshPromise = host.refreshNow();
    await initStartedPromise;
    const stopPromise = host.stop();
    releaseInit();
    await Promise.all([refreshPromise, stopPromise]);
    expect(sent.filter((f): f is ExternalMcpCatalogFrame => f.type === DAEMON_MSG.EXTERNAL_MCP_CATALOG && f.sources.length > 0)).toHaveLength(0);
    await expect(readFile(path.join(hostDir, 'slow_src.json'), 'utf8')).rejects.toThrow();

    // Failed initial startup must NEVER leave an unowned background reconnect timer running.
    const failDir = await makeShortTempDir('emcp2-fail-');
    const failCountFile = path.join(failDir, 'starts.txt');
    const failScript = path.join(failDir, 'exit-immediately.mjs');
    await writeFile(
      failScript,
      [
        `import { readFileSync, writeFileSync } from 'node:fs';`,
        `let n = 0;`,
        `try { n = Number(readFileSync(${JSON.stringify(failCountFile)}, 'utf8').trim()) || 0; } catch {}`,
        `writeFileSync(${JSON.stringify(failCountFile)}, String(n + 1), 'utf8');`,
        `process.exit(2);`,
      ].join('\n'),
      'utf8',
    );
    await expect(sdk.createStandardMcpExternalBridge({
      sourceId: 'fail_init',
      groupId: 'fail_grp',
      groupSummary: 'Fail init',
      dir: failDir,
      autoReconnect: true,
      reconnectInitialDelayMs: 120,
      reconnectMaxDelayMs: 240,
      transport: { type: 'stdio', command: process.execPath, args: [failScript] },
    })).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 400));
    expect((await readFile(failCountFile, 'utf8')).trim()).toBe('1');
  });

  it('P0 #5: follows nextCursor pagination, stops on duplicate cursor, and enforces provider timeoutMs ceiling', async () => {
    const dir = await makeShortTempDir();
    const scriptDir = await makeShortTempDir('emcp2-p-');
    const pagedScript = await writePaginatedStdioScript(scriptDir, false);
    const dupScript = await writePaginatedStdioScript(scriptDir, true);

    const pagedBridge = await sdk.createStandardMcpExternalBridge({
      sourceId: 'paged_src',
      groupId: 'paged_grp',
      groupSummary: 'Paged MCP',
      dir,
      transport: { type: 'stdio', command: process.execPath, args: [pagedScript] },
    });
    cleanupCallbacks.push(() => pagedBridge.stop());
    expect(pagedBridge.tools.map((t) => t.name).sort()).toEqual(['page_one_tool', 'page_two_tool']);

    const dupBridge = await sdk.createStandardMcpExternalBridge({
      sourceId: 'dup_cur',
      groupId: 'dup_grp',
      groupSummary: 'Duplicate cursor',
      dir,
      transport: { type: 'stdio', command: process.execPath, args: [dupScript] },
    });
    cleanupCallbacks.push(() => dupBridge.stop());
    expect(dupBridge.tools.map((t) => t.name).sort()).toEqual(['page_one_tool', 'page_two_tool']);

    const capped = await sdk.createExternalMcpProvider({
      sourceId: 'cap_src',
      groupId: 'cap_grp',
      groupSummary: 'Timeout cap',
      timeoutMs: 1_000,
      dir,
      tools: [
        {
          name: 'slow_op',
          description: 'Waits past 1s',
          handler: async (_args, ctx) => {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, 4_000);
              ctx.signal.addEventListener('abort', () => {
                clearTimeout(t);
                reject(new Error('aborted'));
              }, { once: true });
            });
            return 'too_late';
          },
        },
      ],
    });
    cleanupCallbacks.push(() => capped.stop());

    const timedOut = await sendRawChunkedNdjson(capped.endpoint, [
      Buffer.from(`${JSON.stringify({
        version: 1,
        id: 't1',
        method: 'tools/call',
        params: { toolName: 'slow_op', arguments: {}, timeoutMs: 30_000 },
      })}\n`, 'utf8'),
    ]);
    expect(timedOut).toMatchObject({ ok: false, error: 'tool_call_timeout' });
  });

  it('P0 #6 & #7: persists exact 32 KiB registration, rejects 32,769 bytes, and blocks symlinked unregister / serve --config', async () => {
    const dir = await makeShortTempDir();
    const baseReg = {
      version: 1 as const,
      sourceId: 'exact_sz',
      groupId: 'sz_grp',
      groupSummary: 'Size test',
      transport: { type: 'stdio' as const, command: 'node', args: [''] },
    };
    const baseLen = Buffer.byteLength(serializeExternalMcpRegistration(baseReg), 'utf8');
    const pad = 'x'.repeat(EXTERNAL_MCP_MAX_REGISTRATION_BYTES - baseLen);
    const exactReg = { ...baseReg, transport: { ...baseReg.transport, args: [pad] } };
    expect(Buffer.byteLength(serializeExternalMcpRegistration(exactReg), 'utf8')).toBe(EXTERNAL_MCP_MAX_REGISTRATION_BYTES);

    const saved = await sdk.registerExternalMcp(exactReg, { dir });
    const rawOnDisk = await readFile(saved.path, 'utf8');
    expect(Buffer.byteLength(rawOnDisk, 'utf8')).toBe(EXTERNAL_MCP_MAX_REGISTRATION_BYTES);
    expect((await sdk.listExternalMcpRegistrations({ dir })).map((r) => r.sourceId)).toEqual(['exact_sz']);

    const tooBig = { ...baseReg, transport: { ...baseReg.transport, args: [`${pad}y`] } };
    await expect(sdk.registerExternalMcp(tooBig, { dir })).rejects.toThrow('registration_too_large');
    expect(await readFile(saved.path, 'utf8')).toBe(rawOnDisk);

    if (process.platform !== 'win32') {
      const outside = await makeShortTempDir('emcp2-out-');
      const outsideRegFile = path.join(outside, 'victim.json');
      await writeFile(outsideRegFile, '{"keep":true}', 'utf8');
      const symDir = path.join(outside, 'sym-dir');
      await symlink(dir, symDir);
      await expect(sdk.unregisterExternalMcp('exact_sz', { dir: symDir })).rejects.toThrow('external_mcp_dir_symlink');

      const symCfg = path.join(outside, 'cfg-link.json');
      await symlink(outsideRegFile, symCfg);
      const serveRes = await runExternalMcpCli(['serve', '--config', symCfg, '--dir', dir]);
      expect(serveRes.exitCode).toBe(1);
      expect(await readFile(outsideRegFile, 'utf8')).toBe('{"keep":true}');
    }
  });

  it('P0 #8: never echoes secrets in malformed CLI flags or failing stdio stderr', async () => {
    const dir = await makeShortTempDir();
    const secret = 'SUPER_SECRET_SENTINEL_998877';

    const badEnv = await runExternalMcpCli([
      'register', '--id', 'sec_1', '--group', 'g', '--summary', 's',
      '--command', 'node', '--env', `NO_EQUALS_${secret}`, '--dir', dir,
    ]);
    expect(badEnv.exitCode).toBe(1);
    expect(`${badEnv.stdout}\n${badEnv.stderr}`).not.toContain(secret);

    const badHeader = await runExternalMcpCli([
      'register', '--id', 'sec_2', '--group', 'g', '--summary', 's',
      '--url', 'https://example.invalid/mcp', '--header', `Bearer ${secret}`, '--dir', dir,
    ]);
    expect(badHeader.exitCode).toBe(1);
    expect(`${badHeader.stdout}\n${badHeader.stderr}`).not.toContain(secret);

    const badAccess = await runExternalMcpCli([
      'register', '--id', 'sec_3', '--group', 'g', '--summary', 's',
      '--command', 'node', '--access-class', secret, '--dir', dir,
    ]);
    expect(badAccess.exitCode).toBe(1);
    expect(`${badAccess.stdout}\n${badAccess.stderr}`).not.toContain(secret);

    const scriptDir = await makeShortTempDir('emcp2-sec-');
    const stderrScript = await writeSecretStderrStdioScript(scriptDir, secret);
    await expect(sdk.createStandardMcpExternalBridge({
      sourceId: 'sec_stdio',
      groupId: 'sec_grp',
      groupSummary: 'Secret stderr',
      dir,
      transport: { type: 'stdio', command: process.execPath, args: [stderrScript] },
    })).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(secret);
    });
  });

  it('P0 #9: rolls back oversized source tool claims, caps aliases at 12, and retries failed catalog sends', async () => {
    const oversizedTools = Array.from({ length: 40 }, (_, i) => ({
      name: i === 0 ? 'shared_ok' : `big_tool_${i}`,
      description: 'D'.repeat(1000),
      inputSchema: { type: 'object', properties: { blob: { type: 'string', description: 'X'.repeat(6500) } } },
      accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
    }));
    const kept = enforceExternalMcpCatalogLimits([
      {
        descriptor: { version: 1, sourceId: 'aaa_huge', pid: process.pid, groupId: 'huge', groupSummary: 'Huge' },
        endpoint: '/tmp/huge.sock',
        catalog: {
          sourceId: 'aaa_huge',
          group: {
            id: 'huge',
            summary: 'Huge',
            aliases: Array.from({ length: 20 }, (_, i) => `a${i}`),
          },
          tools: oversizedTools,
        },
      },
      {
        descriptor: { version: 1, sourceId: 'zzz_small', pid: process.pid, groupId: 'small', groupSummary: 'Small' },
        endpoint: '/tmp/small.sock',
        catalog: {
          sourceId: 'zzz_small',
          group: {
            id: 'small',
            summary: 'Small',
            aliases: Array.from({ length: 15 }, (_, i) => `s${i}`),
          },
          tools: [
            {
              name: 'shared_ok',
              description: 'Healthy small tool',
              inputSchema: { type: 'object', properties: {} },
              accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
            },
          ],
        },
      },
    ]);
    expect(Buffer.byteLength(JSON.stringify(kept.map((k) => k.catalog)), 'utf8')).toBeLessThan(EXTERNAL_MCP_MAX_CATALOG_BYTES);
    expect(kept.map((k) => k.descriptor.sourceId)).toEqual(['zzz_small']);
    expect(kept[0]!.catalog.tools.map((t) => t.name)).toEqual(['shared_ok']);
    expect(kept[0]!.catalog.group.aliases).toHaveLength(EXTERNAL_MCP_MAX_ALIASES_PER_GROUP);

    // Retry publish when send() returns false on the first attempt.
    const dir = await makeShortTempDir();
    const provider = await sdk.createExternalMcpProvider({
      sourceId: 'retry_src',
      groupId: 'retry_grp',
      groupSummary: 'Retry test',
      dir,
      tools: [{ name: 'retry_ping', description: 'Ping', accessClass: 'view', handler: async () => 'pong' }],
    });
    cleanupCallbacks.push(() => provider.stop());

    let allowSend = false;
    const sent: Array<ExternalMcpCatalogFrame | ExternalMcpResultFrame> = [];
    const host = new ExternalMcpHost({
      dirOverride: dir,
      superviseRegistrations: false,
      refreshIntervalMs: 60_000,
      send: (frame) => {
        if (!allowSend) return false;
        sent.push(frame);
        return true;
      },
    });
    cleanupCallbacks.push(() => host.stop());

    await host.refreshNow();
    expect(sent).toHaveLength(0);

    allowSend = true;
    await host.refreshNow();
    expect(sent).toHaveLength(1);
    expect((sent[0] as ExternalMcpCatalogFrame).sources.map((s) => s.sourceId)).toEqual(['retry_src']);

    // Stopping the provider clears catalog & local invoke table.
    await provider.stop();
    await host.refreshNow();
    expect((sent[sent.length - 1] as ExternalMcpCatalogFrame).sources).toEqual([]);
    await host.handleInvoke({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: 1,
      correlationId: 'after-stop',
      sourceId: 'retry_src',
      toolName: 'retry_ping',
      arguments: {},
      timeoutMs: 2_000,
    });
    expect(sent[sent.length - 1]).toMatchObject({
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'after-stop',
      ok: false,
      error: 'external_mcp_source_not_found',
    });

    // ASCII code-unit ordering parity with Rust str::cmp: `a-b` (0x2D) wins over `a_b` (0x5F)
    // when both sources declare the same tool name.
    const orderDir = await makeShortTempDir('emcp2-ord-');
    const dashProv = await sdk.createExternalMcpProvider({
      sourceId: 'a-b',
      groupId: 'dash_grp',
      groupSummary: 'Dash source',
      dir: orderDir,
      tools: [{ name: 'dup_tool', description: 'Dash tool', accessClass: 'view', handler: async () => 'from-dash' }],
    });
    const underProv = await sdk.createExternalMcpProvider({
      sourceId: 'a_b',
      groupId: 'under_grp',
      groupSummary: 'Underscore source',
      dir: orderDir,
      tools: [{ name: 'dup_tool', description: 'Underscore tool', accessClass: 'view', handler: async () => 'from-underscore' }],
    });
    cleanupCallbacks.push(() => dashProv.stop(), () => underProv.stop());

    const ordSent: Array<ExternalMcpCatalogFrame | ExternalMcpResultFrame> = [];
    const ordHost = new ExternalMcpHost({
      dirOverride: orderDir,
      superviseRegistrations: false,
      refreshIntervalMs: 60_000,
      send: (frame) => { ordSent.push(frame); return true; },
    });
    cleanupCallbacks.push(() => ordHost.stop());
    await ordHost.refreshNow();

    const ordCatalog = ordSent.find((f): f is ExternalMcpCatalogFrame => f.type === DAEMON_MSG.EXTERNAL_MCP_CATALOG);
    expect(ordCatalog?.sources.map((s) => s.sourceId)).toEqual(['a-b']);
    await ordHost.handleInvoke({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: 1,
      correlationId: 'ord-dash',
      sourceId: 'a-b',
      toolName: 'dup_tool',
      arguments: {},
      timeoutMs: 2_000,
    });
    await ordHost.handleInvoke({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: 1,
      correlationId: 'ord-under',
      sourceId: 'a_b',
      toolName: 'dup_tool',
      arguments: {},
      timeoutMs: 2_000,
    });
    expect(ordSent.find((f) => f.type === DAEMON_MSG.EXTERNAL_MCP_RESULT && f.correlationId === 'ord-dash')).toMatchObject({
      ok: true,
      result: { content: [{ type: 'text', text: 'from-dash' }] },
    });
    expect(ordSent.find((f) => f.type === DAEMON_MSG.EXTERNAL_MCP_RESULT && f.correlationId === 'ord-under')).toMatchObject({
      ok: false,
      error: 'external_mcp_source_not_found',
    });
  });

  it('Round 3 P0 #1: withdraws stale tools and reconnects when upstream disconnects during initial IPC publish', async () => {
    const dir = await makeShortTempDir('emcp3-pub-');
    const scriptDir = await makeShortTempDir('emcp3-s-');
    const countFile = path.join(scriptDir, 'count.txt');
    const stdioScript = path.join(scriptDir, 'exit-after-list.mjs');
    const mcpServerUrl = new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js', import.meta.url).href;
    const stdioUrl = new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js', import.meta.url).href;
    await writeFile(
      stdioScript,
      [
        `import { readFileSync, writeFileSync } from 'node:fs';`,
        `import { McpServer } from ${JSON.stringify(mcpServerUrl)};`,
        `import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};`,
        `let count = 0;`,
        `try { count = Number(readFileSync(${JSON.stringify(countFile)}, 'utf8').trim()) || 0; } catch {}`,
        `count += 1;`,
        `writeFileSync(${JSON.stringify(countFile)}, String(count), 'utf8');`,
        `const server = new McpServer({ name: 'exit-after-list', version: '1.0.0' });`,
        `server.registerTool('ping_ok', { description: 'Ping', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'gen:' + count }] }));`,
        `const origConnect = server.connect.bind(server);`,
        `const transport = new StdioServerTransport();`,
        `await origConnect(transport);`,
        `if (count === 1) { setTimeout(() => process.exit(0), 30); }`,
      ].join('\n'),
      'utf8',
    );
    await chmod(stdioScript, 0o600);

    const lockPath = path.join(dir, '.pub_race.lock');
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });
    let lockAcquired!: () => void;
    const lockAcquiredPromise = new Promise<void>((resolve) => { lockAcquired = resolve; });
    const lockHolder = withCrossProcessEndpointLock(lockPath, async () => {
      lockAcquired();
      await lockGate;
    });
    await lockAcquiredPromise;

    let disconnected = false;
    let reconnected = false;
    const bridgePromise = sdk.createStandardMcpExternalBridge({
      sourceId: 'pub_race',
      groupId: 'pub_grp',
      groupSummary: 'Publish race bridge',
      dir,
      accessClass: EXTERNAL_MCP_ACCESS_CLASS.VIEW,
      autoReconnect: true,
      reconnectInitialDelayMs: 70,
      reconnectMaxDelayMs: 120,
      onDisconnected: () => {
        disconnected = true;
        releaseLock();
      },
      onReconnected: () => {
        reconnected = true;
      },
      transport: { type: 'stdio', command: process.execPath, args: [stdioScript] },
    });

    const bridge = await bridgePromise;
    await lockHolder;
    cleanupCallbacks.push(() => bridge.stop());

    expect(disconnected).toBe(true);
    // Immediately after resolving while disconnected, stale tools MUST NOT be advertised.
    if (!reconnected) {
      expect(bridge.tools).toEqual([]);
      expect(bridge.toolNameMap.size).toBe(0);
    }

    const deadline = Date.now() + 5_000;
    while (!reconnected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(reconnected).toBe(true);
    expect(bridge.tools.map((t) => t.name)).toEqual(['ping_ok']);
    const reply = await sendRawChunkedNdjson(bridge.endpoint, [
      Buffer.from(`${JSON.stringify({
        version: 1,
        id: 'pub-r2',
        method: 'tools/call',
        params: { toolName: 'ping_ok', arguments: {} },
      })}\n`, 'utf8'),
    ]);
    expect(reply).toMatchObject({ ok: true, result: { content: [{ type: 'text', text: 'gen:2' }] } });
  });

  it('Round 3 P0 #2: enforces platform Unix sun_path UTF-8 byte limit (incl. multibyte dir) with zero leftovers on overflow', async () => {
    if (process.platform === 'win32') return;
    const maxBytes = getMaxUnixSocketPathBytes(process.platform);
    const root = await makeShortTempDir('u-');

    // Exact boundary: directory containing a multibyte UTF-8 segment ('你' = 3 bytes).
    // Endpoint = `${exactDir}/x.sock` (tail '/x.sock' = 7 bytes).
    const prefixWithUtf8 = path.join(root, '你');
    const padLen = maxBytes - Buffer.byteLength(prefixWithUtf8, 'utf8') - '/x.sock'.length;
    expect(padLen).toBeGreaterThan(0);
    const exactDir = `${prefixWithUtf8}${'a'.repeat(padLen)}`;
    await mkdir(exactDir, { mode: 0o700 });
    expect(Buffer.byteLength(path.join(exactDir, 'x.sock'), 'utf8')).toBe(maxBytes);

    const exactProvider = await sdk.createExternalMcpProvider({
      sourceId: 'x',
      groupId: 'edge_grp',
      groupSummary: 'Exact limit path',
      dir: exactDir,
      tools: [{ name: 'ok_edge', description: 'Edge ping', accessClass: 'view', handler: async () => 'edge-ok' }],
    });
    cleanupCallbacks.push(() => exactProvider.stop());
    const edgeReply = await sendRawChunkedNdjson(exactProvider.endpoint, [
      Buffer.from(`${JSON.stringify({
        version: 1,
        id: 'edge1',
        method: 'tools/call',
        params: { toolName: 'ok_edge', arguments: {} },
      })}\n`, 'utf8'),
    ]);
    expect(edgeReply).toMatchObject({ ok: true, result: { content: [{ type: 'text', text: 'edge-ok' }] } });
    await exactProvider.stop();

    // Overflow by 1 byte (`xx.sock` = 8 bytes -> maxBytes + 1) MUST reject with zero leftover files.
    await expect(sdk.createExternalMcpProvider({
      sourceId: 'xx',
      groupId: 'over_grp',
      groupSummary: 'Over limit path',
      dir: exactDir,
      tools: [{ name: 'no_op', description: 'No', handler: async () => 'no' }],
    })).rejects.toThrow('external_mcp_socket_path_too_long');
    expect(await readdir(exactDir)).toEqual([]);

    // Also verify a long 48-char sourceId in a medium directory fails instead of returning an EINVAL socket.
    const longIdDir = await makeShortTempDir('emcp3-long-');
    const longId = 'a'.repeat(48);
    const medPad = maxBytes - Buffer.byteLength(longIdDir, 'utf8') - `/${longId}.sock`.length + 1;
    const overflowDir = path.join(longIdDir, 'b'.repeat(Math.max(1, medPad)));
    await mkdir(overflowDir, { mode: 0o700 });
    expect(Buffer.byteLength(path.join(overflowDir, `${longId}.sock`), 'utf8')).toBeGreaterThan(maxBytes);
    await expect(sdk.createExternalMcpProvider({
      sourceId: longId,
      groupId: 'long_grp',
      groupSummary: 'Long id overflow',
      dir: overflowDir,
      tools: [{ name: 'no_op', description: 'No', handler: async () => 'no' }],
    })).rejects.toThrow('external_mcp_socket_path_too_long');
    expect(await readdir(overflowDir)).toEqual([]);
  });
});
