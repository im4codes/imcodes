import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import windowsTransitionRelease from '../../shared/windows-transition-release.json' with { type: 'json' };
// @ts-expect-error ESM script module
import { packageControlledNodeImageBundle } from '../../scripts/controlled-node-image-bundle.mjs';
// @ts-expect-error ESM script module
import {
  WINDOWS_TRANSITION_ARCHIVE_SUBDIR,
  WINDOWS_TRANSITION_R2_CACHE_CONTROL,
  archiveWindowsTransitionRemote,
  buildDeterministicWindowsTransitionBundle,
  extractWindowsTransitionFilesFromBundle,
  prepareWindowsTransitionDir,
  validateTransitionReleaseMetadata,
  verifyWindowsTransitionDir,
} from '../../scripts/windows-transition-archive.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'imcodes-win-archive-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildSyntheticUstarTarGz(entries: Array<{ relPath: string; bytes: Buffer; mode: number }>): Buffer {
  const makeHeader = (name: string, mode: number, size: number, typeflag: string) => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, 100, 'ascii');
    hdr.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
    hdr.write('0000000\0', 108, 8, 'ascii');
    hdr.write('0000000\0', 116, 8, 'ascii');
    hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    hdr.write('00000000000\0', 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr.write(typeflag, 156, 1, 'ascii');
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    hdr.write('root', 265, 32, 'ascii');
    hdr.write('root', 297, 32, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i]!;
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return hdr;
  };
  const dirs = new Set<string>();
  for (const e of entries) {
    const parts = e.relPath.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(`${parts.slice(0, i).join('/')}/`);
  }
  const chunks: Buffer[] = [];
  for (const d of [...dirs].sort()) chunks.push(makeHeader(d, 0o755, 0, '5'));
  for (const e of [...entries].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))) {
    chunks.push(makeHeader(e.relPath, e.mode, e.bytes.length, '0'));
    chunks.push(e.bytes);
    const rem = e.bytes.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  gz[9] = 3;
  return gz;
}

function buildSyntheticReleaseAndBundle(workDir: string) {
  const version = '2026.12.9584-dev.8136';
  const signer = '5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a';
  const srcDir = join(workDir, 'bundle-src');
  mkdirSync(join(srcDir, 'computer-use-helper', 'win32-x64'), { recursive: true });
  mkdirSync(join(srcDir, 'remote-desktop-worker', 'win32-x64'), { recursive: true });
  mkdirSync(join(srcDir, 'aidesk-local-ui', 'win32-x64'), { recursive: true });

  const nodeBytes = Buffer.from('win-node-exe-binary');
  const fileContents: Record<string, { bytes: Buffer; assetFilename?: string; mode: number }> = {
    'imcodes-node.exe': { bytes: nodeBytes, assetFilename: 'imcodes-node.exe', mode: 0o755 },
    'imcodes-node.exe.manifest.json': { bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, build: { version } })), mode: 0o644 },
    'imcodes-edge.exe': { bytes: Buffer.from('win-edge-exe-binary'), assetFilename: 'imcodes-edge.exe', mode: 0o755 },
    'imcodes-edge.exe.manifest.json': { bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, build: { version } })), mode: 0o644 },
    'computer-use-helper/win32-x64/open-computer-use.exe': {
      bytes: Buffer.from('win-helper-exe'),
      assetFilename: 'open-computer-use-win32-x64.exe',
      mode: 0o755,
    },
    'remote-desktop-worker/win32-x64/imcodes-remote-desktop-worker.exe': {
      bytes: Buffer.from('win-rd-worker-exe'),
      assetFilename: 'imcodes-remote-desktop-worker-win32-x64.exe',
      mode: 0o755,
    },
    'remote-desktop-worker/win32-x64/imcodes-remote-desktop-worker.exe.manifest.json': {
      bytes: Buffer.from(JSON.stringify({
        manifestVersion: 2,
        workerVersion: version,
        authenticodeSignerSha256: signer,
      })),
      assetFilename: 'imcodes-remote-desktop-worker-win32-x64.exe.manifest.json',
      mode: 0o644,
    },
    'remote-desktop-worker/win32-x64/imcodes-virtual-display.zip': {
      bytes: Buffer.from('PK\x03\x04vd'),
      assetFilename: 'imcodes-virtual-display-win32-x64.zip',
      mode: 0o644,
    },
    'aidesk-local-ui/win32-x64/aidesk-local-ui.exe': {
      bytes: Buffer.from('aidesk-ui-exe'),
      assetFilename: 'aidesk-local-ui-win32-x64.exe',
      mode: 0o755,
    },
    'aidesk-local-ui/win32-x64/aidesk-local-ui.manifest.json': {
      bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, version })),
      assetFilename: 'aidesk-local-ui-win32-x64.manifest.json',
      mode: 0o644,
    },
    'aidesk-local-ui/win32-x64/THIRD-PARTY-NOTICES.txt': {
      bytes: Buffer.from('notices'),
      assetFilename: 'aidesk-local-ui-win32-x64-THIRD-PARTY-NOTICES.txt',
      mode: 0o644,
    },
    'desktop-release-win32-x64.manifest.json': {
      bytes: Buffer.from(JSON.stringify({
        schemaVersion: 1,
        releaseVersion: version,
        targets: {
          'win32-x64': {
            components: {
              'imcodes-node': { sha256: sha256(nodeBytes), sizeBytes: nodeBytes.length },
            },
          },
        },
      })),
      assetFilename: 'desktop-release-win32-x64.manifest.json',
      mode: 0o644,
    },
    'desktop-release.manifest.json': {
      bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, releaseVersion: version })),
      assetFilename: 'desktop-release.manifest.json',
      mode: 0o644,
    },
    'release-artifacts-manifest.json': {
      bytes: Buffer.from(JSON.stringify({
        schemaVersion: 1,
        version,
        artifacts: {
          'node:win:x64': {
            asset: 'node',
            assetFilename: 'imcodes-node.exe',
            sha256: sha256(nodeBytes),
            sizeBytes: nodeBytes.length,
            version,
            authenticodeSignerSha256: signer,
          },
        },
      })),
      mode: 0o644,
    },
  };

  for (const [relPath, entry] of Object.entries(fileContents)) {
    writeFileSync(join(srcDir, ...relPath.split('/')), entry.bytes);
  }
  writeFileSync(join(srcDir, 'imcodes-node-macos'), Buffer.from('unrelated-macos-binary'));

  const fullBundlePath = join(workDir, 'controlled-node-image-bundle.tar.gz');
  execFileSync('tar', ['-czf', fullBundlePath, '-C', srcDir, '.']);
  const fullBundleBytes = readFileSync(fullBundlePath);

  const slimBundleBytes = buildSyntheticUstarTarGz(
    Object.entries(fileContents).map(([relPath, entry]) => ({
      relPath,
      bytes: entry.bytes,
      mode: entry.mode,
    })),
  );
  const slimBundlePath = join(workDir, `windows-transition-bundle-${version}.tar.gz`);
  writeFileSync(slimBundlePath, slimBundleBytes);

  const files: Record<string, { sha256: string; sizeBytes: number; assetFilename?: string }> = {};
  for (const [relPath, entry] of Object.entries(fileContents)) {
    files[relPath] = {
      sha256: sha256(entry.bytes),
      sizeBytes: entry.bytes.length,
      ...(entry.assetFilename ? { assetFilename: entry.assetFilename } : {}),
    };
  }

  const release = {
    schemaVersion: 1,
    version,
    minVersion: version,
    targetVersion: version,
    sourceCommit: '7412b6e43c380b4eb6890895ee728587d31eaef3',
    githubRepo: 'im4codes/imcodes',
    githubTag: `controlled-node-v${version}`,
    r2BaseUrl: 'https://dl.im.codes',
    r2Prefix: `windows-transition/controlled-node-v${version}`,
    r2Channel: 'dev',
    authenticodeSignerSha256: signer,
    bundleAssetName: `windows-transition-bundle-${version}.tar.gz`,
    bundleSha256: sha256(slimBundleBytes),
    bundleSizeBytes: slimBundleBytes.length,
    fullImageBundleFilename: 'controlled-node-image-bundle.tar.gz',
    fullImageBundleSha256: sha256(fullBundleBytes),
    fullImageBundleSizeBytes: fullBundleBytes.length,
    files,
  };

  return { srcDir, fullBundlePath, fullBundleBytes, slimBundlePath, slimBundleBytes, release };
}

