import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BlobStorageError,
  buildS3TargetUrl,
  createBlobStorageFromEnv,
  LocalBlobStorageDriver,
  resolveBlobStorageDir,
  S3CompatibleBlobStorageDriver,
  signS3Request,
  type S3CompatibleBlobConfig,
} from '../src/storage/blob-storage.js';
import { decryptSecret, encryptSecret } from '../src/security/crypto.js';
import { buildEnterpriseHostDeps } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('blob-storage (CE-10, P0 #1-#4 contract & security boundaries)', () => {
  it('P0 #1: places default local blobs inside IMCODES_CLOUD_DOCS_DIR volume subtree while preserving IMCODES_BLOB_DIR override', async () => {
    const cloudDocsMount = makeTempDir('docker-cloud-docs-vol-');
    // Matches docker-compose.yml: IMCODES_CLOUD_DOCS_DIR is mounted; IMCODES_BLOB_DIR is unset
    const defaultProdDir = resolveBlobStorageDir(undefined, '/var/lib/imcodes/cloud-docs', 'production');
    expect(defaultProdDir).toBe('/var/lib/imcodes/cloud-docs/.blobs');

    const svc = createBlobStorageFromEnv({
      IMCODES_CLOUD_DOCS_DIR: cloudDocsMount,
      NODE_ENV: 'production',
    });
    const written = await svc.write({ key: 'ee_att_ent1/req1_att1.png', bytes: Buffer.from('vol-persisted') });
    expect(written.backend).toBe('local');
    const expectedFile = path.join(cloudDocsMount, '.blobs', 'ee_att_ent1', 'req1_att1.png');
    expect(fs.existsSync(expectedFile)).toBe(true);
    expect(fs.readFileSync(expectedFile, 'utf8')).toBe('vol-persisted');

    // Explicit IMCODES_BLOB_DIR still overrides
    const overrideDir = makeTempDir('explicit-blob-dir-');
    const svcOverride = createBlobStorageFromEnv({
      IMCODES_CLOUD_DOCS_DIR: cloudDocsMount,
      IMCODES_BLOB_DIR: overrideDir,
    });
    await svcOverride.write({ key: 'ee_att_ent1/req2_att2.png', bytes: Buffer.from('override-bytes') });
    expect(fs.existsSync(path.join(overrideDir, 'ee_att_ent1', 'req2_att2.png'))).toBe(true);
    expect(fs.existsSync(path.join(cloudDocsMount, '.blobs', 'ee_att_ent1', 'req2_att2.png'))).toBe(false);
  });

  it('P0 #3: shared key validation rejects dot-segments and unsafe keys BEFORE touching local fs or S3 fetch', async () => {
    const dir = makeTempDir('blob-safe-key-');
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }));
    const deps = buildEnterpriseHostDeps({
      env: {
        IMCODES_BLOB_DIR: dir,
        BLOB_STORAGE_BACKEND: 'local',
      },
    });
    const localDriver = new LocalBlobStorageDriver(dir);
    const s3Driver = new S3CompatibleBlobStorageDriver({
      endpoint: 'https://s3.us-east-1.amazonaws.com',
      region: 'us-east-1',
      bucket: 'safe-bucket',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    const invalidKeys = [
      '',
      ' ',
      '.',
      '..',
      'sub/.',
      'sub/..',
      './file.png',
      '../file.png',
      'sub/../file.png',
      ' sub/file.png',
      'sub/file.png ',
      'sub//file.png',
      'sub/file?x=1',
      'sub\\file.png',
    ];

    for (const badKey of invalidKeys) {
      await expect(deps.blobStorage.write({ key: badKey, bytes: Buffer.from('x') })).rejects.toThrow(BlobStorageError);
      await expect(deps.blobStorage.read({ backend: 'local', key: badKey })).rejects.toThrow(BlobStorageError);
      await expect(localDriver.write(badKey, Buffer.from('x'))).rejects.toThrow(BlobStorageError);
      await expect(s3Driver.write(badKey, Buffer.from('x'))).rejects.toThrow(BlobStorageError);
      await expect(s3Driver.read(badKey)).rejects.toThrow(BlobStorageError);
      await expect(s3Driver.exists(badKey)).rejects.toThrow(BlobStorageError);
      await expect(s3Driver.delete(badKey)).rejects.toThrow(BlobStorageError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Valid multi-segment key allowed on S3, strictly 2-segment on local
    // Reject single-segment keys on local so rootDir/<seg> cannot occupy a directory name as a file!
    for (const singleSeg of ['ee_att_ent1', 'singlekey']) {
      await expect(deps.blobStorage.write({ key: singleSeg, bytes: Buffer.from('occupy') })).rejects.toThrow(BlobStorageError);
      await expect(deps.blobStorage.delete({ backend: 'local', key: singleSeg })).rejects.toThrow(BlobStorageError);
      await expect(localDriver.write(singleSeg, Buffer.from('occupy'))).rejects.toThrow(BlobStorageError);
      await expect(localDriver.delete(singleSeg)).rejects.toThrow(BlobStorageError);
    }
    // Standard 2-segment key under that exact first segment succeeds cleanly
    await expect(deps.blobStorage.write({ key: 'ee_att_ent1/req1_att1.png', bytes: Buffer.from('ok') })).resolves.toMatchObject({
      backend: 'local',
      key: 'ee_att_ent1/req1_att1.png',
    });

    await expect(localDriver.write('ee_att/ent1/req1/att1.png', Buffer.from('x'))).rejects.toThrow(BlobStorageError);
    await expect(s3Driver.write('ee_att/ent1/req1/att1.png', Buffer.from('x'))).resolves.toMatchObject({
      backend: 's3',
      key: 'ee_att/ent1/req1/att1.png',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('CE-10: signs canonical host equal to HTTP Host header across AWS S3, Cloudflare R2, Aliyun OSS (virtual-hosted + custom domains), and MinIO path-style', () => {
    const fixedDate = new Date('2026-05-01T12:00:00.000Z');
    const cases: Array<{
      name: string;
      config: S3CompatibleBlobConfig;
      expectedUrl: string;
      expectedHost: string;
      expectedScopeRegion: string;
    }> = [
      {
        name: 'AWS S3 virtual-hosted',
        config: {
          endpoint: 'https://s3.us-east-1.amazonaws.com',
          region: 'us-east-1',
          bucket: 'acme-blobs',
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'secret-aws',
        },
        expectedUrl: 'https://acme-blobs.s3.us-east-1.amazonaws.com/task_1/file-name.bin',
        expectedHost: 'acme-blobs.s3.us-east-1.amazonaws.com',
        expectedScopeRegion: 'us-east-1',
      },
      {
        name: 'Cloudflare R2 region=auto path-style',
        config: {
          endpoint: 'https://acct999.r2.cloudflarestorage.com',
          region: 'auto',
          bucket: 'r2-bucket',
          accessKeyId: 'R2ACCESS',
          secretAccessKey: 'secret-r2',
          forcePathStyle: true,
        },
        expectedUrl: 'https://acct999.r2.cloudflarestorage.com/r2-bucket/task_1/file-name.bin',
        expectedHost: 'acct999.r2.cloudflarestorage.com',
        expectedScopeRegion: 'auto',
      },
      {
        name: 'Aliyun OSS virtual-hosted',
        config: {
          endpoint: 'https://s3.oss-cn-hangzhou.aliyuncs.com',
          region: 'oss-cn-hangzhou',
          bucket: 'oss-bucket',
          accessKeyId: 'LTAIKEY',
          secretAccessKey: 'secret-oss',
        },
        expectedUrl: 'https://oss-bucket.s3.oss-cn-hangzhou.aliyuncs.com/task_1/file-name.bin',
        expectedHost: 'oss-bucket.s3.oss-cn-hangzhou.aliyuncs.com',
        expectedScopeRegion: 'oss-cn-hangzhou',
      },
      {
        name: 'Aliyun OSS custom domain virtual-hosted (already bucket-prefixed)',
        config: {
          endpoint: 'https://oss-bucket.files.example.com',
          region: 'oss-cn-shanghai',
          bucket: 'oss-bucket',
          accessKeyId: 'LTAIKEY2',
          secretAccessKey: 'secret-oss2',
        },
        expectedUrl: 'https://oss-bucket.files.example.com/task_1/file-name.bin',
        expectedHost: 'oss-bucket.files.example.com',
        expectedScopeRegion: 'oss-cn-shanghai',
      },
      {
        name: 'Aliyun OSS custom domain CNAME (custom_domain)',
        config: {
          endpoint: 'https://cdn.example.com',
          region: 'oss-cn-beijing',
          bucket: 'oss-bucket',
          accessKeyId: 'LTAIKEY3',
          secretAccessKey: 'secret-oss3',
          addressingStyle: 'custom_domain',
        },
        expectedUrl: 'https://cdn.example.com/task_1/file-name.bin',
        expectedHost: 'cdn.example.com',
        expectedScopeRegion: 'oss-cn-beijing',
      },
      {
        name: 'MinIO path-style with non-default port',
        config: {
          endpoint: 'http://127.0.0.1:9000',
          region: 'us-east-1',
          bucket: 'minio-bucket',
          accessKeyId: 'minioadmin',
          secretAccessKey: 'miniosecret',
          forcePathStyle: true,
        },
        expectedUrl: 'http://127.0.0.1:9000/minio-bucket/task_1/file-name.bin',
        expectedHost: '127.0.0.1:9000',
        expectedScopeRegion: 'us-east-1',
      },
    ];

    for (const tc of cases) {
      const validUrl = buildS3TargetUrl(tc.config, 'task_1/file-name.bin');
      const validSigned = signS3Request({
        config: tc.config,
        method: 'PUT',
        key: 'task_1/file-name.bin',
        body: Buffer.from('abc'),
        now: fixedDate,
      });
      expect(validUrl.toString()).toBe(tc.expectedUrl);
      expect(validSigned.canonicalHost).toBe(tc.expectedHost);
      expect(validSigned.headers.Host).toBe(tc.expectedHost);
      expect(validSigned.targetUrl.host).toBe(tc.expectedHost);
      expect(validSigned.canonicalRequest).toContain(`\nhost:${tc.expectedHost}\n`);
      expect(validSigned.headers.Authorization).toContain(`20260501/${tc.expectedScopeRegion}/s3/aws4_request`);
      expect(validSigned.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date');
    }
  });

  it('P0 #2: exposes deps.blobStorage.write({backend?,key,bytes}) with persisted backend "s3" and reads/cleans across two runtime default flips', async () => {
    const store = new Map<string, Buffer>();
    const receivedRequests: Array<{ method: string; url: string; host: string; auth: string }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const keyPath = req.url ?? '/';
        receivedRequests.push({
          method: req.method ?? 'GET',
          url: keyPath,
          host: String(req.headers.host ?? ''),
          auth: String(req.headers.authorization ?? ''),
        });
        if (req.method === 'PUT') {
          store.set(keyPath, body);
          res.writeHead(200).end();
          return;
        }
        if (req.method === 'HEAD') {
          res.writeHead(store.has(keyPath) ? 200 : 404).end();
          return;
        }
        if (req.method === 'GET') {
          const hit = store.get(keyPath);
          if (!hit) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200).end(hit);
          return;
        }
        if (req.method === 'DELETE') {
          store.delete(keyPath);
          res.writeHead(204).end();
          return;
        }
        res.writeHead(405).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const endpoint = `http://127.0.0.1:${addr.port}`;

    try {
      const localDir = makeTempDir('blob-switch-');
      const sharedS3Env = {
        IMCODES_BLOB_DIR: localDir,
        S3_ENDPOINT: endpoint,
        S3_REGION: 'auto',
        S3_BUCKET: 'hist-bucket',
        S3_ACCESS_KEY_ID: 'KEY1',
        S3_SECRET_ACCESS_KEY: 'SEC1',
        S3_FORCE_PATH_STYLE: 'true',
      };

      // Flip 1: defaultBackend = 'local'
      const depsLocal = buildEnterpriseHostDeps({
        env: { ...sharedS3Env, BLOB_STORAGE_BACKEND: 'local' },
      });
      expect(depsLocal.blobStorage.defaultBackend).toBe('local');
      const rowA = await depsLocal.blobStorage.write({ key: 'board_1/old.png', bytes: Buffer.from('legacy-local-bytes') });
      expect(rowA.backend).toBe('local');

      // Flip 2: defaultBackend = 's3' (via alias 's3_compatible' too -> normalizes to 's3')
      const depsS3 = buildEnterpriseHostDeps({
        env: { ...sharedS3Env, BLOB_STORAGE_BACKEND: 's3_compatible' },
      });
      expect(depsS3.blobStorage.defaultBackend).toBe('s3');
      const rowB = await depsS3.blobStorage.write({ key: 'board_1/new.png', bytes: Buffer.from('new-s3-bytes') });
      expect(rowB.backend).toBe('s3');

      // Read both using persisted { backend, key } when default is 's3'
      expect((await depsS3.blobStorage.read({ backend: rowA.backend, key: rowA.key })).toString('utf8')).toBe('legacy-local-bytes');
      expect((await depsS3.blobStorage.read({ backend: rowB.backend, key: rowB.key })).toString('utf8')).toBe('new-s3-bytes');

      // Flip 3: switch default BACK to 'local' — historical S3 row ('s3') MUST still read, exists & delete!
      const depsBackToLocal = buildEnterpriseHostDeps({
        env: { ...sharedS3Env, BLOB_STORAGE_BACKEND: 'local' },
      });
      expect(depsBackToLocal.blobStorage.defaultBackend).toBe('local');
      expect(await depsBackToLocal.blobStorage.exists({ backend: rowB.backend, key: rowB.key })).toBe(true);
      expect((await depsBackToLocal.blobStorage.read({ backend: rowB.backend, key: rowB.key })).toString('utf8')).toBe('new-s3-bytes');
      // New write goes to local again
      const rowC = await depsBackToLocal.blobStorage.write({ key: 'board_1/back.png', bytes: Buffer.from('back-local-bytes') });
      expect(rowC.backend).toBe('local');

      // Clean all rows via { backend, key }
      await depsBackToLocal.blobStorage.delete({ backend: rowA.backend, key: rowA.key });
      await depsBackToLocal.blobStorage.delete({ backend: rowB.backend, key: rowB.key });
      await depsBackToLocal.blobStorage.delete({ backend: rowC.backend, key: rowC.key });
      expect(await depsBackToLocal.blobStorage.exists({ backend: rowA.backend, key: rowA.key })).toBe(false);
      expect(await depsBackToLocal.blobStorage.exists({ backend: rowB.backend, key: rowB.key })).toBe(false);
      expect(await depsBackToLocal.blobStorage.exists({ backend: rowC.backend, key: rowC.key })).toBe(false);

      expect(receivedRequests.some((r) => r.method === 'PUT' && r.url === '/hist-bucket/board_1/new.png')).toBe(true);
      expect(receivedRequests.every((r) => r.host === `127.0.0.1:${addr.port}` && r.auth.startsWith('AWS4-HMAC-SHA256'))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('P0 #4: omits upstream S3 response body and echoed credentials from BlobStorageError across PUT/GET/HEAD/DELETE', async () => {
    const leakedSecretBody = '<Error><Code>SignatureDoesNotMatch</Code><AWSAccessKeyId>AKIA_SECRET_ECHO_999</AWSAccessKeyId><Signature>sig_secret_abc</Signature></Error>';
    const fetchMock = vi.fn(async () => new Response(leakedSecretBody, {
      status: 403,
      headers: { 'Content-Type': 'application/xml' },
    }));

    const driver = new S3CompatibleBlobStorageDriver({
      endpoint: 'https://s3.us-east-1.amazonaws.com',
      region: 'us-east-1',
      bucket: 'priv-bucket',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SEC',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const ops: Array<Promise<unknown>> = [
      driver.write('team_1/obj.png', Buffer.from('abc')),
      driver.read('team_1/obj.png'),
      driver.exists('team_1/obj.png'),
      driver.delete('team_1/obj.png'),
    ];

    for (const op of ops) {
      let caught: unknown = null;
      try {
        await op;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BlobStorageError);
      const err = caught as BlobStorageError;
      expect(err.status).toBe(403);
      expect(err.message).not.toContain('AKIA_SECRET_ECHO_999');
      expect(err.message).not.toContain('sig_secret_abc');
      expect(err.message).not.toContain('SignatureDoesNotMatch');
      expect(JSON.stringify({ name: err.name, code: err.code, message: err.message, status: err.status })).not.toContain('AKIA_SECRET_ECHO_999');
    }
  });

  it('encryptSecret / decryptSecret round-trips with optional AAD and rejects wrong key or tampered AAD', () => {
    const key = 'test-master-secret-key-32bytes!!';
    const ct = encryptSecret('my-s3-secret-token', key, 'storage:s3');
    expect(ct).not.toContain('my-s3-secret-token');
    expect(decryptSecret(ct, key, 'storage:s3')).toBe('my-s3-secret-token');
    expect(() => decryptSecret(ct, key, 'storage:other')).toThrow('secret_decryption_failed');
    expect(() => decryptSecret(ct, 'wrong-key', 'storage:s3')).toThrow('secret_decryption_failed');
    expect(() => encryptSecret('x', '')).toThrow('BOT_ENCRYPTION_KEY is required');
  });
});
