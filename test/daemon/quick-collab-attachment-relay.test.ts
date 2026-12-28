import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import {
  __resetQuickCollabDaemonStateForTests,
  deliverQuickCollabPayload,
  handleQuickCollabTimelineEvent,
  registerWaitingQuickCollabMirror,
} from '../../src/daemon/quick-collab.js';
import { materializeQuickCollabInboundAttachments } from '../../src/daemon/quick-collab-inbound-attachments.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeCred(serverId = 'srv-host') {
  return {
    serverUrl: 'https://relay.example.invalid',
    serverId,
    token: 'tok-test',
  };
}

describe('quick-collab cross-machine attachments (allowHttpRelay=false)', () => {
  afterEach(() => {
    __resetQuickCollabDaemonStateForTests();
  });

  it('collab_send passes allowHttpRelay=false', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-collab-send-test-'));
    const realFile = join(dir, 'a.png');
    await writeFile(realFile, 'png');
    try {
      const seenAllowHttpRelay: Array<boolean | undefined> = [];
      const handlers = createMemoryMcpToolHandlers(
        { sessionName: 'deck_app_brain', role: 'brain' },
        {
          collabDeps: {
            sendMessage: async () => ({ messageId: 'm1', deliveryStatus: 'delivered' }),
            listTargets: async () => ({
              servers: [{ serverId: 'srv-b', serverName: 'node-b', online: true }],
            } as never),
            clientDeps: {
              loadCredential: async () => makeCred('srv-a'),
            },
            sendFileToMachine: async (opts) => {
              seenAllowHttpRelay.push(opts.allowHttpRelay);
              return {
                size: 3,
                attachmentId: 'att-1',
                transport: 'r2_relay',
                remotePath: '/remote/a.png',
              };
            },
          },
        } as never,
      );

      const res = await handlers.collab_send({
        targetServer: 'srv-b',
        targetSession: 'deck_other_brain',
        message: `#1:(${realFile}) check`,
      }) as Record<string, unknown>;

      expect(res.status).toBe('ok');
      expect(seenAllowHttpRelay).toEqual([false]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('quick_collab_send shares MAX_CONCURRENCY=3 across 6 remote servers, skips missing members, passes snapshot targets, and forces allowHttpRelay=false', async () => {
    let active = 0;
    let peak = 0;
    const seenAllowHttpRelay: Array<boolean | undefined> = [];
    const seenSendCalls: Array<Record<string, unknown>> = [];

    const remoteAgents = Array.from({ length: 6 }, (_, i) => ({
      id: `a${i}`,
      hostServerId: 'srv-host',
      hostSessionKey: 'deck_app_brain',
      targetServerId: `srv-r${i}`,
      targetSessionKey: `deck_r${i}_brain`,
      targetKind: 'main' as const,
      effectiveAlias: `r${i}`,
      defaultName: `r${i}`,
      serverName: `r${i}`,
      online: true,
      missing: false,
      sortOrder: i,
    }));
    remoteAgents.push({
      id: 'missing-1',
      hostServerId: 'srv-host',
      hostSessionKey: 'deck_app_brain',
      targetServerId: 'srv-dead',
      targetSessionKey: 'deck_dead_brain',
      targetKind: 'main',
      effectiveAlias: 'dead',
      defaultName: 'dead',
      serverName: 'dead',
      online: false,
      missing: true,
      sortOrder: 99,
    });

    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain', role: 'brain' },
      {
        quickCollabDeps: {
          list: async () => ({ agents: remoteAgents }),
          send: async (params) => {
            seenSendCalls.push(params as unknown as Record<string, unknown>);
            return { correlationId: 'qcc_1', deliveryStatus: 'delivered' };
          },
          daemonDeps: {
            loadCredential: async () => makeCred('srv-host'),
            allowedFileCheck: async (p) => ({ path: p }),
            sendFileToMachine: async (opts) => {
              seenAllowHttpRelay.push(opts.allowHttpRelay);
              active += 1;
              if (active > peak) peak = active;
              await new Promise((r) => setTimeout(r, 15));
              active -= 1;
              return {
                size: 42,
                attachmentId: `att_${opts.targetServerId}`,
                transport: 'r2_relay',
                remotePath: `/remote/${opts.targetServerId}/${opts.sourcePath.split('/').pop()}`,
              };
            },
          },
        },
      },
    );

    const res = await handlers.quick_collab_send({
      all: true,
      wakeHostOnReply: false,
      message: 'Please review',
      files: ['/host/f1.png', '/host/f2.png', '/host/f3.png'],
    }) as Record<string, unknown>;

    expect(res.status).toBe('ok');
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(seenAllowHttpRelay.every((v) => v === false)).toBe(true);
    expect(seenAllowHttpRelay).toHaveLength(18);
    expect(seenSendCalls).toHaveLength(1);
    const call = seenSendCalls[0]!;
    expect(call.wakeHostOnReply).toBe(false);
    const targets = call.targets as Array<{ serverId: string }>;
    expect(targets).toHaveLength(6);
    expect(targets.some((t) => t.serverId === 'srv-dead')).toBe(false);
    const bodyByServer = call.bodyByServer as Record<string, string>;
    expect(Object.keys(bodyByServer).sort()).toEqual(['srv-r0', 'srv-r1', 'srv-r2', 'srv-r3', 'srv-r4', 'srv-r5']);
    expect(bodyByServer['srv-r2']).toContain('#1:(/remote/srv-r2/f1.png)');
    expect(bodyByServer['srv-r2']).toContain('#2:(/remote/srv-r2/f2.png)');
    expect(bodyByServer['srv-r2']).toContain('#3:(/remote/srv-r2/f3.png)');
  });

  it('quick_collab_send keeps bodyByServer populated when all attachment transfers fail', async () => {
    const seenSendCalls: Array<Record<string, unknown>> = [];
    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain', role: 'brain' },
      {
        quickCollabDeps: {
          send: async (params) => {
            seenSendCalls.push(params as unknown as Record<string, unknown>);
            return { correlationId: 'qcc_2', deliveryStatus: 'delivered' };
          },
          daemonDeps: {
            loadCredential: async () => makeCred('srv-host'),
            allowedFileCheck: async (p) => ({ path: p }),
            sendFileToMachine: async () => {
              throw new Error('direct_unreachable; r2 relay disabled; http_relay_disabled');
            },
          },
        },
      },
    );

    const res = await handlers.quick_collab_send({
      targetServerId: 'srv-b',
      targetSessionKey: 'deck_b_brain',
      message: '#1:(/host/img.png) hello',
    }) as Record<string, unknown>;

    expect(res.status).toBe('ok');
    expect((res.failedAttachments as Array<{ reason: string }>)[0]?.reason).toContain('http_relay_disabled');
    expect((seenSendCalls[0]?.bodyByServer as Record<string, string>)['srv-b']).toBe('#1:(/host/img.png) hello');
  });

  it('mirror-reply relays cross-machine attachments with allowHttpRelay=false and does not re-relay on retry', async () => {
    let transferCalls = 0;
    let postAttempts = 0;
    const postedBodies: Array<Record<string, unknown>> = [];
    const seenAllowHttpRelay: Array<boolean | undefined> = [];

    const now = Date.now();
    registerWaitingQuickCollabMirror('deck_b_brain', 'disp-1', {
      correlationId: 'qcc_m1',
      messageId: 'qcm_m1',
      originServerId: 'srv-host',
      originSessionKey: 'deck_host_brain',
      targetServerId: 'srv-b',
      targetSessionKey: 'deck_b_brain',
      targetAlias: 'b',
      hopCount: 1,
      expiresAt: now + 60_000,
    }, now);

    const deps = {
      loadCredential: async () => makeCred('srv-b'),
      allowedFileCheck: async (p: string) => ({ path: p }),
      sendFileToMachine: async (opts: Parameters<NonNullable<Parameters<typeof deliverQuickCollabPayload>[1]>['sendFileToMachine']>[0]) => {
        transferCalls += 1;
        seenAllowHttpRelay.push(opts.allowHttpRelay);
        return {
          size: 99,
          attachmentId: 'att_reply_1',
          transport: 'direct' as const,
          remotePath: '/host/uploads/att_reply_1/chart.png',
        };
      },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        postAttempts += 1;
        postedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (postAttempts === 1) {
          return new Response('transient', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      mirrorRetryDelaysMs: [10],
    };

    handleQuickCollabTimelineEvent({
      sessionId: 'deck_b_brain',
      type: 'user.message',
      payload: { clientMessageId: 'disp-1' },
      ts: now,
    } as never, deps);
    handleQuickCollabTimelineEvent({
      sessionId: 'deck_b_brain',
      type: 'assistant.text',
      payload: { text: '#1:(/b/local/chart.png) done' },
      ts: now + 1,
    } as never, deps);
    handleQuickCollabTimelineEvent({
      sessionId: 'deck_b_brain',
      type: 'session.state',
      payload: { state: 'idle' },
      ts: now + 2,
    } as never, deps);

    await vi.waitFor(() => {
      expect(postAttempts).toBe(2);
    }, { timeout: 2_000 });

    expect(transferCalls).toBe(1);
    expect(seenAllowHttpRelay).toEqual([false]);
    expect(postedBodies[0]?.replyText).toBe('#1:(/host/uploads/att_reply_1/chart.png) done');
    expect(postedBodies[1]?.replyText).toBe('#1:(/host/uploads/att_reply_1/chart.png) done');
  });

  it('materializeQuickCollabInboundAttachments pulls via P2P/R2 with allowHttpRelay=false, sanitizes filename, and rewrites body', async () => {
    const fetchCalls: Array<Record<string, unknown>> = [];
    const res = await materializeQuickCollabInboundAttachments({
      body: '#1:(/host/uploads/att_host_1/shot(1).png) inspect this',
      messageId: 'qcm_in_1',
      originServerId: 'srv-host',
      selfServerId: 'srv-b',
      targetSessionName: 'deck_b_brain',
      originAttachments: [{
        seq: 1,
        path: '/host/uploads/att_host_1/shot(1).png',
        name: '../../evil(1).png',
        attachmentId: 'att_host_1',
      }],
      loadCredential: async () => makeCred('srv-b'),
      prepareDestination: async (safeName, storageId) => `/local/uploads/${storageId}/${safeName}`,
      fetchFileFromMachine: async (opts) => {
        fetchCalls.push(opts as unknown as Record<string, unknown>);
        return {
          size: 1234,
          attachmentId: 'att_host_1',
          transport: 'r2_relay',
          destinationPath: opts.destinationPath,
        };
      },
      finalizeUploadedFile: async (params) => ({
        id: params.filename,
        source: 'upload',
        serverId: 'srv-b',
        daemonPath: params.resolved,
        originalName: params.originalName,
        size: params.size,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        downloadable: true,
      }),
    });

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.allowHttpRelay).toBe(false);
    expect(fetchCalls[0]?.targetServerId).toBe('srv-host');
    expect(fetchCalls[0]?.sourceAttachmentId).toBe('att_host_1');
    expect(res.failed).toEqual([]);
    expect(res.pulled).toHaveLength(1);
    expect(res.pulled[0]?.localPath).toMatch(/^\/local\/uploads\/[a-f0-9]{32}\/evil_1\.png$/);
    expect(res.body).toBe(`#1:(${res.pulled[0]!.localPath}) inspect this`);
  });

  it('deliverQuickCollabPayload gracefully delivers text even when inbound pull fails (no HTTP relay fallback)', async () => {
    const dispatchedTexts: string[] = [];
    const targetSession = { name: 'deck_b_brain', label: 'b' } as SessionRecord;
    const outcome = await deliverQuickCollabPayload(
      {
        messageId: 'qcm_in_fail',
        correlationId: 'qcc_in_fail',
        originServerId: 'srv-host',
        originServerName: 'host',
        originSessionKey: 'deck_host_brain',
        originAlias: 'host',
        targetServerId: 'srv-b',
        targetSessionKey: 'deck_b_brain',
        targetKind: 'main',
        targetAlias: 'b',
        body: '#1:(/host/uploads/a1/doc.pdf) please check',
        originAttachments: [{ seq: 1, path: '/host/uploads/a1/doc.pdf', name: 'doc.pdf', attachmentId: 'att_a1' }],
        hopCount: 1,
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
      },
      {
        getSession: () => targetSession,
        loadCredential: async () => makeCred('srv-b'),
        prepareInboundDestination: async (safeName, id) => `/tmp/nonexistent-qc-test-${id}-${safeName}`,
        fetchFileFromMachine: async (opts) => {
          expect(opts.allowHttpRelay).toBe(false);
          throw new Error('direct_unreachable; r2 relay disabled; http_relay_disabled');
        },
        dispatchMessage: async (_target, text) => {
          dispatchedTexts.push(text);
          return 'sent';
        },
        fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
      },
    );

    expect(outcome).toBe('delivered');
    expect(dispatchedTexts).toHaveLength(1);
    expect(dispatchedTexts[0]).toContain('please check');
  });
});
