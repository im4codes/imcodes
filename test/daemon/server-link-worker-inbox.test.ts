import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => {
  class FakeSocket {
    static OPEN = 1;
    static instances: FakeSocket[] = [];
    readyState = 1;
    bufferedAmount = 0;
    readonly sent: string[] = [];
    private readonly listeners = new Map<string, ((...args: any[]) => void)[]>();
    constructor(readonly url: string) { FakeSocket.instances.push(this); }
    on(name: string, listener: (...args: any[]) => void): this {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
      return this;
    }
    emit(name: string, ...args: any[]): void {
      for (const listener of this.listeners.get(name) ?? []) listener(...args);
    }
    send(payload: string): void {
      this.sent.push(payload);
    }
    close(): void { /* noop */ }
    terminate(): void { /* noop */ }
  }
  return {
    FakeSocket,
    posted: [] as Array<Record<string, unknown>>,
    dir: '',
    onParentMessage: null as ((command: Record<string, unknown>) => void) | null,
  };
});

vi.mock('ws', () => ({ default: h.FakeSocket }));
vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  parentPort: {
    postMessage: (event: Record<string, unknown>) => { h.posted.push(event); },
    on: (name: string, handler: (command: Record<string, unknown>) => void) => {
      if (name === 'message') h.onParentMessage = handler;
    },
    close: () => {},
  },
  workerData: { url: 'wss://test.invalid/ws', auth: '{}', inboundInboxPath: '' },
}));

async function loadWorker(authorizedSessions?: string[]): Promise<void> {
  const workerThreads = await import('node:worker_threads');
  const data = workerThreads.workerData as { inboundInboxPath: string; authorizedSessions?: string[] };
  data.inboundInboxPath = join(h.dir, 'core-lane-inbound.jsonl');
  if (authorizedSessions) data.authorizedSessions = authorizedSessions;
  else delete data.authorizedSessions;
  await import('../../src/daemon/server-link-worker.js');
}

function current(): InstanceType<typeof h.FakeSocket> {
  return h.FakeSocket.instances[h.FakeSocket.instances.length - 1]!;
}

function sendCommit(inboundId: string): void {
  if (!h.onParentMessage) throw new Error('parentPort message listener not registered');
  h.onParentMessage({ type: 'inbound_commit', inboundId });
}

