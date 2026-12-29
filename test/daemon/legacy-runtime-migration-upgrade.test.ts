import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonRuntimeManifest } from '../../scripts/daemon-runtime-artifacts.mjs';
import {
  isImcodesMemoryMcpLaunch,
  resolveImcodesMemoryMcpLaunch,
} from '../../src/agent/providers/getDefaultMcpServers.js';
import { IMCODES_MCP_PARENT_PID_ENV } from '../../src/daemon/mcp-stdio-lifecycle.js';
import {
  DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS,
  DAEMON_RUNTIME_FILES_FILENAME,
  canMigrateLegacyCliToUserRuntime,
  resolveLegacyNpmCliFallback,
  resolveUserDaemonRuntimeRoot,
  upgradeBundledDaemonRuntime,
} from '../../src/daemon/daemon-runtime-upgrade.js';
import { runDetachedSwitchTransaction } from '../../src/daemon/daemon-runtime-switch-helper.mjs';
import { resolvePosixDaemonServicePaths } from '../../src/util/posix-daemon-service.js';
import { daemonRuntimeManifestFilename } from '../../shared/desktop-release-manifest.js';

const tempDirs: string[] = [];
const chmodRestore: Array<{ path: string; mode: number }> = [];

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeScopedEnv(homeDir: string, stateDir: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: homeDir,
    IMCODES_HOME: stateDir,
    IMCODES_DEFAULT_HOME: homeDir,
  };
}

function writeLegacySystemdUnit(homeDir: string, env: NodeJS.ProcessEnv, execStart: string): {
  unitPath: string;
  unitName: string;
  originalContent: string;
} {
  const svc = resolvePosixDaemonServicePaths(env);
  const unitPath = join(homeDir, '.config', 'systemd', 'user', svc.systemdUnitName);
  mkdirSync(join(homeDir, '.config', 'systemd', 'user'), { recursive: true });
  const originalContent = [
    '[Unit]',
    'Description=IM.codes Coding Daemon',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
    'Restart=always',
    '',
  ].join('\n');
  writeFileSync(unitPath, originalContent, 'utf8');
  return { unitPath, unitName: svc.systemdUnitName, originalContent };
}

async function buildLocalRuntimeFeed(version: string, osName: 'linux' | 'darwin' = 'linux'): Promise<{
  feedDir: string;
  archivePath: string;
}> {
  const bundleDir = makeTempDir('imcodes-legacy-mig-bundle-');
  const feedDir = makeTempDir('imcodes-legacy-mig-feed-');
  mkdirSync(join(bundleDir, 'bin'), { recursive: true });
  const nodePath = join(bundleDir, 'bin', 'node');
  writeFileSync(nodePath, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });

  for (const rel of DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS) {
    const abs = join(bundleDir, ...rel.split('/'));
    mkdirSync(join(abs, '..'), { recursive: true });
    if (rel === 'package/package.json') {
      writeFileSync(abs, JSON.stringify({ name: 'imcodes', version }, null, 2));
    } else if (rel === 'package/dist/src/index.js') {
      writeFileSync(abs, `if (process.argv.includes('--version')) { console.log('${version}'); process.exit(0); }\n`);
    } else {
      writeFileSync(abs, `// ${rel} (${version})\n`);
    }
  }

  const fileEntries = ['bin/node', ...DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS].map((rel) => {
    const buf = readFileSync(join(bundleDir, ...rel.split('/')));
    return { path: rel, size: buf.length, sha256: sha256(buf), executable: rel === 'bin/node' };
  });
  writeFileSync(
    join(bundleDir, DAEMON_RUNTIME_FILES_FILENAME),
    JSON.stringify({ schemaVersion: 1, files: fileEntries }, null, 2),
  );

  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const target = `${osName}-${arch}` as const;
  const archiveName = `daemon-runtime-${target}.tar.gz`;
  const archivePath = join(feedDir, archiveName);
  execFileSync('tar', ['-czf', archivePath, '-C', bundleDir, '.'], { stdio: 'pipe' });

  const built = await createDaemonRuntimeManifest({
    bundleRoot: bundleDir,
    archivePath,
    os: osName,
    arch,
    nodeVersion: process.version,
    nodeProvider: 'official-node',
    nodeArchive: `node-${process.version}-${osName}-${arch}.tar.gz`,
    nodeArchiveSha256: 'a'.repeat(64),
    buildCommit: 'deadbeef1234',
    buildVersion: version,
  });
  writeFileSync(
    join(feedDir, daemonRuntimeManifestFilename(target)),
    JSON.stringify(built.manifest, null, 2),
    'utf8',
  );
  return { feedDir, archivePath };
}

