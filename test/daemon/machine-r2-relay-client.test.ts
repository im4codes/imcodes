import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
});
