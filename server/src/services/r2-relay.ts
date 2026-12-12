import { createHash, createHmac, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EnvConfig } from '../env.js';
import { R2_RELAY_LIMITS, type R2RelayConfig } from '../../../shared/r2-relay.js';
import logger from '../util/logger.js';

export function r2CredentialsFromEnv(env: Partial<EnvConfig>): R2RelayConfig | null {
  if (!/^[a-f0-9]{32}$/.test(env.R2_ACCOUNT_ID ?? '')
    || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.R2_BUCKET ?? '')
    || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) return null;
  return { accountId: env.R2_ACCOUNT_ID!, bucket: env.R2_BUCKET!,
    accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY };
}
export function r2RelayConfig(env: Partial<EnvConfig>): R2RelayConfig | null {
  if (env.USE_R2_RELAY !== 'true') return null;
  return r2CredentialsFromEnv(env);
}

function r2RelayHost(config: Pick<R2RelayConfig, 'accountId'>): string {
  return `${config.accountId}.r2.cloudflarestorage.com`;
}

export function r2RelayOrigin(config: Pick<R2RelayConfig, 'accountId'>): string {
  return `https://${r2RelayHost(config)}`;
}

const encode = (v: string) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const hmac = (key: string | Buffer, v: string) => createHmac('sha256', key).update(v).digest();
export function isR2StagingKey(key: string): boolean {
  return /^staging\/\d{4}-\d{2}-\d{2}\/[a-f0-9]{32}-[^/\\]+$/.test(key) && !/[\x00-\x1f]/.test(key);
}
export function isR2ArtifactKey(key: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(key) || /[\x00-\x1f\\]/.test(key)) return false;
  return !key.split('/').some((seg) => !seg || seg === '.' || seg === '..');
}
export function r2StagingKey(filename: string, now = Date.now()): string {
  const safeName = Array.from(Buffer.from(filename, 'utf8').toString('utf8').replace(/[\x00-\x1f/\\]/g, '_')).slice(0, 160).join('') || 'file';
  return `${R2_RELAY_LIMITS.PREFIX}${new Date(now).toISOString().slice(0, 10)}/${randomBytes(16).toString('hex')}-${safeName}`;
}
function buildR2PathAndQuery(
  config: R2RelayConfig,
  key: string,
  query: Record<string, string>,
): { host: string; pathname: string; qs: string } {
  const host = r2RelayHost(config);
  const pathname = `/${config.bucket}/${key.split('/').map(encode).join('/')}`;
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${encode(k)}=${encode(query[k]!)}`)
    .join('&');
  return { host, pathname, qs };
}
function signR2PresignedUrl(config: R2RelayConfig, method: string, key: string,
  query: Record<string, string> = {}, now = Date.now(),
  headers: Record<string, string> = {}, ttlSeconds: number = R2_RELAY_LIMITS.URL_TTL_SECONDS): string {
  const { host, pathname } = buildR2PathAndQuery(config, key, {});
  const date = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = date.slice(0, 8); const scope = `${day}/auto/s3/aws4_request`;

  const allHeaders: Record<string, string> = { host };
  for (const [k, v] of Object.entries(headers)) {
    allHeaders[k.toLowerCase()] = v.trim();
  }
  const headerKeys = Object.keys(allHeaders).sort();
  const signedHeaders = headerKeys.join(';');
  const canonicalHeaders = headerKeys.map((k) => `${k}:${allHeaders[k]}\n`).join('');

  const fields: Record<string, string> = { ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${config.accessKeyId}/${scope}`,
    'X-Amz-Date': date, 'X-Amz-Expires': String(ttlSeconds),
    'X-Amz-SignedHeaders': signedHeaders };
  const qs = Object.keys(fields).sort().map((k) => `${encode(k)}=${encode(fields[k]!)}`).join('&');
  const canonical = `${method}\n${pathname}\n${qs}\n${canonicalHeaders}\n${signedHeaders}\nUNSIGNED-PAYLOAD`;
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, day), 'auto'), 's3'), 'aws4_request');
  const signature = hmac(signingKey, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${hash(canonical)}`).toString('hex');
  return `https://${host}${pathname}?${qs}&X-Amz-Signature=${signature}`;
}
/** S3 SigV4 query signing, credentials remain server-only. */
export function presignR2(config: R2RelayConfig, method: string, key: string,
  query: Record<string, string> = {}, now = Date.now(),
  headers: Record<string, string> = {}, ttlSeconds: number = R2_RELAY_LIMITS.URL_TTL_SECONDS): string {
  if (key && !isR2StagingKey(key)) throw new Error('invalid_staging_key');
  return signR2PresignedUrl(config, method, key, query, now, headers, ttlSeconds);
}
export function presignR2Artifact(config: R2RelayConfig, key: string, ttlSeconds = 300, now = Date.now()): string {
  if (!isR2ArtifactKey(key)) throw new Error('invalid_artifact_key');
  return signR2PresignedUrl(config, 'GET', key, {}, now, {}, ttlSeconds);
}
export interface R2MultipartPartInfo {
  partNumber: number;
  etag: string;
  size: number;
}

