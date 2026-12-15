import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error ESM script module
import { generateControlledNodeReleaseManifest } from '../../scripts/generate-controlled-node-manifest.mjs';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_ARTIFACT_HEADERS,
  CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
} from '../../shared/controlled-node-artifacts.js';
import { REMOTE_DESKTOP_PROTOCOL_VERSION } from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME,
  REMOTE_DESKTOP_MACOS_TEAM_ID,
} from '../../shared/remote-desktop-worker.js';
import { appleDesignatedRequirement } from '../../shared/macos-code-requirement.js';
import { WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN } from '../../shared/remote-desktop-qualification.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { createDownloadsRoutes } from '../src/routes/downloads.js';
import { createEnrollRoutes } from '../src/routes/enroll.js';
import { sha256Hex } from '../src/security/crypto.js';
import { createArtifactCatalog } from '../src/services/controlled-node-artifact-catalog.js';
import {
  DEFAULT_CONTROLLED_NODE_ARTIFACT_R2_BASE_URL,
  invalidateReleaseArtifactsManifestCache,
  invalidateR2ReleaseManifestCache,
  parsePcAppYamlManifestFilename,
  resolveArtifactChannel,
  resolveControlledNodeExternalArtifact,
  resolveR2ObjectUrl,
  setR2ManifestFetchForTests,
} from '../src/services/controlled-node-artifact-distribution.js';

const tempDirs: string[] = [];
const prevExeDir = process.env.IMCODES_NODE_EXE_DIR;
const prevR2Base = process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL;
const prevR2Prefix = process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX;
const prevUseR2 = process.env.USE_R2_ARTIFACT;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function writeDesktopAndRdFixtures(dir: string, version: string) {
  const installersDir = join(dir, 'installers');
  mkdirSync(installersDir, { recursive: true });

  const pkgBytes = Buffer.from(`pkg-${version}`);
  const pkgIntelBytes = Buffer.from(`pkg-intel-${version}`);
  const exeBytes = Buffer.from(`exe-${version}`);
  const debBytes = Buffer.from(`deb-${version}`);
  const shBytes = Buffer.from(`sh-${version}`);

  const pkgRel = `installers/imcodes-desktop-${version}-darwin-arm64.pkg`;
  const pkgIntelRel = `installers/imcodes-desktop-${version}-darwin-x64.pkg`;
  const exeRel = `installers/imcodes-desktop-${version}-win32-x64.exe`;
  const debRel = `installers/imcodes-desktop-${version}-linux-amd64.deb`;
  const shRel = `installers/imcodes-desktop-${version}-linux-x64.sh`;

  writeFileSync(join(dir, pkgRel), pkgBytes);
  writeFileSync(join(dir, pkgIntelRel), pkgIntelBytes);
  writeFileSync(join(dir, exeRel), exeBytes);
  writeFileSync(join(dir, debRel), debBytes);
  writeFileSync(join(dir, shRel), shBytes);

  const gitSha = 'a'.repeat(40);
  writeFileSync(join(dir, 'desktop-release-darwin-arm64.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    releaseVersion: version,
    gitSha,
    targets: {
      'darwin-arm64': {
        components: {},
        installers: [{
          kind: 'pkg',
          fileName: `imcodes-desktop-${version}-darwin-arm64.pkg`,
          relativePath: pkgRel,
          sha256: sha256(pkgBytes),
          sizeBytes: pkgBytes.length,
        }],
      },
    },
  }));
  writeFileSync(join(dir, 'desktop-release-darwin-x64.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    releaseVersion: version,
    gitSha,
    targets: {
      'darwin-x64': {
        components: {},
        installers: [{
          kind: 'pkg',
          fileName: `imcodes-desktop-${version}-darwin-x64.pkg`,
          relativePath: pkgIntelRel,
          sha256: sha256(pkgIntelBytes),
          sizeBytes: pkgIntelBytes.length,
        }],
      },
    },
  }));
  writeFileSync(join(dir, 'desktop-release-win32-x64.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    releaseVersion: version,
    gitSha,
    targets: {
      'win32-x64': {
        components: {},
        installers: [{
          kind: 'exe',
          fileName: `imcodes-desktop-${version}-win32-x64.exe`,
          relativePath: exeRel,
          sha256: sha256(exeBytes),
          sizeBytes: exeBytes.length,
        }],
      },
    },
  }));
  writeFileSync(join(dir, 'desktop-release-linux-x64.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    releaseVersion: version,
    gitSha,
    targets: {
      'linux-x64': {
        components: {},
        installers: [
          {
            kind: 'deb',
            fileName: `imcodes-desktop-${version}-linux-amd64.deb`,
            relativePath: debRel,
            sha256: sha256(debBytes),
            sizeBytes: debBytes.length,
          },
          {
            kind: 'sh',
            fileName: `imcodes-desktop-${version}-linux-x64.sh`,
            relativePath: shRel,
            sha256: sha256(shBytes),
            sizeBytes: shBytes.length,
          },
        ],
      },
    },
  }));

  // Linux remote-desktop worker
  const linuxRdDir = join(dir, 'remote-desktop-worker', 'linux-x64');
  mkdirSync(linuxRdDir, { recursive: true });
  const linuxRdBytes = Buffer.from(`linux-worker-${version}`);
  writeFileSync(join(linuxRdDir, 'imcodes-linux-remote-desktop-worker'), linuxRdBytes);
  writeFileSync(join(linuxRdDir, 'imcodes-linux-remote-desktop-worker.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    build: { source: gitSha, version },
    artifact: {
      fileName: 'imcodes-linux-remote-desktop-worker',
      os: 'linux',
      arch: 'x64',
      size: linuxRdBytes.length,
      sha256: sha256(linuxRdBytes),
    },
  }));

  // macOS remote-desktop component sets (arm64 + x64)
  for (const arch of ['arm64', 'x64'] as const) {
    const macDir = join(dir, 'remote-desktop-worker', `darwin-${arch}`);
    mkdirSync(macDir, { recursive: true });
    const compSpecs = [
      ['worker', 'imcodes-remote-desktop-worker', 'codes.im.remote-desktop.worker'],
      ['launchAgent', 'imcodes-remote-desktop-launch-agent', 'codes.im.remote-desktop.launch-agent'],
      ['disclosure', 'imcodes-remote-desktop-disclosure', 'codes.im.remote-desktop.disclosure'],
      ['virtualDisplayHelper', 'imcodes-virtual-display-helper', 'codes.im.remote-desktop.virtual-display'],
    ] as const;
    const components: Record<string, unknown> = {};
    const bundles: Record<string, unknown> = {};
    for (const [kind, fileName, bundleIdentifier] of compSpecs) {
      const payload = Buffer.from(`mac-${arch}-${kind}-${version}`);
      writeFileSync(join(macDir, fileName), payload);
      components[kind] = {
        fileName,
        size: payload.length,
        sha256: sha256(payload),
        notarization: {
          status: 'accepted',
          submissionId: '11111111-1111-4111-8111-111111111111',
          ticketSha256: 'c'.repeat(64),
          stapled: false,
          stapleValidated: false,
          unstapledReason: 'artifact_format_cannot_carry_a_ticket',
        },
      };
      bundles[kind] = {
        bundleIdentifier,
        designatedRequirement: appleDesignatedRequirement(bundleIdentifier, REMOTE_DESKTOP_MACOS_TEAM_ID),
        hardenedRuntime: true,
      };
    }
    writeFileSync(join(macDir, REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME), JSON.stringify({
      manifestVersion: 4,
      artifactKind: 'macos-component-set',
      workerVersion: version,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      ipcVersion: 1,
      os: 'darwin',
      arch,
      components,
      libwebrtcRevision: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.libwebrtcRevision,
      minimumOsVersion: '13.0',
      codeSignature: {
        teamId: REMOTE_DESKTOP_MACOS_TEAM_ID,
        bundles,
      },
      toolchain: { xcode: '16.0', macosSdk: '15.0', clang: '16.0' },
    }));
  }

  const stageDir = join(dir, '_staged');
  const generated = generateControlledNodeReleaseManifest({ artifactsDir: dir, version, stageDir });
  return { pkgBytes, exeBytes, debBytes, shBytes, linuxRdBytes, manifest: generated.manifest };
}

