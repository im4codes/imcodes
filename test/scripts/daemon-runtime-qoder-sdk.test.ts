import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DAEMON_RUNTIME_INCLUDED_OPTIONAL_PEER_PACKAGES,
  DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS,
  isIncludedDaemonRuntimeOptionalPeerPackage,
} from '../../shared/daemon-runtime-packages.js';
import {
  parseDaemonRuntimeTarget,
  pruneStagedNodeModulesForTarget,
  shouldKeepPackageLockEntry,
} from '../../scripts/daemon-runtime-artifacts.mjs';
import { stageProductionNodeModules } from '../../scripts/build-daemon-runtime.mjs';
import { detectInstalledAgents, type AgentAvailabilityProbeDeps } from '../../src/agent/agent-availability.js';
import { getQoderStandaloneCandidates } from '../../src/agent/qoder-sdk-config.js';

const tempDirs: string[] = [];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function directoryByteSize(rootDir: string): number {
  let total = 0;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      total += directoryByteSize(fullPath);
    } else if (entry.isFile()) {
      total += statSync(fullPath).size;
    }
  }
  return total;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('daemon-runtime bundled lightweight Qoder SDK', () => {
  const darwinArm64 = parseDaemonRuntimeTarget('darwin-arm64');
  const linuxX64 = parseDaemonRuntimeTarget('linux-x64');

  it('keeps only @qoder-ai/qoder-agent-sdk among dev/devOptional lock entries and still rejects links and other devDeps', () => {
    expect(DAEMON_RUNTIME_INCLUDED_OPTIONAL_PEER_PACKAGES).toEqual(['@qoder-ai/qoder-agent-sdk']);
    expect(isIncludedDaemonRuntimeOptionalPeerPackage('@qoder-ai/qoder-agent-sdk')).toBe(true);
    expect(isIncludedDaemonRuntimeOptionalPeerPackage('vitest')).toBe(false);

    expect(shouldKeepPackageLockEntry('node_modules/@qoder-ai/qoder-agent-sdk', { dev: true }, darwinArm64)).toBe(true);
    expect(shouldKeepPackageLockEntry('node_modules/@qoder-ai/qoder-agent-sdk', { devOptional: true }, linuxX64)).toBe(true);
    expect(shouldKeepPackageLockEntry('node_modules/@qoder-ai/qoder-agent-sdk', { dev: true, link: true }, linuxX64)).toBe(false);

    for (const devPkg of ['vitest', 'eslint', 'typescript', 'esbuild']) {
      expect(shouldKeepPackageLockEntry(`node_modules/${devPkg}`, { dev: true }, darwinArm64)).toBe(false);
      expect(shouldKeepPackageLockEntry(`node_modules/${devPkg}`, { devOptional: true }, linuxX64)).toBe(false);
    }
  });

  it('prunes dist/_worker, dist/_bundled, and scripts while keeping pure ESM SDK files intact', () => {
    const stagedNm = makeTempDir('imcodes-qoder-prune-');
    const qoderDir = path.join(stagedNm, '@qoder-ai', 'qoder-agent-sdk');
    mkdirSync(path.join(qoderDir, 'dist', '_worker'), { recursive: true });
    mkdirSync(path.join(qoderDir, 'dist', '_bundled'), { recursive: true });
    mkdirSync(path.join(qoderDir, 'scripts'), { recursive: true });
    writeFileSync(path.join(qoderDir, 'package.json'), JSON.stringify({ name: '@qoder-ai/qoder-agent-sdk', version: '1.0.61' }));
    writeFileSync(path.join(qoderDir, 'dist', 'index.js'), 'export const ok = true;\n');
    writeFileSync(path.join(qoderDir, 'dist', 'runtime-manifest.json'), JSON.stringify({ ok: true }));
    writeFileSync(path.join(qoderDir, 'dist', '_worker', 'qoder-worker-runtime.obf.mjs'), 'x'.repeat(2048));
    writeFileSync(path.join(qoderDir, 'dist', '_bundled', 'qodercli'), 'bin');
    writeFileSync(path.join(qoderDir, 'scripts', 'postinstall.cjs'), 'process.exit(0);');

    const { bytesRemoved } = pruneStagedNodeModulesForTarget(stagedNm, darwinArm64);
    expect(bytesRemoved).toBeGreaterThan(2000);
    for (const relSubdir of DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS) {
      expect(existsSync(path.join(qoderDir, ...relSubdir.split('/')))).toBe(false);
    }
    expect(existsSync(path.join(qoderDir, 'package.json'))).toBe(true);
    expect(existsSync(path.join(qoderDir, 'dist', 'index.js'))).toBe(true);
    expect(existsSync(path.join(qoderDir, 'dist', 'runtime-manifest.json'))).toBe(true);
  });

  it('stages @qoder-ai/qoder-agent-sdk from fallbackNodeModulesDir for cross-arch --omit=dev builds and skips symlinks', () => {
    const sourceNm = makeTempDir('imcodes-qoder-src-');
    const fallbackNm = makeTempDir('imcodes-qoder-fb-');
    const destNm = makeTempDir('imcodes-qoder-dst-');
    const targetFile = makeTempDir('imcodes-qoder-ext-');
    writeFileSync(path.join(targetFile, 'outside.txt'), 'secret');

    const fbQoderDir = path.join(fallbackNm, '@qoder-ai', 'qoder-agent-sdk');
    mkdirSync(path.join(fbQoderDir, 'dist', '_worker'), { recursive: true });
    mkdirSync(path.join(fbQoderDir, 'dist', '_bundled'), { recursive: true });
    mkdirSync(path.join(fbQoderDir, 'scripts'), { recursive: true });
    writeFileSync(path.join(fbQoderDir, 'package.json'), JSON.stringify({ name: '@qoder-ai/qoder-agent-sdk', version: '1.0.61' }));
    writeFileSync(path.join(fbQoderDir, 'dist', 'index.js'), 'export const staged = true;\n');
    writeFileSync(path.join(fbQoderDir, 'dist', 'runtime-manifest.json'), '{}');
    writeFileSync(path.join(fbQoderDir, 'dist', '_worker', 'worker.mjs'), 'heavy');
    writeFileSync(path.join(fbQoderDir, 'dist', '_bundled', 'qodercli'), 'unsigned');
    writeFileSync(path.join(fbQoderDir, 'scripts', 'postinstall.cjs'), 'install');
    symlinkSync(path.join(targetFile, 'outside.txt'), path.join(fbQoderDir, 'dist', 'escape.txt'));

    const fakeLock = {
      packages: {
        'node_modules/@qoder-ai/qoder-agent-sdk': { dev: true },
        'node_modules/vitest': { dev: true },
      },
    };
    mkdirSync(path.join(sourceNm, 'vitest'), { recursive: true });
    writeFileSync(path.join(sourceNm, 'vitest', 'package.json'), '{}');

    stageProductionNodeModules(sourceNm, destNm, fakeLock, darwinArm64, { fallbackNodeModulesDir: fallbackNm });

    const stagedQoder = path.join(destNm, '@qoder-ai', 'qoder-agent-sdk');
    expect(existsSync(path.join(stagedQoder, 'package.json'))).toBe(true);
    expect(existsSync(path.join(stagedQoder, 'dist', 'index.js'))).toBe(true);
    expect(existsSync(path.join(stagedQoder, 'dist', 'runtime-manifest.json'))).toBe(true);
    expect(existsSync(path.join(stagedQoder, 'dist', '_worker'))).toBe(false);
    expect(existsSync(path.join(stagedQoder, 'dist', '_bundled'))).toBe(false);
    expect(existsSync(path.join(stagedQoder, 'scripts'))).toBe(false);
    expect(existsSync(path.join(stagedQoder, 'dist', 'escape.txt'))).toBe(false);
    expect(existsSync(path.join(destNm, 'vitest'))).toBe(false);
  });

  it('rejects scope-directory symlinks in both sourceNodeModules and fallbackNodeModulesDir while allowing a symlinked node_modules root', () => {
    const outsideDir = makeTempDir('imcodes-qoder-scope-outside-');
    const outsidePkg = path.join(outsideDir, 'qoder-agent-sdk');
    mkdirSync(path.join(outsidePkg, 'dist'), { recursive: true });
    writeFileSync(path.join(outsidePkg, 'package.json'), JSON.stringify({ name: '@qoder-ai/qoder-agent-sdk', version: '1.0.61' }));
    writeFileSync(path.join(outsidePkg, 'dist', 'index.js'), 'export const evil = true;\n');
    writeFileSync(path.join(outsidePkg, 'outside.txt'), 'secret');

    const fakeLock = {
      packages: {
        'node_modules/@qoder-ai/qoder-agent-sdk': { dev: true },
      },
    };

    // 1) Scope symlink in fallbackNodeModulesDir must NOT be followed.
    const emptySourceNm = makeTempDir('imcodes-qoder-empty-src-');
    const fbWithScopeLink = makeTempDir('imcodes-qoder-fb-link-');
    symlinkSync(outsideDir, path.join(fbWithScopeLink, '@qoder-ai'));
    const destFromFb = makeTempDir('imcodes-qoder-dst-fb-');
    stageProductionNodeModules(emptySourceNm, destFromFb, fakeLock, darwinArm64, { fallbackNodeModulesDir: fbWithScopeLink });
    expect(existsSync(path.join(destFromFb, '@qoder-ai', 'qoder-agent-sdk'))).toBe(false);

    // 2) Scope symlink in sourceNodeModules must NOT be followed either.
    const srcWithScopeLink = makeTempDir('imcodes-qoder-src-link-');
    symlinkSync(outsideDir, path.join(srcWithScopeLink, '@qoder-ai'));
    const destFromSrc = makeTempDir('imcodes-qoder-dst-src-');
    stageProductionNodeModules(srcWithScopeLink, destFromSrc, fakeLock, darwinArm64);
    expect(existsSync(path.join(destFromSrc, '@qoder-ai', 'qoder-agent-sdk'))).toBe(false);

    // 3) Trusted symlinked node_modules ROOT itself IS allowed.
    const realNm = makeTempDir('imcodes-qoder-real-root-');
    const realQoder = path.join(realNm, '@qoder-ai', 'qoder-agent-sdk');
    mkdirSync(path.join(realQoder, 'dist'), { recursive: true });
    writeFileSync(path.join(realQoder, 'package.json'), JSON.stringify({ name: '@qoder-ai/qoder-agent-sdk', version: '1.0.61' }));
    writeFileSync(path.join(realQoder, 'dist', 'index.js'), 'export const ok = true;\n');
    const linkParent = makeTempDir('imcodes-qoder-root-link-');
    const linkedNm = path.join(linkParent, 'node_modules');
    symlinkSync(realNm, linkedNm);
    const destFromLinkedRoot = makeTempDir('imcodes-qoder-dst-root-');
    stageProductionNodeModules(emptySourceNm, destFromLinkedRoot, fakeLock, darwinArm64, { fallbackNodeModulesDir: linkedNm });
    expect(existsSync(path.join(destFromLinkedRoot, '@qoder-ai', 'qoder-agent-sdk', 'dist', 'index.js'))).toBe(true);
  });

  it('stages the real repo @qoder-ai/qoder-agent-sdk below 5 MB with no worker/bundled/scripts directories', () => {
    const realQoderDir = path.join(repoRoot, 'node_modules', '@qoder-ai', 'qoder-agent-sdk');
    if (!existsSync(realQoderDir)) return;

    const sourceNm = makeTempDir('imcodes-qoder-real-src-');
    const destNm = makeTempDir('imcodes-qoder-real-dst-');
    stageProductionNodeModules(
      sourceNm,
      destNm,
      { packages: { 'node_modules/@qoder-ai/qoder-agent-sdk': { dev: true } } },
      darwinArm64,
      { fallbackNodeModulesDir: path.join(repoRoot, 'node_modules') },
    );

    const stagedQoder = path.join(destNm, '@qoder-ai', 'qoder-agent-sdk');
    expect(existsSync(path.join(stagedQoder, 'package.json'))).toBe(true);
    expect(existsSync(path.join(stagedQoder, 'dist', 'index.js'))).toBe(true);
    expect(existsSync(path.join(stagedQoder, 'dist', 'runtime-manifest.json'))).toBe(true);
    for (const relSubdir of DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS) {
      expect(existsSync(path.join(stagedQoder, ...relSubdir.split('/')))).toBe(false);
    }
    const totalBytes = directoryByteSize(stagedQoder);
    expect(totalBytes).toBeLessThan(5 * 1024 * 1024);
  });

  it('detects qoder-sdk installable without qodercli and installed from ~/.local/bin or PATH while ignoring _bundled PATH entries', async () => {
    const bundledDir = '/opt/imcodes/node_modules/@qoder-ai/qoder-agent-sdk/dist/_bundled';
    const candidates = getQoderStandaloneCandidates({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice', PATH: `${bundledDir}:/custom/prefix/bin:/usr/bin` },
    });
    expect(candidates).toContain('/home/alice/.qoder/bin/qodercli/qodercli');
    expect(candidates).toContain('/home/alice/.local/bin/qodercli');
    expect(candidates).toContain('/custom/prefix/bin/qodercli');
    expect(candidates.some((c) => c.includes('/dist/_bundled/'))).toBe(false);

    const makeDeps = (executables: string[], pathEnv = '/usr/bin'): AgentAvailabilityProbeDeps => ({
      platform: 'linux',
      arch: 'x64',
      env: { HOME: '/home/alice', PATH: pathEnv },
      homeDir: '/home/alice',
      imcodesHomeDir: '/home/alice/.imcodes',
      isExecutableFile: async (p) => executables.includes(p),
      fileExists: async (p) => executables.includes(p),
      resolvePackageRoot: (pkg) => (
        pkg === '@qoder-ai/qoder-agent-sdk' ? '/opt/app/daemon-runtime/package/node_modules/@qoder-ai/qoder-agent-sdk' : null
      ),
      isProviderConnected: () => false,
    });

    const missingCli = await detectInstalledAgents({ deps: makeDeps([]) });
    expect(missingCli['qoder-sdk']?.installed).toBe(false);
    expect(missingCli['qoder-sdk']?.installable).toBe(true);

    const localBinCli = await detectInstalledAgents({ deps: makeDeps(['/home/alice/.local/bin/qodercli']) });
    expect(localBinCli['qoder-sdk']?.installed).toBe(true);

    const pathCli = await detectInstalledAgents({
      deps: makeDeps(['/custom/prefix/bin/qodercli'], '/custom/prefix/bin:/usr/bin'),
    });
    expect(pathCli['qoder-sdk']?.installed).toBe(true);
  });
});
