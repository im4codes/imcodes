import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import type { EnvConfig } from '../env.js';
import {
  LocalCloudDocStorage,
  STORAGE_KEY_RE,
  resolveCloudDocsStorageDir,
} from './cloud-doc-storage.js';

export type BlobStorageBackend = 'local' | 's3' | (string & {});
export type BlobStorageConfiguredBackend = BlobStorageBackend | 's3_compatible';
export type S3AddressingStyle = 'virtual' | 'path' | 'custom_domain';

export interface BlobRef {
  backend?: BlobStorageConfiguredBackend;
  key: string;
}

export interface BlobWriteInput {
  backend?: BlobStorageConfiguredBackend;
  key: string;
  bytes: Uint8Array | Buffer;
  contentType?: string;
}

export interface BlobWriteResult {
  backend: BlobStorageBackend;
  key: string;
  sizeBytes: number;
  sha256: string;
}

export interface BlobStorageDriver {
  readonly backend: BlobStorageBackend;
  write(key: string, data: Buffer, options?: { contentType?: string }): Promise<BlobWriteResult>;
  read(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

export interface BlobStorageService {
  readonly defaultBackend: BlobStorageBackend;
  write(input: BlobWriteInput): Promise<BlobWriteResult>;
  read(ref: BlobRef | string): Promise<Buffer>;
  exists(ref: BlobRef | string): Promise<boolean>;
  delete(ref: BlobRef | string): Promise<void>;
}

export interface S3CompatibleBlobConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  addressingStyle?: S3AddressingStyle;
  fetchImpl?: typeof fetch;
}

export interface CreateBlobStorageOptions {
  defaultBackend?: BlobStorageConfiguredBackend;
  localRootDir?: string;
  s3?: S3CompatibleBlobConfig | null;
  extraDrivers?: Record<string, BlobStorageDriver>;
}

export class BlobStorageError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message?: string, status?: number) {
    super(message ?? code);
    this.name = 'BlobStorageError';
    this.code = code;
    this.status = status;
  }
}

const EMPTY_SHA256 = sha256Hex('');
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function toBuffer(data: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

export function normalizeBlobBackend(backend?: string): BlobStorageBackend | undefined {
  const trimmed = backend?.trim();
  if (!trimmed) return undefined;
  if (trimmed === 's3_compatible') return 's3';
  return trimmed;
}

/**
 * Shared key validator enforced before BOTH local filesystem and S3 URL paths.
 * Rejects empty/whitespace-padded keys, dot-segments (`.` / `..`), empty segments,
 * unsafe characters, and (for `local`) keys outside `STORAGE_KEY_RE` (2-segment rule).
 */
export function assertValidBlobKey(key: string, backend: BlobStorageBackend = 'local'): string {
  if (typeof key !== 'string' || key.length === 0 || key !== key.trim()) {
    throw new BlobStorageError('invalid_blob_key', 'Invalid blob storage key');
  }
  const segments = key.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || !SAFE_SEGMENT_RE.test(seg))) {
    throw new BlobStorageError('invalid_blob_key', 'Invalid blob storage key');
  }
  if (backend === 'local' && (segments.length !== 2 || !STORAGE_KEY_RE.test(key))) {
    throw new BlobStorageError('invalid_blob_key', 'Invalid local blob storage key');
  }
  return key;
}

function resolveAddressingStyle(config: S3CompatibleBlobConfig): S3AddressingStyle {
  if (config.addressingStyle) return config.addressingStyle;
  if (config.forcePathStyle) return 'path';
  return 'virtual';
}