afterEach(() => {
  setR2ManifestFetchForTests(null);
  invalidateR2ReleaseManifestCache();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    invalidateReleaseArtifactsManifestCache(d);
    rmSync(d, { recursive: true, force: true });
  }
  if (prevExeDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
  else process.env.IMCODES_NODE_EXE_DIR = prevExeDir;
  if (prevR2Base === undefined) delete process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL;
  else process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = prevR2Base;
  if (prevR2Prefix === undefined) delete process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX;
  else process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX = prevR2Prefix;
  if (prevUseR2 === undefined) delete process.env.USE_R2_ARTIFACT;
  else process.env.USE_R2_ARTIFACT = prevUseR2;
});

describe('two-channel R2 distribution, /api/downloads/latest, and Linux/macOS RD redirects', () => {
  it('resolves master vs dev R2 channels cleanly from artifact version', () => {
    expect(resolveArtifactChannel('2026.11.7088')).toBe('master');
    expect(resolveArtifactChannel('2026.11.7088-dev.6988')).toBe('dev');
    expect(resolveArtifactChannel(undefined)).toBe('master');
  });

  it('routes /api/downloads/latest/:target across all 6 targets with channel inference, R2 presigning, GitHub/local fallbacks, and LANDING_HOST pass-through', async () => {
    const dir = makeTempDir('imcodes-downloads-');
    const landingDir = makeTempDir('imcodes-landing-dist-');
    writeFileSync(join(landingDir, 'index.html'), '<html><body>landing</body></html>');

    const devVersion = '2026.11.7088-dev.6988';
    const { pkgBytes, manifest } = writeDesktopAndRdFixtures(dir, devVersion);
    setR2ManifestFetchForTests(async () => new Response(JSON.stringify(manifest), { status: 200 }));

    const makeAppWithEnv = (extraEnv: Partial<Env>) => {
      const app = new Hono<{ Bindings: Env }>();
      app.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
          CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'releases',
          ...extraEnv,
        };
        await next();
      });
      app.route('/api/downloads', createDownloadsRoutes(() => dir));
      return app;
    };

    const devApp = makeAppWithEnv({});
    const expectedMap: Array<[string, string]> = [
      ['android-with-fcm', 'https://cdn.imcodes.example/releases/dev/android/imcodes-with-fcm-latest.apk'],
      ['android-without-fcm', 'https://cdn.imcodes.example/releases/dev/android/imcodes-without-fcm-latest.apk'],
      ['desktop-mac', `https://cdn.imcodes.example/releases/dev/imcodes-desktop-${devVersion}-darwin-arm64.pkg?v=${manifest.artifacts['desktop-installer-pkg:mac:arm64'].sha256.slice(0, 16)}`],
      ['desktop-mac-intel', `https://cdn.imcodes.example/releases/dev/imcodes-desktop-${devVersion}-darwin-x64.pkg?v=${manifest.artifacts['desktop-installer-pkg:mac:x64'].sha256.slice(0, 16)}`],
      ['desktop-win', `https://cdn.imcodes.example/releases/dev/imcodes-desktop-${devVersion}-win32-x64.exe?v=${manifest.artifacts['desktop-installer-exe:win:x64'].sha256.slice(0, 16)}`],
      ['desktop-linux-deb', `https://cdn.imcodes.example/releases/dev/imcodes-desktop-${devVersion}-linux-amd64.deb?v=${manifest.artifacts['desktop-installer-deb:linux:x64'].sha256.slice(0, 16)}`],
      ['desktop-linux-sh', `https://cdn.imcodes.example/releases/dev/imcodes-desktop-${devVersion}-linux-x64.sh?v=${manifest.artifacts['desktop-installer-sh:linux:x64'].sha256.slice(0, 16)}`],
    ];
    for (const [target, expectedUrl] of expectedMap) {
      const res = await devApp.request(`/api/downloads/latest/${target}`);
      expect(res.status, target).toBe(302);
      expect(res.headers.get('location'), target).toBe(expectedUrl);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }

    // Explicit ?channel=master switches Android APK URL to master/, and redirects cross-channel desktop to GitHub Releases.
    const androidMasterRes = await devApp.request('/api/downloads/latest/android-with-fcm?channel=master');
    expect(androidMasterRes.status).toBe(302);
    expect(androidMasterRes.headers.get('location')).toBe(
      'https://cdn.imcodes.example/releases/master/android/imcodes-with-fcm-latest.apk',
    );
    const desktopCrossRes = await devApp.request('/api/downloads/latest/desktop-mac?channel=master');
    expect(desktopCrossRes.status).toBe(302);
    expect(desktopCrossRes.headers.get('location')).toBe('https://github.com/im4codes/imcodes/releases/latest');

    // Invalid channel & unknown target fail closed.
    const badChannel = await devApp.request('/api/downloads/latest/android-with-fcm?channel=nightly');
    expect(badChannel.status).toBe(400);
    const badTarget = await devApp.request('/api/downloads/latest/../../etc/passwd');
    expect(badTarget.status).toBe(404);
    const unknownTarget = await devApp.request('/api/downloads/latest/unknown-target');
    expect(unknownTarget.status).toBe(404);

    // Presigned R2 mode when public base URL is absent.
    const accountId = 'a'.repeat(32);
    const presignApp = makeAppWithEnv({
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: undefined,
      CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'cdn',
      USE_R2_ARTIFACT: 'true',
      R2_ACCOUNT_ID: accountId,
      R2_BUCKET: 'imcodes-artifacts',
      R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      R2_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    });
    const presignedAndroid = await presignApp.request('/api/downloads/latest/android-without-fcm');
    expect(presignedAndroid.status).toBe(302);
    const presignedUrl = presignedAndroid.headers.get('location')!;
    expect(presignedUrl).toContain(`https://${accountId}.r2.cloudflarestorage.com/imcodes-artifacts/cdn/dev/android/imcodes-without-fcm-latest.apk`);
    expect(presignedUrl).toContain('X-Amz-Signature=');

    // Without R2 or GitHub: Android redirects to GitHub Releases; desktop falls back to verified local file stream.
    const fallbackApp = makeAppWithEnv({
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: undefined,
      USE_R2_ARTIFACT: 'false',
    });
    const androidFallback = await fallbackApp.request('/api/downloads/latest/android-with-fcm');
    expect(androidFallback.status).toBe(302);
    expect(androidFallback.headers.get('location')).toBe('https://github.com/im4codes/imcodes/releases');

    const desktopLocal = await fallbackApp.request('/api/downloads/latest/desktop-mac');
    expect(desktopLocal.status).toBe(200);
    expect(Buffer.from(await desktopLocal.arrayBuffer())).toEqual(pkgBytes);

    // LANDING_HOST through real buildApp lets /api/downloads/latest/* bypass landing HTML fallback without auth/CSRF.
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = 'https://cdn.imcodes.example';
    process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX = 'releases';
    const fullApp = buildApp({
      DB: { queryOne: async () => null, execute: async () => ({ changes: 1 }) } as never,
      JWT_SIGNING_KEY: 'test-signing-key-32-bytes-minimum',
      BOT_ENCRYPTION_KEY: '0'.repeat(32),
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'test',
      LANDING_HOST: 'im.codes',
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
      CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'releases',
    } as never);
    const landingDownloadRes = await fullApp.request('http://im.codes/api/downloads/latest/android-with-fcm', {
      headers: { Host: 'im.codes' },
    });
    expect(landingDownloadRes.status).toBe(302);
    expect(landingDownloadRes.headers.get('location')).toBe(
      'https://cdn.imcodes.example/releases/dev/android/imcodes-with-fcm-latest.apk',
    );
  });

  it('redirects Linux remote-desktop worker and macOS component-set self-upgrades via R2 with exact sha256 parity', async () => {
    const dir = makeTempDir('imcodes-rd-r2-');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    const version = '2026.11.7088';
    const { linuxRdBytes, manifest } = writeDesktopAndRdFixtures(dir, version);
    setR2ManifestFetchForTests(async () => new Response(JSON.stringify(manifest), { status: 200 }));

    const linuxToken = 'linux-token';
    const macToken = 'mac-token';
    const servers = new Map<string, Record<string, unknown>>([
      ['srv-linux', { id: 'srv-linux', token_hash: sha256Hex(linuxToken), node_role: NODE_ROLE.CONTROLLED, revoked_at: null, os: 'linux', arch: 'x64', abi_profile: 'modern', owner_status: USER_STATUS.ACTIVE }],
      ['srv-mac', { id: 'srv-mac', token_hash: sha256Hex(macToken), node_role: NODE_ROLE.CONTROLLED, revoked_at: null, os: 'mac', arch: 'x64', abi_profile: 'modern', owner_status: USER_STATUS.ACTIVE }],
    ]);

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {
        DB: {
          queryOne: async (_sql: string, params: unknown[]) => servers.get(String(params[0] ?? '')) ?? null,
          execute: async () => ({ changes: 1 }),
        },
        JWT_SIGNING_KEY: 'test-signing-key-32-bytes-minimum',
        BOT_ENCRYPTION_KEY: '0'.repeat(32),
        SERVER_URL: 'https://app.im.codes',
        ALLOWED_ORIGINS: '',
        TRUSTED_PROXIES: '',
        BIND_HOST: '127.0.0.1',
        PORT: '3000',
        NODE_ENV: 'test',
        CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
        CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'artifacts',
      };
      await next();
    });
    app.route('/api/enroll', createEnrollRoutes({ artifactCatalog: createArtifactCatalog() }));

    // Linux remote-desktop worker + manifest -> R2 master/ channel
    const linuxWorkerRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=srv-linux&os=linux&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER}`,
      {
        headers: {
          Authorization: `Bearer ${linuxToken}`,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: String(REMOTE_DESKTOP_PROTOCOL_VERSION),
          [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
        },
      },
    );
    expect(linuxWorkerRes.status).toBe(302);
    const linuxRdSha = sha256(linuxRdBytes);
    expect(linuxWorkerRes.headers.get('location')).toBe(
      `https://cdn.imcodes.example/artifacts/master/imcodes-linux-remote-desktop-worker-linux-x64?v=${linuxRdSha.slice(0, 16)}`,
    );
    expect(linuxWorkerRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(linuxRdSha);

    // macOS component set (arm64 + x64) -> R2 master/ channel + byte/sha256 parity with streamed set
    for (const arch of ['arm64', 'x64'] as const) {
      const macR2Res = await app.request(
        `/api/enroll/v2/node-artifact?serverId=srv-mac&os=mac&arch=${arch}&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET}`,
        {
          headers: {
            Authorization: `Bearer ${macToken}`,
            [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: String(REMOTE_DESKTOP_PROTOCOL_VERSION),
            [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
          },
        },
      );
      expect(macR2Res.status, arch).toBe(302);
      const macSetSha = manifest.artifacts[`remote-desktop-macos-component-set:mac:${arch}`].sha256;
      expect(macR2Res.headers.get('location')).toBe(
        `https://cdn.imcodes.example/artifacts/master/imcodes-remote-desktop-darwin-${arch}.set?v=${macSetSha.slice(0, 16)}`,
      );
      expect(macR2Res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(macSetSha);

      // Without opt-in header: streamed bytes match staged archive bytes byte-for-byte
      const macStreamRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=srv-mac&os=mac&arch=${arch}&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET}`,
        {
          headers: {
            Authorization: `Bearer ${macToken}`,
            [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: String(REMOTE_DESKTOP_PROTOCOL_VERSION),
          },
        },
      );
      expect(macStreamRes.status, arch).toBe(200);
      const streamed = Buffer.from(await macStreamRes.arrayBuffer());
      const staged = readFileSync(join(dir, '_staged', `imcodes-remote-desktop-darwin-${arch}.set`));
      expect(streamed.equals(staged)).toBe(true);
    }
  });

  it('defaults R2 distribution to https://dl.im.codes with empty env while respecting opt-out, custom overrides, fail-closed invalid URLs, and presign mode', async () => {
    expect(DEFAULT_CONTROLLED_NODE_ARTIFACT_R2_BASE_URL).toBe('https://dl.im.codes');

    // Empty env enables https://dl.im.codes out of the box for both channels.
    expect(resolveR2ObjectUrl({}, 'master/imcodes-node-linux')).toBe(
      'https://dl.im.codes/master/imcodes-node-linux',
    );
    expect(resolveR2ObjectUrl({ CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'pkg' }, 'dev/android/app.apk')).toBe(
      'https://dl.im.codes/pkg/dev/android/app.apk',
    );

    // USE_R2_ARTIFACT=false disables R2 completely even if a custom URL is present.
    expect(resolveR2ObjectUrl({ USE_R2_ARTIFACT: 'false' }, 'master/imcodes-node-linux')).toBeNull();
    expect(resolveR2ObjectUrl({
      USE_R2_ARTIFACT: 'false',
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
    }, 'master/imcodes-node-linux')).toBeNull();

    // Invalid explicit base URLs and empty string (without presign opt-in) fail closed instead of falling back to dl.im.codes.
    for (const bad of ['http://dl.im.codes', 'https://user:pass@dl.im.codes', 'not-a-url', '']) {
      expect(resolveR2ObjectUrl({ CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: bad }, 'master/imcodes-node-linux'), bad).toBeNull();
    }

    // Explicit valid URL overrides default.
    expect(resolveR2ObjectUrl({
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://custom.cdn.example/',
    }, 'master/imcodes-node-linux')).toBe('https://custom.cdn.example/master/imcodes-node-linux');

    // Private presigned bucket remains supported when USE_R2_ARTIFACT=true with credentials and empty/undefined base URL.
    const accountId = 'b'.repeat(32);
    for (const base of [undefined, '']) {
      const presigned = resolveR2ObjectUrl({
        CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: base,
        USE_R2_ARTIFACT: 'true',
        R2_ACCOUNT_ID: accountId,
        R2_BUCKET: 'private-artifacts',
        R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
        R2_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      }, 'dev/imcodes-node-linux');
      expect(presigned).toContain(`https://${accountId}.r2.cloudflarestorage.com/private-artifacts/dev/imcodes-node-linux`);
      expect(presigned).toContain('X-Amz-Signature=');
    }

    // Real routes & resolveControlledNodeExternalArtifact use https://dl.im.codes with empty env.
    for (const version of ['2026.11.7088', '2026.11.7088-dev.6988']) {
      const dir = makeTempDir('imcodes-dl-default-');
      const channel = resolveArtifactChannel(version);
      const { linuxRdBytes, manifest } = writeDesktopAndRdFixtures(dir, version);
      setR2ManifestFetchForTests(async () => new Response(JSON.stringify(manifest), { status: 200 }));

      const entry = manifest.artifacts['remote-desktop-worker:linux:x64'];
      const external = await resolveControlledNodeExternalArtifact(dir, {}, {
        asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
        os: 'linux',
        arch: 'x64',
        sha256: sha256(linuxRdBytes),
        sizeBytes: linuxRdBytes.length,
        version,
      });
      expect(external).toEqual({
        tier: 'r2',
        url: `https://dl.im.codes/${channel}/imcodes-linux-remote-desktop-worker-linux-x64?v=${entry.sha256.slice(0, 16)}`,
        entry,
      });
      // Presigned R2 URLs with SigV4 query signatures must NEVER be mutated with &v= / ?v=.
      const presignedExternal = await resolveControlledNodeExternalArtifact(dir, {
        CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: undefined,
        USE_R2_ARTIFACT: 'true',
        R2_ACCOUNT_ID: accountId,
        R2_BUCKET: 'private-artifacts',
        R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
        R2_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      }, {
        asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
        os: 'linux',
        arch: 'x64',
        sha256: sha256(linuxRdBytes),
        sizeBytes: linuxRdBytes.length,
        version,
      });
      expect(presignedExternal?.tier).toBe('r2');
      expect(presignedExternal?.url).toContain('X-Amz-Signature=');
      expect(presignedExternal?.url).not.toContain('&v=');
      expect(presignedExternal?.url).not.toContain('?v=');

      expect(await resolveControlledNodeExternalArtifact(dir, { USE_R2_ARTIFACT: 'false' }, {
        asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
        os: 'linux',
        arch: 'x64',
        sha256: sha256(linuxRdBytes),
        sizeBytes: linuxRdBytes.length,
        version,
      })).toBeNull();

      const app = new Hono<{ Bindings: Env }>();
      app.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {};
        await next();
      });
      app.route('/api/downloads', createDownloadsRoutes(() => dir));

      const androidRes = await app.request('/api/downloads/latest/android-with-fcm');
      expect(androidRes.status).toBe(302);
      expect(androidRes.headers.get('location')).toBe(
        `https://dl.im.codes/${channel}/android/imcodes-with-fcm-latest.apk`,
      );

      const desktopRes = await app.request('/api/downloads/latest/desktop-mac');
      expect(desktopRes.status).toBe(302);
      expect(desktopRes.headers.get('location')).toBe(
        `https://dl.im.codes/${channel}/imcodes-desktop-${version}-darwin-arm64.pkg?v=${manifest.artifacts['desktop-installer-pkg:mac:arm64'].sha256.slice(0, 16)}`,
      );
    }
  });

  it('matches only the R2 release version, coalesces concurrent checks, and caches errors and successful versions', async () => {
    const dir = makeTempDir('imcodes-r2-drift-');
    const serverVersion = '2026.11.7114-dev.7008';
    const { pkgBytes, linuxRdBytes, manifest: serverManifest } = writeDesktopAndRdFixtures(dir, serverVersion);
    const rdEntry = serverManifest.artifacts['remote-desktop-worker:linux:x64'];

    // 1. Live R2 manifest drifted to newer CI build dev.7012 -> skips R2 and falls back to Tier 2 GitHub when configured, or Tier 3 null/stream otherwise.
    const driftedManifest = {
      ...serverManifest,
      version: '2026.11.7119-dev.7012',
      artifacts: {
        ...serverManifest.artifacts,
        'remote-desktop-worker:linux:x64': {
          ...rdEntry,
          sha256: 'e'.repeat(64),
          sizeBytes: rdEntry.sizeBytes + 512,
          version: '2026.11.7119-dev.7012',
        },
        'desktop-installer-pkg:mac:arm64': {
          ...serverManifest.artifacts['desktop-installer-pkg:mac:arm64'],
          assetFilename: 'imcodes-desktop-2026.11.7119-dev.7012-darwin-arm64.pkg',
          sha256: 'd'.repeat(64),
          sizeBytes: pkgBytes.length + 128,
          version: '2026.11.7119-dev.7012',
        },
      },
    };
    const r2FetchSpy = vi.fn(async () => new Response(JSON.stringify(driftedManifest), { status: 200 }));
    setR2ManifestFetchForTests(r2FetchSpy as unknown as typeof fetch);

    const tier2Fallback = await resolveControlledNodeExternalArtifact(dir, {
      CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: 'im4codes/imcodes',
      CONTROLLED_NODE_ARTIFACT_GITHUB_TAG: `controlled-node-v${serverVersion}`,
    }, {
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
      os: 'linux',
      arch: 'x64',
      sha256: sha256(linuxRdBytes),
      sizeBytes: linuxRdBytes.length,
      version: serverVersion,
    });
    expect(tier2Fallback).toEqual({
      tier: 'github',
      url: `https://github.com/im4codes/imcodes/releases/download/controlled-node-v${serverVersion}/${rdEntry.assetFilename}`,
      entry: rdEntry,
    });

    // Without GitHub configured, Tier 3 (null) is used and /api/downloads/latest streams verified local installer instead of redirecting to deleted R2 installer!
    const tier3Fallback = await resolveControlledNodeExternalArtifact(dir, {}, {
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
      os: 'linux',
      arch: 'x64',
      sha256: sha256(linuxRdBytes),
      sizeBytes: linuxRdBytes.length,
      version: serverVersion,
    });
    expect(tier3Fallback).toBeNull();

    const dlApp = new Hono<{ Bindings: Env }>();
    dlApp.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {};
      await next();
    });
    dlApp.route('/api/downloads', createDownloadsRoutes(() => dir));
    const desktopLocalFallback = await dlApp.request('/api/downloads/latest/desktop-mac');
    expect(desktopLocalFallback.status).toBe(200);
    expect(Buffer.from(await desktopLocalFallback.arrayBuffer())).toEqual(pkgBytes);

    // Cached across repeated lookups -> only 1 live R2 manifest fetch so far!
    expect(r2FetchSpy).toHaveBeenCalledTimes(1);

    // 2. Concurrent upgrades coalesce into a single R2 manifest request and TTL hit cache stops after 1 fetch.
    invalidateR2ReleaseManifestCache();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T10:00:00Z'));
    let signal: AbortSignal | null | undefined;
    let releaseManifestFetch!: (res: Response) => void;
    const concurrentFetch = vi.fn<typeof fetch>(async (_url, init) => {
      signal = init?.signal;
      return await new Promise<Response>((resolve) => {
        releaseManifestFetch = resolve;
      });
    });
    setR2ManifestFetchForTests(concurrentFetch);

    const pending30 = Promise.all(
      Array.from({ length: 30 }, () => resolveControlledNodeExternalArtifact(dir, {}, {
        asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
        os: 'linux',
        arch: 'x64',
        sha256: sha256(linuxRdBytes),
        sizeBytes: linuxRdBytes.length,
        version: serverVersion,
      })),
    );
    await vi.waitFor(() => {
      expect(concurrentFetch).toHaveBeenCalledTimes(1);
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(signal?.aborted).toBe(false);
    releaseManifestFetch(Response.json({ version: serverVersion }));
    const results30 = await pending30;
    expect(concurrentFetch).toHaveBeenCalledExactlyOnceWith(
      `${DEFAULT_CONTROLLED_NODE_ARTIFACT_R2_BASE_URL}/dev/release-artifacts-manifest.json`,
      expect.objectContaining({ method: 'GET' }),
    );
    for (const r of results30) {
      expect(r?.tier).toBe('r2');
    }

    // Within 60s hit TTL: still 1 fetch; after 60s expiry: re-fetches!
    vi.setSystemTime(new Date('2026-11-24T10:00:59Z'));
    expect((await resolveControlledNodeExternalArtifact(dir, {}, {
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
      os: 'linux',
      arch: 'x64',
      sha256: sha256(linuxRdBytes),
      sizeBytes: linuxRdBytes.length,
      version: serverVersion,
    }))?.tier).toBe('r2');
    expect(concurrentFetch).toHaveBeenCalledTimes(1);

    // Stale per-asset rows are ignored. The destination and identity come from the shipped manifest.
    setR2ManifestFetchForTests(async () => Response.json({ ...driftedManifest, version: serverVersion }));
    expect(await resolveControlledNodeExternalArtifact(dir, {}, rdEntry)).toEqual({
      tier: 'r2',
      url: `${DEFAULT_CONTROLLED_NODE_ARTIFACT_R2_BASE_URL}/dev/${rdEntry.assetFilename}?v=${rdEntry.sha256.slice(0, 16)}`,
      entry: rdEntry,
    });

    setR2ManifestFetchForTests(async () => Response.json({ ...serverManifest, version: undefined }));
    expect(await resolveControlledNodeExternalArtifact(dir, {}, rdEntry)).toBeNull();

    // 3. Unreachable/404 R2 fails open to Tier 3 without hanging, caches negative for 15s, and USE_R2_ARTIFACT=false skips R2 fetch entirely.
    const notFoundFetch = vi.fn<typeof fetch>(async () => new Response('not found', { status: 404 }));
    setR2ManifestFetchForTests(notFoundFetch);
    const customEnv = {
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.example.com',
      R2_ACCOUNT_ID: 'b'.repeat(32),
      R2_BUCKET: 'release-fixture',
      R2_ACCESS_KEY_ID: 'fixture-access-id',
      R2_SECRET_ACCESS_KEY: 'fixture-secret',
    };
    expect(await resolveControlledNodeExternalArtifact(dir, customEnv, rdEntry)).toBeNull();
    expect(await resolveControlledNodeExternalArtifact(dir, customEnv, rdEntry)).toBeNull();
    expect(notFoundFetch).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example.com/dev/release-artifacts-manifest.json',
      expect.objectContaining({ method: 'GET' }),
    );

    const optOutFetch = vi.fn(async () => {
      throw new Error('should_not_fetch_when_r2_disabled');
    });
    setR2ManifestFetchForTests(optOutFetch as unknown as typeof fetch);
    expect(await resolveControlledNodeExternalArtifact(dir, { USE_R2_ARTIFACT: 'false' }, {
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
      os: 'linux',
      arch: 'x64',
      sha256: sha256(linuxRdBytes),
      sizeBytes: linuxRdBytes.length,
      version: serverVersion,
    })).toBeNull();
    expect(optOutFetch).not.toHaveBeenCalled();

    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    const timedFetch = vi.fn<typeof fetch>(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      started();
    }));
    setR2ManifestFetchForTests(timedFetch);
    const timed = resolveControlledNodeExternalArtifact(dir, {}, rdEntry);
    await requestStarted;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(timedFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await timed).toBeNull();
    expect(await resolveControlledNodeExternalArtifact(dir, {}, rdEntry)).toBeNull();
    expect(timedFetch).toHaveBeenCalledTimes(1);
  });

  it('supports ?resolve=json on /api/downloads/latest/:target for redirects, local streams, and 404s without altering default responses', async () => {
    const dir = makeTempDir('imcodes-downloads-resolve-json-');
    const version = '2026.11.7088';
    const { pkgBytes, manifest } = writeDesktopAndRdFixtures(dir, version);
    setR2ManifestFetchForTests(async () => new Response(JSON.stringify(manifest), { status: 200 }));

    const makeAppWithEnv = (extraEnv: Partial<Env>) => {
      const app = new Hono<{ Bindings: Env }>();
      app.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
          CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'releases',
          ...extraEnv,
        };
        await next();
      });
      app.route('/api/downloads', createDownloadsRoutes(() => dir));
      return app;
    };

    const expectedMacUrl = `https://cdn.imcodes.example/releases/master/imcodes-desktop-${version}-darwin-arm64.pkg?v=${manifest.artifacts['desktop-installer-pkg:mac:arm64'].sha256.slice(0, 16)}`;
    const r2App = makeAppWithEnv({});
    const macResolveRes = await r2App.request('/api/downloads/latest/desktop-mac?resolve=json');
    expect(macResolveRes.status).toBe(200);
    expect(macResolveRes.headers.get('location')).toBeNull();
    expect(await macResolveRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: expectedMacUrl,
    });

    const androidResolveRes = await r2App.request('/api/downloads/latest/android-with-fcm?resolve=json');
    expect(androidResolveRes.status).toBe(200);
    expect(await androidResolveRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://cdn.imcodes.example/releases/master/android/imcodes-with-fcm-latest.apk',
    });

    const crossChannelDefault = await r2App.request('/api/downloads/latest/desktop-win?channel=dev');
    expect(crossChannelDefault.status).toBe(302);
    const crossChannelResolveRes = await r2App.request('/api/downloads/latest/desktop-win?channel=dev&resolve=json');
    expect(crossChannelResolveRes.status).toBe(200);
    expect(await crossChannelResolveRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: crossChannelDefault.headers.get('location'),
    });

    // Default (no resolve=json) still returns 302
    const macDefaultRes = await r2App.request('/api/downloads/latest/desktop-mac');
    expect(macDefaultRes.status).toBe(302);
    expect(macDefaultRes.headers.get('location')).toBe(expectedMacUrl);

    // Local verified stream mode returns mode: 'stream', closes handle, and still streams normally on regular GET
    const localApp = makeAppWithEnv({ USE_R2_ARTIFACT: 'false' });
    const localResolveRes = await localApp.request('/api/downloads/latest/desktop-mac?resolve=json');
    expect(localResolveRes.status).toBe(200);
    expect(await localResolveRes.json()).toEqual({
      ok: true,
      mode: 'stream',
      url: null,
    });

    const localStreamRes = await localApp.request('/api/downloads/latest/desktop-mac');
    expect(localStreamRes.status).toBe(200);
    expect(localStreamRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await localStreamRes.arrayBuffer())).toEqual(pkgBytes);

    // Unknown target returns 404 even with resolve=json
    const missingRes = await localApp.request('/api/downloads/latest/unknown-target?resolve=json');
    expect(missingRes.status).toBe(404);
  });

  it('serves GET /api/downloads/android/manifest with channel selection, backward-compat versionCode, caching, and safe errors', async () => {
    const dir = makeTempDir('imcodes-downloads-android-manifest-');
    writeDesktopAndRdFixtures(dir, '2026.11.7099-dev.1');

    const withFcmHash = sha256('with-fcm-apk');
    const withoutFcmHash = sha256('without-fcm-apk');
    let fetchCount = 0;
    const fetchedUrls: string[] = [];
    setR2ManifestFetchForTests(async (input) => {
      fetchCount += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes('/dev/android/latest.json')) {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-dev-123',
          version: '1.2',
          versionCode: 5,
          branch: 'dev',
          updatedAt: '2026-12-03T10:00:00.000Z',
          files: {
            withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: withFcmHash, sizeBytes: 123456 },
            withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: withoutFcmHash, sizeBytes: 234567 },
          },
        }), { status: 200 });
      }
      if (url.includes('/master/android/latest.json')) {
        // Older CI manifest without versionCode must stay schemaVersion=1 compatible
        return new Response(JSON.stringify({
          schemaVersion: 1,
          tag: 'v1.1.0',
          version: '1.1',
          branch: 'master',
          updatedAt: '2026-12-01T10:00:00.000Z',
          files: {
            withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: withFcmHash, sizeBytes: 111111 },
            withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: withoutFcmHash, sizeBytes: 222222 },
          },
        }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const makeApp = (extraEnv: Partial<Env> = {}) => {
      const app = new Hono<{ Bindings: Env }>();
      app.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
          CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'releases',
          ...extraEnv,
        };
        await next();
      });
      app.route('/api/downloads', createDownloadsRoutes(() => dir));
      return app;
    };

    const app = makeApp();
    // Default channel comes from server version (-dev.1 -> dev)
    const devRes = await app.request('/api/downloads/android/manifest');
    expect(devRes.status).toBe(200);
    expect(devRes.headers.get('cache-control')).toBe('private, no-store');
    expect(devRes.headers.get('x-imcodes-release-channel')).toBe('dev');
    expect(await devRes.json()).toEqual({
      schemaVersion: 1,
      version: '1.2',
      versionCode: 5,
      tag: 'android-dev-123',
      updatedAt: '2026-12-03T10:00:00.000Z',
      variants: {
        withFcm: {
          sha256: withFcmHash,
          sizeBytes: 123456,
          downloadPath: '/api/downloads/latest/android-with-fcm',
        },
        withoutFcm: {
          sha256: withoutFcmHash,
          sizeBytes: 234567,
          downloadPath: '/api/downloads/latest/android-without-fcm',
        },
      },
    });

    // Cached repeat within 60s should not hit R2 again, while preserving explicit ?channel=dev downloadPath
    const devExplicitRes = await app.request('/api/downloads/android/manifest?channel=dev');
    expect(devExplicitRes.status).toBe(200);
    const devExplicitBody = await devExplicitRes.json();
    expect(devExplicitBody.variants.withFcm.downloadPath).toBe('/api/downloads/latest/android-with-fcm?channel=dev');
    expect(devExplicitBody.variants.withoutFcm.downloadPath).toBe('/api/downloads/latest/android-without-fcm?channel=dev');
    expect(fetchCount).toBe(1);

    // Explicit ?channel=master returns legacy manifest without versionCode
    const masterRes = await app.request('/api/downloads/android/manifest?channel=master');
    expect(masterRes.status).toBe(200);
    expect(await masterRes.json()).toEqual({
      schemaVersion: 1,
      version: '1.1',
      tag: 'v1.1.0',
      updatedAt: '2026-12-01T10:00:00.000Z',
      variants: {
        withFcm: {
          sha256: withFcmHash,
          sizeBytes: 111111,
          downloadPath: '/api/downloads/latest/android-with-fcm?channel=master',
        },
        withoutFcm: {
          sha256: withoutFcmHash,
          sizeBytes: 222222,
          downloadPath: '/api/downloads/latest/android-without-fcm?channel=master',
        },
      },
    });
    expect(fetchedUrls).toEqual([
      'https://cdn.imcodes.example/releases/dev/android/latest.json',
      'https://cdn.imcodes.example/releases/master/android/latest.json',
    ]);

    // Invalid channel rejected with 400
    const badRes = await app.request('/api/downloads/android/manifest?channel=nightly');
    expect(badRes.status).toBe(400);

    // R2 disabled -> safe 503 with channel, without fallbackManifestUrl
    const disabledApp = makeApp({ USE_R2_ARTIFACT: 'false' });
    const disabledRes = await disabledApp.request('/api/downloads/android/manifest');
    expect(disabledRes.status).toBe(503);
    expect(await disabledRes.json()).toEqual({ error: 'manifest_unavailable', channel: 'dev' });

    // Malformed upstream manifest -> safe 503 including channel + fallbackManifestUrl without leaking details
    setR2ManifestFetchForTests(async () => new Response('{invalid', { status: 200 }));
    const malformedRes = await app.request('/api/downloads/android/manifest?channel=master');
    expect(malformedRes.status).toBe(503);
    expect(await malformedRes.json()).toEqual({
      error: 'manifest_unavailable',
      channel: 'master',
      fallbackManifestUrl: 'https://cdn.imcodes.example/releases/master/android/latest.json',
    });

    // Upstream timeout with default dl.im.codes base URL -> 503 with channel + https://dl.im.codes fallbackManifestUrl
    const defaultR2App = new Hono<{ Bindings: Env }>();
    defaultR2App.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {};
      await next();
    });
    defaultR2App.route('/api/downloads', createDownloadsRoutes(() => dir));
    setR2ManifestFetchForTests(async () => {
      throw new Error('connect ETIMEDOUT');
    });
    const timeoutRes = await defaultR2App.request('/api/downloads/android/manifest');
    expect(timeoutRes.status).toBe(503);
    expect(await timeoutRes.json()).toEqual({
      error: 'manifest_unavailable',
      channel: 'dev',
      fallbackManifestUrl: 'https://dl.im.codes/dev/android/latest.json',
    });

    // Stale-while-error: expired cached ok manifest serves stale on network/timeout error, but 404 still returns 404
    vi.useFakeTimers();
    let mode: 'ok' | 'timeout' | 'not_found' = 'ok';
    setR2ManifestFetchForTests(async () => {
      if (mode === 'timeout') throw new Error('ETIMEDOUT');
      if (mode === 'not_found') return new Response('missing', { status: 404 });
      return new Response(JSON.stringify({
        schemaVersion: 1,
        tag: 'android-dev-stale',
        version: '1.3',
        versionCode: 6,
        updatedAt: '2026-12-03T10:00:00.000Z',
        files: {
          withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: withFcmHash, sizeBytes: 123456 },
          withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: withoutFcmHash, sizeBytes: 234567 },
        },
      }), { status: 200 });
    });
    expect((await defaultR2App.request('/api/downloads/android/manifest?channel=dev')).status).toBe(200);
    await vi.advanceTimersByTimeAsync(61_000);
    mode = 'timeout';
    const staleRes = await defaultR2App.request('/api/downloads/android/manifest?channel=dev');
    expect(staleRes.status).toBe(200);
    expect((await staleRes.json()).version).toBe('1.3');
    await vi.advanceTimersByTimeAsync(16_000);
    mode = 'not_found';
    const staleClearedOn404 = await defaultR2App.request('/api/downloads/android/manifest?channel=dev');
    expect(staleClearedOn404.status).toBe(404);
    expect(await staleClearedOn404.json()).toEqual({ error: 'not_found' });
    vi.useRealTimers();

    // Missing upstream manifest (404) -> 404
    setR2ManifestFetchForTests(async () => new Response('not found', { status: 404 }));
    const notFoundRes = await app.request('/api/downloads/android/manifest?channel=dev');
    expect(notFoundRes.status).toBe(404);
    expect(await notFoundRes.json()).toEqual({ error: 'not_found' });

    // Real buildApp exposes X-IMCodes-Release-Channel in CORS Access-Control-Expose-Headers for native Android WebView
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = 'https://cdn.imcodes.example';
    process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX = 'releases';
    const corsApp = buildApp({
      DB: { queryOne: async () => null, execute: async () => ({ changes: 1 }) } as never,
      JWT_SIGNING_KEY: 'test-signing-key-32-bytes-minimum',
      BOT_ENCRYPTION_KEY: '0'.repeat(32),
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'test',
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
      CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'releases',
    } as never);
    setR2ManifestFetchForTests(async () => new Response(JSON.stringify({
      schemaVersion: 1,
      tag: 'android-v1.9',
      version: '1.9',
      versionCode: 10,
      updatedAt: '2026-12-11T00:00:00.000Z',
      files: {
        withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: withFcmHash, sizeBytes: 123456 },
        withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: withoutFcmHash, sizeBytes: 234567 },
      },
    }), { status: 200 }));
    const corsRes = await corsApp.request('/api/downloads/android/manifest?channel=master', {
      headers: { Origin: 'https://localhost' },
    });
    expect(corsRes.status).toBe(200);
    expect(corsRes.headers.get('access-control-allow-origin')).toBe('https://localhost');
    expect(corsRes.headers.get('x-imcodes-release-channel')).toBe('master');
    expect((corsRes.headers.get('access-control-expose-headers') ?? '').toLowerCase()).toContain('x-imcodes-release-channel');
  });

  it('returns direct R2 manifest descriptors on ?resolve=json without 10s stalls when the server cannot reach dl.im.codes', async () => {
    const dir = makeTempDir('imcodes-downloads-r2-unreachable-');
    const devVersion = '2026.11.7114-dev.7008';
    const { manifest } = writeDesktopAndRdFixtures(dir, devVersion);
    // Simulate production Docker image where local desktop installers are excluded from disk.
    for (const rel of [
      manifest.artifacts['desktop-installer-pkg:mac:arm64'].relativePath,
      manifest.artifacts['desktop-installer-pkg:mac:x64'].relativePath,
      manifest.artifacts['desktop-installer-exe:win:x64'].relativePath,
      manifest.artifacts['desktop-installer-deb:linux:x64'].relativePath,
      manifest.artifacts['desktop-installer-sh:linux:x64'].relativePath,
    ]) {
      rmSync(join(dir, rel), { force: true });
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-11T10:00:00Z'));
    let started!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { started = resolve; });
    const stalledR2Fetch = vi.fn<typeof fetch>(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      started();
    }));
    setR2ManifestFetchForTests(stalledR2Fetch);

    const makeAppWithEnv = (extraEnv: Partial<Env> = {}) => {
      const app = new Hono<{ Bindings: Env }>();
      app.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          ...extraEnv,
        };
        await next();
      });
      app.route('/api/downloads', createDownloadsRoutes(() => dir));
      return app;
    };

    const app = makeAppWithEnv();
    const firstPending = app.request('/api/downloads/latest/desktop-mac?resolve=json');
    await fetchStarted;
    // Desktop route wait budget resolves at 1,000ms without waiting 10,000ms or cancelling the shared 10s R2 fetch.
    await vi.advanceTimersByTimeAsync(1_000);
    const firstRes = await firstPending;
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({
      ok: true,
      mode: 'manifest',
      url: null,
      manifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      artifactKey: 'desktop-installer-pkg:mac:arm64',
      channel: 'dev',
    });
    expect(stalledR2Fetch).toHaveBeenCalledTimes(1);

    // Advance remaining 9,000ms so the underlying 10s fetch aborts and writes the shared 15s negative cache.
    await vi.advanceTimersByTimeAsync(9_000);

    // Remaining 4 desktop targets hit cached error (0ms) and return their manifest keys cleanly.
    const expectedTargets: Array<[string, string]> = [
      ['desktop-mac-intel', 'desktop-installer-pkg:mac:x64'],
      ['desktop-win', 'desktop-installer-exe:win:x64'],
      ['desktop-linux-deb', 'desktop-installer-deb:linux:x64'],
      ['desktop-linux-sh', 'desktop-installer-sh:linux:x64'],
    ];
    for (const [target, artifactKey] of expectedTargets) {
      const res = await app.request(`/api/downloads/latest/${target}?resolve=json`);
      expect(res.status, target).toBe(200);
      expect(await res.json(), target).toEqual({
        ok: true,
        mode: 'manifest',
        url: null,
        manifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
        artifactKey,
        channel: 'dev',
      });
    }
    expect(stalledR2Fetch).toHaveBeenCalledTimes(1);

    // Plain browser navigation (no ?resolve=json) when local installer is excluded & R2 unreachable redirects instead of 404.
    const browserRes = await app.request('/api/downloads/latest/desktop-mac');
    expect(browserRes.status).toBe(302);
    expect(browserRes.headers.get('location')).toBe(
      `https://dl.im.codes/dev/imcodes-desktop-${devVersion}-darwin-arm64.pkg?v=${manifest.artifacts['desktop-installer-pkg:mac:arm64'].sha256.slice(0, 16)}`,
    );

    // Concurrent causality test: desktop caller arrives first (1s wait), enroll arrives concurrently,
    // and slow R2 responds at 2,000ms. Desktop still gets manifest at 1s WITHOUT aborting or poisoning cache,
    // enroll resolves to verified R2 at 2s, and subsequent desktop/enroll calls hit the shared ok cache.
    invalidateR2ReleaseManifestCache();
    let resolveSlowFetch!: (res: Response) => void;
    let slowStarted!: () => void;
    const slowFetchStarted = new Promise<void>((resolve) => { slowStarted = resolve; });
    const slowR2Fetch = vi.fn<typeof fetch>(async (_url, init) => {
      slowStarted();
      return await new Promise<Response>((resolve, reject) => {
        resolveSlowFetch = resolve;
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    setR2ManifestFetchForTests(slowR2Fetch);

    const rdEntry = manifest.artifacts['remote-desktop-worker:linux:x64'];
    const desktopFirst = app.request('/api/downloads/latest/desktop-mac?resolve=json');
    await slowFetchStarted;
    const enrollConcurrent = resolveControlledNodeExternalArtifact(dir, {}, rdEntry);

    await vi.advanceTimersByTimeAsync(1_000);
    const desktopTimedOutRes = await desktopFirst;
    expect(desktopTimedOutRes.status).toBe(200);
    expect(await desktopTimedOutRes.json()).toEqual({
      ok: true,
      mode: 'manifest',
      url: null,
      manifestUrl: 'https://dl.im.codes/dev/release-artifacts-manifest.json',
      artifactKey: 'desktop-installer-pkg:mac:arm64',
      channel: 'dev',
    });
    expect(slowR2Fetch).toHaveBeenCalledTimes(1);
    expect(slowR2Fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

    // Slow CDN completes at 2,000ms -> enroll succeeds with verified R2!
    await vi.advanceTimersByTimeAsync(1_000);
    resolveSlowFetch(new Response(JSON.stringify(manifest), { status: 200 }));
    expect(await enrollConcurrent).toEqual({
      tier: 'r2',
      url: `https://dl.im.codes/dev/${rdEntry.assetFilename}?v=${rdEntry.sha256.slice(0, 16)}`,
      entry: rdEntry,
    });

    // Subsequent desktop & enroll calls reuse the shared 60s ok cache (still only 1 fetch).
    const desktopCachedRes = await app.request('/api/downloads/latest/desktop-mac?resolve=json');
    expect(desktopCachedRes.status).toBe(200);
    expect(await desktopCachedRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: `https://dl.im.codes/dev/imcodes-desktop-${devVersion}-darwin-arm64.pkg?v=${manifest.artifacts['desktop-installer-pkg:mac:arm64'].sha256.slice(0, 16)}`,
    });
    expect(await resolveControlledNodeExternalArtifact(dir, {}, rdEntry)).toEqual({
      tier: 'r2',
      url: `https://dl.im.codes/dev/${rdEntry.assetFilename}?v=${rdEntry.sha256.slice(0, 16)}`,
      entry: rdEntry,
    });
    expect(slowR2Fetch).toHaveBeenCalledTimes(1);

    // Long-first, short-second concurrency: enroll arrives first on hung R2, desktop arrives at 200ms
    // and still returns manifest at 1,200ms without waiting 10s, while enroll waits full 10s.
    invalidateR2ReleaseManifestCache();
    let hungStarted!: () => void;
    const hungFetchStarted = new Promise<void>((resolve) => { hungStarted = resolve; });
    const hungFetch = vi.fn<typeof fetch>(async (_url, init) => {
      hungStarted();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    setR2ManifestFetchForTests(hungFetch);
    const enrollFirst = resolveControlledNodeExternalArtifact(dir, {}, rdEntry);
    await hungFetchStarted;
    await vi.advanceTimersByTimeAsync(200);
    const desktopSecond = app.request('/api/downloads/latest/desktop-win?resolve=json');
    let secondDone = false;
    void desktopSecond.then(() => { secondDone = true; });
    // loadReleaseArtifactsManifest runs real fs/promises I/O before arming fetchCachedR2Json's 1,000ms raceTimer.
    // setInterval is intentionally left unfaked (toFake omits it), so wait for the 2nd fake timer before advancing time.
    await new Promise<void>((resolve, reject) => {
      let ticks = 0;
      const poll = setInterval(() => {
        if (secondDone || vi.getTimerCount() >= 2) {
          clearInterval(poll);
          resolve();
          return;
        }
        ticks += 1;
        if (ticks >= 1_000) {
          clearInterval(poll);
          reject(new Error('timed out waiting for desktopSecond to arm its R2 race timer'));
        }
      }, 5);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(secondDone).toBe(true);
    const desktopSecondRes = await desktopSecond;
    expect(desktopSecondRes.status).toBe(200);
    expect((await desktopSecondRes.json()).mode).toBe('manifest');
    expect(hungFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(hungFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(await enrollFirst).toBeNull();
    expect(hungFetch).toHaveBeenCalledTimes(1);

    // Private presigned R2 mode must never emit a SigV4 presigned manifest URL as mode: 'manifest'.
    const presignApp = makeAppWithEnv({
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: undefined,
      USE_R2_ARTIFACT: 'true',
      R2_ACCOUNT_ID: 'c'.repeat(32),
      R2_BUCKET: 'private-bucket',
      R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      R2_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    });
    setR2ManifestFetchForTests(async () => {
      throw new Error('connect_timeout');
    });
    const presignRes = await presignApp.request('/api/downloads/latest/desktop-mac?resolve=json');
    expect(presignRes.status).toBe(404);
  });

  it('resolves pc-app-win and pc-app-mac via R2 YAML manifests with strict validation and channel isolation', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url === 'https://dl.im.codes/pc-app/latest.yml') {
        return new Response(
          [
            'version: 0.2.3',
            'files:',
            '  - url: IM.codes-Setup-0.2.3-x64.exe',
            'path: IM.codes-Setup-0.2.3-x64.exe',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://dl.im.codes/pc-app/latest-mac.yml') {
        return new Response(
          [
            'version: 0.2.3',
            'files:',
            "  - url: 'IM.codes-0.2.3-universal.dmg' # universal image",
            '  - url: "IM.codes-0.2.3-universal.zip"',
            'path: IM.codes-0.2.3-universal.zip',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://dl.im.codes/dev/pc-app/latest.yml') {
        return new Response(
          [
            'version: 0.2.3-dev.7',
            'path: IM.codes-Setup-0.2.3-dev.7-x64.exe',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://dl.im.codes/dev/pc-app/latest-mac.yml') {
        return new Response(
          [
            'version: 0.2.3-dev.7',
            'files:',
            '  - url: IM.codes-0.2.3-dev.7-universal.zip',
            'path: IM.codes-0.2.3-dev.7-universal.zip',
          ].join('\n'),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });
    setR2ManifestFetchForTests(fetchMock);

    const makeAppWithEnv = (extraEnv: Partial<Env> = {}) => {
      const app = new Hono<{ Bindings: Env }>();
      app.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          ...extraEnv,
        };
        await next();
      });
      app.route('/api/downloads', createDownloadsRoutes(() => undefined));
      return app;
    };

    const masterApp = makeAppWithEnv();

    // Master default resolves pc-app/latest*.yml (no master/ prefix)
    const winMaster302 = await masterApp.request('/api/downloads/latest/pc-app-win');
    expect(winMaster302.status).toBe(302);
    expect(winMaster302.headers.get('location')).toBe('https://dl.im.codes/pc-app/IM.codes-Setup-0.2.3-x64.exe');

    const macMasterJson = await masterApp.request('/api/downloads/latest/pc-app-mac?resolve=json');
    expect(macMasterJson.status).toBe(200);
    expect(await macMasterJson.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/pc-app/IM.codes-0.2.3-universal.dmg',
    });

    // Explicit ?channel=dev still fetches dev/pc-app/* even on a master server, and falls back to .zip if no .dmg exists
    const winDevJson = await masterApp.request('/api/downloads/latest/pc-app-win?channel=dev&resolve=json');
    expect(winDevJson.status).toBe(200);
    expect(await winDevJson.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/dev/pc-app/IM.codes-Setup-0.2.3-dev.7-x64.exe',
    });

    const macDev302 = await masterApp.request('/api/downloads/latest/pc-app-mac?channel=dev');
    expect(macDev302.status).toBe(302);
    expect(macDev302.headers.get('location')).toBe('https://dl.im.codes/dev/pc-app/IM.codes-0.2.3-dev.7-universal.zip');

    // Subsequent master hits are served from cache (only 4 total R2 manifest fetches)
    const winMasterCached = await masterApp.request('/api/downloads/latest/pc-app-win?resolve=json');
    expect(await winMasterCached.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/pc-app/IM.codes-Setup-0.2.3-x64.exe',
    });
    expect(requestedUrls).toEqual([
      'https://dl.im.codes/pc-app/latest.yml',
      'https://dl.im.codes/pc-app/latest-mac.yml',
      'https://dl.im.codes/dev/pc-app/latest.yml',
      'https://dl.im.codes/dev/pc-app/latest-mac.yml',
    ]);

    // USE_R2_ARTIFACT=false falls back to channel-appropriate GitHub Releases without calling R2
    const githubOnlyApp = makeAppWithEnv({ USE_R2_ARTIFACT: 'false' });
    const ghMaster = await githubOnlyApp.request('/api/downloads/latest/pc-app-mac?resolve=json');
    expect(ghMaster.status).toBe(200);
    expect(await ghMaster.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://github.com/im4codes/imcodes/releases/latest',
    });
    const ghDev = await githubOnlyApp.request('/api/downloads/latest/pc-app-win?channel=dev&resolve=json');
    expect(ghDev.status).toBe(200);
    expect(await ghDev.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://github.com/im4codes/imcodes/releases',
    });

    // Presigned private R2 mode presigns both the YAML manifest fetch and returned binary download URL
    invalidateR2ReleaseManifestCache();
    const presignRequested: string[] = [];
    setR2ManifestFetchForTests(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      presignRequested.push(url);
      return new Response('path: IM.codes-Setup-0.2.3-x64.exe\n', { status: 200 });
    });
    const presignApp = makeAppWithEnv({
      CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: undefined,
      USE_R2_ARTIFACT: 'true',
      R2_ACCOUNT_ID: 'c'.repeat(32),
      R2_BUCKET: 'private-bucket',
      R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      R2_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    });
    const presignRes = await presignApp.request('/api/downloads/latest/pc-app-win?resolve=json');
    expect(presignRes.status).toBe(200);
    const presignBody = await presignRes.json() as { ok: boolean; mode: string; url: string };
    expect(presignBody.ok).toBe(true);
    expect(presignBody.mode).toBe('redirect');
    expect(presignRequested[0]).toContain('/private-bucket/pc-app/latest.yml?');
    expect(presignRequested[0]).toContain('X-Amz-Signature=');
    expect(presignBody.url).toContain('/private-bucket/pc-app/IM.codes-Setup-0.2.3-x64.exe?');
    expect(presignBody.url).toContain('X-Amz-Signature=');

    // Malicious YAML manifest falls back cleanly to GitHub Releases
    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(async () => new Response('path: ../evil.exe\n', { status: 200 }));
    const rejectedRes = await masterApp.request('/api/downloads/latest/pc-app-win?resolve=json');
    expect(rejectedRes.status).toBe(200);
    expect(await rejectedRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://github.com/im4codes/imcodes/releases/latest',
    });

    // Quoted leading/trailing spaces must NOT be trimmed into a valid filename
    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(async () => new Response("path: ' IM.codes-Setup-0.1.47-x64.exe '\n", { status: 200 }));
    const quotedSpaceRes = await masterApp.request('/api/downloads/latest/pc-app-win?resolve=json');
    expect(quotedSpaceRes.status).toBe(200);
    expect(await quotedSpaceRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://github.com/im4codes/imcodes/releases/latest',
    });

    // Unindented YAML block sequence in files: resolves .dmg properly and validates unsafe items
    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(async () => new Response(
      [
        'files:',
        '- url: IM.codes-0.2.3-universal.dmg',
        '- url: IM.codes-0.2.3-universal.zip',
        'path: IM.codes-0.2.3-universal.zip',
      ].join('\n'),
      { status: 200 },
    ));
    const unindentedMacRes = await masterApp.request('/api/downloads/latest/pc-app-mac?resolve=json');
    expect(unindentedMacRes.status).toBe(200);
    expect(await unindentedMacRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/pc-app/IM.codes-0.2.3-universal.dmg',
    });

    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(async () => new Response(
      [
        'files:',
        '- url: ../evil.dmg',
        'path: IM.codes-0.2.3-universal.zip',
      ].join('\n'),
      { status: 200 },
    ));
    const unindentedUnsafeRes = await masterApp.request('/api/downloads/latest/pc-app-mac?resolve=json');
    expect(unindentedUnsafeRes.status).toBe(200);
    expect(await unindentedUnsafeRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://github.com/im4codes/imcodes/releases/latest',
    });

    // Inline YAML flow list in files: resolves .dmg properly and fails closed on unsafe/unrecognized shapes
    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(async () => new Response(
      'files: [{ url: IM.codes-0.2.4-universal.dmg }, { url: IM.codes-0.2.4-universal.zip }]\npath: IM.codes-0.2.4-universal.zip\n',
      { status: 200 },
    ));
    const inlineMacRes = await masterApp.request('/api/downloads/latest/pc-app-mac?resolve=json');
    expect(inlineMacRes.status).toBe(200);
    expect(await inlineMacRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/pc-app/IM.codes-0.2.4-universal.dmg',
    });

    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(async () => new Response(
      'files: [{ url: " IM.codes-0.2.4-universal.dmg" }]\npath: IM.codes-0.2.4-universal.zip\n',
      { status: 200 },
    ));
    const inlineUnsafeRes = await masterApp.request('/api/downloads/latest/pc-app-mac?resolve=json');
    expect(inlineUnsafeRes.status).toBe(200);
    expect(await inlineUnsafeRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://github.com/im4codes/imcodes/releases/latest',
    });
  });

  it('rejects unsafe, padded-space, unrecognized-shape, or mismatched filenames in pc-app YAML manifests', () => {
    expect(parsePcAppYamlManifestFilename('path: ../evil.exe', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: sub/IM.codes-Setup-1.0.0.exe', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: sub\\IM.codes-Setup-1.0.0.exe', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: https://evil.com/app.exe', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: IM.codes-Setup.exe?x=1', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: "IM.codes Setup.exe"', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename("path: ' IM.codes-Setup-0.1.47-x64.exe '", 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: "IM.codes-Setup-0.1.47-x64.exe "', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: IM.codes-Setup.exe.blockmap', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('files:\n  - url: ../evil.dmg\npath: IM.codes-1.0.0.zip', 'mac')).toBeNull();
    expect(parsePcAppYamlManifestFilename('files:\n- url: " IM.codes-1.0.0.dmg"\npath: IM.codes-1.0.0.zip', 'mac')).toBeNull();
    expect(parsePcAppYamlManifestFilename('files: ["IM.codes-1.0.0.dmg"]\npath: IM.codes-1.0.0.zip', 'mac')).toBeNull();
    expect(parsePcAppYamlManifestFilename('files: "IM.codes-1.0.0.dmg"\npath: IM.codes-1.0.0.zip', 'mac')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: IM.codes-Setup.exe\npath: ../evil.exe', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: IM.codes-1.0.0.exe', 'mac')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: IM.codes-1.0.0.dmg', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('path: IM.codes-1.0.0.pkg', 'win')).toBeNull();
    expect(parsePcAppYamlManifestFilename('', 'mac')).toBeNull();
  });

  it('prefers .pkg over .dmg and .zip for macOS PC App YAML manifests while keeping electron-updater .zip in files', async () => {
    expect(
      parsePcAppYamlManifestFilename(
        [
          'version: 0.1.50',
          'files:',
          '  - url: IM.codes-0.1.50-universal.zip',
          '  - url: IM.codes-0.1.50-universal.dmg',
          '  - url: IM.codes-0.1.50-universal.pkg',
          'path: IM.codes-0.1.50-universal.zip',
        ].join('\n'),
        'mac',
      ),
    ).toBe('IM.codes-0.1.50-universal.pkg');
    expect(parsePcAppYamlManifestFilename('path: IM.codes-0.1.50-universal.pkg', 'mac')).toBe(
      'IM.codes-0.1.50-universal.pkg',
    );

    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(async () => new Response(
      [
        'version: 0.2.5',
        'files:',
        '  - url: IM.codes-0.2.5-universal.zip',
        '  - url: IM.codes-0.2.5-universal.dmg',
        '  - url: IM.codes-0.2.5-universal.pkg',
        'path: IM.codes-0.2.5-universal.zip',
      ].join('\n'),
      { status: 200 },
    ));
    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {};
      await next();
    });
    app.route('/api/downloads', createDownloadsRoutes(() => undefined));
    const macRes = await app.request('/api/downloads/latest/pc-app-mac?resolve=json');
    expect(macRes.status).toBe(200);
    expect(await macRes.json()).toEqual({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/pc-app/IM.codes-0.2.5-universal.pkg',
    });
  });
});