export interface R2RequestOptions {
  body?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

const R2_REQUEST_TIMEOUT_MS = 30_000;
const R2_RETRY_DELAYS_MS = [200, 500];
const R2_RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export function signR2Request(
  config: R2RelayConfig,
  method: string,
  key: string,
  query: Record<string, string> = {},
  options: Pick<R2RequestOptions, 'body' | 'headers'> = {},
  now = Date.now(),
): { url: string; headers: Record<string, string> } {
  if (key && !isR2StagingKey(key)) throw new Error('invalid_staging_key');
  const { host, pathname, qs } = buildR2PathAndQuery(config, key, query);
  const date = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const scope = `${day}/auto/s3/aws4_request`;
  const payloadHash = hash(options.body ?? '');

  const normalizedHeaders: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': date,
  };
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v.trim();
  }
  const headerKeys = Object.keys(normalizedHeaders).sort();
  const signedHeaders = headerKeys.join(';');
  const canonicalHeaders = headerKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join('');
  const canonical = `${method}\n${pathname}\n${qs}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, day), 'auto'), 's3'), 'aws4_request');
  const signature = hmac(signingKey, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${hash(canonical)}`).toString('hex');

  const requestHeaders: Record<string, string> = {};
  for (const k of headerKeys) {
    if (k !== 'host') requestHeaders[k] = normalizedHeaders[k]!;
  }
  requestHeaders['authorization'] = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `https://${host}${pathname}${qs ? `?${qs}` : ''}`;
  return { url, headers: requestHeaders };
}

const xmlEncode = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function presignR2PartUpload(
  config: R2RelayConfig,
  key: string,
  s3UploadId: string,
  partNumber: number,
  contentLength: number,
  now = Date.now(),
): string {
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > R2_RELAY_LIMITS.MULTIPART_MAX_PARTS) {
    throw new Error('invalid_part_number');
  }
  if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
    throw new Error('invalid_part_size');
  }
  if (!s3UploadId) throw new Error('invalid_upload_id');
  return presignR2(
    config,
    'PUT',
    key,
    { partNumber: String(partNumber), uploadId: s3UploadId },
    now,
    { 'content-length': String(contentLength) },
  );
}