export function buildS3TargetUrl(config: S3CompatibleBlobConfig, key: string): URL {
  const validKey = assertValidBlobKey(key, 's3');
  const endpointUrl = new URL(config.endpoint);
  if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') {
    throw new BlobStorageError('invalid_s3_endpoint', `Unsupported S3 endpoint protocol: ${endpointUrl.protocol}`);
  }
  const bucket = config.bucket.trim();
  if (!bucket) {
    throw new BlobStorageError('invalid_s3_bucket', 'S3 bucket must not be empty');
  }

  const encodedKey = validKey.split('/').map(encodeRfc3986).join('/');
  const basePath = endpointUrl.pathname === '/' ? '' : endpointUrl.pathname.replace(/\/+$/, '');
  const style = resolveAddressingStyle(config);

  const target = new URL(endpointUrl.toString());
  if (style === 'path') {
    target.pathname = `${basePath}/${encodeRfc3986(bucket)}/${encodedKey}`;
    return target;
  }

  if (style === 'virtual') {
    const alreadyBucketHost =
      endpointUrl.hostname === bucket || endpointUrl.hostname.startsWith(`${bucket}.`);
    if (!alreadyBucketHost) {
      target.hostname = `${bucket}.${endpointUrl.hostname}`;
    }
  }
  target.pathname = `${basePath}/${encodedKey}`;
  return target;
}

export interface SignedS3Request {
  url: string;
  targetUrl: URL;
  method: 'PUT' | 'GET' | 'HEAD' | 'DELETE';
  headers: Record<string, string>;
  canonicalHost: string;
  canonicalRequest: string;
  stringToSign: string;
  signedHeaders: string;
  payloadHash: string;
}

export function signS3Request(params: {
  config: S3CompatibleBlobConfig;
  method: 'PUT' | 'GET' | 'HEAD' | 'DELETE';
  key: string;
  body?: Uint8Array | Buffer;
  contentType?: string;
  now?: Date;
}): SignedS3Request {
  const { config, method, key, now = new Date() } = params;
  const targetUrl = buildS3TargetUrl(config, key);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = config.region.trim() || 'us-east-1';
  const payloadHash = params.body !== undefined ? sha256Hex(params.body) : EMPTY_SHA256;

  // Bind canonical host directly from the resolved target URL so virtual-hosted
  // (including AWS S3 and Aliyun OSS) and custom-domain requests sign the exact
  // HTTP Host header sent on the wire.
  const canonicalHost = targetUrl.host;

  const headerPairs: Array<[string, string]> = [
    ['host', canonicalHost],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ];
  headerPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalHeaders = `${headerPairs.map(([k, v]) => `${k}:${v.trim()}`).join('\n')}\n`;
  const signedHeaders = headerPairs.map(([k]) => k).join(';');
  const canonicalQuery = [...targetUrl.searchParams.entries()]
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    method,
    targetUrl.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {
    Host: canonicalHost,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: authorization,
  };
  if (params.contentType && method === 'PUT') {
    headers['Content-Type'] = params.contentType;
  }

  return {
    url: targetUrl.toString(),
    targetUrl,
    method,
    headers,
    canonicalHost,
    canonicalRequest,
    stringToSign,
    signedHeaders,
    payloadHash,
  };
}

export class LocalBlobStorageDriver implements BlobStorageDriver {
  readonly backend: BlobStorageBackend = 'local';
  private readonly inner: LocalCloudDocStorage;

  constructor(rootDir: string) {
    this.inner = new LocalCloudDocStorage(rootDir);
  }

  getRootDir(): string {
    return this.inner.getRootDir();
  }

  async write(key: string, data: Buffer): Promise<BlobWriteResult> {
    const validKey = assertValidBlobKey(key, this.backend);
    const written = await this.inner.write(validKey, data);
    return {
      backend: this.backend,
      key: validKey,
      sizeBytes: written.sizeBytes,
      sha256: written.sha256,
    };
  }

  async read(key: string): Promise<Buffer> {
    const validKey = assertValidBlobKey(key, this.backend);
    try {
      return await this.inner.read(validKey);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new BlobStorageError('blob_not_found', `Local blob not found`, 404);
      }
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const validKey = assertValidBlobKey(key, this.backend);
    return this.inner.exists(validKey);
  }