function computeCompositeMultipartSha256(parts: Buffer[]): string {
  const partDigests = Buffer.concat(parts.map((part) => createHash('sha256').update(part).digest()));
  const root = createHash('sha256').update(partDigests).digest('base64');
  return `${root}-${parts.length}`;
}

function makeInMemoryR2AndGhMocks(release: ReturnType<typeof buildSyntheticReleaseAndBundle>['release']) {
  const r2Store = new Map<string, {
    body: Buffer;
    metadata: Record<string, string>;
    checksumSha256?: string;
    checksumType?: string;
  }>();
  const cpKeys: string[] = [];
  const r2ReadBackKeys: string[] = [];
  let useChecksumHeader = false;
  let defaultChecksumType: string | undefined = 'FULL_OBJECT';

  const runAws = async (args: string[]) => {
    if (args[0] === 's3api' && args[1] === 'head-object') {
      const key = args[args.indexOf('--key') + 1]!;
      const obj = r2Store.get(key);
      if (!obj) {
        const err = new Error(`An error occurred (404) when calling the HeadObject operation: Not Found`) as Error & { statusCode?: number };
        err.statusCode = 404;
        throw err;
      }
      const checksumType = obj.checksumType ?? defaultChecksumType;
      return {
        stdout: JSON.stringify({
          ContentLength: obj.body.length,
          Metadata: obj.metadata,
          ...(useChecksumHeader && obj.checksumSha256 ? { ChecksumSHA256: obj.checksumSha256 } : {}),
          ...(useChecksumHeader && checksumType ? { ChecksumType: checksumType } : {}),
        }),
        stderr: '',
      };
    }
    if (args[0] === 's3' && args[1] === 'cp') {
      const src = args[2]!;
      const dest = args[3]!;
      if (src.startsWith('s3://')) {
        const key = src.replace(/^s3:\/\/my-bucket\//u, '');
        r2ReadBackKeys.push(key);
        const obj = r2Store.get(key);
        if (!obj) {
          const err = new Error('fatal error: An error occurred (404) when calling the GetObject operation: Key does not exist') as Error & { statusCode?: number };
          err.statusCode = 404;
          throw err;
        }
        writeFileSync(dest, obj.body);
        return { stdout: '', stderr: '' };
      }
      expect(args).toContain(WINDOWS_TRANSITION_R2_CACHE_CONTROL);
      const metaVal = args[args.indexOf('--metadata') + 1]!;
      const metaSha = metaVal.replace(/^sha256=/u, '');
      const key = dest.replace(/^s3:\/\/my-bucket\//u, '');
      const body = readFileSync(src);
      cpKeys.push(key);
      const isCompositeMode = defaultChecksumType === 'COMPOSITE';
      const checksumSha256 = isCompositeMode
        ? computeCompositeMultipartSha256([body.subarray(0, Math.ceil(body.length / 2)), body.subarray(Math.ceil(body.length / 2))])
        : createHash('sha256').update(body).digest('base64');
      r2Store.set(key, {
        body,
        metadata: { sha256: metaSha },
        checksumSha256,
        checksumType: defaultChecksumType,
      });
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected aws args: ${args.join(' ')}`);
  };

  const ghAssets: Array<{ name: string; size: number; digest?: string; browser_download_url?: string; body?: Buffer }> = [];
  const ghCalls: string[][] = [];
  const runGh = async (args: string[]) => {
    ghCalls.push([...args]);
    if (args[0] === 'api' && args[1] === `repos/${release.githubRepo}/releases/tags/${release.githubTag}`) {
      return {
        stdout: JSON.stringify({
          assets: ghAssets.map(({ body: _b, ...rest }) => rest),
        }),
        stderr: '',
      };
    }
    if (args[0] === 'release' && args[1] === 'upload') {
      const file = args[3]!;
      const hasClobber = args.includes('--clobber');
      if (ghAssets.some((a) => a.name === release.bundleAssetName) && !hasClobber) {
        throw new Error('asset already exists (no --clobber)');
      }
      const bytes = readFileSync(file);
      ghAssets.length = 0;
      ghAssets.push({
        name: release.bundleAssetName,
        size: bytes.length,
        digest: `sha256:${sha256(bytes)}`,
        browser_download_url: `https://gh.example.test/${release.bundleAssetName}`,
        body: bytes,
      });
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };

  return {
    r2Store,
    cpKeys,
    r2ReadBackKeys,
    ghAssets,
    ghCalls,
    setUseChecksumHeader: (v: boolean) => { useChecksumHeader = v; },
    setDefaultChecksumType: (t: string | undefined) => { defaultChecksumType = t; },
    runAws,
    runGh,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('windows-transition-archive script and release pinning', () => {
  it('validates the pinned shared/windows-transition-release.json metadata contract', () => {
    const validated = validateTransitionReleaseMetadata(windowsTransitionRelease);
    expect(validated.version).toBe('2026.12.9584-dev.8136');
    expect(validated.minVersion).toBe('2026.12.9584-dev.8136');
    expect(validated.targetVersion).toBe('2026.12.9584-dev.8136');
    expect(validated.r2Prefix).toBe('windows-transition/controlled-node-v2026.12.9584-dev.8136');
    expect(validated.githubTag).toBe('controlled-node-v2026.12.9584-dev.8136');
    expect(validated.bundleAssetName).toBe('windows-transition-bundle-2026.12.9584-dev.8136.tar.gz');
    expect(validated.bundleSha256).toBe('cce0a42e418e7c8008b1083c1ff671ee44f83f0ceb45c24de8bfa4aa3b29e400');
    expect(validated.bundleSizeBytes).toBe(41826456);
    expect(validated.fullImageBundleSha256).toBe('947617d9bf45febed03fc282fea19d64d132a34e1396674de136b0c271e6b46a');
    for (const requiredFile of [
      'release-artifacts-manifest.json',
      'desktop-release.manifest.json',
      'desktop-release-win32-x64.manifest.json',
      'imcodes-node.exe',
      'imcodes-node.exe.manifest.json',
      'imcodes-edge.exe',
      'imcodes-edge.exe.manifest.json',
      'computer-use-helper/win32-x64/open-computer-use.exe',
      'remote-desktop-worker/win32-x64/imcodes-remote-desktop-worker.exe',
      'remote-desktop-worker/win32-x64/imcodes-remote-desktop-worker.exe.manifest.json',
      'remote-desktop-worker/win32-x64/imcodes-virtual-display.zip',
      'aidesk-local-ui/win32-x64/aidesk-local-ui.exe',
    ]) {
      expect(validated.files[requiredFile]).toBeDefined();
    }
  });

  it('prepares windows-transition via R2/GitHub/bootstrap fallback, repairs damaged transition dirs, and rejects unsafe targets before deletion', async () => {
    const workDir = makeTempDir();
    const { srcDir, fullBundleBytes, slimBundlePath, slimBundleBytes, release } = buildSyntheticReleaseAndBundle(workDir);
    const artifactsDir = join(workDir, 'controlled-node-artifacts');
    const transitionDir = join(artifactsDir, WINDOWS_TRANSITION_ARCHIVE_SUBDIR);

    // 1. Path safety checks BEFORE any deletion or download:
    // (a) Empty / whitespace CLI flags & function parameters are rejected without touching cwd.
    for (const flag of ['--out-dir', '--transition-dir', '--artifacts-dir']) {
      expect(() =>
        execFileSync('node', ['scripts/windows-transition-archive.mjs', 'prepare-dir', flag, '   '], {
          cwd: workDir,
          stdio: 'pipe',
        }),
      ).toThrow();
    }
    await expect(prepareWindowsTransitionDir({ transitionDir: '', release, retryDelayMs: 0 })).rejects.toThrow(/invalid_transition_dir/);
    await expect(prepareWindowsTransitionDir({ transitionDir: '   ', release, retryDelayMs: 0 })).rejects.toThrow(/invalid_transition_dir/);
    expect(() => extractWindowsTransitionFilesFromBundle({ bundlePath: slimBundlePath, transitionDir: undefined as unknown as string, release })).toThrow(/invalid_transition_dir/);

    // (b) Reject cwd, ancestor of cwd, tmpdir root, main artifactsDir, and non-empty sentinel dirs without deleting anything!
    const sentinelDir = join(workDir, 'sentinel-user-dir');
    mkdirSync(sentinelDir, { recursive: true });
    writeFileSync(join(sentinelDir, 'keep-me.txt'), 'important');
    await expect(prepareWindowsTransitionDir({ transitionDir: sentinelDir, bundlePath: slimBundlePath, release, retryDelayMs: 0 })).rejects.toThrow(/unsafe_transition_dir/);
    expect(readFileSync(join(sentinelDir, 'keep-me.txt'), 'utf8')).toBe('important');

    const mainArtifactsTarget = join(workDir, 'main-artifacts');
    mkdirSync(mainArtifactsTarget, { recursive: true });
    writeFileSync(join(mainArtifactsTarget, 'imcodes-node-linux'), 'linux-bin');
    await expect(prepareWindowsTransitionDir({ artifactsDir: mainArtifactsTarget, transitionDir: mainArtifactsTarget, bundlePath: slimBundlePath, release, retryDelayMs: 0 })).rejects.toThrow(/unsafe_transition_dir/);
    expect(readFileSync(join(mainArtifactsTarget, 'imcodes-node-linux'), 'utf8')).toBe('linux-bin');

    await expect(prepareWindowsTransitionDir({ transitionDir: process.cwd(), bundlePath: slimBundlePath, release, retryDelayMs: 0 })).rejects.toThrow(/unsafe_transition_dir/);
    await expect(prepareWindowsTransitionDir({ transitionDir: dirname(process.cwd()), bundlePath: slimBundlePath, release, retryDelayMs: 0 })).rejects.toThrow(/unsafe_transition_dir/);
    await expect(prepareWindowsTransitionDir({ transitionDir: tmpdir(), bundlePath: slimBundlePath, release, retryDelayMs: 0 })).rejects.toThrow(/unsafe_transition_dir/);

    // (c) Custom new directory is allowed and populates cleanly.
    const customNewDir = join(workDir, 'custom-new-transition');
    const customRes = await prepareWindowsTransitionDir({
      transitionDir: customNewDir,
      bundlePath: slimBundlePath,
      release,
      retryDelayMs: 0,
    });
    expect(customRes).toMatchObject({ skipped: false, prepared: true, transitionDir: customNewDir });
    expect(verifyWindowsTransitionDir({ transitionDir: customNewDir, release }).version).toBe(release.version);

    // 2. Download via permanent R2 (respecting optional r2RootPrefix), extract only Windows files, verify bits.
    const requestedUrls: string[] = [];
    const preparedFromR2 = await prepareWindowsTransitionDir({
      artifactsDir,
      r2RootPrefix: 'tenant-a',
      release,
      fetchImpl: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === `https://dl.im.codes/tenant-a/${release.r2Prefix}/${release.bundleAssetName}`) {
          return new Response(slimBundleBytes, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
      retryDelayMs: 0,
    });
    expect(preparedFromR2).toMatchObject({
      skipped: false,
      prepared: true,
      bundleKind: 'transition',
      transitionDir,
      version: release.version,
      fileCount: Object.keys(release.files).length,
    });
    expect(requestedUrls).toEqual([
      `https://dl.im.codes/tenant-a/${release.r2Prefix}/${release.bundleAssetName}`,
    ]);
    expect(existsSync(join(transitionDir, 'imcodes-node-macos'))).toBe(false);
    expect((statSync(join(transitionDir, 'imcodes-node.exe')).mode & 0o111) !== 0).toBe(true);
    expect((statSync(join(transitionDir, 'release-artifacts-manifest.json')).mode & 0o111) === 0).toBe(true);

    // Deterministic bundle builder reproduces exact pinned SHA-256 & byte size.
    const rebuiltPath = join(workDir, 'rebuilt.tar.gz');
    const rebuilt = buildDeterministicWindowsTransitionBundle({
      sourceDir: srcDir,
      outPath: rebuiltPath,
      release,
    });
    expect(rebuilt.sha256).toBe(release.bundleSha256);
    expect(rebuilt.sizeBytes).toBe(release.bundleSizeBytes);

    // 3. Idempotent second run skips network download completely.
    const secondRun = await prepareWindowsTransitionDir({
      artifactsDir,
      release,
      fetchImpl: async () => {
        throw new Error('should not fetch when already verified');
      },
      retryDelayMs: 0,
    });
    expect(secondRun).toMatchObject({ skipped: true, prepared: false, transitionDir });

    // 4. Tampered recognized transition dir is caught and repaired via GitHub Release asset when R2 404s.
    writeFileSync(join(transitionDir, 'imcodes-edge.exe'), Buffer.from('tampered'));
    expect(() => verifyWindowsTransitionDir({ transitionDir, release })).toThrow(/transition_file_size_mismatch|transition_file_sha256_mismatch/);

    const repairedFromGh = await prepareWindowsTransitionDir({
      artifactsDir,
      release,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === `https://github.com/${release.githubRepo}/releases/download/${release.githubTag}/${release.bundleAssetName}`) {
          return new Response(slimBundleBytes, { status: 200 });
        }
        return new Response('missing', { status: 404 });
      },
      retryDelayMs: 0,
    });
    expect(repairedFromGh).toMatchObject({ prepared: true, bundleKind: 'transition' });

    // 5. Bootstrap fallback from full controlled-node-image-bundle.tar.gz (only when matching fullImageBundleSha256).
    rmSync(transitionDir, { recursive: true, force: true });
    const repairedFromBootstrap = await prepareWindowsTransitionDir({
      artifactsDir,
      release,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/dev/meta/controlled-node-image-bundle.tar.gz')) {
          return new Response(fullBundleBytes, { status: 200 });
        }
        return new Response('missing', { status: 404 });
      },
      retryDelayMs: 0,
    });
    expect(repairedFromBootstrap).toMatchObject({ prepared: true, bundleKind: 'full' });
    expect(existsSync(join(transitionDir, 'imcodes-node-macos'))).toBe(false);

    // 6. Rejects symlink inside tarball (even if digest matches synthetic tampered release).
    const symlinkSrc = join(workDir, 'symlink-src');
    mkdirSync(symlinkSrc, { recursive: true });
    symlinkSync('/etc/passwd', join(symlinkSrc, 'evil-link'));
    const symlinkTar = join(workDir, 'evil.tar.gz');
    execFileSync('tar', ['-czf', symlinkTar, '-C', symlinkSrc, '.']);
    const symlinkTarBytes = readFileSync(symlinkTar);
    expect(() => extractWindowsTransitionFilesFromBundle({
      bundlePath: symlinkTar,
      transitionDir,
      release: {
        ...release,
        bundleSha256: sha256(symlinkTarBytes),
        bundleSizeBytes: symlinkTarBytes.length,
      },
    })).toThrow(/unsafe_tar_entry_type/);

    // 7. Rejects tampered explicit bundle digest fail-closed.
    const badBundle = join(workDir, 'bad-bundle.tar.gz');
    writeFileSync(badBundle, Buffer.from('not-the-bundle'));
    await expect(prepareWindowsTransitionDir({
      transitionDir: join(workDir, 'fresh-dir'),
      bundlePath: badBundle,
      release,
      retryDelayMs: 0,
    })).rejects.toThrow(/explicit_bundle_invalid/);

    // 8. controlled-node-image-bundle.mjs excludes windows-transition/ when packaging main artifacts dir.
    writeFileSync(join(artifactsDir, 'imcodes-node-linux'), Buffer.from('linux-main'));
    const slimTar = join(workDir, 'slim.tar.gz');
    packageControlledNodeImageBundle({ artifactsDir, outFile: slimTar });
    const listing = execFileSync('tar', ['-tzf', slimTar], { encoding: 'utf8' });
    expect(listing).toContain('imcodes-node-linux');
    expect(listing).not.toContain('windows-transition');
  });

  it('archives idempotently to R2 and GitHub Release, avoids --clobber on missing assets, and never misreads transient read failures or spoofed R2 metadata', async () => {
    const workDir = makeTempDir();
    const { fullBundlePath, slimBundleBytes, release } = buildSyntheticReleaseAndBundle(workDir);

    // Missing both credentials skips cleanly.
    expect(await archiveWindowsTransitionRemote({ env: {}, release })).toEqual({
      skipped: true,
      reason: 'missing_r2_and_github_credentials',
      r2: { skipped: true, reason: 'missing_r2_credentials' },
      github: { skipped: true, reason: 'missing_gh_token' },
    });

    const mocks = makeInMemoryR2AndGhMocks(release);
    const env = {
      GH_TOKEN: 'ghs_test',
      R2_ACCOUNT_ID: 'acc-1',
      R2_BUCKET: 'my-bucket',
      R2_ACCESS_KEY_ID: 'ak',
      R2_SECRET_ACCESS_KEY: 'sk',
      R2_PREFIX: 'tenant-a',
    };

    // 1. Initial upload: missing GH asset uses `gh release upload` WITHOUT `--clobber`; manifest uploaded LAST to R2.
    const first = await archiveWindowsTransitionRemote({
      env,
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runAws: mocks.runAws,
      runGh: mocks.runGh,
      retryDelayMs: 0,
    });
    expect(first).toMatchObject({
      archived: true,
      version: release.version,
      r2: { archived: true, r2Prefix: `tenant-a/${release.r2Prefix}` },
      github: { archived: true, tag: release.githubTag, assetName: release.bundleAssetName },
    });
    expect(mocks.cpKeys[0]).toBe(`tenant-a/${release.r2Prefix}/${release.bundleAssetName}`);
    expect(mocks.cpKeys[mocks.cpKeys.length - 1]).toBe(`tenant-a/${release.r2Prefix}/${release.r2Channel}/release-artifacts-manifest.json`);
    const firstUploadArgs = mocks.ghCalls.find((c) => c[0] === 'release' && c[1] === 'upload')!;
    expect(firstUploadArgs).not.toContain('--clobber');

    // 2. Subsequent idempotent run with FULL_OBJECT ChecksumSHA256 performs ZERO uploads AND ZERO body read-backs.
    mocks.setUseChecksumHeader(true);
    mocks.setDefaultChecksumType('FULL_OBJECT');
    mocks.r2ReadBackKeys.length = 0;
    const beforeCpCount = mocks.cpKeys.length;
    const beforeUploadCalls = mocks.ghCalls.filter((c) => c[0] === 'release' && c[1] === 'upload').length;
    const second = await archiveWindowsTransitionRemote({
      env,
      release,
      tmpParentDir: workDir,
      runAws: mocks.runAws,
      runGh: mocks.runGh,
      retryDelayMs: 0,
    });
    expect(second).toMatchObject({ skipped: true, reason: 'already_archived', version: release.version });
    expect(mocks.cpKeys.length).toBe(beforeCpCount);
    expect(mocks.r2ReadBackKeys).toHaveLength(0);
    expect(mocks.ghCalls.filter((c) => c[0] === 'release' && c[1] === 'upload').length).toBe(beforeUploadCalls);

    // 2b. COMPOSITE multipart checksum (2 x 6 MiB parts, ChecksumType=COMPOSITE, ChecksumSHA256=...-2)
    // and missing ChecksumType MUST fall back to body SHA-256 read-back rather than false mismatch/re-upload.
    const multipartPartSize = 6 * 1024 * 1024;
    const part1 = Buffer.alloc(multipartPartSize, 0x41);
    const part2 = Buffer.alloc(multipartPartSize, 0x42);
    const multipartBody = Buffer.concat([part1, part2]);
    const multipartKey = `tenant-a/${release.r2Prefix}/${release.r2Channel}/imcodes-node.exe`;
    const prevMultipartObj = mocks.r2Store.get(multipartKey)!;
    const mpMocks = makeInMemoryR2AndGhMocks(release);
    mpMocks.setUseChecksumHeader(true);
    mpMocks.setDefaultChecksumType('COMPOSITE');
    for (const [k, v] of mocks.r2Store.entries()) {
      mpMocks.r2Store.set(k, { ...v });
    }
    const mpManifest = JSON.parse(mocks.r2Store.get(`tenant-a/${release.r2Prefix}/${release.r2Channel}/release-artifacts-manifest.json`)!.body.toString('utf8'));
    mpManifest.artifacts['node:win:x64'].sizeBytes = multipartBody.length;
    mpManifest.artifacts['node:win:x64'].sha256 = sha256(multipartBody);
    const mpManifestBuf = Buffer.from(JSON.stringify(mpManifest, null, 2));
    const mpRelease = {
      ...release,
      files: {
        ...release.files,
        'imcodes-node.exe': {
          ...release.files['imcodes-node.exe'],
          sha256: sha256(multipartBody),
          sizeBytes: multipartBody.length,
        },
        'release-artifacts-manifest.json': {
          sha256: sha256(mpManifestBuf),
          sizeBytes: mpManifestBuf.length,
        },
      },
    };
    mpMocks.r2Store.set(multipartKey, {
      ...prevMultipartObj,
      body: multipartBody,
      checksumSha256: computeCompositeMultipartSha256([part1, part2]),
      checksumType: 'COMPOSITE',
    });
    mpMocks.r2Store.set(`tenant-a/${mpRelease.r2Prefix}/${mpRelease.r2Channel}/release-artifacts-manifest.json`, {
      body: mpManifestBuf,
      metadata: { sha256: sha256(mpManifestBuf) },
      checksumSha256: createHash('sha256').update(mpManifestBuf).digest('base64'),
      checksumType: 'FULL_OBJECT',
    });
    mpMocks.ghAssets.push(...mocks.ghAssets.map((a) => ({ ...a })));
    const mpIdempotent = await archiveWindowsTransitionRemote({
      env,
      release: mpRelease,
      bundlePath: join(workDir, 'intentionally-missing-source-bundle.tar.gz'),
      tmpParentDir: workDir,
      runAws: mpMocks.runAws,
      runGh: mpMocks.runGh,
      retryDelayMs: 0,
    });
    expect(mpIdempotent).toMatchObject({ skipped: true, reason: 'already_archived', version: mpRelease.version });
    expect(mpMocks.cpKeys).toHaveLength(0);
    expect(mpMocks.r2ReadBackKeys).toContain(multipartKey);

    // 2c. Missing ChecksumType (even with a non-canonical ChecksumSHA256) also verifies via body read-back without uploading.
    mpMocks.r2ReadBackKeys.length = 0;
    mpMocks.setDefaultChecksumType(undefined);
    mpMocks.r2Store.set(multipartKey, {
      body: multipartBody,
      metadata: { sha256: sha256(multipartBody) },
      checksumSha256: computeCompositeMultipartSha256([part1, part2]),
      checksumType: undefined,
    });
    const noTypeRes = await archiveWindowsTransitionRemote({
      env: { ...env, GH_TOKEN: '' },
      ghToken: '',
      release: mpRelease,
      tmpParentDir: workDir,
      runAws: mpMocks.runAws,
      retryDelayMs: 0,
    });
    expect(noTypeRes).toMatchObject({ skipped: true, reason: 'already_archived', r2: { skipped: true, reason: 'already_archived' } });
    expect(mpMocks.cpKeys).toHaveLength(0);
    expect(mpMocks.r2ReadBackKeys).toContain(multipartKey);

    // 2d. Uploading a multipart object whose post-upload head-object returns COMPOSITE succeeds cleanly without retry loop.
    const r2BundleKey = `tenant-a/${release.r2Prefix}/${release.bundleAssetName}`;
    mocks.r2Store.delete(r2BundleKey);
    mocks.r2ReadBackKeys.length = 0;
    mocks.cpKeys.length = 0;
    mocks.setDefaultChecksumType('COMPOSITE');
    const postUploadComposite = await archiveWindowsTransitionRemote({
      env: { ...env, GH_TOKEN: '' },
      ghToken: '',
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runAws: mocks.runAws,
      retryDelayMs: 0,
    });
    expect(postUploadComposite).toMatchObject({
      archived: true,
      r2: { archived: true, uploadedCount: 1 },
      github: { skipped: true, reason: 'missing_gh_token' },
    });
    expect(mocks.cpKeys).toEqual([r2BundleKey]);
    expect(mocks.r2ReadBackKeys).toContain(r2BundleKey);
    mocks.setDefaultChecksumType('FULL_OBJECT');

    // 2e. Even if ChecksumType claims FULL_OBJECT, a non-canonical `-2` suffixed ChecksumSHA256 falls back to body read-back.
    mpMocks.r2ReadBackKeys.length = 0;
    mpMocks.r2Store.set(multipartKey, {
      body: multipartBody,
      metadata: { sha256: sha256(multipartBody) },
      checksumSha256: computeCompositeMultipartSha256([part1, part2]),
      checksumType: 'FULL_OBJECT',
    });
    const malformedFullObjRes = await archiveWindowsTransitionRemote({
      env: { ...env, GH_TOKEN: '' },
      ghToken: '',
      release: mpRelease,
      tmpParentDir: workDir,
      runAws: mpMocks.runAws,
      retryDelayMs: 0,
    });
    expect(malformedFullObjRes).toMatchObject({ skipped: true, reason: 'already_archived', r2: { skipped: true, reason: 'already_archived' } });
    expect(mpMocks.cpKeys).toHaveLength(0);
    expect(mpMocks.r2ReadBackKeys).toContain(multipartKey);

    // 3. Same-length corrupted R2 body keeping old Metadata.sha256 (whether ChecksumSHA256 is absent OR COMPOSITE) MUST be detected and healed!
    mocks.setUseChecksumHeader(false);
    const existingObj = mocks.r2Store.get(r2BundleKey)!;
    const sameLengthBadBody = Buffer.alloc(existingObj.body.length, 0x78);
    mocks.r2Store.set(r2BundleKey, {
      body: sameLengthBadBody,
      metadata: { sha256: release.bundleSha256 }, // Spoofed/stale metadata matching pinned hash!
    });
    const healR2 = await archiveWindowsTransitionRemote({
      env,
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runAws: mocks.runAws,
      runGh: mocks.runGh,
      retryDelayMs: 0,
    });
    expect(healR2).toMatchObject({
      archived: true,
      r2: { archived: true, uploadedCount: 1 },
      github: { skipped: true, reason: 'already_archived' },
    });
    expect(sha256(mocks.r2Store.get(r2BundleKey)!.body)).toBe(release.bundleSha256);

    // Restore ChecksumType=FULL_OBJECT after verifying COMPOSITE corrupted body also heals cleanly.
    mocks.setUseChecksumHeader(true);
    mocks.setDefaultChecksumType('COMPOSITE');
    mocks.r2Store.set(r2BundleKey, {
      body: Buffer.alloc(existingObj.body.length, 0x79),
      metadata: { sha256: release.bundleSha256 },
      checksumSha256: existingObj.checksumSha256,
      checksumType: 'COMPOSITE',
    });
    const healCompositeR2 = await archiveWindowsTransitionRemote({
      env: { ...env, GH_TOKEN: '' },
      ghToken: '',
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runAws: mocks.runAws,
      retryDelayMs: 0,
    });
    expect(healCompositeR2).toMatchObject({
      archived: true,
      r2: { archived: true, uploadedCount: 1 },
    });
    expect(sha256(mocks.r2Store.get(r2BundleKey)!.body)).toBe(release.bundleSha256);
    mocks.setDefaultChecksumType('FULL_OBJECT');

    // 4. R2 transient 503 on head-object retries and FAILS non-zero rather than treating as missing or overwriting.
    let headFailures = 0;
    await expect(archiveWindowsTransitionRemote({
      env: { ...env, GH_TOKEN: '' },
      ghToken: '',
      release,
      tmpParentDir: workDir,
      runAws: async (args) => {
        if (args[0] === 's3api' && args[1] === 'head-object') {
          headFailures += 1;
          throw new Error('503 Service Unavailable');
        }
        return mocks.runAws(args);
      },
      retryDelayMs: 0,
    })).rejects.toThrow(/503 Service Unavailable/);
    expect(headFailures).toBe(3);

    // 5. Existing GitHub asset without API `digest`: transient 500 during verification download retries cleanly WITHOUT `--clobber`.
    mocks.ghAssets[0] = {
      name: release.bundleAssetName,
      size: slimBundleBytes.length,
      browser_download_url: `https://gh.example.test/${release.bundleAssetName}`,
      body: slimBundleBytes,
    };
    let dlAttempts = 0;
    const flakyVerifyRes = await archiveWindowsTransitionRemote({
      env: { GH_TOKEN: 'ghs_test' },
      release,
      tmpParentDir: workDir,
      runGh: mocks.runGh,
      fetchImpl: async () => {
        dlAttempts += 1;
        if (dlAttempts === 1) return new Response('upstream error', { status: 500 });
        return new Response(slimBundleBytes, { status: 200 });
      },
      retryDelayMs: 0,
    });
    expect(flakyVerifyRes).toMatchObject({
      skipped: true,
      reason: 'already_archived',
      github: { skipped: true, reason: 'already_archived' },
    });
    expect(dlAttempts).toBe(2);

    // 5b. Non-sha256 GH asset digest format (e.g. sha512:...) falls back to download verification WITHOUT `--clobber`.
    mocks.ghAssets[0] = {
      name: release.bundleAssetName,
      size: slimBundleBytes.length,
      digest: `sha512:${'a'.repeat(128)}`,
      browser_download_url: `https://gh.example.test/${release.bundleAssetName}`,
      body: slimBundleBytes,
    };
    const nonSha256UploadBefore = mocks.ghCalls.filter((c) => c[0] === 'release' && c[1] === 'upload').length;
    const nonSha256GhRes = await archiveWindowsTransitionRemote({
      env: { GH_TOKEN: 'ghs_test' },
      release,
      tmpParentDir: workDir,
      runGh: mocks.runGh,
      fetchImpl: async () => new Response(slimBundleBytes, { status: 200 }),
      retryDelayMs: 0,
    });
    expect(nonSha256GhRes).toMatchObject({
      skipped: true,
      reason: 'already_archived',
      github: { skipped: true, reason: 'already_archived' },
    });
    expect(mocks.ghCalls.filter((c) => c[0] === 'release' && c[1] === 'upload').length).toBe(nonSha256UploadBefore);

    // If verification download stays 500 after 3 retries, archive MUST fail non-zero and NEVER invoke `--clobber`!
    const uploadCountBeforeDlFail = mocks.ghCalls.filter((c) => c[0] === 'release' && c[1] === 'upload').length;
    await expect(archiveWindowsTransitionRemote({
      env: { GH_TOKEN: 'ghs_test' },
      release,
      tmpParentDir: workDir,
      runGh: mocks.runGh,
      fetchImpl: async () => new Response('upstream error', { status: 502 }),
      retryDelayMs: 0,
    })).rejects.toThrow(/http_502/);
    expect(mocks.ghCalls.filter((c) => c[0] === 'release' && c[1] === 'upload').length).toBe(uploadCountBeforeDlFail);

    // 6. Post-upload query failure after successful upload retries read verification ONLY and NEVER re-uploads with `--clobber`.
    mocks.ghAssets.length = 0;
    let postVerifyApiFails = 0;
    let uploadCallsInScenario6 = 0;
    let clobberUsedInScenario6 = false;
    const postVerifyRetryRes = await archiveWindowsTransitionRemote({
      env: { GH_TOKEN: 'ghs_test' },
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runGh: async (args) => {
        if (args[0] === 'api' && uploadCallsInScenario6 > 0 && postVerifyApiFails < 2) {
          postVerifyApiFails += 1;
          throw new Error('502 Bad Gateway');
        }
        if (args[0] === 'release' && args[1] === 'upload') {
          uploadCallsInScenario6 += 1;
          if (args.includes('--clobber')) clobberUsedInScenario6 = true;
        }
        return mocks.runGh(args);
      },
      retryDelayMs: 0,
    });
    expect(postVerifyRetryRes).toMatchObject({
      archived: true,
      github: { archived: true, assetName: release.bundleAssetName },
    });
    expect(uploadCallsInScenario6).toBe(1);
    expect(clobberUsedInScenario6).toBe(false);
    expect(postVerifyApiFails).toBe(2);

    // 7. Confirmed tampered GitHub asset digest triggers replacement WITH `--clobber`.
    mocks.ghAssets[0] = {
      name: release.bundleAssetName,
      size: slimBundleBytes.length,
      digest: `sha256:${'f'.repeat(64)}`,
    };
    mocks.ghCalls.length = 0;
    const healGh = await archiveWindowsTransitionRemote({
      env: { GH_TOKEN: 'ghs_test' },
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runGh: mocks.runGh,
      retryDelayMs: 0,
    });
    expect(healGh).toMatchObject({ archived: true, github: { archived: true } });
    const clobberArgs = mocks.ghCalls.find((c) => c[0] === 'release' && c[1] === 'upload')!;
    expect(clobberArgs).toContain('--clobber');
  });
});
