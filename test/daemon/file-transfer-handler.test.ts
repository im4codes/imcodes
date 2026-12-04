import { FILE_RELAY_MODE, R2_RELAY_MSG } from '../../shared/r2-relay.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { FILE_TRANSFER_LIMITS, FILE_TRANSFER_MSG, FILE_TRANSFER_RELAY_HEADER } from '../../shared/transport/file-transfer.js';

async function loadFileTransferHandler(
  fakeHome: string,
  options?: { maxFileSize?: number; limits?: Partial<Record<keyof typeof FILE_TRANSFER_LIMITS, number>> },
) {
  vi.stubEnv('HOME', fakeHome);
  vi.stubEnv('USERPROFILE', fakeHome);
  vi.stubEnv('IMCODES_HOME', path.join(fakeHome, '.imcodes'));
  vi.resetModules();
  vi.doMock('node:os', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:os')>();
    return { ...actual, homedir: () => fakeHome };
  });
  if (options?.maxFileSize !== undefined || options?.limits) {
    vi.doMock('../../shared/transport/file-transfer.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../shared/transport/file-transfer.js')>();
      return {
        ...actual,
        FILE_TRANSFER_LIMITS: {
          ...actual.FILE_TRANSFER_LIMITS,
          ...options.limits,
          ...(options.maxFileSize !== undefined ? { MAX_FILE_SIZE: options.maxFileSize } : {}),
        },
      };
    });
  }
  vi.doMock('../../src/util/logger.js', () => ({
    default: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  }));
  return await import('../../src/daemon/file-transfer-handler.js');
}

function createServerLinkMock() {
  const sent: unknown[] = [];
  return {
    sent,
    serverLink: {
      send: vi.fn((msg: unknown) => {
        sent.push(msg);
      }),
      sendBinary: vi.fn(),
    },
  };
}

