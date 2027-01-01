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
import { MOBILE_ASSISTANT_SMS_API_PATH } from '../../shared/mobile-assistant-sms.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import { createMobileAssistantMcpToolHandlers } from '../../src/daemon/mobile-assistant-mcp.js';

describe('mobile-assistant MCP tools', () => {
  it('registers all 5 tools in lazy group:mobile-assistant and dispatches invoke/status/sms requests', async () => {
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
      payload: {
        hour: 8,
        minute: 15,
        label: 'Wake',
        url: 'imcodes://session/deck_test_brain?serverId=srv-1',
      },
    });

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE]({
      action: 'create',
      durationSeconds: 120,
      label: 'Custom alarm',
      url: 'https://app.im.codes/open?session=custom&serverId=srv-9',
    });
    expect(calls[3]?.body).toMatchObject({
      command: MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
      payload: {
        durationSeconds: 120,
        label: 'Custom alarm',
        url: 'https://app.im.codes/open?session=custom&serverId=srv-9',
      },
    });

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({ action: 'complete_reminder', id: 'rem-9', completed: true });
    expect(calls[4]?.body).toMatchObject({
      command: MOBILE_ASSISTANT_COMMAND.REMINDERS_COMPLETE,
      payload: { id: 'rem-9', completed: true },
    });

    // create_event and create_reminder auto-inject caller session deep link when url is omitted.
    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'create_event',
      title: 'Review',
      startIso: '2026-12-31T09:00:00Z',
      endIso: '2026-12-31T09:30:00Z',
    });
    expect(calls[5]?.body).toMatchObject({
      command: MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT,
      payload: {
        title: 'Review',
        url: 'imcodes://session/deck_test_brain?serverId=srv-1',
      },
    });

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'create_reminder',
      title: 'Ping back',
    });
    expect(calls[6]?.body).toMatchObject({
      command: MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE,
      payload: {
        title: 'Ping back',
        url: 'imcodes://session/deck_test_brain?serverId=srv-1',
      },
    });

    // Explicit url overrides the default; update_event only forwards url when explicitly provided.
    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'create_event',
      title: 'Custom',
      startIso: '2026-12-31T10:00:00Z',
      endIso: '2026-12-31T10:30:00Z',
      url: 'https://app.im.codes/open?session=custom&serverId=srv-9',
    });
    expect((calls[7]?.body?.payload as Record<string, unknown>)?.url).toBe(
      'https://app.im.codes/open?session=custom&serverId=srv-9',
    );

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'update_event',
      id: 'ev-1',
      title: 'Renamed only',
    });
    expect((calls[8]?.body?.payload as Record<string, unknown>)?.url).toBeUndefined();

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'update_event',
      id: 'ev-1',
      url: 'imcodes://session/deck_other?serverId=srv-2',
    });
    expect((calls[9]?.body?.payload as Record<string, unknown>)?.url).toBe(
      'imcodes://session/deck_other?serverId=srv-2',
    );

    // Missing caller session/server omits default url gracefully.
    const noCallerHandlers = createMobileAssistantMcpToolHandlers(
      { sessionName: '', serverId: '', transport: 'stdio' },
      {
        mobileAssistantClientOptions: {
          endpoint: { serverId: 'srv-1', workerUrl: 'https://example.invalid', token: 'tok-123' },
          fetchImpl: fakeFetch as unknown as typeof fetch,
        },
      },
    );
    await noCallerHandlers[MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE]({
      action: 'create',
      durationSeconds: 60,
      label: 'No caller alarm',
    });
    expect((calls[10]?.body?.payload as Record<string, unknown>)?.url).toBeUndefined();
    await noCallerHandlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'create_reminder',
      title: 'No caller',
    });
    expect((calls[11]?.body?.payload as Record<string, unknown>)?.url).toBeUndefined();

    // Invalid explicit URLs are rejected at the daemon boundary across all URL-accepting actions without calling fetch.
    const callsBeforeInvalid = fakeFetch.mock.calls.length;
    for (const badUrl of [
      'http://app.im.codes/open?session=a',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@app.im.codes/open',
      'https://app.im.codes/open\r\n',
      '   ',
      '',
    ]) {
      const alarmErr = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE]({
        action: 'create',
        durationSeconds: 60,
        url: badUrl,
      });
      expect(alarmErr).toMatchObject({ status: 'error', reason: 'validation_failed' });

      const eventErr = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
        action: 'create_event',
        title: 'Bad',
        startIso: '2026-12-31T09:00:00Z',
        endIso: '2026-12-31T09:30:00Z',
        url: badUrl,
      });
      expect(eventErr).toMatchObject({ status: 'error', reason: 'validation_failed' });

      const reminderErr = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
        action: 'create_reminder',
        title: 'Bad',
        url: badUrl,
      });
      expect(reminderErr).toMatchObject({ status: 'error', reason: 'validation_failed' });

      if (badUrl !== '') {
        const updateErr = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
          action: 'update_event',
          id: 'ev-1',
          url: badUrl,
        });
        expect(updateErr).toMatchObject({ status: 'error', reason: 'validation_failed' });
      }
    }
    expect(fakeFetch.mock.calls.length).toBe(callsBeforeInvalid);

    // update_event still permits explicit clearing with "" or null.
    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'update_event',
      id: 'ev-1',
      url: '',
    });
    expect((calls[12]?.body?.payload as Record<string, unknown>)?.url).toBe('');
    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]({
      action: 'update_event',
      id: 'ev-1',
      url: null,
    });
    expect((calls[13]?.body?.payload as Record<string, unknown>)?.url).toBe('');

    const smsRes = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]({
      source: 'all',
      sender: '95555',
      query: '入账',
      afterSeq: 12,
      limit: 15,
      syncLive: true,
      timeoutMs: 9_000,
    });
    expect(smsRes.status).toBe('ok');
    const smsCall = calls[14]!;
    expect(smsCall.method).toBe('GET');
    expect(smsCall.url).toContain(MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES);
    expect(smsCall.url).toContain('source=all');
    expect(smsCall.url).toContain('sender=95555');
    expect(smsCall.url).toContain('afterSeq=12');
    expect(smsCall.url).toContain('limit=15');
    expect(smsCall.url).toContain('syncLive=1');
    expect(smsCall.url).toContain('timeoutMs=9000');
    expect(smsCall.url).toContain('serverId=srv-1');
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
      const listed = (await client.listTools()).tools;
      const alarmTool = listed.find((t) => t.name === MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE);
      const calendarTool = listed.find((t) => t.name === MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE);
      expect(alarmTool?.description).toContain('not AI cron');
      expect(calendarTool?.description).toContain('not AI cron');
      expect((alarmTool?.inputSchema as { properties?: { url?: { maxLength?: number } } })?.properties?.url?.maxLength).toBe(512);
    } finally {
      await client.close();
    }
  });
});
