import { R2_RELAY_MSG, R2_RELAY_CAPABILITY, R2_RELAY_PHASE } from '../../shared/r2-relay.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { WsBridge } from '../src/ws/bridge.js';
import { FILE_TRANSFER_MSG, FILE_TRANSFER_PATH_HANDLE_CAPABILITY } from '../../shared/transport/file-transfer.js';
import {
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
} from '../../shared/machine-direct-file-transfer.js';

// ── Mock WebSocket ─────────────────────────────────────────────────────────────

class MockWs extends EventEmitter {
  sent: Array<string | Buffer> = [];
  closed = false;
  readyState = 1;
  closeCode: number | undefined;
  closeReason: string | undefined;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) { callback(err); return; }
      throw err;
    }
    this.sent.push(data);
    callback?.();
  }

  close(code?: number, reason?: string) {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit('close');
  }

  get sentStrings(): string[] {
    return this.sent.filter((s): s is string => typeof s === 'string');
  }
}

class DeferredCloseMockWs extends MockWs {
  override close(code?: number, reason?: string) {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    // Real `ws.close()` emits `close` later. Intentionally leave it pending so
    // replacement invalidation cannot rely on the old socket's close handler.
  }
}

function makeDb(tokenHash: string, nodeRole = 'full') {
  return {
    queryOne: async () => ({ token_hash: tokenHash, owner_status: 'active', user_id: 'user-1', node_role: nodeRole, revoked_at: null }),
    query: async () => [],
    execute: async () => ({ changes: 1 }),
    exec: async () => {},
    close: () => {},
  } as unknown as import('../src/db/client.js').Database;
}

vi.mock('../src/security/crypto.js', () => ({
  sha256Hex: (_s: string) => 'valid-hash',
  randomHex: (n: number) => 'a'.repeat(n * 2),
}));

vi.mock('../src/routes/push.js', () => ({
  dispatchPush: vi.fn(),
}));

async function flushAsync() {
  for (let i = 0; i < 5; i++) await new Promise((r) => process.nextTick(r));
}

async function authDaemon(bridge: WsBridge, daemonWs: MockWs, db: ReturnType<typeof makeDb>, capabilities?: string[]) {
  bridge.handleDaemonConnection(daemonWs as never, db, {} as never);
  daemonWs.emit('message', Buffer.from(JSON.stringify({
    type: 'auth', serverId: 'test', token: 'tok', ...(capabilities ? { capabilities } : {}),
  })));
  await flushAsync();
}

