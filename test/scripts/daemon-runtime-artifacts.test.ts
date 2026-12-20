import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  DAEMON_RUNTIME_EXCLUDED_PLATFORM_SDK_SCOPED_BASES,
  isExcludedDaemonRuntimePlatformSdkPackage,
} from '../../shared/daemon-runtime-packages.js';
import { parseNpmCmdShim } from '../../src/agent/transport-paths.js';
// @ts-expect-error Plain ESM helper under scripts/
import {
  ARCHIVE_COMMAND_MAX_BUFFER,
  DAEMON_RUNTIME_FILES_FILENAME,
  DAEMON_RUNTIME_SUPPORTED_TARGETS,
  WINDOWS_ZIP_SCRIPT_PATH,
  buildBundledImcodesPosixShWrapper,
  buildBundledImcodesWindowsCmdWrapper,
  buildBundledWindowsCmdWrapper,
  buildWindowsZipPowerShellArgs,
  collectBundleFileEntries,
  createArchiveFromDir,
  createDaemonRuntimeFilesDocument,
  createDaemonRuntimeManifest,
  extractArchiveToDir,
  parseDaemonRuntimeTarget,
  pruneStagedNodeModulesForTarget,
  removeDirForceSync,
  resolvePlatformCommand,
  resolveTargetNpmToolchainPaths,
  sanitizeBundleRelativePath,
  shouldKeepPackageLockEntry,
  verifyDaemonRuntimeArchive,
  verifyDaemonRuntimeManifest,
  verifyExtractedDaemonRuntime,
  writeDaemonRuntimeJson,
} from '../../scripts/daemon-runtime-artifacts.mjs';
// @ts-expect-error Plain ESM helper under scripts/
import {
  buildCrossDarwinNpmCiInvocation,
  buildCrossDarwinPrebuildInvocation,
  buildRuntimePackageJson,
  collectWindowsSignablePeFiles,
  discoverSiblingNpmDir,
  resolveOpenCodeCliForBundle,
  sh as buildDaemonRuntimeSh,
  signMacosBundle,
  stageBundledNpmToolchain,
  stageProductionNodeModules,
  stageBundledOpenCodeCli,
  verifyStagedDarwinNativeBinaries,
} from '../../scripts/build-daemon-runtime.mjs';
// @ts-expect-error Plain ESM helper under scripts/
import { runSmokeCommand } from '../../scripts/run-preview-dist-smoke.mjs';

const tempDirs: string[] = [];

function tempDir(prefix = 'imcodes-dr-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildDosStoredZip(entries: Array<{ name: string; data?: Buffer; externalAttr: number }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data ?? Buffer.alloc(0);
    const sum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(0, 8); // method 0 = stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0014, 4); // version made by: 0 (MS-DOS/FAT), spec 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); // UTF-8
    central.writeUInt16LE(0, 10); // method 0 = stored
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.externalAttr >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function createFakeBundle(root: string, os: 'linux' | 'darwin' | 'win32' = 'linux') {
  const nodeRel = os === 'win32' ? 'node.exe' : 'bin/node';
  const files: Record<string, { content: string; mode?: number }> = {
    [nodeRel]: { content: '#!/bin/sh\necho v24.16.0\n', mode: 0o755 },
    'package/package.json': { content: '{"name":"imcodes","version":"0.1.2","type":"module"}\n' },
    'package/config/default.yaml': { content: 'daemon:\n  pollInterval: 1000\n' },
    'package/dist/src/index.js': { content: 'console.log("index");\n' },
    'package/dist/src/cli.js': { content: 'export function runCli() {}\n' },
    'package/dist/src/daemon/memory-mcp-bootstrap.js': { content: 'export {};\n' },
    'package/dist/src/context/embedding-worker-bootstrap.mjs': { content: 'export {};\n' },
    'package/dist/src/store/context-store-worker-bootstrap.mjs': { content: 'export {};\n' },
    'package/node_modules/sharp/package.json': { content: '{"name":"sharp"}\n' },
  };
  for (const [rel, spec] of Object.entries(files)) {
    const abs = join(root, ...rel.split('/'));
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, spec.content, { mode: spec.mode ?? 0o644 });
    if (spec.mode !== undefined && process.platform !== 'win32') {
      chmodSync(abs, spec.mode);
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('daemon-runtime target & path validation', () => {
  it('parses supported platform/arch triples and rejects invalid ones', () => {
    expect(parseDaemonRuntimeTarget('linux-x64')).toMatchObject({
      os: 'linux',
      arch: 'x64',
      archiveFormat: 'tar.gz',
      nodeRelativePath: 'bin/node',
    });
    expect(parseDaemonRuntimeTarget('darwin', 'arm64')).toMatchObject({
      target: 'darwin-arm64',
      archiveFormat: 'tar.gz',
      nodeRelativePath: 'bin/node',
    });
    expect(parseDaemonRuntimeTarget('win32-x64')).toMatchObject({
      target: 'win32-x64',
      isWindows: true,
      archiveFormat: 'zip',
      nodeRelativePath: 'node.exe',
    });
    expect(() => parseDaemonRuntimeTarget('freebsd-x64')).toThrow(/unsupported/);
    expect(() => parseDaemonRuntimeTarget('win32-arm64')).toThrow(/unsupported/);
  });

  it('rejects path traversal and unsafe relative paths', () => {
    expect(sanitizeBundleRelativePath('package/dist/src/index.js')).toBe('package/dist/src/index.js');
    for (const unsafe of ['', '/abs', 'a/../b', '../escape', 'a\\b', 'C:foo', 'dir/', 'bad\0byte', 'line\nbreak']) {
      expect(() => sanitizeBundleRelativePath(unsafe)).toThrow();
    }
  });
});

describe('package-lock filtering and node_modules pruning', () => {
  it('filters devDependencies, foreign os/cpu, musl variants, and non-target @img packages', () => {
    const linuxX64 = parseDaemonRuntimeTarget('linux-x64');
    expect(shouldKeepPackageLockEntry('node_modules/vitest', { dev: true }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/esbuild', { devOptional: true }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/pino', {}, linuxX64)).toBe(true);
    expect(shouldKeepPackageLockEntry('node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64', {
      optional: true, os: ['darwin'], cpu: ['arm64'],
    }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl', {
      optional: true, os: ['linux'], cpu: ['x64'],
    }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/@anthropic-ai/claude-agent-sdk-linux-x64', {
      optional: true, os: ['linux'], cpu: ['x64'],
    }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/@github/copilot-linuxmusl-x64', {
      optional: true, os: ['linux'], cpu: ['x64'],
    }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/@microsoft/copilot-sdk-linuxmusl-x64', {
      optional: true, os: ['linux'], cpu: ['x64'],
    }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/@microsoft/copilot-sdk-linux-x64', {
      optional: true, os: ['linux'], cpu: ['x64'],
    }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/@img/colour', {}, linuxX64)).toBe(true);
    expect(shouldKeepPackageLockEntry('node_modules/@img/sharp-linux-x64', {
      optional: true, os: ['linux'], cpu: ['x64'],
    }, linuxX64)).toBe(true);
    expect(shouldKeepPackageLockEntry('node_modules/@img/sharp-linuxmusl-x64', {
      optional: true, os: ['linux'], cpu: ['x64'],
    }, linuxX64)).toBe(false);
    expect(shouldKeepPackageLockEntry('node_modules/@img/sharp-darwin-arm64', {
      optional: true, os: ['darwin'], cpu: ['arm64'],
    }, linuxX64)).toBe(false);
  });

  it('prunes foreign prebuilds, onnxruntime GPU EPs, .wasm, and keeps DirectML.dll + sharp', () => {
    const nmLinux = join(tempDir(), 'nm-linux');
    const write = (rel: string, content = 'x') => {
      const abs = join(nmLinux, ...rel.split('/'));
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, content);
    };

    write('.bin/vitest', 'bin');
    write('@huggingface/transformers/.cache/model.onnx', 'cache');
    write('@huggingface/transformers/node_modules/@img/colour/index.js');
    write('@huggingface/transformers/node_modules/@img/sharp-linux-x64/sharp.node');
    write('@huggingface/transformers/node_modules/@img/sharp-linuxmusl-x64/sharp.node');
    write('@img/colour/index.js');
    write('@img/sharp-linux-x64/sharp.node');
    write('@img/sharp-darwin-arm64/sharp.node');
    write('sharp/lib/index.js');
    write('onnxruntime-node/bin/napi-v3/linux/x64/onnxruntime_binding.node');
    write('onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_cuda.so');
    write('onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_tensorrt.so');
    write('onnxruntime-node/bin/napi-v3/darwin/arm64/libonnxruntime.dylib');
    write('onnxruntime-node/script/install-metadata.js', "export default { 'linux/x64': ['cuda12'] };");
    write('onnxruntime-node/package.json', JSON.stringify({ name: 'onnxruntime-node', scripts: { postinstall: 'node download' } }));
    write('onnxruntime-web/dist/ort.min.js');
    write('onnxruntime-web/dist/ort-wasm.wasm');
    write('onnxruntime-web/dist/ort.min.js.map');
    write('onnxruntime-web/dist/ort.all.min.js');
    write('node-pty/prebuilds/linux-x64/pty.node');
    write('node-pty/prebuilds/darwin-arm64/pty.node');
    write('node-pty/build/Release/pty.node');

    pruneStagedNodeModulesForTarget(nmLinux, parseDaemonRuntimeTarget('linux-x64'), {
      hostOs: 'linux',
      hostArch: 'x64',
    });

    expect(existsSync(join(nmLinux, '.bin'))).toBe(false);
    expect(existsSync(join(nmLinux, '@huggingface/transformers/.cache'))).toBe(false);
    expect(existsSync(join(nmLinux, 'sharp/lib/index.js'))).toBe(true);
    expect(existsSync(join(nmLinux, '@img/sharp-linux-x64/sharp.node'))).toBe(true);
    expect(existsSync(join(nmLinux, '@img/sharp-darwin-arm64'))).toBe(false);
    expect(existsSync(join(nmLinux, '@huggingface/transformers/node_modules/@img/sharp-linuxmusl-x64'))).toBe(false);
    expect(existsSync(join(nmLinux, 'onnxruntime-node/bin/napi-v3/linux/x64/onnxruntime_binding.node'))).toBe(true);
    expect(existsSync(join(nmLinux, 'onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_cuda.so'))).toBe(false);
    expect(existsSync(join(nmLinux, 'onnxruntime-node/bin/napi-v3/darwin'))).toBe(false);
    expect(readFileSync(join(nmLinux, 'onnxruntime-node/script/install-metadata.js'), 'utf8')).toContain("'linux/x64': []");
    expect(existsSync(join(nmLinux, 'onnxruntime-web/dist/ort.min.js'))).toBe(true);
    expect(existsSync(join(nmLinux, 'onnxruntime-web/dist/ort-wasm.wasm'))).toBe(false);
    expect(existsSync(join(nmLinux, 'onnxruntime-web/dist/ort.all.min.js'))).toBe(false);
    expect(existsSync(join(nmLinux, 'node-pty/prebuilds/darwin-arm64'))).toBe(false);
    expect(existsSync(join(nmLinux, 'node-pty/prebuilds/linux-x64/pty.node'))).toBe(true);

    // Windows preserves DirectML.dll while stripping dxcompiler.dll / dxil.dll.
    const nmWin = join(tempDir(), 'nm-win');
    const writeWin = (rel: string) => {
      const abs = join(nmWin, ...rel.split('/'));
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, 'dll');
    };
    writeWin('onnxruntime-node/bin/napi-v3/win32/x64/onnxruntime.dll');
    writeWin('onnxruntime-node/bin/napi-v3/win32/x64/DirectML.dll');
    writeWin('onnxruntime-node/bin/napi-v3/win32/x64/dxcompiler.dll');
    writeWin('onnxruntime-node/bin/napi-v3/win32/x64/dxil.dll');
    pruneStagedNodeModulesForTarget(nmWin, parseDaemonRuntimeTarget('win32-x64'), {
      hostOs: 'win32',
      hostArch: 'x64',
    });
    expect(existsSync(join(nmWin, 'onnxruntime-node/bin/napi-v3/win32/x64/DirectML.dll'))).toBe(true);
    expect(existsSync(join(nmWin, 'onnxruntime-node/bin/napi-v3/win32/x64/dxcompiler.dll'))).toBe(false);
    expect(existsSync(join(nmWin, 'onnxruntime-node/bin/napi-v3/win32/x64/dxil.dll'))).toBe(false);
  });

  it('prunes foreign bun-pty native binaries per target while preserving target libraries and non-binary files', () => {
    const allBunPtyFiles = [
      'librust_pty.dylib',
      'librust_pty_arm64.dylib',
      'librust_pty.so',
      'librust_pty_musl.so',
      'librust_pty_arm64.so',
      'librust_pty_arm64_musl.so',
      'rust_pty.dll',
      'rust_pty_arm64.dll',
      'README.txt',
    ];
    const expectedByTarget: Array<{
      targetInfo: { os: string; arch: string; target: string };
      hostOs: string;
      hostArch: string;
      kept: string[];
    }> = [
      { targetInfo: parseDaemonRuntimeTarget('darwin-arm64'), hostOs: 'darwin', hostArch: 'arm64', kept: ['librust_pty_arm64.dylib', 'README.txt'] },
      { targetInfo: parseDaemonRuntimeTarget('darwin-x64'), hostOs: 'darwin', hostArch: 'x64', kept: ['librust_pty.dylib', 'README.txt'] },
      { targetInfo: parseDaemonRuntimeTarget('linux-x64'), hostOs: 'linux', hostArch: 'x64', kept: ['librust_pty.so', 'librust_pty_musl.so', 'README.txt'] },
      { targetInfo: parseDaemonRuntimeTarget('linux-arm64'), hostOs: 'linux', hostArch: 'arm64', kept: ['librust_pty_arm64.so', 'librust_pty_arm64_musl.so', 'README.txt'] },
      { targetInfo: parseDaemonRuntimeTarget('win32-x64'), hostOs: 'win32', hostArch: 'x64', kept: ['rust_pty.dll', 'README.txt'] },
      { targetInfo: { os: 'win32', arch: 'arm64', target: 'win32-arm64' }, hostOs: 'win32', hostArch: 'arm64', kept: ['rust_pty_arm64.dll', 'README.txt'] },
    ];

    for (const tc of expectedByTarget) {
      const nm = join(tempDir(), `nm-${tc.targetInfo.target}`);
      for (const fileName of allBunPtyFiles) {
        const abs = join(nm, 'bun-pty', 'rust-pty', 'target', 'release', fileName);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, 'bin');
      }
      const res = pruneStagedNodeModulesForTarget(nm, tc.targetInfo, {
        hostOs: tc.hostOs,
        hostArch: tc.hostArch,
      });
      expect(res.bytesRemoved).toBeGreaterThan(0);
      for (const fileName of allBunPtyFiles) {
        const exists = existsSync(join(nm, 'bun-pty', 'rust-pty', 'target', 'release', fileName));
        expect(exists).toBe(tc.kept.includes(fileName));
      }
    }

    // Safe when bun-pty directory is absent
    const emptyNm = join(tempDir(), 'nm-no-bun-pty');
    mkdirSync(emptyNm, { recursive: true });
    expect(pruneStagedNodeModulesForTarget(emptyNm, parseDaemonRuntimeTarget('darwin-arm64'))).toEqual({
      bytesRemoved: 0,
    });
  });
});

