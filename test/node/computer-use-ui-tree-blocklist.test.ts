import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH,
} from '../../shared/computer-use.js';
import {
  UI_TREE_BLOCKLIST_CACHE_TTL_MS,
  createUiTreeBlocklistResolver,
} from '../../src/daemon/machine-mcp-deps.js';
import {
  buildWindowsForegroundProbeScriptForTest,
  openComputerUseCallArgs,
  runComputerUseTool,
  setForegroundAppProbeForTest,
  setOcuMcpCallHookForTest,
  setOcuMcpClientCallHookForTest,
} from '../../src/node/computer-use-runner.js';
import { registerMemoryMcpTools } from '../../src/daemon/memory-mcp-tools.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

describe('daemon UI-tree blocklist resolver & runner interception', () => {
  beforeEach(() => {
    setOcuMcpCallHookForTest(null);
    setOcuMcpClientCallHookForTest(null);
    setForegroundAppProbeForTest(null);
  });

  afterEach(() => {
    setOcuMcpCallHookForTest(null);
    setOcuMcpClientCallHookForTest(null);
    setForegroundAppProbeForTest(null);
  });

  it('caches fetched blocklist with TTL, preserves empty list, and falls back to WeChat when offline', async () => {
    let clock = 1_000;
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ apps: ['Telegram'] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ apps: [] }), { status: 200 }))
      .mockRejectedValueOnce(new Error('network_down'));

    const resolver = createUiTreeBlocklistResolver(
      async () => ({ serverUrl: 'https://example.test', serverId: 'srv-1', token: 'tok-1' }),
      fetchMock,
      () => clock,
    );

    // First call hits API with both Authorization and X-Server-Id headers
    expect(await resolver()).toEqual(['Telegram']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`https://example.test${COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH}`);
    const reqHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(reqHeaders.get('authorization')).toBe('Bearer tok-1');
    expect(reqHeaders.get('x-server-id')).toBe('srv-1');

    // Within TTL uses cache
    clock += UI_TREE_BLOCKLIST_CACHE_TTL_MS - 1;
    expect(await resolver()).toEqual(['Telegram']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After TTL refreshes and preserves explicit empty list
    clock += 1;
    expect(await resolver()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Offline failure after TTL falls back safely to ['WeChat']
    clock += UI_TREE_BLOCKLIST_CACHE_TTL_MS;
    expect(await resolver()).toEqual(['WeChat']);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Unbound daemon falls back to ['WeChat']
    const unbound = createUiTreeBlocklistResolver(async () => null, fetchMock, () => clock);
    expect(await unbound()).toEqual(['WeChat']);
  });

  it('blocks explicit and foreground-probed UI-tree calls without invoking open-computer-use', async () => {
    const ocuCalls: string[] = [];
    setOcuMcpCallHookForTest(async (tool) => {
      ocuCalls.push(tool);
      return { content: [{ type: 'text', text: 'App: Safari' }] };
    });

    // Explicit WeChat alias hit
    const explicitRes = await runComputerUseTool({
      correlationId: 'test-explicit-1',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Weixin.exe' },
    });
    expect(explicitRes.ok).toBe(false);
    expect(explicitRes.error).toBe('ui_tree_app_blocked:WeChat');
    expect(ocuCalls).toHaveLength(0);

    // Foreground probe hit when app is omitted
    setForegroundAppProbeForTest(() => ['微信', 'com.tencent.xinwechat']);
    const fgRes = await runComputerUseTool({
      correlationId: 'test-fg-1',
      tool: 'get_app_state',
      arguments: {},
    });
    expect(fgRes.ok).toBe(false);
    expect(fgRes.error).toBe('ui_tree_app_blocked:WeChat');
    expect(ocuCalls).toHaveLength(0);

    // Explicit empty blocklist allows WeChat
    const allowedRes = await runComputerUseTool({
      correlationId: 'test-empty-allow',
      tool: 'get_app_state',
      arguments: { app: 'WeChat' },
      uiTreeBlocklist: [],
    });
    expect(allowedRes.ok).toBe(true);
    expect(ocuCalls).toEqual(['get_app_state']);

    // Non-UI-tree tools are unaffected even when foreground is WeChat
    ocuCalls.length = 0;
    const listRes = await runComputerUseTool({
      correlationId: 'test-list-apps',
      tool: 'list_apps',
      arguments: {},
    });
    expect(listRes.ok).toBe(true);
    expect(ocuCalls).toEqual(['list_apps']);
  });

  it('skips post-action returnStateAfter and action_batch state/refresh calls for blocked apps', async () => {
    const ocuCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    setOcuMcpCallHookForTest(async (tool, args) => {
      ocuCalls.push({ tool, args });
      if (tool === 'click') {
        return { isError: true, content: [{ type: 'text', text: 'No app state is available' }] };
      }
      if (tool === 'press_key') {
        return { content: [{ type: 'text', text: 'ok' }] };
      }
      return { content: [{ type: 'text', text: 'App: WeChat' }] };
    });

    // Standalone action with returnStateAfter keeps action result and skips get_app_state
    const actionRes = await runComputerUseTool({
      correlationId: 'test-action-return-state',
      tool: 'press_key',
      arguments: { app: 'WeChat.exe', key: 'Return', returnStateAfter: 'app_state' },
    });
    expect(actionRes.ok).toBe(true);
    expect(actionRes.content.some((item) => item.type === 'text' && item.text?.includes('ui_tree_app_blocked:WeChat'))).toBe(true);
    expect(ocuCalls.map((c) => c.tool)).toEqual(['press_key']);

    // action_batch skips isNoAppStateError refresh and trailing get_app_state
    ocuCalls.length = 0;
    const batchRes = await runComputerUseTool({
      correlationId: 'test-batch-blocked-refresh',
      tool: 'action_batch',
      arguments: {
        app: 'com.tencent.xinwechat',
        steps: [{ tool: 'click', arguments: { x: 10, y: 10 } }],
        returnStateAfter: 'snapshot',
      },
    });
    expect(batchRes.ok).toBe(false);
    expect(batchRes.error).toContain('ui_tree_app_blocked:WeChat');
    expect(ocuCalls.some((c) => c.tool === 'get_app_state')).toBe(false);

    // action_batch direct call with blocked get_app_state step returns ui_tree_app_blocked
    ocuCalls.length = 0;
    const batchBlockedStep = await runComputerUseTool({
      correlationId: 'test-batch-blocked-step',
      tool: 'action_batch',
      arguments: {
        steps: [{ tool: 'get_app_state', arguments: { app: 'Weixin.exe' } }],
      },
    });
    expect(batchBlockedStep.ok).toBe(false);
    expect(batchBlockedStep.error).toBe('ui_tree_app_blocked:WeChat');
    expect(ocuCalls).toHaveLength(0);
  });

  it('guards real MCP no_app_state auto-refresh and CLI preload args, and emits valid PowerShell quoting', async () => {
    const clientCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    setOcuMcpClientCallHookForTest(async (tool, args) => {
      clientCalls.push({ tool, args });
      if (tool === 'press_key') {
        return { isError: true, content: [{ type: 'text', text: 'No app state is available' }] };
      }
      return { content: [{ type: 'text', text: 'App: Safari' }] };
    });

    // Blocked app: no get_app_state refresh called, original error kept with block hint
    const blockedRetry = await runComputerUseTool({
      correlationId: 'test-mcp-retry-blocked',
      tool: 'press_key',
      arguments: { app: 'WeChat.exe', key: 'Return' },
    });
    expect(blockedRetry.ok).toBe(false);
    expect(clientCalls.map((c) => c.tool)).toEqual(['press_key']);
    expect(blockedRetry.content.some((c) => c.type === 'text' && c.text?.includes('ui_tree_app_blocked:WeChat'))).toBe(true);

    // Unblocked app: normal get_app_state refresh + retry still runs
    clientCalls.length = 0;
    await runComputerUseTool({
      correlationId: 'test-mcp-retry-unblocked',
      tool: 'press_key',
      arguments: { app: 'Safari', key: 'Return' },
    });
    expect(clientCalls.map((c) => c.tool)).toEqual(['press_key', 'get_app_state', 'press_key']);

    // CLI fallback skips get_app_state preload when skipAppStatePreload is true
    const skippedArgs = openComputerUseCallArgs(
      'press_key',
      JSON.stringify({ app: 'WeChat.exe', key: 'Return' }),
      { skipAppStatePreload: true },
    );
    expect(skippedArgs[0]).toBe('call');
    expect(skippedArgs[1]).toBe('press_key');
    expect(skippedArgs).not.toContain('--calls');

    const defaultArgs = openComputerUseCallArgs(
      'press_key',
      JSON.stringify({ app: 'Safari', key: 'Return' }),
    );
    expect(defaultArgs[1]).toBe('--calls');
    expect(defaultArgs[2]).toContain('get_app_state');

    // PowerShell Win32 fallback script uses single quotes around DllImport (no backslash escaping)
    const ps = buildWindowsForegroundProbeScriptForTest();
    expect(ps).toContain(`$sig = '[DllImport("user32.dll")]`);
    expect(ps).not.toContain('\\"');
  });

  it('blocks get_app_state title fallback and trailing state read when foreground switches to WeChat mid-batch', async () => {
    const prevExe = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = '/fake/open-computer-use';
    try {
      let listCalls = 0;
      const ocuCalls: string[] = [];
      setOcuMcpCallHookForTest(async (tool) => {
        ocuCalls.push(tool);
        if (tool === 'list_apps') {
          listCalls += 1;
          return listCalls === 1
            ? { content: [{ type: 'text', text: 'Safari \u2014 com.apple.Safari [frontmost, running]' }] }
            : { content: [{ type: 'text', text: 'WeChat \u2014 com.tencent.xinwechat [frontmost, running]' }] };
        }
        if (tool === 'get_app_state') {
          return { content: [{ type: 'text', text: 'App=com.apple.Safari (pid 10)\nWindow: "Home", App: Safari.' }] };
        }
        return { content: [{ type: 'text', text: 'ok' }] };
      });

      const res = await runComputerUseTool({
        correlationId: 'test-batch-fg-switch',
        tool: 'action_batch',
        arguments: {
          stopOnWindowChange: true,
          returnStateAfter: 'app_state',
          steps: [
            { tool: 'click', arguments: { x: 10, y: 10 } },
            { tool: 'click', arguments: { x: 20, y: 20 } },
          ],
        },
      });
      expect(res.ok).toBe(false);
      // Title fallback for WeChat was skipped, so guard fails closed without reading WeChat's UI tree
      expect(res.error).toContain('foreground_identity_unavailable:missing_window_title');
      // Only step 0 (Safari) may call get_app_state; step 1 title fallback and trailing state read (WeChat) must not
      expect(ocuCalls.filter((t) => t === 'get_app_state')).toHaveLength(1);
      expect(res.content.some((c) => c.type === 'text' && c.text?.includes('ui_tree_app_blocked:WeChat'))).toBe(true);
    } finally {
      if (prevExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevExe;
    }
  });

  it('checks the foreground identity after acquiring the desktop lock when app is omitted', async () => {
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => { markLocked = resolve; });

    let currentFg = ['Safari'];
    setForegroundAppProbeForTest(() => currentFg);

    const ocuCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    setOcuMcpCallHookForTest(async (tool, args) => {
      ocuCalls.push({ tool, args });
      if (tool === 'press_key') {
        markLocked();
        await lockGate;
        return { content: [{ type: 'text', text: 'ok' }] };
      }
      return { content: [{ type: 'text', text: 'App: Safari' }] };
    });

    // Hold desktop lock while foreground is Safari
    const holder = runComputerUseTool({
      correlationId: 'test-lock-holder',
      tool: 'press_key',
      arguments: { app: 'Safari', key: 'Return' },
    });
    await locked;

    // Queue unbound get_app_state while foreground is still Safari
    const queuedRead = runComputerUseTool({
      correlationId: 'test-lock-queued-read',
      tool: 'get_app_state',
      arguments: {},
    });

    // Switch foreground to WeChat before lock is released
    currentFg = ['WeChat'];
    releaseLock();

    const [, readRes] = await Promise.all([holder, queuedRead]);
    expect(readRes.ok).toBe(false);
    expect(readRes.error).toBe('ui_tree_app_blocked:WeChat');
    expect(ocuCalls.filter((c) => c.tool === 'get_app_state')).toHaveLength(0);
  });

  it('routes blocked action_batch UI-tree steps through registered MCP schema & handler while rejecting disallowed steps', async () => {
    const ocuCalls: string[] = [];
    setOcuMcpCallHookForTest(async (tool) => {
      ocuCalls.push(tool);
      return { content: [{ type: 'text', text: 'ok' }] };
    });

    const registered = new Map<string, {
      inputSchema: { safeParse: (v: unknown) => { success: boolean } };
      handler: (args: unknown, extra: { signal?: AbortSignal; _meta?: Record<string, unknown>; sendNotification: () => Promise<void> }) => Promise<unknown>;
    }>();
    const fakeServer = {
      registerTool(
        name: string,
        config: { inputSchema: { safeParse: (v: unknown) => { success: boolean } } },
        handler: (args: unknown, extra: { signal?: AbortSignal; _meta?: Record<string, unknown>; sendNotification: () => Promise<void> }) => Promise<unknown>,
      ) {
        registered.set(name, { inputSchema: config.inputSchema, handler });
        return {};
      },
    } as unknown as McpServer;

    registerMemoryMcpTools(
      fakeServer,
      { sessionName: 'deck_test_brain', projectName: 'test' } as never,
      {
        machineDeps: {
          computerUseCall: async (input) => {
            const result = await runComputerUseTool({
              correlationId: 'mcp-batch-1234',
              tool: input.tool,
              arguments: input.arguments,
            });
            return { outcome: result.ok ? 'completed' : 'tool_error', result };
          },
        } as never,
      } as never,
    );

    const toolEntry = registered.get(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL)!;
    const blockedInput = {
      machine: 'local',
      tool: 'action_batch',
      arguments: {
        steps: [{ tool: 'get_app_state', arguments: { app: 'WeChat' } }],
      },
    };
    expect(toolEntry.inputSchema.safeParse(blockedInput).success).toBe(true);

    // Non-UI-tree disallowed step (shell_session1) is still rejected even alongside get_app_state
    const shellMixInput = {
      machine: 'local',
      tool: 'action_batch',
      arguments: {
        steps: [
          { tool: 'get_app_state', arguments: { app: 'WeChat' } },
          { tool: 'shell_session1', arguments: { command: 'whoami' } },
        ],
      },
    };
    expect(toolEntry.inputSchema.safeParse(shellMixInput).success).toBe(false);

    const extra = { sendNotification: async () => undefined };
    const blockedRes = await toolEntry.handler(blockedInput, extra);
    expect(JSON.stringify(blockedRes)).toContain('ui_tree_app_blocked:WeChat');
    expect(ocuCalls).toHaveLength(0);

    const unblockedInput = {
      machine: 'local',
      tool: 'action_batch',
      arguments: {
        steps: [{ tool: 'get_app_state', arguments: { app: 'Safari' } }],
      },
    };
    const unblockedRes = await toolEntry.handler(unblockedInput, extra);
    expect(JSON.stringify(unblockedRes)).toContain('invalid_step_tool:0');
    expect(ocuCalls).toHaveLength(0);
  });

  it('binds the post-action read to the probed foreground app so mid-flight switches never scan WeChat', async () => {
    let fg = ['Safari'];
    setForegroundAppProbeForTest(() => fg);

    const stateArgsSeen: Array<Record<string, unknown>> = [];
    setOcuMcpCallHookForTest(async (tool, args) => {
      if (tool === 'get_app_state') {
        stateArgsSeen.push(args);
        return { content: [{ type: 'text', text: 'App: Safari' }] };
      }
      // Simulate foreground switching to WeChat right as the action completes
      fg = ['WeChat'];
      return { content: [{ type: 'text', text: 'ok' }] };
    });

    // Wait: probe runs AFTER action completes; also simulate switch BETWEEN probe return and helper call
    let probeCount = 0;
    setForegroundAppProbeForTest(() => {
      probeCount += 1;
      fg = ['WeChat'];
      return ['Safari'];
    });

    const res = await runComputerUseTool({
      correlationId: 'test-post-action-bind',
      tool: 'press_key',
      arguments: { key: 'Return', returnStateAfter: 'app_state' },
    });
    expect(res.ok).toBe(true);
    expect(probeCount).toBeGreaterThanOrEqual(1);
    expect(stateArgsSeen).toHaveLength(1);
    // The actual get_app_state call MUST bind the checked target ('Safari'), never leave app undefined
    expect(stateArgsSeen[0]?.app).toBe('Safari');
  });

  it('blocks unbound CLI fallback UI-tree read when foreground probe recovers with WeChat after MCP transport failure', async () => {
    const prevExe = process.env.IMCODES_COMPUTER_USE_EXE;
    process.env.IMCODES_COMPUTER_USE_EXE = '/nonexistent/should-never-spawn-ocu';
    try {
      let probeCalls = 0;
      setForegroundAppProbeForTest(() => {
        probeCalls += 1;
        // First probe under lock temporarily misses foreground; CLI retry probe catches WeChat
        return probeCalls === 1 ? [] : ['WeChat'];
      });
      setOcuMcpCallHookForTest(async () => {
        throw new Error('mcp_transport_down');
      });

      const res = await runComputerUseTool({
        correlationId: 'test-cli-retry-blocked',
        tool: 'get_app_state',
        arguments: {},
      });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('ui_tree_app_blocked:WeChat');
      // Only 2 probes (initial + CLI retry), never a 3rd unguarded skipAppStatePreload probe
      expect(probeCalls).toBe(2);
    } finally {
      if (prevExe === undefined) delete process.env.IMCODES_COMPUTER_USE_EXE;
      else process.env.IMCODES_COMPUTER_USE_EXE = prevExe;
    }
  });
});