describe('WsBridge file transfer', () => {
  let serverId: string;

  beforeEach(() => {
    serverId = `test-ft-${Math.random().toString(36).slice(2)}`;
  });

  afterEach(() => {
    WsBridge.getAll().clear();
  });

  it('isDaemonConnected returns false before auth', () => {
    const bridge = WsBridge.get(serverId);
    expect(bridge.isDaemonConnected()).toBe(false);
  });

  it('isDaemonConnected returns true after auth', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));
    expect(bridge.isDaemonConnected()).toBe(true);
  });

  it('routes R2 progress to its pending HTTP request, then settles only the matching done event', async () => {
    const bridge = WsBridge.get(serverId); const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'), [R2_RELAY_CAPABILITY]);
    const progress = vi.fn();
    const promise = bridge.sendFileTransferRequest('r2-1', { type: R2_RELAY_MSG.DOWNLOAD }, 5000, progress);
    let settled = false; void promise.then(() => { settled = true; });
    daemon.emit('message', Buffer.from(JSON.stringify({ type: R2_RELAY_MSG.PROGRESS, downloadId: 'someone-else', loadedBytes: 99 })));
    daemon.emit('message', Buffer.from(JSON.stringify({ type: R2_RELAY_MSG.PROGRESS, downloadId: 'r2-1', phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 10, totalBytes: 20, etaSeconds: 1 })));
    await flushAsync();
    expect(progress).toHaveBeenCalledTimes(1); expect(settled).toBe(false);
    daemon.emit('message', Buffer.from(JSON.stringify({ type: R2_RELAY_MSG.DONE, downloadId: 'r2-1', size: 20, filename: 'a.txt' })));
    await expect(promise).resolves.toMatchObject({ type: R2_RELAY_MSG.DONE, size: 20 });
  });

  it('sendFileTransferRequest rejects when daemon offline', async () => {
    const bridge = WsBridge.get(serverId);
    await expect(
      bridge.sendFileTransferRequest('req1', { type: 'file.upload' }, 5000),
    ).rejects.toThrow('daemon_offline');
  });

  it('strictly resolves controlled-node path handles and never queues them through the generic sender', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash', 'controlled'), [FILE_TRANSFER_PATH_HANDLE_CAPABILITY]);
    expect(bridge.hasDaemonCapability(FILE_TRANSFER_PATH_HANDLE_CAPABILITY)).toBe(true);

    const beforeGeneric = daemon.sentStrings.length;
    bridge.sendToDaemon(JSON.stringify({ type: FILE_TRANSFER_MSG.PATH_HANDLE, requestId: 'generic', path: '/tmp/x' }));
    expect(daemon.sentStrings).toHaveLength(beforeGeneric);

    const promise = bridge.sendFileTransferRequest('path-1', {
      type: FILE_TRANSFER_MSG.PATH_HANDLE,
      requestId: 'path-1',
      path: '/tmp/report.txt',
    }, 5_000);
    const droppedBefore = WsBridge.controlledInboundDropped;
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'path-1',
      attachment: { injected: true },
    })));
    await flushAsync();
    expect(WsBridge.controlledInboundDropped).toBe(droppedBefore + 1);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'path-1',
      attachment: {
        id: 'a'.repeat(32),
        source: 'local',
        serverId: '',
        daemonPath: '/tmp/report.txt',
        createdAt: new Date().toISOString(),
        downloadable: true,
      },
    })));
    await expect(promise).resolves.toMatchObject({ type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE });

    // Large >53-bit NTFS inode (both canonical uint64 string and legacy numeric version-skew) must not be dropped.
    for (const [idx, inode] of ['57420895249428693', 57420895249428693].entries()) {
      const reqId = `path-ntfs-${idx}`;
      const ntfsPromise = bridge.sendFileTransferRequest(reqId, {
        type: FILE_TRANSFER_MSG.PATH_HANDLE,
        requestId: reqId,
        path: 'C:\\Users\\k\\ntfs.bin',
      }, 5_000);
      const ntfsDroppedBefore = WsBridge.controlledInboundDropped;
      daemon.emit('message', Buffer.from(JSON.stringify({
        type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
        requestId: reqId,
        attachment: {
          id: `pth_${'b'.repeat(24)}`,
          source: 'local',
          serverId: '',
          daemonPath: 'C:\\Users\\k\\ntfs.bin',
          createdAt: new Date().toISOString(),
          downloadable: true,
        },
        sourceIdentity: {
          size: 128,
          mtimeMs: 1700000000123,
          device: 9,
          inode,
        },
      })));
      await expect(ntfsPromise).resolves.toMatchObject({
        type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
        sourceIdentity: { size: 128, mtimeMs: 1700000000123, device: 9, inode },
      });
      expect(WsBridge.controlledInboundDropped).toBe(ntfsDroppedBefore);
    }
  });

  it('strictly resolves controlled-node machine-direct terminals and drops generic bypasses', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash', 'controlled'), [
      MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
      MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
    ]);
    expect(bridge.hasDaemonCapability(MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY)).toBe(true);
    expect(bridge.hasDaemonCapability(MACHINE_DIRECT_FILE_FETCH_CAPABILITY)).toBe(true);
    const before = daemon.sentStrings.length;
    bridge.sendToDaemon(JSON.stringify({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST, requestId: 'r'.repeat(32) }));
    expect(daemon.sentStrings).toHaveLength(before);
    const promise = bridge.sendFileTransferRequest('r'.repeat(32), {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: 'r'.repeat(32),
    }, 5_000);
    const droppedBefore = WsBridge.controlledInboundDropped;
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
      requestId: 'r'.repeat(32),
      attachment: { injected: true },
    })));
    await flushAsync();
    expect(WsBridge.controlledInboundDropped).toBe(droppedBefore + 1);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
      requestId: 'r'.repeat(32),
      attachment: {
        id: 'a'.repeat(32), source: 'upload', serverId: '', daemonPath: '/tmp/direct.txt',
        originalName: 'direct.txt', size: 5, createdAt: new Date().toISOString(), downloadable: true,
      },
    })));
    await expect(promise).resolves.toMatchObject({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE });

    const fetchRequestId = 'f'.repeat(32);
    bridge.sendToDaemon(JSON.stringify({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST, requestId: fetchRequestId }));
    expect(daemon.sentStrings).toHaveLength(before + 1);
    const fetchPromise = bridge.sendFileTransferRequest(fetchRequestId, {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: fetchRequestId,
    }, 5_000);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId: fetchRequestId,
      size: 5,
      injected: true,
    })));
    await flushAsync();
    expect(WsBridge.controlledInboundDropped).toBe(droppedBefore + 2);
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId: fetchRequestId,
      size: 5,
    })));
    await expect(fetchPromise).resolves.toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId: fetchRequestId,
      size: 5,
    });
  });

  it('rejects duplicate correlation ids and invalidates machine-direct requests on daemon replacement', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new DeferredCloseMockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash', 'controlled'), [MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY]);
    const requestId = 'g'.repeat(32);
    const pending = bridge.sendFileTransferRequest(requestId, {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId,
    }, 5_000);
    await expect(bridge.sendFileTransferRequest(requestId, {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId,
    }, 5_000)).rejects.toThrow('request_id_conflict');

    const replacement = new MockWs();
    bridge.handleDaemonConnection(replacement as never, makeDb('valid-hash', 'controlled'), {} as never);
    await expect(pending).rejects.toThrow('daemon_disconnected');
  });

  it('does not dispatch to a replacement daemon generation after capability authorization', async () => {
    const bridge = WsBridge.get(serverId);
    const capableDaemon = new DeferredCloseMockWs();
    await authDaemon(bridge, capableDaemon, makeDb('valid-hash', 'controlled'), [MACHINE_DIRECT_FILE_FETCH_CAPABILITY]);
    const authorizedGeneration = bridge.daemonConnectionGeneration();

    const replacement = new MockWs();
    await authDaemon(bridge, replacement, makeDb('valid-hash', 'controlled'), []);
    expect(bridge.hasDaemonCapability(MACHINE_DIRECT_FILE_FETCH_CAPABILITY)).toBe(false);
    const sentBefore = replacement.sentStrings.length;

    await expect(bridge.sendFileTransferRequest('h'.repeat(32), {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: 'h'.repeat(32),
    }, 5_000, undefined, authorizedGeneration)).rejects.toThrow('daemon_generation_changed');
    expect(replacement.sentStrings).toHaveLength(sentBefore);
  });

  it('invalidates machine-direct requests immediately when a deferred-close daemon is kicked', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new DeferredCloseMockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash', 'controlled'), [MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY]);
    const requestId = 'k'.repeat(32);
    const pending = bridge.sendFileTransferRequest(requestId, {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId,
    }, 5_000);

    bridge.kickDaemon();

    await expect(pending).rejects.toThrow('daemon_disconnected');
    expect(bridge.isDaemonConnected()).toBe(false);
  });

  it('sendFileTransferRequest sends to daemon and resolves on upload_done', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    const promise = bridge.sendFileTransferRequest('upload-1', {
      type: 'file.upload',
      uploadId: 'upload-1',
      filename: 'test.txt',
      content: 'aGVsbG8=',
      size: 5,
    }, 5000);

    // Verify daemon received the message
    const sent = daemon.sentStrings;
    const uploadMsg = sent.find((s) => s.includes('file.upload'));
    expect(uploadMsg).toBeDefined();

    // Simulate daemon response
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'file.upload_done',
      uploadId: 'upload-1',
      attachment: { id: 'test.txt', daemonPath: '/tmp/imcodes-uploads/test.txt', downloadable: true },
    })));
    await flushAsync();

    const result = await promise;
    expect(result.type).toBe('file.upload_done');
    expect((result.attachment as Record<string, unknown>).id).toBe('test.txt');
  });

  it('sendFileTransferRequest resolves on upload_error', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    const promise = bridge.sendFileTransferRequest('upload-2', {
      type: 'file.upload', uploadId: 'upload-2',
    }, 5000);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'file.upload_error',
      uploadId: 'upload-2',
      message: 'disk_full',
    })));
    await flushAsync();

    const result = await promise;
    expect(result.type).toBe('file.upload_error');
    expect(result.message).toBe('disk_full');
  });

  it('routes upload progress without resolving the pending transfer', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));
    const onProgress = vi.fn();

    const promise = bridge.sendFileTransferRequest('upload-progress', {
      type: 'file.upload_fetch',
      uploadId: 'upload-progress',
    }, 5000, onProgress);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'file.upload_progress',
      uploadId: 'upload-progress',
      loaded: 5,
      total: 10,
    })));
    await flushAsync();

    expect(onProgress).toHaveBeenCalledWith({
      type: 'file.upload_progress',
      uploadId: 'upload-progress',
      loaded: 5,
      total: 10,
    });

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'file.upload_done',
      uploadId: 'upload-progress',
      attachment: { id: 'test.txt', daemonPath: '/tmp/imcodes-uploads/test.txt', downloadable: true },
    })));
    await expect(promise).resolves.toMatchObject({ type: 'file.upload_done' });
  });

  it('sendFileTransferRequest times out', async () => {
    vi.useFakeTimers();
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    const promise = bridge.sendFileTransferRequest('upload-3', {
      type: 'file.upload', uploadId: 'upload-3',
    }, 100);

    vi.advanceTimersByTime(150);

    await expect(promise).rejects.toThrow('timeout');
    vi.useRealTimers();
  });

  it('download response resolves correctly', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    const promise = bridge.sendFileTransferRequest('dl-1', {
      type: 'file.download', downloadId: 'dl-1', attachmentId: 'abc123.txt',
    }, 5000);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'file.download_done',
      downloadId: 'dl-1',
      content: 'aGVsbG8=',
      mime: 'text/plain',
      filename: 'abc123.txt',
    })));
    await flushAsync();

    const result = await promise;
    expect(result.type).toBe('file.download_done');
    expect(result.content).toBe('aGVsbG8=');
  });

  it('download error for expired handle', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    const promise = bridge.sendFileTransferRequest('dl-2', {
      type: 'file.download', downloadId: 'dl-2', attachmentId: 'expired.txt',
    }, 5000);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: 'file.download_error',
      downloadId: 'dl-2',
      message: 'expired',
    })));
    await flushAsync();

    const result = await promise;
    expect(result.type).toBe('file.download_error');
    expect(result.message).toBe('expired');
  });

  it('correlates daemon attachment deletion responses by requestId', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    const promise = bridge.sendFileTransferRequest('delete-1', {
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'delete-1',
      attachmentId: 'abc123.txt',
    }, 5000);

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: FILE_TRANSFER_MSG.DELETE_DONE,
      requestId: 'delete-1',
    })));
    await flushAsync();

    await expect(promise).resolves.toEqual({
      type: FILE_TRANSFER_MSG.DELETE_DONE,
      requestId: 'delete-1',
    });
  });

  it('orphan responses are silently discarded', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    // No pending request for this uploadId
    const resolved = bridge.resolveFileTransfer('nonexistent', {
      type: 'file.upload_done', uploadId: 'nonexistent',
    });
    expect(resolved).toBe(false);
  });

  it('daemon disconnect immediately rejects pending file transfers', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb('valid-hash'));

    const promise = bridge.sendFileTransferRequest('upload-dc', {
      type: 'file.upload', uploadId: 'upload-dc',
    }, 30000);

    // Simulate daemon disconnect
    daemon.close(1001, 'going away');
    await flushAsync();

    await expect(promise).rejects.toThrow('daemon_disconnected');
  });
});