export async function r2Request(
  config: R2RelayConfig,
  method: string,
  key: string,
  query: Record<string, string> = {},
  options: R2RequestOptions = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    if (attempt > 0) {
      await sleep(R2_RETRY_DELAYS_MS[attempt - 1], undefined, { signal: options.signal }).catch((err) => {
        options.signal?.throwIfAborted();
        throw err;
      });
    }
    options.signal?.throwIfAborted();
    const { url, headers } = signR2Request(config, method, key, query, options);
    // An explicit signal is the caller's budget across all attempts. Otherwise
    // retain the default timeout per attempt, including response body reads.
    const signal = options.signal ?? AbortSignal.timeout(R2_REQUEST_TIMEOUT_MS);
    const canRetry = attempt < R2_RETRY_DELAYS_MS.length;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal,
      });
    } catch (err) {
      options.signal?.throwIfAborted();
      if (!canRetry || (err instanceof Error && err.name === 'AbortError')) throw err;
      continue;
    }
    if (response.ok && !options.signal?.aborted) return response;
    // A failed response is never read by the caller. Do not let body cleanup
    // obscure its status or hold up retries and cancellation.
    void response.body?.cancel().catch(() => {});
    options.signal?.throwIfAborted();
    if (!canRetry || !R2_RETRYABLE_STATUSES.has(response.status)) {
      throw new Error(`r2_status_${response.status}`);
    }
  }
}
const xmlDecode = (v: string) => v.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-f]+|#[0-9]+);/gi, (match, k: string) => {
  if (!k.startsWith('#')) return ({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"} as Record<string, string>)[k] ?? match;
  const code = k[1]?.toLowerCase() === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1));
  return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
});

export async function createR2MultipartUpload(config: R2RelayConfig, key: string): Promise<string> {
  const response = await r2Request(config, 'POST', key, { uploads: '' });
  const xml = await response.text();
  const s3UploadId = xmlDecode(/<UploadId>([\s\S]*?)<\/UploadId>/.exec(xml)?.[1]?.trim() ?? '');
  if (!s3UploadId) throw new Error('r2_missing_upload_id');
  return s3UploadId;
}

export async function listR2MultipartParts(
  config: R2RelayConfig,
  key: string,
  s3UploadId: string,
  signal?: AbortSignal,
): Promise<R2MultipartPartInfo[]> {
  const parts: R2MultipartPartInfo[] = [];
  let marker = '';
  const seenMarkers = new Set<string>();
  for (;;) {
    const response = await r2Request(config, 'GET', key, {
      uploadId: s3UploadId,
      ...(marker ? { 'part-number-marker': marker } : {}),
    }, signal ? { signal } : {});
    const xml = await response.text();
    for (const block of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
      const partNumber = Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(block[1]!)?.[1] ?? '');
      const etag = xmlDecode(/<ETag>([\s\S]*?)<\/ETag>/.exec(block[1]!)?.[1]?.trim() ?? '');
      const size = Number(/<Size>(\d+)<\/Size>/.exec(block[1]!)?.[1] ?? '');
      if (Number.isSafeInteger(partNumber) && partNumber >= 1 && etag && Number.isSafeInteger(size) && size >= 0) {
        parts.push({ partNumber, etag, size });
      }
    }
    const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
    const nextMarker = xmlDecode(/<NextPartNumberMarker>([\s\S]*?)<\/NextPartNumberMarker>/.exec(xml)?.[1]?.trim() ?? '');
    if (!isTruncated || !nextMarker) break;
    if (seenMarkers.has(nextMarker)) throw new Error('r2_repeated_page');
    seenMarkers.add(nextMarker);
    marker = nextMarker;
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);
  return parts;
}

export async function completeR2MultipartUpload(
  config: R2RelayConfig,
  key: string,
  s3UploadId: string,
  parts: Array<Pick<R2MultipartPartInfo, 'partNumber' | 'etag'>>,
): Promise<void> {
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const body = `<CompleteMultipartUpload>${sorted.map((p) => (
    `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEncode(p.etag)}</ETag></Part>`
  )).join('')}</CompleteMultipartUpload>`;
  const response = await r2Request(
    config,
    'POST',
    key,
    { uploadId: s3UploadId },
    {
      body,
      headers: { 'content-type': 'application/xml' },
      signal: AbortSignal.timeout(Math.min(300_000, 60_000 + parts.length * 500)),
    },
  );
  const xml = await response.text();
  if (/<Error>[\s\S]*?<Code>/i.test(xml)) {
    throw new Error('r2_complete_failed');
  }
}