describe('manifest generation and verification', () => {
  it('creates and verifies tar.gz archive + extracted files, rejecting tampering & symlinks', async () => {
    const work = tempDir();
    const bundleRoot = join(work, 'bundle');
    const outDir = join(work, 'out');
    mkdirSync(bundleRoot, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(bundleRoot, 'linux');

    const baseOpts = {
      bundleRoot,
      os: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-linux-x64.tar.gz',
      nodeArchiveSha256: 'a'.repeat(64),
      buildCommit: 'b'.repeat(40),
      buildVersion: '0.1.2',
    };
    const filesDoc = await createDaemonRuntimeFilesDocument(baseOpts);
    await writeDaemonRuntimeJson(join(bundleRoot, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);

    const archivePath = join(outDir, 'daemon-runtime-linux-x64.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', bundleRoot, 'bin', 'package', DAEMON_RUNTIME_FILES_FILENAME]);

    const { manifest } = await createDaemonRuntimeManifest({ ...baseOpts, archivePath });
    const manifestPath = join(outDir, 'daemon-runtime-linux-x64.manifest.json');
    await writeDaemonRuntimeJson(manifestPath, manifest);

    const verified = await verifyDaemonRuntimeArchive(manifestPath, { expectedVersion: '0.1.2' });
    expect(verified.fileCount).toBe(filesDoc.fileCount);

    // Symlink inside extracted directory must fail.
    const linked = join(bundleRoot, 'package', 'evil-link');
    symlinkSync('/etc/passwd', linked);
    await expect(collectBundleFileEntries(bundleRoot)).rejects.toThrow(/symbolic link/);
    rmSync(linked, { force: true });

    // Tampering with extracted file fails verification.
    const indexPath = join(bundleRoot, 'package/dist/src/index.js');
    writeFileSync(indexPath, 'tampered');
    await expect(verifyExtractedDaemonRuntime(bundleRoot, manifest.files)).rejects.toThrow(/checksum mismatch|size mismatch/);

    // Restoring and adding an unexpected file fails verification.
    writeFileSync(indexPath, 'console.log("index");\n');
    const extraPath = join(bundleRoot, 'package/extra.js');
    writeFileSync(extraPath, 'extra');
    await expect(verifyExtractedDaemonRuntime(bundleRoot, manifest.files)).rejects.toThrow(/unexpected untracked file/);
    rmSync(extraPath);

    // Removing executable bit fails verification on POSIX.
    if (process.platform !== 'win32') {
      chmodSync(join(bundleRoot, 'bin/node'), 0o644);
      await expect(verifyExtractedDaemonRuntime(bundleRoot, manifest.files)).rejects.toThrow(/executable bit/);
      chmodSync(join(bundleRoot, 'bin/node'), 0o755);
    }

    // Tampering with archive fails archive checksum check.
    writeFileSync(archivePath, Buffer.concat([readFileSync(archivePath), Buffer.from('0')]));
    await expect(verifyDaemonRuntimeArchive(manifestPath)).rejects.toThrow(/size mismatch|checksum mismatch/);
  });

  it('enforces official-node provenance by default and rejects tampered manifest path traversal', async () => {
    const work = tempDir();
    const bundleRoot = join(work, 'bundle');
    const outDir = join(work, 'out');
    mkdirSync(bundleRoot, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(bundleRoot, 'linux');

    const localOpts = {
      bundleRoot,
      os: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'local-node-bin',
      nodeBinarySha256: sha256('local-node'),
      buildCommit: 'c'.repeat(40),
      buildVersion: '0.1.2',
    };
    const filesDoc = await createDaemonRuntimeFilesDocument(localOpts);
    await writeDaemonRuntimeJson(join(bundleRoot, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);
    const archivePath = join(outDir, 'daemon-runtime-linux-x64.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', bundleRoot, 'bin', 'package', DAEMON_RUNTIME_FILES_FILENAME]);
    const { manifest } = await createDaemonRuntimeManifest({ ...localOpts, archivePath });
    const manifestPath = join(outDir, 'daemon-runtime-linux-x64.manifest.json');
    await writeDaemonRuntimeJson(manifestPath, manifest);

    await expect(verifyDaemonRuntimeArchive(manifestPath)).rejects.toThrow(/non-official nodeProvider/);
    await expect(verifyDaemonRuntimeArchive(manifestPath, { requireOfficialNode: false })).resolves.toBeTruthy();

    manifest.files[0].path = '../outside';
    await writeDaemonRuntimeJson(manifestPath, manifest);
    await expect(verifyDaemonRuntimeArchive(manifestPath, { requireOfficialNode: false })).rejects.toThrow(/invalid segment/);
  });
});

describe('daemon-runtime CI wiring and macOS entitlements', () => {
  it('wires daemon-runtime build, verification, smoke test, and archive upload into build-node-exe.yml and ci.yml', () => {
    for (const spec of [
      {
        file: '.github/workflows/build-node-exe.yml',
        uploadName: 'Upload executable artifact',
      },
      {
        file: '.github/workflows/ci.yml',
        uploadName: 'Upload controlled-node executable',
      },
    ]) {
      const workflow = readFileSync(spec.file, 'utf8');
      expect(workflow, spec.file).toContain('scripts/build-daemon-runtime.mjs');
      expect(workflow, spec.file).toContain('scripts/daemon-runtime-artifacts.mjs verify');
      expect(workflow, spec.file).toContain('dist-node-exe/daemon-runtime/**');
      expect(workflow, spec.file).toContain('chmod -R a-w "$SMOKE_ROOT"');
      expect(workflow, spec.file).toContain('Build, verify and smoke-test Windows daemon-runtime bundle');
      expect(workflow, spec.file).toContain('daemon-runtime-win32-x64.zip');
      const winStart = workflow.indexOf('Build, verify and smoke-test Windows daemon-runtime bundle');
      const winEnd = workflow.indexOf('\n      - name:', winStart);
      const winStep = workflow.slice(winStart, winEnd);
      expect(winStep, spec.file).toContain('--stage-dir');
      expect(winStep, spec.file).toContain('--keep-staging');
      expect(winStep, spec.file).toContain('daemon-runtime-stage');
      expect(winStep, spec.file).toContain('--archive-only');
      expect(winStep, spec.file).toContain('windows-zip-archive.ps1');
      expect(winStep, spec.file).not.toContain('Expand-Archive');
      const winInstStart = workflow.indexOf('Build, sign, and smoke-test Windows Inno Setup (.iss/.exe) installer');
      expect(winInstStart, spec.file).toBeGreaterThan(-1);
      const winInstEnd = workflow.indexOf('\n      - name:', winInstStart);
      const winInstStep = workflow.slice(winInstStart, winInstEnd === -1 ? undefined : winInstEnd);
      expect(winInstStep, spec.file).toContain('--runtime-dir');
      expect(winInstStep, spec.file).toContain('daemon-runtime-stage');
      expect(winInstStep, spec.file).not.toContain('--runtime-archive');
      expect(winInstStep, spec.file).toContain('finally');
      expect(winInstStep, spec.file).toContain('Remove-Item -LiteralPath $stageRoot');
      const buildStep = workflow.indexOf('Build, verify and smoke-test POSIX daemon-runtime bundle');
      const uploadStep = workflow.indexOf(spec.uploadName);
      const cleanupStep = workflow.indexOf('Remove macOS release-signing material');
      expect(buildStep, spec.file).toBeGreaterThan(-1);
      expect(buildStep, spec.file).toBeLessThan(uploadStep);
      expect(buildStep, spec.file).toBeLessThan(cleanupStep);
    }

    const ciWorkflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    expect(ciWorkflow).toContain('Verify daemon-runtime bundles for every desktop target');
    expect(ciWorkflow).toContain('server/controlled-node-artifacts/daemon-runtime/daemon-runtime-${target}.manifest.json');
  });

  it('ships valid daemon-runtime macOS entitlements without XML comments', () => {
    const entitlements = readFileSync('native/macos-node/daemon-runtime.entitlements', 'utf8');
    expect(entitlements).toContain('com.apple.security.cs.allow-jit');
    expect(entitlements).toContain('com.apple.security.cs.allow-unsigned-executable-memory');
    expect(entitlements).toContain('com.apple.security.cs.disable-library-validation');
    expect(entitlements).not.toContain('<!--');
  });

  it('executes the extracted POSIX smoke prelude in isolated bash without mkdtemp typos and cleans up via EXIT trap', () => {
    const workflow = parseYaml(readFileSync('.github/workflows/build-node-exe.yml', 'utf8')) as {
      jobs: { build: { steps: Array<{ name?: string; run?: string }> } };
    };
    const posixStep = workflow.jobs.build.steps.find(
      (step) => step.name === 'Build, verify and smoke-test POSIX daemon-runtime bundle',
    );
    expect(posixStep?.run).toBeTruthy();
    const lines = String(posixStep!.run).split('\n').map((line) => line.trimEnd());
    const startIdx = lines.findIndex((line) => line.includes('SMOKE_ROOT=""'));
    const trapIdx = lines.findIndex((line) => line.includes('trap '));
    const homeMktempIdx = lines.findIndex((line) => line.includes('HOME_ROOT="$(mktemp -d'));
    expect(startIdx).toBeGreaterThan(-1);
    expect(trapIdx).toBeGreaterThan(startIdx);
    expect(homeMktempIdx).toBeGreaterThan(trapIdx);
    const prelude = lines.slice(startIdx, homeMktempIdx + 1).join('\n');
    expect(prelude).not.toContain('mkdtemp');

    const runnerTemp = tempDir('imcodes-posix-prelude-');
    const stdout = execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-c',
        `set -euo pipefail\n${prelude}\ntest -d "$SMOKE_ROOT"\ntest -d "$HOME_ROOT"\nprintf '%s|%s\\n' "$SMOKE_ROOT" "$HOME_ROOT"`,
      ],
      {
        env: { ...process.env, RUNNER_TEMP: runnerTemp },
        encoding: 'utf8',
      },
    ).trim();

    const [createdSmoke, createdHome] = stdout.split('|');
    expect(createdSmoke.startsWith(runnerTemp)).toBe(true);
    expect(createdHome.startsWith(runnerTemp)).toBe(true);
    expect(createdSmoke).not.toBe(createdHome);
    expect(readdirSync(runnerTemp)).toEqual([]);

    // Partial-allocation failure: fail after SMOKE_ROOT is created, verify EXIT trap cleans up.
    const partialLines = lines.slice(startIdx, homeMktempIdx).join('\n');
    let failed = false;
    try {
      execFileSync(
        'bash',
        ['--noprofile', '--norc', '-c', `set -euo pipefail\n${partialLines}\nfalse`],
        { env: { ...process.env, RUNNER_TEMP: runnerTemp }, stdio: 'pipe' },
      );
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(readdirSync(runnerTemp)).toEqual([]);
  });
});

describe('Windows zip PowerShell -File invocation without -Command/$args', () => {
  it('eliminates powershell -Command and $args across runtime build/verify scripts', () => {
    const buildSrc = readFileSync('scripts/build-daemon-runtime.mjs', 'utf8');
    const artifactsSrc = readFileSync('scripts/daemon-runtime-artifacts.mjs', 'utf8');
    const ps1Src = readFileSync('scripts/windows-zip-archive.ps1', 'utf8');

    expect(buildSrc).not.toMatch(/['"]-Command['"]/);
    expect(buildSrc).not.toMatch(/\$args\[\d+\]/);
    expect(artifactsSrc).not.toMatch(/['"]-Command['"]/);
    expect(artifactsSrc).not.toMatch(/\$args\[\d+\]/);
    expect(ps1Src).toContain("ValidateSet('Expand', 'Compress')");
    expect(ps1Src).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(ps1Src).not.toContain('Expand-Archive');
    expect(ps1Src).not.toContain('Compress-Archive');
    expect(ps1Src).toContain('Resolve-SevenZipExecutable');
    expect(ps1Src).toContain('IMCODES_WINDOWS_7Z_PATH');
    expect(ps1Src).toContain('-mmt=on');
    expect(ps1Src).toContain('[System.IO.Compression.ZipFile]::ExtractToDirectory');
    expect(ps1Src).toContain('[System.IO.Compression.ZipFile]::OpenRead');
    expect(ps1Src).toContain('[System.IO.Compression.ZipFile]::Open');
    expect(ps1Src).toContain('[System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile');
    expect(ps1Src).toContain('[System.IO.Compression.CompressionLevel]::Fastest');
    expect(ps1Src).toContain('Zip entry escapes destination directory');
    expect(ps1Src).toContain(".Replace('\\', '/')");
    expect(buildSrc).toContain('filesDocument: preFilesDoc');
  });

  it('reuses precomputed filesDocument in createDaemonRuntimeManifest and rejects mismatched metadata', async () => {
    const work = tempDir('imcodes-dr-precomputed-');
    const bundleRoot = join(work, 'bundle');
    const outDir = join(work, 'out');
    mkdirSync(bundleRoot, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(bundleRoot, 'win32');
    for (let i = 0; i < 40; i += 1) {
      const sub = join(bundleRoot, 'package', 'node_modules', `pkg-${i}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'index.js'), `export const n = ${i};\n`);
    }

    const localOpts = {
      bundleRoot,
      os: 'win32',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'local-node-bin',
      nodeBinarySha256: sha256('local-node'),
      buildCommit: 'f'.repeat(40),
      buildVersion: '0.1.5',
    };
    const preFilesDoc = await createDaemonRuntimeFilesDocument(localOpts);
    await writeDaemonRuntimeJson(join(bundleRoot, DAEMON_RUNTIME_FILES_FILENAME), preFilesDoc);

    const archivePath = join(outDir, 'daemon-runtime-win32-x64.zip');
    createArchiveFromDir(bundleRoot, archivePath, 'zip');

    const { manifest } = await createDaemonRuntimeManifest({
      ...localOpts,
      archivePath,
      filesDocument: preFilesDoc,
    });
    expect(manifest.fileCount).toBe(preFilesDoc.fileCount);
    expect(manifest.files).toEqual(preFilesDoc.files);

    const manifestPath = join(outDir, 'daemon-runtime-win32-x64.manifest.json');
    await writeDaemonRuntimeJson(manifestPath, manifest);
    const verified = await verifyDaemonRuntimeArchive(manifestPath, { requireOfficialNode: false });
    expect(verified.fileCount).toBe(preFilesDoc.fileCount);

    await expect(
      createDaemonRuntimeManifest({
        ...localOpts,
        buildVersion: '0.1.6',
        archivePath,
        filesDocument: preFilesDoc,
      }),
    ).rejects.toThrow(/precomputed filesDocument metadata does not match/);
  });

  it.runIf(process.platform === 'win32')(
    'round-trips win32 zip via both 7z and .NET ZipFile fallback (IMCODES_WINDOWS_7Z_PATH=none) including spaces, $, quotes, empty dirs, and overwrite',
    async () => {
      const root = tempDir('imcodes-dr-winzip-');
      const bundleRoot = join(root, "stage 'win' $pkg");
      const outDir = join(root, "out 'win' $dir");
      mkdirSync(join(bundleRoot, 'package', 'empty-sub'), { recursive: true });
      mkdirSync(outDir, { recursive: true });
      createFakeBundle(bundleRoot, 'win32');

      const localOpts = {
        bundleRoot,
        os: 'win32',
        arch: 'x64',
        nodeVersion: 'v24.16.0',
        nodeProvider: 'local-node-bin',
        nodeBinarySha256: sha256('local-node'),
        buildCommit: '1'.repeat(40),
        buildVersion: '0.1.6',
      };
      const filesDoc = await createDaemonRuntimeFilesDocument(localOpts);
      await writeDaemonRuntimeJson(join(bundleRoot, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);

      for (const modeEnv of [{}, { IMCODES_WINDOWS_7Z_PATH: 'none' }]) {
        const archivePath = join(outDir, 'daemon-runtime-win32-x64.zip');
        const psExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        execFileSync(
          psExe,
          buildWindowsZipPowerShellArgs('Compress', bundleRoot, archivePath, { platform: 'win32' }),
          { env: { ...process.env, ...modeEnv }, stdio: 'pipe' },
        );

        const { manifest } = await createDaemonRuntimeManifest({ ...localOpts, archivePath });
        const manifestPath = join(outDir, 'daemon-runtime-win32-x64.manifest.json');
        await writeDaemonRuntimeJson(manifestPath, manifest);
        const verified = await verifyDaemonRuntimeArchive(manifestPath, { requireOfficialNode: false });
        expect(verified.fileCount).toBe(manifest.fileCount);

        // Extract into both empty and pre-populated (with read-only file) destinations.
        const destEmpty = join(root, "dest empty 'win' $1");
        const destExisting = join(root, "dest existing 'win' $2");
        mkdirSync(destExisting, { recursive: true });
        const roTarget = join(destExisting, 'node.exe');
        writeFileSync(roTarget, 'old-readonly');
        chmodSync(roTarget, 0o444);

        for (const dest of [destEmpty, destExisting]) {
          execFileSync(
            psExe,
            buildWindowsZipPowerShellArgs('Expand', archivePath, dest, { platform: 'win32' }),
            { env: { ...process.env, ...modeEnv }, stdio: 'pipe' },
          );
          expect(existsSync(join(dest, 'package', 'empty-sub'))).toBe(true);
          await verifyExtractedDaemonRuntime(dest, manifest.files, { checkExecutableBit: false });
        }
        removeDirForceSync(destEmpty);
        removeDirForceSync(destExisting);
      }
    },
  );

  it('passes literal -File script arguments with spaces and single quotes under win32', () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mockExec = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
    };
    const stagePath = "C:\\Work Space\\stage 'one'\\$node";
    const archivePath = "C:\\Out 'Dir'\\daemon runtime 'win32'.zip";
    const extractPath = "C:\\Verify 'Dir'\\out put";
    const env = { SystemRoot: "C:\\Win 'Root'" };

    const builtArgs = buildWindowsZipPowerShellArgs('Compress', stagePath, archivePath, { platform: 'win32' });
    expect(builtArgs).not.toContain('-Command');
    expect(builtArgs).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      WINDOWS_ZIP_SCRIPT_PATH,
      '-Mode',
      'Compress',
      '-SourcePath',
      stagePath,
      '-DestinationPath',
      archivePath,
    ]);

    createArchiveFromDir(stagePath, archivePath, 'zip', {
      platform: 'win32',
      env,
      execFileSyncImpl: mockExec,
    });
    extractArchiveToDir(archivePath, 'zip', extractPath, {
      platform: 'win32',
      env,
      execFileSyncImpl: mockExec,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].cmd).toBe("C:\\Win 'Root'\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(calls[0].args[calls[0].args.indexOf('-Mode') + 1]).toBe('Compress');
    expect(calls[0].args[calls[0].args.indexOf('-SourcePath') + 1]).toBe(stagePath);
    expect(calls[0].args[calls[0].args.indexOf('-DestinationPath') + 1]).toBe(archivePath);
    expect(calls[1].cmd).toBe("C:\\Win 'Root'\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(calls[1].args[calls[1].args.indexOf('-Mode') + 1]).toBe('Expand');
    expect(calls[1].args[calls[1].args.indexOf('-SourcePath') + 1]).toBe(archivePath);
    expect(calls[1].args[calls[1].args.indexOf('-DestinationPath') + 1]).toBe(extractPath);
  });

  it('round-trips a real zip bundle whose stage and archive paths contain spaces and single quotes', async () => {
    const root = tempDir('imcodes-dr-zip-');
    const bundleRoot = join(root, "stage with spaces and 'quotes'");
    const outDir = join(root, "out with spaces and 'quotes'");
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(bundleRoot, 'win32');
    const localOpts = {
      bundleRoot,
      os: 'win32',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'local-node-bin',
      nodeBinarySha256: sha256('local-node'),
      buildCommit: 'd'.repeat(40),
      buildVersion: '0.1.3',
    };
    const filesDoc = await createDaemonRuntimeFilesDocument(localOpts);
    await writeDaemonRuntimeJson(join(bundleRoot, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);
    const archivePath = join(outDir, "daemon-runtime-win32 'test'.zip");
    createArchiveFromDir(bundleRoot, archivePath, 'zip');
    const { manifest } = await createDaemonRuntimeManifest({ ...localOpts, archivePath });
    const manifestPath = join(outDir, "daemon-runtime-win32 'test'.manifest.json");
    await writeDaemonRuntimeJson(manifestPath, manifest);

    const verified = await verifyDaemonRuntimeArchive(manifestPath, { requireOfficialNode: false });
    expect(verified.artifact.format).toBe('zip');
    expect(verified.fileCount).toBe(manifest.fileCount);
  });

  it('removeDirForceSync cleans read-only directories safely without following symlinks and is idempotent', () => {
    const missing = join(tempDir(), 'never-existed');
    expect(() => removeDirForceSync(missing)).not.toThrow();

    if (process.platform === 'win32') return;

    const root = tempDir('imcodes-dr-ro-cleanup-');
    const targetDir = join(root, 'target');
    const roSub = join(targetDir, 'ro-sub');
    const lockedSub = join(targetDir, 'locked-sub');
    const externalDir = join(root, 'external-dir');
    const externalFile = join(externalDir, 'keep.txt');

    mkdirSync(roSub, { recursive: true });
    mkdirSync(lockedSub, { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(roSub, 'ro.txt'), 'readonly');
    writeFileSync(join(lockedSub, 'inner.txt'), 'locked');
    writeFileSync(externalFile, 'do-not-touch');

    chmodSync(join(roSub, 'ro.txt'), 0o444);
    chmodSync(externalFile, 0o444);
    symlinkSync(externalDir, join(roSub, 'link-dir'));
    symlinkSync(externalFile, join(roSub, 'link-file'));
    chmodSync(roSub, 0o555);
    chmodSync(lockedSub, 0o000);
    chmodSync(externalDir, 0o555);

    try {
      if (process.platform === 'linux') {
        expect(() => rmSync(targetDir, { recursive: true, force: true })).toThrow(/EACCES|EPERM|ENOTEMPTY/);
      }

      removeDirForceSync(targetDir);
      expect(existsSync(targetDir)).toBe(false);
      expect(existsSync(externalDir)).toBe(true);
      expect(existsSync(externalFile)).toBe(true);
      expect(statSync(externalDir).mode & 0o777).toBe(0o555);
      expect(statSync(externalFile).mode & 0o777).toBe(0o444);
    } finally {
      chmodSync(externalDir, 0o755);
      chmodSync(externalFile, 0o644);
    }
  });

  it('verifies a win32-x64 .zip containing DOS read-only directories (0x11) and leaves zero temp verify dirs', async () => {
    if (process.platform === 'win32') return;

    const root = tempDir('imcodes-dr-dos0x11-');
    const bundleRoot = join(root, 'bundle');
    const outDir = join(root, 'out');
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(bundleRoot, 'win32');

    const localOpts = {
      bundleRoot,
      os: 'win32',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'local-node-bin',
      nodeBinarySha256: sha256('local-node'),
      buildCommit: 'e'.repeat(40),
      buildVersion: '0.1.4',
    };
    const filesDoc = await createDaemonRuntimeFilesDocument(localOpts);
    await writeDaemonRuntimeJson(join(bundleRoot, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);

    // Build a real .zip where every directory entry carries DOS FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_READONLY (0x11)
    // and files carry FILE_ATTRIBUTE_READONLY (0x01), which Linux `unzip` extracts as mode 0o555 / 0o444.
    const allEntries = await collectBundleFileEntries(bundleRoot, 'win32');
    const dirSet = new Set<string>();
    for (const file of allEntries) {
      const parts = file.path.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        dirSet.add(`${parts.slice(0, i).join('/')}/`);
      }
    }
    const zipEntries = [
      ...[...dirSet].sort().map((dirName) => ({ name: dirName, externalAttr: 0x11 })),
      ...allEntries.map((file) => ({
        name: file.path,
        data: readFileSync(join(bundleRoot, ...file.path.split('/'))),
        externalAttr: 0x01,
      })),
    ];

    const archivePath = join(outDir, 'daemon-runtime-win32-x64.zip');
    writeFileSync(archivePath, buildDosStoredZip(zipEntries));

    // Confirm raw `unzip -q` extracts 0o555 directory under Linux/macOS and raw `rmSync` would fail on Linux.
    const probeExtract = join(root, 'probe-unzip');
    mkdirSync(probeExtract, { recursive: true });
    execFileSync('unzip', ['-q', archivePath, '-d', probeExtract], { stdio: 'pipe' });
    expect(statSync(join(probeExtract, 'package', 'node_modules')).mode & 0o777).toBe(0o555);
    if (process.platform === 'linux') {
      expect(() => rmSync(probeExtract, { recursive: true, force: true })).toThrow(/EACCES|EPERM|ENOTEMPTY/);
    }
    removeDirForceSync(probeExtract);
    expect(existsSync(probeExtract)).toBe(false);

    const { manifest } = await createDaemonRuntimeManifest({ ...localOpts, archivePath });
    const manifestPath = join(outDir, 'daemon-runtime-win32-x64.manifest.json');
    await writeDaemonRuntimeJson(manifestPath, manifest);

    const beforeVerifyDirs = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith('imcodes-daemon-runtime-verify-')),
    );
    const verified = await verifyDaemonRuntimeArchive(manifestPath, { requireOfficialNode: false });
    const afterVerifyDirs = readdirSync(tmpdir()).filter((name) => name.startsWith('imcodes-daemon-runtime-verify-'));
    const leaked = afterVerifyDirs.filter((name) => !beforeVerifyDirs.has(name));

    expect(verified.artifact.os).toBe('win32');
    expect(verified.fileCount).toBe(manifest.fileCount);
    expect(leaked).toEqual([]);
  });
});

describe('Windows .cmd/.bat command invocation resolution', () => {
  it('routes npm/npx and .cmd/.bat through ComSpec cmd.exe /d /s /c on win32 without shell:true', () => {
    const winNpm = resolvePlatformCommand('npm', ['run', 'build'], {
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    });
    expect(winNpm).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '"npm.cmd run build"'],
      options: { windowsVerbatimArguments: true },
    });

    const winNpxSpaces = resolvePlatformCommand('C:\\Program Files\\nodejs\\npx.cmd', ['vitest', 'run', 'my file.ts'], {
      platform: 'win32',
      env: {},
    });
    expect(winNpxSpaces).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', '"\"C:\\Program Files\\nodejs\\npx.cmd\" vitest run \"my file.ts\""'],
      options: { windowsVerbatimArguments: true },
    });

    expect(resolvePlatformCommand('git', ['rev-parse', 'HEAD'], { platform: 'win32', env: {} })).toEqual({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      options: {},
    });

    expect(resolvePlatformCommand('npm', ['run', 'build'], { platform: 'linux', env: {} })).toEqual({
      command: 'npm',
      args: ['run', 'build'],
      options: {},
    });

    expect(() => resolvePlatformCommand('npm', ['run\nwhoami'], { platform: 'win32', env: {} })).toThrow(/forbidden control/i);
    expect(() => resolvePlatformCommand('npm', ['bad"arg'], { platform: 'win32', env: {} })).toThrow(/double quotes/i);
  });

  it('invokes build-daemon-runtime and preview-smoke commands via cmd.exe on simulated win32 without shell:true or EINVAL', () => {
    const execCalls: Array<{ file: string; args: string[]; opts: Record<string, unknown> }> = [];
    buildDaemonRuntimeSh('npm', ['run', 'build'], {
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      cwd: 'C:\\repo',
      execFileSyncImpl: (file: string, args: string[], opts: Record<string, unknown>) => {
        execCalls.push({ file, args, opts });
        return '';
      },
    });
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0].file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(execCalls[0].args).toEqual(['/d', '/s', '/c', '"npm.cmd run build"']);
    expect(execCalls[0].opts.windowsVerbatimArguments).toBe(true);
    expect(execCalls[0].opts.shell).toBeUndefined();
    expect(execCalls[0].opts.cwd).toBe('C:\\repo');

    const spawnCalls: Array<{ file: string; args: string[]; opts: Record<string, unknown> }> = [];
    runSmokeCommand('npx', ['vitest', 'run'], {
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      spawnSyncImpl: (file: string, args: string[], opts: Record<string, unknown>) => {
        spawnCalls.push({ file, args, opts });
        return { status: 0 };
      },
    });
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spawnCalls[0].args).toEqual(['/d', '/s', '/c', '"npx.cmd vitest run"']);
    expect(spawnCalls[0].opts.windowsVerbatimArguments).toBe(true);
    expect(spawnCalls[0].opts.shell).toBe(false);
  });

  it('cross-stages darwin-arm64 npm ci via host Node with --cpu=arm64 and verifies Mach-O slices statically', () => {
    const work = tempDir('imcodes-dr-cross-darwin-');
    const hostBinDir = join(work, 'host-node', 'bin');
    const foreignBinDir = join(work, 'foreign-node', 'bin');
    const hostNpmCli = join(work, 'host-node', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const foreignNode = join(foreignBinDir, 'node');
    const hostNode = join(hostBinDir, 'node');
    mkdirSync(hostBinDir, { recursive: true });
    mkdirSync(foreignBinDir, { recursive: true });
    mkdirSync(join(work, 'host-node', 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
    writeFileSync(hostNode, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(foreignNode, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(hostNpmCli, '// fake npm-cli\n');

    const inv = buildCrossDarwinNpmCiInvocation({
      hostExecPath: hostNode,
      nodeInfoNodeBin: foreignNode,
      targetArch: 'arm64',
      repoRoot: work,
      baseEnv: { PATH: '/usr/bin:/bin' },
    });

    const realHostBinDir = realpathSync(hostBinDir);
    const expectedPathPrefix = realHostBinDir === hostBinDir
      ? `${hostBinDir}:`
      : `${hostBinDir}:${realHostBinDir}:`;

    expect(inv.command).toBe(hostNode);
    expect(inv.command).not.toBe(foreignNode);
    expect(inv.args).toEqual([realpathSync(hostNpmCli), 'ci', '--omit=dev', '--ignore-scripts', '--cpu=arm64', '--os=darwin', '--no-audit', '--no-fund']);
    expect(inv.env.npm_config_arch).toBe('arm64');
    expect(inv.env.npm_config_cpu).toBe('arm64');
    expect(inv.env.npm_config_os).toBe('darwin');
    expect(inv.env.PATH.startsWith(expectedPathPrefix)).toBe(true);

    const crossModulesDir = join(work, 'cross', 'node_modules');
    const prebuildScript = join(crossModulesDir, 'prebuild-install', 'bin.js');
    mkdirSync(join(crossModulesDir, 'prebuild-install'), { recursive: true });
    mkdirSync(join(crossModulesDir, 'node-datachannel'), { recursive: true });
    writeFileSync(prebuildScript, '// fake prebuild-install\n');
    const prebuildInv = buildCrossDarwinPrebuildInvocation({
      hostExecPath: hostNode,
      targetArch: 'arm64',
      crossNodeModulesDir: crossModulesDir,
      baseEnv: inv.env,
    });
    expect(prebuildInv.command).toBe(hostNode);
    expect(prebuildInv.cwd).toBe(join(crossModulesDir, 'node-datachannel'));
    expect(prebuildInv.args).toEqual([prebuildScript, '-r', 'napi', '--arch', 'arm64', '--platform', 'darwin']);
    expect(prebuildInv.env.npm_config_arch).toBe('arm64');
    expect(prebuildInv.env.npm_config_platform).toBe('darwin');

    const makeMachO = (cpuType: number): Buffer => {
      const buf = Buffer.alloc(32);
      buf.writeUInt32LE(0xfeedfacf, 0);
      buf.writeUInt32LE(cpuType, 4);
      return buf;
    };
    const ARM64_CPU = 0x0100000c;
    const X64_CPU = 0x01000007;

    const stageDir = join(work, 'stage');
    const pkgDir = join(stageDir, 'package');
    const stagedNode = join(stageDir, 'bin', 'node');
    mkdirSync(join(stageDir, 'bin'), { recursive: true });
    mkdirSync(join(pkgDir, 'node_modules', '@img', 'sharp-darwin-arm64'), { recursive: true });
    mkdirSync(join(pkgDir, 'node_modules', 'sharp'), { recursive: true });
    mkdirSync(join(pkgDir, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64'), { recursive: true });
    mkdirSync(join(pkgDir, 'node_modules', 'node-datachannel', 'build', 'Release'), { recursive: true });
    writeFileSync(stagedNode, makeMachO(ARM64_CPU));
    writeFileSync(join(pkgDir, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'pty.node'), makeMachO(ARM64_CPU));
    writeFileSync(join(pkgDir, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'), makeMachO(ARM64_CPU));
    writeFileSync(join(pkgDir, 'node_modules', 'node-datachannel', 'build', 'Release', 'node_datachannel.node'), makeMachO(ARM64_CPU));

    const targetInfo = parseDaemonRuntimeTarget('darwin-arm64');
    expect(() => verifyStagedDarwinNativeBinaries(pkgDir, targetInfo, { nodeBinPath: stagedNode })).not.toThrow();

    // Wrong-arch node-datachannel must be rejected.
    writeFileSync(join(pkgDir, 'node_modules', 'node-datachannel', 'build', 'Release', 'node_datachannel.node'), makeMachO(X64_CPU));
    expect(() => verifyStagedDarwinNativeBinaries(pkgDir, targetInfo, { nodeBinPath: stagedNode })).toThrow(/node_datachannel\.node/u);
    writeFileSync(join(pkgDir, 'node_modules', 'node-datachannel', 'build', 'Release', 'node_datachannel.node'), makeMachO(ARM64_CPU));

    // Wrong-arch spawn-helper must be rejected.
    writeFileSync(join(pkgDir, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'), makeMachO(X64_CPU));
    expect(() => verifyStagedDarwinNativeBinaries(pkgDir, targetInfo, { nodeBinPath: stagedNode })).toThrow(/spawn-helper/u);

    // Fix spawn-helper, break node binary arch -> must be rejected.
    writeFileSync(join(pkgDir, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'), makeMachO(ARM64_CPU));
    writeFileSync(stagedNode, makeMachO(X64_CPU));
    expect(() => verifyStagedDarwinNativeBinaries(pkgDir, targetInfo, { nodeBinPath: stagedNode })).toThrow(/staged node binary/u);

    // Workflow smoke keeps host execution + foreign-slice static checks in both ci.yml and build-node-exe.yml.
    for (const wfPath of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const wfText = readFileSync(wfPath, 'utf8');
      expect(wfText).toContain('if [ "$TARGET" = "${HOST_OS}-${HOST_ARCH}" ]; then');
      expect(wfText).toContain('lipo "$SMOKE_ROOT/bin/node" -verify_arch "$EXPECTED_MACHO"');
      expect(wfText).toContain('lipo "$bin" -verify_arch "$EXPECTED_MACHO"');
      expect(wfText).toContain('codesign --verify --strict --verbose=2 "$SMOKE_ROOT/bin/node"');
    }
  });

  it('supports explicit manifest-only verification for slim bundles while keeping missing-archive failures in full mode', async () => {
    const root = tempDir('imcodes-dr-manifest-only-');
    const bundleRoot = join(root, 'bundle');
    const outDir = join(root, 'out');
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(bundleRoot, 'linux');

    const opts = {
      bundleRoot,
      os: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-linux-x64.tar.gz',
      nodeArchiveSha256: sha256('official-node-archive'),
      buildCommit: 'f'.repeat(40),
      buildVersion: '2026.12.9001',
    };
    const filesDoc = await createDaemonRuntimeFilesDocument(opts);
    await writeDaemonRuntimeJson(join(bundleRoot, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);
    const archivePath = join(outDir, 'daemon-runtime-linux-x64.tar.gz');
    createArchiveFromDir(bundleRoot, archivePath, 'tar.gz');
    const { manifest } = await createDaemonRuntimeManifest({ ...opts, archivePath });
    const manifestPath = join(outDir, 'daemon-runtime-linux-x64.manifest.json');
    await writeDaemonRuntimeJson(manifestPath, manifest);

    // Drop the archive to simulate a restored slim image bundle.
    rmSync(archivePath);

    // Default full verification must still fail closed on missing archive.
    await expect(verifyDaemonRuntimeArchive(manifestPath, {
      expectedVersion: '2026.12.9001',
      expectedOs: 'linux',
      expectedArch: 'x64',
    })).rejects.toThrow(/ENOENT/);

    // Explicit manifest-only verification passes when version, commit, os, arch, and shape match.
    const verified = await verifyDaemonRuntimeManifest(manifestPath, {
      expectedVersion: '2026.12.9001',
      expectedCommit: 'f'.repeat(40),
      expectedOs: 'linux',
      expectedArch: 'x64',
    });
    expect(verified.artifact.fileName).toBe('daemon-runtime-linux-x64.tar.gz');

    // CLI `--manifest-only` passes on slim manifests and rejects mismatched version/commit/os/arch.
    const cliScript = join(process.cwd(), 'scripts', 'daemon-runtime-artifacts.mjs');
    const stdout = execFileSync(
      process.execPath,
      [
        cliScript,
        'verify',
        manifestPath,
        '--expected-version',
        '2026.12.9001',
        '--expected-commit',
        'f'.repeat(40),
        '--os',
        'linux',
        '--arch',
        'x64',
        '--manifest-only',
      ],
      { encoding: 'utf8' },
    );
    expect(stdout).toContain('verified manifest daemon-runtime-linux-x64.tar.gz');

    await expect(verifyDaemonRuntimeManifest(manifestPath, {
      expectedVersion: '2026.12.9999',
    })).rejects.toThrow(/version mismatch/);

    await expect(verifyDaemonRuntimeManifest(manifestPath, {
      expectedCommit: '0'.repeat(40),
    })).rejects.toThrow(/commit mismatch/);

    await expect(verifyDaemonRuntimeManifest(manifestPath, {
      expectedOs: 'darwin',
    })).rejects.toThrow(/os mismatch/);

    await expect(verifyDaemonRuntimeManifest(manifestPath, {
      expectedArch: 'arm64',
    })).rejects.toThrow(/arch mismatch/);
  });

  it('stamps normalized buildVersion into packaged daemon-runtime package.json when provided', () => {
    const srcPkg = {
      name: 'imcodes',
      version: '0.1.2',
      description: 'test',
      license: 'MIT',
      bin: { imcodes: './dist/src/index.js' },
      type: 'module',
      main: './dist/src/index.js',
      engines: { node: '>=22' },
      dependencies: {},
    };
    const stamped = JSON.parse(buildRuntimePackageJson(srcPkg, '2026.12.9502-dev.8095'));
    expect(stamped.version).toBe('2026.12.9502-dev.8095');

    const fallback = JSON.parse(buildRuntimePackageJson(srcPkg));
    expect(fallback.version).toBe('0.1.2');
  });

  it('excludes Claude/Copilot platform subpackages consistently across targets, staged node_modules, daemon-runtime.files.json, and optionalDependencies while preserving JS SDKs and OpenCode/OpenTUI', async () => {
    // 1. Canonical matcher covers platform-native suffixes only and leaves same-prefix JS/helper packages untouched.
    for (const excluded of [
      '@anthropic-ai/claude-agent-sdk-darwin-arm64',
      '@anthropic-ai/claude-agent-sdk-darwin-x64',
      '@anthropic-ai/claude-agent-sdk-linux-arm64',
      '@anthropic-ai/claude-agent-sdk-linux-arm64-musl',
      '@anthropic-ai/claude-agent-sdk-linux-x64',
      '@anthropic-ai/claude-agent-sdk-linux-x64-musl',
      '@anthropic-ai/claude-agent-sdk-win32-arm64',
      '@anthropic-ai/claude-agent-sdk-win32-x64',
      '@microsoft/copilot-sdk-darwin-arm64',
      '@microsoft/copilot-sdk-darwin-x64',
      '@microsoft/copilot-sdk-linux-arm64',
      '@microsoft/copilot-sdk-linux-x64',
      '@microsoft/copilot-sdk-linuxmusl-arm64',
      '@microsoft/copilot-sdk-linuxmusl-x64',
      '@microsoft/copilot-sdk-win32-arm64',
      '@microsoft/copilot-sdk-win32-x64',
    ]) {
      expect(isExcludedDaemonRuntimePlatformSdkPackage(excluded)).toBe(true);
    }
    for (const preserved of [
      '@anthropic-ai/claude-agent-sdk',
      '@anthropic-ai/claude-agent-sdk-types',
      '@anthropic-ai/sdk',
      '@anthropic-ai/tokenizer',
      '@microsoft/copilot-sdk',
      '@microsoft/copilot-sdk-utils',
      '@opencode/sdk',
      '@opencode/core',
      '@opencode-ai/sdk',
      '@opentui/core',
      '@opentui/core-darwin-arm64',
      '@opentui/core-linux-x64',
    ]) {
      expect(isExcludedDaemonRuntimePlatformSdkPackage(preserved)).toBe(false);
    }

    // 2. Uniform lockfile filtering across all supported daemon-runtime targets (including nested node_modules).
    for (const triple of DAEMON_RUNTIME_SUPPORTED_TARGETS) {
      const targetInfo = parseDaemonRuntimeTarget(triple);
      expect(shouldKeepPackageLockEntry(`node_modules/@anthropic-ai/claude-agent-sdk-${triple}`, {
        optional: true, os: [targetInfo.os], cpu: [targetInfo.arch],
      }, targetInfo)).toBe(false);
      expect(shouldKeepPackageLockEntry(`node_modules/foo/node_modules/@microsoft/copilot-sdk-${triple}`, {
        optional: true, os: [targetInfo.os], cpu: [targetInfo.arch],
      }, targetInfo)).toBe(false);
      expect(shouldKeepPackageLockEntry('node_modules/@anthropic-ai/claude-agent-sdk', {}, targetInfo)).toBe(true);
      expect(shouldKeepPackageLockEntry('node_modules/@anthropic-ai/sdk', {}, targetInfo)).toBe(true);
      expect(shouldKeepPackageLockEntry('node_modules/@anthropic-ai/tokenizer', {}, targetInfo)).toBe(true);
      expect(shouldKeepPackageLockEntry('node_modules/@microsoft/copilot-sdk', {}, targetInfo)).toBe(true);
      expect(shouldKeepPackageLockEntry('node_modules/@opencode/sdk', {}, targetInfo)).toBe(true);
      expect(shouldKeepPackageLockEntry('node_modules/@opencode-ai/sdk', {}, targetInfo)).toBe(true);
      expect(shouldKeepPackageLockEntry('node_modules/@opentui/core', {}, targetInfo)).toBe(true);
      expect(shouldKeepPackageLockEntry(`node_modules/@opentui/core-${triple}`, {
        optional: true, os: [targetInfo.os], cpu: [targetInfo.arch],
      }, targetInfo)).toBe(true);
    }

    // 3. buildRuntimePackageJson strips excluded platform subpackages from optionalDependencies without mutating root package.json.
    const rootPkgJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    expect(rootPkgJson.dependencies['@anthropic-ai/claude-agent-sdk']).toBeTruthy();
    expect(rootPkgJson.dependencies['@microsoft/copilot-sdk']).toBeTruthy();
    const stagedRootPkg = JSON.parse(buildRuntimePackageJson({
      ...rootPkgJson,
      optionalDependencies: {
        ...rootPkgJson.optionalDependencies,
        '@anthropic-ai/claude-agent-sdk-darwin-arm64': '0.3.330',
        '@microsoft/copilot-sdk-linux-x64': '2.0.4',
      },
    }, '2026.12.9502-dev.8095'));
    expect(stagedRootPkg.optionalDependencies['node-pty']).toBe(rootPkgJson.optionalDependencies['node-pty']);
    expect(stagedRootPkg.optionalDependencies['node-datachannel']).toBe(rootPkgJson.optionalDependencies['node-datachannel']);
    expect(stagedRootPkg.optionalDependencies['@anthropic-ai/claude-agent-sdk-darwin-arm64']).toBeUndefined();
    expect(stagedRootPkg.optionalDependencies['@microsoft/copilot-sdk-linux-x64']).toBeUndefined();

    // 4. End-to-end stageProductionNodeModules + createDaemonRuntimeFilesDocument for darwin-arm64 and linux-x64.
    for (const triple of ['darwin-arm64', 'linux-x64'] as const) {
      const targetInfo = parseDaemonRuntimeTarget(triple);
      const work = tempDir(`imcodes-dr-slim-${triple}-`);
      const srcNm = join(work, 'src-nm');
      const bundleRoot = join(work, 'bundle');
      createFakeBundle(bundleRoot, targetInfo.os);
      // Reset fake node_modules inside createFakeBundle so stageProductionNodeModules owns it cleanly.
      rmSync(join(bundleRoot, 'package', 'node_modules'), { recursive: true, force: true });

      const writeSrcFile = (rel: string, content = 'export {};\n') => {
        const abs = join(srcNm, ...rel.split('/'));
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      };

      writeSrcFile('@anthropic-ai/claude-agent-sdk/package.json', JSON.stringify({
        name: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.330',
        optionalDependencies: {
          [`@anthropic-ai/claude-agent-sdk-${triple}`]: '0.3.330',
        },
      }));
      writeSrcFile(`@anthropic-ai/claude-agent-sdk-${triple}/claude`, 'native-claude');
      writeSrcFile('@anthropic-ai/sdk/package.json', '{"name":"@anthropic-ai/sdk"}\n');
      writeSrcFile('@anthropic-ai/tokenizer/package.json', '{"name":"@anthropic-ai/tokenizer"}\n');
      writeSrcFile('@microsoft/copilot-sdk/package.json', JSON.stringify({
        name: '@microsoft/copilot-sdk',
        version: '2.0.4',
        optionalDependencies: {
          [`@microsoft/copilot-sdk-${triple}`]: '2.0.4',
        },
      }));
      writeSrcFile(`@microsoft/copilot-sdk-${triple}/prebuilds/${triple}/runtime.node`, 'native-copilot');
      writeSrcFile('@opencode/sdk/package.json', '{"name":"@opencode/sdk"}\n');
      writeSrcFile('@opencode-ai/sdk/package.json', '{"name":"@opencode-ai/sdk"}\n');
      writeSrcFile('@opentui/core/package.json', '{"name":"@opentui/core"}\n');
      writeSrcFile(`@opentui/core-${triple}/index.node`, 'opentui-native');
      writeSrcFile('sharp/package.json', '{"name":"sharp"}\n');
      writeSrcFile('wrapper/package.json', '{"name":"wrapper"}\n');
      writeSrcFile(`wrapper/node_modules/@microsoft/copilot-sdk-${triple}/runtime.node`, 'nested-native');
      // Lockless 2-level nested trees under both unscoped and scoped parents:
      writeSrcFile('wrapper/node_modules/embedded/package.json', '{"name":"embedded"}\n');
      writeSrcFile(
        'wrapper/node_modules/embedded/node_modules/@anthropic-ai/claude-agent-sdk/package.json',
        JSON.stringify({
          name: '@anthropic-ai/claude-agent-sdk',
          version: '0.3.330',
          optionalDependencies: { [`@anthropic-ai/claude-agent-sdk-${triple}`]: '0.3.330' },
        }),
      );
      writeSrcFile(
        `wrapper/node_modules/embedded/node_modules/@anthropic-ai/claude-agent-sdk-${triple}/claude`,
        'deep-unscoped-lockless-native',
      );
      writeSrcFile('wrapper/node_modules/embedded/node_modules/@opencode/sdk/package.json', '{"name":"@opencode/sdk"}\n');
      writeSrcFile('@vendor/host/package.json', '{"name":"@vendor/host"}\n');
      writeSrcFile('@vendor/host/node_modules/embedded/package.json', '{"name":"embedded"}\n');
      writeSrcFile(
        '@vendor/host/node_modules/embedded/node_modules/@microsoft/copilot-sdk/package.json',
        JSON.stringify({
          name: '@microsoft/copilot-sdk',
          version: '2.0.4',
          optionalDependencies: { [`@microsoft/copilot-sdk-${triple}`]: '2.0.4' },
        }),
      );
      writeSrcFile(
        `@vendor/host/node_modules/embedded/node_modules/@microsoft/copilot-sdk-${triple}/prebuilds/${triple}/runtime.node`,
        'deep-scoped-lockless-native',
      );
      writeSrcFile('@vendor/host/node_modules/embedded/node_modules/@opentui/core/package.json', '{"name":"@opentui/core"}\n');

      const fakeLock = {
        packages: {
          'node_modules/@anthropic-ai/claude-agent-sdk': {},
          [`node_modules/@anthropic-ai/claude-agent-sdk-${triple}`]: { optional: true, os: [targetInfo.os], cpu: [targetInfo.arch] },
          'node_modules/@anthropic-ai/sdk': {},
          'node_modules/@anthropic-ai/tokenizer': {},
          'node_modules/@microsoft/copilot-sdk': {},
          [`node_modules/@microsoft/copilot-sdk-${triple}`]: { optional: true, os: [targetInfo.os], cpu: [targetInfo.arch] },
          'node_modules/@opencode/sdk': {},
          'node_modules/@opencode-ai/sdk': {},
          'node_modules/@opentui/core': {},
          [`node_modules/@opentui/core-${triple}`]: { optional: true, os: [targetInfo.os], cpu: [targetInfo.arch] },
          'node_modules/sharp': {},
          'node_modules/wrapper': {},
          'node_modules/@vendor/host': {},
          [`node_modules/wrapper/node_modules/@microsoft/copilot-sdk-${triple}`]: { optional: true, os: [targetInfo.os], cpu: [targetInfo.arch] },
        },
      };

      const stagedNm = join(bundleRoot, 'package', 'node_modules');
      stageProductionNodeModules(srcNm, stagedNm, fakeLock, targetInfo);

      expect(existsSync(join(stagedNm, `@anthropic-ai/claude-agent-sdk-${triple}`))).toBe(false);
      expect(existsSync(join(stagedNm, `@microsoft/copilot-sdk-${triple}`))).toBe(false);
      expect(existsSync(join(stagedNm, 'wrapper', 'node_modules', `@microsoft/copilot-sdk-${triple}`))).toBe(false);
      expect(
        existsSync(join(stagedNm, 'wrapper', 'node_modules', 'embedded', 'node_modules', `@anthropic-ai/claude-agent-sdk-${triple}`)),
      ).toBe(false);
      expect(
        existsSync(join(stagedNm, '@vendor', 'host', 'node_modules', 'embedded', 'node_modules', `@microsoft/copilot-sdk-${triple}`)),
      ).toBe(false);
      expect(
        existsSync(join(stagedNm, 'wrapper', 'node_modules', 'embedded', 'node_modules', '@opencode', 'sdk', 'package.json')),
      ).toBe(true);
      expect(
        existsSync(join(stagedNm, '@vendor', 'host', 'node_modules', 'embedded', 'node_modules', '@opentui', 'core', 'package.json')),
      ).toBe(true);
      for (const base of DAEMON_RUNTIME_EXCLUDED_PLATFORM_SDK_SCOPED_BASES) {
        const pkg = JSON.parse(readFileSync(join(stagedNm, ...base.split('/'), 'package.json'), 'utf8'));
        expect(Object.keys(pkg.optionalDependencies ?? {})).toEqual([]);
      }
      const deepNestedClaudePkg = JSON.parse(readFileSync(
        join(stagedNm, 'wrapper', 'node_modules', 'embedded', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'),
        'utf8',
      ));
      expect(Object.keys(deepNestedClaudePkg.optionalDependencies ?? {})).toEqual([]);
      const deepNestedCopilotPkg = JSON.parse(readFileSync(
        join(stagedNm, '@vendor', 'host', 'node_modules', 'embedded', 'node_modules', '@microsoft', 'copilot-sdk', 'package.json'),
        'utf8',
      ));
      expect(Object.keys(deepNestedCopilotPkg.optionalDependencies ?? {})).toEqual([]);

      // Direct pruneStagedNodeModulesForTarget pass on an un-lock-filtered 3-level nested tree also strips everything.
      const deepManualNm = join(work, 'manual-deep-nm');
      const deepManualExcluded = join(
        deepManualNm, 'a', 'node_modules', '@b', 'c', 'node_modules', 'd', 'node_modules', `@microsoft/copilot-sdk-${triple}`,
      );
      const deepManualJs = join(
        deepManualNm, 'a', 'node_modules', '@b', 'c', 'node_modules', 'd', 'node_modules', '@anthropic-ai', 'claude-agent-sdk',
      );
      mkdirSync(deepManualExcluded, { recursive: true });
      mkdirSync(deepManualJs, { recursive: true });
      writeFileSync(join(deepManualExcluded, 'runtime.node'), 'manual-deep-native');
      writeFileSync(join(deepManualJs, 'package.json'), JSON.stringify({
        name: '@anthropic-ai/claude-agent-sdk',
        optionalDependencies: { [`@anthropic-ai/claude-agent-sdk-${triple}`]: '0.3.330' },
      }));
      const manualPrune = pruneStagedNodeModulesForTarget(deepManualNm, targetInfo);
      expect(manualPrune.bytesRemoved).toBeGreaterThan(0);
      expect(existsSync(deepManualExcluded)).toBe(false);
      expect(Object.keys(JSON.parse(readFileSync(join(deepManualJs, 'package.json'), 'utf8')).optionalDependencies ?? {})).toEqual([]);

      const filesDoc = await createDaemonRuntimeFilesDocument({
        bundleRoot,
        os: targetInfo.os,
        arch: targetInfo.arch,
        nodeVersion: 'v24.16.0',
        nodeProvider: 'official-node',
        nodeArchive: `node-v24.16.0-${triple}.${targetInfo.archiveFormat}`,
        nodeArchiveSha256: sha256(`node-${triple}`),
        buildCommit: 'c'.repeat(40),
        buildVersion: '2026.12.9004',
      });
      const paths = filesDoc.files.map((entry: { path: string }) => entry.path);
      expect(paths.some((p: string) => p.includes('claude-agent-sdk-'))).toBe(false);
      expect(paths.some((p: string) => p.includes('copilot-sdk-'))).toBe(false);
      expect(paths).toContain('package/node_modules/@anthropic-ai/claude-agent-sdk/package.json');
      expect(paths).toContain('package/node_modules/@anthropic-ai/sdk/package.json');
      expect(paths).toContain('package/node_modules/@anthropic-ai/tokenizer/package.json');
      expect(paths).toContain('package/node_modules/@microsoft/copilot-sdk/package.json');
      expect(paths).toContain('package/node_modules/@opencode/sdk/package.json');
      expect(paths).toContain('package/node_modules/@opencode-ai/sdk/package.json');
      expect(paths).toContain('package/node_modules/@opentui/core/package.json');
      expect(paths).toContain(`package/node_modules/@opentui/core-${triple}/index.node`);
      expect(paths).toContain('package/node_modules/wrapper/node_modules/embedded/node_modules/@opencode/sdk/package.json');
      expect(paths).toContain('package/node_modules/@vendor/host/node_modules/embedded/node_modules/@opentui/core/package.json');
    }

    // 5. Base JS SDK packages import cleanly and fail closed (never crash at module load) without platform subpackages.
    // Copy (not symlink) so Node module realpath stays isolated from the repo's installed platform packages.
    const isoRoot = tempDir('imcodes-dr-iso-import-');
    const isoNm = join(isoRoot, 'node_modules');
    mkdirSync(join(isoNm, '@anthropic-ai'), { recursive: true });
    mkdirSync(join(isoNm, '@microsoft'), { recursive: true });
    const repoNm = join(process.cwd(), 'node_modules');
    for (const [scope, pkgs] of [
      ['@anthropic-ai', ['claude-agent-sdk', 'sdk', 'tokenizer']],
      ['@microsoft', ['copilot-sdk']],
    ] as const) {
      for (const p of pkgs) {
        cpSync(join(repoNm, scope, p), join(isoNm, scope, p), { recursive: true, dereference: true });
      }
    }
    for (const flatPkg of ['zod', 'vscode-jsonrpc', 'lossless-json']) {
      if (existsSync(join(repoNm, flatPkg))) {
        cpSync(join(repoNm, flatPkg), join(isoNm, flatPkg), { recursive: true, dereference: true });
      }
    }
    const probeScript = join(isoRoot, 'probe.mjs');
    writeFileSync(
      probeScript,
      [
        "import * as claudeSdk from '@anthropic-ai/claude-agent-sdk';",
        "import { CopilotClient } from '@microsoft/copilot-sdk';",
        "if (typeof claudeSdk.query !== 'function') throw new Error('missing claude query');",
        "const client = new CopilotClient({ mode: 'coding-agent' });",
        'let errMsg = "";',
        'try {',
        '  await client.start();',
        '} catch (err) {',
        '  errMsg = err instanceof Error ? err.message : String(err);',
        '}',
        'console.log(JSON.stringify({ ok: true, errMsg }));',
      ].join('\n'),
    );
    const probeOut = JSON.parse(execFileSync(process.execPath, [probeScript], { cwd: isoRoot, encoding: 'utf8' }).trim());
    expect(probeOut.ok).toBe(true);
    expect(probeOut.errMsg).toContain('@microsoft/copilot-sdk-');
  });

  it('never follows or mutates symlinked source packages during pruneStagedNodeModulesForTarget', () => {
    const work = tempDir('imcodes-dr-symlink-guard-');
    const sourceNm = join(work, 'source-nm');
    const stagedNm = join(work, 'staged-nm');
    mkdirSync(stagedNm, { recursive: true });

    const writeSource = (rel: string, content = 'orig') => {
      const abs = join(sourceNm, ...rel.split('/'));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      return abs;
    };

    const onnxPkg = writeSource(
      'onnxruntime-node/package.json',
      JSON.stringify({ name: 'onnxruntime-node', scripts: { postinstall: 'node original.js' } }),
    );
    const onnxMeta = writeSource(
      'onnxruntime-node/script/install-metadata.js',
      "export default { 'linux/x64': ['cuda12'] };",
    );
    const onnxDarwin = writeSource('onnxruntime-node/bin/napi-v3/darwin/arm64/onnxruntime_binding.node', 'darwin-onnx');
    const onnxCuda = writeSource('onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_cuda.so', 'cuda-ep');
    const ortWasm = writeSource('onnxruntime-web/dist/ort-wasm.wasm', 'wasm');
    const nodePtyDarwin = writeSource('node-pty/prebuilds/darwin-arm64/pty.node', 'darwin-pty');
    const transformersCache = writeSource('@huggingface/transformers/.cache/model.onnx', 'cache');
    const imgForeign = writeSource('@img/sharp-darwin-arm64/sharp.node', 'darwin-sharp');
    const bunPtyForeign = writeSource('bun-pty/rust-pty/target/release/librust_pty.dylib', 'darwin-bun');
    const nestedClaudePkg = writeSource(
      '@anthropic-ai/claude-agent-sdk/package.json',
      JSON.stringify({
        name: '@anthropic-ai/claude-agent-sdk',
        optionalDependencies: { '@anthropic-ai/claude-agent-sdk-darwin-arm64': '0.3.330' },
      }),
    );

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    for (const pkg of ['onnxruntime-node', 'onnxruntime-web', 'node-pty', 'bun-pty']) {
      symlinkSync(join(sourceNm, pkg), join(stagedNm, pkg), linkType);
    }
    mkdirSync(join(stagedNm, '@huggingface'), { recursive: true });
    symlinkSync(join(sourceNm, '@huggingface', 'transformers'), join(stagedNm, '@huggingface', 'transformers'), linkType);
    mkdirSync(join(stagedNm, '@img'), { recursive: true });
    symlinkSync(join(sourceNm, '@img', 'sharp-darwin-arm64'), join(stagedNm, '@img', 'sharp-darwin-arm64'), linkType);
    mkdirSync(join(stagedNm, '@anthropic-ai'), { recursive: true });
    symlinkSync(
      join(sourceNm, '@anthropic-ai', 'claude-agent-sdk'),
      join(stagedNm, '@anthropic-ai', 'claude-agent-sdk'),
      linkType,
    );

    pruneStagedNodeModulesForTarget(stagedNm, parseDaemonRuntimeTarget('linux-x64'), {
      hostOs: 'linux',
      hostArch: 'x64',
    });

    expect(JSON.parse(readFileSync(onnxPkg, 'utf8')).scripts.postinstall).toBe('node original.js');
    expect(readFileSync(onnxMeta, 'utf8')).toContain("'cuda12'");
    expect(existsSync(onnxDarwin)).toBe(true);
    expect(existsSync(onnxCuda)).toBe(true);
    expect(existsSync(ortWasm)).toBe(true);
    expect(existsSync(nodePtyDarwin)).toBe(true);
    expect(existsSync(transformersCache)).toBe(true);
    expect(existsSync(imgForeign)).toBe(true);
    expect(existsSync(bunPtyForeign)).toBe(true);
    expect(JSON.parse(readFileSync(nestedClaudePkg, 'utf8')).optionalDependencies).toEqual({
      '@anthropic-ai/claude-agent-sdk-darwin-arm64': '0.3.330',
    });
  });

  it('boots real staged daemon dist, probes agent availability, and calls provider-registry without native Claude/Copilot platform subpackages', async () => {
    const distLifecyclePath = join(process.cwd(), 'dist', 'src', 'daemon', 'lifecycle.js');
    if (!existsSync(distLifecyclePath)) {
      if (process.env.PREVIEW_DIST_REQUIRED === '1') {
        throw new Error('Staged daemon dist smoke requires built dist artifacts. Run `npm run build` first.');
      }
      return;
    }

    const work = tempDir('imcodes-dr-dist-smoke-');
    const stagedPkg = join(work, 'package');
    const stagedNm = join(stagedPkg, 'node_modules');
    const isolatedHome = join(work, 'home');
    mkdirSync(stagedNm, { recursive: true });
    mkdirSync(isolatedHome, { recursive: true });

    const rootPkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    writeFileSync(join(stagedPkg, 'package.json'), buildRuntimePackageJson(rootPkg, '2026.12.9005'));
    cpSync(join(process.cwd(), 'dist'), join(stagedPkg, 'dist'), { recursive: true, dereference: true });
    cpSync(join(process.cwd(), 'config'), join(stagedPkg, 'config'), { recursive: true, dereference: true });

    const repoNm = join(process.cwd(), 'node_modules');
    const onnxPkgPath = join(repoNm, 'onnxruntime-node', 'package.json');
    const onnxPkgBefore = existsSync(onnxPkgPath) ? readFileSync(onnxPkgPath, 'utf8') : null;

    // Real-copy only the JS SDK packages so module resolution stays isolated from repo platform subpackages;
    // keep lightweight symlinks for unrelated deps without running full prune across symlinked sources.
    mkdirSync(join(stagedNm, '@anthropic-ai'), { recursive: true });
    mkdirSync(join(stagedNm, '@microsoft'), { recursive: true });
    for (const [scope, pkgs] of [
      ['@anthropic-ai', ['claude-agent-sdk', 'sdk', 'tokenizer']],
      ['@microsoft', ['copilot-sdk']],
    ] as const) {
      for (const p of pkgs) {
        if (existsSync(join(repoNm, scope, p))) {
          cpSync(join(repoNm, scope, p), join(stagedNm, scope, p), { recursive: true, dereference: true });
        }
      }
    }
    const excludedCopySet = new Set(['@anthropic-ai', '@microsoft']);
    for (const entry of readdirSync(repoNm)) {
      if (entry === '.bin' || entry === '.cache' || excludedCopySet.has(entry)) continue;
      if (entry.startsWith('@')) {
        const srcScope = join(repoNm, entry);
        const dstScope = join(stagedNm, entry);
        mkdirSync(dstScope, { recursive: true });
        for (const sub of readdirSync(srcScope)) {
          if (isExcludedDaemonRuntimePlatformSdkPackage(`${entry}/${sub}`)) continue;
          symlinkSync(join(srcScope, sub), join(dstScope, sub), process.platform === 'win32' ? 'junction' : 'dir');
        }
      } else {
        symlinkSync(join(repoNm, entry), join(stagedNm, entry), process.platform === 'win32' ? 'junction' : 'dir');
      }
    }
    const hostTarget = `${process.platform}-${process.arch}`;
    if (DAEMON_RUNTIME_SUPPORTED_TARGETS.includes(hostTarget)) {
      pruneStagedNodeModulesForTarget(stagedNm, parseDaemonRuntimeTarget(hostTarget));
    }

    const isolatedBin = join(work, 'bin');
    mkdirSync(isolatedBin, { recursive: true });
    if (process.platform !== 'win32') {
      const stubTmux = join(isolatedBin, 'tmux');
      writeFileSync(stubTmux, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(stubTmux, 0o755);
    }

    const smokeEnv: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      IMCODES_HOME: join(isolatedHome, '.imcodes'),
      IMCODES_MUX: process.platform === 'win32' ? 'conpty' : 'tmux',
      NODE_ENV: 'test',
      IMCODES_SKIP_AGENT_CLIS: '1',
      PATH: isolatedBin,
    };
    delete smokeEnv.VITEST;
    delete smokeEnv.VITEST_WORKER_ID;
    delete smokeEnv.COPILOT_CLI_PATH;

    const cliVersion = execFileSync(process.execPath, [join(stagedPkg, 'dist', 'src', 'index.js'), '--version'], {
      cwd: stagedPkg,
      env: smokeEnv,
      encoding: 'utf8',
    }).trim();
    expect(cliVersion).toBeTruthy();

    const smokeRunner = join(work, 'smoke-daemon.mjs');
    writeFileSync(
      smokeRunner,
      [
        "import { pathToFileURL } from 'node:url';",
        "import { join } from 'node:path';",
        `const distSrc = ${JSON.stringify(join(stagedPkg, 'dist', 'src'))};`,
        "const { startup, shutdown } = await import(pathToFileURL(join(distSrc, 'daemon', 'lifecycle.js')).href);",
        "const { detectInstalledAgents } = await import(pathToFileURL(join(distSrc, 'agent', 'agent-availability.js')).href);",
        "const { ensureProviderConnected } = await import(pathToFileURL(join(distSrc, 'agent', 'provider-registry.js')).href);",
        "await import(pathToFileURL(join(distSrc, 'agent', 'providers', 'claude-code-sdk.js')).href);",
        "await import(pathToFileURL(join(distSrc, 'agent', 'providers', 'copilot-sdk.js')).href);",
        'await startup();',
        `const avail = await detectInstalledAgents({ deps: { homeDir: ${JSON.stringify(isolatedHome)}, imcodesHomeDir: ${JSON.stringify(join(isolatedHome, '.imcodes'))}, env: { PATH: '', HOME: ${JSON.stringify(isolatedHome)} }, isProviderConnected: () => false } });`,
        "const extractErr = (err) => err instanceof Error ? err.message : (err && typeof err === 'object' && typeof err.message === 'string' ? err.message : JSON.stringify(err));",
        'let claudeErr = "";',
        "try { await ensureProviderConnected('claude-code-sdk', {}); } catch (err) { claudeErr = extractErr(err); }",
        'let copilotErr = "";',
        "try { await ensureProviderConnected('copilot-sdk', {}); } catch (err) { copilotErr = extractErr(err); }",
        'console.log(JSON.stringify({ booted: true, claudeAvail: avail["claude-code-sdk"], copilotAvail: avail["copilot-sdk"], claudeErr, copilotErr }));',
        'await shutdown(0);',
      ].join('\n'),
    );

    const smokeStdout = execFileSync(process.execPath, [smokeRunner], {
      cwd: stagedPkg,
      env: smokeEnv,
      encoding: 'utf8',
    });
    const lastLine = smokeStdout.trim().split(/\r?\n/).at(-1) ?? '{}';
    const parsed = JSON.parse(lastLine);
    expect(parsed.booted).toBe(true);
    expect(parsed.claudeAvail).toMatchObject({ installed: false, reason: 'Claude Code binary not found' });
    expect(parsed.copilotAvail).toMatchObject({ installed: false, reason: 'Copilot CLI/runtime not found' });
    expect(parsed.claudeErr).toBeTruthy();
    expect(parsed.copilotErr).toContain('@microsoft/copilot-sdk-');
    if (onnxPkgBefore !== null) {
      expect(readFileSync(onnxPkgPath, 'utf8')).toBe(onnxPkgBefore);
    }
  }, 60_000);

  it('stages pruned symlink-free npm/npx with real POSIX wrappers, executes bin/npx --version, and passes verifyDaemonRuntimeArchive', async () => {
    const root = tempDir('imcodes-dr-npm-posix-');
    const sourceRoot = join(root, 'official-node');
    const sourceBinDir = join(sourceRoot, 'bin');
    const sourceNpmDir = join(sourceRoot, 'lib', 'node_modules', 'npm');
    mkdirSync(sourceBinDir, { recursive: true });
    mkdirSync(join(sourceNpmDir, 'bin'), { recursive: true });
    mkdirSync(join(sourceNpmDir, 'docs', 'content'), { recursive: true });
    mkdirSync(join(sourceNpmDir, 'man', 'man1'), { recursive: true });
    mkdirSync(join(sourceNpmDir, 'test'), { recursive: true });
    mkdirSync(join(sourceNpmDir, 'node_modules', 'foo', 'tap-snapshots'), { recursive: true });
    mkdirSync(join(sourceNpmDir, 'node_modules', '.bin'), { recursive: true });

    const stagedSourceNode = join(sourceBinDir, 'node');
    copyFileSync(process.execPath, stagedSourceNode);
    chmodSync(stagedSourceNode, 0o755);

    writeFileSync(join(sourceNpmDir, 'package.json'), JSON.stringify({ name: 'npm', version: '10.99.0' }));
    writeFileSync(join(sourceNpmDir, 'README.md'), '# readme bloat');
    writeFileSync(join(sourceNpmDir, 'docs', 'content', 'guide.md'), '# doc bloat');
    writeFileSync(join(sourceNpmDir, 'man', 'man1', 'npm.1'), 'man page');
    writeFileSync(join(sourceNpmDir, 'test', 'unit.js'), 'test file');
    writeFileSync(join(sourceNpmDir, 'node_modules', 'foo', 'index.js'), 'module.exports = {};\n');
    writeFileSync(join(sourceNpmDir, 'node_modules', 'foo', 'index.js.map'), '{}');
    writeFileSync(join(sourceNpmDir, 'node_modules', 'foo', 'tap-snapshots', 'snap.cjs'), '// snap');
    writeFileSync(join(sourceNpmDir, 'bin', 'npm-cli.js'), "console.log('10.99.0');\n");
    writeFileSync(join(sourceNpmDir, 'bin', 'npx-cli.js'), "console.log('10.99.0-npx');\n");
    if (process.platform !== 'win32') {
      symlinkSync('../foo/index.js', join(sourceNpmDir, 'node_modules', '.bin', 'foo'));
      symlinkSync('/nonexistent/dangling-target', join(sourceNpmDir, 'dangling-link'));
    }

    const stageDir = join(root, 'stage');
    const outDir = join(root, 'out');
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(stageDir, 'linux');
    // Replace fake bin/node with the real host Node binary so bin/npx actually executes end-to-end.
    copyFileSync(process.execPath, join(stageDir, 'bin', 'node'));
    chmodSync(join(stageDir, 'bin', 'node'), 0o755);

    const targetInfo = parseDaemonRuntimeTarget('linux-x64');
    expect(discoverSiblingNpmDir(stagedSourceNode, targetInfo)).toBe(sourceNpmDir);
    const stagedStats = stageBundledNpmToolchain({
      stageDir,
      nodeBinPath: stagedSourceNode,
      nodeProvider: 'official-node',
      targetInfo,
    });
    expect(stagedStats.staged).toBe(true);
    expect(stagedStats.bytesPruned).toBeGreaterThan(0);

    // Pruned bloat & symlinks are excluded; wrappers are regular executable files (never symlinks).
    expect(existsSync(join(stageDir, 'lib', 'node_modules', 'npm', 'docs'))).toBe(false);
    expect(existsSync(join(stageDir, 'lib', 'node_modules', 'npm', 'man'))).toBe(false);
    expect(existsSync(join(stageDir, 'lib', 'node_modules', 'npm', 'test'))).toBe(false);
    expect(existsSync(join(stageDir, 'lib', 'node_modules', 'npm', 'README.md'))).toBe(false);
    expect(existsSync(join(stageDir, 'lib', 'node_modules', 'npm', 'node_modules', 'foo', 'index.js.map'))).toBe(false);
    expect(existsSync(join(stageDir, 'lib', 'node_modules', 'npm', 'node_modules', 'foo', 'tap-snapshots'))).toBe(false);
    expect(existsSync(join(stageDir, 'lib', 'node_modules', 'npm', 'dangling-link'))).toBe(false);
    expect(lstatSync(join(stageDir, 'bin', 'npm')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(stageDir, 'bin', 'npx')).isSymbolicLink()).toBe(false);

    if (process.platform !== 'win32') {
      // Execute staged `bin/npx --version` & `bin/npm --version` cleanly even with empty PATH.
      const npxOut = execFileSync(join(stageDir, 'bin', 'npx'), ['--version'], {
        encoding: 'utf8',
        env: { PATH: '' },
      }).trim();
      const npmOut = execFileSync(join(stageDir, 'bin', 'npm'), ['--version'], {
        encoding: 'utf8',
        env: { PATH: '' },
      }).trim();
      expect(npxOut).toBe('10.99.0-npx');
      expect(npmOut).toBe('10.99.0');
    }

    const opts = {
      bundleRoot: stageDir,
      os: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-linux-x64.tar.gz',
      nodeArchiveSha256: sha256('official-node-posix'),
      buildCommit: 'a'.repeat(40),
      buildVersion: '2026.12.9002',
      requireNpmToolchain: true,
    };
    const filesDoc = await createDaemonRuntimeFilesDocument(opts);
    await writeDaemonRuntimeJson(join(stageDir, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);
    const archivePath = join(outDir, 'daemon-runtime-linux-x64.tar.gz');
    createArchiveFromDir(stageDir, archivePath, 'tar.gz');
    const { manifest } = await createDaemonRuntimeManifest({
      ...opts,
      archivePath,
      filesDocument: filesDoc,
    });
    const manifestPath = join(outDir, 'daemon-runtime-linux-x64.manifest.json');
    await writeDaemonRuntimeJson(manifestPath, manifest);

    const verified = await verifyDaemonRuntimeArchive(manifestPath, {
      requireOfficialNode: true,
      requireNpmToolchain: true,
    });
    const npmPaths = resolveTargetNpmToolchainPaths(targetInfo);
    const verifiedPaths = new Set(verified.files.map((f: { path: string }) => f.path));
    for (const rel of npmPaths.requiredEntries) {
      expect(verifiedPaths.has(rel)).toBe(true);
    }

    // Missing sibling npm fails closed for official-node, while minimal local-node-bin skips gracefully.
    const bareNode = join(root, 'bare-bin', 'node');
    mkdirSync(dirname(bareNode), { recursive: true });
    writeFileSync(bareNode, 'node');
    expect(() => stageBundledNpmToolchain({
      stageDir: join(root, 'bad-stage'),
      nodeBinPath: bareNode,
      nodeProvider: 'official-node',
      targetInfo,
    })).toThrow(/did not contain bundled npm/);
    expect(stageBundledNpmToolchain({
      stageDir: join(root, 'local-stage'),
      nodeBinPath: bareNode,
      nodeProvider: 'local-node-bin',
      targetInfo,
    }).staged).toBe(false);
  });

  it('stages Windows npm.cmd / npx.cmd compatible with parseNpmCmdShim, collects all stageDir PE files for signing, and rejects partial npm toolchains', async () => {
    const root = tempDir('imcodes-dr-npm-win-');
    const sourceWinDir = join(root, 'official-win-node');
    const sourceNpmDir = join(sourceWinDir, 'node_modules', 'npm');
    mkdirSync(join(sourceNpmDir, 'bin'), { recursive: true });
    writeFileSync(join(sourceWinDir, 'node.exe'), 'mz-node');
    writeFileSync(join(sourceNpmDir, 'package.json'), JSON.stringify({ name: 'npm', version: '10.99.0' }));
    writeFileSync(join(sourceNpmDir, 'bin', 'npm-cli.js'), '// npm\n');
    writeFileSync(join(sourceNpmDir, 'bin', 'npx-cli.js'), '// npx\n');
    writeFileSync(join(sourceNpmDir, 'native-helper.dll'), 'mz-dll');

    const stageDir = join(root, 'stage-win');
    const outDir = join(root, 'out-win');
    mkdirSync(outDir, { recursive: true });
    createFakeBundle(stageDir, 'win32');
    const targetInfo = parseDaemonRuntimeTarget('win32-x64');
    const stats = stageBundledNpmToolchain({
      stageDir,
      nodeBinPath: join(sourceWinDir, 'node.exe'),
      nodeProvider: 'official-node',
      targetInfo,
    });
    expect(stats.staged).toBe(true);

    const npxCmdPath = join(stageDir, 'npx.cmd');
    const npxCmdBody = readFileSync(npxCmdPath, 'utf8');
    expect(npxCmdBody).toContain('%~dp0node.exe');
    expect(npxCmdBody).toContain('node_modules\\npm\\bin\\npx-cli.js');
    expect(parseNpmCmdShim(npxCmdPath)).toBe(join(stageDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'));
    expect(parseNpmCmdShim(join(stageDir, 'npm.cmd'))).toBe(join(stageDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));

    // Windows PE signer discovery covers node.exe, staged node_modules/*.dll, and package/**/*.exe|*.dll.
    const ocuExe = join(stageDir, 'package', 'dist', 'computer-use-helper', 'win32-x64', 'helper.exe');
    mkdirSync(dirname(ocuExe), { recursive: true });
    writeFileSync(ocuExe, 'mz-ocu');
    const peFiles = collectWindowsSignablePeFiles(stageDir);
    expect(peFiles[0]).toBe(join(stageDir, 'node.exe'));
    expect(peFiles).toContain(join(stageDir, 'node_modules', 'npm', 'native-helper.dll'));
    expect(peFiles).toContain(ocuExe);

    const opts = {
      bundleRoot: stageDir,
      os: 'win32',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-win-x64.zip',
      nodeArchiveSha256: sha256('official-node-win'),
      buildCommit: 'b'.repeat(40),
      buildVersion: '2026.12.9003',
      requireNpmToolchain: true,
    };
    const filesDoc = await createDaemonRuntimeFilesDocument(opts);
    await writeDaemonRuntimeJson(join(stageDir, DAEMON_RUNTIME_FILES_FILENAME), filesDoc);
    const archivePath = join(outDir, 'daemon-runtime-win32-x64.zip');
    writeFileSync(archivePath, Buffer.from('synthetic-win-zip'));
    const { manifest } = await createDaemonRuntimeManifest({ ...opts, archivePath, filesDocument: filesDoc });
    const manifestPath = join(outDir, 'daemon-runtime-win32-x64.manifest.json');
    await writeDaemonRuntimeJson(manifestPath, manifest);
    await expect(verifyDaemonRuntimeArchive(manifestPath, {
      requireOfficialNode: true,
      requireNpmToolchain: true,
      verifyContents: false,
    })).resolves.toMatchObject({ fileCount: filesDoc.fileCount });

    // Removing npx.cmd causes partial npm toolchain check to fail closed.
    rmSync(npxCmdPath);
    await expect(createDaemonRuntimeFilesDocument(opts)).rejects.toThrow(/missing required npm toolchain entry: npx\.cmd/);
  });

  it('generates non-parenthesized Windows .cmd wrappers so %ERRORLEVEL% propagates accurately after node.exe exits', () => {
    for (const cliScript of ['npm-cli.js', 'npx-cli.js'] as const) {
      const cmdText = buildBundledWindowsCmdWrapper(cliScript);
      // Parenthesized IF (...) blocks expand %ERRORLEVEL% before executing node.exe in cmd.exe!
      expect(cmdText).not.toMatch(/IF EXIST[^\r\n]*\([\s\S]*EXIT \/B %ERRORLEVEL%/i);
      expect(cmdText).toContain('IF EXIST "%~dp0node.exe" GOTO :use_bundled');
      expect(cmdText).toContain(`"%~dp0node.exe" "%~dp0\\node_modules\\npm\\bin\\${cliScript}" %*`);
      expect(cmdText).toContain('GOTO :done');
      expect(cmdText).toContain(':use_bundled');
      expect(cmdText).toContain(':done');
      expect(cmdText.trimEnd().endsWith('EXIT /B %ERRORLEVEL%')).toBe(true);
    }

    if (process.platform === 'win32') {
      const work = tempDir();
      mkdirSync(join(work, 'node_modules', 'npm', 'bin'), { recursive: true });
      writeFileSync(join(work, 'node.exe'), 'placeholder');
      // Use a small Windows batch stub named differently via COMSPEC? No — real node.exe exists on Windows test host!
      copyFileSync(process.execPath, join(work, 'node.exe'));
      writeFileSync(join(work, 'node_modules', 'npm', 'bin', 'npx-cli.js'), 'process.exit(7);\n');
      writeFileSync(join(work, 'npx.cmd'), buildBundledWindowsCmdWrapper('npx-cli.js'));
      let code = 0;
      try {
        execFileSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', join(work, 'npx.cmd'), '--version'], { stdio: 'ignore' });
      } catch (err) {
        code = (err as { status?: number }).status ?? 0;
      }
      expect(code).toBe(7);
    }
  });

  it('builds self-contained imcodes and imcodes.cmd wrappers for daemon-runtime across POSIX and Windows', () => {
    const cmdText = buildBundledImcodesWindowsCmdWrapper();
    expect(cmdText).toContain('IF EXIST "%~dp0..\\node.exe" GOTO :use_root_node');
    expect(cmdText).toContain('"%~dp0..\\node.exe" "%~dp0..\\package\\dist\\src\\index.js" %*');
    expect(cmdText.trimEnd().endsWith('EXIT /B %ERRORLEVEL%')).toBe(true);

    const shText = buildBundledImcodesPosixShWrapper();
    expect(shText).toContain('#!/bin/sh');
    expect(shText).toContain('exec "$basedir/node" "$rootdir/package/dist/src/index.js" "$@"');

    const work = mkdtempSync(join(tmpdir(), 'imcodes-wrapper-exec-'));
    tempDirs.push(work);
    const binDir = join(work, 'bin');
    const entryDir = join(work, 'package', 'dist', 'src');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(entryDir, { recursive: true });
    writeFileSync(join(binDir, 'node'), `#!/bin/sh\necho "ENTRY=$1 ARGS=$2 $3"\n`, { mode: 0o755 });
    writeFileSync(join(binDir, 'imcodes'), shText, { mode: 0o755 });
    writeFileSync(join(entryDir, 'index.js'), '// entry\n');

    const res = execFileSync(join(binDir, 'imcodes'), ['bind', '--help'], { encoding: 'utf8' });
    expect(res.trim()).toBe(`ENTRY=${join(binDir, '..', 'package', 'dist', 'src', 'index.js')} ARGS=bind --help`);
  });

  it('resolves, integrity-verifies, stages, and signs bundled opencode CLI across POSIX, macOS, and Windows daemon-runtime', async () => {
    const work = tempDir();
    expect(parseDaemonRuntimeTarget('linux-x64').opencodeRelativePath).toBe('bin/opencode');
    expect(parseDaemonRuntimeTarget('darwin-arm64').opencodeRelativePath).toBe('bin/opencode');
    expect(parseDaemonRuntimeTarget('win32-x64').opencodeRelativePath).toBe('bin/opencode.exe');

    // Minimal USTAR .tar.gz builder for synthetic opencode package tarballs
    const makeTarGz = (entryName: string, data: Buffer) => {
      const header = Buffer.alloc(512, 0);
      header.write(entryName, 0, 100, 'utf8');
      header.write('0000755\0', 100, 8, 'ascii');
      header.write('0000000\0', 108, 8, 'ascii');
      header.write('0000000\0', 116, 8, 'ascii');
      header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
      header.write('00000000000\0', 136, 12, 'ascii');
      header.fill(0x20, 148, 156);
      header.write('0', 156, 1, 'ascii');
      header.write('ustar\0', 257, 6, 'ascii');
      header.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += header[i];
      header.write(`${sum.toString(8).padStart(6, '0')}\0`, 148, 7, 'ascii');
      header[155] = 0x20;
      const padLen = (512 - (data.length % 512)) % 512;
      return gzipSync(Buffer.concat([header, data, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]));
    };

    const linuxBinary = Buffer.from('#!/bin/sh\necho "2.4.2"\n');
    const linuxTgz = makeTarGz('package/bin/opencode', linuxBinary);
    const linuxSri = `sha512-${createHash('sha512').update(linuxTgz).digest('base64')}`;

    const winBinary = Buffer.from('MZ-opencode-windows-x64');
    const winTgz = makeTarGz('package/bin/opencode.exe', winBinary);
    const winSha1 = createHash('sha1').update(winTgz).digest('hex');

    // Primary registry serves bad integrity -> falls back to mirror registry cleanly
    const mockFetch = vi.fn(async (url: string) => {
      if (url === 'https://bad.example/opencode-linux-x64/latest') {
        return new Response(JSON.stringify({
          version: '2.4.2',
          dist: { tarball: 'https://bad.example/oc.tgz', integrity: `sha512-${Buffer.alloc(64, 0).toString('base64')}` },
        }), { status: 200 });
      }
      if (url === 'https://bad.example/oc.tgz') {
        return new Response(linuxTgz, { status: 200 });
      }
      if (url === 'https://mirror.example/opencode-linux-x64/latest') {
        return new Response(JSON.stringify({
          version: '2.4.2',
          dist: { tarball: 'https://mirror.example/opencode-linux-x64-2.4.2.tgz', integrity: linuxSri },
        }), { status: 200 });
      }
      if (url === 'https://mirror.example/opencode-linux-x64-2.4.2.tgz') {
        return new Response(linuxTgz, { status: 200 });
      }
      if (url === 'https://mirror.example/opencode-windows-x64/latest') {
        return new Response(JSON.stringify({
          version: '2.4.2',
          dist: { tarball: 'https://mirror.example/opencode-windows-x64-2.4.2.tgz', shasum: winSha1 },
        }), { status: 200 });
      }
      if (url === 'https://mirror.example/opencode-windows-x64-2.4.2.tgz') {
        return new Response(winTgz, { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const linuxResolved = await resolveOpenCodeCliForBundle({
      targetInfo: parseDaemonRuntimeTarget('linux-x64'),
      registries: ['https://bad.example', 'https://mirror.example'],
      workDir: join(work, 'dl-linux'),
      fetchImpl: mockFetch,
    });
    expect(linuxResolved.provider).toBe('official-npm');
    expect(linuxResolved.packageName).toBe('opencode-linux-x64');
    expect(linuxResolved.version).toBe('2.4.2');

    // Stage POSIX bundle with requireOpencode: true, archive & verify
    const stageLinux = join(work, 'stage-linux');
    mkdirSync(join(stageLinux, 'bin'), { recursive: true });
    writeFileSync(join(stageLinux, 'bin', 'node'), 'linux-node', { mode: 0o755 });
    for (const rel of ['package/package.json', 'package/config/default.yaml', 'package/dist/src/index.js', 'package/dist/src/cli.js', 'package/dist/src/daemon/memory-mcp-bootstrap.js', 'package/dist/src/context/embedding-worker-bootstrap.mjs', 'package/dist/src/store/context-store-worker-bootstrap.mjs']) {
      const abs = join(stageLinux, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, rel === 'package/package.json' ? '{"name":"imcodes","version":"0.1.2"}' : '// ok');
    }
    const stagedOcLinux = stageBundledOpenCodeCli({
      stageDir: stageLinux,
      targetInfo: parseDaemonRuntimeTarget('linux-x64'),
      opencodeBinPath: linuxResolved.opencodeBin,
    });
    expect(stagedOcLinux).toBe(join(stageLinux, 'bin', 'opencode'));
    expect((statSync(stagedOcLinux).mode & 0o111) !== 0).toBe(true);
    expect(readFileSync(stagedOcLinux)).toEqual(linuxBinary);

    const filesDocLinux = await createDaemonRuntimeFilesDocument({
      bundleRoot: stageLinux,
      os: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-linux-x64.tar.gz',
      nodeArchiveSha256: sha256('node-linux'),
      buildCommit: 'a'.repeat(40),
      buildVersion: '0.1.2',
      requireOpencode: true,
    });
    expect(filesDocLinux.files.some((f: { path: string; executable: boolean }) => f.path === 'bin/opencode' && f.executable)).toBe(true);
    await writeDaemonRuntimeJson(join(stageLinux, DAEMON_RUNTIME_FILES_FILENAME), filesDocLinux);
    const outLinux = join(work, 'out-linux');
    mkdirSync(outLinux, { recursive: true });
    const archiveLinux = join(outLinux, 'daemon-runtime-linux-x64.tar.gz');
    createArchiveFromDir(stageLinux, archiveLinux, 'tar.gz');
    const manifestLinuxPath = join(outLinux, 'daemon-runtime-linux-x64.manifest.json');
    const { manifest: manifestLinux } = await createDaemonRuntimeManifest({
      bundleRoot: stageLinux,
      archivePath: archiveLinux,
      os: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-linux-x64.tar.gz',
      nodeArchiveSha256: sha256('node-linux'),
      buildCommit: 'a'.repeat(40),
      buildVersion: '0.1.2',
      requireOpencode: true,
      filesDocument: filesDocLinux,
    });
    await writeDaemonRuntimeJson(manifestLinuxPath, manifestLinux);
    await expect(verifyDaemonRuntimeArchive(manifestLinuxPath, { requireOpencode: true })).resolves.toMatchObject({
      fileCount: filesDocLinux.fileCount,
    });

    // Missing opencode fails closed when requireOpencode: true
    rmSync(stagedOcLinux);
    await expect(createDaemonRuntimeFilesDocument({
      bundleRoot: stageLinux,
      os: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-linux-x64.tar.gz',
      nodeArchiveSha256: sha256('node-linux'),
      buildCommit: 'a'.repeat(40),
      buildVersion: '0.1.2',
      requireOpencode: true,
    })).rejects.toThrow(/missing required opencode binary: bin\/opencode/);

    // Windows stages bin/opencode.exe and collectWindowsSignablePeFiles includes it
    const winResolved = await resolveOpenCodeCliForBundle({
      targetInfo: parseDaemonRuntimeTarget('win32-x64'),
      registries: ['https://mirror.example'],
      workDir: join(work, 'dl-win'),
      fetchImpl: mockFetch,
    });
    const stageWin = join(work, 'stage-win-oc');
    mkdirSync(join(stageWin, 'package'), { recursive: true });
    writeFileSync(join(stageWin, 'node.exe'), 'mz-node');
    const stagedOcWin = stageBundledOpenCodeCli({
      stageDir: stageWin,
      targetInfo: parseDaemonRuntimeTarget('win32-x64'),
      opencodeBinPath: winResolved.opencodeBin,
    });
    expect(stagedOcWin).toBe(join(stageWin, 'bin', 'opencode.exe'));
    expect(collectWindowsSignablePeFiles(stageWin)).toContain(stagedOcWin);

    // Local --opencode-bin override validation (accepts regular file, rejects missing)
    await expect(resolveOpenCodeCliForBundle({
      targetInfo: parseDaemonRuntimeTarget('linux-x64'),
      opencodeBinOverride: join(work, 'does-not-exist'),
      workDir: join(work, 'dl-override'),
    })).rejects.toThrow(/--opencode-bin does not exist/);

    // signMacosBundle signs BOTH bin/opencode and bin/node with hardened runtime entitlements
    const stageMac = join(work, 'stage-mac-sign');
    mkdirSync(join(stageMac, 'bin'), { recursive: true });
    mkdirSync(join(stageMac, 'package'), { recursive: true });
    writeFileSync(join(stageMac, 'bin', 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x01]), { mode: 0o755 });
    writeFileSync(join(stageMac, 'bin', 'opencode'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x02]), { mode: 0o755 });
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const signedCalls: Array<{ cmd: string; args: string[] }> = [];
    try {
      const keychainPath = '/tmp/imcodes-job-runtime/signing.keychain-db';
      const sha1 = signMacosBundle(stageMac, {
        env: {
          IMCODES_MACOS_SIGNING_IDENTITY: 'a'.repeat(40),
          IMCODES_MACOS_KEYCHAIN_PATH: keychainPath,
        },
        shFn: (cmd: string, args: string[]) => {
          signedCalls.push({ cmd, args });
        },
        codesignRetryFn: (cmd: string, args: string[]) => {
          signedCalls.push({ cmd, args });
        },
      });
      expect(sha1).toBe('a'.repeat(40));
      const opencodeSign = signedCalls.find((c) => c.cmd === 'codesign' && c.args.includes('--options') && c.args.includes('runtime') && c.args.includes(join(stageMac, 'bin', 'opencode')));
      const opencodeVerify = signedCalls.find((c) => c.cmd === 'codesign' && c.args.includes('--verify') && c.args.includes(join(stageMac, 'bin', 'opencode')));
      const nodeSign = signedCalls.find((c) => c.cmd === 'codesign' && c.args.includes('--options') && c.args.includes('runtime') && c.args.includes(join(stageMac, 'bin', 'node')));
      expect(opencodeSign?.args).toContain('--keychain');
      expect(opencodeSign?.args).toContain(keychainPath);
      expect(opencodeVerify?.args).not.toContain('--keychain');
      expect(nodeSign?.args).toContain('--keychain');
      expect(nodeSign?.args).toContain(keychainPath);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('forwards ARCHIVE_COMMAND_MAX_BUFFER (64 MB) and explicit maxBuffer overrides across all archive commands, and survives >1.5 MB stderr without ENOBUFS', () => {
    expect(ARCHIVE_COMMAND_MAX_BUFFER).toBe(64 * 1024 * 1024);

    const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const mockExec = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      return Buffer.alloc(0);
    };

    const env = { SystemRoot: 'C:\\Windows' };
    const topEntries = ['bin', 'package'];

    // Default maxBuffer = 64 MB across all 6 command paths
    extractArchiveToDir('/a.tar.gz', 'tar.gz', '/dest', { execFileSyncImpl: mockExec, env });
    extractArchiveToDir('/a.zip', 'zip', '/dest', { platform: 'linux', execFileSyncImpl: mockExec, env });
    extractArchiveToDir('C:\\a.zip', 'zip', 'C:\\dest', { platform: 'win32', execFileSyncImpl: mockExec, env });
    createArchiveFromDir('/stage', '/a.tar.gz', 'tar.gz', { topEntries, execFileSyncImpl: mockExec, env });
    createArchiveFromDir('/stage', '/a.zip', 'zip', { platform: 'linux', topEntries, execFileSyncImpl: mockExec, env });
    createArchiveFromDir('C:\\stage', 'C:\\a.zip', 'zip', { platform: 'win32', execFileSyncImpl: mockExec, env });

    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.opts.maxBuffer).toBe(ARCHIVE_COMMAND_MAX_BUFFER);
      expect(call.opts.stdio).toBe('pipe');
    }
    expect(calls[3]!.opts.env).toMatchObject({ COPYFILE_DISABLE: '1' });

    // Explicit maxBuffer override is honored across both extract and create
    calls.length = 0;
    const customMaxBuffer = 128 * 1024 * 1024;
    extractArchiveToDir('/a.tar.gz', 'tar.gz', '/dest', {
      execFileSyncImpl: mockExec,
      env,
      maxBuffer: customMaxBuffer,
    });
    createArchiveFromDir('/stage', '/a.tar.gz', 'tar.gz', {
      topEntries,
      execFileSyncImpl: mockExec,
      env,
      maxBuffer: customMaxBuffer,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.opts.maxBuffer).toBe(customMaxBuffer);
    expect(calls[1]!.opts.maxBuffer).toBe(customMaxBuffer);

    // Real child-process counterexample: >1.5 MB stderr fails with ENOBUFS at default 1 MB maxBuffer,
    // while extractArchiveToDir (with ARCHIVE_COMMAND_MAX_BUFFER) succeeds cleanly.
    const emitLargeStderr = "process.stderr.write('x'.repeat(1600 * 1024))";
    expect(() =>
      execFileSync(process.execPath, ['-e', emitLargeStderr], { stdio: 'pipe' }),
    ).toThrow(/ENOBUFS/);

    expect(() =>
      extractArchiveToDir('/a.tar.gz', 'tar.gz', '/dest', {
        execFileSyncImpl: (_cmd: string, _args: string[], opts: Record<string, unknown>) =>
          execFileSync(process.execPath, ['-e', emitLargeStderr], opts),
      }),
    ).not.toThrow();

    // Non-zero exit still fails closed (never swallowed)
    expect(() =>
      extractArchiveToDir('/a.tar.gz', 'tar.gz', '/dest', {
        execFileSyncImpl: (_cmd: string, _args: string[], opts: Record<string, unknown>) =>
          execFileSync(process.execPath, ['-e', "process.stderr.write('boom'); process.exit(2)"], opts),
      }),
    ).toThrow();
  });
});
