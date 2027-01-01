import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import { MOBILE_ASSISTANT_SMS_API_PATH, MOBILE_ASSISTANT_SMS_LIMITS } from '../../shared/mobile-assistant-sms.js';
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

  it('downloads SMS attachments locally via mobile_sms_read({ attachmentId }) and blocks traversal/oversize', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'imcodes-mcp-sms-att-'));
    try {
      const pdfBytes = Buffer.from('%PDF-1.7\nreceipt\n%%EOF\n');
      const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('smsatt_missing')) {
          return new Response(JSON.stringify({ ok: false, error: 'attachment not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('smsatt_toobig')) {
          return new Response(new Uint8Array(10), {
            status: 200,
            headers: {
              'Content-Type': 'application/pdf',
              'Content-Length': String(MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_BYTES + 1),
            },
          });
        }
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="receipt.pdf"; filename*=UTF-8''${encodeURIComponent('../../etc/发票.pdf')}`,
          },
        });
      });

      const handlers = createMobileAssistantMcpToolHandlers(
        { sessionName: 'deck_test_brain', serverId: 'srv-1', transport: 'stdio' },
        {
          mobileAssistantClientOptions: {
            endpoint: { serverId: 'srv-1', workerUrl: 'https://example.invalid', token: 'tok-123' },
            fetchImpl: fakeFetch as unknown as typeof fetch,
            imcodesHome: tmpHome,
          },
        },
      );

      // Traversal / malformed IDs rejected before calling fetch.
      const callsBefore = fakeFetch.mock.calls.length;
      for (const badId of ['../secret', '..', 'a/b', 'a\\b', '.hidden']) {
        const res = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]({ attachmentId: badId });
        expect(res).toMatchObject({ status: 'error', reason: 'validation_failed' });
      }
      expect(fakeFetch.mock.calls.length).toBe(callsBefore);

      // Valid download sanitizes UTF-8 traversal filename and persists inside uploads/mobile-sms/<id>/.
      const okRes = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]({
        attachmentId: 'smsatt_0123456789abcdef01234567',
      }) as {
        status: string;
        ok: boolean;
        attachment: { id: string; filename: string; mimeType: string; sizeBytes: number; localPath: string };
      };
      expect(okRes.status).toBe('ok');
      expect(okRes.ok).toBe(true);
      expect(okRes.attachment.filename).toBe('发票.pdf');
      expect(okRes.attachment.mimeType).toBe('application/pdf');
      expect(okRes.attachment.sizeBytes).toBe(pdfBytes.byteLength);
      const expectedDir = path.join(tmpHome, 'uploads', 'mobile-sms', 'smsatt_0123456789abcdef01234567');
      expect(okRes.attachment.localPath).toBe(path.join(expectedDir, '发票.pdf'));
      expect((await fs.readFile(okRes.attachment.localPath)).equals(pdfBytes)).toBe(true);

      // Oversized Content-Length rejected cleanly without writing a file.
      const bigRes = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]({ attachmentId: 'smsatt_toobig' });
      expect(bigRes).toMatchObject({ status: 'error' });

      // 404 propagated as tool error.
      const missingRes = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]({ attachmentId: 'smsatt_missing' });
      expect(missingRes).toMatchObject({ status: 'error' });

      // Legal near-255-byte UTF-8 CJK filename (83 * 3 + 4 = 253 bytes) downloads atomically without ENAMETOOLONG.
      const longCjkFilename = `${'票'.repeat(83)}.pdf`;
      expect(Buffer.byteLength(longCjkFilename, 'utf8')).toBe(253);
      const longFetch = vi.fn(async () => new Response(pdfBytes, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="fallback.pdf"; filename*=UTF-8''${encodeURIComponent(longCjkFilename)}`,
        },
      }));
      const longHandlers = createMobileAssistantMcpToolHandlers(
        { sessionName: 'deck_test_brain', serverId: 'srv-1', transport: 'stdio' },
        {
          mobileAssistantClientOptions: {
            endpoint: { serverId: 'srv-1', workerUrl: 'https://example.invalid', token: 'tok-123' },
            fetchImpl: longFetch as unknown as typeof fetch,
            imcodesHome: tmpHome,
          },
        },
      );
      const longAttId = 'smsatt_abcdef0123456789abcdef01';
      const longRes = await longHandlers[MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]({
        attachmentId: longAttId,
      }) as {
        status: string;
        ok: boolean;
        attachment: { id: string; filename: string; localPath: string; sizeBytes: number };
      };
      expect(longRes.status).toBe('ok');
      expect(longRes.ok).toBe(true);
      expect(longRes.attachment.filename).toBe(longCjkFilename);
      expect(longRes.attachment.sizeBytes).toBe(pdfBytes.byteLength);
      const longDir = path.join(tmpHome, 'uploads', 'mobile-sms', longAttId);
      expect(longRes.attachment.localPath).toBe(path.join(longDir, longCjkFilename));
      expect((await fs.readFile(longRes.attachment.localPath)).equals(pdfBytes)).toBe(true);
      expect(await fs.readdir(longDir)).toEqual([longCjkFilename]);
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('supports mobile_action_trigger and category query param on mobile_sms_read', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method, body });
      return new Response(JSON.stringify({ ok: true }), {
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

    const smsRes = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]({
      category: 'transaction',
      limit: 5,
    });
    expect(smsRes.status).toBe('ok');
    expect(calls[0]?.url).toContain('category=transaction');

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]({ action: 'settings' });
    expect(calls[1]?.url).toContain('/api/mobile-assistant/actions/settings');
    expect(calls[1]?.method).toBe('GET');

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]({
      action: 'trigger',
      actionType: 'run_shortcut',
      delivery: 'queue',
      title: 'Run Brief',
      payload: { shortcutName: 'Morning Brief' },
    });
    expect(calls[2]?.url).toContain('/api/mobile-assistant/actions/trigger');
    expect(calls[2]?.method).toBe('POST');
    expect(calls[2]?.body).toMatchObject({
      actionType: 'run_shortcut',
      delivery: 'queue',
      title: 'Run Brief',
      originServerId: 'srv-1',
      originSessionName: 'deck_test_brain',
    });

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]({
      action: 'list',
      status: 'queued',
      limit: 10,
    });
    expect(calls[3]?.url).toContain('/api/mobile-assistant/actions?status=queued&limit=10');

    await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]({
      action: 'cancel',
      id: 'mact_123',
    });
    expect(calls[4]?.url).toContain('/api/mobile-assistant/actions/mact_123/cancel');
    expect(calls[4]?.method).toBe('POST');

    const badCancel = await handlers[MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]({
      action: 'cancel',
      id: '../bad',
    });
    expect(badCancel.status).toBe('error');
  });
});
