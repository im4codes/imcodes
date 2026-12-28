import { describe, expect, it, vi } from 'vitest';
import { collabSendMessage } from '../../src/daemon/collab-client.js';

describe('collab-client send message', () => {
  it('omits relayedFiles and extra wire fields when no attachments are passed', async () => {
    let postedBody: Record<string, unknown> | null = null;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        ok: true,
        status: 'dispatched',
        messageId: 'msg-1',
        correlationId: 'corr-1',
        toServerId: 'srv-target',
        toSession: 'deck_app_brain',
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    });

    const res = await collabSendMessage(
      { targetServer: 'srv-target', message: 'hello world' },
      {
        loadCredential: async () => ({ serverUrl: 'https://app.example.invalid', serverId: 'srv-src', token: 'tok' }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );

    expect(postedBody).toEqual({ targetServer: 'srv-target', message: 'hello world' });
    expect(res).toEqual({
      status: 'dispatched',
      messageId: 'msg-1',
      correlationId: 'corr-1',
      toServerId: 'srv-target',
      toSession: 'deck_app_brain',
    });
    expect(res).not.toHaveProperty('relayedFiles');
    expect(res).not.toHaveProperty('failedFiles');
  });

  it('passes through relayedFiles on response without sending unsupported wire fields to server', async () => {
    let postedBody: Record<string, unknown> | null = null;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        ok: true,
        status: 'dispatched',
        messageId: 'msg-2',
        correlationId: 'corr-2',
        toServerId: 'srv-target',
        toSession: 'deck_app_brain',
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    });

    const relayed = [{
      sourcePath: '/tmp/shot.png',
      remotePath: '/remote/.imcodes/uploads/id1/shot.png',
      attachmentId: 'id1',
      transport: 'direct',
      size: 123,
    }];
    const res = await collabSendMessage(
      {
        targetServer: 'srv-target',
        message: 'Check #1:(/remote/.imcodes/uploads/id1/shot.png)',
        files: ['/tmp/shot.png'],
        relayedAttachments: relayed,
      },
      {
        loadCredential: async () => ({ serverUrl: 'https://app.example.invalid', serverId: 'srv-src', token: 'tok' }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );

    expect(postedBody).toEqual({
      targetServer: 'srv-target',
      message: 'Check #1:(/remote/.imcodes/uploads/id1/shot.png)',
    });
    expect(res.relayedFiles).toEqual(relayed);
  });
});
