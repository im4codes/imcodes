import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH,
} from '../../shared/computer-use.js';
import {
  UI_TREE_BLOCKLIST_CACHE_TTL_MS,
  createDaemonMachineToolDeps,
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

  it('caches fetched blocklist with TTL, preserves empty list, and falls back to empty list when offline', async () => {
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

    // Offline failure after TTL falls back safely to [] (default empty)
    clock += UI_TREE_BLOCKLIST_CACHE_TTL_MS;
    expect(await resolver()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Unbound daemon falls back to [] (default empty)
    const unbound = createUiTreeBlocklistResolver(async () => null, fetchMock, () => clock);
    expect(await unbound()).toEqual([]);
  });

  it('blocks explicit and foreground-probed UI-tree calls without invoking open-computer-use', async () => {
    const ocuCalls: string[] = [];
    setOcuMcpCallHookForTest(async (tool) => {
      ocuCalls.push(tool);
      return { content: [{ type: 'text', text: 'App: Safari' }] };
    });

    // Default omitted blocklist does NOT block WeChat
    const defaultAllowRes = await runComputerUseTool({
      correlationId: 'test-default-allow-wechat',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Weixin.exe' },
    });
    expect(defaultAllowRes.ok).toBe(true);
    expect(ocuCalls).toEqual([COMPUTER_USE_ACCESSIBILITY_TREE_TOOL]);
    ocuCalls.length = 0;

    // Explicit WeChat alias hit
    const explicitRes = await runComputerUseTool({
      correlationId: 'test-explicit-1',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Weixin.exe' },
      uiTreeBlocklist: ['WeChat'],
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
      uiTreeBlocklist: ['WeChat'],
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
      uiTreeBlocklist: ['WeChat'],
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
      uiTreeBlocklist: ['WeChat'],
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
      uiTreeBlocklist: ['WeChat'],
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
      uiTreeBlocklist: ['WeChat'],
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
        uiTreeBlocklist: ['WeChat'],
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
      uiTreeBlocklist: ['WeChat'],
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
              uiTreeBlocklist: ['WeChat'],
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
      uiTreeBlocklist: ['WeChat'],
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
        uiTreeBlocklist: ['WeChat'],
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

  it('refreshes local blocklist cache immediately after uiTreeBlocklistSet and blocks participant turns', async () => {
    const ocuCalls: string[] = [];
    setOcuMcpCallHookForTest(async (tool) => {
      ocuCalls.push(tool);
      return { content: [{ type: 'text', text: 'App: ok' }] };
    });

    let stored = ['WeChat'];
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const method = init?.method ?? 'GET';
      expect(String(input)).toBe(`https://example.test${COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH}`);
      if (method === 'GET') {
        return new Response(JSON.stringify({ ok: true, apps: stored, defaults: ['WeChat'] }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { action: string; apps?: string[] };
      if (body.action === 'add') {
        const added = (body.apps ?? []).filter((a) => !stored.includes(a));
        stored = [...stored, ...added];
        return new Response(JSON.stringify({ ok: true, apps: stored, added, removed: [], defaults: ['WeChat'] }), { status: 200 });
      }
      stored = [];
      return new Response(JSON.stringify({ ok: true, apps: stored, added: [], removed: ['WeChat'], defaults: ['WeChat'] }), { status: 200 });
    });

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-1', token: 'tok-1' }),
      fetch: fetchMock,
    });

    // Initial local read populates cache with ['WeChat'] -> Slack allowed
    const before = await deps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Slack' },
    });
    expect(before.outcome).toBe('completed');
    expect(ocuCalls).toHaveLength(1);

    // Add Slack via uiTreeBlocklistSet -> immediately blocked on next local call (no TTL wait!)
    const addRes = await deps.uiTreeBlocklistSet!({ action: 'add', apps: ['Slack'] });
    expect(addRes).toEqual({ ok: true, apps: ['WeChat', 'Slack'], added: ['Slack'], removed: [], defaults: ['WeChat'] });
    const afterAdd = await deps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Slack' },
    });
    expect(afterAdd.outcome).toBe('tool_error');
    if (afterAdd.outcome === 'tool_error') {
      expect(afterAdd.result.error).toBe('ui_tree_app_blocked:Slack');
    }
    expect(ocuCalls).toHaveLength(1);

    // Remove via alias immediately unblocks WeChat locally
    const rmRes = await deps.uiTreeBlocklistSet!({ action: 'remove', apps: ['WeChat.exe'] });
    expect(rmRes.ok).toBe(true);
    const afterRm = await deps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'WeChat' },
    });
    expect(afterRm.outcome).toBe('completed');
    expect(ocuCalls).toHaveLength(2);

    // GET fetches fresh server state
    stored = ['DingTalk'];
    const getRes = await deps.uiTreeBlocklistGet!();
    expect(getRes).toEqual({ ok: true, apps: ['DingTalk'], defaults: ['WeChat'] });

    // Participant turn and non-owner authority are blocked before HTTP
    const callsBefore = fetchMock.mock.calls.length;
    const participantDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-1', token: 'tok-1' }),
      fetch: fetchMock,
      participantTurnRequired: async () => true,
    });
    const deniedParticipant = await participantDeps.uiTreeBlocklistSet!({ action: 'replace', apps: [] });
    expect(deniedParticipant).toMatchObject({ ok: false, reason: 'scope_forbidden' });

    const throwingDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-1', token: 'tok-1' }),
      fetch: fetchMock,
      participantTurnRequired: async () => { throw new Error('boom'); },
    });
    const deniedThrow = await throwingDeps.uiTreeBlocklistSet!({ action: 'reset' });
    expect(deniedThrow).toMatchObject({ ok: false, reason: 'scope_forbidden' });

    const nonOwnerDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-1', token: 'tok-1' }),
      fetch: fetchMock,
      loadSharedMachineAuthority: async () => 'non-owner-token',
    });
    const deniedNonOwner = await nonOwnerDeps.uiTreeBlocklistSet!({ action: 'reset' });
    expect(deniedNonOwner).toMatchObject({ ok: false, reason: 'scope_forbidden' });
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('registers ui_tree_blocklist_get/set in memory MCP tools with validation and participant-turn refusal', async () => {
    const registered = new Map<string, { inputSchema: { safeParse: (v: unknown) => { success: boolean } }; handler: (args: unknown, extra: unknown) => Promise<unknown> }>();
    const fakeServer = {
      registerTool: (name: string, meta: { inputSchema: { safeParse: (v: unknown) => { success: boolean } } }, handler: (args: unknown, extra: unknown) => Promise<unknown>) => {
        registered.set(name, { inputSchema: meta.inputSchema, handler });
        return {};
      },
    } as unknown as McpServer;

    const getSpy = vi.fn(async () => ({ ok: true as const, apps: ['WeChat'], defaults: ['WeChat'] }));
    const setSpy = vi.fn(async () => ({ ok: true as const, apps: [], added: [], removed: ['WeChat'], defaults: ['WeChat'] }));
    let isParticipant = false;
    registerMemoryMcpTools(
      fakeServer,
      { sessionName: 'deck_test_brain', projectName: 'test' } as never,
      {
        participantTurnRequired: async () => isParticipant,
        machineDeps: {
          uiTreeBlocklistGet: getSpy,
          uiTreeBlocklistSet: setSpy,
        } as never,
      } as never,
    );

    const getTool = registered.get(MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET)!;
    const setTool = registered.get(MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET)!;
    const extra = { sendNotification: async () => undefined };

    expect(getTool).toBeTruthy();
    expect(setTool).toBeTruthy();
    expect(getTool.inputSchema.safeParse({}).success).toBe(true);
    expect(getTool.inputSchema.safeParse({ extra: 1 }).success).toBe(false);
    expect(await getTool.handler({}, extra)).toMatchObject({
      structuredContent: { status: 'ok', apps: ['WeChat'], defaults: ['WeChat'] },
    });

    expect(await setTool.handler({ action: 'remove', apps: ['WeChat.exe'] }, extra)).toMatchObject({
      structuredContent: { status: 'ok', apps: [], added: [], removed: ['WeChat'], defaults: ['WeChat'] },
    });
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Validation errors fail without calling deps
    expect(JSON.stringify(await setTool.handler({ action: 'add', apps: [] }, extra))).toContain('validation_failed');
    expect(JSON.stringify(await setTool.handler({ action: 'replace' }, extra))).toContain('validation_failed');
    expect(JSON.stringify(await setTool.handler({ action: 'bogus' }, extra))).toContain('validation_failed');
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Participant turn refused before calling deps
    isParticipant = true;
    const denied = await setTool.handler({ action: 'reset' }, extra);
    expect(JSON.stringify(denied)).toContain('scope_forbidden');
    expect(setSpy).toHaveBeenCalledTimes(1);
  });

  it('prevents stale in-flight cold reads, error fallbacks, and explicit GETs from overwriting newer SET cache', async () => {
    const ocuCalls: string[] = [];
    setOcuMcpCallHookForTest(async (tool) => {
      ocuCalls.push(tool);
      return { content: [{ type: 'text', text: 'App: ok' }] };
    });

    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    // Case 1: stale cold GET resolves with ['WeChat'] AFTER SET added 'Slack'
    const coldGet = deferred<Response>();
    let getCount = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        getCount += 1;
        if (getCount === 1) return coldGet.promise;
        throw new Error('unexpected GET');
      }
      const body = JSON.parse(String(init?.body)) as { action: string; apps?: string[] };
      const apps = body.action === 'add' ? ['WeChat', ...(body.apps ?? [])] : ['WeChat'];
      return new Response(JSON.stringify({ ok: true, apps, added: body.apps ?? [], removed: [], defaults: ['WeChat'] }), { status: 200 });
    });

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-race-1', token: 'tok-1' }),
      fetch: fetchMock,
    });

    const coldCallPromise = deps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Safari' },
    });
    // Wait until cold GET is actually in flight
    await vi.waitFor(() => expect(getCount).toBe(1));

    // SET completes while cold GET is still pending
    expect((await deps.uiTreeBlocklistSet!({ action: 'add', apps: ['Slack'] })).ok).toBe(true);

    // Stale cold GET finishes with old ['WeChat'] list -> must NOT overwrite cache
    coldGet.resolve(new Response(JSON.stringify({ ok: true, apps: ['WeChat'], defaults: ['WeChat'] }), { status: 200 }));
    await coldCallPromise;

    const afterStaleSuccess = await deps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Slack' },
    });
    expect(afterStaleSuccess.outcome).toBe('tool_error');
    if (afterStaleSuccess.outcome === 'tool_error') {
      expect(afterStaleSuccess.result.error).toBe('ui_tree_app_blocked:Slack');
    }

    // Case 2: stale cold GET rejects (error fallback) AFTER SET added 'Telegram'
    const failingGet = deferred<Response>();
    let failGetCount = 0;
    const failFetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        failGetCount += 1;
        return failingGet.promise;
      }
      return new Response(JSON.stringify({ ok: true, apps: ['WeChat', 'Telegram'], added: ['Telegram'], removed: [], defaults: ['WeChat'] }), { status: 200 });
    });
    const failDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-race-2', token: 'tok-2' }),
      fetch: failFetch,
    });
    const failColdCall = failDeps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Safari' },
    });
    await vi.waitFor(() => expect(failGetCount).toBe(1));
    expect((await failDeps.uiTreeBlocklistSet!({ action: 'add', apps: ['Telegram'] })).ok).toBe(true);
    failingGet.reject(new Error('network_down'));
    await failColdCall;

    const afterStaleError = await failDeps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Telegram' },
    });
    expect(afterStaleError.outcome).toBe('tool_error');
    if (afterStaleError.outcome === 'tool_error') {
      expect(afterStaleError.result.error).toBe('ui_tree_app_blocked:Telegram');
    }

    // Case 3: explicit uiTreeBlocklistGet finishes AFTER SET -> keeps & returns confirmed newer list
    const slowGet = deferred<Response>();
    let explicitGetCount = 0;
    const explicitFetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        explicitGetCount += 1;
        return slowGet.promise;
      }
      return new Response(JSON.stringify({ ok: true, apps: ['WeChat', 'Discord'], added: ['Discord'], removed: [], defaults: ['WeChat'] }), { status: 200 });
    });
    const explicitDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-race-3', token: 'tok-3' }),
      fetch: explicitFetch,
    });
    const pendingGet = explicitDeps.uiTreeBlocklistGet!();
    await vi.waitFor(() => expect(explicitGetCount).toBe(1));
    expect((await explicitDeps.uiTreeBlocklistSet!({ action: 'add', apps: ['Discord'] })).ok).toBe(true);
    slowGet.resolve(new Response(JSON.stringify({ ok: true, apps: ['WeChat'], defaults: ['WeChat'] }), { status: 200 }));
    expect(await pendingGet).toEqual({ ok: true, apps: ['WeChat', 'Discord'], defaults: ['WeChat'] });

    const afterStaleExplicit = await explicitDeps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Discord' },
    });
    expect(afterStaleExplicit.outcome).toBe('tool_error');
    if (afterStaleExplicit.outcome === 'tool_error') {
      expect(afterStaleExplicit.result.error).toBe('ui_tree_app_blocked:Discord');
    }
  });

  it('prevents out-of-order concurrent SET responses (both with and without revision) from rolling back cache', async () => {
    const ocuCalls: string[] = [];
    setOcuMcpCallHookForTest(async (tool) => {
      ocuCalls.push(tool);
      return { content: [{ type: 'text', text: 'App: ok' }] };
    });

    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => { resolve = res; });
      return { promise, resolve };
    };

    // Case A: server omits revision — fallback send-sequence guard keeps Telegram blocked
    const slackNoRev = deferred<Response>();
    let putIdx = 0;
    const noRevDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-set-norev', token: 'tok-1' }),
      fetch: vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { apps?: string[] };
        putIdx += 1;
        if (putIdx === 1 && body.apps?.[0] === 'Slack') return slackNoRev.promise;
        return new Response(JSON.stringify({
          ok: true,
          apps: ['WeChat', 'Slack', 'Telegram'],
          added: ['Telegram'],
          removed: [],
          defaults: ['WeChat'],
        }), { status: 200 });
      }),
    });

    const pSlackNoRev = noRevDeps.uiTreeBlocklistSet!({ action: 'add', apps: ['Slack'] });
    await vi.waitFor(() => expect(putIdx).toBe(1));
    expect(await noRevDeps.uiTreeBlocklistSet!({ action: 'add', apps: ['Telegram'] })).toMatchObject({
      ok: true,
      apps: ['WeChat', 'Slack', 'Telegram'],
    });
    slackNoRev.resolve(new Response(JSON.stringify({
      ok: true,
      apps: ['WeChat', 'Slack'],
      added: ['Slack'],
      removed: [],
      defaults: ['WeChat'],
    }), { status: 200 }));
    expect(await pSlackNoRev).toMatchObject({
      ok: true,
      apps: ['WeChat', 'Slack', 'Telegram'],
    });
    const checkNoRev = await noRevDeps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Telegram' },
    });
    expect(checkNoRev.outcome).toBe('tool_error');
    if (checkNoRev.outcome === 'tool_error') {
      expect(checkNoRev.result.error).toBe('ui_tree_app_blocked:Telegram');
    }

    // Case B: server returns monotonic revision — delayed rev=1 cannot overwrite rev=2 even if sent later
    const slackRev1 = deferred<Response>();
    let revPutIdx = 0;
    const revDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-set-rev', token: 'tok-1' }),
      fetch: vi.fn<typeof globalThis.fetch>(async () => {
        revPutIdx += 1;
        if (revPutIdx === 1) return slackRev1.promise;
        return new Response(JSON.stringify({
          ok: true,
          apps: ['WeChat', 'Slack', 'Telegram'],
          added: ['Telegram'],
          removed: [],
          defaults: ['WeChat'],
          revision: 2,
        }), { status: 200 });
      }),
    });

    const pSlackRev1 = revDeps.uiTreeBlocklistSet!({ action: 'add', apps: ['Slack'] });
    await vi.waitFor(() => expect(revPutIdx).toBe(1));
    await revDeps.uiTreeBlocklistSet!({ action: 'add', apps: ['Telegram'] });
    slackRev1.resolve(new Response(JSON.stringify({
      ok: true,
      apps: ['WeChat', 'Slack'],
      added: ['Slack'],
      removed: [],
      defaults: ['WeChat'],
      revision: 1,
    }), { status: 200 }));
    await pSlackRev1;

    const checkRev = await revDeps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Telegram' },
    });
    expect(checkRev.outcome).toBe('tool_error');
    if (checkRev.outcome === 'tool_error') {
      expect(checkRev.result.error).toBe('ui_tree_app_blocked:Telegram');
    }
    expect(ocuCalls).toHaveLength(0);
  });

  it('accepts a newer authoritative GET revision even when started before SET, and rejects older revisions', async () => {
    const ocuCalls: string[] = [];
    setOcuMcpCallHookForTest(async (tool) => {
      ocuCalls.push(tool);
      return { content: [{ type: 'text', text: 'App: ok' }] };
    });

    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => { resolve = res; });
      return { promise, resolve };
    };

    // Case 1: explicit GET starts before SET (rev=1), then resolves with newer Web rev=2 -> MUST accept rev=2
    const getNewer = deferred<Response>();
    const getOlder = deferred<Response>();
    let getIdx = 0;
    let putIdx = 0;
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-get-rev', token: 'tok-1' }),
      fetch: vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getIdx += 1;
          return getIdx === 1 ? getNewer.promise : getOlder.promise;
        }
        putIdx += 1;
        if (putIdx === 1) {
          return new Response(JSON.stringify({
            ok: true,
            apps: ['WeChat', 'Slack'],
            added: ['Slack'],
            removed: [],
            defaults: ['WeChat'],
            revision: 1,
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          ok: true,
          apps: ['WeChat', 'Slack', 'WebApp', 'NewApp'],
          added: ['NewApp'],
          removed: [],
          defaults: ['WeChat'],
          revision: 3,
        }), { status: 200 });
      }),
    });

    const pGetNewer = deps.uiTreeBlocklistGet!();
    await vi.waitFor(() => expect(getIdx).toBe(1));
    expect(await deps.uiTreeBlocklistSet!({ action: 'add', apps: ['Slack'] })).toMatchObject({
      ok: true,
      apps: ['WeChat', 'Slack'],
    });
    getNewer.resolve(new Response(JSON.stringify({
      ok: true,
      apps: ['WeChat', 'Slack', 'WebApp'],
      defaults: ['WeChat'],
      revision: 2,
    }), { status: 200 }));
    expect(await pGetNewer).toEqual({
      ok: true,
      apps: ['WeChat', 'Slack', 'WebApp'],
      defaults: ['WeChat'],
    });
    const blockedWebApp = await deps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'WebApp' },
    });
    expect(blockedWebApp.outcome).toBe('tool_error');
    if (blockedWebApp.outcome === 'tool_error') {
      expect(blockedWebApp.result.error).toBe('ui_tree_app_blocked:WebApp');
    }

    // Case 2: explicit GET starts before SET (rev=3), then resolves with older rev=2 -> MUST reject rev=2
    const pGetOlder = deps.uiTreeBlocklistGet!();
    await vi.waitFor(() => expect(getIdx).toBe(2));
    expect(await deps.uiTreeBlocklistSet!({ action: 'add', apps: ['NewApp'] })).toMatchObject({
      ok: true,
      apps: ['WeChat', 'Slack', 'WebApp', 'NewApp'],
    });
    getOlder.resolve(new Response(JSON.stringify({
      ok: true,
      apps: ['WeChat', 'OldApp'],
      defaults: ['WeChat'],
      revision: 2,
    }), { status: 200 }));
    expect(await pGetOlder).toEqual({
      ok: true,
      apps: ['WeChat', 'Slack', 'WebApp', 'NewApp'],
      defaults: ['WeChat'],
    });
    const stillBlockedNewApp = await deps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'NewApp' },
    });
    expect(stillBlockedNewApp.outcome).toBe('tool_error');
    if (stillBlockedNewApp.outcome === 'tool_error') {
      expect(stillBlockedNewApp.result.error).toBe('ui_tree_app_blocked:NewApp');
    }

    // Case 3: cold resolve() starts before SET (rev=1), then resolves with newer rev=2 -> MUST accept rev=2
    const coldNewer = deferred<Response>();
    let coldGetIdx = 0;
    const coldDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-cold-rev', token: 'tok-1' }),
      fetch: vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          coldGetIdx += 1;
          return coldNewer.promise;
        }
        return new Response(JSON.stringify({
          ok: true,
          apps: ['WeChat', 'Slack'],
          added: ['Slack'],
          removed: [],
          defaults: ['WeChat'],
          revision: 1,
        }), { status: 200 });
      }),
    });
    const pColdCall = coldDeps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'Safari' },
    });
    await vi.waitFor(() => expect(coldGetIdx).toBe(1));
    await coldDeps.uiTreeBlocklistSet!({ action: 'add', apps: ['Slack'] });
    coldNewer.resolve(new Response(JSON.stringify({
      ok: true,
      apps: ['WeChat', 'Slack', 'ColdWeb'],
      defaults: ['WeChat'],
      revision: 2,
    }), { status: 200 }));
    await pColdCall;
    const blockedColdWeb = await coldDeps.computerUseCall!({
      machine: 'local',
      tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
      arguments: { app: 'ColdWeb' },
    });
    expect(blockedColdWeb.outcome).toBe('tool_error');
    if (blockedColdWeb.outcome === 'tool_error') {
      expect(blockedColdWeb.result.error).toBe('ui_tree_app_blocked:ColdWeb');
    }
    expect(ocuCalls).toHaveLength(1);
  });
});
