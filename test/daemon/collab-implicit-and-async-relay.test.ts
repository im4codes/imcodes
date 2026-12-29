import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COLLAB_ATTACHMENT_RELAY_LIMITS } from '../../shared/cross-server-collab.js';
import { FILE_TRANSFER_LIMITS } from '../../shared/transport/file-transfer.js';
import {
  __resetCollabAsyncRelayStateForTests,
  getActiveCollabAsyncRelayJobsCount,
  sanitizeAsyncRelayFailure,
} from '../../src/daemon/collab-attachment-async-relay.js';
import {
  hasPotentialLocalAttachmentRefs,
  relayCollabSendAttachments,
  relayMessageAttachmentsToServer,
} from '../../src/daemon/collab-attachment-relay.js';
import { scanImplicitLocalAttachmentReferences } from '../../src/daemon/collab-implicit-path-scanner.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';

describe('collab implicit path scanning and async tiered relay', () => {
  const tempDirs: string[] = [];
  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    __resetCollabAsyncRelayStateForTests();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    vi.restoreAllMocks();
  });

  it('auto-scans Markdown links/images, inline backtick paths, and bare rooted paths while skipping code blocks, URLs, and relative paths', () => {
    const msg = [
      'See [report](/tmp/report.pdf) and ![shot](</tmp/my dir/测试 (1).png>)',
      'Backtick `/tmp/data file.csv` and `~/Downloads/out.zip` and `file:///tmp/vid.mp4`',
      'Bare /tmp/plain.log and C:\\Users\\k\\notes.txt',
      'Skip https://example.com/a.png http://localhost:3000/b.png mailto:a@b.com //cdn.example.com/c.png \\\\srv\\share\\d.txt',
      'Skip ./rel.png ../up.png sub/dir.ts bare.txt `[not-a-path](/tmp/ignored-md.png)`',
      '```bash',
      '/tmp/fenced.png',
      '[fenced](/tmp/fenced-link.pdf)',
      '```',
      '~~~txt',
      '`/tmp/tilde-fenced.log`',
      '~~~',
    ].join('\n');

    const refs = scanImplicitLocalAttachmentReferences(msg);
    expect(refs.map((r) => [r.kind, r.normalizedPath])).toEqual([
      ['markdown', '/tmp/report.pdf'],
      ['markdown', '/tmp/my dir/测试 (1).png'],
      ['backtick', '/tmp/data file.csv'],
      ['backtick', '~/Downloads/out.zip'],
      ['backtick', '/tmp/vid.mp4'],
      ['bare', '/tmp/plain.log'],
      ['bare', 'C:\\Users\\k\\notes.txt'],
    ]);

    expect(hasPotentialLocalAttachmentRefs('plain chat message')).toBe(false);
    expect(hasPotentialLocalAttachmentRefs('visit https://example.com/foo.png')).toBe(false);
    expect(hasPotentialLocalAttachmentRefs('```sh\n/tmp/only-fenced.png\n```')).toBe(false);
    expect(hasPotentialLocalAttachmentRefs('relative ./foo.png and docs/bar.md')).toBe(false);
    expect(hasPotentialLocalAttachmentRefs('See [report](/tmp/report.pdf)')).toBe(true);
    expect(hasPotentialLocalAttachmentRefs('Check `/tmp/out.log`')).toBe(true);
    expect(hasPotentialLocalAttachmentRefs('Found /tmp/crash.txt!')).toBe(true);
  });

  it('deduplicates across #N, files[], Markdown, backticks, bare paths, and symlinks; rewrites all occurrences once', async () => {
    const dir = makeTempDir('collab-implicit-dedup-');
    const realFile = join(dir, '测试 报告.pdf');
    const linkAlias = join(dir, 'alias.pdf');
    const missingRemote = join(dir, 'only-on-remote.log');
    const subDir = join(dir, 'folder.d');
    writeFileSync(realFile, 'PDF-DATA');
    symlinkSync(realFile, linkAlias);
    mkdirSync(subDir);

    const sendFile = vi.fn(async () => ({
      remotePath: '/remote/uploads/测试 报告.pdf',
      attachmentId: 'att-pdf',
      size: 8,
      transport: 'direct',
    }));

    const message = [
      `Tagged #1:(${realFile})`,
      `Link [报告](<${realFile}>) and symlink [link](${linkAlias})`,
      `Code \`${realFile}\` and bare ${realFile}`,
      `Missing ${missingRemote} and dir ${subDir}`,
    ].join('\n');

    const res = await relayMessageAttachmentsToServer({
      message,
      files: [realFile],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      allowedFileCheck: async (p) => {
        if (p === missingRemote || p === subDir) return null;
        return { path: realFile, size: 8 };
      },
      sendFile,
    });

    expect(sendFile).toHaveBeenCalledTimes(1);
    expect(res.relayed).toHaveLength(1);
    expect(res.failed).toEqual([]);
    expect(res.deferred).toEqual([]);
    expect(res.message).toBe([
      'Tagged #1:(/remote/uploads/测试 报告.pdf)',
      'Link [报告](</remote/uploads/测试 报告.pdf>) and symlink [link](</remote/uploads/测试 报告.pdf>)',
      'Code `/remote/uploads/测试 报告.pdf` and bare /remote/uploads/测试 报告.pdf',
      `Missing ${missingRemote} and dir ${subDir}`,
    ].join('\n'));
  });

  it('silently skips missing/rejected implicit paths with zero resolveTargetServerId or sendFile calls', async () => {
    const resolveTargetServerId = vi.fn(async () => 'srv-b');
    const sendFile = vi.fn();
    const res = await relayMessageAttachmentsToServer({
      message: 'Please check [remote](/remote/only/file.png), `/remote/a.log`, and /remote/b.txt',
      sourceServerId: 'srv-a',
      resolveTargetServerId,
      allowedFileCheck: async () => null,
      sendFile,
    });
    expect(res.relayed).toEqual([]);
    expect(res.failed).toEqual([]);
    expect(res.deferred).toEqual([]);
    expect(resolveTargetServerId).not.toHaveBeenCalled();
    expect(sendFile).not.toHaveBeenCalled();
    expect(res.message).toBe('Please check [remote](/remote/only/file.png), `/remote/a.log`, and /remote/b.txt');
  });

  it('tiers files by size: 25 MiB sync, >25 MiB async, >50 MiB total defers overflow, >MAX_FILE_SIZE fails explicit only', async () => {
    const MiB = 1024 * 1024;
    const f25 = '/tmp/exact25.bin';
    const f26 = '/tmp/over25.bin';
    const f20a = '/tmp/twenty-a.bin';
    const f20b = '/tmp/twenty-b.bin';
    const f15 = '/tmp/fifteen.bin';
    const fHugeExplicit = '/tmp/huge-explicit.bin';
    const fHugeImplicit = '/tmp/huge-implicit.bin';

    const sizes = new Map<string, number>([
      [f25, COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES],
      [f26, COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 1],
      [f20a, 20 * MiB],
      [f20b, 20 * MiB],
      [f15, 15 * MiB],
      [fHugeExplicit, FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1],
      [fHugeImplicit, FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1],
    ]);

    const followUps: string[] = [];
    let releaseAsync!: () => void;
    const asyncGate = new Promise<void>((r) => { releaseAsync = r; });

    const sendFile = vi.fn(async (src: string) => {
      if (src === f26 || src === f15) {
        await asyncGate;
        return {
          remotePath: `/remote/${src.split('/').pop()}`,
          attachmentId: `att-${src}`,
          size: sizes.get(src)!,
          transport: 'r2_relay',
        };
      }
      return {
        remotePath: `/remote/${src.split('/').pop()}`,
        attachmentId: `att-${src}`,
        size: sizes.get(src)!,
        transport: 'direct',
      };
    });

    // 1. Exact 25 MiB stays sync; 25 MiB + 1 defers non-blockingly.
    const r1 = await relayMessageAttachmentsToServer({
      message: `Sync ${f25} and async [big](${f26})`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      allowedFileCheck: async (p) => ({ path: p, size: sizes.get(p) ?? 0 }),
      sendFile,
      deliverAsyncFollowUp: async (msg) => { followUps.push(msg); },
    });
    expect(r1.relayed.map((x) => x.sourcePath)).toEqual([f25]);
    expect(r1.deferred).toMatchObject([{ sourcePath: f26, mode: 'async', reason: 'size_limit' }]);
    expect(r1.message).toContain('Sync /remote/exact25.bin and async [background transfer in progress: over25.bin (25.0 MiB)');
    expect(r1.message).not.toContain(f26);

    // 2. Cumulative 50 MiB budget: 20 + 20 sync, next 15 deferred (total_size_limit).
    const r2 = await relayMessageAttachmentsToServer({
      message: `A ${f20a} B ${f20b} C ${f15}`,
      files: [fHugeExplicit],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      allowedFileCheck: async (p) => ({ path: p, size: sizes.get(p) ?? 0 }),
      sendFile,
      deliverAsyncFollowUp: async (msg) => { followUps.push(msg); },
    });
    expect(r2.relayed.map((x) => x.sourcePath)).toEqual([f20a, f20b]);
    expect(r2.deferred).toMatchObject([{ sourcePath: f15, mode: 'async', reason: 'total_size_limit' }]);
    expect(r2.failed).toEqual([{ sourcePath: fHugeExplicit, reason: 'file_too_large' }]);

    // 3. Implicit > MAX_FILE_SIZE is silently skipped.
    const r3 = await relayMessageAttachmentsToServer({
      message: `Skip ${fHugeImplicit}`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      allowedFileCheck: async (p) => ({ path: p, size: sizes.get(p) ?? 0 }),
      sendFile,
      deliverAsyncFollowUp: async (msg) => { followUps.push(msg); },
    });
    expect(r3.relayed).toEqual([]);
    expect(r3.deferred).toEqual([]);
    expect(r3.failed).toEqual([]);

    releaseAsync();
    await vi.waitFor(() => expect(followUps).toHaveLength(2));
    expect(followUps.some((m) => m.includes('/remote/over25.bin') && m.includes('via r2_relay'))).toBe(true);
    expect(followUps.some((m) => m.includes('/remote/fifteen.bin') && m.includes('via r2_relay'))).toBe(true);
  });

  it('enforces ASYNC_MAX_INFLIGHT_JOBS cap fail-closed and sanitizes failure follow-ups', async () => {
    const cap = COLLAB_ATTACHMENT_RELAY_LIMITS.ASYNC_MAX_INFLIGHT_JOBS;
    const resolvers: Array<() => void> = [];
    const followUps: string[] = [];

    for (let i = 0; i < cap; i += 1) {
      const p = `/tmp/job-${i}.bin`;
      const res = await relayMessageAttachmentsToServer({
        message: `Send ${p}`,
        sourceServerId: 'srv-a',
        targetServerId: 'srv-b',
        allowedFileCheck: async (x) => ({ path: x, size: COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 10 }),
        sendFile: async () => {
          await new Promise<void>((r) => { resolvers.push(r); });
          throw new Error('upstream failed Bearer secret_token_123\nline2');
        },
        deliverAsyncFollowUp: async (msg) => { followUps.push(msg); },
      });
      expect(res.deferred).toHaveLength(1);
    }
    expect(getActiveCollabAsyncRelayJobsCount()).toBe(cap);

    const overflowPath = '/tmp/job-overflow.bin';
    const overflow = await relayMessageAttachmentsToServer({
      message: `Send ${overflowPath}`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      allowedFileCheck: async (x) => ({ path: x, size: COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 10 }),
      sendFile: async () => ({ remotePath: '/remote/x', attachmentId: 'x', size: 1, transport: 'direct' }),
      deliverAsyncFollowUp: async (msg) => { followUps.push(msg); },
    });
    expect(overflow.deferred).toEqual([]);
    expect(overflow.failed).toEqual([{ sourcePath: overflowPath, reason: 'async_queue_full' }]);
    expect(overflow.message).toBe(`Send ${overflowPath}`);

    for (const r of resolvers) r();
    await vi.waitFor(() => expect(followUps).toHaveLength(cap));
    expect(getActiveCollabAsyncRelayJobsCount()).toBe(0);
    expect(followUps[0]).toContain('[Attachment transfer failed]');
    expect(followUps[0]).toContain('Bearer [redacted]');
    expect(followUps[0]).not.toContain('secret_token_123');
    expect(sanitizeAsyncRelayFailure(new Error('Bearer abc.def\r\nboom'))).toBe('Bearer [redacted] boom');
  });

  it('passes fallbackToR2OnDirectTargetForbidden=true and allowHttpRelay=false from relayCollabSendAttachments', async () => {
    const dir = makeTempDir('collab-relay-opts-');
    const file = join(dir, 'doc.pdf');
    writeFileSync(file, 'hello');
    const sendFileToMachine = vi.fn(async () => ({
      remotePath: '/remote/doc.pdf',
      attachmentId: 'att-1',
      size: 5,
      transport: 'r2_relay' as const,
    }));

    const res = await relayCollabSendAttachments({
      targetServer: 'srv-b',
      targetServerId: 'srv-b',
      message: `Review [doc.pdf](${file})`,
      loadCredential: async () => ({ serverUrl: 'https://srv.invalid', serverId: 'srv-a', token: 'tok' }),
      sendFileToMachine,
    });
    expect(res.message).toBe('Review [doc.pdf](/remote/doc.pdf)');
    expect(sendFileToMachine).toHaveBeenCalledWith(expect.objectContaining({
      allowHttpRelay: false,
      fallbackToR2OnDirectTargetForbidden: true,
    }));
  });

  it('isolates quick_collab_send all=true async follow-ups per target server and threadId', async () => {
    const bigFile = '/tmp/big-video.mp4';
    const bigSize = COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 1024;
    const sentBodies: Array<Record<string, unknown>> = [];
    const resolvers = new Map<string, () => void>();

    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_host_brain', role: 'brain' },
      {
        quickCollabDeps: {
          list: vi.fn(async () => ({
            agents: [
              { id: 'a1', targetServerId: 'srv-b', targetSessionKey: 'deck_b_w1', effectiveAlias: 'b1', missing: false },
              { id: 'a2', targetServerId: 'srv-b', targetSessionKey: 'deck_b_w2', effectiveAlias: 'b2', missing: false },
              { id: 'a3', targetServerId: 'srv-c', targetSessionKey: 'deck_c_w1', effectiveAlias: 'c1', missing: false },
            ] as never[],
          })),
          send: vi.fn(async (params) => {
            sentBodies.push(params as unknown as Record<string, unknown>);
            return {
              threadId: params.threadId ?? 'qct_created',
              messageId: `msg-${sentBodies.length}`,
              correlationId: 'corr-1',
            };
          }),
          daemonDeps: {
            loadCredential: async () => ({ serverUrl: 'https://app.invalid', serverId: 'srv-host', token: 'tok' }),
            allowedFileCheck: async (p) => (p === bigFile ? { path: bigFile, size: bigSize } : null),
            sendFileToMachine: vi.fn(async (opts) => {
              await new Promise<void>((r) => { resolvers.set(opts.targetServerId, r); });
              return {
                remotePath: `/remote-${opts.targetServerId}/big-video.mp4`,
                attachmentId: `att-${opts.targetServerId}`,
                size: bigSize,
                transport: 'direct' as const,
              };
            }),
          },
        },
      } as never,
    );

    const parsed = await handlers.quick_collab_send({ all: true, message: `Watch ${bigFile}` }) as {
      status?: string;
      deferredAttachments?: unknown[];
    };
    expect(parsed.status).toBe('ok');
    expect(parsed.deferredAttachments).toHaveLength(2);
    expect(sentBodies).toHaveLength(1);
    const mainBodyByServer = sentBodies[0]!.bodyByServer as Record<string, string>;
    expect(mainBodyByServer['srv-b']).toContain('[background transfer in progress: big-video.mp4');
    expect(mainBodyByServer['srv-c']).toContain('[background transfer in progress: big-video.mp4');

    // Finish ONLY srv-b first: only b1 and b2 receive the follow-up (never c1).
    await vi.waitFor(() => expect(resolvers.has('srv-b')).toBe(true));
    resolvers.get('srv-b')!();
    await vi.waitFor(() => expect(sentBodies).toHaveLength(3));
    expect(sentBodies.slice(1).map((b) => [b.targetServerId, b.targetSessionKey, b.threadId, b.wakeHostOnReply])).toEqual([
      ['srv-b', 'deck_b_w1', 'qct_created', false],
      ['srv-b', 'deck_b_w2', 'qct_created', false],
    ]);
    expect(String(sentBodies[1]!.message)).toContain('/remote-srv-b/big-video.mp4');

    // Finish srv-c: only c1 receives srv-c's path.
    await vi.waitFor(() => expect(resolvers.has('srv-c')).toBe(true));
    resolvers.get('srv-c')!();
    await vi.waitFor(() => expect(sentBodies).toHaveLength(4));
    expect([sentBodies[3]!.targetServerId, sentBodies[3]!.targetSessionKey, sentBodies[3]!.threadId, sentBodies[3]!.wakeHostOnReply]).toEqual([
      'srv-c', 'deck_c_w1', 'qct_created', false,
    ]);
    expect(String(sentBodies[3]!.message)).toContain('/remote-srv-c/big-video.mp4');
  });
});
