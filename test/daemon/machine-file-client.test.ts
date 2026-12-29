import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_TRANSFER_LIMITS, FILE_TRANSFER_RESUMABLE_UPLOAD } from '../../shared/transport/file-transfer.js';
import { MACHINE_DIRECT_FILE_TRANSFER_MSG } from '../../shared/machine-direct-file-transfer.js';
import { AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON } from '../../shared/shared-machine-authority.js';
import { fetchFileFromMachine, sendFileToMachine } from '../../src/daemon/machine-file-client.js';

const { startMachineDirectSenderMock, startMachineDirectFetchReceiverMock } = vi.hoisted(() => ({
  startMachineDirectSenderMock: vi.fn(),
  startMachineDirectFetchReceiverMock: vi.fn(),
}));

vi.mock('../../src/daemon/machine-direct-transfer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/daemon/machine-direct-transfer.js')>()),
  startMachineDirectSender: startMachineDirectSenderMock,
  startMachineDirectFetchReceiver: startMachineDirectFetchReceiverMock,
}));

const dirs: string[] = [];
beforeEach(() => {
  startMachineDirectFetchReceiverMock.mockResolvedValue(null);
});
afterEach(async () => {
  startMachineDirectSenderMock.mockReset();
  startMachineDirectFetchReceiverMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function attachment(id: string, daemonPath: string) {
  return {
    id,
    source: 'local',
    serverId: 'controlled-1',
    daemonPath,
    size: 5,
    createdAt: new Date().toISOString(),
    downloadable: true,
  };
}

function sourceIdentity(version = 1, size = 5) {
  return { size, mtimeMs: version, device: 7, inode: version };
}

describe('machine file client', () => {
  it('falls back to relay when the direct control request stalls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-direct-stall-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'stall.txt');
    await writeFile(sourcePath, 'hello');
    const close = vi.fn();
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.0.2.1', port: 45123 }],
      completion: new Promise(() => {}),
      close,
    });
    const fetchMock = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-direct-upload')) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
        });
      }
      if (pathname.includes('/r2-relay/')) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        attachment: attachment('s'.repeat(32), '/staging/stall.txt'),
      }), { status: 200 }));
    });
    const resultPromise = sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchMock as typeof fetch,
      timeoutPolicy: { directControlMs: 25, directStallMs: 25, relayAttemptMs: 25, relayTotalMs: 100 },
    });
    await expect(resultPromise).resolves.toMatchObject({ transport: 'relay', attachmentId: 's'.repeat(32) });
    expect(close).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps a slow direct transfer alive while progress continues', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-direct-progress-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'progress.bin');
    const size = FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1;
    await writeFile(sourcePath, '');
    await truncate(sourcePath, size);
    const close = vi.fn();
    let progress: (() => void) | undefined;
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.0.2.1', port: 45123 }],
      completion: Promise.resolve(),
      close,
      onProgress(listener: () => void) {
        progress = listener;
        return () => { progress = undefined; };
      },
    });
    const fetchMock = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (!pathname.endsWith('/machine-direct-upload')) {
        return Promise.reject(new Error('relay must not be attempted'));
      }
      return new Promise<Response>((resolve) => {
        const heartbeat = setInterval(() => progress?.(), 5);
        setTimeout(() => {
          clearInterval(heartbeat);
          resolve(new Response(JSON.stringify({
            type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
            requestId: JSON.parse(String(init?.body)).requestId,
            attachment: { ...attachment('p'.repeat(32), '/uploads/progress.bin'), size },
          }), { status: 200 }));
        }, 120);
      });
    });

    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchMock as typeof fetch,
      timeoutPolicy: { directControlMs: 20, directStallMs: 20, relayAttemptMs: 20 },
    })).resolves.toMatchObject({ transport: 'direct', attachmentId: 'p'.repeat(32) });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('bounds a repeated send when the first upload left direct control indeterminate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-repeat-stall-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'repeat.bin');
    await writeFile(sourcePath, 'hello');
    const closes = [vi.fn(), vi.fn()];
    startMachineDirectSenderMock
      .mockResolvedValueOnce({
        candidates: [{ host: '192.0.2.1', port: 45123 }],
        completion: Promise.resolve(),
        close: closes[0],
      })
      .mockResolvedValueOnce({
        candidates: [{ host: '192.0.2.1', port: 45123 }],
        completion: Promise.resolve(),
        close: closes[1],
      });
    let directCalls = 0;
    const fetchMock = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (!pathname.endsWith('/machine-direct-upload')) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          attachment: attachment('r'.repeat(32), '/staging/repeat.bin'),
        }), { status: 200 }));
      }
      directCalls += 1;
      if (directCalls === 1) {
        const request = JSON.parse(String(init?.body)) as { requestId: string };
        return Promise.resolve(new Response(JSON.stringify({
          type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
          requestId: request.requestId,
          attachment: attachment('r'.repeat(32), '/uploads/repeat.bin'),
        }), { status: 200 }));
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
      });
    });
    const timeoutPolicy = { directControlMs: 25, directStallMs: 25, relayAttemptMs: 25 };
    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchMock as typeof fetch, timeoutPolicy,
    })).resolves.toMatchObject({ transport: 'direct' });
    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchMock as typeof fetch, timeoutPolicy,
    })).resolves.toMatchObject({ transport: 'relay' });
    expect(directCalls).toBe(2);
    expect(closes[0]).toHaveBeenCalledOnce();
    expect(closes[1]).toHaveBeenCalledOnce();
  });

  it('returns a terminal error when relay attempts keep stalling', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-relay-stall-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'relay-stall.txt');
    await writeFile(sourcePath, 'hello');
    startMachineDirectSenderMock.mockResolvedValueOnce(null);
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
    }));
    const resultPromise = sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchMock as typeof fetch,
      timeoutPolicy: { directControlMs: 25, directStallMs: 25, relayAttemptMs: 25, relayTotalMs: 100 },
    });
    await expect(resultPromise).rejects.toMatchObject({ kind: 'transport' });
    expect(fetchMock).toHaveBeenCalled();
  });

  it('cancels a direct control response whose body stalls after headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-control-body-stall-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'body-stall.txt');
    await writeFile(sourcePath, 'hello');
    const close = vi.fn();
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.0.2.1', port: 45123 }],
      completion: Promise.resolve(),
      close,
    });
    const fetchMock = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-direct-upload')) {
        const response = new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
        return Promise.resolve(response);
      }
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        attachment: attachment('b'.repeat(32), '/staging/body-stall.txt'),
      }), { status: 200 }));
    });
    const resultPromise = sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchMock as typeof fetch,
      timeoutPolicy: { directControlMs: 25, directStallMs: 25, relayAttemptMs: 25, relayTotalMs: 100 },
    });
    await expect(resultPromise).resolves.toMatchObject({ transport: 'relay', attachmentId: 'b'.repeat(32) });
    expect(close).toHaveBeenCalledOnce();
  });

  it('uploads a regular file through the existing multipart route', async () => {
    startMachineDirectSenderMock.mockResolvedValueOnce(null);
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-send-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'a.txt');
    await writeFile(sourcePath, 'hello');
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeInstanceOf(FormData);
      expect(init?.headers).toMatchObject({
        'X-Server-Id': 'full-1',
        authorization: 'Bearer token',
        'x-imcodes-shared-machine-authority': 'signed-turn',
      });
      return new Response(JSON.stringify({ ok: true, attachment: attachment('a'.repeat(32), '/staging/a.txt') }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example',
      sourceServerId: 'full-1',
      sourceToken: 'token',
      sharedMachineAuthority: 'signed-turn',
      targetServerId: 'controlled-1',
      sourcePath,
      fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toEqual({ size: 5, attachmentId: 'a'.repeat(32), transport: 'relay', remotePath: '/staging/a.txt' });
  });

  it('uploads machine relay bytes in receiver-acknowledged chunks', async () => {
    startMachineDirectSenderMock.mockResolvedValueOnce(null);
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-send-resume-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'large.bin');
    const size = FILE_TRANSFER_RESUMABLE_UPLOAD.CHUNK_BYTES + 2;
    await writeFile(sourcePath, '');
    await truncate(sourcePath, size);
    const offsets: number[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      offsets.push(Number(form.get('uploadOffset')));
      if (offsets.length === 1) {
        return new Response(JSON.stringify({
          ok: true,
          complete: false,
          committedBytes: FILE_TRANSFER_RESUMABLE_UPLOAD.CHUNK_BYTES,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        ok: true,
        attachment: { ...attachment('a'.repeat(32), '/staging/large.bin'), size },
      }), { status: 200 });
    });

    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({ size, transport: 'relay' });
    expect(offsets).toEqual([0, FILE_TRANSFER_RESUMABLE_UPLOAD.CHUNK_BYTES]);
  });

  it('rejects a source symlink before network dispatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-symlink-'));
    dirs.push(dir);
    const target = join(dir, 'target.txt');
    const sourcePath = join(dir, 'link.txt');
    await writeFile(target, 'hello');
    await symlink(target, sourcePath);
    const fetchImpl = vi.fn();
    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1', sourcePath,
      fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toMatchObject({ kind: 'malformed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('automatically falls back to staged multipart upload when direct control rejects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fallback-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'fallback.txt');
    await writeFile(sourcePath, 'hello');
    const close = vi.fn();
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.168.2.145', port: 45123 }],
      completion: Promise.resolve(),
      close,
    });
    let directClientUploadId = '';
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-direct-upload')) {
        expect(init?.headers).toMatchObject({ 'content-type': 'application/json' });
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body).not.toHaveProperty('content');
        expect(body.candidates).toEqual(expect.any(Array));
        directClientUploadId = String(body.clientUploadId);
        return new Response(JSON.stringify({ error: 'capability_unavailable' }), { status: 409 });
      }
      if (pathname.includes('/r2-relay/')) {
        return new Response(null, { status: 204 });
      }
      expect(pathname).toBe('/api/server/controlled-1/upload');
      expect(init?.body).toBeInstanceOf(FormData);
      expect((init?.body as FormData).get('clientUploadId')).toBe(directClientUploadId);
      return new Response(JSON.stringify({ ok: true, attachment: attachment('d'.repeat(32), '/staging/fallback.txt') }), { status: 200 });
    });

    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1', sourcePath,
      fetchImpl: fetchMock as typeof fetch,
    })).resolves.toMatchObject({ attachmentId: 'd'.repeat(32), transport: 'relay', remotePath: '/staging/fallback.txt' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledOnce();
  });

  it('reports the direct stage and relay byte boundary when both paths fail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-transfer-stages-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'stages.txt');
    await writeFile(sourcePath, 'hello');
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.0.2.1', port: 45123 }],
      completion: Promise.resolve(),
      close: vi.fn(),
    });
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.includes('/r2-relay/')) return new Response(null, { status: 204 });
      return pathname.endsWith('/machine-direct-upload')
        ? new Response(JSON.stringify({ error: 'direct_timeout' }), { status: 504 })
        : new Response(JSON.stringify({ error: 'relay_denied' }), { status: 400 });
    });

    const error = await sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: fetchMock as typeof fetch,
    }).catch((value: unknown) => value as { kind?: string; message?: string });
    expect(error).toMatchObject({ kind: 'http_status' });
    expect(error.message).toContain('direct upload rejected at control response: direct_timeout');
    expect(error.message).toContain('relay upload rejected at 0/5 bytes: relay_denied');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('falls back when a direct success response is correlated to another request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-mismatched-direct-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'mismatch.txt');
    await writeFile(sourcePath, 'hello');
    const close = vi.fn();
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.168.2.145', port: 45123 }],
      completion: Promise.resolve(),
      close,
    });
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-direct-upload')) {
        return new Response(JSON.stringify({
          type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
          requestId: 'x'.repeat(32),
          attachment: attachment('f'.repeat(32), '/uploads/wrong.txt'),
        }), { status: 200 });
      }
      if (pathname.includes('/r2-relay/')) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({
        ok: true,
        attachment: attachment('a'.repeat(32), '/staging/mismatch.txt'),
      }), { status: 200 });
    });

    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1', sourcePath,
      fetchImpl: fetchMock as typeof fetch,
    })).resolves.toMatchObject({ attachmentId: 'a'.repeat(32), transport: 'relay', remotePath: '/staging/mismatch.txt' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns direct success without multipart, including above the relay ceiling', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-direct-client-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'large.bin');
    const size = FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1;
    await writeFile(sourcePath, '');
    await truncate(sourcePath, size);
    const close = vi.fn();
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '10.20.30.211', port: 45124 }],
      completion: Promise.resolve(),
      close,
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new URL(String(url)).pathname).toBe('/api/server/controlled-1/machine-direct-upload');
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(request.size).toBe(size);
      return new Response(JSON.stringify({
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
        requestId: request.requestId,
        attachment: {
          id: 'e'.repeat(32), source: 'upload', serverId: 'controlled-1', daemonPath: '/uploads/large.bin',
          originalName: 'large.bin', size, createdAt: new Date().toISOString(), downloadable: true,
        },
      }), { status: 200 });
    });

    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1', sourcePath,
      fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toEqual({ size, attachmentId: 'e'.repeat(32), transport: 'direct', remotePath: '/uploads/large.bin' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('downloads to a sibling temp file and commits the explicit destination', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'downloaded.txt');
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        attachment: attachment('b'.repeat(32), 'C:\\Temp\\a.txt'),
        sourceIdentity: sourceIdentity(),
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('hello', { status: 200, headers: { 'content-length': '5' } }));

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example',
      sourceServerId: 'full-1',
      sourceToken: 'token',
      targetServerId: 'controlled-1',
      sourcePath: 'C:\\Temp\\a.txt',
      destinationPath,
      fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toEqual({ size: 5, attachmentId: 'b'.repeat(32), transport: 'relay', destinationPath });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello');
  });

  it('falls back to the existing Server download when reverse-direct control rejects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-fallback-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'fallback.txt');
    const close = vi.fn();
    startMachineDirectFetchReceiverMock.mockResolvedValueOnce({
      candidates: [{ host: '10.20.30.211', port: 45125 }],
      completion: new Promise(() => {}),
      close,
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-direct-fetch')) {
        return new Response(JSON.stringify({ error: 'connect_failed' }), { status: 409 });
      }
      if (pathname.endsWith('/machine-file-handle')) {
        return new Response(JSON.stringify({
          ok: true,
          attachment: attachment('b'.repeat(32), '/tmp/source.txt'),
          sourceIdentity: sourceIdentity(),
        }), { status: 200 });
      }
      if (pathname.includes('/r2-relay/')) {
        return new Response(null, { status: 204 });
      }
      expect(pathname).toContain('/uploads/');
      return new Response('hello', { status: 200, headers: { 'content-length': '5' } });
    });
    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toEqual({ size: 5, attachmentId: 'b'.repeat(32), transport: 'relay', destinationPath });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledOnce();
  });

  describe('relay fetch rides out connect-phase network failures', () => {
    const FAST_RETRY = { baseDelayMs: 1, maxDelayMs: 1 };

    function connectTimeout(): TypeError {
      return Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(
          new Error('Connect Timeout Error (attempted address: relay.example:443, timeout: 10000ms)'),
          { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' },
        ),
      });
    }

    async function setup(name: string) {
      const dir = await mkdtemp(join(tmpdir(), `imcodes-machine-fetch-${name}-`));
      dirs.push(dir);
      startMachineDirectFetchReceiverMock.mockResolvedValueOnce({
        candidates: [{ host: '10.20.30.211', port: 45125 }],
        completion: new Promise(() => {}),
        close: vi.fn(),
      });
      return { dir, destinationPath: join(dir, `${name}.txt`) };
    }

    function routes(failures: { handle?: number; download?: number }) {
      let handleLeft = failures.handle ?? 0;
      let downloadLeft = failures.download ?? 0;
      const calls = { handle: 0, download: 0 };
      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith('/machine-direct-fetch')) {
          return new Response(JSON.stringify({ error: 'connect_failed' }), { status: 409 });
        }
        if (pathname.endsWith('/machine-file-handle')) {
          calls.handle += 1;
          if (handleLeft > 0) { handleLeft -= 1; throw connectTimeout(); }
          return new Response(JSON.stringify({
            ok: true,
            attachment: attachment('c'.repeat(32), '/tmp/source.txt'),
            sourceIdentity: sourceIdentity(),
          }), { status: 200 });
        }
        if (pathname.includes('/r2-relay/')) {
          return new Response(null, { status: 204 });
        }
        calls.download += 1;
        if (downloadLeft > 0) { downloadLeft -= 1; throw connectTimeout(); }
        return new Response('hello', { status: 200, headers: { 'content-length': '5' } });
      });
      return { fetchImpl, calls };
    }

    it('retries the file-handle request after connect timeouts instead of failing the fetch', async () => {
      const { destinationPath } = await setup('handle-flaky');
      const { fetchImpl, calls } = routes({ handle: 3 });
      await expect(fetchFileFromMachine({
        serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
        sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
        timeoutPolicy: { preConnectRetry: FAST_RETRY },
      })).resolves.toMatchObject({ size: 5, transport: 'relay', destinationPath });
      await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello');
      expect(calls).toEqual({ handle: 4, download: 1 });
    });

    it('retries the relay download request after connect timeouts', async () => {
      const { destinationPath } = await setup('download-flaky');
      const { fetchImpl, calls } = routes({ download: 2 });
      await expect(fetchFileFromMachine({
        serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
        sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
        timeoutPolicy: { preConnectRetry: FAST_RETRY },
      })).resolves.toMatchObject({ size: 5, transport: 'relay', destinationPath });
      await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello');
      expect(calls).toEqual({ handle: 1, download: 3 });
    });

    it('gives up with a transport error after the bounded number of attempts on a dead network', async () => {
      const { destinationPath } = await setup('handle-dead');
      const { fetchImpl, calls } = routes({ handle: 99 });
      await expect(fetchFileFromMachine({
        serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
        sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
        timeoutPolicy: { preConnectRetry: { ...FAST_RETRY, maxAttempts: 4 } },
      })).rejects.toMatchObject({ kind: 'transport', message: expect.stringContaining('relay file handle transport failed') });
      expect(calls).toEqual({ handle: 4, download: 0 });
    });
  });

  it('continues HTTP fallback from the prefix committed by reverse direct', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-resume-fallback-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'fallback.txt');
    startMachineDirectFetchReceiverMock.mockImplementationOnce(async (options: { tempPath: string }) => {
      await writeFile(options.tempPath, 'he');
      const { bindMachineFetchResumeIdentity } = await import('../../src/daemon/machine-direct-transfer.js');
      await bindMachineFetchResumeIdentity(options.tempPath, sourceIdentity());
      return {
        candidates: [{ host: '10.20.30.211', port: 45125 }],
        completion: new Promise(() => {}),
        close: vi.fn(),
      };
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-direct-fetch')) {
        return new Response(JSON.stringify({ error: 'connect_failed' }), { status: 409 });
      }
      if (pathname.endsWith('/machine-file-handle')) {
        return new Response(JSON.stringify({
          ok: true,
          attachment: attachment('b'.repeat(32), '/tmp/source.txt'),
          sourceIdentity: sourceIdentity(),
        }), { status: 200 });
      }
      expect(new Headers(init?.headers).get('range')).toBe('bytes=2-');
      return new Response('llo', {
        status: 206,
        headers: { 'content-length': '3', 'content-range': 'bytes 2-4/5' },
      });
    });
    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({ size: 5, transport: 'relay', destinationPath });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello');
  });

  it('discards a relay partial when the remote source identity changes between attempts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-source-replaced-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'downloaded.txt');
    let sourceVersion = 1;
    let downloadAttempt = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-file-handle')) {
        return new Response(JSON.stringify({
          ok: true,
          attachment: attachment((sourceVersion === 1 ? 'b' : 'c').repeat(32), '/tmp/source.txt'),
          sourceIdentity: sourceIdentity(sourceVersion),
        }), { status: 200 });
      }
      if (pathname.includes('/r2-relay/')) {
        return new Response(null, { status: 204 });
      }
      downloadAttempt += 1;
      if (downloadAttempt === 1) {
        let sentPrefix = false;
        const interrupted = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sentPrefix) {
              sentPrefix = true;
              controller.enqueue(new TextEncoder().encode('AA'));
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
            controller.error(new Error('connection_lost'));
          },
        });
        return new Response(interrupted, { status: 200, headers: { 'content-length': '5' } });
      }
      const range = new Headers(init?.headers).get('range');
      if (range === 'bytes=2-') {
        return new Response('llo', {
          status: 206,
          headers: { 'content-length': '3', 'content-range': 'bytes 2-4/5' },
        });
      }
      expect(range, 'a replacement source must never reuse the old prefix').toBeNull();
      return new Response('hello', { status: 200, headers: { 'content-length': '5' } });
    });

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toMatchObject({ kind: 'transport' });
    await expect(readFile(join(dir, '.downloaded.txt.imcodes-resume.part'), 'utf8')).resolves.toBe('AA');
    sourceVersion = 2;

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({ size: 5, transport: 'relay', destinationPath });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello');
  });

  it('restarts an unauthenticated full-size temp instead of committing stale equal-length bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-stale-full-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'downloaded.txt');
    await writeFile(join(dir, '.downloaded.txt.imcodes-resume.part'), 'stale');
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        attachment: attachment('b'.repeat(32), '/tmp/source.txt'),
        sourceIdentity: sourceIdentity(),
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementationOnce(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(new Headers(init?.headers).has('range')).toBe(false);
        return new Response('fresh', { status: 200, headers: { 'content-length': '5' } });
      });

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/source.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({ size: 5, transport: 'relay', destinationPath });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('fresh');
  });

  it('reports a direct-required error when reverse direct fails above the relay ceiling', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-too-large-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'too-large.bin');
    startMachineDirectFetchReceiverMock.mockResolvedValueOnce({
      candidates: [{ host: '10.20.30.211', port: 45125 }],
      completion: new Promise(() => {}),
      close: vi.fn(),
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      return pathname.endsWith('/machine-direct-fetch')
        ? new Response(JSON.stringify({ error: 'connect_failed' }), { status: 409 })
        : new Response(JSON.stringify({ error: 'file_too_large' }), { status: 400 });
    });
    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/too-large.bin', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toMatchObject({ kind: 'malformed', message: 'source file is too large for Server relay fallback' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(readFile(destinationPath)).rejects.toThrow();
  });

  it('fetches directly through the shared encrypted path without invoking relay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-direct-client-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'direct.bin');
    const close = vi.fn();
    startMachineDirectFetchReceiverMock.mockImplementationOnce(async (options: { tempPath: string }) => {
      await writeFile(options.tempPath, 'hello');
      return {
        candidates: [{ host: '10.20.30.211', port: 45125 }],
        completion: Promise.resolve({ size: 5, originalName: 'source.bin' }),
        close,
      };
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new URL(String(url)).pathname).toBe('/api/server/controlled-1/machine-direct-fetch');
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(request).toMatchObject({ sourcePath: '/tmp/source.bin', candidates: expect.any(Array) });
      return new Response(JSON.stringify({
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
        requestId: request.requestId,
        size: 5,
      }), { status: 200 });
    });

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/source.bin', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({ size: 5, transport: 'direct', destinationPath, attachmentId: expect.any(String) });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello');
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('accepts a reverse-direct file above the relay ceiling', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-direct-large-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'large.bin');
    const size = FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1;
    startMachineDirectFetchReceiverMock.mockImplementationOnce(async (options: { tempPath: string }) => {
      await writeFile(options.tempPath, '');
      await truncate(options.tempPath, size);
      return {
        candidates: [{ host: '10.20.30.211', port: 45125 }],
        completion: Promise.resolve({ size, originalName: 'large.bin' }),
        close: vi.fn(),
      };
    });
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE, requestId: request.requestId, size }), { status: 200 });
    });
    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/large.bin', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({ size, transport: 'direct', destinationPath });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('does not overwrite an existing destination by default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-no-overwrite-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'downloaded.txt');
    await writeFile(destinationPath, 'keep');
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true,
      attachment: attachment('b'.repeat(32), '/tmp/a.txt'),
    }), { status: 200 }));

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/a.txt', destinationPath, fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toMatchObject({ kind: 'malformed', message: 'destination already exists' });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('keep');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('atomically replaces an existing regular destination only when overwrite is explicit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-overwrite-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'downloaded.txt');
    await writeFile(destinationPath, 'old');
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true,
      attachment: { ...attachment('c'.repeat(32), '/tmp/new.txt'), size: 9 },
      sourceIdentity: sourceIdentity(1, 9),
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('new-value', { status: 200, headers: { 'content-length': '9' } }));

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/new.txt', destinationPath, overwrite: true, fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toMatchObject({ size: 9, destinationPath });
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('new-value');
  });

  it('preserves structured 403 turn_authority_invalidated details across upload, handle, and download failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-403-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'hello.txt');
    await writeFile(sourcePath, 'hello');
    const destinationPath = join(dir, 'out.txt');

    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.168.2.145', port: 45123 }],
      completion: Promise.resolve(),
      close: vi.fn(),
    });
    const sendFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'turn_authority_invalidated',
      reason: 'turn_authority_invalidated',
    }), { status: 403 }));
    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath, fetchImpl: sendFetch as typeof fetch,
    })).rejects.toMatchObject({
      kind: 'http_status',
      details: { status: 403, serverError: 'turn_authority_invalidated', serverReason: 'turn_authority_invalidated' },
    });

    const handleFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'turn_authority_invalidated',
      reason: 'turn_authority_invalidated',
    }), { status: 403 }));
    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath: '/tmp/a.txt', destinationPath, fetchImpl: handleFetch as typeof fetch,
    })).rejects.toMatchObject({
      kind: 'http_status',
      details: { status: 403, serverError: 'turn_authority_invalidated', serverReason: 'turn_authority_invalidated' },
    });

    const downloadFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        attachment: { ...attachment('d'.repeat(32), '/tmp/dl.txt'), size: 5 },
        sourceIdentity: sourceIdentity(1, 5),
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: 'turn_authority_invalidated',
        reason: 'turn_authority_invalidated',
      }), { status: 403 }));
    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token', targetServerId: 'controlled-1',
      sourcePath: '/tmp/dl.txt', destinationPath, fetchImpl: downloadFetch as typeof fetch,
    })).rejects.toMatchObject({
      kind: 'http_status',
      details: { status: 403, serverError: 'turn_authority_invalidated', serverReason: 'turn_authority_invalidated' },
      message: expect.stringContaining('turn_authority_invalidated'),
    });

    // Large file hitting 403 on direct /machine-direct-upload fails fast with 403 turn_authority_invalidated
    // instead of falling through to the size limit error ("source file is too large").
    const oversizedPath = join(dir, 'oversized.bin');
    await writeFile(oversizedPath, '');
    await truncate(oversizedPath, FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1);
    startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.168.2.145', port: 45123 }],
      completion: Promise.resolve(),
      close: vi.fn(),
    });
    const oversizedDirect403 = vi.fn(async () => new Response(JSON.stringify({
      error: 'turn_authority_invalidated',
      reason: 'turn_authority_invalidated',
    }), { status: 403 }));
    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath: oversizedPath, fetchImpl: oversizedDirect403 as typeof fetch,
    })).rejects.toMatchObject({
      kind: 'http_status',
      details: { status: 403, serverError: 'turn_authority_invalidated', serverReason: 'turn_authority_invalidated' },
    });

    // Direct /machine-direct-fetch returning 403 fails fast without falling back to /machine-file-handle.
    startMachineDirectFetchReceiverMock.mockResolvedValueOnce({
      candidates: [{ host: '192.168.2.145', port: 45124 }],
      completion: Promise.resolve({ size: 5 }),
      close: vi.fn(),
    });
    const directFetch403 = vi.fn(async () => new Response(JSON.stringify({
      error: 'turn_authority_invalidated',
      reason: 'turn_authority_invalidated',
    }), { status: 403 }));
    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath: '/tmp/direct.txt', destinationPath,
      fetchImpl: directFetch403 as typeof fetch,
    })).rejects.toMatchObject({
      kind: 'http_status',
      details: { status: 403, serverError: 'turn_authority_invalidated', serverReason: 'turn_authority_invalidated' },
    });
    expect(directFetch403).toHaveBeenCalledTimes(1);

    // Arbitrary upstream prose and secret tokens are never echoed in MachineControlPlaneError.
    const leakFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'leaked_secret_xyz trg_tok999',
      reason: 'unknown_upstream_code',
    }), { status: 403 }));
    const leakErr = await fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath: '/tmp/leak.txt', destinationPath,
      fetchImpl: leakFetch as typeof fetch,
    }).catch((e) => e);
    expect(leakErr.message).not.toContain('leaked_secret_xyz');
    expect(leakErr.message).not.toContain('trg_tok999');
    expect(leakErr.message).not.toContain('unknown_upstream_code');

    // Generic wrapper reason must not hide specific allowlisted host-policy code in error field.
    const policyFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'private_device_blocked_for_host',
      reason: 'target_forbidden',
    }), { status: 403 }));
    const policyErr = await fetchFileFromMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'token',
      targetServerId: 'controlled-1', sourcePath: '/tmp/policy.txt', destinationPath,
      fetchImpl: policyFetch as typeof fetch,
    }).catch((e) => e);
    expect(policyErr.message).toContain('private_device_blocked_for_host');
  });

  it('downloads Rust edge pth_ handles cleanly over relay fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-rust-pth-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'edge.log');
    const pthId = 'pth_0123456789abcdef01234567';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        attachment: { ...attachment(pthId, '/tmp/edge.log'), size: 8 },
        sourceIdentity: sourceIdentity(1, 8),
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('edge-log', { status: 200, headers: { 'content-length': '8' } }));

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example',
      sourceServerId: 'full-1',
      sourceToken: 'token',
      targetServerId: 'controlled-1',
      sourcePath: '/tmp/edge.log',
      destinationPath,
      fetchImpl: fetchMock as typeof fetch,
    })).resolves.toMatchObject({ transport: 'relay', attachmentId: pthId, size: 8, destinationPath });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2]![0])).toContain(`/api/server/controlled-1/uploads/${pthId}/download`);
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('edge-log');
  });

  it('resumes relay fallback cleanly with >53-bit uint64 NTFS sourceIdentity (string and cross-format number)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-ntfs-relay-'));
    dirs.push(dir);
    const destinationPath = join(dir, 'ntfs.bin');
    const pthId = 'pth_fedcba9876543210fedcba98';
    const partPath = join(dir, '.ntfs.bin.imcodes-resume.part');
    await writeFile(partPath, 'hello-');
    const { bindMachineFetchResumeIdentity } = await import('../../src/daemon/machine-direct-transfer.js');
    await bindMachineFetchResumeIdentity(partPath, {
      size: 11,
      mtimeMs: 1700000000789,
      device: 42,
      inode: '57420895249428693',
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        attachment: { ...attachment(pthId, 'C:\\Users\\k\\ntfs.bin'), size: 11 },
        sourceIdentity: {
          size: 11,
          mtimeMs: 1700000000789,
          device: '42',
          inode: '57420895249428693',
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('world', {
        status: 206,
        headers: {
          'content-length': '5',
          'content-range': 'bytes 6-10/11',
        },
      }));

    await expect(fetchFileFromMachine({
      serverUrl: 'https://relay.example',
      sourceServerId: 'full-1',
      sourceToken: 'token',
      targetServerId: 'controlled-1',
      sourcePath: 'C:\\Users\\k\\ntfs.bin',
      destinationPath,
      fetchImpl: fetchMock as typeof fetch,
    })).resolves.toMatchObject({ transport: 'relay', attachmentId: pthId, size: 11, destinationPath });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[2]![1]?.headers as Record<string, string>)?.range).toBe('bytes=6-');
    await expect(readFile(destinationPath, 'utf8')).resolves.toBe('hello-world');
  });

  it('opt-in fallbackToR2OnDirectTargetForbidden falls back on old server 403 target_forbidden while keeping default and auth denials fail-closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fallback-403-'));
    dirs.push(dir);
    const sourcePath = join(dir, 'note.txt');
    await writeFile(sourcePath, 'hello');

    const mockDirect = () => startMachineDirectSenderMock.mockResolvedValueOnce({
      candidates: [{ host: '192.168.2.145', port: 45123 }],
      completion: Promise.resolve(),
      close: vi.fn(),
    });

    // 1. Default (false/omitted) stays strictly fail-closed 403 target_forbidden (never touches r2-relay).
    mockDirect();
    const defaultFetch = vi.fn(async () => new Response(JSON.stringify({ error: 'target_forbidden' }), { status: 403 }));
    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'tok',
      targetServerId: 'full-2', sourcePath, allowHttpRelay: false, fetchImpl: defaultFetch as typeof fetch,
    })).rejects.toMatchObject({ kind: 'http_status', details: { status: 403, serverError: 'target_forbidden' } });
    expect(defaultFetch).toHaveBeenCalledTimes(1);

    // 2. Opt-in fallbackToR2OnDirectTargetForbidden: true falls through to Tier 2 R2 on 403 target_forbidden.
    mockDirect();
    const r2FallbackFetch = vi.fn(async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/machine-direct-upload')) {
        return new Response(JSON.stringify({ error: 'target_forbidden' }), { status: 403 });
      }
      if (pathname.endsWith('/r2-relay/uploads')) {
        return new Response(JSON.stringify({
          id: 'upl_1234567890',
          url: 'https://r2.example.invalid/put-1',
        }), { status: 200 });
      }
      if (String(url).startsWith('https://r2.example.invalid/put-1')) {
        return new Response(null, { status: 200 });
      }
      if (pathname.endsWith('/r2-relay/uploads/upl_1234567890/commit')) {
        return new Response(JSON.stringify({
          ok: true,
          attachment: { ...attachment('e'.repeat(32), '/remote/note.txt'), serverId: 'full-2', size: 5 },
        }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    await expect(sendFileToMachine({
      serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'tok',
      targetServerId: 'full-2', sourcePath, allowHttpRelay: false,
      fallbackToR2OnDirectTargetForbidden: true, fetchImpl: r2FallbackFetch as typeof fetch,
    })).resolves.toMatchObject({ transport: 'r2_relay', remotePath: '/remote/note.txt', size: 5 });

    // 3. Authority denials and policy errors ALWAYS fail closed 403 even with fallbackToR2OnDirectTargetForbidden: true.
    for (const [body, headers] of [
      [{ error: 'turn_authority_invalidated', reason: 'turn_authority_invalidated' }, {}],
      [{ error: 'target_forbidden' }, { [AUTHORITY_DENIAL_HEADER]: TURN_AUTHORITY_INVALIDATED_REASON }],
      [{ error: 'target_forbidden', reason: 'exec_disabled' }, {}],
      [{ error: 'scoped_auth' }, {}],
      [{ error: 'exec_disabled' }, {}],
    ] as const) {
      mockDirect();
      const deniedFetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 403, headers }));
      await expect(sendFileToMachine({
        serverUrl: 'https://relay.example', sourceServerId: 'full-1', sourceToken: 'tok',
        targetServerId: 'full-2', sourcePath, allowHttpRelay: false,
        fallbackToR2OnDirectTargetForbidden: true, fetchImpl: deniedFetch as typeof fetch,
      })).rejects.toMatchObject({ kind: 'http_status', details: { status: 403 } });
      expect(deniedFetch).toHaveBeenCalledTimes(1);
    }
  });
});
