import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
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
  createConcurrencyLimiter,
  hasPotentialLocalAttachmentRefs,
  relayCollabSendAttachments,
  relayMessageAttachmentsToServer,
} from '../../src/daemon/collab-attachment-relay.js';
import { scanImplicitLocalAttachmentReferences } from '../../src/daemon/collab-implicit-path-scanner.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import {
  __resetQuickCollabDaemonStateForTests,
  deliverQuickCollabPayload,
  handleQuickCollabTimelineEvent,
} from '../../src/daemon/quick-collab.js';
import { QUICK_COLLAB_LIMITS } from '../../shared/quick-collab-agents.js';
import type { SessionRecord } from '../../src/store/session-store.js';

describe('collab implicit path scanning and async tiered relay', () => {
  const tempDirs: string[] = [];
  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    __resetCollabAsyncRelayStateForTests();
    __resetQuickCollabDaemonStateForTests();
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

    // 3. Verified implicit > MAX_FILE_SIZE is rejected explicitly with placeholder + failed[].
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
    expect(r3.failed).toEqual([{ sourcePath: fHugeImplicit, reason: 'file_too_large' }]);
    expect(r3.message).toContain('[attachment rejected: huge-implicit.bin');
    expect(r3.message).not.toContain(fHugeImplicit);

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
    expect(overflow.message).toContain('[attachment not sent: job-overflow.bin');
    expect(overflow.message).not.toContain(overflowPath);

    while (followUps.length < cap) {
      for (const r of resolvers.splice(0)) r();
      await new Promise((r) => setTimeout(r, 10));
    }
    await vi.waitFor(() => expect(getActiveCollabAsyncRelayJobsCount()).toBe(0));
    expect(followUps).toHaveLength(cap);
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

  it('counterexample (P0 #1): handles extensionless Markdown/backtick paths, outer parens, blockquote fences, and fake closing fences', () => {
    const msg = [
      'Extless [task](/tmp/README) and `/tmp/Makefile`',
      'Parens (/tmp/图 (1).png) and [see /tmp/a (2).pdf]',
      '> ```bash',
      '> /tmp/in-quote-fence.png',
      '> ```',
      '```sh',
      '/tmp/real-fenced.png',
      '```not-a-closing-fence',
      '/tmp/still-fenced.png',
      '```',
      '/tmp/after-fence.png',
    ].join('\n');

    const refs = scanImplicitLocalAttachmentReferences(msg);
    expect(refs.map((r) => [r.kind, r.normalizedPath])).toEqual([
      ['markdown', '/tmp/README'],
      ['backtick', '/tmp/Makefile'],
      ['bare', '/tmp/图 (1).png'],
      ['bare', '/tmp/a (2).pdf'],
      ['bare', '/tmp/after-fence.png'],
    ]);
  });

  it('counterexample (P0 #2): unreadable chmod 000 implicit file fails default preflight silently with zero target lookup or send', async () => {
    if (process.getuid?.() === 0) return;
    const dir = makeTempDir('collab-unreadable-');
    const secret = join(dir, 'locked.txt');
    writeFileSync(secret, 'hidden');
    chmodSync(secret, 0o000);
    try {
      const resolveTargetServerId = vi.fn(async () => 'srv-b');
      const sendFile = vi.fn();
      const res = await relayMessageAttachmentsToServer({
        message: `See [locked](${secret}) and \`${secret}\` and ${secret}`,
        sourceServerId: 'srv-a',
        resolveTargetServerId,
        sendFile,
      });
      expect(res.relayed).toEqual([]);
      expect(res.failed).toEqual([]);
      expect(res.deferred).toEqual([]);
      expect(resolveTargetServerId).not.toHaveBeenCalled();
      expect(sendFile).not.toHaveBeenCalled();
      expect(res.message).toBe(`See [locked](${secret}) and \`${secret}\` and ${secret}`);
    } finally {
      chmodSync(secret, 0o600);
    }
  });

  it('counterexample (P0 #3): enforces global MAX_CONCURRENCY=3 across async jobs and never starves foreground sync small files', async () => {
    const bigSize = COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 100;
    const smallSize = 100;
    let activeAsync = 0;
    let peakAsync = 0;
    const bigReleases: Array<() => void> = [];
    const followUps: string[] = [];

    const runWithOrWithoutSharedLimiter = async (withShared: boolean) => {
      activeAsync = 0;
      peakAsync = 0;
      bigReleases.length = 0;
      followUps.length = 0;
      const sharedLimiter = withShared ? createConcurrencyLimiter(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY) : undefined;
      const sendFile = vi.fn(async (src: string) => {
        if (src.includes('big-')) {
          activeAsync += 1;
          peakAsync = Math.max(peakAsync, activeAsync);
          await new Promise<void>((r) => { bigReleases.push(r); });
          activeAsync -= 1;
        }
        return { remotePath: `/remote/${src.split('/').pop()}`, attachmentId: src, size: src.includes('big-') ? bigSize : smallSize, transport: 'direct' };
      });
      const res = await relayMessageAttachmentsToServer({
        message: '/tmp/big-1.bin /tmp/big-2.bin /tmp/big-3.bin /tmp/big-4.bin /tmp/small.txt',
        sourceServerId: 'srv-a',
        targetServerId: 'srv-b',
        withTransferSlot: sharedLimiter,
        allowedFileCheck: async (p) => ({ path: p, size: p.includes('big-') ? bigSize : smallSize }),
        sendFile,
        deliverAsyncFollowUp: async (msg) => { followUps.push(msg); },
      });
      // Main message MUST return immediately with small.txt rewritten even though all 4 large files are hung.
      expect(res.relayed.map((x) => x.sourcePath)).toEqual(['/tmp/small.txt']);
      expect(res.message).toContain('/remote/small.txt');
      expect(res.deferred).toHaveLength(4);
      // Async jobs start right after sync returns, strictly capped at MAX_CONCURRENCY = 3.
      await vi.waitFor(() => expect(bigReleases.length).toBe(3));
      expect(peakAsync).toBeLessThanOrEqual(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY);
      expect(activeAsync).toBe(3);

      // Drain remaining jobs.
      while (followUps.length < 4) {
        const next = bigReleases.splice(0);
        for (const r of next) r();
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(peakAsync).toBeLessThanOrEqual(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY);
    };

    await runWithOrWithoutSharedLimiter(false);
    await runWithOrWithoutSharedLimiter(true);
  });

  it('counterexample (P0 #4): collab_send binds async follow-up explicitly to main response toSession and toServerId when targetSession is omitted', async () => {
    const bigSize = COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 2048;
    const sendCalls: Array<Record<string, unknown>> = [];
    let releaseBig!: () => void;

    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_src_brain', role: 'brain' },
      {
        collabDeps: {
          listTargets: async () => ({
            servers: [{ serverId: 'srv-target-real', serverName: 'mini', online: true }],
          } as never),
          sendMessage: async (params) => {
            sendCalls.push(params as unknown as Record<string, unknown>);
            return {
              status: 'dispatched',
              messageId: `m-${sendCalls.length}`,
              correlationId: 'corr-bound',
              toServerId: 'srv-target-real',
              toSession: 'deck_resolved_brain',
            };
          },
          clientDeps: {
            loadCredential: async () => ({ serverUrl: 'https://app.invalid', serverId: 'srv-src', token: 'tok' }),
          },
          sendFileToMachine: async () => {
            await new Promise<void>((r) => { releaseBig = r; });
            return { remotePath: '/remote/implicit-target.bin', attachmentId: 'att-b', size: bigSize, transport: 'r2_relay' };
          },
        },
      } as never,
    );

    const dir = makeTempDir('collab-p04-');
    const localBig = join(dir, 'implicit-target.bin');
    writeFileSync(localBig, 'x');
    // Spy on resolveReadableRegularFile via allowedFileCheck by patching fs? No, use relayCollabSendAttachments path with real size via sendFile stub:
    // Actually invoke collab_send with files > 25 MiB using truncate (sparse file, 0 disk blocks on APFS/macOS).
    const { truncateSync } = await import('node:fs');
    truncateSync(localBig, bigSize);

    const res = await handlers.collab_send({
      targetServer: 'mini',
      message: `Check ${localBig}`,
    }) as { status?: string; deferredAttachments?: unknown[] };
    expect(res.status).toBe('ok');
    expect(res.deferredAttachments).toHaveLength(1);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]!.targetSession).toBeUndefined();

    await vi.waitFor(() => expect(releaseBig).toBeDefined());
    releaseBig();
    await vi.waitFor(() => expect(sendCalls).toHaveLength(2));
    expect(sendCalls[1]!.targetServerId).toBe('srv-target-real');
    expect(sendCalls[1]!.targetSession).toBe('deck_resolved_brain');
    expect(sendCalls[1]!.correlationId).toBe('corr-bound');
    expect(sendCalls[1]!.replyToMessageId).toBe('m-1');
  });

  it('counterexample (P0 #5): quick-collab mirror reply async follow-up waits for /mirror-reply success (incl. retry) and aborts on terminal failure', async () => {
    const bigFile = '/tmp/mirror-big.mp4';
    const bigSize = COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 1024;
    const events: string[] = [];
    const session: SessionRecord = {
      name: 'deck_worker',
      projectName: 'codedeck',
      role: 'w1',
      agentType: 'claude-code-sdk',
      projectDir: '/tmp',
      state: 'running',
      restarts: 0,
      createdAt: 1,
      updatedAt: 1,
    };

    const runMirrorCase = async (mirrorStatuses: number[]) => {
      events.length = 0;
      let postIdx = 0;
      const deps = {
        getSession: () => session,
        dispatchMessage: vi.fn(async () => ({ ok: true })),
        emitTimeline: vi.fn(),
        loadCredential: async () => ({ serverUrl: 'https://app.invalid', serverId: 'srv-worker', token: 'tok' }),
        allowedFileCheck: async (p: string) => (p === bigFile ? { path: bigFile, size: bigSize } : null),
        mirrorRetryDelaysMs: [15],
        sendFileToMachine: vi.fn(async () => {
          events.push('transfer_done');
          return { remotePath: '/remote/mirror-big.mp4', attachmentId: 'att-m', size: bigSize, transport: 'direct' as const };
        }),
        sendCollabFollowUp: vi.fn(async () => {
          events.push('followup_sent');
        }),
        fetchImpl: vi.fn(async (url: string) => {
          if (url.includes('/mirror-reply')) {
            const status = mirrorStatuses[Math.min(postIdx++, mirrorStatuses.length - 1)]!;
            events.push(`mirror_${status}`);
            return new Response('{}', { status });
          }
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
        now: () => 1_000,
      };
      const msgId = `msg-mirror-${mirrorStatuses.join('-')}`;
      const dispId = `disp-${msgId}`;
      const nowMs = Date.now();
      const { registerWaitingQuickCollabMirror } = await import('../../src/daemon/quick-collab.js');
      registerWaitingQuickCollabMirror('deck_worker', dispId, {
        messageId: msgId,
        correlationId: 'corr-m',
        originServerId: 'srv-origin',
        originSessionKey: 'deck_origin',
        targetServerId: 'srv-worker',
        targetSessionKey: 'deck_worker',
        targetAlias: 'worker',
        hopCount: 1,
        expiresAt: nowMs + 60_000,
      }, nowMs);

      handleQuickCollabTimelineEvent({
        sessionId: 'deck_worker',
        type: 'user.message',
        payload: { clientMessageId: dispId },
        ts: nowMs,
      } as never, deps as never);
      handleQuickCollabTimelineEvent({
        sessionId: 'deck_worker',
        type: 'assistant.text',
        payload: { text: `Done: ${bigFile}`, streaming: false },
        ts: nowMs + 1,
      } as never, deps as never);
      handleQuickCollabTimelineEvent({
        sessionId: 'deck_worker',
        type: 'session.state',
        payload: { state: 'idle' },
        ts: nowMs + 2,
      } as never, deps as never);
      void deliverQuickCollabPayload;
      void QUICK_COLLAB_LIMITS;
    };

    // Case 1: retryable 503 then 200 -> transfer finishes fast, follow-up MUST wait until mirror_200!
    await runMirrorCase([503, 200]);
    await vi.waitFor(() => expect(events).toContain('followup_sent'));
    expect(events.indexOf('mirror_200')).toBeLessThan(events.indexOf('followup_sent'));
    expect(events.indexOf('mirror_503')).toBeLessThan(events.indexOf('mirror_200'));

    // Case 2: terminal 410 -> follow-up MUST NOT be sent!
    await runMirrorCase([410]);
    await vi.waitFor(() => expect(events).toContain('mirror_410'));
    await vi.waitFor(() => expect(events).toContain('transfer_done'));
    await new Promise((r) => setTimeout(r, 40));
    expect(events).not.toContain('followup_sent');
  });

  it('counterexample (Round 2 P0 #1): skips fenced code blocks inside ordered, unordered, indented, and nested blockquote list items', () => {
    const msg = [
      '1. ```bash',
      '   /tmp/in-ordered.png',
      '   ```',
      '/tmp/after-ordered.png',
      '- ```md',
      '  [ignored](/tmp/in-unordered.png)',
      '  ```',
      '- [real](/tmp/after-unordered.png)',
      '- item',
      '  ```sh',
      '  /tmp/in-indented-list.png',
      '  ```',
      '  /tmp/after-indented-list.png',
      '> - ```txt',
      '>   /tmp/in-quote-list.png',
      '>   ```',
      '/tmp/final.png',
    ].join('\n');

    const refs = scanImplicitLocalAttachmentReferences(msg);
    expect(refs.map((r) => [r.kind, r.normalizedPath])).toEqual([
      ['bare', '/tmp/after-ordered.png'],
      ['markdown', '/tmp/after-unordered.png'],
      ['bare', '/tmp/after-indented-list.png'],
      ['bare', '/tmp/final.png'],
    ]);
  });

  it('counterexample (Round 3 P0): dedented bare fence re-opens top-level block, and deep/mixed nested list+quote fences match CommonMark', () => {
    const msg = [
      '- ```bash',
      '  /tmp/inside-list.png',
      '```',
      '/tmp/also-inside.png',
      '```',
      '/tmp/outside.png',
      '- - - ```bash',
      '      /tmp/deep-3.png',
      '      ```',
      '- > ```md',
      '  > [ignored](/tmp/list-quote-deep.png)',
      '  > ```',
      '> 1. ```sh',
      '>    /tmp/quote-ordered.png',
      '>    ```',
      '/tmp/real-end.png',
    ].join('\n');

    const refs = scanImplicitLocalAttachmentReferences(msg);
    expect(refs.map((r) => [r.kind, r.normalizedPath])).toEqual([
      ['bare', '/tmp/outside.png'],
      ['bare', '/tmp/real-end.png'],
    ]);
  });

  it('counterexample (Round 2 P0 #2): evicting oldest pending mirror retry settles barrier false and frees async relay job slot', async () => {
    const bigFile = '/tmp/evict-big.bin';
    const bigSize = COLLAB_ATTACHMENT_RELAY_LIMITS.SYNC_INLINE_MAX_BYTES + 1024;
    const followUps: string[] = [];
    const { registerWaitingQuickCollabMirror } = await import('../../src/daemon/quick-collab.js');
    const nowMs = Date.now();
    const deps = {
      loadCredential: async () => ({ serverUrl: 'https://app.invalid', serverId: 'srv-w', token: 'tok' }),
      allowedFileCheck: async (p: string) => (p === bigFile ? { path: bigFile, size: bigSize } : null),
      mirrorRetryDelaysMs: [60_000],
      sendFileToMachine: vi.fn(async () => ({
        remotePath: '/remote/evict-big.bin',
        attachmentId: 'att-e',
        size: bigSize,
        transport: 'direct' as const,
      })),
      sendCollabFollowUp: vi.fn(async () => { followUps.push('sent'); }),
      fetchImpl: vi.fn(async () => new Response('{}', { status: 503 })) as unknown as typeof fetch,
      now: () => nowMs,
    };

    const triggerMirror = (idx: number, withFile: boolean) => {
      const msgId = `msg-evict-${idx}`;
      const dispId = `disp-evict-${idx}`;
      registerWaitingQuickCollabMirror(`deck_w_${idx}`, dispId, {
        messageId: msgId,
        correlationId: `corr-${idx}`,
        originServerId: 'srv-origin',
        originSessionKey: 'deck_origin',
        targetServerId: 'srv-w',
        targetSessionKey: `deck_w_${idx}`,
        targetAlias: `w${idx}`,
        hopCount: 1,
        expiresAt: nowMs + 120_000,
      }, nowMs);
      handleQuickCollabTimelineEvent({
        sessionId: `deck_w_${idx}`,
        type: 'user.message',
        payload: { clientMessageId: dispId },
        ts: nowMs,
      } as never, deps as never);
      handleQuickCollabTimelineEvent({
        sessionId: `deck_w_${idx}`,
        type: 'assistant.text',
        payload: { text: withFile ? `See ${bigFile}` : 'plain', streaming: false },
        ts: nowMs + 1,
      } as never, deps as never);
      handleQuickCollabTimelineEvent({
        sessionId: `deck_w_${idx}`,
        type: 'session.state',
        payload: { state: 'idle' },
        ts: nowMs + 2,
      } as never, deps as never);
    };

    // Trigger #0 with a deferred big file so it holds 1 async job slot waiting on its mirror retry barrier.
    triggerMirror(0, true);
    await vi.waitFor(() => expect(getActiveCollabAsyncRelayJobsCount()).toBe(1));

    // Fill retry queue past MAX_PENDING_MIRRORS to evict #0.
    for (let i = 1; i <= QUICK_COLLAB_LIMITS.MAX_PENDING_MIRRORS + 1; i += 1) {
      triggerMirror(i, false);
    }

    await vi.waitFor(() => expect(getActiveCollabAsyncRelayJobsCount()).toBe(0));
    expect(followUps).toEqual([]);
  });
});
