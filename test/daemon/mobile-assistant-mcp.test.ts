import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_MCP_GROUP_ID,
  MOBILE_ASSISTANT_MCP_TOOLS,
  MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST,
} from '../../shared/mobile-assistant.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import { createMobileAssistantMcpToolHandlers } from '../../src/daemon/mobile-assistant-mcp.js';

describe('mobile-assistant MCP tools', () => {
  it('registers all 4 tools in lazy group:mobile-assistant and dispatches invoke/status requests', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method, body });
      if (method === 'GET') {
        return new Response(JSON.stringify({ ok: true, devices: [{ deviceId: 'dev-1' }, { deviceId: 'dev-2' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, commandId: 'macmd_1', data: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const handlers = createMobileAssistantMcpToolHandlers(
      { sessionName: 'deck_test_brain', serverId: 'srv-1', transport: 'stdio' },
      {
        mobileAssistantClientOptions: {
          endpoint: { serverId: 'srv-1', workerUrl: 'https://example.invalid', token: 'tok-123' },
          fetchImpl: fakeFetch as unknown as typeof fetch,
        },
      },
    );

    const statusRes = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.STATUS]({ deviceId: 'dev-2' });
    expect(statusRes.status).toBe('ok');
    expect(statusRes.devices).toEqual([{ deviceId: 'dev-2' }]);
    expect(calls[0]?.url).toContain(MOBILE_ASSISTANT_API_PATH.DEVICES);
    expect(calls[0]?.url).toContain('serverId=srv-1');

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.LOCATION_GET]({ allowCached: false, timeoutMs: 8_000 });
    expect(calls[1]?.body).toMatchObject({
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      allowCached: false,
      timeoutMs: 8_000,
    });

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE]({ action: 'create', hour: 8, minute: 15, label: 'Wake' });
    expect(calls[2]?.body).toMatchObject({
      command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
      payload: { hour: 8, minute: 15, label: 'Wake' },
    });

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({ action: 'complete_reminder', id: 'rem-9', completed: true });
    expect(calls[3]?.body).toMatchObject({
      command: MOBILE_ASSISTANT_COMMAND.REMINDERS_COMPLETE,
      payload: { id: 'rem-9', completed: true },
    });
  });

  it('stays hidden from initial dynamic bootstrap and is discoverable via group:mobile-assistant', async () => {
    const server = createMemoryMcpServer({ sessionName: 'deck_test_brain', serverId: 'srv-1', transport: 'stdio' });
    const client = new Client({ name: 'mobile-assistant-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const initialNames = (await client.listTools()).tools.map((t) => t.name);
      for (const name of MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST) {
        expect(initialNames).not.toContain(name);
      }

      const search = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: `group:${MOBILE_ASSISTANT_MCP_GROUP_ID}` },
      });
      expect(search.isError).toBeFalsy();
      const text = JSON.stringify(search.structuredContent ?? search.content);
      for (const name of MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST) {
        expect(text).toContain(name);
      }
    } finally {
      await client.close();
    }
  });
});
