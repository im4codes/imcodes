import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  presignR2,
  presignR2PartUpload,
  signR2Request,
  r2Request,
  createR2MultipartUpload,
  listR2MultipartParts,
  completeR2MultipartUpload,
  abortR2MultipartUpload,
  r2RelayConfig,
  r2StagingKey,
  sweepR2Staging,
  startR2RelayCleanup,
} from '../src/services/r2-relay.js';
import { createR2Progress, computeR2MultipartPartSize, expectedR2PartSize, R2_RELAY_LIMITS } from '../../shared/r2-relay.js';
const config = { accountId: 'a'.repeat(32), bucket: 'private-staging', accessKeyId: 'access-test', secretAccessKey: 'secret-test' };
const env = { USE_R2_RELAY: 'true', R2_ACCOUNT_ID: config.accountId, R2_BUCKET: config.bucket,
  R2_ACCESS_KEY_ID: config.accessKeyId, R2_SECRET_ACCESS_KEY: config.secretAccessKey };
const now = Date.parse('2026-11-13T00:00:00Z');
const key = `staging/2026-11-12/${'b'.repeat(32)}-hello & 世界.txt`;
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('R2 request retries', () => {
  it('cancels transient HTTP responses and re-signs each attempt with the current time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const first = new Response('bad gateway', { status: 502 });
    const second = new Response('unavailable', { status: 503 });
    let attempt = 0;
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
      const response = [first, second][attempt++];
      vi.setSystemTime(Date.now() + 1000);
      return response ?? new Response('ok');
    });
    vi.stubGlobal('fetch', fetch);

    const response = await r2Request(config, 'GET', key);
    expect(await response.text()).toBe('ok');
    expect(first.bodyUsed).toBe(true);
    expect(second.bodyUsed).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    const headers = fetch.mock.calls.map(([, init]) => new Headers(init.headers));
    expect(headers.map((value) => value.get('x-amz-date'))).toEqual([
      '20261113T000000Z', '20261113T000001Z', '20261113T000002Z',
    ]);
    expect(new Set(headers.map((value) => value.get('authorization'))).size).toBe(3);
  });

  it.each([408, 425, 429, 500, 504])('retries HTTP %s', async (status) => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response('ok'));
    vi.stubGlobal('fetch', fetch);
    const response = await r2Request(config, 'GET', key);
    expect(await response.text()).toBe('ok');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('recovers from a socket reset and an attempt timeout', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNRESET') }))
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockResolvedValueOnce(new Response('ok'));
    vi.stubGlobal('fetch', fetch);
    expect(await (await r2Request(config, 'GET', key)).text()).toBe('ok');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('reports the final failure after exactly three attempts', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    await expect(r2Request(config, 'GET', key)).rejects.toThrow('r2_status_503');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([400, 401, 403, 404, 409, 412])('fails immediately on HTTP %s', async (status) => {
    const response = new Response('rejected', { status });
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    await expect(r2Request(config, 'HEAD', key)).rejects.toThrow(`r2_status_${status}`);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(response.bodyUsed).toBe(true);
  });

  it('does not dispatch a pre-aborted request or retry an aborted fetch', async () => {
    const reason = new DOMException('canceled', 'AbortError');
    const fetch = vi.fn().mockRejectedValue(reason);
    vi.stubGlobal('fetch', fetch);
    await expect(r2Request(config, 'GET', key, {}, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
    await expect(r2Request(config, 'GET', key)).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('cancels retry backoff and preserves the caller abort reason', async () => {
    const response = new Response('bad gateway', { status: 502 });
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    const reason = new DOMException('caller canceled', 'AbortError');
    const request = r2Request(config, 'GET', key, {}, { signal: controller.signal });
    const rejected = expect(request).rejects.toBe(reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(response.bodyUsed).toBe(true);
    controller.abort(reason);
    await rejected;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('R2 signing and lifecycle', () => {
  it('requires explicit opt-in plus complete config and emits no disabled cleanup requests', () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect(r2RelayConfig(env)).toEqual(config);
    for (const invalid of [{ ...env, USE_R2_RELAY: undefined }, { ...env, USE_R2_RELAY: 'false' },
      { ...env, R2_SECRET_ACCESS_KEY: undefined }, { ...env, R2_ACCOUNT_ID: '../evil' }]) {
      expect(r2RelayConfig(invalid)).toBeNull(); expect(startR2RelayCleanup(invalid)).toBeUndefined();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('signs exact method/path/expiry without leaking secret and rejects keys outside staging', () => {
    const url = new URL(presignR2(config, 'PUT', key, {}, now));
    expect(url.hostname).toBe(`${config.accountId}.r2.cloudflarestorage.com`);
    expect(decodeURIComponent(url.pathname)).toBe(`/${config.bucket}/${key}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261113T000000Z');
    expect(url.searchParams.get('X-Amz-Credential')).toBe('access-test/20261113/auto/s3/aws4_request');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
    expect(presignR2(config, 'PUT', key, {}, now)).toBe(url.href);
    expect(presignR2(config, 'GET', key, {}, now)).not.toBe(url.href);
    expect(url.href).not.toContain(config.secretAccessKey);
    expect(() => presignR2(config, 'PUT', '../secret')).toThrow('invalid_staging_key');
    expect(() => presignR2(config, 'PUT', `staging/2026-11-13/${'b'.repeat(32)}-../secret`)).toThrow();
    expect(() => presignR2(config, 'PUT', r2StagingKey('x'.repeat(159) + '😀', now))).not.toThrow();
    expect(r2StagingKey('../../hello.txt', now)).toMatch(/^staging\/2026-11-13\/[a-f0-9]{32}-[^/]+$/);
  });
  it('binds exact content-length in SignedHeaders and canonical headers, resisting tampering across 0/exact/max', () => {
    for (const size of [0, 1, 1024, 2 * 1024 * 1024 * 1024]) {
      const url = new URL(presignR2(config, 'PUT', key, {}, now, { 'content-length': String(size) }));
      const signedHeaders = url.searchParams.get('X-Amz-SignedHeaders');
      expect(signedHeaders?.split(';')).toEqual(['content-length', 'host']);
      const sig = url.searchParams.get('X-Amz-Signature');
      expect(sig).toMatch(/^[a-f0-9]{64}$/);
      // Changing the size produces a distinct signature; a client attempting to upload a different length fails signature check
      const tamperedUrl = new URL(presignR2(config, 'PUT', key, {}, now, { 'content-length': String(size + 1) }));
      expect(tamperedUrl.searchParams.get('X-Amz-Signature')).not.toBe(sig);
    }
    // Unicode keys with content-length sign cleanly
    const unicodeKey = `staging/2026-11-12/${'c'.repeat(32)}-中文 文件 😀.bin`;
    const unicodeUrl = new URL(presignR2(config, 'PUT', unicodeKey, {}, now, { 'content-length': '42' }));
    expect(unicodeUrl.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(['content-length', 'host']);
    expect(unicodeUrl.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
  });
  it('sweeps at exactly 12h (objects + incomplete multipart uploads), survives restart and paginates only staging', async () => {
    const fresh = key.replace('hello', 'fresh'); const other = 'durable/keep';
    const mpExpired = `staging/2026-11-12/${'c'.repeat(32)}-stale.zip`;
    const mpFresh = `staging/2026-11-13/${'d'.repeat(32)}-active.zip`;
    const block = (k: string, date: number) => `<Contents><Key>${k.replace(/&/g, '&amp;').replace('世界', '&#x4e16;&#30028;')}</Key><LastModified>${new Date(date).toISOString()}</LastModified></Contents>`;
    const mpBlock = (k: string, id: string, date: number) => `<Upload><Key>${k}</Key><UploadId>${id}</UploadId><Initiated>${new Date(date).toISOString()}</Initiated></Upload>`;
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(`<ListBucketResult>${block(key, now - R2_RELAY_LIMITS.OBJECT_TTL_MS)}${block(fresh, now - R2_RELAY_LIMITS.OBJECT_TTL_MS + 1)}${block(other, 0)}<NextContinuationToken>next&amp;page</NextContinuationToken></ListBucketResult>`))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('<ListBucketResult></ListBucketResult>'))
      .mockResolvedValueOnce(new Response(`<ListMultipartUploadsResult>${mpBlock(mpExpired, 'up-stale', now - R2_RELAY_LIMITS.OBJECT_TTL_MS)}${mpBlock(mpFresh, 'up-fresh', now - 1000)}<IsTruncated>true</IsTruncated><NextKeyMarker>k2</NextKeyMarker><NextUploadIdMarker>u2</NextUploadIdMarker></ListMultipartUploadsResult>`))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>'));
    vi.stubGlobal('fetch', fetch);
    expect(await sweepR2Staging(config, now)).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(6);
    const urls = fetch.mock.calls.map((call) => new URL(call[0]));
    expect(urls[0]!.searchParams.get('prefix')).toBe('staging/');
    expect(decodeURIComponent(urls[1]!.pathname)).toContain(key);
    expect(fetch.mock.calls[1]![1].method).toBe('DELETE');
    expect(urls[2]!.searchParams.get('continuation-token')).toBe('next&page');
    expect(urls[3]!.searchParams.has('uploads')).toBe(true);
    expect(urls[4]!.searchParams.get('uploadId')).toBe('up-stale');
    expect(fetch.mock.calls[4]![1].method).toBe('DELETE');
    expect(urls[5]!.searchParams.get('key-marker')).toBe('k2');
    expect(urls[5]!.searchParams.get('upload-id-marker')).toBe('u2');
  });
  it('does not let one failed deletion strand other expired objects, and retries storage inventory next sweep', async () => {
    const other = key.replace('hello', 'other');
    const xml = `<ListBucketResult>${[key, other].map((k) => `<Contents><Key>${k.replace(/&/g, '&amp;').replace('世界', '&#x4e16;&#30028;')}</Key><LastModified>${new Date(now - R2_RELAY_LIMITS.OBJECT_TTL_MS).toISOString()}</LastModified></Contents>`).join('')}</ListBucketResult>`;
    const emptyMp = '<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>';
    const fetch = vi.fn().mockResolvedValueOnce(new Response(xml))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(new Response(emptyMp))
      .mockResolvedValueOnce(new Response(xml))
      .mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(emptyMp));
    vi.stubGlobal('fetch', fetch);
    expect(await sweepR2Staging(config, now)).toBe(1);
    expect(await sweepR2Staging(config, now)).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it('surfaces failed sweeps for retry rather than treating an HTTP error as an empty listing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('denied', { status: 403 })));
    await expect(sweepR2Staging(config, now)).rejects.toThrow('r2_status_403');
  });
  it('handles S3 multipart upload creation, part signing, paginated ListParts, XML completion, and abort', async () => {
    const mpKey = `staging/2026-11-13/${'e'.repeat(32)}-bundle.zip`;
    const partUrl = new URL(presignR2PartUpload(config, mpKey, 'mp-id-1', 2, 1024, now));
    expect(partUrl.searchParams.get('partNumber')).toBe('2');
    expect(partUrl.searchParams.get('uploadId')).toBe('mp-id-1');
    expect(partUrl.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(['content-length', 'host']);
    expect(() => presignR2PartUpload(config, mpKey, 'mp-id-1', 0, 1024, now)).toThrow('invalid_part_number');
    expect(() => presignR2PartUpload(config, '../evil', 'mp-id-1', 1, 1024, now)).toThrow('invalid_staging_key');

    const hugeSize = 100 * 1024 * 1024 * 1024; // 100 GiB keeps <= 10,000 parts
    const scaledPartSize = computeR2MultipartPartSize(hugeSize);
    expect(Math.ceil(hugeSize / scaledPartSize)).toBeLessThanOrEqual(R2_RELAY_LIMITS.MULTIPART_MAX_PARTS);
    expect(expectedR2PartSize(8 * 1024 * 1024 + 1, 8 * 1024 * 1024, 1, 2)).toBe(8 * 1024 * 1024);
    expect(expectedR2PartSize(8 * 1024 * 1024 + 1, 8 * 1024 * 1024, 2, 2)).toBe(1);

    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('<InitiateMultipartUploadResult><UploadId>s3-mp-99</UploadId></InitiateMultipartUploadResult>'))
      .mockResolvedValueOnce(new Response('<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker><Part><PartNumber>1</PartNumber><ETag>&quot;e1&quot;</ETag><Size>8388608</Size></Part></ListPartsResult>'))
      .mockResolvedValueOnce(new Response('<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>2</PartNumber><ETag>&quot;e2&quot;</ETag><Size>5</Size></Part></ListPartsResult>'))
      .mockResolvedValueOnce(new Response('<CompleteMultipartUploadResult><ETag>"final"</ETag></CompleteMultipartUploadResult>'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);

    expect(await createR2MultipartUpload(config, mpKey)).toBe('s3-mp-99');
    const parts = await listR2MultipartParts(config, mpKey, 's3-mp-99');
    expect(parts).toEqual([
      { partNumber: 1, etag: '"e1"', size: 8388608 },
      { partNumber: 2, etag: '"e2"', size: 5 },
    ]);
    await completeR2MultipartUpload(config, mpKey, 's3-mp-99', [parts[1]!, parts[0]!]);
    const createUrl = new URL(fetch.mock.calls[0]![0]);
    const createInit = fetch.mock.calls[0]![1] as RequestInit;
    const createHeaders = createInit.headers as Record<string, string>;
    expect(createUrl.searchParams.has('X-Amz-Signature')).toBe(false);
    expect(createHeaders['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=access-test\//);
    expect(createHeaders['x-amz-content-sha256']).toBe(createHash('sha256').update('').digest('hex'));

    const completeUrl = new URL(fetch.mock.calls[3]![0]);
    const completeInit = fetch.mock.calls[3]![1] as RequestInit;
    const completeHeaders = completeInit.headers as Record<string, string>;
    const expectedXml = '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;e1&quot;</ETag></Part><Part><PartNumber>2</PartNumber><ETag>&quot;e2&quot;</ETag></Part></CompleteMultipartUpload>';
    expect(String(completeInit.body)).toBe(expectedXml);
    expect(completeUrl.searchParams.has('X-Amz-Signature')).toBe(false);
    expect(completeHeaders['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=access-test\//);
    expect(completeHeaders['x-amz-content-sha256']).toBe(createHash('sha256').update(expectedXml).digest('hex'));
    const signedA = signR2Request(config, 'POST', mpKey, { uploadId: 's3-mp-99' }, { body: expectedXml, headers: { 'content-type': 'application/xml' } }, now);
    const signedB = signR2Request(config, 'POST', mpKey, { uploadId: 's3-mp-99' }, { body: expectedXml.replace('&quot;e2&quot;', '&quot;e3&quot;'), headers: { 'content-type': 'application/xml' } }, now);
    expect(signedB.headers['x-amz-content-sha256']).not.toBe(signedA.headers['x-amz-content-sha256']);
    expect(signedB.headers['authorization']).not.toBe(signedA.headers['authorization']);

    await abortR2MultipartUpload(config, mpKey, 's3-mp-99');
    expect(fetch.mock.calls[4]![1]).toMatchObject({ method: 'DELETE' });
  });
  it('allows multipart completion longer than metadata requests and scales with the part count', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetch = vi.fn(async () => new Response('<CompleteMultipartUploadResult/>'));
    vi.stubGlobal('fetch', fetch);
    try {
      await completeR2MultipartUpload(config, key, 'one-part', [{ partNumber: 1, etag: 'etag' }]);
      await completeR2MultipartUpload(config, key, 'large-upload', Array.from({ length: 256 }, (_, index) => ({
        partNumber: index + 1, etag: 'etag',
      })));
      const [singleBudget, largeBudget] = timeout.mock.calls.map(([ms]) => ms);
      expect(singleBudget).toBeGreaterThan(30_000);
      expect(largeBudget).toBeGreaterThan(singleBudget!);
      expect(largeBudget).toBeLessThanOrEqual(300_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      timeout.mockRestore();
    }
  });

  it('preserves trailing spaces in expired multipart keys and opaque pagination cursors during sweep', async () => {
    const trailingKey = `staging/2026-11-12/${'f'.repeat(32)}-archive `;
    const nextKeyCursor = `staging/2026-11-12/${'f'.repeat(32)}-next `;
    const nextUploadCursor = 'up-cursor ';
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('<ListBucketResult></ListBucketResult>'))
      .mockResolvedValueOnce(new Response(
        `<ListMultipartUploadsResult><Upload><Key>${trailingKey}</Key><UploadId>up-space-1</UploadId><Initiated>${new Date(now - R2_RELAY_LIMITS.OBJECT_TTL_MS).toISOString()}</Initiated></Upload><IsTruncated>true</IsTruncated><NextKeyMarker>${nextKeyCursor}</NextKeyMarker><NextUploadIdMarker>${nextUploadCursor}</NextUploadIdMarker></ListMultipartUploadsResult>`,
      ))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>'));
    vi.stubGlobal('fetch', fetch);

    expect(await sweepR2Staging(config, now)).toBe(1);
    const deleteUrl = new URL(fetch.mock.calls[2]![0]);
    expect(decodeURIComponent(deleteUrl.pathname)).toBe(`/${config.bucket}/${trailingKey}`);
    const page2Url = new URL(fetch.mock.calls[3]![0]);
    expect(page2Url.searchParams.get('key-marker')).toBe(nextKeyCursor);
    expect(page2Url.searchParams.get('upload-id-marker')).toBe(nextUploadCursor);
  });
  it('uses EWMA, clamps monotonic byte counts, handles zero-size and unknown initial ETA', () => {
    const progress = createR2Progress(1000, 0);
    expect(progress(0, 0).etaSeconds).toBeNull();
    expect(progress(100, 1000).speedBps).toBe(100);
    expect(progress(500, 2000).speedBps).toBe(190);
    expect(progress(400, 3000).loadedBytes).toBe(500);
    expect(progress(2000, 4000)).toMatchObject({ loadedBytes: 1000, etaSeconds: 0 });
    expect(createR2Progress(0, 0)(0, 0).etaSeconds).toBe(0);
  });
});