describe('server-link-worker durable inbound inbox & authority hygiene', () => {
  beforeEach(() => {
    vi.resetModules();
    h.posted.length = 0;
    h.FakeSocket.instances.length = 0;
    h.onParentMessage = null;
    h.dir = mkdtempSync(join(tmpdir(), 'imc-link-inbox-'));
  });

  afterEach(() => {
    try { h.onParentMessage?.({ type: 'terminate' }); } catch { /* noop */ }
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('strips sharedMachineAuthority and ownerMachineAuthority on disk before commit while keeping them intact in memory', async () => {
    await loadWorker(['deck_a']);
    current().emit('open');

    const raw = JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-auth-1',
      sessionName: 'deck_a',
      text: 'run status check',
      sharedMachineAuthority: 'trg_shared_ram_only_secret',
      ownerMachineAuthority: 'trg_owner_ram_only_secret',
      authorityIssueSeq: 12,
    });

    current().emit('message', Buffer.from(raw), false);

    // 1. Worker must ACK accepted and emit inboundId + full live in-memory payload.
    expect(current().sent.some((frame) => {
      const ack = JSON.parse(frame) as Record<string, unknown>;
      return ack.commandId === 'cmd-auth-1' && ack.status === 'accepted';
    })).toBe(true);

    const emitted = h.posted.find((event) => event.event === 'message');
    expect(emitted).toBeDefined();
    expect(typeof emitted?.inboundId).toBe('string');
    const livePayload = JSON.parse(String(emitted?.data)) as Record<string, unknown>;
    expect(livePayload.sharedMachineAuthority).toBe('trg_shared_ram_only_secret');
    expect(livePayload.ownerMachineAuthority).toBe('trg_owner_ram_only_secret');
    expect(livePayload.authorityIssueSeq).toBe(12);

    // 2. Even BEFORE inbound_commit (simulating crash after accepted ACK),
    //    the fsynced JSONL file on disk MUST NOT contain any trg_* or authority fields.
    const diskBeforeCommit = readFileSync(join(h.dir, 'core-lane-inbound.jsonl'), 'utf8');
    expect(diskBeforeCommit).toContain('"commandId":"cmd-auth-1"');
    expect(diskBeforeCommit).not.toContain('trg_');
    expect(diskBeforeCommit).not.toContain('sharedMachineAuthority');
    expect(diskBeforeCommit).not.toContain('ownerMachineAuthority');
    expect(diskBeforeCommit).not.toContain('authorityIssueSeq');

    // 3. Replaying across a worker restart must emit valid JSON without stale trg_* tokens,
    //    using the same inboundId so commitInbound still cleans it up.
    vi.resetModules();
    h.posted.length = 0;
    h.FakeSocket.instances.length = 0;
    h.onParentMessage = null;
    await loadWorker(['deck_a']);

    const replayed = h.posted.find((event) => event.event === 'message' && event.inboundId === emitted!.inboundId);
    expect(replayed).toBeDefined();
    const replayedPayload = JSON.parse(String(replayed?.data)) as Record<string, unknown>;
    expect(replayedPayload.type).toBe('session.send');
    expect(replayedPayload.text).toBe('run status check');
    expect(replayedPayload.sharedMachineAuthority).toBeUndefined();
    expect(replayedPayload.ownerMachineAuthority).toBeUndefined();
    expect(replayedPayload.authorityIssueSeq).toBeUndefined();

    sendCommit(String(emitted!.inboundId));
    expect(h.posted).toContainEqual({ event: 'inbound_committed', inboundId: emitted!.inboundId });
    expect(readFileSync(join(h.dir, 'core-lane-inbound.jsonl'), 'utf8')).toBe('');
  });

  it('emits inboundId for every live session.send so >4 MiB cumulative sends drain back to 0 without hitting daemon_busy', async () => {
    await loadWorker(['deck_a']);
    current().emit('open');

    // Counterexample guard: uncommitted sends exceeding 4 MiB trigger daemon_busy,
    // and live sends WITH inboundId + inbound_commit drain bytes back to 0 so
    // cumulative volume far above 4 MiB succeeds without daemon_busy.
    const bigText = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 24; i += 1) {
      const cmdId = `cmd-stream-${i}`;
      const raw = JSON.stringify({
        type: 'session.send',
        commandId: cmdId,
        sessionName: 'deck_a',
        text: bigText,
        sharedMachineAuthority: `trg_turn_${i}`,
      });
      const beforeMsgCount = h.posted.length;
      current().emit('message', Buffer.from(raw), false);

      const ack = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
      expect(ack).toMatchObject({ commandId: cmdId, status: 'accepted' });

      const emitted = h.posted.slice(beforeMsgCount).find((event) => event.event === 'message');
      expect(typeof emitted?.inboundId).toBe('string');
      sendCommit(String(emitted!.inboundId));
      expect(h.posted).toContainEqual({ event: 'inbound_committed', inboundId: emitted!.inboundId });
    }
    expect(readFileSync(join(h.dir, 'core-lane-inbound.jsonl'), 'utf8')).toBe('');

    // Now simulate parent stall (no commits): >4 MiB pending triggers daemon_busy,
    // and committing frees the exact persisted byte budget so sending resumes cleanly.
    const leakedIds: string[] = [];
    let busySeen = false;
    for (let i = 0; i < 20; i += 1) {
      const cmdId = `cmd-stall-${i}`;
      const raw = JSON.stringify({
        type: 'session.send',
        commandId: cmdId,
        sessionName: 'deck_a',
        text: bigText,
        sharedMachineAuthority: `trg_stall_${i}`,
      });
      const beforeMsgCount = h.posted.length;
      current().emit('message', Buffer.from(raw), false);
      const ack = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
      if (ack.status === 'error') {
        expect(ack.error).toBe('daemon_busy');
        busySeen = true;
        break;
      }
      const emitted = h.posted.slice(beforeMsgCount).find((event) => event.event === 'message');
      leakedIds.push(String(emitted!.inboundId));
    }
    expect(busySeen).toBe(true);
    for (const id of leakedIds) sendCommit(id);
    expect(readFileSync(join(h.dir, 'core-lane-inbound.jsonl'), 'utf8')).toBe('');

    const recoveredRaw = JSON.stringify({ type: 'session.send', commandId: 'cmd-recovered', sessionName: 'deck_a', text: 'ok' });
    current().emit('message', Buffer.from(recoveredRaw), false);
    const recoveredAck = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
    expect(recoveredAck).toMatchObject({ commandId: 'cmd-recovered', status: 'accepted' });
  });

  it('handles duplicate commandIds idempotently and passes non-session.send frames without inboundId', async () => {
    const inboxFile = join(h.dir, 'core-lane-inbound.jsonl');
    writeFileSync(inboxFile, '', 'utf8');
    await loadWorker(['deck_a']);
    current().emit('open');

    const raw = JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-dup',
      sessionName: 'deck_a',
      text: 'dup test',
      sharedMachineAuthority: 'trg_dup_secret',
    });

    current().emit('message', Buffer.from(raw), false);
    current().emit('message', Buffer.from(raw), false);

    const dupEvents = h.posted.filter((event) => event.event === 'message' && String(event.data).includes('cmd-dup'));
    expect(dupEvents).toHaveLength(2);
    expect(typeof dupEvents[0]?.inboundId).toBe('string');
    expect(dupEvents[1]?.inboundId).toBe(dupEvents[0]?.inboundId);

    // Committing once clears the inbox cleanly without negative byte drift.
    sendCommit(String(dupEvents[0]!.inboundId));
    expect(readFileSync(inboxFile, 'utf8')).toBe('');

    // Non-session.send, malformed JSON, and binary frames emit cleanly without inboundId.
    const beforeOther = h.posted.length;
    current().emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat_ack', sentAt: Date.now() })), false);
    current().emit('message', Buffer.from('{not-json'), false);
    current().emit('message', Buffer.from([1, 2, 3]), true);
    const otherEvents = h.posted.slice(beforeOther).filter((event) => event.event === 'message');
    expect(otherEvents).toHaveLength(3);
    for (const evt of otherEvents) expect(evt.inboundId).toBeUndefined();
  });

  it('rejects session.send whose authority scrubbing fails without disk persistence or parent passthrough', async () => {
    await loadWorker(['deck_a']);
    current().emit('open');

    let nested: Record<string, unknown> = { sharedMachineAuthority: 'trg_deep_worker_leak' };
    for (let i = 0; i < 140; i += 1) {
      nested = { child: nested };
    }
    const raw = JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-scrub-fail',
      sessionName: 'deck_a',
      text: 'deep payload',
      extra: nested,
    });

    const beforeMsg = h.posted.length;
    current().emit('message', Buffer.from(raw), false);

    // Must NOT emit parent passthrough message, must NOT fire WebSocket error,
    // and must keep the healthy connection alive for parallel commands.
    const emittedMsgs = h.posted.slice(beforeMsg).filter((event) => event.event === 'message');
    expect(emittedMsgs).toHaveLength(0);
    expect(h.posted.slice(beforeMsg).filter((event) => event.event === 'error')).toHaveLength(0);
    expect(h.posted.slice(beforeMsg)).toContainEqual(expect.objectContaining({
      event: 'worker_diagnostic',
      code: 'inbound_scrub_rejected',
      detail: 'depth_exceeded',
    }));
    const ack = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
    expect(ack).toMatchObject({ commandId: 'cmd-scrub-fail', status: 'error', error: 'invalid_payload' });

    // Parallel normal send with live sharedMachineAuthority still delivers intact.
    const goodRaw = JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-good-parallel',
      sessionName: 'deck_a',
      text: 'ok',
      sharedMachineAuthority: 'trg_parallel_intact',
    });
    const beforeGood = h.posted.length;
    current().emit('message', Buffer.from(goodRaw), false);
    const goodAck = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
    expect(goodAck).toMatchObject({ commandId: 'cmd-good-parallel', status: 'accepted' });
    const goodMsg = h.posted.slice(beforeGood).find((event) => event.event === 'message');
    expect(typeof goodMsg?.inboundId).toBe('string');
    expect(JSON.parse(String(goodMsg?.data))).toMatchObject({ sharedMachineAuthority: 'trg_parallel_intact' });
  });

  it('automatically retries failed inbound_commit and startup legacy rewrite in the same worker without external second commit or new messages', async () => {
    const inboxFile = join(h.dir, 'core-lane-inbound.jsonl');
    const tmpBlock = `${inboxFile}.tmp-${process.pid}`;

    // Part A: Startup dirty already-ACKed legacy file + tmpBlock -> auto-rewrites once fault clears with 0 new messages.
    const legacyPayload = JSON.stringify({
      type: 'session.send',
      commandId: 'c-acked-legacy',
      sessionName: 'deck_a',
      text: 'old',
      sharedMachineAuthority: 'trg_legacy_idle_leak',
    });
    writeFileSync(
      inboxFile,
      [
        JSON.stringify({ kind: 'entry', entry: { id: 'old-acked-1', commandId: 'c-acked-legacy', session: 'deck_a', payload: legacyPayload, ts: 1 } }),
        JSON.stringify({ kind: 'ack', id: 'old-acked-1' }),
      ].join('\n') + '\n',
      'utf8',
    );
    mkdirSync(tmpBlock);

    await loadWorker(['deck_a']);
    current().emit('open');
    expect(readFileSync(inboxFile, 'utf8')).toContain('trg_legacy_idle_leak');

    // Simulate transient network drop + same-worker reconnect while disk rewrite
    // is still blocked: handleClose must NOT cancel rewriteRetryTimer.
    const countBeforeDropA = h.FakeSocket.instances.length;
    current().emit('close', 1006, Buffer.from('transient_drop'));
    await vi.waitFor(() => {
      expect(h.FakeSocket.instances.length).toBeGreaterThan(countBeforeDropA);
    }, { timeout: 2_000, interval: 20 });
    current().emit('open');
    expect(readFileSync(inboxFile, 'utf8')).toContain('trg_legacy_idle_leak');

    // Clear compaction fault without sending any new messages; bounded worker timer cleans disk.
    rmSync(tmpBlock, { recursive: true, force: true });
    await vi.waitFor(() => {
      expect(readFileSync(inboxFile, 'utf8')).toBe('');
    }, { timeout: 2_000, interval: 20 });

    // Part B: Single inbound_commit during EISDIR fault -> worker schedules bounded auto-retry
    // (no WebSocket 'error' emitted), survives transient reconnect, and commits + returns
    // bytes automatically once disk recovers without a second external commit.
    const raw = JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-auto-commit-retry',
      sessionName: 'deck_a',
      text: 'z'.repeat(256 * 1024),
    });
    const beforeSend = h.posted.length;
    current().emit('message', Buffer.from(raw), false);
    const msg = h.posted.slice(beforeSend).find((e) => e.event === 'message');
    const inboundId = String(msg!.inboundId);

    const saved = readFileSync(inboxFile, 'utf8');
    rmSync(inboxFile, { force: true });
    mkdirSync(inboxFile);

    const beforeCommitFault = h.posted.length;
    sendCommit(inboundId); // single commit call only!
    expect(h.posted.slice(beforeCommitFault).filter((e) => e.event === 'error')).toHaveLength(0);
    expect(h.posted.slice(beforeCommitFault).filter((e) => e.event === 'inbound_committed')).toHaveLength(0);
    expect(h.posted.slice(beforeCommitFault)).toContainEqual(expect.objectContaining({
      event: 'worker_diagnostic',
      code: 'inbound_commit_retry_scheduled',
    }));

    // Simulate transient network drop + reconnect before disk recovers.
    const countBeforeDropB = h.FakeSocket.instances.length;
    current().emit('close', 1006, Buffer.from('transient_drop'));
    await vi.waitFor(() => {
      expect(h.FakeSocket.instances.length).toBeGreaterThan(countBeforeDropB);
    }, { timeout: 2_000, interval: 20 });
    current().emit('open');

    // Restore file on disk without issuing a second sendCommit.
    rmSync(inboxFile, { recursive: true, force: true });
    writeFileSync(inboxFile, saved, 'utf8');

    await vi.waitFor(() => {
      expect(h.posted.slice(beforeCommitFault)).toContainEqual({ event: 'inbound_committed', inboundId });
    }, { timeout: 2_000, interval: 20 });
    expect(readFileSync(inboxFile, 'utf8')).toBe('');
  });

  it('recovers cleanly across EISDIR failures on append, inbound_commit ACK, and compaction with full 4 MiB budget restoration', async () => {
    const inboxFile = join(h.dir, 'core-lane-inbound.jsonl');
    const tmpBlock = `${inboxFile}.tmp-${process.pid}`;
    await loadWorker(['deck_a']);
    current().emit('open');

    // 1. Inject EISDIR on append: worker must return error receipt, emit no passthrough,
    //    and NOT pollute in-memory pending index so retry with same commandId succeeds.
    mkdirSync(inboxFile);
    const cmd1 = JSON.stringify({
      type: 'session.send',
      commandId: 'cmd-fault-retry',
      sessionName: 'deck_a',
      text: 'x'.repeat(512 * 1024),
      sharedMachineAuthority: 'trg_fault_secret',
    });
    const beforeFault = h.posted.length;
    current().emit('message', Buffer.from(cmd1), false);
    expect(h.posted.slice(beforeFault).filter((e) => e.event === 'message')).toHaveLength(0);
    expect(h.posted.slice(beforeFault).filter((e) => e.event === 'error')).toHaveLength(0);
    expect(h.posted.slice(beforeFault)).toContainEqual(expect.objectContaining({
      event: 'worker_diagnostic',
      code: 'inbound_append_failed',
    }));
    const errAck = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
    expect(errAck).toMatchObject({ commandId: 'cmd-fault-retry', status: 'error', error: 'daemon_busy' });

    // Remove EISDIR fault and resend same commandId: must persist, emit inboundId, and ACK accepted.
    rmSync(inboxFile, { recursive: true, force: true });
    const beforeRetry = h.posted.length;
    current().emit('message', Buffer.from(cmd1), false);
    const retryAck = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
    expect(retryAck).toMatchObject({ commandId: 'cmd-fault-retry', status: 'accepted' });
    const retryMsg = h.posted.slice(beforeRetry).find((e) => e.event === 'message');
    expect(typeof retryMsg?.inboundId).toBe('string');

    // 2. Inject EISDIR on ACK write: inbound_commit must fail without emitting WebSocket error,
    //    then succeed cleanly once file is restored.
    const saved = readFileSync(inboxFile, 'utf8');
    rmSync(inboxFile, { force: true });
    mkdirSync(inboxFile);
    const beforeAckFail = h.posted.length;
    sendCommit(String(retryMsg!.inboundId));
    expect(h.posted.slice(beforeAckFail).filter((e) => e.event === 'inbound_committed')).toHaveLength(0);
    expect(h.posted.slice(beforeAckFail).filter((e) => e.event === 'error')).toHaveLength(0);
    expect(h.posted.slice(beforeAckFail)).toContainEqual(expect.objectContaining({
      event: 'worker_diagnostic',
      code: 'inbound_commit_retry_scheduled',
    }));

    rmSync(inboxFile, { recursive: true, force: true });
    writeFileSync(inboxFile, saved, 'utf8');

    // 3. Inject EISDIR on compaction (.tmp-*): durable ACK succeeds via retry or commit, so worker MUST
    //    decrement inboundHandoffBytes and emit inbound_committed.
    mkdirSync(tmpBlock);
    const beforeAckRecover = h.posted.length;
    sendCommit(String(retryMsg!.inboundId));
    expect(h.posted.slice(beforeAckRecover)).toContainEqual({
      event: 'inbound_committed',
      inboundId: retryMsg!.inboundId,
    });
    rmSync(tmpBlock, { recursive: true, force: true });

    // 4. Verify full 4 MiB budget was returned: 16 x 256 KiB sequential committed sends pass cleanly.
    const chunk = 'y'.repeat(256 * 1024);
    for (let i = 0; i < 16; i += 1) {
      const cmdId = `cmd-post-fault-${i}`;
      const beforeChunk = h.posted.length;
      current().emit('message', Buffer.from(JSON.stringify({
        type: 'session.send',
        commandId: cmdId,
        sessionName: 'deck_a',
        text: chunk,
      })), false);
      const ack = JSON.parse(current().sent[current().sent.length - 1]!) as Record<string, unknown>;
      expect(ack).toMatchObject({ commandId: cmdId, status: 'accepted' });
      const emitted = h.posted.slice(beforeChunk).find((e) => e.event === 'message');
      sendCommit(String(emitted!.inboundId));
    }

    // Restart worker to confirm zero pending items remain in durable log.
    vi.resetModules();
    h.posted.length = 0;
    h.FakeSocket.instances.length = 0;
    h.onParentMessage = null;
    await loadWorker(['deck_a']);
    expect(h.posted.filter((e) => e.event === 'message')).toHaveLength(0);
  });

  it('enforces expectedSocketGen at final worker write boundary, delivering on matching socket, dropping across reconnect, and reclaiming drained bytes', async () => {
    vi.useFakeTimers();
    try {
      await loadWorker(['deck_a']);
      const socket1 = current();
      socket1.emit('open');

      const open1 = h.posted.find((e) => e.event === 'open');
      expect(typeof open1?.socketGen).toBe('number');
      const gen1 = open1!.socketGen as number;

      // Matching connection writes the AGY response onto socket1.
      const okPayload = JSON.stringify({ type: 'agy.banked_resets.list_response', requestId: 'req-same', ok: true });
      h.onParentMessage?.({ type: 'send', payload: okPayload, expectedSocketGen: gen1 });
      expect(socket1.sent).toContain(okPayload);

      // Reconnect: socket1 closes -> worker reconnects -> socket2 opens with gen2 > gen1.
      socket1.emit('close', 1006, Buffer.from('reconnect'));

      // Even while disconnected (mid-reconnect), stale gen1 drop emits drained bytes without erroring.
      const closedDropPayload = JSON.stringify({ type: 'agy.banked_resets.consume_response', requestId: 'req-closed', ok: true });
      const beforeClosedDrop = h.posted.length;
      h.onParentMessage?.({ type: 'send', payload: closedDropPayload, expectedSocketGen: gen1 });
      expect(h.posted.slice(beforeClosedDrop)).toContainEqual({
        event: 'drained',
        bytes: Buffer.byteLength(closedDropPayload),
      });
      expect(h.posted.slice(beforeClosedDrop).some((e) => e.event === 'error')).toBe(false);

      vi.advanceTimersByTime(300);
      const socket2 = current();
      expect(socket2).not.toBe(socket1);
      socket2.emit('open');
      const open2 = [...h.posted].reverse().find((e) => e.event === 'open');
      const gen2 = open2!.socketGen as number;
      expect(gen2).toBeGreaterThan(gen1);

      // Stale gen1 AGY response arriving after socket2 opened MUST be dropped (not sent on socket2) and return drained bytes.
      const stalePayload = JSON.stringify({ type: 'agy.banked_resets.list_response', requestId: 'req-stale', ok: true });
      const beforeStaleDrop = h.posted.length;
      h.onParentMessage?.({ type: 'send', payload: stalePayload, expectedSocketGen: gen1 });
      expect(socket2.sent).not.toContain(stalePayload);
      expect(h.posted.slice(beforeStaleDrop)).toContainEqual({
        event: 'drained',
        bytes: Buffer.byteLength(stalePayload),
      });
      expect(h.posted.slice(beforeStaleDrop).some((e) => e.event === 'error')).toBe(false);

      // Matching gen2 response still delivers on socket2.
      const freshPayload = JSON.stringify({ type: 'agy.banked_resets.consume_response', requestId: 'req-fresh', ok: true });
      h.onParentMessage?.({ type: 'send', payload: freshPayload, expectedSocketGen: gen2 });
      expect(socket2.sent).toContain(freshPayload);
    } finally {
      vi.useRealTimers();
    }
  });
});
