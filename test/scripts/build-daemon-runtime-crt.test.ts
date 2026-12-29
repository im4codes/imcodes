import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WINDOWS_CRT_DLL_FILENAMES, WINDOWS_CRT_SUBDIR } from '../../shared/windows-crt-dlls.js';
// @ts-expect-error Plain ESM helper under scripts/
import {
  collectWindowsSignablePeFiles,
  stageBundledWindowsCrtDlls,
} from '../../scripts/build-daemon-runtime.mjs';
// @ts-expect-error Plain ESM helper under scripts/
import {
  createDaemonRuntimeFilesDocument,
  parseDaemonRuntimeTarget,
} from '../../scripts/daemon-runtime-artifacts.mjs';
// @ts-expect-error Plain ESM helper under scripts/
import {
  REQUIRED_WIN_CRT_DLLS as COLLECTOR_CRT_DLLS,
  collectRequiredWinCrtDlls as collectorCollect,
  readPeMachine as collectorReadPeMachine,
  resolveWinVcRedistDirs as collectorResolveDirs,
} from '../../scripts/windows-crt-collector.mjs';
// @ts-expect-error Plain ESM helper under scripts/
import {
  REQUIRED_WIN_CRT_DLLS as PC_APP_CRT_DLLS,
  collectRequiredWinCrtDlls as pcAppCollect,
  readPeMachine as pcAppReadPeMachine,
  resolveWinVcRedistDirs as pcAppResolveDirs,
} from '../../scripts/build-pc-app.mjs';

const PE_MACHINE_AMD64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;

const tempDirs: string[] = [];

