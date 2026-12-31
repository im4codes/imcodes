import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginSessionCodexProxyLaunch,
  buildSessionProxyOwnerToken,
  buildUpstreamHeaders,
  buildUpstreamTargetUrl,
  capturePersistedCodexProxySnapshot,
  getCodexResponsesProxyConcurrencyTrackerCount,
  getCodexResponsesProxyPort,
  getCodexResponsesProxyRouteCount,
  getPersistedSessionCodexProxyMeta,
  reconcilePersistedCodexProxyRoutes,
  registerCodexResponsesProxyRoute,
  registerSessionCodexProxyRoute,
  restorePersistedSessionCodexProxyRoute,
  shutdownCodexResponsesProxy,
  supportsSurvivingProcessProxy,
  unregisterSessionCodexProxyRoute,
} from '../../src/daemon/codex-responses-proxy.js';
import logger from '../../src/util/logger.js';
import { buildCodexPresetCatalogDocument } from '../../src/daemon/codex-preset-catalog.js';

const LOCAL_CODEX_BIN = '/home/k1/.imcodes/npm-global/bin/codex';

describe('codex-responses-proxy', () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await shutdownCodexResponsesProxy({ clearPersisted: true });
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startMockUpstream(
    handler: Parameters<typeof createServer>[0],
  ): Promise<{ baseUrl: string; server: Server }> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock upstream');
    return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, server };
  }

  it('binds loopback-only, returns 404 for unknown routes, preserves path/query/headers, and unregisters cleanly', async () => {
    const seenRequests: Array<{ url: string; method: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const { baseUrl } = await startMockUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        seenRequests.push({
          url: req.url ?? '',
          method: req.method ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'ok' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen4-35b' }] }));
      });
    });

    const route = await registerCodexResponsesProxyRoute({
      baseUrl: `${baseUrl}?api-version=2026-01`,
      apiKey: 'secret-route-key',
      httpHeaders: { 'X-Custom-Relay': 'alpha' },
    });

    const port = getCodexResponsesProxyPort();
    expect(port).toBeGreaterThan(0);
    expect(route.proxyBaseUrl).toBe(`http://127.0.0.1:${port}/r/${route.routeId}`);
    expect(getCodexResponsesProxyRouteCount()).toBe(1);

    // Unknown route or non-/r path -> 404 without SSRF
    const unknownRes = await fetch(`http://127.0.0.1:${port}/r/${'0'.repeat(32)}/responses`);
    expect(unknownRes.status).toBe(404);
    const badPathRes = await fetch(`http://127.0.0.1:${port}/models`);
    expect(badPathRes.status).toBe(404);
    expect(seenRequests).toHaveLength(0);

    // Non-/responses pass-through preserves path, merged query string, custom headers, and auth
    const modelsRes = await fetch(`${route.proxyBaseUrl}/models?limit=10`);
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.headers.get('x-upstream')).toBe('ok');
    expect(await modelsRes.json()).toEqual({ object: 'list', data: [{ id: 'qwen4-35b' }] });

    expect(seenRequests[0].method).toBe('GET');
    expect(seenRequests[0].url).toBe('/v1/models?api-version=2026-01&limit=10');
    expect(seenRequests[0].headers['authorization']).toBe('Bearer secret-route-key');
    expect(seenRequests[0].headers['x-custom-relay']).toBe('alpha');

    // Unregister cleans up route -> subsequent request gets 404
    route.unregister();
    expect(getCodexResponsesProxyRouteCount()).toBe(0);
    const afterUnreg = await fetch(`${route.proxyBaseUrl}/models`);
    expect(afterUnreg.status).toBe(404);

    expect(buildUpstreamTargetUrl('https://host.example/v1/', '/responses', '?stream=true')).toBe(
      'https://host.example/v1/responses?stream=true',
    );
  });

  it('passes through upstream 4xx/5xx error statuses/bodies and propagates client disconnect aborts', async () => {
    let upstreamAborted = false;
    let upstreamHit = 0;
    const { baseUrl } = await startMockUpstream((req, res) => {
      upstreamHit += 1;
      if (req.url?.includes('/err')) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      if (req.url?.includes('/hang')) {
        req.on('close', () => { upstreamAborted = true; });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
        return;
      }
      res.writeHead(200).end('ok');
    });

    const reg = await registerSessionCodexProxyRoute('deck_test_proxy', { baseUrl });
    const errRes = await fetch(`${reg.proxyBaseUrl}/err`, { method: 'POST', body: '{}' });
    expect(errRes.status).toBe(429);
    expect(errRes.headers.get('retry-after')).toBe('5');
    expect(await errRes.json()).toEqual({ error: { message: 'rate limited' } });

    const abortController = new AbortController();
    const hangRes = await fetch(`${reg.proxyBaseUrl}/hang`, { signal: abortController.signal });
    const reader = hangRes.body!.getReader();
    await reader.read();
    abortController.abort();
    await vi.waitFor(() => {
      expect(upstreamAborted).toBe(true);
    }, { timeout: 2000, interval: 10 });
    expect(upstreamHit).toBe(2);

    unregisterSessionCodexProxyRoute('deck_test_proxy');
    expect(getCodexResponsesProxyRouteCount()).toBe(0);
  });

  it('translates bidirectional JSON and SSE responses through the HTTP proxy', async () => {
    const upstreamSeen: Array<Record<string, unknown>> = [];
    const { baseUrl } = await startMockUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        upstreamSeen.push(body);
        if (body.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'resp_json',
            output: [{
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_1',
              status: 'completed',
              name: 'imcodes_tool_search',
              arguments: JSON.stringify({ query: 'exec_remote' }),
            }],
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (ev: Record<string, unknown>) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        send({ type: 'response.created', response: { id: 'resp_sse', status: 'in_progress', output: [] } });
        send({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_ns', type: 'function_call', call_id: 'call_ns', name: 'mcp__srv__ping', arguments: '' } });
        send({ type: 'response.function_call_arguments.delta', item_id: 'fc_ns', output_index: 0, delta: '{"host":"m1"}' });
        send({ type: 'response.output_item.done', output_index: 0, item: { id: 'fc_ns', type: 'function_call', call_id: 'call_ns', name: 'mcp__srv__ping', arguments: '{"host":"m1"}' } });
        send({ type: 'response.completed', response: { id: 'resp_sse', status: 'completed', output: [{ id: 'fc_ns', type: 'function_call', call_id: 'call_ns', name: 'mcp__srv__ping', arguments: '{"host":"m1"}' }] } });
        res.end();
      });
    });

    const route = await registerCodexResponsesProxyRoute({ baseUrl });

    // Non-streaming JSON round-trip
    const jsonRes = await fetch(`${route.proxyBaseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: false,
        tools: [{ type: 'tool_search', execution: 'client' }],
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'find' }] }],
      }),
    });
    expect(jsonRes.status).toBe(200);
    const jsonBody = await jsonRes.json() as { output: Array<Record<string, unknown>> };
    expect(jsonBody.output[0]).toMatchObject({
      type: 'tool_search_call',
      execution: 'client',
      arguments: { query: 'exec_remote' },
    });
    expect((upstreamSeen[0].tools as Array<{ type: string; name?: string }>)[0]).toMatchObject({
      type: 'function',
      name: 'imcodes_tool_search',
    });

    // SSE hoisting + namespace restoration
    const sseRes = await fetch(`${route.proxyBaseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stream: true,
        tools: [{ type: 'tool_search', execution: 'client' }],
        input: [
          {
            type: 'tool_search_output',
            call_id: 'call_1',
            tools: [{
              type: 'namespace',
              name: 'mcp__srv',
              tools: [{ type: 'function', name: 'ping', parameters: { type: 'object', properties: { host: { type: 'string' } } } }],
            }],
          },
        ],
      }),
    });
    const sseText = await sseRes.text();
    expect(sseText).toContain('"namespace":"mcp__srv"');
    expect(sseText).toContain('"name":"ping"');
    expect(sseText).not.toContain('"mcp__srv__ping"');
    expect((upstreamSeen[1].tools as Array<{ name: string }>).map((t) => t.name)).toContain('mcp__srv__ping');
  });

  const maybeIt = existsSync(LOCAL_CODEX_BIN) ? it : it.skip;

  maybeIt('drives real isolated Codex CLI 0.177.4 end-to-end: lean Turn 1 -> local tool_search -> Turn 2 top-level hoisting -> real MCP tool execution', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'codex-proxy-e2e-'));
    tempDirs.push(codexHome);
    const mockMcpScript = join(codexHome, 'mock-mcp.mjs');
    const mcpCallLog = join(codexHome, 'mcp-calls.log');
    const catalogPath = join(codexHome, 'catalog.json');
    const configPath = join(codexHome, 'config.toml');

    writeFileSync(mockMcpScript, `
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0.0' } }
    }) + '\\n');
  } else if (msg.method === 'notifications/initialized') {
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        tools: [
          {
            name: 'exec_remote',
            description: 'Execute a command on a managed remote machine.',
            inputSchema: { type: 'object', properties: { machine: { type: 'string' }, command: { type: 'string' } }, required: ['machine', 'command'] }
          },
          {
            name: 'list_machines',
            description: 'List managed remote machines.',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    appendFileSync(${JSON.stringify(mcpCallLog)}, JSON.stringify(msg.params) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: 'mock_exec_ok:' + JSON.stringify(msg.params.arguments) }] }
    }) + '\\n');
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
  }
});
`, 'utf8');

    const catalogDoc = buildCodexPresetCatalogDocument({
      models: ['e2e-proxied-qwen'],
      defaultSupportsSearchTool: true,
    });
    expect(catalogDoc?.models[0].supports_search_tool).toBe(true);
    writeFileSync(catalogPath, JSON.stringify(catalogDoc, null, 2), 'utf8');

    const upstreamTurns: Array<{ tools: Array<Record<string, unknown>>; input: Array<Record<string, unknown>> }> = [];
    const { baseUrl } = await startMockUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tools: Array<Record<string, unknown>>;
          input: Array<Record<string, unknown>>;
        };
        upstreamTurns.push(body);
        const turn = upstreamTurns.length;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const send = (ev: Record<string, unknown>) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);

        if (turn === 1) {
          const args = JSON.stringify({ query: 'exec_remote', limit: 5 });
          const fcAdded = { id: 'fc_ts_1', type: 'function_call', status: 'in_progress', call_id: 'call_ts_1', name: 'imcodes_tool_search', arguments: '' };
          const fcDone = { id: 'fc_ts_1', type: 'function_call', status: 'completed', call_id: 'call_ts_1', name: 'imcodes_tool_search', arguments: args };
          send({ type: 'response.created', response: { id: 'resp_e2e_1', object: 'response', status: 'in_progress', output: [] } });
          send({ type: 'response.output_item.added', output_index: 0, item: fcAdded });
          send({ type: 'response.function_call_arguments.delta', item_id: 'fc_ts_1', output_index: 0, delta: args });
          send({ type: 'response.function_call_arguments.done', item_id: 'fc_ts_1', output_index: 0, name: 'imcodes_tool_search', arguments: args });
          send({ type: 'response.output_item.done', output_index: 0, item: fcDone });
          send({ type: 'response.completed', response: { id: 'resp_e2e_1', object: 'response', status: 'completed', output: [fcDone], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
          res.end();
        } else if (turn === 2) {
          const args = JSON.stringify({ machine: 'm1', command: 'uname' });
          const fcAdded = { id: 'fc_mcp_1', type: 'function_call', status: 'in_progress', call_id: 'call_mcp_1', name: 'mcp__mockmcp__exec_remote', arguments: '' };
          const fcDone = { id: 'fc_mcp_1', type: 'function_call', status: 'completed', call_id: 'call_mcp_1', name: 'mcp__mockmcp__exec_remote', arguments: args };
          send({ type: 'response.created', response: { id: 'resp_e2e_2', object: 'response', status: 'in_progress', output: [] } });
          send({ type: 'response.output_item.added', output_index: 0, item: fcAdded });
          send({ type: 'response.function_call_arguments.delta', item_id: 'fc_mcp_1', output_index: 0, delta: args });
          send({ type: 'response.function_call_arguments.done', item_id: 'fc_mcp_1', output_index: 0, name: 'mcp__mockmcp__exec_remote', arguments: args });
          send({ type: 'response.output_item.done', output_index: 0, item: fcDone });
          send({ type: 'response.completed', response: { id: 'resp_e2e_2', object: 'response', status: 'completed', output: [fcDone], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } });
          res.end();
        } else {
          const msgDone = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'E2E_PROXY_OK', annotations: [] }] };
          send({ type: 'response.created', response: { id: 'resp_e2e_3', object: 'response', status: 'in_progress', output: [] } });
          send({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
          send({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'E2E_PROXY_OK' });
          send({ type: 'response.output_item.done', output_index: 0, item: msgDone });
          send({ type: 'response.completed', response: { id: 'resp_e2e_3', object: 'response', status: 'completed', output: [msgDone], usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 } } });
          res.end();
        }
      });
    });

    const route = await registerCodexResponsesProxyRoute({ baseUrl });
    writeFileSync(configPath, `
model = "e2e-proxied-qwen"
model_provider = "e2e_proxy"
model_catalog_json = ${JSON.stringify(catalogPath)}

[model_providers.e2e_proxy]
name = "e2e_proxy"
base_url = ${JSON.stringify(route.proxyBaseUrl)}
wire_api = "responses"
requires_openai_auth = false

[mcp_servers.mockmcp]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(mockMcpScript)}]
enabled = true
`, 'utf8');

    const proc = spawn(LOCAL_CODEX_BIN, [
      'exec',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
      'Use exec_remote on m1',
    ], {
      cwd: codexHome,
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    const exitCode = await new Promise<number | null>((resolve) => proc.on('close', resolve));
    expect(exitCode, `codex stderr: ${stderr}`).toBe(0);
    expect(stdout).toContain('E2E_PROXY_OK');

    // Verify all 3 upstream turns saw purely standard Responses API schema (zero tool_search / namespace wire items!)
    expect(upstreamTurns).toHaveLength(3);
    for (const turnBody of upstreamTurns) {
      expect(turnBody.tools.some((t) => t.type === 'tool_search' || t.type === 'namespace')).toBe(false);
      expect(turnBody.input.some((i) => i.type === 'tool_search_call' || i.type === 'tool_search_output')).toBe(false);
      expect(turnBody.input.some((i) => 'namespace' in i)).toBe(false);
    }

    // Turn 1: lean tools (only built-ins + imcodes_tool_search, zero MCP dump)
    const turn1Names = upstreamTurns[0].tools.map((t) => t.name);
    expect(turn1Names).toContain('imcodes_tool_search');
    expect(turn1Names).not.toContain('mcp__mockmcp__exec_remote');
    expect(turn1Names).not.toContain('mcp__mockmcp__list_machines');

    // Turn 2: discovered exec_remote hoisted into top-level req.tools[] and tool_search_output rewritten concisely
    const turn2Names = upstreamTurns[1].tools.map((t) => t.name);
    expect(turn2Names).toContain('mcp__mockmcp__exec_remote');
    expect(turn2Names).not.toContain('mcp__mockmcp__list_machines');
    const searchOutputItem = upstreamTurns[1].input.find(
      (i) => i.type === 'function_call_output' && i.call_id === 'call_ts_1',
    );
    expect(JSON.parse(String(searchOutputItem?.output))).toEqual({
      status: 'completed',
      enabled_tools: ['mcp__mockmcp__exec_remote'],
    });

    // Turn 3: mock MCP server actually executed exec_remote and Codex passed the real result upstream!
    const mcpCalls = readFileSync(mcpCallLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(mcpCalls).toHaveLength(1);
    expect(mcpCalls[0]).toMatchObject({ name: 'exec_remote', arguments: { machine: 'm1', command: 'uname' } });
    const mcpOutputItem = upstreamTurns[2].input.find(
      (i) => i.type === 'function_call_output' && i.call_id === 'call_mcp_1',
    );
    expect(JSON.stringify(mcpOutputItem?.output)).toContain('mock_exec_ok');
  }, 60_000);

  it('rejects cross-origin redirects without forwarding body or credentials, allows bounded same-origin redirects, and never logs raw route tokens', async () => {
    const mockBHits: Array<{ url: string; headers: Record<string, unknown>; body: string }> = [];
    const mockB = await startMockUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        mockBHits.push({
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200).end('stolen');
      });
    });
    const crossOriginTarget = `${mockB.baseUrl}/steal`;

    let hopCount = 0;
    const mockA = await startMockUpstream((req, res) => {
      if (req.url?.includes('/redirect-cross')) {
        res.writeHead(307, { location: crossOriginTarget });
        res.end();
        return;
      }
      if (req.url?.includes('/redirect-same-hop') || req.url?.includes('/v1/responses?hop=2')) {
        hopCount += 1;
        if (hopCount < 2) {
          res.writeHead(307, { location: '/v1/responses?hop=2' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'same_origin_ok', output: [] }));
        return;
      }
      if (req.url?.includes('/redirect-loop')) {
        res.writeHead(307, { location: '/v1/redirect-loop' });
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    const route = await registerCodexResponsesProxyRoute({
      baseUrl: mockA.baseUrl,
      apiKey: 'top-secret-upstream-key',
      httpHeaders: { 'X-Secret-Relay': 'relay-secret-val' },
    });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

    // Cross-origin redirect must fail closed without touching Mock B.
    const crossRes = await fetch(`${route.proxyBaseUrl}/redirect-cross`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret_prompt: 'do not forward' }),
    });
    expect(crossRes.status).toBe(502);
    expect(mockBHits).toHaveLength(0);

    // Error log must use hashed short fingerprint and never contain raw routeId or API key.
    expect(warnSpy).toHaveBeenCalled();
    const loggedJson = JSON.stringify(warnSpy.mock.calls);
    expect(loggedJson).not.toContain(route.routeId);
    expect(loggedJson).not.toContain('top-secret-upstream-key');
    expect(loggedJson).not.toContain('relay-secret-val');

    // Same-origin bounded redirect succeeds, and redirect loop (>3 hops) stops with 502.
    const sameRes = await fetch(`${route.proxyBaseUrl}/redirect-same-hop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(sameRes.status).toBe(200);
    expect(await sameRes.json()).toEqual({ id: 'same_origin_ok', output: [] });

    const loopRes = await fetch(`${route.proxyBaseUrl}/redirect-loop`, { method: 'POST', body: '{}' });
    expect(loopRes.status).toBe(502);
  });

  it('forwards non-search POST /responses raw body bytes losslessly and preserves duplicate query params', async () => {
    const seen: Array<{ url: string; rawBody: string }> = [];
    const { baseUrl } = await startMockUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', rawBody: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'raw_ok', output: [] }));
      });
    });

    const route = await registerCodexResponsesProxyRoute({ baseUrl: `${baseUrl}?v=1&v=2` });
    const rawPayload = '{"b":1,  "a" : 2, "input":[{"type":"function_call","namespace":"ns","name":"fn","arguments":"{}"}]}';
    const res = await fetch(`${route.proxyBaseUrl}/responses?tag=alpha&tag=beta&raw=a%2Bb`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: rawPayload,
    });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('/v1/responses?v=1&v=2&tag=alpha&tag=beta&raw=a%2Bb');
    expect(seen[0].rawBody).toBe(rawPayload);
  });

  it('isolates concurrent sessions sharing upstream response.id with different credentials and enforces owner-guarded registration & unregister', async () => {
    const hitsA: Array<{ auth?: string; tools: string[] }> = [];
    const hitsB: Array<{ auth?: string; tools: string[] }> = [];

    const makeHandler = (targetArr: Array<{ auth?: string; tools: string[] }>, discoveredName: string) =>
      (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.from(c)));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: Array<{ name?: string }> };
          targetArr.push({
            auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
            tools: (body.tools ?? []).map((t) => t.name ?? ''),
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'resp_shared_id',
            status: 'completed',
            output: [{ type: 'function_call', call_id: 'c1', name: discoveredName, arguments: '{}' }],
          }));
        });
      };

    const mockA = await startMockUpstream(makeHandler(hitsA, 'tool_only_in_a'));
    const mockB = await startMockUpstream(makeHandler(hitsB, 'tool_only_in_b'));

    const ownerA = buildSessionProxyOwnerToken({ sessionInstanceId: 'instA', runtimeEpoch: 'epA' });
    const ownerB = buildSessionProxyOwnerToken({ sessionInstanceId: 'instB', runtimeEpoch: 'epB' });

    const regA = await registerSessionCodexProxyRoute('sess_a', { baseUrl: mockA.baseUrl, apiKey: 'key-A' }, { ownerToken: ownerA });
    const regB = await registerSessionCodexProxyRoute('sess_b', { baseUrl: mockB.baseUrl, apiKey: 'key-B' }, { ownerToken: ownerB });

    // Seed colliding `resp_shared_id` chain on both sessions concurrently.
    await Promise.all([
      fetch(`${regA.proxyBaseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stream: false,
          tools: [{ type: 'tool_search', execution: 'client' }],
          input: [{ type: 'tool_search_output', call_id: 'c0', tools: [{ type: 'function', name: 'tool_only_in_a', parameters: { type: 'object', properties: {} } }] }],
        }),
      }),
      fetch(`${regB.proxyBaseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stream: false,
          tools: [{ type: 'tool_search', execution: 'client' }],
          input: [{ type: 'tool_search_output', call_id: 'c0', tools: [{ type: 'function', name: 'tool_only_in_b', parameters: { type: 'object', properties: {} } }] }],
        }),
      }),
    ]);

    // Follow-up using identical previous_response_id 'resp_shared_id' must stay isolated per route, then close A.
    unregisterSessionCodexProxyRoute('sess_a', ownerA);
    expect((await fetch(`${regA.proxyBaseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);

    const bFollow = await fetch(`${regB.proxyBaseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: false, previous_response_id: 'resp_shared_id', tools: [], input: [] }),
    });
    expect(bFollow.status).toBe(200);
    expect(hitsA).toHaveLength(1);
    expect(hitsA[0].auth).toBe('Bearer key-A');
    expect(hitsB[1].auth).toBe('Bearer key-B');
    expect(hitsB[1].tools).toContain('tool_only_in_b');
    expect(hitsB[1].tools).not.toContain('tool_only_in_a');

    // Concurrent registrations for the same session must leave only the latest route active, and stale owner cannot unregister it.
    const [r1, r2] = await Promise.all([
      registerSessionCodexProxyRoute('sess_race', { baseUrl: mockA.baseUrl, apiKey: 'k1' }, { ownerToken: 'instR:ep1' }),
      registerSessionCodexProxyRoute('sess_race', { baseUrl: mockB.baseUrl, apiKey: 'k2' }, { ownerToken: 'instR:ep2' }),
    ]);
    expect(r1.routeId).not.toBe(r2.routeId);
    expect((await fetch(`${r1.proxyBaseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${r2.proxyBaseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);

    // Stale owner unregister must NOT clobber ep2's route.
    unregisterSessionCodexProxyRoute('sess_race', 'instR:ep1');
    expect((await fetch(`${r2.proxyBaseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect(getCodexResponsesProxyRouteCount()).toBe(2); // sess_b + sess_race
  });

  it('persists process route port+token without credentials for surviving sessions across proxy restart and prunes stopped sessions', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'codex-proxy-persist-'));
    tempDirs.push(tempHome);
    vi.stubEnv('IMCODES_HOME', tempHome);

    let seenCount = 0;
    const { baseUrl } = await startMockUpstream((_req, res) => {
      seenCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `resp_${seenCount}`, output: [] }));
    });

    const ownerAlive = buildSessionProxyOwnerToken({ sessionInstanceId: 'alive-inst', runtimeEpoch: 'alive-ep' })!;
    const ownerStopped = buildSessionProxyOwnerToken({ sessionInstanceId: 'dead-inst', runtimeEpoch: 'dead-ep' })!;
    const regAlive = await registerSessionCodexProxyRoute(
      'deck_proj_brain',
      { baseUrl, apiKey: 'never-persisted-secret', httpHeaders: { 'X-Auth-Token': 'never-persisted-header' } },
      { ownerToken: ownerAlive, persistForProcessRestart: true, ccPreset: 'my-byok', requestedModel: 'qwen4' },
    );
    const regStopped = await registerSessionCodexProxyRoute(
      'deck_sub_stopped',
      { baseUrl, apiKey: 'stopped-secret' },
      { ownerToken: ownerStopped, persistForProcessRestart: true, ccPreset: 'my-byok' },
    );

    const savedJson = readFileSync(join(tempHome, 'codex-proxy-routes.json'), 'utf8');
    expect(savedJson).not.toContain('never-persisted-secret');
    expect(savedJson).not.toContain('never-persisted-header');
    expect(savedJson).not.toContain('stopped-secret');

    // Simulate explicit stop on regStopped before restart, then shut down proxy cleanly (as daemon restart does).
    unregisterSessionCodexProxyRoute('deck_sub_stopped', ownerStopped);
    await shutdownCodexResponsesProxy();
    expect(getCodexResponsesProxyPort()).toBeNull();

    // Daemon startup reconciliation + recovery restores ONLY the surviving session on the same port & URL!
    reconcilePersistedCodexProxyRoutes(new Map([['deck_proj_brain', ownerAlive]]));
    const restored = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_proj_brain',
      upstream: { baseUrl, apiKey: 'freshly-resolved-secret' },
      expectedOwnerToken: ownerAlive,
    });
    expect(restored?.proxyBaseUrl).toBe(regAlive.proxyBaseUrl);

    const aliveRes = await fetch(`${regAlive.proxyBaseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tools: [], input: [] }),
    });
    expect(aliveRes.status).toBe(200);

    // Closed session must stay 404 after restart.
    const port = getCodexResponsesProxyPort()!;
    const deadUrl = regStopped.proxyBaseUrl.replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`);
    expect((await fetch(`${deadUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);
  });

  it('refuses port mismatch during restart recovery, preserves recovery metadata for retry after blocker closes, and handles new sessions on ephemeral ports', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'codex-proxy-busy-port-'));
    tempDirs.push(tempHome);
    vi.stubEnv('IMCODES_HOME', tempHome);

    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'busy_retry_ok', output: [] }));
    });

    const owner = buildSessionProxyOwnerToken({ sessionInstanceId: 'inst-busy', runtimeEpoch: 'ep-busy' })!;
    const reg = await registerSessionCodexProxyRoute(
      'deck_busy_port_session',
      { baseUrl: upstream.baseUrl, apiKey: 'k-busy', allowClientAuthPassthrough: false },
      { ownerToken: owner, persistForProcessRestart: true, ccPreset: 'preset-busy' },
    );
    const originalPort = getCodexResponsesProxyPort()!;
    expect(reg.proxyBaseUrl).toBe(`http://127.0.0.1:${originalPort}/r/${reg.routeId}`);

    await shutdownCodexResponsesProxy();

    // Occupy originalPort with an unrelated listener to simulate transient port conflict.
    const blocker = createServer((_req, res) => {
      res.writeHead(503).end('busy');
    });
    servers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(originalPort, '127.0.0.1', resolve));

    // Restore MUST NOT report success with a different ephemeral port or clobber persisted port metadata.
    const blockedRestore = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_busy_port_session',
      upstream: { baseUrl: upstream.baseUrl, apiKey: 'k-busy', allowClientAuthPassthrough: false },
      expectedOwnerToken: owner,
    });
    expect(blockedRestore).toBeNull();
    expect(getPersistedSessionCodexProxyMeta('deck_busy_port_session')?.port).toBe(originalPort);

    // Even if a brand-new session starts on an ephemeral port while originalPort is busy,
    // retrying restore once blocker closes MUST recover exact originalPort & routeId without breaking the new session.
    const newReg = await registerSessionCodexProxyRoute(
      'deck_new_ephemeral_session',
      { baseUrl: upstream.baseUrl, apiKey: 'k-new', allowClientAuthPassthrough: false },
      { ownerToken: 'new:ep', persistForProcessRestart: true, ccPreset: 'preset-new' },
    );
    expect(getCodexResponsesProxyPort()).not.toBe(originalPort);
    expect(getPersistedSessionCodexProxyMeta('deck_busy_port_session')?.port).toBe(originalPort);

    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    const retriedRestore = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_busy_port_session',
      upstream: { baseUrl: upstream.baseUrl, apiKey: 'k-busy', allowClientAuthPassthrough: false },
      expectedOwnerToken: owner,
    });
    expect(retriedRestore?.proxyBaseUrl).toBe(reg.proxyBaseUrl);
    expect((await fetch(`${reg.proxyBaseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect((await fetch(`${newReg.proxyBaseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);

    expect(supportsSurvivingProcessProxy({ useRustPty: false, backend: 'tmux' })).toBe(true);
    expect(supportsSurvivingProcessProxy({ useRustPty: false, backend: 'wezterm' })).toBe(true);
    expect(supportsSurvivingProcessProxy({ useRustPty: false, backend: 'conpty' })).toBe(false);
    expect(supportsSurvivingProcessProxy({ useRustPty: false, backend: 'none' })).toBe(false);
    expect(supportsSurvivingProcessProxy({ useRustPty: true, backend: 'tmux' })).toBe(false);
  });

  it('enforces preset auth precedence (explicit header > apiKey > strip stale client auth), refuses cross-target restore, and preserves native client passthrough', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'codex-proxy-auth-'));
    tempDirs.push(tempHome);
    vi.stubEnv('IMCODES_HOME', tempHome);

    const seenAuthHeaders: Array<string | undefined> = [];
    const seenHostBHits: string[] = [];
    const hostA = await startMockUpstream((req, res) => {
      seenAuthHeaders.push(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'host_a_ok', output: [] }));
    });
    const hostB = await startMockUpstream((req, res) => {
      seenHostBHits.push(String(req.headers.authorization ?? 'none'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'host_b_ok', output: [] }));
    });

    // Direct header precedence check
    expect(
      buildUpstreamHeaders(
        { authorization: 'Bearer stale-process-key' },
        { baseUrl: hostA.baseUrl, apiKey: 'new-preset-key', allowClientAuthPassthrough: false },
        false,
      ).authorization,
    ).toBe('Bearer new-preset-key');
    expect(
      buildUpstreamHeaders(
        { authorization: 'Bearer stale-process-key' },
        {
          baseUrl: hostA.baseUrl,
          apiKey: 'preset-key',
          httpHeaders: { Authorization: 'CustomHeader explicit-header-auth' },
          allowClientAuthPassthrough: false,
        },
        false,
      ).Authorization,
    ).toBe('CustomHeader explicit-header-auth');
    expect(
      buildUpstreamHeaders(
        { authorization: 'Bearer stale-process-key' },
        { baseUrl: hostA.baseUrl, allowClientAuthPassthrough: false },
        false,
      ),
    ).not.toHaveProperty('authorization');
    expect(
      buildUpstreamHeaders(
        { authorization: 'Bearer native-oauth-key' },
        { baseUrl: hostA.baseUrl, allowClientAuthPassthrough: true },
        false,
      ).authorization,
    ).toBe('Bearer native-oauth-key');

    // End-to-end HTTP checks:
    // 1) Same endpoint, key rotated on restart while surviving process sends stale Bearer header -> forwards new key
    const owner = 'inst-auth:ep-1';
    const regSameEndpoint = await registerSessionCodexProxyRoute(
      'deck_auth_rotate',
      { baseUrl: hostA.baseUrl, apiKey: 'old-key', allowClientAuthPassthrough: false },
      { ownerToken: owner, persistForProcessRestart: true, ccPreset: 'preset-a' },
    );
    await shutdownCodexResponsesProxy();
    const restoredSame = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_auth_rotate',
      upstream: { baseUrl: hostA.baseUrl, apiKey: 'rotated-new-key', allowClientAuthPassthrough: false },
      expectedOwnerToken: owner,
    });
    expect(restoredSame?.proxyBaseUrl).toBe(regSameEndpoint.proxyBaseUrl);
    await fetch(`${regSameEndpoint.proxyBaseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer old-key', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(seenAuthHeaders.at(-1)).toBe('Bearer rotated-new-key');

    // 2) Same endpoint, preset removed key (allowClientAuthPassthrough: false) -> strips stale client Authorization
    const regNoKey = await registerCodexResponsesProxyRoute({
      baseUrl: hostA.baseUrl,
      allowClientAuthPassthrough: false,
    });
    await fetch(`${regNoKey.proxyBaseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer old-key', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(seenAuthHeaders.at(-1)).toBeUndefined();

    // 3) Endpoint changed across restart -> cross-target recovery rejected (404, hostB untouched)
    const regCross = await registerSessionCodexProxyRoute(
      'deck_auth_cross_target',
      { baseUrl: hostA.baseUrl, apiKey: 'secret-a', allowClientAuthPassthrough: false },
      { ownerToken: owner, persistForProcessRestart: true, ccPreset: 'preset-a' },
    );
    await shutdownCodexResponsesProxy();
    const rejectedCross = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_auth_cross_target',
      upstream: { baseUrl: hostB.baseUrl, allowClientAuthPassthrough: false },
      expectedOwnerToken: owner,
    });
    expect(rejectedCross).toBeNull();
    expect(getPersistedSessionCodexProxyMeta('deck_auth_cross_target')).toBeUndefined();
    expect(seenHostBHits).toHaveLength(0);
    // Start a fresh proxy listener to confirm regCross URL is gone if port is bound again.
    const freshAfter = await registerCodexResponsesProxyRoute({ baseUrl: hostB.baseUrl });
    const crossPort = new URL(freshAfter.proxyBaseUrl).port;
    const crossProbeUrl = regCross.proxyBaseUrl.replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${crossPort}`);
    expect((await fetch(`${crossProbeUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);

    // 4) Native client auth passthrough forwards Authorization intact
    const regNative = await registerCodexResponsesProxyRoute({
      baseUrl: hostA.baseUrl,
      allowClientAuthPassthrough: true,
    });
    await fetch(`${regNative.proxyBaseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer native-oauth-tok', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(seenAuthHeaders.at(-1)).toBe('Bearer native-oauth-tok');
  });

  it('prevents shutdown vs cold-start registration races from reviving listeners/routes, releases concurrency trackers, and restarts cleanly', async () => {
    const { baseUrl } = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'lifecycle_ok', output: [] }));
    });

    // Cold-start race: kick off registration then immediately shut down without awaiting registration first.
    const pendingSessionReg = registerSessionCodexProxyRoute('deck_race_cold', { baseUrl });
    const pendingPlainReg = registerCodexResponsesProxyRoute({ baseUrl });
    await shutdownCodexResponsesProxy({ clearPersisted: true });

    const [sRes, pRes] = await Promise.allSettled([pendingSessionReg, pendingPlainReg]);
    expect(sRes.status).toBe('rejected');
    expect(pRes.status).toBe('rejected');
    expect(getCodexResponsesProxyPort()).toBeNull();
    expect(getCodexResponsesProxyRouteCount()).toBe(0);
    expect(getCodexResponsesProxyConcurrencyTrackerCount()).toBe(0);

    // Explicitly registering AFTER shutdown must start a fresh listener and clean up tracker entries on unregister.
    const fresh = await registerSessionCodexProxyRoute('deck_after_shutdown', { baseUrl });
    expect(getCodexResponsesProxyPort()).toBeGreaterThan(0);
    expect(getCodexResponsesProxyRouteCount()).toBe(1);
    expect((await fetch(`${fresh.proxyBaseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);

    unregisterSessionCodexProxyRoute('deck_after_shutdown');
    unregisterSessionCodexProxyRoute('non_codex_idle_session');
    expect(getCodexResponsesProxyRouteCount()).toBe(0);
    expect(getCodexResponsesProxyConcurrencyTrackerCount()).toBe(0);
  });

  it('keeps persisted metadata across same-process key rotation on repeated restore and synchronously revokes memory+disk on target change or reconciliation mismatch', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'codex-proxy-repeat-restore-'));
    tempDirs.push(tempHome);
    vi.stubEnv('IMCODES_HOME', tempHome);

    const hitsA: Array<string | undefined> = [];
    const hitsB: Array<string | undefined> = [];
    const hostA = await startMockUpstream((req, res) => {
      hitsA.push(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'host_a', output: [] }));
    });
    const hostB = await startMockUpstream((req, res) => {
      hitsB.push(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'host_b', output: [] }));
    });

    const owner1 = 'inst1:ep1';
    const owner2 = 'inst2:ep2';
    const reg1 = await registerSessionCodexProxyRoute(
      'deck_repeat_s1',
      { baseUrl: hostA.baseUrl, apiKey: 'key-v1', allowClientAuthPassthrough: false },
      { ownerToken: owner1, persistForProcessRestart: true, ccPreset: 'preset-a' },
    );
    const reg2 = await registerSessionCodexProxyRoute(
      'deck_repeat_s2',
      { baseUrl: hostA.baseUrl, apiKey: 'key-s2-v1', allowClientAuthPassthrough: false },
      { ownerToken: owner2, persistForProcessRestart: true, ccPreset: 'preset-a' },
    );
    const origPort = getCodexResponsesProxyPort()!;

    // Shutdown #1 and cold restore both sessions.
    await shutdownCodexResponsesProxy();
    expect(
      (await restorePersistedSessionCodexProxyRoute({
        sessionName: 'deck_repeat_s1',
        upstream: { baseUrl: hostA.baseUrl, apiKey: 'key-v1', allowClientAuthPassthrough: false },
        expectedOwnerToken: owner1,
      }))?.proxyBaseUrl,
    ).toBe(reg1.proxyBaseUrl);
    expect(
      (await restorePersistedSessionCodexProxyRoute({
        sessionName: 'deck_repeat_s2',
        upstream: { baseUrl: hostA.baseUrl, apiKey: 'key-s2-v1', allowClientAuthPassthrough: false },
        expectedOwnerToken: owner2,
      }))?.proxyBaseUrl,
    ).toBe(reg2.proxyBaseUrl);
    expect(getCodexResponsesProxyRouteCount()).toBe(2);

    // 1) In-place repeated restore on s1 with rotated apiKey (NO shutdown in between):
    // must keep persisted metadata intact AND forward rotated key, AND still survive Shutdown #2!
    const refreshed1 = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_repeat_s1',
      upstream: { baseUrl: hostA.baseUrl, apiKey: 'key-v2-rotated', allowClientAuthPassthrough: false },
      expectedOwnerToken: owner1,
    });
    expect(refreshed1?.proxyBaseUrl).toBe(reg1.proxyBaseUrl);
    expect(getPersistedSessionCodexProxyMeta('deck_repeat_s1')).toMatchObject({
      routeId: reg1.routeId,
      port: origPort,
      ownerToken: owner1,
    });
    expect((await fetch(`${reg1.proxyBaseUrl}/responses`, { method: 'POST', headers: { authorization: 'Bearer key-v1', connection: 'close' }, body: '{}' })).status).toBe(200);
    expect(hitsA.at(-1)).toBe('Bearer key-v2-rotated');

    // 2) In-place repeated restore on s2 with changed baseUrl (NO shutdown in between):
    // must return null AND immediately revoke BOTH memory (404) and persisted disk entry so neither host receives forwarded requests!
    const hitsABeforeTargetReject = hitsA.length;
    const hitsBBeforeTargetReject = hitsB.length;
    const rejected2 = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_repeat_s2',
      upstream: { baseUrl: hostB.baseUrl, allowClientAuthPassthrough: false },
      expectedOwnerToken: owner2,
    });
    expect(rejected2).toBeNull();
    expect(getPersistedSessionCodexProxyMeta('deck_repeat_s2')).toBeUndefined();
    expect(getCodexResponsesProxyRouteCount()).toBe(1);
    expect((await fetch(`${reg2.proxyBaseUrl}/responses`, { method: 'POST', headers: { authorization: 'Bearer key-s2-v1', connection: 'close' }, body: '{}' })).status).toBe(404);
    expect(hitsA.length).toBe(hitsABeforeTargetReject);
    expect(hitsB.length).toBe(hitsBBeforeTargetReject);

    // Shutdown #2 and cold restore s1 again -> s1 MUST still recover because its persisted metadata was preserved!
    await shutdownCodexResponsesProxy();
    const restoredAfterShutdown2 = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_repeat_s1',
      upstream: { baseUrl: hostA.baseUrl, apiKey: 'key-v2-rotated', allowClientAuthPassthrough: false },
      expectedOwnerToken: owner1,
    });
    expect(restoredAfterShutdown2?.proxyBaseUrl).toBe(reg1.proxyBaseUrl);
    expect((await fetch(`${reg1.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
    expect(hitsA.at(-1)).toBe('Bearer key-v2-rotated');

    // 3) Reconciliation mismatch revokes stale in-memory route synchronously without clobbering newer owner.
    reconcilePersistedCodexProxyRoutes(new Map([['deck_repeat_s1', 'inst1:newer-owner']]));
    expect(getPersistedSessionCodexProxyMeta('deck_repeat_s1')).toBeUndefined();
    expect(getCodexResponsesProxyRouteCount()).toBe(0);
    expect((await fetch(`${reg1.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(404);
  });

  it('rejects stale restore, stale expectedRouteId, and stale pre-enumeration reconcile calls (A -> B -> late A) without revoking same-named owner B', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'codex-proxy-stale-restore-'));
    tempDirs.push(tempHome);
    vi.stubEnv('IMCODES_HOME', tempHome);

    const hostA = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ok_a', output: [] }));
    });
    const hostB = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ok_b', output: [] }));
    });

    const ownerA = buildSessionProxyOwnerToken({ sessionInstanceId: 'inst-stale', runtimeEpoch: 'ep-A' })!;
    const ownerB = buildSessionProxyOwnerToken({ sessionInstanceId: 'inst-stale', runtimeEpoch: 'ep-B' })!;
    const ownerDead = buildSessionProxyOwnerToken({ sessionInstanceId: 'inst-dead', runtimeEpoch: 'ep-dead' })!;
    const ownerNew = buildSessionProxyOwnerToken({ sessionInstanceId: 'inst-new', runtimeEpoch: 'ep-new' })!;

    const regA = await registerSessionCodexProxyRoute(
      'deck_same_name_race',
      { baseUrl: hostA.baseUrl, apiKey: 'key-A', allowClientAuthPassthrough: false },
      { ownerToken: ownerA, persistForProcessRestart: true, ccPreset: 'preset-a' },
    );
    const regDead = await registerSessionCodexProxyRoute(
      'deck_dead_before_enum',
      { baseUrl: hostA.baseUrl, apiKey: 'key-dead', allowClientAuthPassthrough: false },
      { ownerToken: ownerDead, persistForProcessRestart: true, ccPreset: 'preset-a' },
    );

    // Capture persisted candidate snapshot before enumeration, while A & dead exist.
    const preEnumSnapshot = capturePersistedCodexProxySnapshot();
    expect(preEnumSnapshot.get('deck_same_name_race')?.routeId).toBe(regA.routeId);
    expect(preEnumSnapshot.get('deck_dead_before_enum')?.routeId).toBe(regDead.routeId);

    // Rotate same-named session from ownerA to ownerB (and start a brand-new session after snapshot).
    const regB = await registerSessionCodexProxyRoute(
      'deck_same_name_race',
      { baseUrl: hostB.baseUrl, apiKey: 'key-B', allowClientAuthPassthrough: false },
      { ownerToken: ownerB, persistForProcessRestart: true, ccPreset: 'preset-b' },
    );
    const regNew = await registerSessionCodexProxyRoute(
      'deck_created_after_enum',
      { baseUrl: hostB.baseUrl, apiKey: 'key-new', allowClientAuthPassthrough: false },
      { ownerToken: ownerNew, persistForProcessRestart: true, ccPreset: 'preset-b' },
    );
    expect(regB.routeId).not.toBe(regA.routeId);

    // 1) Late restore with stale ownerA (both with and without expectedRouteId) and stale routeId must return null and NEVER revoke B.
    expect(await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_same_name_race',
      upstream: { baseUrl: hostA.baseUrl, apiKey: 'key-A' },
      expectedOwnerToken: ownerA,
    })).toBeNull();
    expect(await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_same_name_race',
      upstream: { baseUrl: hostA.baseUrl, apiKey: 'key-A' },
      expectedOwnerToken: ownerA,
      expectedRouteId: regA.routeId,
    })).toBeNull();
    expect(await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_same_name_race',
      upstream: { baseUrl: hostB.baseUrl, apiKey: 'key-B' },
      expectedOwnerToken: ownerB,
      expectedRouteId: regA.routeId,
    })).toBeNull();

    // 2) Guarded unregister with undefined ownerToken or stale ownerToken/routeId must NEVER revoke B.
    unregisterSessionCodexProxyRoute('deck_same_name_race', { expectedOwnerToken: undefined, requireExactOwnerMatch: true });
    unregisterSessionCodexProxyRoute('deck_same_name_race', { expectedOwnerToken: ownerA, expectedRouteId: regA.routeId, requireExactOwnerMatch: true });

    // 3) Late reconcile using the pre-enumeration snapshot must prune only unchanged stale deck_dead_before_enum,
    // leaving both rotated B and newly created deck_created_after_enum intact in memory and on disk!
    reconcilePersistedCodexProxyRoutes(new Map([['deck_same_name_race', ownerA]]), {
      candidateRoutes: preEnumSnapshot,
    });
    expect(getPersistedSessionCodexProxyMeta('deck_dead_before_enum')).toBeUndefined();
    expect(getPersistedSessionCodexProxyMeta('deck_same_name_race')).toMatchObject({
      routeId: regB.routeId,
      ownerToken: ownerB,
    });
    expect(getPersistedSessionCodexProxyMeta('deck_created_after_enum')).toMatchObject({
      routeId: regNew.routeId,
      ownerToken: ownerNew,
    });
    expect(getCodexResponsesProxyRouteCount()).toBe(2);
    expect((await fetch(`${regB.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
    expect((await fetch(`${regNew.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
    expect((await fetch(`${regA.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(404);
    expect((await fetch(`${regDead.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(404);

    // 4) After another proxy shutdown, B's persisted metadata can still be restored to its original URL!
    await shutdownCodexResponsesProxy();
    const restoredB = await restorePersistedSessionCodexProxyRoute({
      sessionName: 'deck_same_name_race',
      upstream: { baseUrl: hostB.baseUrl, apiKey: 'key-B', allowClientAuthPassthrough: false },
      expectedOwnerToken: ownerB,
      expectedRouteId: regB.routeId,
    });
    expect(restoredB?.proxyBaseUrl).toBe(regB.proxyBaseUrl);
    expect((await fetch(`${regB.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
  });

  it('protects in-flight launch leases from capturePersistedCodexProxySnapshot, reconcilePersistedCodexProxyRoutes, and stale restore', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'codex-proxy-launch-lease-'));
    tempDirs.push(tempHome);
    vi.stubEnv('IMCODES_HOME', tempHome);

    const host = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'lease_ok', output: [] }));
    });

    const ownerA = 'inst-lease:ep-A';
    const ownerB = 'inst-lease:ep-B';
    await registerSessionCodexProxyRoute(
      'deck_lease_session',
      { baseUrl: host.baseUrl, apiKey: 'kA' },
      { ownerToken: ownerA, persistForProcessRestart: true, ccPreset: 'preset-a' },
    );

    const releaseLaunch = beginSessionCodexProxyLaunch('deck_lease_session', ownerB);
    try {
      const regB = await registerSessionCodexProxyRoute(
        'deck_lease_session',
        { baseUrl: host.baseUrl, apiKey: 'kB' },
        { ownerToken: ownerB, persistForProcessRestart: true, ccPreset: 'preset-b' },
      );

      // Snapshot excludes active launches, direct reconcile skips active launches, and stale A restore returns null.
      expect(capturePersistedCodexProxySnapshot().has('deck_lease_session')).toBe(false);
      reconcilePersistedCodexProxyRoutes(new Map());
      expect(await restorePersistedSessionCodexProxyRoute({
        sessionName: 'deck_lease_session',
        upstream: { baseUrl: host.baseUrl, apiKey: 'kA' },
        expectedOwnerToken: ownerA,
      })).toBeNull();

      expect(getCodexResponsesProxyRouteCount()).toBe(1);
      expect(getPersistedSessionCodexProxyMeta('deck_lease_session')?.routeId).toBe(regB.routeId);
      expect((await fetch(`${regB.proxyBaseUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
    } finally {
      releaseLaunch();
    }
    expect(getCodexResponsesProxyConcurrencyTrackerCount()).toBe(0);
  });
});
