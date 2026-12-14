import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  // Extra non-Windows payload in full bundle that prepare-dir must NOT unpack into windows-transition/.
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

  it('prepares windows-transition via R2/GitHub/bootstrap fallback, builds deterministic bundle, and rejects tampered/symlink tarballs', async () => {
    const workDir = makeTempDir();
    const { srcDir, fullBundleBytes, slimBundleBytes, release } = buildSyntheticReleaseAndBundle(workDir);
    const artifactsDir = join(workDir, 'controlled-node-artifacts');
    const transitionDir = join(artifactsDir, WINDOWS_TRANSITION_ARCHIVE_SUBDIR);

    // 1. Download via permanent R2 (respecting optional r2RootPrefix), extract only Windows files, verify bits.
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

    // 2. Idempotent second run skips network download completely.
    const secondRun = await prepareWindowsTransitionDir({
      artifactsDir,
      release,
      fetchImpl: async () => {
        throw new Error('should not fetch when already verified');
      },
      retryDelayMs: 0,
    });
    expect(secondRun).toMatchObject({ skipped: true, prepared: false, transitionDir });

    // 3. Tampered file on disk is caught by verifyWindowsTransitionDir and repaired via GitHub Release asset when R2 404s.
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

    // 4. Bootstrap fallback from full controlled-node-image-bundle.tar.gz (only when matching fullImageBundleSha256).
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

    // 5. Rejects symlink inside tarball (even if digest matches synthetic tampered release).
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

    // 6. Rejects tampered explicit bundle digest fail-closed.
    const badBundle = join(workDir, 'bad-bundle.tar.gz');
    writeFileSync(badBundle, Buffer.from('not-the-bundle'));
    await expect(prepareWindowsTransitionDir({
      transitionDir: join(workDir, 'fresh-dir'),
      bundlePath: badBundle,
      release,
      retryDelayMs: 0,
    })).rejects.toThrow(/explicit_bundle_invalid/);

    // 7. controlled-node-image-bundle.mjs excludes windows-transition/ when packaging main artifacts dir.
    writeFileSync(join(artifactsDir, 'imcodes-node-linux'), Buffer.from('linux-main'));
    const slimTar = join(workDir, 'slim.tar.gz');
    packageControlledNodeImageBundle({ artifactsDir, outFile: slimTar });
    const listing = execFileSync('tar', ['-tzf', slimTar], { encoding: 'utf8' });
    expect(listing).toContain('imcodes-node-linux');
    expect(listing).not.toContain('windows-transition');
  });

  it('archives Windows transition release idempotently to both R2 (with R2_PREFIX) and GitHub Release and verifies digests', async () => {
    const workDir = makeTempDir();
    const { fullBundlePath, slimBundleBytes, release } = buildSyntheticReleaseAndBundle(workDir);

    // Missing both credentials skips cleanly.
    expect(await archiveWindowsTransitionRemote({ env: {}, release })).toEqual({
      skipped: true,
      reason: 'missing_r2_and_github_credentials',
      r2: { skipped: true, reason: 'missing_r2_credentials' },
      github: { skipped: true, reason: 'missing_gh_token' },
    });

    const r2Objects = new Map<string, { size: number; sha256: string }>();
    const cpKeys: string[] = [];
    const runAws = async (args: string[]) => {
      if (args[0] === 's3api' && args[1] === 'head-object') {
        const key = args[args.indexOf('--key') + 1]!;
        const obj = r2Objects.get(key);
        if (!obj) throw new Error('NotFound');
        return {
          stdout: JSON.stringify({
            ContentLength: obj.size,
            Metadata: { sha256: obj.sha256 },
          }),
          stderr: '',
        };
      }
      if (args[0] === 's3' && args[1] === 'cp') {
        const src = args[2]!;
        const dest = args[3]!;
        if (src.startsWith('s3://')) {
          throw new Error('unexpected s3 download');
        }
        expect(args).toContain(WINDOWS_TRANSITION_R2_CACHE_CONTROL);
        const metaVal = args[args.indexOf('--metadata') + 1]!;
        const metaSha = metaVal.replace(/^sha256=/u, '');
        const key = dest.replace(/^s3:\/\/my-bucket\//u, '');
        cpKeys.push(key);
        r2Objects.set(key, { size: statSync(src).size, sha256: metaSha });
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected aws args: ${args.join(' ')}`);
    };

    const ghAssets: Array<{ name: string; size: number; digest?: string; browser_download_url?: string }> = [];
    let ghUploadCount = 0;
    const runGh = async (args: string[]) => {
      if (args[0] === 'api' && args[1] === `repos/${release.githubRepo}/releases/tags/${release.githubTag}`) {
        return { stdout: JSON.stringify({ assets: ghAssets }), stderr: '' };
      }
      if (args[0] === 'release' && args[1] === 'upload') {
        expect(args).toContain('--clobber');
        const file = args[3]!;
        const bytes = readFileSync(file);
        ghUploadCount += 1;
        ghAssets.length = 0;
        ghAssets.push({
          name: release.bundleAssetName,
          size: bytes.length,
          digest: `sha256:${sha256(bytes)}`,
        });
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    };

    const env = {
      GH_TOKEN: 'ghs_test',
      R2_ACCOUNT_ID: 'acc-1',
      R2_BUCKET: 'my-bucket',
      R2_ACCESS_KEY_ID: 'ak',
      R2_SECRET_ACCESS_KEY: 'sk',
      R2_PREFIX: 'tenant-a',
    };

    const first = await archiveWindowsTransitionRemote({
      env,
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runAws,
      runGh,
      retryDelayMs: 0,
    });
    expect(first).toMatchObject({
      archived: true,
      version: release.version,
      r2: { archived: true, r2Prefix: `tenant-a/${release.r2Prefix}` },
      github: { archived: true, tag: release.githubTag, assetName: release.bundleAssetName },
    });
    expect(cpKeys[0]).toBe(`tenant-a/${release.r2Prefix}/${release.bundleAssetName}`);
    expect(cpKeys[cpKeys.length - 1]).toBe(`tenant-a/${release.r2Prefix}/${release.r2Channel}/release-artifacts-manifest.json`);
    expect(ghUploadCount).toBe(1);

    // Second run verifies fixed digests on both R2 metadata & GitHub Release asset digest and skips uploads cleanly.
    const beforeCpCount = cpKeys.length;
    const second = await archiveWindowsTransitionRemote({
      env,
      release,
      tmpParentDir: workDir,
      runAws,
      runGh,
      retryDelayMs: 0,
    });
    expect(second).toMatchObject({
      skipped: true,
      reason: 'already_archived',
      version: release.version,
    });
    expect(cpKeys.length).toBe(beforeCpCount);
    expect(ghUploadCount).toBe(1);

    // Tampered existing GitHub asset digest triggers re-upload verification & self-heal.
    ghAssets[0] = {
      name: release.bundleAssetName,
      size: slimBundleBytes.length,
      digest: `sha256:${'f'.repeat(64)}`,
    };
    const third = await archiveWindowsTransitionRemote({
      env,
      release,
      bundlePath: fullBundlePath,
      tmpParentDir: workDir,
      runAws,
      runGh,
      retryDelayMs: 0,
    });
    expect(third).toMatchObject({
      archived: true,
      r2: { skipped: true, reason: 'already_archived' },
      github: { archived: true, assetName: release.bundleAssetName },
    });
    expect(ghUploadCount).toBe(2);
  });
});