  async delete(key: string): Promise<void> {
    const validKey = assertValidBlobKey(key, this.backend);
    await this.inner.delete(validKey);
  }
}

async function discardResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore stream cancellation failures on error paths
  }
}

export class S3CompatibleBlobStorageDriver implements BlobStorageDriver {
  readonly backend: BlobStorageBackend = 's3';
  private readonly config: S3CompatibleBlobConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: S3CompatibleBlobConfig) {
    this.config = config;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async write(key: string, data: Buffer, options?: { contentType?: string }): Promise<BlobWriteResult> {
    const validKey = assertValidBlobKey(key, this.backend);
    const signed = signS3Request({
      config: this.config,
      method: 'PUT',
      key: validKey,
      body: data,
      contentType: options?.contentType,
    });
    const res = await this.fetchImpl(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: new Uint8Array(data),
    });
    if (!res.ok) {
      await discardResponseBody(res);
      throw new BlobStorageError(
        's3_write_failed',
        `S3 PUT failed (HTTP ${res.status})`,
        res.status,
      );
    }
    await discardResponseBody(res);
    return {
      backend: this.backend,
      key: validKey,
      sizeBytes: data.byteLength,
      sha256: sha256Hex(data),
    };
  }

  async read(key: string): Promise<Buffer> {
    const validKey = assertValidBlobKey(key, this.backend);
    const signed = signS3Request({
      config: this.config,
      method: 'GET',
      key: validKey,
    });
    const res = await this.fetchImpl(signed.url, {
      method: 'GET',
      headers: signed.headers,
    });
    if (res.status === 404) {
      await discardResponseBody(res);
      throw new BlobStorageError('blob_not_found', 'S3 blob not found', 404);
    }
    if (!res.ok) {
      await discardResponseBody(res);
      throw new BlobStorageError(
        's3_read_failed',
        `S3 GET failed (HTTP ${res.status})`,
        res.status,
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async exists(key: string): Promise<boolean> {
    const validKey = assertValidBlobKey(key, this.backend);
    const signed = signS3Request({
      config: this.config,
      method: 'HEAD',
      key: validKey,
    });
    const res = await this.fetchImpl(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
    });
    await discardResponseBody(res);
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new BlobStorageError('s3_head_failed', `S3 HEAD failed (HTTP ${res.status})`, res.status);
    }
    return true;
  }

  async delete(key: string): Promise<void> {
    const validKey = assertValidBlobKey(key, this.backend);
    const signed = signS3Request({
      config: this.config,
      method: 'DELETE',
      key: validKey,
    });
    const res = await this.fetchImpl(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
    });
    await discardResponseBody(res);
    if (res.status === 404) return;
    if (!res.ok) {
      throw new BlobStorageError(
        's3_delete_failed',
        `S3 DELETE failed (HTTP ${res.status})`,
        res.status,
      );
    }
  }
}

export class PluggableBlobStorageService implements BlobStorageService {
  readonly defaultBackend: BlobStorageBackend;
  private readonly drivers = new Map<BlobStorageBackend, BlobStorageDriver>();

  constructor(defaultBackend: BlobStorageConfiguredBackend, drivers: BlobStorageDriver[]) {
    for (const driver of drivers) {
      this.drivers.set(driver.backend, driver);
    }
    const normalizedDefault = normalizeBlobBackend(defaultBackend) ?? 'local';
    if (!this.drivers.has(normalizedDefault)) {
      throw new BlobStorageError(
        'blob_backend_not_configured',
        `Default blob storage backend "${normalizedDefault}" is not configured`,
      );
    }
    this.defaultBackend = normalizedDefault;
  }

  private resolveDriver(backend?: BlobStorageConfiguredBackend): BlobStorageDriver {
    const targetBackend = normalizeBlobBackend(backend) ?? this.defaultBackend;
    const driver = this.drivers.get(targetBackend);
    if (!driver) {
      throw new BlobStorageError(
        'blob_backend_not_configured',
        `Blob storage backend "${targetBackend}" is not configured`,
      );
    }
    return driver;
  }

