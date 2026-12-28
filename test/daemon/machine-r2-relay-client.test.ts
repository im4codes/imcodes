import { access, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MACHINE_FILE_TRANSFER_TRANSPORT } from '../../shared/machine-direct-file-transfer.js';
import { fetchFileFromMachine, sendFileToMachine } from '../../src/daemon/machine-file-client.js';

vi.mock('../../src/daemon/machine-direct-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/machine-direct-transfer.js')>();
  return {
    ...actual,
    startMachineDirectSender: vi.fn(async () => { throw new Error('direct_unreachable'); }),
    startMachineDirectFetchReceiver: vi.fn(async () => { throw new Error('direct_unreachable'); }),
  };
});

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

function ndjsonResponse(events: unknown[], status = 200): Response {
  const text = events.map((e) => `${JSON.stringify(e)}\n`).join('');
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

describe('machine-file-client Tier 2 R2 relay & allowHttpRelay guard', () => {
  let dir: string;
  let sourceFile: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'imcodes-r2-client-test-'));
    sourceFile = join(dir, 'sample.txt');
    await writeFile(sourceFile, 'hello-r2-world', 'utf8');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sendFileToMachine uses Tier 2 R2 single PUT when direct fails and R2 is enabled (zero /upload, no auth header to R2)', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, headers });

      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return jsonResponse({ id: 'upl_1234567890', url: 'https://r2.example.invalid/put/obj-1' });
      }
      if (url === 'https://r2.example.invalid/put/obj-1' && method === 'PUT') {
        expect(headers.get('authorization')).toBeNull();
        expect(headers.get('x-server-id')).toBeNull();
        return new Response(null, { status: 200 });
      }
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads/upl_1234567890/commit')) {
        return jsonResponse({
          ok: true,
          attachment: {
            id: 'att_r2_1',
            source: 'upload',
            serverId: 'srv-b',
            daemonPath: '/remote/uploads/att_r2_1/sample.txt',
            originalName: 'sample.txt',
            size: 14,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            downloadable: true,
          },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const res = await sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: sourceFile,
      allowHttpRelay: false,
      fetchImpl,
    });

    expect(res).toEqual({
      size: 14,
      attachmentId: 'att_r2_1',
      transport: MACHINE_FILE_TRANSFER_TRANSPORT.R2_RELAY,
      remotePath: '/remote/uploads/att_r2_1/sample.txt',
    });
    expect(calls.some((c) => c.url.endsWith('/api/server/srv-b/upload'))).toBe(false);
    expect(calls.some((c) => c.url === 'https://r2.example.invalid/put/obj-1')).toBe(true);
  });

  it('sendFileToMachine strictly forbids HTTP /upload when direct fails, R2 returns 204, and allowHttpRelay=false', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected HTTP relay call: ${url}`);
    };

    await expect(sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: sourceFile,
      allowHttpRelay: false,
      fetchImpl,
    })).rejects.toThrow(/http_relay_disabled/);

    expect(urls.filter((u) => u.endsWith('/upload'))).toHaveLength(0);
  });

  it('sendFileToMachine preserves default allowHttpRelay=true fallback when R2 returns 204', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/api/server/srv-b/upload')) {
        return jsonResponse({
          ok: true,
          attachment: {
            id: 'att_http_1',
            source: 'upload',
            serverId: 'srv-b',
            daemonPath: '/remote/uploads/att_http_1/sample.txt',
            originalName: 'sample.txt',
            size: 14,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            downloadable: true,
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const res = await sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: sourceFile,
      fetchImpl,
    });

    expect(res.transport).toBe(MACHINE_FILE_TRANSFER_TRANSPORT.RELAY);
    expect(urls.some((u) => u.endsWith('/api/server/srv-b/upload'))).toBe(true);
  });

  it('sendFileToMachine fails closed immediately on 403 from R2 stage (zero /upload)', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return jsonResponse({ error: 'forbidden' }, 403);
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: sourceFile,
      fetchImpl,
    })).rejects.toThrow(/forbidden|403/);

    expect(urls.filter((u) => u.endsWith('/upload'))).toHaveLength(0);
  });

  it('fetchFileFromMachine uses Tier 2 R2 download with sourceAttachmentId fast path (zero /uploads/:id/download, no auth header to R2)', async () => {
    const dest = join(dir, 'downloaded.txt');
    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, headers });

      if (url.endsWith('/api/server/srv-a/r2-relay/downloads/att_origin_123')) {
        return ndjsonResponse([
          { phase: 'preparing', loadedBytes: 0, totalBytes: 11, speedBps: 0, etaSeconds: null },
          { phase: 'ready', url: 'https://r2.example.invalid/get/obj-2' },
        ]);
      }
      if (url === 'https://r2.example.invalid/get/obj-2' && method === 'GET') {
        expect(headers.get('authorization')).toBeNull();
        expect(headers.get('x-server-id')).toBeNull();
        return new Response('hello-fetch', { status: 200, headers: { 'content-length': '11' } });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const res = await fetchFileFromMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-b',
      sourceToken: 'tok-b',
      targetServerId: 'srv-a',
      sourcePath: '/host/uploads/att_origin_123/pic.png',
      sourceAttachmentId: 'att_origin_123',
      destinationPath: dest,
      allowHttpRelay: false,
      fetchImpl,
    });

    expect(res).toEqual({
      size: 11,
      attachmentId: 'att_origin_123',
      transport: MACHINE_FILE_TRANSFER_TRANSPORT.R2_RELAY,
      destinationPath: dest,
    });
    expect(await readFile(dest, 'utf8')).toBe('hello-fetch');
    expect(calls.some((c) => c.url.includes('/machine-file-handle'))).toBe(false);
    expect(calls.some((c) => c.url.includes('/download'))).toBe(true); // only /r2-relay/downloads/...
    expect(calls.some((c) => /\/uploads\/[^/]+\/download$/.test(c.url))).toBe(false);
  });

  it('fetchFileFromMachine strictly forbids HTTP /uploads/:id/download when direct fails, R2 returns 204, and allowHttpRelay=false', async () => {
    const dest = join(dir, 'nope.txt');
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/api/server/srv-a/r2-relay/downloads/att_origin_123')) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected HTTP relay call: ${url}`);
    };

    await expect(fetchFileFromMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-b',
      sourceToken: 'tok-b',
      targetServerId: 'srv-a',
      sourcePath: '/host/uploads/att_origin_123/pic.png',
      sourceAttachmentId: 'att_origin_123',
      destinationPath: dest,
      allowHttpRelay: false,
      fetchImpl,
    })).rejects.toThrow(/http_relay_disabled/);

    expect(urls.filter((u) => /\/uploads\/[^/]+\/download$/.test(u))).toHaveLength(0);
    expect(urls.filter((u) => u.endsWith('/machine-file-handle'))).toHaveLength(0);
  });

  it('fetchFileFromMachine preserves default allowHttpRelay=true fallback when R2 returns 204', async () => {
    const dest = join(dir, 'fallback.txt');
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/api/server/srv-a/machine-file-handle')) {
        return jsonResponse({
          ok: true,
          attachment: {
            id: 'att_handle_1',
            source: 'local',
            serverId: 'srv-a',
            daemonPath: '/host/uploads/sample.txt',
            originalName: 'sample.txt',
            size: 5,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            downloadable: true,
          },
          sourceIdentity: {
            size: 5,
            mtimeMs: 1234,
            device: '1',
            inode: '2',
          },
        });
      }
      if (url.endsWith('/api/server/srv-a/r2-relay/downloads/att_handle_1')) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/api/server/srv-a/uploads/att_handle_1/download')) {
        return new Response('bytes', { status: 200, headers: { 'content-length': '5' } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const res = await fetchFileFromMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-b',
      sourceToken: 'tok-b',
      targetServerId: 'srv-a',
      sourcePath: '/host/uploads/sample.txt',
      destinationPath: dest,
      fetchImpl,
    });

    expect(res.transport).toBe(MACHINE_FILE_TRANSFER_TRANSPORT.RELAY);
    expect(await readFile(dest, 'utf8')).toBe('bytes');
    // Reuses the handle fetched during Tier 2 without calling machine-file-handle twice!
    expect(urls.filter((u) => u.endsWith('/machine-file-handle'))).toHaveLength(1);
    expect(urls.filter((u) => u.endsWith('/uploads/att_handle_1/download'))).toHaveLength(1);
  });

  it('fetchFileFromMachine fails closed on sensitive_path_forbidden error inside R2 NDJSON stream', async () => {
    const dest = join(dir, 'secret.txt');
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/api/server/srv-a/r2-relay/downloads/att_secret_1')) {
        return ndjsonResponse([{ phase: 'error', error: 'sensitive_path_forbidden' }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(fetchFileFromMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-b',
      sourceToken: 'tok-b',
      targetServerId: 'srv-a',
      sourcePath: '/host/.env',
      sourceAttachmentId: 'att_secret_1',
      destinationPath: dest,
      fetchImpl,
    })).rejects.toThrow(/sensitive_path_forbidden|403/);

    expect(urls.filter((u) => u.endsWith('/machine-file-handle'))).toHaveLength(0);
    expect(urls.filter((u) => /\/uploads\/[^/]+\/download$/.test(u))).toHaveLength(0);
  });

  it('sendFileToMachine fails closed immediately on 403 from R2 single PUT (zero retries, zero /upload)', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return jsonResponse({ id: 'upl_single_403', url: 'https://r2.example.invalid/put/single-403' });
      }
      if (url === 'https://r2.example.invalid/put/single-403' && method === 'PUT') {
        return new Response('<Error><Code>AccessDenied</Code></Error>', {
          status: 403,
          headers: { 'content-type': 'application/xml' },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    await expect(sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: sourceFile,
      fetchImpl,
    })).rejects.toThrow(/403|forbidden|rejected/i);

    expect(calls.filter((c) => c.url === 'https://r2.example.invalid/put/single-403')).toHaveLength(1);
    expect(calls.some((c) => c.url.endsWith('/commit'))).toBe(false);
    expect(calls.some((c) => c.url.endsWith('/upload'))).toBe(false);
  });

  it('sendFileToMachine fails closed immediately on 403 from R2 multipart part PUT (zero retries, aborts remaining parts, zero /commit or /upload)', async () => {
    const bigFile = join(dir, 'big.bin');
    const totalSize = 16 * 1024 * 1024;
    const partSize = 5 * 1024 * 1024;
    await writeFile(bigFile, '');
    await truncate(bigFile, totalSize);

    const calls: Array<{ url: string; method: string }> = [];
    const partPutAttempts = new Map<number, number>();
    let releaseOtherParts: (() => void) | null = null;
    const othersStarted = new Promise<void>((resolve) => {
      releaseOtherParts = resolve;
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return jsonResponse({
          id: 'upl_mp_403',
          mode: 'multipart',
          partSize,
          totalParts: 4,
          uploadedParts: [],
          resumed: false,
        });
      }
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads/upl_mp_403/parts')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { partNumbers: number[] };
        return jsonResponse({
          parts: body.partNumbers.map((partNumber) => ({
            partNumber,
            url: `https://r2.example.invalid/put/part-${partNumber}`,
            contentLength: partNumber < 4 ? partSize : totalSize - partSize * 3,
          })),
        });
      }
      const partMatch = url.match(/\/put\/part-(\d+)$/);
      if (partMatch && method === 'PUT') {
        const partNumber = Number(partMatch[1]);
        partPutAttempts.set(partNumber, (partPutAttempts.get(partNumber) ?? 0) + 1);
        if (partNumber === 1) {
          await othersStarted;
          return new Response('<Error><Code>AccessDenied</Code></Error>', {
            status: 403,
            headers: { 'content-type': 'application/xml' },
          });
        }
        if (partNumber === 2 || partNumber === 3) {
          if (partPutAttempts.has(2) && partPutAttempts.has(3)) {
            releaseOtherParts?.();
          }
          // Wait until sibling 403 aborts signal.
          await new Promise<void>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(init.signal.reason ?? new Error('aborted'));
              return;
            }
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'));
            }, { once: true });
          });
        }
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    await expect(sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: bigFile,
      fetchImpl,
    })).rejects.toThrow(/403|forbidden|rejected/i);

    expect(partPutAttempts.get(1)).toBe(1);
    expect(partPutAttempts.get(2)).toBe(1);
    expect(partPutAttempts.get(3)).toBe(1);
    expect(partPutAttempts.get(4)).toBeUndefined();
    expect(calls.some((c) => c.url.endsWith('/commit'))).toBe(false);
    expect(calls.some((c) => c.url.endsWith('/upload'))).toBe(false);
  });

  it('fetchFileFromMachine fails closed immediately on 403 from presigned R2 GET (sourceAttachmentId fast path, zero fallback, cleans temp file)', async () => {
    const dest = join(dir, 'forbidden-fast.txt');
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/api/server/srv-a/r2-relay/downloads/att_get_403')) {
        return ndjsonResponse([
          { phase: 'ready', url: 'https://r2.example.invalid/get/obj-403' },
        ]);
      }
      if (url === 'https://r2.example.invalid/get/obj-403' && method === 'GET') {
        return new Response('<Error><Code>AccessDenied</Code></Error>', {
          status: 403,
          headers: { 'content-type': 'application/xml' },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    await expect(fetchFileFromMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-b',
      sourceToken: 'tok-b',
      targetServerId: 'srv-a',
      sourcePath: '/host/uploads/att_get_403/secret.txt',
      sourceAttachmentId: 'att_get_403',
      destinationPath: dest,
      fetchImpl,
    })).rejects.toThrow(/403|forbidden|rejected/i);

    expect(calls.filter((c) => c.url === 'https://r2.example.invalid/get/obj-403')).toHaveLength(1);
    expect(calls.some((c) => c.url.endsWith('/machine-file-handle'))).toBe(false);
    expect(calls.some((c) => /\/uploads\/[^/]+\/download$/.test(c.url))).toBe(false);
    await expect(access(dest)).rejects.toThrow();
    await expect(access(`${dest}.part`)).rejects.toThrow();
  });

  it('fetchFileFromMachine fails closed immediately on 403 from presigned R2 GET (handle path, zero /uploads/:id/download fallback, cleans temp file)', async () => {
    const dest = join(dir, 'forbidden-handle.txt');
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/api/server/srv-a/machine-file-handle')) {
        return jsonResponse({
          ok: true,
          attachment: {
            id: 'att_handle_403',
            source: 'local',
            serverId: 'srv-a',
            daemonPath: '/host/uploads/secret.txt',
            originalName: 'secret.txt',
            size: 5,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            downloadable: true,
          },
          sourceIdentity: { size: 5, mtimeMs: 1234, device: '1', inode: '2' },
        });
      }
      if (url.endsWith('/api/server/srv-a/r2-relay/downloads/att_handle_403')) {
        return ndjsonResponse([
          { phase: 'ready', url: 'https://r2.example.invalid/get/handle-403' },
        ]);
      }
      if (url === 'https://r2.example.invalid/get/handle-403' && method === 'GET') {
        return new Response('<Error><Code>AccessDenied</Code></Error>', {
          status: 403,
          headers: { 'content-type': 'application/xml' },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    await expect(fetchFileFromMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-b',
      sourceToken: 'tok-b',
      targetServerId: 'srv-a',
      sourcePath: '/host/uploads/secret.txt',
      destinationPath: dest,
      fetchImpl,
    })).rejects.toThrow(/403|forbidden|rejected/i);

    expect(calls.filter((c) => c.url === 'https://r2.example.invalid/get/handle-403')).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith('/machine-file-handle'))).toHaveLength(1);
    expect(calls.some((c) => /\/uploads\/[^/]+\/download$/.test(c.url))).toBe(false);
    await expect(access(dest)).rejects.toThrow();
    await expect(access(`${dest}.part`)).rejects.toThrow();
  });

  it('sendFileToMachine aborts multipart immediately when 403 headers arrive even if body stalls and another part finishes (part 4 never starts)', async () => {
    const bigFile = join(dir, 'big-stalled-403.bin');
    const totalSize = 16 * 1024 * 1024;
    const partSize = 5 * 1024 * 1024;
    await writeFile(bigFile, '');
    await truncate(bigFile, totalSize);

    const calls: Array<{ url: string; method: string }> = [];
    const partPutAttempts = new Map<number, number>();
    let cancelled403Body = false;
    let notifyPart1HeadersReturned!: () => void;
    const part1HeadersReturned = new Promise<void>((resolve) => {
      notifyPart1HeadersReturned = resolve;
    });
    let notifyPart2And3Started!: () => void;
    const part2And3Started = new Promise<void>((resolve) => {
      notifyPart2And3Started = resolve;
    });

    const stalledForbiddenResponse = () => new Response(new ReadableStream({
      cancel() {
        cancelled403Body = true;
      },
      // Intentionally never enqueue/close: simulates a stalled 403 response body.
    }), {
      status: 403,
      headers: { 'content-type': 'application/xml' },
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return jsonResponse({
          id: 'upl_mp_stall_403',
          mode: 'multipart',
          partSize,
          totalParts: 4,
          uploadedParts: [],
          resumed: false,
        });
      }
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads/upl_mp_stall_403/parts')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { partNumbers: number[] };
        return jsonResponse({
          parts: body.partNumbers.map((partNumber) => ({
            partNumber,
            url: `https://r2.example.invalid/put/stall-part-${partNumber}`,
            contentLength: partNumber < 4 ? partSize : totalSize - partSize * 3,
          })),
        });
      }
      const partMatch = url.match(/\/put\/stall-part-(\d+)$/);
      if (partMatch && method === 'PUT') {
        const partNumber = Number(partMatch[1]);
        partPutAttempts.set(partNumber, (partPutAttempts.get(partNumber) ?? 0) + 1);
        if (partNumber === 1) {
          await part2And3Started;
          // Resolve response headers immediately; body stalls forever.
          queueMicrotask(() => notifyPart1HeadersReturned());
          return stalledForbiddenResponse();
        }
        if (partNumber === 2) {
          if (partPutAttempts.has(2) && partPutAttempts.has(3)) {
            notifyPart2And3Started();
          }
          // Complete cleanly right AFTER part 1's 403 response headers have arrived.
          await part1HeadersReturned;
          return new Response(null, { status: 200 });
        }
        if (partNumber === 3) {
          if (partPutAttempts.has(2) && partPutAttempts.has(3)) {
            notifyPart2And3Started();
          }
          await new Promise<void>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(init.signal.reason ?? new Error('aborted'));
              return;
            }
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'));
            }, { once: true });
          });
        }
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    await expect(sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: bigFile,
      fetchImpl,
    })).rejects.toThrow(/403|forbidden|rejected/i);

    expect(partPutAttempts.get(1)).toBe(1);
    expect(partPutAttempts.get(4)).toBeUndefined();
    expect(cancelled403Body).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/commit'))).toBe(false);
    expect(calls.some((c) => c.url.endsWith('/upload'))).toBe(false);
  });

  it('single PUT and presigned GET fail immediately on 403 headers with stalled bodies', async () => {
    let putCancelled = false;
    const putCalls: string[] = [];
    const putFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      putCalls.push(url);
      if (url.endsWith('/api/server/srv-b/r2-relay/uploads')) {
        return jsonResponse({ id: 'upl_single_stall_403', url: 'https://r2.example.invalid/put/stall-single' });
      }
      if (url === 'https://r2.example.invalid/put/stall-single' && init?.method === 'PUT') {
        return new Response(new ReadableStream({
          cancel() { putCancelled = true; },
        }), { status: 403, headers: { 'content-type': 'application/xml' } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(sendFileToMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-a',
      sourceToken: 'tok-a',
      targetServerId: 'srv-b',
      sourcePath: sourceFile,
      fetchImpl: putFetch,
    })).rejects.toThrow(/403|forbidden|rejected/i);
    expect(putCancelled).toBe(true);
    expect(putCalls.some((u) => u.endsWith('/upload'))).toBe(false);

    let getCancelled = false;
    const dest = join(dir, 'stall-get-403.txt');
    const getCalls: string[] = [];
    const getFetch: typeof fetch = async (input) => {
      const url = String(input);
      getCalls.push(url);
      if (url.endsWith('/api/server/srv-a/r2-relay/downloads/att_stall_403')) {
        return ndjsonResponse([{ phase: 'ready', url: 'https://r2.example.invalid/get/stall-403' }]);
      }
      if (url === 'https://r2.example.invalid/get/stall-403') {
        return new Response(new ReadableStream({
          cancel() { getCancelled = true; },
        }), { status: 403, headers: { 'content-type': 'application/xml' } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(fetchFileFromMachine({
      serverUrl: 'https://srv.example.invalid',
      sourceServerId: 'srv-b',
      sourceToken: 'tok-b',
      targetServerId: 'srv-a',
      sourcePath: '/host/uploads/att_stall_403/secret.txt',
      sourceAttachmentId: 'att_stall_403',
      destinationPath: dest,
      fetchImpl: getFetch,
    })).rejects.toThrow(/403|forbidden|rejected/i);
    expect(getCancelled).toBe(true);
    expect(getCalls.some((u) => u.endsWith('/machine-file-handle'))).toBe(false);
    expect(getCalls.some((u) => /\/uploads\/[^/]+\/download$/.test(u))).toBe(false);
    await expect(access(dest)).rejects.toThrow();
  });
});
