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
  runComputerUseTool,
  setForegroundAppProbeForTest,
  setOcuMcpCallHookForTest,
} from '../../src/node/computer-use-runner.js';

describe('daemon UI-tree blocklist resolver & runner interception', () => {
  beforeEach(() => {
    setOcuMcpCallHookForTest(null);
    setForegroundAppProbeForTest(null);
  });

  afterEach(() => {
    setOcuMcpCallHookForTest(null);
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

    // First call hits API
    expect(await resolver()).toEqual(['Telegram']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`https://example.test${COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH}`);
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>)?.Authorization).toBe('Bearer tok-1');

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
  });
});