afterEach(() => {
  while (chmodRestore.length > 0) {
    const entry = chmodRestore.pop()!;
    try { chmodSync(entry.path, entry.mode); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('legacy_npm_cli_missing migration to user daemon-runtime', () => {
  it('routes non-bundled POSIX compiled installs through sh -c with absolute [node, dist/src/index.js] (including spaces)', () => {
    const wrapper = `${IMCODES_MCP_PARENT_PID_ENV}=$PPID exec "$0" "$@"`;
    const nodePath = '/Users/admin/.nvm/versions/node/v22.24.0/bin/node';
    const entryPath = '/Users/admin/.nvm/versions/node/v22.24.0/lib/node_modules/imcodes/dist/src/index.js';
    const spec = resolveImcodesMemoryMcpLaunch({
      platform: 'darwin',
      execPath: nodePath,
      cliEntryPath: entryPath,
      existsSync: (p) => p === entryPath,
      isBundledRuntime: false,
    });
    expect(spec).toEqual({
      command: 'sh',
      args: ['-c', wrapper, nodePath, entryPath, 'memory', 'mcp'],
    });
    expect(isImcodesMemoryMcpLaunch(spec.command, spec.args)).toBe(true);

    const spacedNode = '/opt/my tools/node';
    const spacedEntry = '/opt/my tools/lib/node_modules/imcodes/dist/src/index.js';
    const spaced = resolveImcodesMemoryMcpLaunch({
      platform: 'linux',
      execPath: spacedNode,
      cliEntryPath: spacedEntry,
      existsSync: (p) => p === spacedEntry,
      isBundledRuntime: false,
    });
    expect(spaced).toEqual({
      command: 'sh',
      args: ['-c', wrapper, spacedNode, spacedEntry, 'memory', 'mcp'],
    });
  });

  it('gates migration strictly to legacy_npm_cli_missing + not_running_inside_daemon_runtime', () => {
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'not_running_inside_daemon_runtime',
      fallback: { eligible: false, reason: 'legacy_npm_cli_missing', message: 'missing' },
    })).toBe(true);

    // Eligible global npm install must NEVER be hijacked into user daemon-runtime.
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'not_running_inside_daemon_runtime',
      fallback: {
        eligible: true,
        pkgDir: '/opt/node/lib/node_modules/imcodes',
        prefixDir: '/opt/node',
        nodeBin: '/opt/node/bin/node',
        cliEntry: '/opt/node/lib/node_modules/imcodes/dist/src/cli.js',
      },
    })).toBe(false);

    // Read-only npm prefix and git checkouts must stay blocked.
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'not_running_inside_daemon_runtime',
      fallback: { eligible: false, reason: 'legacy_npm_cli_read_only', message: 'ro', prefixDir: '/usr/local' },
    })).toBe(false);
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'not_running_inside_daemon_runtime',
      fallback: { eligible: false, reason: 'legacy_npm_cli_is_git_checkout', message: 'git' },
    })).toBe(false);
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'no_writable_runtime_root',
      fallback: { eligible: false, reason: 'legacy_npm_cli_missing', message: 'missing' },
    })).toBe(false);
  });

  it('migrates legacy_cli + legacy_npm_cli_missing into writable user daemon-runtime and aligns launcher', async () => {
    const homeDir = makeTempDir('imcodes-mig-home-');
    const stateDir = join(homeDir, '.imcodes');
    const env = makeScopedEnv(homeDir, stateDir);
    const legacyBin = join(makeTempDir('imcodes-mig-sea-'), 'imcodes');
    writeFileSync(legacyBin, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    const { unitPath } = writeLegacySystemdUnit(homeDir, env, `${legacyBin} start --foreground`);
    const { feedDir } = await buildLocalRuntimeFeed('2.5.0', 'linux');

    // Confirm host sees legacy_npm_cli_missing for this isolated SEA-like binary.
    expect(resolveLegacyNpmCliFallback({
      platform: 'linux',
      env,
      execPath: legacyBin,
      userHome: homeDir,
      stateDir,
    })).toMatchObject({ eligible: false, reason: 'legacy_npm_cli_missing' });

    // Without explicit opt-in, legacy_cli still returns fallback_legacy_cli.
    const defaultRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.4.0',
      targetVersion: '2.5.0',
      execPath: legacyBin,
      entryScriptPath: legacyBin,
      env,
      userHome: homeDir,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
    });
    expect(defaultRes).toEqual({
      status: 'fallback_legacy_cli',
      reason: 'not_running_inside_daemon_runtime',
    });

    // With opt-in, migrates cleanly into ~/.imcodes/daemon-runtime and updates launcher.
    const expectedRoot = resolve(resolveUserDaemonRuntimeRoot({ env, userHome: homeDir }));
    const restartCalls: string[] = [];
    const migrated = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.4.0',
      targetVersion: '2.5.0',
      execPath: legacyBin,
      entryScriptPath: legacyBin,
      env,
      userHome: homeDir,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
      restartService: async (ctx) => { restartCalls.push(ctx.targetVersion); },
      healthCheck: async () => {},
    });

    expect(migrated).toMatchObject({
      status: 'upgraded',
      targetVersion: '2.5.0',
      runtimeRoot: expectedRoot,
      writableRootKind: 'user_fallback',
      rolledBack: false,
    });
    expect(restartCalls).toEqual(['2.5.0']);
    const currentLink = join(expectedRoot, 'current');
    expect(lstatSync(currentLink).isSymbolicLink()).toBe(true);
    expect(resolve(join(expectedRoot, 'current'), '..', readlinkSync(currentLink)))
      .toBe(join(expectedRoot, 'releases', '2.5.0'));
    const updatedUnit = readFileSync(unitPath, 'utf8');
    expect(updatedUnit).toContain(join(currentLink, 'bin', 'node'));
    expect(updatedUnit).toContain(join(currentLink, 'package', 'dist', 'src', 'index.js'));
  });

  it('rolls back current pointer and restores exact original launcher when migration verification fails', async () => {
    const homeDir = makeTempDir('imcodes-mig-rb-home-');
    const stateDir = join(homeDir, '.imcodes');
    const env = makeScopedEnv(homeDir, stateDir);
    const legacyBin = join(makeTempDir('imcodes-mig-rb-sea-'), 'imcodes');
    writeFileSync(legacyBin, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    const { unitPath, originalContent } = writeLegacySystemdUnit(homeDir, env, `${legacyBin} start --foreground`);
    const { feedDir } = await buildLocalRuntimeFeed('2.6.0', 'linux');
    const expectedRoot = resolve(resolveUserDaemonRuntimeRoot({ env, userHome: homeDir }));
    const restartVersions: string[] = [];

    const result = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.4.0',
      targetVersion: '2.6.0',
      execPath: legacyBin,
      entryScriptPath: legacyBin,
      env,
      userHome: homeDir,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
      restartService: async (ctx) => { restartVersions.push(ctx.targetVersion); },
      healthCheck: async (ctx) => {
        if (ctx.phase === 'post_restart') {
          throw new Error('simulated_post_restart_failure');
        }
      },
    });

    expect(result).toMatchObject({
      status: 'rolled_back',
      targetVersion: '2.6.0',
      previousVersion: '2.4.0',
      runtimeRoot: expectedRoot,
      rolledBack: true,
      rollbackVerified: true,
      reason: 'simulated_post_restart_failure',
    });
    expect(restartVersions).toEqual(['2.6.0', '2.4.0']);
    expect(readFileSync(unitPath, 'utf8')).toBe(originalContent);
    expect(existsSync(join(expectedRoot, 'current'))).toBe(false);
  });

  it('restores launcher and invokes rollback restart in detached switch transaction even when wasRunning is false', () => {
    const homeDir = makeTempDir('imcodes-mig-det-home-');
    const stateDir = join(homeDir, '.imcodes');
    const runtimeRoot = join(stateDir, 'daemon-runtime');
    const stagedReleaseDir = join(runtimeRoot, 'releases', '2.7.0');
    const env = makeScopedEnv(homeDir, stateDir);
    mkdirSync(join(stagedReleaseDir, 'bin'), { recursive: true });
    mkdirSync(join(stagedReleaseDir, 'package', 'dist', 'src'), { recursive: true });
    writeFileSync(join(stagedReleaseDir, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '2.7.0' }));
    writeFileSync(join(stagedReleaseDir, 'bin', 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(stagedReleaseDir, 'package', 'dist', 'src', 'index.js'), '// stub\n');

    const { unitPath, originalContent } = writeLegacySystemdUnit(homeDir, env, '/usr/local/bin/imcodes start --foreground');
    const scriptDir = makeTempDir('imcodes-mig-det-script-');
    const resultFile = join(scriptDir, 'switch-result.json');
    const markerFile = join(scriptDir, 'rollback-ran');
    const ok = runDetachedSwitchTransaction({
      platform: 'linux',
      runtimeRoot,
      stagedReleaseDir,
      previousTarget: null,
      previousVersion: '2.4.0',
      targetVersion: '2.7.0',
      stateDir,
      keepTargets: [stagedReleaseDir],
      targetNodePath: join(runtimeRoot, 'current', 'bin', 'node'),
      targetEntryPath: join(runtimeRoot, 'current', 'package', 'dist', 'src', 'index.js'),
      wasRunning: false,
      systemdUnitPath: unitPath,
      restartCommand: 'exit 1',
      rollbackRestartCommand: `touch ${JSON.stringify(markerFile)} && exit 0`,
      launchTargetSpec: {
        kind: 'systemd',
        filePath: unitPath,
        execStart: `${join(runtimeRoot, 'current', 'bin', 'node')} ${join(runtimeRoot, 'current', 'package', 'dist', 'src', 'index.js')} start --foreground`,
      },
      healthCheckTimeoutMs: 500,
      settleMs: 100,
      logFile: join(scriptDir, 'switch.log'),
      resultFile,
    });

    expect(ok).toBe(false);
    expect(existsSync(markerFile)).toBe(true);
    expect(readFileSync(unitPath, 'utf8')).toBe(originalContent);
    expect(existsSync(join(runtimeRoot, 'current'))).toBe(false);
  });

  it('keeps dev_symlink_exempt blocked, degrades cleanly on not_published, and blocks read-only user root', async () => {
    const repoDir = makeTempDir('imcodes-mig-git-');
    execFileSync('git', ['init', '-q', repoDir]);
    const devEntry = join(repoDir, 'dist', 'src', 'index.js');
    mkdirSync(join(repoDir, 'dist', 'src'), { recursive: true });
    writeFileSync(devEntry, '// dev\n');
    const homeDir = makeTempDir('imcodes-mig-neg-home-');
    const stateDir = join(homeDir, '.imcodes');
    const env = makeScopedEnv(homeDir, stateDir);
    const { feedDir } = await buildLocalRuntimeFeed('2.8.0', 'linux');

    const devRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.4.0',
      targetVersion: '2.8.0',
      execPath: process.execPath,
      entryScriptPath: devEntry,
      env,
      userHome: homeDir,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
    });
    expect(devRes).toMatchObject({ status: 'blocked', reason: 'dev_symlink_exempt' });

    const emptyFeed = makeTempDir('imcodes-mig-empty-feed-');
    const legacyBin = join(makeTempDir('imcodes-mig-neg-sea-'), 'imcodes');
    writeFileSync(legacyBin, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    const notPublished = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.4.0',
      targetVersion: '2.8.0',
      execPath: legacyBin,
      entryScriptPath: legacyBin,
      env,
      userHome: homeDir,
      source: { kind: 'local', dir: emptyFeed },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
    });
    expect(notPublished).toEqual({
      status: 'fallback_legacy_cli',
      reason: 'daemon_runtime_not_published',
    });
    expect(existsSync(join(stateDir, 'daemon-runtime', 'current'))).toBe(false);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roHome = makeTempDir('imcodes-mig-ro-home-');
      const roState = join(roHome, '.imcodes');
      mkdirSync(roState, { mode: 0o555 });
      chmodRestore.push({ path: roState, mode: 0o755 });
      const roRes = await upgradeBundledDaemonRuntime({
        platform: 'linux',
        currentVersion: '2.4.0',
        targetVersion: '2.8.0',
        execPath: legacyBin,
        entryScriptPath: legacyBin,
        env: makeScopedEnv(roHome, roState),
        userHome: roHome,
        source: { kind: 'local', dir: feedDir },
        allowLegacyCliFallback: true,
        allowLegacyMigrationToUserRuntime: true,
      });
      expect(roRes).toMatchObject({ status: 'blocked', reason: 'no_writable_runtime_root' });
    }
  });
});