  private resolveRef(ref: BlobRef | string): { driver: BlobStorageDriver; key: string } {
    if (typeof ref === 'string') {
      const driver = this.resolveDriver(undefined);
      return { driver, key: assertValidBlobKey(ref, driver.backend) };
    }
    const driver = this.resolveDriver(ref.backend);
    return { driver, key: assertValidBlobKey(ref.key, driver.backend) };
  }

  async write(input: BlobWriteInput): Promise<BlobWriteResult> {
    const driver = this.resolveDriver(input.backend);
    const validKey = assertValidBlobKey(input.key, driver.backend);
    return driver.write(validKey, toBuffer(input.bytes), { contentType: input.contentType });
  }

  async read(ref: BlobRef | string): Promise<Buffer> {
    const { driver, key } = this.resolveRef(ref);
    return driver.read(key);
  }

  async exists(ref: BlobRef | string): Promise<boolean> {
    const { driver, key } = this.resolveRef(ref);
    return driver.exists(key);
  }

  async delete(ref: BlobRef | string): Promise<void> {
    const { driver, key } = this.resolveRef(ref);
    return driver.delete(key);
  }
}

export function resolveBlobStorageDir(
  configuredBlobDir?: string,
  configuredCloudDocsDir?: string,
  nodeEnv?: string,
): string {
  const trimmedBlob = configuredBlobDir?.trim();
  if (trimmedBlob) return path.resolve(trimmedBlob);
  const cloudDocsDir = resolveCloudDocsStorageDir(configuredCloudDocsDir, nodeEnv);
  return path.join(cloudDocsDir, '.blobs');
}

export function resolveS3ConfigFromEnv(env: Partial<EnvConfig>): S3CompatibleBlobConfig | null {
  const endpoint = env.S3_ENDPOINT?.trim();
  const bucket = env.S3_BUCKET?.trim();
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    const rawStyle = env.S3_ADDRESSING_STYLE?.trim().toLowerCase();
    const addressingStyle: S3AddressingStyle | undefined =
      rawStyle === 'virtual' || rawStyle === 'path' || rawStyle === 'custom_domain'
        ? rawStyle
        : undefined;
    const forcePathStyle = env.S3_FORCE_PATH_STYLE?.trim().toLowerCase() === 'true';
    return {
      endpoint,
      region: env.S3_REGION?.trim() || 'us-east-1',
      bucket,
      accessKeyId,
      secretAccessKey,
      forcePathStyle,
      addressingStyle,
    };
  }
  return null;
}

export function createBlobStorageService(options: CreateBlobStorageOptions = {}): BlobStorageService {
  const drivers: BlobStorageDriver[] = [];
  const localRoot = options.localRootDir ?? resolveBlobStorageDir(undefined, undefined, process.env.NODE_ENV);
  drivers.push(new LocalBlobStorageDriver(localRoot));
  if (options.s3) {
    drivers.push(new S3CompatibleBlobStorageDriver(options.s3));
  }
  if (options.extraDrivers) {
    for (const driver of Object.values(options.extraDrivers)) {
      drivers.push(driver);
    }
  }
  const defaultBackend = normalizeBlobBackend(options.defaultBackend) ?? 'local';
  return new PluggableBlobStorageService(defaultBackend, drivers);
}

export function createBlobStorageFromEnv(env: Partial<EnvConfig>): BlobStorageService {
  const defaultBackend = normalizeBlobBackend(env.BLOB_STORAGE_BACKEND) ?? 'local';
  const localRootDir = resolveBlobStorageDir(
    env.IMCODES_BLOB_DIR,
    env.IMCODES_CLOUD_DOCS_DIR,
    env.NODE_ENV,
  );
  const s3 = resolveS3ConfigFromEnv(env);
  return createBlobStorageService({
    defaultBackend,
    localRootDir,
    s3,
  });
}
