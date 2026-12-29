import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
import { QUICK_COLLAB_LIMITS } from '../../shared/quick-collab-agents.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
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
    expect(call.message).toBe('#1:(/host/f1.png)\n#2:(/host/f2.png)\n#3:(/host/f3.png)\n\nPlease review');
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

  it('materializeQuickCollabInboundAttachments rewrites unbalanced paren + space filename in-place without duplicating #1:', async () => {
    const res = await materializeQuickCollabInboundAttachments({
      body: '#1:(/host/uploads/abc/shot) 1.png) inspect',
      messageId: 'qcm_in_paren',
      originServerId: 'srv-host',
      selfServerId: 'srv-b',
      targetSessionName: 'deck_b_brain',
      originAttachments: [{
        seq: 1,
        path: '/host/uploads/abc/shot) 1.png',
        name: 'shot) 1.png',
        attachmentId: 'att_paren_1',
      }],
      loadCredential: async () => makeCred('srv-b'),
      prepareDestination: async (safeName, storageId) => `/local/uploads/${storageId}/${safeName}`,
      fetchFileFromMachine: async (opts) => ({
        size: 512,
        attachmentId: 'att_paren_1',
        transport: 'r2_relay',
        destinationPath: opts.destinationPath,
      }),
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

    expect(res.failed).toEqual([]);
    expect(res.pulled).toHaveLength(1);
    expect(res.body.match(/#1:\(/g)).toHaveLength(1);
    expect(res.body).toBe(`#1:(${res.pulled[0]!.localPath}) inspect`);
  });

  it('quick_collab_send includes MCP files[] in same-server host message with zero transfers and surfaces validation failures', async () => {
    const seenSendCalls: Array<Record<string, unknown>> = [];
    const seenTransfers: number[] = [];
    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain', role: 'brain' },
      {
        quickCollabDeps: {
          send: async (params) => {
            seenSendCalls.push(params as unknown as Record<string, unknown>);
            return { correlationId: 'qcc_local_1', deliveryStatus: 'delivered' };
          },
          daemonDeps: {
            loadCredential: async () => makeCred('srv-host'),
            allowedFileCheck: async (p) => ({ path: p }),
            sendFileToMachine: async () => {
              seenTransfers.push(1);
              throw new Error('must_not_transfer_same_server');
            },
          },
        },
      },
    );

    const res = await handlers.quick_collab_send({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_peer_brain',
      message: 'look',
      files: ['/host/f1.png'],
    }) as Record<string, unknown>;

    expect(res.status).toBe('ok');
    expect(seenTransfers).toHaveLength(0);
    expect(seenSendCalls).toHaveLength(1);
    expect(seenSendCalls[0]?.message).toBe('#1:(/host/f1.png)\n\nlook');
    expect(seenSendCalls[0]?.bodyByServer).toBeUndefined();

    const failHandlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain', role: 'brain' },
      {
        quickCollabDeps: {
          send: async (params) => {
            seenSendCalls.push(params as unknown as Record<string, unknown>);
            return { correlationId: 'qcc_local_2', deliveryStatus: 'delivered' };
          },
          daemonDeps: {
            loadCredential: async () => makeCred('srv-host'),
            allowedFileCheck: async () => null,
          },
        },
      },
    );
    const failRes = await failHandlers.quick_collab_send({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_peer_brain',
      message: 'look',
      files: ['/host/denied.png'],
    }) as Record<string, unknown>;

    expect(failRes.status).toBe('ok');
    expect(failRes.failedAttachments).toEqual([
      { sourcePath: '/host/denied.png', reason: 'file_not_allowed' },
    ]);
    expect(seenSendCalls[1]?.message).toBe('look');
  });

  it('quick_collab_send populates host message and remote bodyByServer separately on mixed broadcast with deduplication and byte-limit guard', async () => {
    const seenSendCalls: Array<Record<string, unknown>> = [];
    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain', role: 'brain' },
      {
        quickCollabDeps: {
          list: async () => ({
            agents: [
              {
                id: 'local-1',
                hostServerId: 'srv-host',
                hostSessionKey: 'deck_app_brain',
                targetServerId: 'srv-host',
                targetSessionKey: 'deck_local_brain',
                targetKind: 'main' as const,
                effectiveAlias: 'local',
                defaultName: 'local',
                serverName: 'host',
                online: true,
                missing: false,
                sortOrder: 0,
              },
              {
                id: 'remote-1',
                hostServerId: 'srv-host',
                hostSessionKey: 'deck_app_brain',
                targetServerId: 'srv-r1',
                targetSessionKey: 'deck_r1_brain',
                targetKind: 'main' as const,
                effectiveAlias: 'r1',
                defaultName: 'r1',
                serverName: 'r1',
                online: true,
                missing: false,
                sortOrder: 1,
              },
            ],
          }),
          send: async (params) => {
            seenSendCalls.push(params as unknown as Record<string, unknown>);
            return { correlationId: 'qcc_mixed_1', deliveryStatus: 'delivered' };
          },
          daemonDeps: {
            loadCredential: async () => makeCred('srv-host'),
            allowedFileCheck: async (p) => ({ path: p }),
            sendFileToMachine: async (opts) => ({
              size: 12,
              attachmentId: `att_${opts.sourcePath.split('/').pop()}`,
              transport: 'r2_relay',
              remotePath: `/remote/${opts.sourcePath.split('/').pop()}`,
            }),
          },
        },
      },
    );

    const res = await handlers.quick_collab_send({
      all: true,
      message: '#1:(/host/f1.png) Please review',
      files: ['/host/f1.png', '/host/f2.png'],
    }) as Record<string, unknown>;

    expect(res.status).toBe('ok');
    expect(seenSendCalls).toHaveLength(1);
    const call = seenSendCalls[0]!;
    expect(call.message).toBe('#2:(/host/f2.png)\n\n#1:(/host/f1.png) Please review');
    expect((call.message as string).match(/\/host\/f1\.png/g)).toHaveLength(1);
    const remoteBody = (call.bodyByServer as Record<string, string>)['srv-r1']!;
    expect(remoteBody).toContain('#1:(/remote/f1.png)');
    expect(remoteBody).toContain('#2:(/remote/f2.png)');
    expect(remoteBody).not.toContain('/host/f1.png');
    expect(remoteBody).not.toContain('/host/f2.png');

    // Byte-limit guard when prepending host attachment paths pushes hostMessage over MAX_BODY_BYTES.
    const nearLimit = 'x'.repeat(QUICK_COLLAB_LIMITS.MAX_BODY_BYTES - 4);
    const tooBigRes = await handlers.quick_collab_send({
      all: true,
      message: nearLimit,
      files: ['/host/f1.png'],
    }) as Record<string, unknown>;

    expect(tooBigRes.status).toBe('error');
    expect(tooBigRes.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
    expect(seenSendCalls).toHaveLength(1);
  });

  it('quick_collab_send rejects all=true attachment broadcasts when roster is empty or all members are missing', async () => {
    const emptySend = vi.fn(async () => ({ correlationId: 'should-not-run', deliveryStatus: 'delivered' as const }));
    const emptyHandlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain', role: 'brain' },
      {
        quickCollabDeps: {
          list: async () => ({ agents: [] }),
          send: emptySend,
          daemonDeps: {
            loadCredential: async () => makeCred('srv-host'),
            allowedFileCheck: async (p) => ({ path: p }),
          },
        },
      },
    );

    const emptyRes = await emptyHandlers.quick_collab_send({
      all: true,
      message: 'review',
      files: ['/host/a.png'],
    }) as Record<string, unknown>;
    expect(emptyRes.status).toBe('error');
    expect(emptyRes.reason).toBe(MCP_ERROR_REASONS.MACHINE_NOT_FOUND);
    expect(emptySend).not.toHaveBeenCalled();

    const missingSend = vi.fn(async () => ({ correlationId: 'should-not-run', deliveryStatus: 'delivered' as const }));
    const missingHandlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain', role: 'brain' },
      {
        quickCollabDeps: {
          list: async () => ({
            agents: [{
              id: 'dead-1',
              hostServerId: 'srv-host',
              hostSessionKey: 'deck_app_brain',
              targetServerId: 'srv-dead',
              targetSessionKey: 'deck_dead_brain',
              targetKind: 'main' as const,
              effectiveAlias: 'dead',
              defaultName: 'dead',
              serverName: 'dead',
              online: false,
              missing: true,
              sortOrder: 0,
            }],
          }),
          send: missingSend,
          daemonDeps: {
            loadCredential: async () => makeCred('srv-host'),
            allowedFileCheck: async (p) => ({ path: p }),
          },
        },
      },
    );

    const missingRes = await missingHandlers.quick_collab_send({
      all: true,
      message: '#1:(/host/a.png) review',
    }) as Record<string, unknown>;
    expect(missingRes.status).toBe('error');
    expect(missingRes.reason).toBe(MCP_ERROR_REASONS.MACHINE_NOT_FOUND);
    expect(missingSend).not.toHaveBeenCalled();
  });

  it('quick_collab_send creates a persistent paren-safe managed upload alias for paren+space files[] on same-server and mixed broadcasts', async () => {
    const prevImcodesHome = process.env.IMCODES_HOME;
    const tempHome = await mkdtemp(join(tmpdir(), 'imcodes-qc-alias-home-'));
    const srcDir = await mkdtemp(join(tmpdir(), 'imcodes-qc-alias-src-'));
    const parenFile = join(srcDir, 'shot (1).png');
    await writeFile(parenFile, 'png-paren-bytes', 'utf8');
    const srcStat = await stat(parenFile);
    process.env.IMCODES_HOME = tempHome;
    try {
      const seenSameServer: Array<Record<string, unknown>> = [];
      const sameServerHandlers = createMemoryMcpToolHandlers(
        { sessionName: 'deck_app_brain', role: 'brain' },
        {
          quickCollabDeps: {
            send: async (params) => {
              seenSameServer.push(params as unknown as Record<string, unknown>);
              return { correlationId: 'qcc_alias_same', deliveryStatus: 'delivered' };
            },
            daemonDeps: {
              loadCredential: async () => makeCred('srv-host'),
              allowedFileCheck: async (p) => ({ path: p }),
              sendFileToMachine: async () => {
                throw new Error('must_not_transfer_same_server');
              },
            },
          },
        },
      );

      const sameRes = await sameServerHandlers.quick_collab_send({
        targetServerId: 'srv-host',
        targetSessionKey: 'deck_peer_brain',
        message: 'look',
        files: [parenFile],
      }) as Record<string, unknown>;

      expect(sameRes.status).toBe('ok');
      expect(sameRes.failedAttachments).toBeUndefined();
      const sameMsg = String(seenSameServer[0]?.message ?? '');
      const sameMatch = sameMsg.match(/^#1:\(([^)\r\n]+)\)\n\nlook$/);
      expect(sameMatch).not.toBeNull();
      const aliasPath = sameMatch![1]!;
      expect(aliasPath.startsWith(join(tempHome, 'uploads'))).toBe(true);
      expect(aliasPath).not.toMatch(/[()\r\n]/);
      expect(await readFile(aliasPath, 'utf8')).toBe('png-paren-bytes');
      const aliasStat = await stat(aliasPath);
      expect(aliasStat.ino).toBe(srcStat.ino);

      const seenMixed: Array<Record<string, unknown>> = [];
      const mixedHandlers = createMemoryMcpToolHandlers(
        { sessionName: 'deck_app_brain', role: 'brain' },
        {
          quickCollabDeps: {
            list: async () => ({
              agents: [
                {
                  id: 'local-1',
                  hostServerId: 'srv-host',
                  hostSessionKey: 'deck_app_brain',
                  targetServerId: 'srv-host',
                  targetSessionKey: 'deck_local_brain',
                  targetKind: 'main' as const,
                  effectiveAlias: 'local',
                  defaultName: 'local',
                  serverName: 'host',
                  online: true,
                  missing: false,
                  sortOrder: 0,
                },
                {
                  id: 'remote-1',
                  hostServerId: 'srv-host',
                  hostSessionKey: 'deck_app_brain',
                  targetServerId: 'srv-r1',
                  targetSessionKey: 'deck_r1_brain',
                  targetKind: 'main' as const,
                  effectiveAlias: 'r1',
                  defaultName: 'r1',
                  serverName: 'r1',
                  online: true,
                  missing: false,
                  sortOrder: 1,
                },
              ],
            }),
            send: async (params) => {
              seenMixed.push(params as unknown as Record<string, unknown>);
              return { correlationId: 'qcc_alias_mixed', deliveryStatus: 'delivered' };
            },
            daemonDeps: {
              loadCredential: async () => makeCred('srv-host'),
              allowedFileCheck: async (p) => ({ path: p }),
              sendFileToMachine: async () => ({
                size: 15,
                attachmentId: 'att_remote_paren',
                transport: 'r2_relay',
                remotePath: '/remote/shot_1.png',
              }),
            },
          },
        },
      );

      const mixedRes = await mixedHandlers.quick_collab_send({
        all: true,
        message: 'Please review',
        files: [parenFile],
      }) as Record<string, unknown>;

      expect(mixedRes.status).toBe('ok');
      expect(mixedRes.failedAttachments).toBeUndefined();
      const mixedCall = seenMixed[0]!;
      const mixedHostMsg = String(mixedCall.message ?? '');
      const mixedMatch = mixedHostMsg.match(/^#1:\(([^)\r\n]+)\)\n\nPlease review$/);
      expect(mixedMatch).not.toBeNull();
      expect(await readFile(mixedMatch![1]!, 'utf8')).toBe('png-paren-bytes');
      expect((mixedCall.bodyByServer as Record<string, string>)['srv-r1']).toBe('#1:(/remote/shot_1.png)\n\nPlease review');

      // Mixed broadcast must preserve local failures even when remote relay succeeds.
      const parenHome = await mkdtemp(join(tmpdir(), 'imcodes-qc-paren(home)-'));
      process.env.IMCODES_HOME = parenHome;
      try {
        const preservedRes = await mixedHandlers.quick_collab_send({
          all: true,
          message: 'Please review',
          files: [parenFile],
        }) as Record<string, unknown>;

        expect(preservedRes.status).toBe('ok');
        expect((preservedRes.relayedAttachments as Array<unknown>)?.length).toBe(1);
        expect(preservedRes.failedAttachments).toEqual([
          { sourcePath: parenFile, reason: 'local_path_unrepresentable' },
        ]);
      } finally {
        await rm(parenHome, { recursive: true, force: true });
      }
    } finally {
      if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevImcodesHome;
      await rm(tempHome, { recursive: true, force: true });
      await rm(srcDir, { recursive: true, force: true });
    }
  });
});