describe('file-transfer local handle hardening', () => {
  let rootDir: string;
  let fakeHome: string;

  beforeEach(async () => {
    rootDir = await realpath(await mkdtemp(path.join(tmpdir(), 'imcodes-file-transfer-')));
    fakeHome = path.join(rootDir, 'home');
    await mkdir(fakeHome, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.doUnmock('node:os');
    vi.doUnmock('../../shared/transport/file-transfer.js');
    vi.doUnmock('../../src/util/logger.js');
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('R2 fetched uploads retain server-side content sniffing instead of trusting declared MIME', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(bytes, { headers: { 'content-length': String(bytes.length) } })));
    const link = createServerLinkMock();
    await transfer.handleFileUploadFetch({ type: FILE_TRANSFER_MSG.UPLOAD_FETCH, uploadId: 'r2-image',
      filename: 'a'.repeat(32) + '.png', originalName: 'image.png', size: bytes.length,
      mime: 'text/html', relayMode: FILE_RELAY_MODE.R2, downloadUrl: 'https://r2.example/signed-get' }, link.serverLink as never);
    expect(link.sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.UPLOAD_DONE, attachment: { mime: 'image/png' } });
  });

  it.each([false, true])('R2 PUT streams exact bytes and only reports ready after successful PUT (reject=%s)', async (reject) => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const filePath = path.join(fakeHome, 'r2-small.bin');
    const content = Buffer.from([0, 255, 128, 9]);
    await writeFile(filePath, content);
    const handle = transfer.createProjectFileHandle(filePath, 'r2-small.bin', 'application/octet-stream', content.length);
    const link = createServerLinkMock();
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(link.sent.some((msg: any) => msg.type === R2_RELAY_MSG.PROGRESS)).toBe(true);
      expect(link.sent.some((msg: any) => msg.type === R2_RELAY_MSG.DONE)).toBe(false);
      const chunks: Buffer[] = [];
      for await (const chunk of init.body as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks)).toEqual(content);
      return new Response(null, { status: reject ? 403 : 200 });
    });
    vi.stubGlobal('fetch', fetch);
    await transfer.handleFileDownloadStream({ type: R2_RELAY_MSG.DOWNLOAD, downloadId: 'r2-test',
      attachmentId: handle.id, uploadUrl: 'https://r2.example/signed-put' }, link.serverLink as never);
    expect(fetch).toHaveBeenCalledTimes(1); // even small files must use R2, never inline/base64
    const events = link.sent as Array<Record<string, unknown>>;
    expect(events.some((msg) => msg.type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY)).toBe(false);
    if (reject) {
      expect(events.at(-1)?.type).toBe(FILE_TRANSFER_MSG.DOWNLOAD_ERROR);
      expect(events.some((msg) => msg.type === R2_RELAY_MSG.DONE)).toBe(false);
    } else {
      expect(events.at(-1)).toMatchObject({ type: R2_RELAY_MSG.DONE, size: content.length });
      expect(events.at(-2)).toMatchObject({ type: R2_RELAY_MSG.PROGRESS, loadedBytes: content.length, etaSeconds: 0 });
    }
  });

  it.runIf(process.env.IMC_BIG_TRANSFER === '1')('real-stream 15KiB and 500MiB repeat/relay transfers preserve bytes', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    let fetchCount = 0;
    const fetchMock = vi.fn(async () => {
      const total = fetchCount++ === 0 ? 15 * 1024 : 500 * 1024 * 1024;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= total) { controller.close(); return; }
          const chunk = new Uint8Array(Math.min(1024 * 1024, total - sent));
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': String(total) } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const done = createServerLinkMock();
    await transfer.handleFileUploadFetch({
      type: 'file.upload_fetch', uploadId: 'small', clientUploadId: 'small-transfer-proof',
      filename: 'small.bin', originalName: 'small.bin', size: 15 * 1024,
      downloadUrl: 'https://relay.example/small',
    }, done.serverLink as never);
    const clientUploadId = 'big-transfer-repeat-proof';
    const first = Date.now();
    await transfer.handleFileUploadFetch({
      type: 'file.upload_fetch', uploadId: 'big-1', clientUploadId,
      filename: 'big.bin', originalName: 'big.bin', size: 500 * 1024 * 1024,
      downloadUrl: 'https://relay.example/big',
    }, done.serverLink as never);
    const firstMs = Date.now() - first;
    const second = Date.now();
    await transfer.handleFileUploadFetch({
      type: 'file.upload_fetch', uploadId: 'big-2', clientUploadId,
      filename: 'big.bin', originalName: 'big.bin', size: 500 * 1024 * 1024,
      downloadUrl: 'https://relay.example/big',
    }, done.serverLink as never);
    const secondMs = Date.now() - second;
    const attachment = transfer.lookupAttachmentByClientUploadId(clientUploadId);
    expect(attachment?.size).toBe(500 * 1024 * 1024);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(done.sent.filter((entry) => (entry as { type?: string }).type === 'file.upload_done')).toHaveLength(3);
    const digest = createHash('sha256').update(await readFile(attachment!.daemonPath)).digest('hex');
    expect(digest).toBe(createHash('sha256').update(Buffer.alloc(500 * 1024 * 1024)).digest('hex'));
    expect(firstMs).toBeGreaterThan(0);
    expect(secondMs).toBeLessThan(1_000);
  }, 180_000);

  it.runIf(process.env.IMC_BIG_TRANSFER === '1')('real-stream stuck claim returns a terminal error instead of hanging', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const done = createServerLinkMock();
    const clientUploadId = 'big-transfer-stuck-claim';
    const claim = transfer.tryClaimClientUpload(clientUploadId);
    expect(claim).not.toBeNull();
    const start = Date.now();
    await transfer.handleFileUploadFetch({
      type: 'file.upload_fetch', uploadId: 'stuck', clientUploadId,
      filename: 'stuck.bin', originalName: 'stuck.bin', size: 500 * 1024 * 1024,
      downloadUrl: 'https://relay.example/stuck',
    }, done.serverLink as never);
    expect(Date.now() - start).toBeGreaterThanOrEqual(transfer.CLIENT_UPLOAD_CLAIM_WAIT_TIMEOUT_MS);
    expect(done.sent).toEqual([expect.objectContaining({ type: 'file.upload_error', uploadId: 'stuck' })]);
    transfer.releaseClientUploadClaim(clientUploadId, claim!);
  }, 180_000);

  it('registers allowed validated handles, including binary and too-large files', async () => {
    const projectDir = path.join(rootDir, 'project');
    const filePath = path.join(projectDir, 'artifact.bin');
    await mkdir(projectDir, { recursive: true });
    await writeFile(filePath, Buffer.from([0, 1, 2, 3]));

    const transfer = await loadFileTransferHandler(fakeHome);
    const validated = await transfer.validateProjectFilePath(filePath);
    const canonical = await realpath(filePath);

    const binaryHandle = transfer.createProjectFileHandleFromValidatedPath(
      validated,
      'artifact.bin',
      'application/octet-stream',
      4,
    );
    const hugeHandle = transfer.createProjectFileHandleFromValidatedPath(
      validated,
      'artifact-huge.bin',
      'application/octet-stream',
      101 * 1024 * 1024,
    );

    expect(binaryHandle).toMatchObject({
      source: 'local',
      daemonPath: canonical,
      downloadable: true,
      size: 4,
    });
    expect(hugeHandle).toMatchObject({
      source: 'local',
      daemonPath: canonical,
      downloadable: true,
      size: 101 * 1024 * 1024,
    });
    expect(transfer.lookupAttachmentById(binaryHandle.id)?.daemonPath).toBe(canonical);
    expect(transfer.lookupAttachmentById(hugeHandle.id)?.daemonPath).toBe(canonical);
  });

  it('rejects denied canonical paths without registering handles', async () => {
    const deniedDir = path.join(fakeHome, '.ssh');
    const deniedFile = path.join(deniedDir, 'id_rsa');
    await mkdir(deniedDir, { recursive: true });
    await writeFile(deniedFile, 'secret');

    const transfer = await loadFileTransferHandler(fakeHome);
    const deniedRealPath = await realpath(deniedFile);

    expect(() => transfer.createProjectFileHandle(deniedFile, 'id_rsa')).toThrow('forbidden_path');
    expect(transfer.lookupAttachment(deniedRealPath)).toBeUndefined();

    expect(() =>
      transfer.createProjectFileHandleFromValidatedPath(deniedRealPath as never, 'id_rsa'),
    ).toThrow('forbidden_path');
    expect(transfer.lookupAttachment(deniedRealPath)).toBeUndefined();
  });

  it('returns null for denied or fallback tolerant handle creation', async () => {
    const deniedDir = path.join(fakeHome, '.gnupg');
    const deniedFile = path.join(deniedDir, 'private.key');
    const allowedFile = path.join(rootDir, 'project', 'README.md');
    await mkdir(deniedDir, { recursive: true });
    await mkdir(path.dirname(allowedFile), { recursive: true });
    await writeFile(deniedFile, 'secret');
    await writeFile(allowedFile, 'hello');

    const transfer = await loadFileTransferHandler(fakeHome);
    const allowedRealPath = await realpath(allowedFile);

    await expect(transfer.tryCreateProjectFileHandle(deniedFile, 'private.key')).resolves.toBeNull();
    await expect(
      transfer.tryCreateProjectFileHandle(allowedFile, 'README.md', 'text/markdown', 5, { usedFallback: true }),
    ).resolves.toBeNull();
    expect(transfer.lookupAttachment(allowedRealPath)).toBeUndefined();
  });

  it('sanitizes local download read failures', async () => {
    const filePath = path.join(rootDir, 'project', 'missing.txt');
    const dirPath = path.join(rootDir, 'project', 'directory-handle');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'hello');
    await mkdir(dirPath);

    const transfer = await loadFileTransferHandler(fakeHome);
    const missingHandle = transfer.createProjectFileHandle(filePath, 'missing.txt', 'text/plain', 5);
    await unlink(filePath);

    const missing = createServerLinkMock();
    await transfer.handleFileDownload(
      { type: 'file.download', downloadId: 'download-missing', attachmentId: missingHandle.id },
      missing.serverLink as never,
    );
    expect(missing.sent[0]).toMatchObject({
      type: 'file.download_error',
      downloadId: 'download-missing',
      message: 'not_found',
    });

    const failedHandle = transfer.createProjectFileHandle(dirPath, 'directory-handle');
    const failed = createServerLinkMock();
    await transfer.handleFileDownload(
      { type: 'file.download', downloadId: 'download-failed', attachmentId: failedHandle.id },
      failed.serverLink as never,
    );
    expect(failed.sent[0]).toMatchObject({
      type: 'file.download_error',
      downloadId: 'download-failed',
      message: 'download_failed',
    });
    expect(JSON.stringify(failed.sent[0])).not.toContain(dirPath);
  });

  it('keeps local expiry errors stable', async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    const filePath = path.join(rootDir, 'project', 'expired.txt');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'hello');

    const transfer = await loadFileTransferHandler(fakeHome);
    const handle = transfer.createProjectFileHandle(filePath, 'expired.txt', 'text/plain', 5);

    vi.mocked(Date.now).mockReturnValue(now + FILE_TRANSFER_LIMITS.HANDLE_TTL_MS + 1);
    const expired = createServerLinkMock();
    await transfer.handleFileDownload(
      { type: 'file.download', downloadId: 'download-expired', attachmentId: handle.id },
      expired.serverLink as never,
    );

    expect(expired.sent[0]).toMatchObject({
      type: 'file.download_error',
      downloadId: 'download-expired',
      message: 'expired',
    });
  });

  it('resolves a direct source only from a minted handle after revalidating its canonical file', async () => {
    const filePath = path.join(rootDir, 'project', 'direct.bin');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'direct bytes');

    const transfer = await loadFileTransferHandler(fakeHome);
    const handle = transfer.createProjectFileHandle(filePath, 'direct.bin', 'application/octet-stream', 12);

    await expect(transfer.resolveDirectFileDownloadSource(handle.id)).resolves.toMatchObject({
      readPath: await realpath(filePath),
      filename: 'direct.bin',
      mime: 'application/octet-stream',
      size: 12,
    });
    await expect(transfer.resolveDirectFileDownloadSource('/etc/passwd')).rejects.toThrow('not_found');
  });

  it('fails closed when a minted direct source is replaced before the stream starts', async () => {
    const filePath = path.join(rootDir, 'project', 'replaced.bin');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'before');

    const transfer = await loadFileTransferHandler(fakeHome);
    const handle = transfer.createProjectFileHandle(filePath, 'replaced.bin', 'application/octet-stream', 6);
    await unlink(filePath);
    // Filesystems may reuse an inode immediately, so make the replacement
    // size differ as well; the minted handle binds both identity components.
    await writeFile(filePath, 'after!!');

    await expect(transfer.resolveDirectFileDownloadSource(handle.id)).rejects.toThrow('download_failed');
  });

  it('returns small files inline (file.download_done) instead of using the relay', async () => {
    const filePath = path.join(rootDir, 'project', 'small.txt');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'hello inline');

    const transfer = await loadFileTransferHandler(fakeHome);
    const handle = transfer.createProjectFileHandle(filePath, 'small.txt', 'text/plain', 'hello inline'.length);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const inline = createServerLinkMock();

    await transfer.handleFileDownloadStream(
      {
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
        downloadId: 'download-inline',
        attachmentId: handle.id,
        uploadUrl: 'https://relay.example/download-staged/download-inline?token=secret',
      },
      inline.serverLink as never,
    );

    // Small file → single inline reply over WS, NO relay PUT.
    expect(inline.sent).toEqual([
      expect.objectContaining({
        type: 'file.download_done',
        downloadId: 'download-inline',
        content: Buffer.from('hello inline').toString('base64'),
        mime: 'text/plain',
        filename: 'small.txt',
      }),
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('streams LARGE downloads to the relay upload URL without sending base64 content over WS', async () => {
    const filePath = path.join(rootDir, 'project', 'large.bin');
    // Must exceed the inline threshold so it takes the relay path, not inline.
    const content = Buffer.alloc(FILE_TRANSFER_LIMITS.DOWNLOAD_INLINE_MAX_BYTES + 1024, 7);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);

    const transfer = await loadFileTransferHandler(fakeHome);
    const handle = transfer.createProjectFileHandle(filePath, 'large.bin', 'application/octet-stream', content.length);
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const streamed = createServerLinkMock();

    await transfer.handleFileDownloadStream(
      {
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
        downloadId: 'download-stream',
        attachmentId: handle.id,
        uploadUrl: 'https://relay.example/download-staged/download-stream?token=secret',
      },
      streamed.serverLink as never,
    );

    expect(streamed.sent).toEqual([
      expect.objectContaining({
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY,
        downloadId: 'download-stream',
        filename: 'large.bin',
        mime: 'application/octet-stream',
        size: content.length,
      }),
    ]);
    expect(JSON.stringify(streamed.sent)).not.toContain('content');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example/download-staged/download-stream?token=secret',
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({
          'content-type': 'application/octet-stream',
          'content-length': String(content.length),
          'x-imcodes-filename': encodeURIComponent('large.bin'),
        }),
        duplex: 'half',
      }),
    );
  });

  it('resumes a relay download from the requested offset', async () => {
    const filePath = path.join(rootDir, 'project', 'resume.bin');
    const content = Buffer.alloc(FILE_TRANSFER_LIMITS.DOWNLOAD_INLINE_MAX_BYTES + 4096);
    for (let i = 0; i < content.length; i += 1) content[i] = i % 251;
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);

    const transfer = await loadFileTransferHandler(fakeHome);
    const handle = transfer.createProjectFileHandle(filePath, 'resume.bin', 'application/octet-stream', content.length);
    let putBody: Buffer | undefined;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const chunks: Buffer[] = [];
      for await (const chunk of init.body as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
      putBody = Buffer.concat(chunks);
      return new Response('', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const streamed = createServerLinkMock();
    const offset = 1_000_003;

    await transfer.handleFileDownloadStream(
      {
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
        downloadId: 'download-resume',
        attachmentId: handle.id,
        uploadUrl: 'https://relay.example/download-staged/download-resume?token=secret',
        offset,
      },
      streamed.serverLink as never,
    );

    // READY still describes the whole file, and says where this body starts.
    expect(streamed.sent).toEqual([
      expect.objectContaining({
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY,
        size: content.length,
        offset,
      }),
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example/download-staged/download-resume?token=secret',
      expect.objectContaining({
        headers: expect.objectContaining({
          'content-length': String(content.length - offset),
          [FILE_TRANSFER_RELAY_HEADER.OFFSET]: String(offset),
        }),
      }),
    );
    expect(putBody?.equals(content.subarray(offset))).toBe(true);
  });

  it('refuses an offset past the end of the file', async () => {
    const filePath = path.join(rootDir, 'project', 'short.bin');
    const content = Buffer.alloc(FILE_TRANSFER_LIMITS.DOWNLOAD_INLINE_MAX_BYTES + 10, 1);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
    const transfer = await loadFileTransferHandler(fakeHome);
    const handle = transfer.createProjectFileHandle(filePath, 'short.bin', 'application/octet-stream', content.length);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const failed = createServerLinkMock();

    await transfer.handleFileDownloadStream(
      {
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
        downloadId: 'download-past-end',
        attachmentId: handle.id,
        uploadUrl: 'https://relay.example/download-staged/download-past-end?token=secret',
        offset: content.length + 1,
      },
      failed.serverLink as never,
    );

    expect(failed.sent).toEqual([expect.objectContaining({ type: 'file.download_error', downloadId: 'download-past-end' })]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('relay upload fetch rides out connect-phase network failures', () => {
    function connectTimeout(): TypeError {
      return Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(
          new Error('Connect Timeout Error (attempted address: relay.example:443, timeout: 10000ms)'),
          { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' },
        ),
      });
    }

    async function runUploadFetch(
      fetchMock: ReturnType<typeof vi.fn>,
      uploadId: string,
    ): Promise<ReturnType<typeof createServerLinkMock>> {
      // Real timers with the spaced pre-connect backoff shrunk to 1ms: no fake
      // clock to desynchronise from the handler's real file I/O.
      const transfer = await loadFileTransferHandler(fakeHome, {
        limits: { RELAY_PRE_CONNECT_BASE_DELAY_MS: 1, RELAY_PRE_CONNECT_MAX_DELAY_MS: 1 },
      });
      vi.stubGlobal('fetch', fetchMock);
      const done = createServerLinkMock();
      await transfer.handleFileUploadFetch({
        type: 'file.upload_fetch', uploadId, clientUploadId: `client-${uploadId}`,
        filename: `${uploadId}.bin`, originalName: `${uploadId}.bin`, size: 5,
        downloadUrl: 'https://relay.example/upload-staged/x?token=secret',
      }, done.serverLink as never);
      return done;
    }

    it('succeeds after more consecutive connect timeouts than the old three-attempt loop allowed', async () => {
      const fetchMock = vi.fn()
        .mockRejectedValueOnce(connectTimeout())
        .mockRejectedValueOnce(connectTimeout())
        .mockRejectedValueOnce(connectTimeout())
        .mockRejectedValueOnce(connectTimeout())
        .mockImplementation(async () => new Response('hello', { status: 200, headers: { 'content-length': '5' } }));
      const done = await runUploadFetch(fetchMock, 'relay-flaky');
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(done.sent.some((m) => (m as { type?: string }).type === 'file.upload_done')).toBe(true);
      expect(done.sent.some((m) => (m as { type?: string }).type === 'file.upload_error')).toBe(false);
    });

    it('reports one terminal error after exactly RELAY_PRE_CONNECT_MAX_ATTEMPTS fetches on a dead network', async () => {
      const fetchMock = vi.fn().mockImplementation(async () => { throw connectTimeout(); });
      const done = await runUploadFetch(fetchMock, 'relay-dead');
      expect(fetchMock).toHaveBeenCalledTimes(FILE_TRANSFER_LIMITS.RELAY_PRE_CONNECT_MAX_ATTEMPTS);
      const errors = done.sent.filter((m) => (m as { type?: string }).type === 'file.upload_error');
      expect(errors).toHaveLength(1);
      expect(done.sent.some((m) => (m as { type?: string }).type === 'file.upload_done')).toBe(false);
    });

    it('retries transient HTTP 503 across the expanded 5-attempt budget without multiplying pre-connect waits, and fails fast on 404', async () => {
      const fetchMock = vi.fn().mockImplementation(async () => new Response('', { status: 503 }));
      const done = await runUploadFetch(fetchMock, 'relay-503');
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(done.sent.filter((m) => (m as { type?: string }).type === 'file.upload_error')).toHaveLength(1);

      const notFoundMock = vi.fn().mockImplementation(async () => new Response('', { status: 404 }));
      const done404 = await runUploadFetch(notFoundMock, 'relay-404');
      expect(notFoundMock).toHaveBeenCalledTimes(1);
      expect(done404.sent.filter((m) => (m as { type?: string }).type === 'file.upload_error')).toHaveLength(1);
    });
  });

  it('rejects legacy uploads over the active single-frame cap', async () => {
    const transfer = await loadFileTransferHandler(fakeHome, { maxFileSize: 4 });
    const failed = createServerLinkMock();

    await transfer.handleFileUpload(
      {
        type: 'file.upload',
        uploadId: 'upload-too-large',
        filename: 'safe.txt',
        size: 5,
        content: Buffer.from('hello').toString('base64'),
      },
      failed.serverLink as never,
    );

    expect(failed.sent[0]).toMatchObject({
      type: 'file.upload_error',
      uploadId: 'upload-too-large',
      message: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE,
    });
  });

  it('rejects legacy upload payloads whose decoded byte count does not match the declared size', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const failed = createServerLinkMock();

    await transfer.handleFileUpload(
      {
        type: 'file.upload',
        uploadId: 'upload-size-mismatch',
        filename: 'safe.txt',
        size: 99,
        content: Buffer.from('hello').toString('base64'),
      },
      failed.serverLink as never,
    );

    expect(failed.sent[0]).toMatchObject({
      type: 'file.upload_error',
      uploadId: 'upload-size-mismatch',
      message: 'size_mismatch',
    });
  });

  it('stores id-backed uploads under an id directory using the original filename', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const done = createServerLinkMock();
    const id = '0123456789abcdef0123456789abcdef';
    await transfer.handleFileUpload({
      type: 'file.upload',
      uploadId: 'upload-nested',
      filename: id,
      originalName: '截图 2026.png',
      mime: 'image/png',
      size: 5,
      content: Buffer.from('hello').toString('base64'),
    }, done.serverLink as never);
    const attachment = (done.sent.find((entry) => (entry as { type?: string }).type === 'file.upload_done') as { attachment: { daemonPath: string; id: string; originalName: string } }).attachment;
    expect(attachment.id).toBe(id);
    expect(attachment.originalName).toBe('截图 2026.png');
    expect(attachment.daemonPath).toContain(path.join(id, '截图 2026.png'));
    await expect(readFile(attachment.daemonPath, 'utf8')).resolves.toBe('hello');
    await transfer.handleFileDelete({ type: FILE_TRANSFER_MSG.DELETE, requestId: 'delete-nested', attachmentId: id }, done.serverLink as never);
    await expect(stat(path.dirname(attachment.daemonPath))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts the legacy id-plus-extension filename while retaining the new id directory layout', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const done = createServerLinkMock();
    const id = 'fedcba9876543210fedcba9876543210';
    await transfer.handleFileUpload({
      type: 'file.upload',
      uploadId: 'upload-legacy-shaped',
      filename: `${id}.png`,
      originalName: 'image.png',
      sanitizedName: 'image.png',
      mime: 'image/png',
      size: 5,
      content: Buffer.from('hello').toString('base64'),
    }, done.serverLink as never);
    const attachment = (done.sent.find((entry) => (entry as { type?: string }).type === 'file.upload_done') as { attachment: { id: string; daemonPath: string } }).attachment;
    expect(attachment.id).toBe(id);
    expect(attachment.daemonPath).toContain(path.join(id, 'image.png'));
    await expect(readFile(attachment.daemonPath, 'utf8')).resolves.toBe('hello');
  });

  it('keeps duplicate original names in distinct id directories', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const first = createServerLinkMock();
    const second = createServerLinkMock();
    const originalName = '报价单 v2.xlsx';
    const payload = Buffer.from('same-name');
    await transfer.handleFileUpload({
      type: 'file.upload', uploadId: 'upload-duplicate-1', filename: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      originalName, sanitizedName: originalName, size: payload.length, content: payload.toString('base64'),
    }, first.serverLink as never);
    await transfer.handleFileUpload({
      type: 'file.upload', uploadId: 'upload-duplicate-2', filename: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      originalName, sanitizedName: originalName, size: payload.length, content: payload.toString('base64'),
    }, second.serverLink as never);
    const a = (first.sent.find((entry) => (entry as { type?: string }).type === 'file.upload_done') as { attachment: { daemonPath: string } }).attachment;
    const b = (second.sent.find((entry) => (entry as { type?: string }).type === 'file.upload_done') as { attachment: { daemonPath: string } }).attachment;
    expect(a.daemonPath).not.toBe(b.daemonPath);
    expect(a.daemonPath).toContain(path.join('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', originalName));
    expect(b.daemonPath).toContain(path.join('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', originalName));
    await expect(readFile(a.daemonPath)).resolves.toEqual(payload);
    await expect(readFile(b.daemonPath)).resolves.toEqual(payload);
  });

  it('downloads relay-staged uploads over HTTP and registers the attachment', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const fetchMock = vi.fn().mockResolvedValue(new Response('hello', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const done = createServerLinkMock();

    await transfer.handleFileUploadFetch(
      {
        type: 'file.upload_fetch',
        uploadId: 'upload-fetch',
        filename: 'safe.txt',
        originalName: 'safe.txt',
        mime: 'text/plain',
        size: 5,
        downloadUrl: 'https://relay.example/upload-staged/upload-fetch?token=reusable',
      },
      done.serverLink as never,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example/upload-staged/upload-fetch?token=reusable',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(done.sent).toContainEqual(expect.objectContaining({
      type: 'file.upload_progress',
      uploadId: 'upload-fetch',
      loaded: 0,
      total: 5,
    }));
    expect(done.sent).toContainEqual(expect.objectContaining({
      type: 'file.upload_done',
      uploadId: 'upload-fetch',
      attachment: expect.objectContaining({
        id: 'safe.txt',
        originalName: 'safe.txt',
        mime: 'text/plain',
        size: 5,
        downloadable: true,
      }),
    }));
  });

  it('refreshes the relay upload claim on bytes below the next reported percentage', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const done = createServerLinkMock();
    const clientUploadId = 'relay-claim-progress';
    const size = 1024;
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream)));
    const upload = transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      relayMode: FILE_RELAY_MODE.R2,
      uploadId: 'relay-claim-1',
      clientUploadId,
      filename: 'claim-progress.bin',
      size,
      downloadUrl: 'https://relay.example/upload-staged/claim-progress',
    }, done.serverLink as never);

    let retry: Promise<void> | undefined;
    const joined = createServerLinkMock();
    try {
      await vi.waitFor(() => expect(done.sent).toContainEqual(expect.objectContaining({
        type: FILE_TRANSFER_MSG.UPLOAD_PROGRESS, loaded: 0,
      })));
      const claimedAt = transfer.clientUploadClaimLastProgressAt(clientUploadId);
      expect(claimedAt).not.toBeNull();
      const nextTick = claimedAt! + 1_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nextTick);
      try {
        source.enqueue(new Uint8Array([7]));
        const filePath = path.join(fakeHome, '.imcodes', 'uploads', 'claim-progress.bin');
        await vi.waitFor(async () => expect((await stat(filePath)).size).toBe(1));
        expect(transfer.clientUploadClaimLastProgressAt(clientUploadId)).toBe(nextTick);
        expect(done.sent).toHaveLength(1);
      } finally {
        nowSpy.mockRestore();
      }
      retry = transfer.handleFileUploadFetch({
        type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
        relayMode: FILE_RELAY_MODE.R2,
        uploadId: 'relay-claim-2',
        clientUploadId,
        filename: 'claim-retry.bin',
        size,
        downloadUrl: 'https://relay.example/upload-staged/claim-retry',
      }, joined.serverLink as never);
    } finally {
      source.enqueue(new Uint8Array(size - 1));
      source.close();
      await Promise.all([upload, retry]);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(joined.sent).toContainEqual(expect.objectContaining({
      type: FILE_TRANSFER_MSG.UPLOAD_DONE, uploadId: 'relay-claim-2',
    }));
  });

  it('resumes a broken relay upload fetch from the bytes already written', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    let breakConnection!: () => void;
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('he'));
        breakConnection = () => controller.error(new TypeError('link_lost'));
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(broken, { status: 200 }))
      .mockResolvedValueOnce(new Response('llo', {
        status: 206,
        headers: { 'Content-Range': 'bytes 2-4/5' },
      }));
    vi.stubGlobal('fetch', fetchMock);
    const done = createServerLinkMock();

    const upload = transfer.handleFileUploadFetch({
      type: 'file.upload_fetch',
      uploadId: 'upload-fetch-resume',
      filename: 'resume.txt',
      originalName: 'resume.txt',
      mime: 'text/plain',
      size: 5,
      downloadUrl: 'https://relay.example/upload-staged/upload-fetch-resume?token=reusable',
    }, done.serverLink as never);

    // Break only after the prefix really reached disk. A wall-clock delay
    // races initialization/IO on a loaded runner and can discard the queued
    // stream chunk before the handler has even attached its reader.
    try {
      await vi.waitFor(async () => {
        await expect(readFile(path.join(fakeHome, '.imcodes', 'uploads', 'resume.txt'), 'utf8')).resolves.toBe('he');
      });
    } finally {
      breakConnection();
      await upload;
    }

    expect(fetchMock).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining({
      headers: { Range: 'bytes=2-' },
    }));
    await expect(readFile(path.join(fakeHome, '.imcodes', 'uploads', 'resume.txt'), 'utf8')).resolves.toBe('hello');
    expect(done.sent).toContainEqual(expect.objectContaining({ type: 'file.upload_done', uploadId: 'upload-fetch-resume' }));
  });

  it('lists child directories and regular files through the bounded remote file browser', async () => {
    const parent = path.join(rootDir, 'directory-picker');
    await mkdir(path.join(parent, 'visible'), { recursive: true });
    await mkdir(path.join(parent, '.hidden'), { recursive: true });
    await writeFile(path.join(parent, 'report.txt'), 'downloadable file');
    const transfer = await loadFileTransferHandler(fakeHome);
    const result = createServerLinkMock();

    await transfer.handleFileDirectoryList({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST,
      requestId: 'directory-list-1',
      path: parent,
    }, result.serverLink);

    expect(result.sent).toEqual([{
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'directory-list-1',
      path: parent,
      resolvedPath: await realpath(parent),
      entries: [
        { name: '.hidden', path: path.join(await realpath(parent), '.hidden'), isDir: true, hidden: true },
        { name: 'visible', path: path.join(await realpath(parent), 'visible'), isDir: true, hidden: false },
        { name: 'report.txt', path: path.join(await realpath(parent), 'report.txt'), isDir: false, hidden: false },
      ],
    }]);
  });

  it('answers a listing query with metadata and a truncation report, ordered before the cut', async () => {
    const parent = path.join(rootDir, 'directory-query');
    await mkdir(parent, { recursive: true });
    for (let index = 0; index < 600; index += 1) await writeFile(path.join(parent, `f-${String(index).padStart(4, '0')}.txt`), 'x');
    const newest = path.join(parent, 'zz-newest.txt');
    await writeFile(newest, 'abcd');
    await utimes(newest, new Date('2031-01-01T00:00:00Z'), new Date('2031-01-01T00:00:00Z'));
    const transfer = await loadFileTransferHandler(fakeHome);
    const result = createServerLinkMock();

    await transfer.handleFileDirectoryList({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST,
      requestId: 'directory-query-1',
      path: parent,
      query: { sort: { key: 'modified', direction: 'desc', dirsFirst: true } },
    }, result.serverLink);

    const message = result.sent[0] as { entries: Array<Record<string, unknown>>; truncated?: boolean; total?: number };
    expect(message.entries).toHaveLength(512);
    expect(message.entries[0]).toMatchObject({ name: 'zz-newest.txt', size: 4, mtimeMs: Date.parse('2031-01-01T00:00:00Z') });
    expect(message.truncated).toBe(true);
    expect(message.total).toBe(601);
  });

  it('answers a malformed listing query with an error, never a listing', async () => {
    const parent = path.join(rootDir, 'directory-query-bad');
    await mkdir(parent, { recursive: true });
    const transfer = await loadFileTransferHandler(fakeHome);
    const result = createServerLinkMock();

    await transfer.handleFileDirectoryList({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST,
      requestId: 'directory-query-2',
      path: parent,
      query: { sort: { key: 'modified', direction: 'desc', dirsFirst: true }, nameFilter: 'x'.repeat(300) },
    }, result.serverLink);

    expect(result.sent).toHaveLength(1);
    expect(result.sent[0]).toMatchObject({ type: FILE_TRANSFER_MSG.DIRECTORY_LIST_ERROR, requestId: 'directory-query-2' });
  });

  it('commits a relay upload into the selected existing directory without overwrite', async () => {
    const destinationDirectory = path.join(rootDir, 'remote-destination');
    await mkdir(destinationDirectory, { recursive: true });
    const transfer = await loadFileTransferHandler(fakeHome);
    const fetchMock = vi.fn().mockResolvedValue(new Response('hello', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const done = createServerLinkMock();

    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'upload-to-directory',
      clientUploadId: 'client-upload-to-directory',
      filename: 'abcdef1234567890.txt',
      originalName: 'report.txt',
      mime: 'text/plain',
      size: 5,
      downloadUrl: 'https://relay.example/staged',
      destinationDirectory,
    }, done.serverLink as never);

    await expect(stat(path.join(destinationDirectory, 'report.txt'))).resolves.toMatchObject({ size: 5 });
    expect(done.sent).toContainEqual(expect.objectContaining({
      type: FILE_TRANSFER_MSG.UPLOAD_DONE,
      uploadId: 'upload-to-directory',
      attachment: expect.objectContaining({
        source: 'local',
        daemonPath: await realpath(path.join(destinationDirectory, 'report.txt')),
        originalName: 'report.txt',
      }),
    }));

    const refused = createServerLinkMock();
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'upload-existing-destination',
      filename: 'abcdef1234567891.txt',
      originalName: 'report.txt',
      size: 5,
      downloadUrl: 'https://relay.example/staged-again',
      destinationDirectory,
    }, refused.serverLink as never);
    expect(refused.sent).toContainEqual(expect.objectContaining({
      type: FILE_TRANSFER_MSG.UPLOAD_ERROR,
      uploadId: 'upload-existing-destination',
    }));
    await expect(stat(path.join(destinationDirectory, 'report.txt'))).resolves.toMatchObject({ size: 5 });
  });

  it('commits a direct upload into the same validated destination seam', async () => {
    const destinationDirectory = path.join(rootDir, 'direct-destination');
    const stagedPath = path.join(rootDir, 'direct-upload.part');
    await mkdir(destinationDirectory, { recursive: true });
    await writeFile(stagedPath, 'hello');
    const transfer = await loadFileTransferHandler(fakeHome);

    const attachment = await transfer.finalizeDirectUploadedFile({
      clientUploadId: 'client-direct-directory',
      filename: 'direct-staged.txt',
      originalName: 'report.txt',
      mime: 'text/plain',
      resolved: stagedPath,
      size: 5,
      destinationDirectory,
    });

    const destination = path.join(destinationDirectory, 'report.txt');
    await expect(stat(destination)).resolves.toMatchObject({ size: 5 });
    await expect(stat(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(attachment).toMatchObject({
      source: 'local',
      daemonPath: await realpath(destination),
      originalName: 'report.txt',
      size: 5,
    });
    expect(transfer.lookupAttachmentByClientUploadId('client-direct-directory')).toMatchObject({
      id: attachment.id,
      daemonPath: await realpath(destination),
    });
  });

  it('deletes a completed upload and its metadata while refusing local project handles', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const uploaded = createServerLinkMock();
    await transfer.handleFileUpload({
      type: 'file.upload',
      uploadId: 'upload-delete',
      filename: 'delete-me.txt',
      originalName: 'delete-me.txt',
      size: 5,
      content: Buffer.from('hello').toString('base64'),
    }, uploaded.serverLink as never);

    const uploadPath = path.join(fakeHome, '.imcodes', 'uploads', 'delete-me.txt');
    await expect(stat(uploadPath)).resolves.toMatchObject({ size: 5 });
    await expect(stat(`${uploadPath}.meta.json`)).resolves.toBeDefined();
    const legacyDownload = await transfer.resolveDirectFileDownloadSource('delete-me.txt');
    expect(legacyDownload.filename).toBe('delete-me.txt');
    await expect(readFile(legacyDownload.readPath, 'utf8')).resolves.toBe('hello');

    const deleted = createServerLinkMock();
    await transfer.handleFileDelete({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'delete-request',
      attachmentId: 'delete-me.txt',
    }, deleted.serverLink as never);
    expect(deleted.sent).toEqual([{ type: FILE_TRANSFER_MSG.DELETE_DONE, requestId: 'delete-request' }]);
    await expect(stat(uploadPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(`${uploadPath}.meta.json`)).rejects.toMatchObject({ code: 'ENOENT' });

    const projectPath = path.join(rootDir, 'project-file.txt');
    await writeFile(projectPath, 'keep');
    const validated = await transfer.validateProjectFilePath(projectPath);
    const local = transfer.createProjectFileHandleFromValidatedPath(validated, 'project-file.txt', 'text/plain', 4);
    const refused = createServerLinkMock();
    await transfer.handleFileDelete({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'delete-local',
      attachmentId: local.id,
    }, refused.serverLink as never);
    expect(refused.sent).toEqual([{
      type: FILE_TRANSFER_MSG.DELETE_ERROR,
      requestId: 'delete-local',
      error: 'forbidden',
    }]);
    await expect(stat(projectPath)).resolves.toMatchObject({ size: 4 });
  });

  it('refuses a local registry entry even when its path is inside the upload root', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const uploaded = createServerLinkMock();
    await transfer.handleFileUpload({
      type: 'file.upload',
      uploadId: 'upload-source-guard',
      filename: 'source-guard.txt',
      originalName: 'source-guard.txt',
      size: 4,
      content: Buffer.from('keep').toString('base64'),
    }, uploaded.serverLink as never);

    const uploadPath = path.join(fakeHome, '.imcodes', 'uploads', 'source-guard.txt');
    const entry = transfer.lookupAttachmentById('source-guard.txt');
    expect(entry).toBeDefined();
    entry!.source = 'local';

    const refused = createServerLinkMock();
    await transfer.handleFileDelete({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'delete-source-guard',
      attachmentId: 'source-guard.txt',
    }, refused.serverLink as never);

    expect(refused.sent).toEqual([{
      type: FILE_TRANSFER_MSG.DELETE_ERROR,
      requestId: 'delete-source-guard',
      error: 'forbidden',
    }]);
    await expect(stat(uploadPath)).resolves.toMatchObject({ size: 4 });
  });

  it('refuses an upload-labeled registry entry whose path is outside the upload root', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const projectPath = path.join(rootDir, 'outside-upload-root.txt');
    await writeFile(projectPath, 'keep');
    const validated = await transfer.validateProjectFilePath(projectPath);
    const handle = transfer.createProjectFileHandleFromValidatedPath(
      validated,
      'outside-upload-root.txt',
      'text/plain',
      4,
    );
    const entry = transfer.lookupAttachmentById(handle.id);
    expect(entry).toBeDefined();
    entry!.source = 'upload';

    const refused = createServerLinkMock();
    await transfer.handleFileDelete({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'delete-path-guard',
      attachmentId: handle.id,
    }, refused.serverLink as never);

    expect(refused.sent).toEqual([{
      type: FILE_TRANSFER_MSG.DELETE_ERROR,
      requestId: 'delete-path-guard',
      error: 'forbidden',
    }]);
    await expect(stat(projectPath)).resolves.toMatchObject({ size: 4 });
  });

  it('waits for an ambiguous direct attempt and reuses its committed attachment instead of uploading twice', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const done = createServerLinkMock();
    const clientUploadId = 'client_upload_ambiguous_1234';
    const claim = transfer.tryClaimClientUpload(clientUploadId);
    expect(claim).not.toBeNull();

    const relay = transfer.handleFileUploadFetch({
      type: 'file.upload_fetch',
      uploadId: 'upload-fallback',
      clientUploadId,
      filename: 'relay.txt',
      originalName: 'source.txt',
      size: 5,
      downloadUrl: 'https://relay.example/upload-staged/upload-fallback?token=reusable',
    }, done.serverLink as never);

    await vi.waitFor(() => expect(transfer.waitForClientUploadClaim(clientUploadId)).not.toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
    const directPath = path.join(fakeHome, '.imcodes', 'uploads', 'direct.txt');
    await transfer.finalizeDirectUploadedFile({
      clientUploadId,
      filename: 'direct.txt',
      originalName: 'source.txt',
      resolved: directPath,
      size: 5,
    });
    transfer.releaseClientUploadClaim(clientUploadId, claim!);
    await relay;

    expect(fetchMock).not.toHaveBeenCalled();
    expect(done.sent).toEqual([expect.objectContaining({
      type: 'file.upload_done',
      uploadId: 'upload-fallback',
      attachment: expect.objectContaining({ id: 'direct.txt', size: 5 }),
    })]);
  });

  it('retries relay-staged upload downloads with the same URL before failing', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('try again', { status: 503 }))
      .mockResolvedValueOnce(new Response('hello', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const done = createServerLinkMock();

    await transfer.handleFileUploadFetch(
      {
        type: 'file.upload_fetch',
        uploadId: 'upload-fetch-retry',
        filename: 'retry.txt',
        size: 5,
        downloadUrl: 'https://relay.example/upload-staged/upload-fetch-retry?token=reusable',
      },
      done.serverLink as never,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://relay.example/upload-staged/upload-fetch-retry?token=reusable',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(done.sent).toContainEqual(expect.objectContaining({
      type: 'file.upload_done',
      uploadId: 'upload-fetch-retry',
    }));
  });

  it('creates a short-lived handle for one explicit regular path', async () => {
    const filePath = path.join(rootDir, 'report.txt');
    await writeFile(filePath, 'hello');
    const transfer = await loadFileTransferHandler(fakeHome);
    const done = createServerLinkMock();

    await transfer.handleFilePathHandle({
      type: FILE_TRANSFER_MSG.PATH_HANDLE,
      requestId: 'path-handle-1',
      path: filePath,
    }, done.serverLink);

    expect(done.sent).toEqual([expect.objectContaining({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'path-handle-1',
      attachment: expect.objectContaining({ daemonPath: await realpath(filePath), size: 5, downloadable: true }),
      sourceIdentity: expect.objectContaining({ size: 5, device: expect.any(Number), inode: expect.any(Number) }),
    })]);
  });

  it('rejects symlinks and sensitive credential paths without echoing the path', async () => {
    const target = path.join(rootDir, 'target.txt');
    const linked = path.join(rootDir, 'linked.txt');
    await writeFile(target, 'hello');
    await symlink(target, linked);
    const deniedDir = path.join(fakeHome, '.ssh');
    const denied = path.join(deniedDir, 'id_rsa');
    await mkdir(deniedDir, { recursive: true });
    await writeFile(denied, 'secret');
    const transfer = await loadFileTransferHandler(fakeHome);

    for (const [requestId, filePath, expected] of [
      ['path-symlink', linked, 'not_regular_file'],
      ['path-sensitive', denied, 'forbidden_path'],
    ] as const) {
      const result = createServerLinkMock();
      await transfer.handleFilePathHandle({ type: FILE_TRANSFER_MSG.PATH_HANDLE, requestId, path: filePath }, result.serverLink);
      expect(result.sent).toEqual([{ type: FILE_TRANSFER_MSG.PATH_HANDLE_ERROR, requestId, error: expected }]);
      expect(JSON.stringify(result.sent)).not.toContain(filePath);
    }
  });

  it('invalidates a local handle when its path is replaced before download', async () => {
    const filePath = path.join(rootDir, 'replace-me.txt');
    await writeFile(filePath, 'first');
    const transfer = await loadFileTransferHandler(fakeHome);
    const minted = createServerLinkMock();
    await transfer.handleFilePathHandle({ type: FILE_TRANSFER_MSG.PATH_HANDLE, requestId: 'path-replace', path: filePath }, minted.serverLink);
    const attachmentId = (minted.sent[0] as { attachment: { id: string } }).attachment.id;
    await unlink(filePath);
    await writeFile(filePath, 'second');

    const downloaded = createServerLinkMock();
    await transfer.handleFileDownload({ type: FILE_TRANSFER_MSG.DOWNLOAD, downloadId: 'download-replace', attachmentId }, downloaded.serverLink);
    expect(downloaded.sent).toEqual([{ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, downloadId: 'download-replace', message: 'download_failed' }]);
  });

  it('persists and recovers upload sessionName bindings across handleFileUpload, handleFileUploadFetch, and finalizeDirectUploadedFile', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const link = createServerLinkMock();
    const uploadBytes = Buffer.from('sample upload payload', 'utf8');

    await transfer.handleFileUpload({
      type: 'file.upload',
      uploadId: 'up-inline-sess',
      filename: 'b'.repeat(32) + '.txt',
      originalName: 'note.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      content: uploadBytes.toString('base64'),
      sessionName: 'deck_session_a',
    }, link.serverLink as never);
    const doneInline = link.sent.at(-1) as { attachment: { daemonPath: string } };
    expect((transfer.lookupAttachment(doneInline.attachment.daemonPath) as { sessionName?: string })?.sessionName).toBe('deck_session_a');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(uploadBytes, {
      headers: { 'content-length': String(uploadBytes.length) },
    })));
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'up-fetch-sess',
      filename: 'c'.repeat(32) + '.txt',
      originalName: 'fetch.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      downloadUrl: 'https://relay.example/fetch',
      sessionName: 'deck_session_b',
    }, link.serverLink as never);
    const doneFetch = link.sent.at(-1) as { attachment: { daemonPath: string } };
    expect((transfer.lookupAttachment(doneFetch.attachment.daemonPath) as { sessionName?: string })?.sessionName).toBe('deck_session_b');

    const directPath = path.join(fakeHome, '.imcodes', 'uploads', 'd'.repeat(32) + '.txt');
    await writeFile(directPath, uploadBytes);
    const directRef = await transfer.finalizeDirectUploadedFile({
      clientUploadId: 'client-direct-sess',
      filename: path.basename(directPath),
      originalName: 'direct.txt',
      mime: 'text/plain',
      resolved: directPath,
      size: uploadBytes.length,
      sessionName: 'deck_session_c',
    });
    expect((transfer.lookupAttachment(directRef.daemonPath) as { sessionName?: string })?.sessionName).toBe('deck_session_c');

    // Reload module to simulate daemon restart and verify .meta.json restores sessionName.
    const reloaded = await loadFileTransferHandler(fakeHome);
    await reloaded.initFileTransfer();
    expect((reloaded.lookupAttachment(doneInline.attachment.daemonPath) as { sessionName?: string })?.sessionName).toBe('deck_session_a');
    expect((reloaded.lookupAttachment(doneFetch.attachment.daemonPath) as { sessionName?: string })?.sessionName).toBe('deck_session_b');
    expect((reloaded.lookupAttachment(directRef.daemonPath) as { sessionName?: string })?.sessionName).toBe('deck_session_c');
  });

  it('fails closed on sidecar persistence failure for session-bound inline, relay, and direct uploads so unrecoverable bindings never succeed', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    await transfer.ensureUploadDirectory();
    const uploadBytes = Buffer.from('fail-closed-payload', 'utf8');
    const uploadsRoot = path.join(fakeHome, '.imcodes', 'uploads');

    // Create directory collisions at the exact .meta.json sidecar paths inside fakeHome
    // so writeFile fails naturally on real filesystem I/O without mocking node:fs.
    const inlineId = 'e'.repeat(32);
    const inlineFilename = `${inlineId}.txt`;
    const inlineFilePath = path.join(uploadsRoot, inlineId, 'inline.txt');
    const inlineMetaPath = path.join(uploadsRoot, inlineId, '.meta.json');
    await mkdir(inlineMetaPath, { recursive: true });

    const inlineLink = createServerLinkMock();
    await transfer.handleFileUpload({
      type: 'file.upload',
      uploadId: 'up-inline-fail',
      clientUploadId: 'client-inline-fail',
      filename: inlineFilename,
      originalName: 'inline.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      content: uploadBytes.toString('base64'),
      sessionName: 'deck_session_a',
    }, inlineLink.serverLink as never);
    expect(inlineLink.sent).toEqual([expect.objectContaining({ type: 'file.upload_error', uploadId: 'up-inline-fail' })]);
    expect(transfer.lookupAttachment(inlineFilePath)).toBeUndefined();
    expect(transfer.lookupAttachmentByClientUploadId('client-inline-fail')).toBeUndefined();

    // Relay fetch upload path also fails closed on sidecar persistence failure.
    const relayId = '0'.repeat(31) + '1';
    const relayFilename = `${relayId}.txt`;
    const relayFilePath = path.join(uploadsRoot, relayId, 'relay.txt');
    const relayMetaPath = path.join(uploadsRoot, relayId, '.meta.json');
    await mkdir(relayMetaPath, { recursive: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(uploadBytes, {
      headers: { 'content-length': String(uploadBytes.length) },
    })));
    const relayLink = createServerLinkMock();
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'up-relay-fail',
      clientUploadId: 'client-relay-fail',
      filename: relayFilename,
      originalName: 'relay.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      downloadUrl: 'https://relay.example/fail',
      sessionName: 'deck_session_b',
    }, relayLink.serverLink as never);
    expect(relayLink.sent.at(-1)).toMatchObject({ type: 'file.upload_error', uploadId: 'up-relay-fail' });
    expect(relayLink.sent.some((msg) => (msg as { type?: string }).type === 'file.upload_done')).toBe(false);
    expect(transfer.lookupAttachment(relayFilePath)).toBeUndefined();
    expect(transfer.lookupAttachmentByClientUploadId('client-relay-fail')).toBeUndefined();

    // Remove directory obstruction and verify retry persists sidecar + binding cleanly.
    await rm(inlineMetaPath, { recursive: true, force: true });
    const inlineRetryLink = createServerLinkMock();
    await transfer.handleFileUpload({
      type: 'file.upload',
      uploadId: 'up-inline-retry',
      clientUploadId: 'client-inline-fail',
      filename: inlineFilename,
      originalName: 'inline.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      content: uploadBytes.toString('base64'),
      sessionName: 'deck_session_a',
    }, inlineRetryLink.serverLink as never);
    expect(inlineRetryLink.sent.at(-1)).toMatchObject({ type: 'file.upload_done', uploadId: 'up-inline-retry' });
    expect((transfer.lookupAttachment(inlineFilePath) as { sessionName?: string })?.sessionName).toBe('deck_session_a');

    // Direct upload path: sidecar persistence failure rejects so commit-intent stays intact for recovery.
    const directFilename = 'f'.repeat(32) + '.txt';
    const directPath = path.join(uploadsRoot, directFilename);
    await writeFile(directPath, uploadBytes);
    await mkdir(`${directPath}.meta.json`, { recursive: true });
    await expect(transfer.finalizeDirectUploadedFile({
      clientUploadId: 'client-direct-fail',
      filename: directFilename,
      originalName: 'direct.txt',
      mime: 'text/plain',
      resolved: directPath,
      size: uploadBytes.length,
      sessionName: 'deck_session_c',
    })).rejects.toThrow();
    expect(transfer.lookupAttachment(directPath)).toBeUndefined();
    expect(transfer.lookupAttachmentByClientUploadId('client-direct-fail')).toBeUndefined();

    // Once sidecar path is writable and finalized, restart recovery retains sessionName.
    await rm(`${directPath}.meta.json`, { recursive: true, force: true });
    await transfer.finalizeDirectUploadedFile({
      clientUploadId: 'client-direct-fail',
      filename: directFilename,
      originalName: 'direct.txt',
      mime: 'text/plain',
      resolved: directPath,
      size: uploadBytes.length,
      sessionName: 'deck_session_c',
    });
    const restarted = await loadFileTransferHandler(fakeHome);
    await restarted.initFileTransfer();
    expect((restarted.lookupAttachment(inlineFilePath) as { sessionName?: string })?.sessionName).toBe('deck_session_a');
    expect((restarted.lookupAttachment(directPath) as { sessionName?: string })?.sessionName).toBe('deck_session_c');
  });

  it('tracks staged temp-file leases per connection, cleans up immediately on connection drop and lease expiry, and preserves consumed commits', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const { handleWebCommand } = await import('../../src/daemon/command-handler.js');
    const workDir = path.join(fakeHome, 'wopi-work');
    await mkdir(workDir, { recursive: true });
    const targetDoc = path.join(workDir, 'doc.docx');
    await writeFile(targetDoc, 'original-target-content', 'utf-8');

    // 1. Staged file uploaded on connection link1 with stagingLeaseMs is unlinked immediately when link1 closes/drops,
    //    leaving target doc.docx untouched.
    const link1 = createServerLinkMock();
    const dropStageName = '.oo-stage-drop-doc.docx';
    const dropStagePath = path.join(workDir, dropStageName);
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'up-stage-drop',
      filename: `up-stage-drop-${dropStageName}`,
      originalName: dropStageName,
      sanitizedName: dropStageName,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: Buffer.byteLength('staged-drop-bytes'),
      content: Buffer.from('staged-drop-bytes').toString('base64'),
      destinationDirectory: workDir,
      stagingLeaseMs: 5000,
    }, link1.serverLink);
    expect(link1.sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.UPLOAD_DONE, uploadId: 'up-stage-drop' });
    expect(await readFile(dropStagePath, 'utf-8')).toBe('staged-drop-bytes');

    // Dropping a different connection link does not remove link1's staged file.
    const otherLink = createServerLinkMock();
    await transfer.cleanupStagedTempFilesForLink(otherLink.serverLink);
    expect(await readFile(dropStagePath, 'utf-8')).toBe('staged-drop-bytes');

    // Dropping link1 removes exact .oo-stage-* file while preserving target doc.docx.
    await transfer.cleanupStagedTempFilesForLink(link1.serverLink);
    await expect(stat(dropStagePath)).rejects.toThrow(/ENOENT/);
    expect(await readFile(targetDoc, 'utf-8')).toBe('original-target-content');

    // 2. Bounded stagingLeaseMs expires and removes an unconsumed .oo-stage-* file even if the connection stays open.
    const ttlStageName = '.oo-stage-ttl-doc.docx';
    const ttlStagePath = path.join(workDir, ttlStageName);
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'up-stage-ttl',
      filename: `up-stage-ttl-${ttlStageName}`,
      originalName: ttlStageName,
      sanitizedName: ttlStageName,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: Buffer.byteLength('staged-ttl-bytes'),
      content: Buffer.from('staged-ttl-bytes').toString('base64'),
      destinationDirectory: workDir,
      stagingLeaseMs: 40,
    }, link1.serverLink);
    expect(await readFile(ttlStagePath, 'utf-8')).toBe('staged-ttl-bytes');
    await new Promise((r) => setTimeout(r, 150));
    await expect(stat(ttlStagePath)).rejects.toThrow(/ENOENT/);
    expect(await readFile(targetDoc, 'utf-8')).toBe('original-target-content');

    // 3. Normal commit (fs.rename) consumes the lease so disconnect/timer cleanup NEVER touches committed doc.docx.
    const targetStat = await stat(targetDoc);
    const commitStageName = '.oo-stage-commit-doc.docx';
    const commitStagePath = path.join(workDir, commitStageName);
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'up-stage-commit',
      filename: `up-stage-commit-${commitStageName}`,
      originalName: commitStageName,
      sanitizedName: commitStageName,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: Buffer.byteLength('committed-new-bytes'),
      content: Buffer.from('committed-new-bytes').toString('base64'),
      destinationDirectory: workDir,
      stagingLeaseMs: 80,
    }, link1.serverLink);

    handleWebCommand({
      type: 'fs.rename',
      path: commitStagePath,
      newPath: targetDoc,
      overwrite: true,
      requireExisting: true,
      expectedMtime: targetStat.mtimeMs,
      expectedSize: targetStat.size,
      expectedDev: targetStat.dev,
      expectedIno: targetStat.ino,
      requestId: 'req-commit-consume',
    }, link1.serverLink as never);
    for (let i = 0; i < 100 && !link1.sent.some((m: any) => m.requestId === 'req-commit-consume'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(link1.sent.find((m: any) => m.requestId === 'req-commit-consume')).toMatchObject({ status: 'ok' });
    await expect(stat(commitStagePath)).rejects.toThrow(/ENOENT/);

    await transfer.cleanupStagedTempFilesForLink(link1.serverLink);
    await new Promise((r) => setTimeout(r, 150));
    expect(await readFile(targetDoc, 'utf-8')).toBe('committed-new-bytes');

    transfer.__resetStagedTempFileLeasesForTests();
  });

  it('relocates staged temp-file leases across ancestor directory renames and cleans moved staging files on disconnect, TTL, or concurrent rename lock', async () => {
    const transfer = await loadFileTransferHandler(fakeHome);
    const { handleWebCommand } = await import('../../src/daemon/command-handler.js');
    const { withFsPathsMutationLock } = await import('../../src/daemon/fs-mutation-lock.js');

    const rootWork = path.join(fakeHome, 'moved-stage-work');
    const dirA = path.join(rootWork, 'folder-a');
    const dirB = path.join(rootWork, 'folder-b');
    const dirC = path.join(rootWork, 'folder-c');
    const dirD = path.join(rootWork, 'folder-d');
    const dirE = path.join(rootWork, 'folder-e');
    const dirF = path.join(rootWork, 'folder-f');
    await mkdir(dirA, { recursive: true });
    await writeFile(path.join(dirA, 'doc.docx'), 'original-doc-bytes', 'utf-8');

    const waitCmd = async (linkMock: ReturnType<typeof createServerLinkMock>, reqId: string) => {
      for (let i = 0; i < 100 && !linkMock.sent.some((m: any) => m.requestId === reqId); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      return linkMock.sent.find((m: any) => m.requestId === reqId) as Record<string, unknown> | undefined;
    };

    // 1. Real upload ACK -> move parent directory twice (dirA -> dirB -> dirC) -> connection drop cleans moved .oo-stage-* in dirC
    const link1 = createServerLinkMock();
    const stageDropName = '.oo-stage-move1-doc.docx';
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'up-move-drop',
      filename: `up-move-drop-${stageDropName}`,
      originalName: stageDropName,
      sanitizedName: stageDropName,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: Buffer.byteLength('staged-after-move'),
      content: Buffer.from('staged-after-move').toString('base64'),
      destinationDirectory: dirA,
      stagingLeaseMs: 5000,
    }, link1.serverLink);
    expect(link1.sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.UPLOAD_DONE, uploadId: 'up-move-drop' });

    handleWebCommand({ type: 'fs.rename', path: dirA, newPath: dirB, requestId: 'mv-a-b' }, link1.serverLink as never);
    expect(await waitCmd(link1, 'mv-a-b')).toMatchObject({ status: 'ok' });
    handleWebCommand({ type: 'fs.rename', path: dirB, newPath: dirC, requestId: 'mv-b-c' }, link1.serverLink as never);
    expect(await waitCmd(link1, 'mv-b-c')).toMatchObject({ status: 'ok' });
    expect(await readdir(dirC)).toContain(stageDropName);

    await transfer.cleanupStagedTempFilesForLink(link1.serverLink);
    expect((await readdir(dirC)).sort()).toEqual(['doc.docx']);
    expect(await readFile(path.join(dirC, 'doc.docx'), 'utf-8')).toBe('original-doc-bytes');

    // 2. Real upload ACK -> move parent directory (dirC -> dirD) -> original TTL expires and unlinks moved .oo-stage-* in dirD
    const stageTtlName = '.oo-stage-move2-doc.docx';
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'up-move-ttl',
      filename: `up-move-ttl-${stageTtlName}`,
      originalName: stageTtlName,
      sanitizedName: stageTtlName,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: Buffer.byteLength('staged-ttl-move'),
      content: Buffer.from('staged-ttl-move').toString('base64'),
      destinationDirectory: dirC,
      stagingLeaseMs: 80,
    }, link1.serverLink);
    handleWebCommand({ type: 'fs.rename', path: dirC, newPath: dirD, requestId: 'mv-c-d' }, link1.serverLink as never);
    expect(await waitCmd(link1, 'mv-c-d')).toMatchObject({ status: 'ok' });
    expect(await readdir(dirD)).toContain(stageTtlName);

    for (let i = 0; i < 40; i += 1) {
      const entries = await readdir(dirD);
      if (!entries.includes(stageTtlName)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await readdir(dirD)).sort()).toEqual(['doc.docx']);
    expect(await readFile(path.join(dirD, 'doc.docx'), 'utf-8')).toBe('original-doc-bytes');

    // 3. Concurrent race: disconnect cleanup fires while directory rename holds the lock on dirD -> dirE;
    //    cleanup coordinates on the lock, re-locks the relocated path in dirE, and unlinks it cleanly.
    const stageRaceName = '.oo-stage-race-doc.docx';
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'up-move-race',
      filename: `up-move-race-${stageRaceName}`,
      originalName: stageRaceName,
      sanitizedName: stageRaceName,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: Buffer.byteLength('staged-race-bytes'),
      content: Buffer.from('staged-race-bytes').toString('base64'),
      destinationDirectory: dirD,
      stagingLeaseMs: 5000,
    }, link1.serverLink);

    let lockEntered!: () => void;
    const lockHeld = new Promise<void>((r) => { lockEntered = r; });
    let releaseLock!: () => void;
    const allowFinish = new Promise<void>((r) => { releaseLock = r; });

    const dirRenameWork = withFsPathsMutationLock([dirD, dirE], async () => {
      lockEntered();
      await allowFinish;
      await rename(dirD, dirE);
      transfer.relocateStagedTempFileLeasesUnderDirectory([{ oldPrefix: dirD, newPrefix: dirE }]);
    });
    await lockHeld;
    const cleanupPromise = transfer.cleanupStagedTempFilesForLink(link1.serverLink);
    await new Promise((r) => setTimeout(r, 25));
    releaseLock();
    await Promise.all([dirRenameWork, cleanupPromise]);
    expect((await readdir(dirE)).sort()).toEqual(['doc.docx']);
    expect(await readFile(path.join(dirE, 'doc.docx'), 'utf-8')).toBe('original-doc-bytes');

    // 4. Relocated staged file still commits normally and consumes the relocated lease so later cleanup keeps committed doc.docx.
    const stageCommitName = '.oo-stage-commit-moved-doc.docx';
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'up-move-commit',
      filename: `up-move-commit-${stageCommitName}`,
      originalName: stageCommitName,
      sanitizedName: stageCommitName,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: Buffer.byteLength('committed-after-move'),
      content: Buffer.from('committed-after-move').toString('base64'),
      destinationDirectory: dirE,
      stagingLeaseMs: 5000,
    }, link1.serverLink);
    handleWebCommand({ type: 'fs.rename', path: dirE, newPath: dirF, requestId: 'mv-e-f' }, link1.serverLink as never);
    expect(await waitCmd(link1, 'mv-e-f')).toMatchObject({ status: 'ok' });

    const docF = path.join(dirF, 'doc.docx');
    const docFStat = await stat(docF);
    handleWebCommand({
      type: 'fs.rename',
      path: path.join(dirF, stageCommitName),
      newPath: docF,
      overwrite: true,
      requireExisting: true,
      expectedMtime: docFStat.mtimeMs,
      expectedSize: docFStat.size,
      expectedDev: docFStat.dev,
      expectedIno: docFStat.ino,
      requestId: 'commit-in-f',
    }, link1.serverLink as never);
    expect(await waitCmd(link1, 'commit-in-f')).toMatchObject({ status: 'ok' });

    await transfer.cleanupStagedTempFilesForLink(link1.serverLink);
    expect((await readdir(dirF)).sort()).toEqual(['doc.docx']);
    expect(await readFile(docF, 'utf-8')).toBe('committed-after-move');

    transfer.__resetStagedTempFileLeasesForTests();
  });

  it('blocks ancestor directory rename queued after staging file creation until lease registration completes, then cleans moved stage on disconnect and TTL', async () => {
    const actualFsp = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let pauseStagePostStat: {
      stageBasename: string;
      reached: () => void;
      gate: Promise<void>;
    } | null = null;

    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
    vi.stubEnv('IMCODES_HOME', path.join(fakeHome, '.imcodes'));
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:os')>();
      return { ...actual, homedir: () => fakeHome };
    });
    vi.doMock('../../src/util/logger.js', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }));
    vi.doMock('node:fs/promises', () => ({
      ...actualFsp,
      lstat: vi.fn(async (target: Parameters<typeof actualFsp.lstat>[0], ...rest: unknown[]) => {
        const res = await (actualFsp.lstat as (...args: unknown[]) => ReturnType<typeof actualFsp.lstat>)(target, ...rest);
        if (pauseStagePostStat && path.basename(String(target)) === pauseStagePostStat.stageBasename) {
          const active = pauseStagePostStat;
          pauseStagePostStat = null;
          active.reached();
          await active.gate;
        }
        return res;
      }),
    }));

    try {
      const transfer = await import('../../src/daemon/file-transfer-handler.js');
      const { handleWebCommand } = await import('../../src/daemon/command-handler.js');
      const rootWork = path.join(fakeHome, 'publish-lock-work');
      const dir1 = path.join(rootWork, 'dir-1');
      const dir2 = path.join(rootWork, 'dir-2');
      const dir3 = path.join(rootWork, 'dir-3');
      await mkdir(dir1, { recursive: true });
      await writeFile(path.join(dir1, 'doc.docx'), 'original-publish-bytes', 'utf-8');

      // 1. Pause right after staged file lands on disk & lstat succeeds (BEFORE realpath + lease registration),
      //    then issue parent dir rename dir1 -> dir2 and verify rename waits until ACK + lease registration complete.
      const link1 = createServerLinkMock();
      const stageDisconnect = '.oo-stage-publish-drop-doc.docx';
      let onReached!: () => void;
      const reachedPromise = new Promise<void>((r) => { onReached = r; });
      let releaseLstat!: () => void;
      const lstatGate = new Promise<void>((r) => { releaseLstat = r; });
      pauseStagePostStat = { stageBasename: stageDisconnect, reached: onReached, gate: lstatGate };

      const uploadPromise = transfer.handleFileUpload({
        type: FILE_TRANSFER_MSG.UPLOAD,
        uploadId: 'up-publish-drop',
        filename: `up-publish-drop-${stageDisconnect}`,
        originalName: stageDisconnect,
        sanitizedName: stageDisconnect,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: Buffer.byteLength('staged-publish-drop'),
        content: Buffer.from('staged-publish-drop').toString('base64'),
        destinationDirectory: dir1,
        stagingLeaseMs: 5000,
      }, link1.serverLink);
      await reachedPromise;

      handleWebCommand({
        type: 'fs.rename',
        path: dir1,
        newPath: dir2,
        requestId: 'mv-during-publish-1',
      }, link1.serverLink as never);
      await new Promise((r) => setTimeout(r, 40));

      // Directory rename MUST NOT run before finalizeUploadedFile finishes registration and releases lock
      expect((await readdir(rootWork)).sort()).toEqual(['dir-1']);
      expect(link1.sent.some((m: any) => m.requestId === 'mv-during-publish-1')).toBe(false);
      expect(link1.sent.some((m: any) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE)).toBe(false);

      releaseLstat();
      await uploadPromise;
      for (let i = 0; i < 100 && !link1.sent.some((m: any) => m.requestId === 'mv-during-publish-1'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(link1.sent.filter((m: any) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE && m.uploadId === 'up-publish-drop')).toHaveLength(1);
      expect(link1.sent.find((m: any) => m.requestId === 'mv-during-publish-1')).toMatchObject({ status: 'ok' });
      expect((await readdir(dir2)).sort()).toEqual([stageDisconnect, 'doc.docx']);

      await transfer.cleanupStagedTempFilesForLink(link1.serverLink);
      expect((await readdir(dir2)).sort()).toEqual(['doc.docx']);
      expect(await readFile(path.join(dir2, 'doc.docx'), 'utf-8')).toBe('original-publish-bytes');

      // 2. Same publish-to-registration race followed by dir2 -> dir3 rename and TTL expiry
      const stageTtl = '.oo-stage-publish-ttl-doc.docx';
      let onTtlReached!: () => void;
      const ttlReachedPromise = new Promise<void>((r) => { onTtlReached = r; });
      let releaseTtlLstat!: () => void;
      const ttlLstatGate = new Promise<void>((r) => { releaseTtlLstat = r; });
      pauseStagePostStat = { stageBasename: stageTtl, reached: onTtlReached, gate: ttlLstatGate };

      const uploadTtlPromise = transfer.handleFileUpload({
        type: FILE_TRANSFER_MSG.UPLOAD,
        uploadId: 'up-publish-ttl',
        filename: `up-publish-ttl-${stageTtl}`,
        originalName: stageTtl,
        sanitizedName: stageTtl,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: Buffer.byteLength('staged-publish-ttl'),
        content: Buffer.from('staged-publish-ttl').toString('base64'),
        destinationDirectory: dir2,
        stagingLeaseMs: 80,
      }, link1.serverLink);
      await ttlReachedPromise;

      handleWebCommand({
        type: 'fs.rename',
        path: dir2,
        newPath: dir3,
        requestId: 'mv-during-publish-2',
      }, link1.serverLink as never);
      await new Promise((r) => setTimeout(r, 40));
      expect((await readdir(rootWork)).sort()).toEqual(['dir-2']);

      releaseTtlLstat();
      await uploadTtlPromise;
      for (let i = 0; i < 100 && !link1.sent.some((m: any) => m.requestId === 'mv-during-publish-2'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(link1.sent.find((m: any) => m.requestId === 'mv-during-publish-2')).toMatchObject({ status: 'ok' });

      for (let i = 0; i < 40; i += 1) {
        const entries = await readdir(dir3);
        if (!entries.includes(stageTtl)) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect((await readdir(dir3)).sort()).toEqual(['doc.docx']);
      expect(await readFile(path.join(dir3, 'doc.docx'), 'utf-8')).toBe('original-publish-bytes');
      transfer.__resetStagedTempFileLeasesForTests();
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });

  it('rolls back or leases the linked staged file when .part unlink throws EBUSY after link succeeds', async () => {
    const actualFsp = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let failPartOnce = false;
    let failStageRollbackOnce = false;

    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
    vi.stubEnv('IMCODES_HOME', path.join(fakeHome, '.imcodes'));
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:os')>();
      return { ...actual, homedir: () => fakeHome };
    });
    vi.doMock('../../src/util/logger.js', () => ({
      default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }));
    vi.doMock('node:fs/promises', () => ({
      ...actualFsp,
      unlink: vi.fn(async (target: Parameters<typeof actualFsp.unlink>[0]) => {
        const p = String(target);
        if (failPartOnce && p.endsWith('.part')) {
          failPartOnce = false;
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        }
        if (failStageRollbackOnce && path.basename(p).startsWith('.oo-stage-')) {
          failStageRollbackOnce = false;
          throw Object.assign(new Error('EBUSY: stage unlink locked'), { code: 'EBUSY' });
        }
        return await actualFsp.unlink(target);
      }),
    }));

    try {
      const transfer = await import('../../src/daemon/file-transfer-handler.js');
      const workDir = path.join(fakeHome, 'part-unlink-ebusy');
      await mkdir(workDir, { recursive: true });
      await writeFile(path.join(workDir, 'doc.docx'), 'original-doc-bytes', 'utf-8');

      // 1. link succeeds, first .part unlink throws EBUSY, retry .part unlink succeeds -> linked .oo-stage-* is rolled back cleanly
      const link1 = createServerLinkMock();
      const stageA = '.oo-stage-part-ebusy-rollback.docx';
      failPartOnce = true;
      await transfer.handleFileUpload({
        type: FILE_TRANSFER_MSG.UPLOAD,
        uploadId: 'up-part-ebusy-1',
        filename: `up-part-ebusy-1-${stageA}`,
        originalName: stageA,
        sanitizedName: stageA,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: Buffer.byteLength('ebusy-rollback-bytes'),
        content: Buffer.from('ebusy-rollback-bytes').toString('base64'),
        destinationDirectory: workDir,
        stagingLeaseMs: 5000,
      }, link1.serverLink);

      expect(link1.sent.some((m: any) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE)).toBe(false);
      expect(link1.sent.some((m: any) => m.type === FILE_TRANSFER_MSG.UPLOAD_ERROR)).toBe(true);
      expect((await readdir(workDir)).sort()).toEqual(['doc.docx']);
      expect(await readFile(path.join(workDir, 'doc.docx'), 'utf-8')).toBe('original-doc-bytes');

      // 2. link succeeds, first .part unlink throws EBUSY AND rollback unlink throws EBUSY once -> fallback lease is registered and cleans up on disconnect
      const link2 = createServerLinkMock();
      const stageB = '.oo-stage-part-ebusy-lease.docx';
      failPartOnce = true;
      failStageRollbackOnce = true;
      await transfer.handleFileUpload({
        type: FILE_TRANSFER_MSG.UPLOAD,
        uploadId: 'up-part-ebusy-2',
        filename: `up-part-ebusy-2-${stageB}`,
        originalName: stageB,
        sanitizedName: stageB,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: Buffer.byteLength('ebusy-lease-bytes'),
        content: Buffer.from('ebusy-lease-bytes').toString('base64'),
        destinationDirectory: workDir,
        stagingLeaseMs: 5000,
      }, link2.serverLink);

      expect(link2.sent.some((m: any) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE)).toBe(false);
      expect((await readdir(workDir)).sort()).toEqual([stageB, 'doc.docx']);

      await transfer.cleanupStagedTempFilesForLink(link2.serverLink);
      expect((await readdir(workDir)).sort()).toEqual(['doc.docx']);
      expect(await readFile(path.join(workDir, 'doc.docx'), 'utf-8')).toBe('original-doc-bytes');

      transfer.__resetStagedTempFileLeasesForTests();
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });

  it('reconciles flushed disk size on mid-stream relay drop and resumes exact Range bytes to produce byte-identical file', async () => {
    const transfer = await import('../../src/daemon/file-transfer-handler.js');
    await transfer.initFileTransfer();
    const { serverLink, sent } = createServerLinkMock();

    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const splitAt = 24;
    let attempt = 0;
    const seenRanges: Array<string | null> = [];

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      attempt += 1;
      const reqHeaders = new Headers(init?.headers);
      seenRanges.push(reqHeaders.get('range'));
      if (attempt === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.subarray(0, splitAt));
            setTimeout(() => controller.error(new Error('mid_stream_reset')), 10);
          },
        }), { status: 200, headers: { 'content-length': String(payload.length) } });
      }
      return new Response(payload.subarray(splitAt), {
        status: 206,
        headers: {
          'content-length': String(payload.length - splitAt),
          'content-range': `bytes ${splitAt}-${payload.length - 1}/${payload.length}`,
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'up-range-reconcile',
      clientUploadId: 'cid-range-reconcile',
      filename: `${'9'.repeat(32)}.bin`,
      originalName: 'reconcile.bin',
      mime: 'application/octet-stream',
      size: payload.length,
      downloadUrl: 'https://r2.example/staged.bin',
    }, serverLink);

    expect(attempt).toBe(2);
    expect(seenRanges).toEqual([null, `bytes=${splitAt}-`]);
    const done = sent.find((m: any) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE) as { attachment: { daemonPath: string; size: number } } | undefined;
    expect(done?.attachment.size).toBe(payload.length);
    const written = await readFile(done!.attachment.daemonPath);
    expect(written.equals(payload)).toBe(true);
  });

  it('continues Range recovery past the old 900s URL window when server grants transfer-scaled X-Amz-Expires', async () => {
    const transfer = await import('../../src/daemon/file-transfer-handler.js');
    await transfer.initFileTransfer();
    const { serverLink, sent } = createServerLinkMock();

    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const splitAt = 20;
    const issuedAtSec = 1_700_000_000;
    let simulatedNowSec = issuedAtSec + 100;
    let attempt = 0;

    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      attempt += 1;
      const url = new URL(input);
      const expiresSec = Number(url.searchParams.get('X-Amz-Expires') ?? '0');
      if (simulatedNowSec > issuedAtSec + expiresSec) {
        return new Response('Request has expired', { status: 403 });
      }
      if (attempt === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.subarray(0, splitAt));
            // Advance simulated clock past legacy 900s URL expiry before dropping mid-stream
            simulatedNowSec = issuedAtSec + 950;
            setTimeout(() => controller.error(new Error('long_transfer_drop')), 10);
          },
        }), { status: 200, headers: { 'content-length': String(payload.length) } });
      }
      expect(new Headers(init?.headers).get('range')).toBe(`bytes=${splitAt}-`);
      return new Response(payload.subarray(splitAt), {
        status: 206,
        headers: {
          'content-length': String(payload.length - splitAt),
          'content-range': `bytes ${splitAt}-${payload.length - 1}/${payload.length}`,
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'up-long-ttl-recover',
      clientUploadId: 'cid-long-ttl-recover',
      filename: `${'8'.repeat(32)}.bin`,
      originalName: 'long.bin',
      mime: 'application/octet-stream',
      size: payload.length,
      downloadUrl: 'https://r2.example/staged.bin?X-Amz-Expires=2224',
    }, serverLink);

    expect(attempt).toBe(2);
    const done = sent.find((m: any) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE) as { attachment: { daemonPath: string } } | undefined;
    expect((await readFile(done!.attachment.daemonPath)).equals(payload)).toBe(true);
  });
});