function makeTempDir(prefix = 'imcodes-dr-crt-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalPe(machine: number, tag = ''): Buffer {
  const buf = Buffer.alloc(128);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x40, 0x3c);
  buf.write('PE\0\0', 0x40, 'ascii');
  buf.writeUInt16LE(machine, 0x44);
  if (tag) buf.write(tag, 0x50, 'ascii');
  return buf;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('build-daemon-runtime Windows vc-crt bundling & shared collector', () => {
  it('shares canonical CRT DLL list and collector exports between windows-crt-collector and build-pc-app', () => {
    expect(COLLECTOR_CRT_DLLS).toEqual([...WINDOWS_CRT_DLL_FILENAMES]);
    expect(PC_APP_CRT_DLLS).toEqual([...WINDOWS_CRT_DLL_FILENAMES]);
    expect(pcAppCollect).toBe(collectorCollect);
    expect(pcAppReadPeMachine).toBe(collectorReadPeMachine);
    expect(pcAppResolveDirs).toBe(collectorResolveDirs);
  });

  it('is a no-op for non-Windows targets', () => {
    const stageDir = makeTempDir();
    const res = stageBundledWindowsCrtDlls({
      stageDir,
      targetInfo: parseDaemonRuntimeTarget('linux', 'x64'),
      requireCrt: true,
    });
    expect(res).toEqual({ staged: false, dlls: [], missing: [], dir: '' });
    expect(readdirSync(stageDir)).toEqual([]);
  });

  it('stages 4 arch-verified DLLs into vc-crt/ and rejects wrong-arch, non-PE, and debug DLLs', () => {
    const root = makeTempDir();
    const stageDir = join(root, 'stage');
    const badDir = join(root, 'bad-redist');
    const goodDir = join(root, 'good-redist');
    mkdirSync(badDir, { recursive: true });
    mkdirSync(goodDir, { recursive: true });

    // badDir holds arm64 DLLs, a non-PE placeholder, and a debug DLL.
    writeFileSync(join(badDir, 'vcruntime140.dll'), makeMinimalPe(PE_MACHINE_ARM64, 'arm64'));
    writeFileSync(join(badDir, 'msvcp140.dll'), 'not-a-valid-pe');
    writeFileSync(join(badDir, 'vcruntime140d.dll'), makeMinimalPe(PE_MACHINE_AMD64, 'dbg'));

    // goodDir holds valid x64 CRT DLLs.
    for (const name of WINDOWS_CRT_DLL_FILENAMES) {
      writeFileSync(join(goodDir, name), makeMinimalPe(PE_MACHINE_AMD64, name));
    }

    const res = stageBundledWindowsCrtDlls({
      stageDir,
      targetInfo: parseDaemonRuntimeTarget('win32', 'x64'),
      env: {
        IMCODES_WIN_VCREDIST_DIR: badDir,
        VCToolsRedistDir: join(root, 'vc-tools'),
      },
      hostPlatform: 'linux',
      hostArch: 'x64',
      requireCrt: false,
    });
    // Only badDir was configured so requireCrt=false warns cleanly and removes empty vc-crt/.
    expect(res.staged).toBe(false);
    expect(res.missing).toEqual([...WINDOWS_CRT_DLL_FILENAMES]);
    expect(readdirSync(stageDir)).toEqual([]);

    const resFull = stageBundledWindowsCrtDlls({
      stageDir,
      targetInfo: parseDaemonRuntimeTarget('win32', 'x64'),
      env: { IMCODES_WIN_VCREDIST_DIR: goodDir },
      hostPlatform: 'linux',
      hostArch: 'x64',
      requireCrt: true,
    });
    expect(resFull.staged).toBe(true);
    expect(resFull.missing).toEqual([]);
    expect(readdirSync(join(stageDir, WINDOWS_CRT_SUBDIR)).sort()).toEqual(
      [...WINDOWS_CRT_DLL_FILENAMES].sort(),
    );
    for (const name of WINDOWS_CRT_DLL_FILENAMES) {
      expect(collectorReadPeMachine(join(stageDir, WINDOWS_CRT_SUBDIR, name))).toBe(PE_MACHINE_AMD64);
    }

    // arm64 target with only x64 DLLs MUST fail closed when requireCrt=true.
    const armStageDir = join(root, 'arm-stage');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => stageBundledWindowsCrtDlls({
        stageDir: armStageDir,
        targetInfo: { target: 'win32-arm64', os: 'win32', arch: 'arm64', isWindows: true },
        env: { IMCODES_WIN_VCREDIST_DIR: goodDir },
        hostPlatform: 'linux',
        hostArch: 'x64',
        requireCrt: true,
      })).toThrow(/Missing Windows VC\+\+ CRT DLL/);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('excludes top-level vc-crt/ from collectWindowsSignablePeFiles while keeping other PE files and hashing vc-crt/ in files manifest', async () => {
    const stageDir = makeTempDir();
    const nodeExe = join(stageDir, 'node.exe');
    const nodeBuf = makeMinimalPe(PE_MACHINE_AMD64, 'node');
    writeFileSync(nodeExe, nodeBuf);

    const otherDll = join(stageDir, 'other.dll');
    writeFileSync(otherDll, makeMinimalPe(PE_MACHINE_AMD64, 'other'));

    const nestedCrtDir = join(stageDir, 'package', 'node_modules', 'pkg', WINDOWS_CRT_SUBDIR);
    mkdirSync(nestedCrtDir, { recursive: true });
    const nestedDll = join(nestedCrtDir, 'nested.dll');
    writeFileSync(nestedDll, makeMinimalPe(PE_MACHINE_AMD64, 'nested'));

    const nativeAddon = join(stageDir, 'package', 'node_modules', 'pkg', 'addon.node');
    writeFileSync(nativeAddon, makeMinimalPe(PE_MACHINE_AMD64, 'addon'));

    const crtDir = join(stageDir, WINDOWS_CRT_SUBDIR);
    mkdirSync(crtDir, { recursive: true });
    for (const name of WINDOWS_CRT_DLL_FILENAMES) {
      writeFileSync(join(crtDir, name), makeMinimalPe(PE_MACHINE_AMD64, name));
    }

    const pkgDir = join(stageDir, 'package');
    const distDir = join(pkgDir, 'dist', 'src');
    mkdirSync(join(pkgDir, 'config'), { recursive: true });
    mkdirSync(join(distDir, 'daemon'), { recursive: true });
    mkdirSync(join(distDir, 'context'), { recursive: true });
    mkdirSync(join(distDir, 'store'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'imcodes', version: '0.1.384' }));
    writeFileSync(join(pkgDir, 'config', 'default.yaml'), 'ok: true\n');
    writeFileSync(join(distDir, 'index.js'), 'export const ok = true;\n');
    writeFileSync(join(distDir, 'cli.js'), 'export const cli = true;\n');
    writeFileSync(join(distDir, 'daemon', 'memory-mcp-bootstrap.js'), '// mcp\n');
    writeFileSync(join(distDir, 'context', 'embedding-worker-bootstrap.mjs'), '// emb\n');
    writeFileSync(join(distDir, 'store', 'context-store-worker-bootstrap.mjs'), '// store\n');

    const signableDefault = collectWindowsSignablePeFiles(stageDir);
    expect(signableDefault).toEqual([nodeExe, otherDll, nestedDll]);

    const signableWithAddons = collectWindowsSignablePeFiles(stageDir, { includeNodeAddons: true });
    expect(signableWithAddons).toEqual([nodeExe, otherDll, nativeAddon, nestedDll]);

    const filesDoc = await createDaemonRuntimeFilesDocument({
      bundleRoot: stageDir,
      os: 'win32',
      arch: 'x64',
      nodeVersion: 'v24.14.1',
      nodeProvider: 'local-node-bin',
      nodeBinarySha256: sha256(nodeBuf),
      buildCommit: '293f5033c8d6c5cec5265ffae807daaf50ae35ba',
      buildVersion: '0.1.384',
    });
    const entryPaths = filesDoc.files.map((f: { path: string }) => f.path);
    for (const name of WINDOWS_CRT_DLL_FILENAMES) {
      const rel = `${WINDOWS_CRT_SUBDIR}/${name}`;
      expect(entryPaths).toContain(rel);
      const entry = filesDoc.files.find((f: { path: string; sha256: string }) => f.path === rel);
      expect(entry.sha256).toBe(sha256(makeMinimalPe(PE_MACHINE_AMD64, name)));
    }
  });
});