export async function abortR2MultipartUpload(
  config: R2RelayConfig,
  key: string,
  s3UploadId: string,
): Promise<void> {
  await (await r2Request(config, 'DELETE', key, { uploadId: s3UploadId })).body?.cancel();
}

/** Durable inventory lives in R2: LastModified survives restarts and replicas. */
export async function sweepR2Staging(config: R2RelayConfig, now = Date.now()): Promise<number> {
  let token = ''; let deleted = 0; const seen = new Set<string>();
  do {
    const response = await r2Request(config, 'GET', '', { 'list-type': '2', prefix: R2_RELAY_LIMITS.PREFIX,
      ...(token ? { 'continuation-token': token } : {}) });
    const xml = await response.text();
    for (const block of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = xmlDecode(/<Key>([\s\S]*?)<\/Key>/.exec(block[1]!)?.[1] ?? '');
      const modified = Date.parse(/<LastModified>(.*?)<\/LastModified>/.exec(block[1]!)?.[1] ?? '');
      if (isR2StagingKey(key) && Number.isFinite(modified) && now - modified >= R2_RELAY_LIMITS.OBJECT_TTL_MS) {
        try {
          await (await r2Request(config, 'DELETE', key)).body?.cancel(); deleted++;
        } catch { logger.warn({}, 'R2 staging object deletion failed; retrying next sweep'); }
      }
    }
    const next = xmlDecode(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '');
    if (next && seen.has(next)) throw new Error('r2_repeated_page');
    if (next) seen.add(next);
    token = next;
  } while (token);

  let keyMarker = ''; let uploadIdMarker = '';
  const seenMultipart = new Set<string>();
  for (;;) {
    const response = await r2Request(config, 'GET', '', {
      uploads: '',
      prefix: R2_RELAY_LIMITS.PREFIX,
      ...(keyMarker ? { 'key-marker': keyMarker } : {}),
      ...(uploadIdMarker ? { 'upload-id-marker': uploadIdMarker } : {}),
    });
    const xml = await response.text();
    for (const block of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
      const key = xmlDecode(/<Key>([\s\S]*?)<\/Key>/.exec(block[1]!)?.[1] ?? '');
      const uploadId = xmlDecode(/<UploadId>([\s\S]*?)<\/UploadId>/.exec(block[1]!)?.[1] ?? '');
      const initiated = Date.parse(/<Initiated>(.*?)<\/Initiated>/.exec(block[1]!)?.[1] ?? '');
      if (isR2StagingKey(key) && uploadId && Number.isFinite(initiated) && now - initiated >= R2_RELAY_LIMITS.OBJECT_TTL_MS) {
        try {
          await abortR2MultipartUpload(config, key, uploadId);
          deleted++;
        } catch {
          logger.warn({}, 'R2 staging multipart abort failed; retrying next sweep');
        }
      }
    }
    const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
    const nextKey = xmlDecode(/<NextKeyMarker>([\s\S]*?)<\/NextKeyMarker>/.exec(xml)?.[1] ?? '');
    const nextUploadId = xmlDecode(/<NextUploadIdMarker>([\s\S]*?)<\/NextUploadIdMarker>/.exec(xml)?.[1] ?? '');
    if (!isTruncated || !nextKey) break;
    const pageKey = `${nextKey}\0${nextUploadId}`;
    if (seenMultipart.has(pageKey)) throw new Error('r2_repeated_page');
    seenMultipart.add(pageKey);
    keyMarker = nextKey;
    uploadIdMarker = nextUploadId;
  }

  return deleted;
}
export function startR2RelayCleanup(env: Partial<EnvConfig>): (() => void) | undefined {
  const config = r2RelayConfig(env); if (!config) return;
  let running = false;
  const sweep = async () => {
    if (running) return; running = true;
    try { await sweepR2Staging(config); }
    catch { logger.warn({}, 'R2 staging cleanup failed; retrying on next sweep'); }
    finally { running = false; }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), R2_RELAY_LIMITS.SWEEP_INTERVAL_MS);
  timer.unref(); return () => clearInterval(timer);
}
