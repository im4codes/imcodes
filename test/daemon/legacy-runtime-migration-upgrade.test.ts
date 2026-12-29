import { execFileSync, spawn } from 'node:child_process';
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonRuntimeManifest } from '../../scripts/daemon-runtime-artifacts.mjs';
import {
  IMCODES_MEMORY_MCP_POSIX_SHELL,
  isImcodesMemoryMcpLaunch,
  resolveImcodesMemoryMcpLaunch,
} from '../../src/agent/providers/getDefaultMcpServers.js';
import { IMCODES_MCP_PARENT_PID_ENV } from '../../src/daemon/mcp-stdio-lifecycle.js';
import {
  DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS,
  DAEMON_RUNTIME_FILES_FILENAME,
  DaemonRuntimeHandoffDeferredError,
  canMigrateLegacyCliToUserRuntime,
  launchDetachedDaemonRuntimeSwitchRunner,
  resolveLegacyNpmCliFallback,
  resolveUserDaemonRuntimeRoot,
  upgradeBundledDaemonRuntime,
} from '../../src/daemon/daemon-runtime-upgrade.js';
import {
  extractWindowsTaskExec,
  prepareServiceLaunchTarget,
  restoreServiceLaunchTarget,
  updateLaunchdProgramArgsPlist,
  updateWindowsTaskExecXml,
} from '../../src/daemon/daemon-runtime-switch-helper.mjs';
import { selectManagedMacosLaunchAgent } from '../../src/util/macos-launch-agent.js';
import { resolvePosixDaemonServicePaths } from '../../src/util/posix-daemon-service.js';
import { windowsDaemonScheduledTaskXml } from '../../src/util/windows-launch-artifacts.js';
import { daemonRuntimeManifestFilename } from '../../shared/desktop-release-manifest.js';

const tempDirs: string[] = [];
const chmodRestore: Array<{ path: string; mode: number }> = [];
const spawnedPids: number[] = [];

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const SWITCH_HELPER_SRC = join(REPO_ROOT, 'src', 'daemon', 'daemon-runtime-switch-helper.mjs');
const LOCK_IDENTITY_SRC = join(REPO_ROOT, 'src', 'daemon', 'daemon-lock-identity.mjs');
const LOCK_IDENTITY_URL = new URL('../../src/daemon/daemon-lock-identity.mjs', import.meta.url).href;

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

function writeArgvRecordingLegacyBinary(binPath: string, stateDir: string, version: string, argvLogPath: string): void {
  const statusPath = join(stateDir, 'daemon-runtime.json');
  const lockPath = join(stateDir, 'daemon.lock.json');
  const pidPath = join(stateDir, 'daemon.pid');
  const socketPath = join(stateDir, 'daemon.sock');
  const writer = [
    "const fs=require('fs');",
    'const [pRaw, argvJson] = process.argv.slice(1);',
    'const p = Number(pRaw);',
    'const s = Date.now();',
    `fs.appendFileSync(${JSON.stringify(argvLogPath)}, argvJson + '\\n');`,
    `(async()=>{const {probeProcessStartToken}=await import(${JSON.stringify(LOCK_IDENTITY_URL)});`,
    'const startToken=probeProcessStartToken(p);',
    "if(!startToken)throw new Error('probeProcessStartToken_failed');",
    `fs.writeFileSync(${JSON.stringify(statusPath)}, JSON.stringify({pid:p,startedAt:s,updatedAt:s,restartCount:1,version:${JSON.stringify(version)}}));`,
    `fs.writeFileSync(${JSON.stringify(lockPath)}, JSON.stringify({version:1,pid:p,startToken,acquiredAt:s,socketPath:${JSON.stringify(socketPath)},sessionIds:[],residualResources:[]}));`,
    '})().catch((err)=>{console.error(err);process.exit(1);});',
  ].join('');
  writeFileSync(
    binPath,
    `#!/bin/sh
if [ "$1" != "start" ]; then
  echo "SEA_CANNOT_RUN_JS:$*" >&2
  exit 99
fi
ARGS_JSON=$(${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@")
sleep 20 >/dev/null 2>&1 &
PID=$!
echo "$PID" > ${JSON.stringify(pidPath)}
${JSON.stringify(process.execPath)} -e ${JSON.stringify(writer)} "$PID" "$ARGS_JSON"
wait "$PID"
`,
    { mode: 0o755 },
  );
}

function writeFakeDaemonIdentity(stateDir: string, version: string): { pid: number; stop: () => void } {
  mkdirSync(stateDir, { recursive: true });
  const child = execFileSync('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).trim();
  const pid = Number(child);
  spawnedPids.push(pid);
  const s = Date.now();
  const nodeScript = [
    "const fs=require('fs');",
    `(async()=>{const {probeProcessStartToken}=await import(${JSON.stringify(LOCK_IDENTITY_URL)});`,
    `const startToken=probeProcessStartToken(${pid});`,
    `fs.writeFileSync(${JSON.stringify(join(stateDir, 'daemon.pid'))}, String(${pid}));`,
    `fs.writeFileSync(${JSON.stringify(join(stateDir, 'daemon-runtime.json'))}, JSON.stringify({pid:${pid},startedAt:${s},updatedAt:${s},restartCount:1,version:${JSON.stringify(version)}}));`,
    `fs.writeFileSync(${JSON.stringify(join(stateDir, 'daemon.sock'))}, '');`,
    `fs.writeFileSync(${JSON.stringify(join(stateDir, 'daemon.lock.json'))}, JSON.stringify({version:1,pid:${pid},startToken,acquiredAt:${s},socketPath:${JSON.stringify(join(stateDir, 'daemon.sock'))},sessionIds:[],residualResources:[]}));`,
    '})();',
  ].join('');
  execFileSync(process.execPath, ['-e', nodeScript], { stdio: 'pipe' });
  return {
    pid,
    stop: () => {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    },
  };
}

function makeFakeNpmGlobalPrefix(prefixDir: string, version = '1.0.0'): {
  prefixDir: string;
  pkgDir: string;
  indexEntry: string;
  cliEntry: string;
  binLink: string;
} {
  const pkgDir = join(prefixDir, 'lib', 'node_modules', 'imcodes');
  const binDir = join(prefixDir, 'bin');
  mkdirSync(join(pkgDir, 'dist', 'src'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'imcodes', version }, null, 2));
  const indexEntry = join(pkgDir, 'dist', 'src', 'index.js');
  const cliEntry = join(pkgDir, 'dist', 'src', 'cli.js');
  writeFileSync(indexEntry, '// index\n');
  writeFileSync(cliEntry, '// cli\n');
  const binLink = join(binDir, 'imcodes');
  symlinkSync(cliEntry, binLink);
  return { prefixDir, pkgDir, indexEntry, cliEntry, binLink };
}

async function buildLocalRuntimeFeed(
  version: string,
  osName: 'linux' | 'darwin' = 'linux',
  options: { includeHelpers?: boolean; entryScriptBody?: string } = {},
): Promise<{ feedDir: string; archivePath: string }> {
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
      writeFileSync(
        abs,
        options.entryScriptBody
          ?? `if (process.argv.includes('--version')) { console.log('${version}'); process.exit(0); }\n`,
      );
    } else {
      writeFileSync(abs, `// ${rel} (${version})\n`);
    }
  }

  const extraPaths: string[] = [];
  if (options.includeHelpers !== false) {
    const daemonDir = join(bundleDir, 'package', 'dist', 'src', 'daemon');
    mkdirSync(daemonDir, { recursive: true });
    writeFileSync(join(daemonDir, 'daemon-runtime-switch-helper.mjs'), readFileSync(SWITCH_HELPER_SRC));
    writeFileSync(join(daemonDir, 'daemon-lock-identity.mjs'), readFileSync(LOCK_IDENTITY_SRC));
    extraPaths.push(
      'package/dist/src/daemon/daemon-runtime-switch-helper.mjs',
      'package/dist/src/daemon/daemon-lock-identity.mjs',
    );
  }

  const fileEntries = ['bin/node', ...DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS, ...extraPaths].map((rel) => {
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

function makeLocalSwitchRunnerExecutor(capturedCommands: Array<{ cmd: string; args: readonly string[] }>) {
  return async (cmd: string, args: readonly string[]) => {
    capturedCommands.push({ cmd, args: [...args] });
    // Extract --setenv=K=V and trailing [node, script, config] from systemd-run args,
    // executing the exact releaseDir node binary directly (no user systemd dbus in test env).
    const childEnv: NodeJS.ProcessEnv = {};
    let idx = 0;
    for (; idx < args.length; idx += 1) {
      const a = args[idx]!;
      if (a.startsWith('--setenv=')) {
        const eq = a.indexOf('=', '--setenv='.length);
        if (eq > 0) childEnv[a.slice('--setenv='.length, eq)] = a.slice(eq + 1);
      } else if (!a.startsWith('-')) {
        break;
      }
    }
    const runnerNode = args[idx]!;
    const runnerArgs = args.slice(idx + 1);
    const child = spawn(runnerNode, runnerArgs, {
      detached: true,
      stdio: 'ignore',
      env: childEnv,
    });
    child.unref();
    return { stdout: '', stderr: '' };
  };
}

function waitForJsonFile(filePath: string, timeoutMs = 15_000): Record<string, unknown> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      } catch {
        // retry while writer finishes
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

afterEach(() => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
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
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: ['-c', wrapper, nodePath, entryPath, 'memory', 'mcp'],
    });
    expect(isImcodesMemoryMcpLaunch(spec.command, spec.args)).toBe(true);

    const spacedNode = '/opt/my tools/node';
    const spacedEntry = '/opt/my tools/lib/node_modules/imcodes/dist/src/index.js';
    expect(resolveImcodesMemoryMcpLaunch({
      platform: 'linux',
      execPath: spacedNode,
      cliEntryPath: spacedEntry,
      existsSync: (p) => p === spacedEntry,
      isBundledRuntime: false,
    })).toEqual({
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: ['-c', wrapper, spacedNode, spacedEntry, 'memory', 'mcp'],
    });
  });

  it.runIf(process.platform === 'linux')('[P0-1] detachedHandoff migrates a non-Node SEA binary with no old sidecars and spaces in paths using releaseDir Node & helpers', async () => {
    const base = makeTempDir('imcodes mig space ');
    const homeDir = join(base, 'home dir');
    const stateDir = join(homeDir, '.imcodes');
    const seaDir = join(base, 'sea bin dir');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(seaDir, { recursive: true });
    const env = makeScopedEnv(homeDir, stateDir);
    const legacyBin = join(seaDir, 'imcodes');
    const argvLog = join(base, 'argv.log');
    writeArgvRecordingLegacyBinary(legacyBin, stateDir, '2.4.0', argvLog);

    const startLine = [
      "if (process.argv.includes('--version')) { console.log('2.5.0'); process.exit(0); }",
      "if (process.argv.includes('start')) {",
      "  const fs = require('fs'); const path = require('path');",
      "  const st = process.env.IMCODES_HOME;",
      "  const s = Date.now();",
      `  const { probeProcessStartToken } = await import(${JSON.stringify(LOCK_IDENTITY_URL)});`,
      '  const startToken = probeProcessStartToken(process.pid);',
      "  fs.writeFileSync(path.join(st, 'daemon.pid'), String(process.pid));",
      "  fs.writeFileSync(path.join(st, 'daemon.sock'), '');",
      "  fs.writeFileSync(path.join(st, 'daemon-runtime.json'), JSON.stringify({ pid: process.pid, startedAt: s, updatedAt: s, restartCount: 1, version: '2.5.0' }));",
      "  fs.writeFileSync(path.join(st, 'daemon.lock.json'), JSON.stringify({ version: 1, pid: process.pid, startToken, acquiredAt: s, socketPath: path.join(st, 'daemon.sock'), sessionIds: [], residualResources: [] }));",
      '  setTimeout(() => process.exit(0), 20_000);',
      '}',
    ].join('\n');
    const { feedDir } = await buildLocalRuntimeFeed('2.5.0', 'linux', {
      includeHelpers: true,
      entryScriptBody: `(async()=>{\n${startLine}\n})();\n`,
    });

    // No sidecars exist near legacyBin!
    expect(existsSync(join(seaDir, 'daemon-runtime-switch-helper.mjs'))).toBe(false);

    const launchedCmds: Array<{ cmd: string; args: readonly string[] }> = [];
    const res = await upgradeBundledDaemonRuntime({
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
      detachedHandoff: true,
      requireIsolatedHost: true,
      wasRunning: true,
      switchRunnerHostExecutor: makeLocalSwitchRunnerExecutor(launchedCmds),
      healthCheckTimeoutMs: 10_000,
      settleMs: 100,
    });

    expect(res.status, JSON.stringify(res)).toBe('upgraded');
    if (res.status !== 'upgraded') return;
    expect(launchedCmds).toHaveLength(1);
    expect(launchedCmds[0]!.cmd).toBe('systemd-run');
    expect(launchedCmds[0]!.args).toContain(join(res.releaseDir, 'bin', 'node'));
    expect(launchedCmds[0]!.args).not.toContain(legacyBin);
    expect(res.writableRootKind).toBe('user_fallback');
    expect(res.detachedResultFile).toBeTruthy();

    const cfg = JSON.parse(readFileSync(join(res.detachedScriptDir!, 'runtime-upgrade.json'), 'utf8')) as {
      previousProcess?: { executable: string; args: string[]; version?: string };
    };
    expect(cfg.previousProcess).toEqual({
      executable: legacyBin,
      args: ['start', '--foreground'],
      version: '2.4.0',
    });

    const outcome = waitForJsonFile(res.detachedResultFile!, 15_000);
    if (typeof outcome.pid === 'number') spawnedPids.push(outcome.pid);
    expect(outcome).toMatchObject({ status: 'ok', targetVersion: '2.5.0' });
    expect(lstatSync(res.currentLink).isSymbolicLink()).toBe(true);
    expect(resolve(res.runtimeRoot, readlinkSync(res.currentLink))).toBe(res.releaseDir);
  });

  it('[P0-2] aligns macOS standalone LaunchAgent (Program + ProgramArguments), rejects unverified plists, and handles Windows task XML backup/restore', async () => {
    const homeDir = makeTempDir('imcodes-mig-mac-');
    const stateDir = join(homeDir, '.imcodes');
    const launchAgentsDir = join(homeDir, 'Library', 'LaunchAgents');
    mkdirSync(launchAgentsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const env = makeScopedEnv(homeDir, stateDir);
    const seaBin = join(makeTempDir('imcodes-mig-mac-sea-'), 'imcodes');
    writeFileSync(seaBin, '#!/bin/sh\necho mac-sea\n', { mode: 0o755 });

    const plistPath = join(launchAgentsDir, 'imcodes.daemon.plist');
    const originalPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>imcodes.daemon</string>
  <key>Program</key>
  <string>${seaBin}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${seaBin}</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>`;
    writeFileSync(plistPath, originalPlist, 'utf8');

    // Ownership checks: recognized when matching running standalone binary & registered.
    expect(selectManagedMacosLaunchAgent({
      home: homeDir,
      stateDir,
      expectedExecutable: seaBin,
      registered: () => true,
    })).toBe(plistPath);
    // Unregistered or wrong binary still rejected.
    expect(selectManagedMacosLaunchAgent({
      home: homeDir,
      stateDir,
      expectedExecutable: seaBin,
      registered: () => false,
    })).toBeUndefined();
    expect(selectManagedMacosLaunchAgent({
      home: homeDir,
      stateDir,
      expectedExecutable: '/other/imcodes',
      registered: () => true,
    })).toBeUndefined();

    // Non-migration callers (expectedExecutable omitted) must NOT match non-existent standalone /.../imcodes.
    const missingPlistDir = makeTempDir('imcodes-mig-mac-missing-');
    const missingLaDir = join(missingPlistDir, 'Library', 'LaunchAgents');
    mkdirSync(missingLaDir, { recursive: true });
    writeFileSync(
      join(missingLaDir, 'imcodes.daemon.plist'),
      originalPlist.replaceAll(seaBin, '/nonexistent/path/imcodes'),
      'utf8',
    );
    expect(selectManagedMacosLaunchAgent({
      home: missingPlistDir,
      stateDir: join(missingPlistDir, '.imcodes'),
      registered: () => true,
    })).toBeUndefined();

    // Another legitimate Node + imcodes install plist must NOT be selected when migrating standalone seaBin.
    const otherInstallDir = makeTempDir('imcodes-mig-mac-other-');
    const otherLaDir = join(otherInstallDir, 'Library', 'LaunchAgents');
    mkdirSync(otherLaDir, { recursive: true });
    const otherEntry = join(otherInstallDir, 'lib', 'node_modules', 'imcodes', 'dist', 'src', 'index.js');
    mkdirSync(join(otherInstallDir, 'lib', 'node_modules', 'imcodes', 'dist', 'src'), { recursive: true });
    writeFileSync(otherEntry, '// other\n');
    const otherNode = join(otherInstallDir, 'node');
    writeFileSync(otherNode, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0]));
    chmodSync(otherNode, 0o755);
    writeFileSync(
      join(otherLaDir, 'imcodes.daemon.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>imcodes.daemon</string>
  <key>ProgramArguments</key><array>
    <string>${otherNode}</string>
    <string>${otherEntry}</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
</dict></plist>`,
      'utf8',
    );
    expect(selectManagedMacosLaunchAgent({
      home: otherInstallDir,
      stateDir: join(otherInstallDir, '.imcodes'),
      expectedExecutable: seaBin,
      registered: () => true,
    })).toBeUndefined();

    // updateLaunchdProgramArgsPlist keeps BOTH Program and ProgramArguments synced.
    const nextNode = '/Users/k/.imcodes/daemon-runtime/current/bin/node';
    const nextEntry = '/Users/k/.imcodes/daemon-runtime/current/package/dist/src/index.js';
    const updatedPlist = updateLaunchdProgramArgsPlist(originalPlist, [nextNode, nextEntry, 'start', '--foreground']);
    expect(updatedPlist).toContain(`<key>Program</key>\n  <string>${nextNode}</string>`);
    expect(updatedPlist).toContain(`<string>${nextEntry}</string>`);
    expect(updatedPlist).not.toContain(seaBin);

    // Full darwin migration rollback restores BOTH Program and ProgramArguments verbatim.
    const { feedDir } = await buildLocalRuntimeFeed('2.5.0', 'darwin');
    const rbRes = await upgradeBundledDaemonRuntime({
      platform: 'darwin',
      currentVersion: '2.4.0',
      targetVersion: '2.5.0',
      execPath: seaBin,
      entryScriptPath: seaBin,
      env,
      userHome: homeDir,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
      launchAgentRegistered: () => true,
      restartService: async () => {},
      healthCheck: async (ctx) => {
        if (ctx.phase === 'post_restart') throw new Error('darwin_health_fail');
      },
    });
    expect(rbRes).toMatchObject({ status: 'rolled_back', rolledBack: true, rollbackVerified: true });
    expect(readFileSync(plistPath, 'utf8')).toBe(originalPlist);

    // Unverified LaunchAgent blocks cleanly BEFORE touching `current`.
    const blockedRes = await upgradeBundledDaemonRuntime({
      platform: 'darwin',
      currentVersion: '2.4.0',
      targetVersion: '2.5.0',
      execPath: seaBin,
      entryScriptPath: seaBin,
      env,
      userHome: homeDir,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
      launchAgentRegistered: () => false,
    });
    expect(blockedRes).toMatchObject({ status: 'blocked', reason: 'launcher_alignment_unavailable' });
    expect(existsSync(join(stateDir, 'daemon-runtime', 'current'))).toBe(false);

    // Windows task XML backup & restore + unverified action guard.
    const winXml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2">
  <Actions>
    <Exec>
      <Command>C:\\Program Files\\IM.codes\\imcodes.exe</Command>
      <Arguments>start --foreground</Arguments>
    </Exec>
  </Actions>
</Task>`;
    const updatedWinXml = updateWindowsTaskExecXml(winXml, {
      command: 'C:\\Users\\u\\.imcodes\\daemon-runtime\\current\\node.exe',
      arguments: '"C:\\Users\\u\\.imcodes\\daemon-runtime\\current\\package\\dist\\src\\index.js" start --foreground',
    });
    expect(extractWindowsTaskExec(updatedWinXml)).toEqual({
      command: 'C:\\Users\\u\\.imcodes\\daemon-runtime\\current\\node.exe',
      arguments: '"C:\\Users\\u\\.imcodes\\daemon-runtime\\current\\package\\dist\\src\\index.js" start --foreground',
    });
    const fakeSchtasksDir = makeTempDir('imcodes-win-schtasks-');
    const capturedLog = join(fakeSchtasksDir, 'calls.log');
    const fakeSchtasks = join(fakeSchtasksDir, 'schtasks');
    writeFileSync(
      fakeSchtasks,
      `#!/bin/sh
echo "$*" >> ${JSON.stringify(capturedLog)}
exit 0
`,
      { mode: 0o755 },
    );
    const restoreFile = join(fakeSchtasksDir, 'daemon-task-restore.xml');
    const backup = prepareServiceLaunchTarget({
      kind: 'windows_task_xml',
      taskName: 'IMCodesDaemon',
      filePath: restoreFile,
      existingXml: winXml,
      command: 'C:\\Users\\u\\.imcodes\\daemon-runtime\\current\\node.exe',
      arguments: '"C:\\Users\\u\\.imcodes\\daemon-runtime\\current\\package\\dist\\src\\index.js" start --foreground',
      schtasksExe: fakeSchtasks,
    });
    expect(backup).toMatchObject({ kind: 'windows_task_xml', taskName: 'IMCodesDaemon', existed: true });
    expect(restoreServiceLaunchTarget(backup)).toBe(true);
    const calls = readFileSync(capturedLog, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('/Create /TN IMCodesDaemon /XML');
    expect(calls[1]).toContain('/Create /TN IMCodesDaemon /XML');

    // Direct test of launchDetachedDaemonRuntimeSwitchRunner rejecting unaligned legacyMigration before writing config.
    const unalignedScriptDir = makeTempDir('imcodes-unaligned-runner-');
    await expect(launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: unalignedScriptDir,
      platform: 'darwin',
      runtimeRoot: join(stateDir, 'daemon-runtime'),
      stagedReleaseDir: join(stateDir, 'daemon-runtime', 'releases', '2.5.0'),
      targetVersion: '2.5.0',
      stateDir,
      homeDir,
      env,
      keepTargets: [],
      legacyMigration: true,
      expectedLegacyExecutable: seaBin,
      launchAgentRegistered: () => false,
    })).rejects.toThrow(DaemonRuntimeHandoffDeferredError);
    expect(existsSync(join(unalignedScriptDir, 'runtime-upgrade.json'))).toBe(false);
  });

  it('[P0-2] residual Windows daemon-watchdog.cmd does not bypass task XML inspection (blocks mismatched direct task)', async () => {
    const winHome = makeTempDir('imcodes-win-res2-home-');
    const winState = join(winHome, '.imcodes');
    mkdirSync(winState, { recursive: true });
    writeFileSync(join(winState, 'daemon-watchdog.cmd'), '@echo stale\r\n', 'utf8');
    const mismatchXml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2"><Actions><Exec>
  <Command>C:\\Other\\other-imcodes.exe</Command>
  <Arguments>start --foreground</Arguments>
</Exec></Actions></Task>`;
    let queried = false;
    await expect(launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: makeTempDir('imcodes-win-res2-script-'),
      platform: 'win32',
      runtimeRoot: join(winState, 'daemon-runtime'),
      stagedReleaseDir: join(winState, 'daemon-runtime', 'releases', '2.5.0'),
      targetVersion: '2.5.0',
      stateDir: winState,
      homeDir: winHome,
      env: { ...makeScopedEnv(winHome, winState), USERPROFILE: winHome },
      keepTargets: [],
      legacyMigration: true,
      expectedLegacyExecutable: 'C:\\Legacy\\imcodes.exe',
      windowsTaskInspector: () => {
        queried = true;
        return { exists: true, xml: mismatchXml };
      },
    })).rejects.toThrow(DaemonRuntimeHandoffDeferredError);
    expect(queried).toBe(true);
  });

  it('[Round 4 P0-1] matches real windowsDaemonScheduledTaskXml wscript.exe launcher and rejects prefix/other/rogue-wscript mismatches', async () => {
    const base = makeTempDir('imcodes win task space ');
    const winHome = join(base, 'home dir');
    const winState = join(winHome, '.imcodes');
    mkdirSync(winState, { recursive: true });
    const watchdogPath = join(winState, 'daemon-watchdog.cmd');
    const vbsPath = join(winState, 'daemon-launcher.vbs');
    const logPath = join(winState, 'watchdog.log');
    writeFileSync(watchdogPath, '@echo watchdog\r\n', 'utf8');
    writeFileSync(vbsPath, "' launcher\r\n", 'utf8');
    const env = { ...makeScopedEnv(winHome, winState), USERPROFILE: winHome };

    const generatedXml = windowsDaemonScheduledTaskXml(
      {
        nodeExe: 'C:\\Legacy\\node.exe',
        imcodesScript: 'C:\\Legacy\\index.js',
        watchdogPath,
        vbsPath,
        logPath,
      },
      'TESTHOST\\tester',
    );
    const makeWrapXml = (command: string, args: string) => `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2"><Actions><Exec>
  <Command>${command}</Command>
  <Arguments>${args}</Arguments>
</Exec></Actions></Task>`;

    const runCase = async (xml: string, expectedLegacyExecutable = 'C:\\Legacy\\imcodes.exe') => {
      const scriptDir = makeTempDir('imcodes-win-case-script-');
      await launchDetachedDaemonRuntimeSwitchRunner({
        scriptDir,
        platform: 'win32',
        runtimeRoot: join(winState, 'daemon-runtime'),
        stagedReleaseDir: join(winState, 'daemon-runtime', 'releases', '2.5.0'),
        targetVersion: '2.5.0',
        stateDir: winState,
        homeDir: winHome,
        env,
        keepTargets: [],
        nodeExe: process.execPath,
        helperSourcePaths: { switchHelper: SWITCH_HELPER_SRC, lockIdentity: LOCK_IDENTITY_SRC },
        legacyMigration: true,
        expectedLegacyExecutable,
        windowsTaskInspector: () => ({ exists: true, xml }),
        spawnRunner: () => {},
      });
      return JSON.parse(readFileSync(join(scriptDir, 'runtime-upgrade.json'), 'utf8')) as {
        launchTargetSpec: { kind: string };
      };
    };

    const expectRejected = async (xml: string) => {
      const scriptDir = makeTempDir('imcodes-win-rej-script-');
      await expect(launchDetachedDaemonRuntimeSwitchRunner({
        scriptDir,
        platform: 'win32',
        runtimeRoot: join(winState, 'daemon-runtime'),
        stagedReleaseDir: join(winState, 'daemon-runtime', 'releases', '2.5.0'),
        targetVersion: '2.5.0',
        stateDir: winState,
        homeDir: winHome,
        env,
        keepTargets: [],
        nodeExe: process.execPath,
        helperSourcePaths: { switchHelper: SWITCH_HELPER_SRC, lockIdentity: LOCK_IDENTITY_SRC },
        legacyMigration: true,
        expectedLegacyExecutable: 'C:\\Legacy\\imcodes.exe',
        windowsTaskInspector: () => ({ exists: true, xml }),
        spawnRunner: () => {},
      })).rejects.toThrow(DaemonRuntimeHandoffDeferredError);
      expect(existsSync(join(scriptDir, 'runtime-upgrade.json'))).toBe(false);
    };

    // Real generated XML (bare wscript.exe + &quot;<vbsPath with spaces>&quot;)
    expect((await runCase(generatedXml)).launchTargetSpec.kind).toBe('windows_watchdog');
    // Full system paths with flags and quoted path containing spaces
    expect((await runCase(makeWrapXml('C:\\Windows\\System32\\wscript.exe', `//B //Nologo &quot;${vbsPath}&quot;`))).launchTargetSpec.kind).toBe('windows_watchdog');
    expect((await runCase(makeWrapXml('C:\\Windows\\SysWOW64\\wscript.exe', `&quot;${vbsPath}&quot;`))).launchTargetSpec.kind).toBe('windows_watchdog');
    // Direct watchdogPath without args is accepted; with extra args is rejected
    expect((await runCase(makeWrapXml(watchdogPath, ''))).launchTargetSpec.kind).toBe('windows_watchdog');
    await expectRejected(makeWrapXml(watchdogPath, '--extra'));
    // Prefix collision (.vbs.old), different directory, and rogue non-system wscript.exe are rejected
    await expectRejected(makeWrapXml('wscript.exe', `&quot;${vbsPath}.old&quot;`));
    await expectRejected(makeWrapXml('wscript.exe', '&quot;C:\\Other\\daemon-launcher.vbs&quot;'));
    await expectRejected(makeWrapXml('C:\\Other\\wscript.exe', `&quot;${vbsPath}&quot;`));
    // Residual daemon-watchdog.cmd + direct task matching legacy binary selects windows_task_xml (NOT windows_watchdog)
    expect((await runCase(makeWrapXml('C:\\Legacy\\imcodes.exe', 'start --foreground'))).launchTargetSpec.kind).toBe('windows_task_xml');
  });

  it('[Round 4 P0-2] isolates installs sharing the same Node interpreter across macOS, Linux, and Windows', async () => {
    const base = makeTempDir('imcodes-mig-shared-node-');
    const dirA = join(base, 'install-a', 'imcodes', 'dist', 'src');
    const dirB = join(base, 'install-b', 'imcodes', 'dist', 'src');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const entryA = join(dirA, 'index.js');
    const entryB = join(dirB, 'index.js');
    writeFileSync(entryA, '// install A\n');
    writeFileSync(entryB, '// install B\n');
    const symlinkDirA = join(base, 'symlink-a');
    symlinkSync(join(base, 'install-a', 'imcodes'), symlinkDirA);
    const symlinkEntryA = join(symlinkDirA, 'dist', 'src', 'index.js');

    // macOS LaunchAgent: A->A and symlink->A allowed; A->B and standalone(no entryScript)->Node+script rejected
    const macHome = join(base, 'mac-home');
    const macState = join(macHome, '.imcodes');
    const macLaDir = join(macHome, 'Library', 'LaunchAgents');
    mkdirSync(macLaDir, { recursive: true });
    mkdirSync(macState, { recursive: true });
    const macPlist = join(macLaDir, 'imcodes.daemon.plist');
    const writePlist = (scriptPath: string) => {
      writeFileSync(
        macPlist,
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>imcodes.daemon</string>
  <key>ProgramArguments</key><array>
    <string>${process.execPath}</string>
    <string>${scriptPath}</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
</dict></plist>`,
        'utf8',
      );
    };
    writePlist(entryA);
    expect(selectManagedMacosLaunchAgent({
      home: macHome,
      stateDir: macState,
      expectedExecutable: process.execPath,
      expectedEntryScript: entryA,
      registered: () => true,
    })).toBe(macPlist);
    expect(selectManagedMacosLaunchAgent({
      home: macHome,
      stateDir: macState,
      expectedExecutable: process.execPath,
      registered: () => true,
    })).toBeUndefined();
    writePlist(symlinkEntryA);
    expect(selectManagedMacosLaunchAgent({
      home: macHome,
      stateDir: macState,
      expectedExecutable: process.execPath,
      expectedEntryScript: entryA,
      registered: () => true,
    })).toBe(macPlist);
    writePlist(entryB);
    expect(selectManagedMacosLaunchAgent({
      home: macHome,
      stateDir: macState,
      expectedExecutable: process.execPath,
      expectedEntryScript: entryA,
      registered: () => true,
    })).toBeUndefined();

    // Linux systemd: A->A and symlink->A allowed; A->B and standalone->Node+script blocked without mutating unit or current
    const { feedDir } = await buildLocalRuntimeFeed('2.5.0', 'linux');
    for (const tc of [
      { label: 'exact A', unitScript: entryA, migEntry: entryA, expectStatus: 'upgraded' },
      { label: 'symlink A', unitScript: symlinkEntryA, migEntry: entryA, expectStatus: 'upgraded' },
      { label: 'other B', unitScript: entryB, migEntry: entryA, expectStatus: 'blocked' },
      { label: 'standalone vs Node+script', unitScript: entryA, migEntry: process.execPath, expectStatus: 'blocked' },
    ]) {
      const h = join(base, `linux-${tc.label.replace(/\W+/gu, '-')}`);
      const s = join(h, '.imcodes');
      const e = makeScopedEnv(h, s);
      const unit = writeLegacySystemdUnit(h, e, `${process.execPath} ${tc.unitScript} start --foreground`);
      const res = await upgradeBundledDaemonRuntime({
        platform: 'linux',
        currentVersion: '2.4.0',
        targetVersion: '2.5.0',
        execPath: process.execPath,
        entryScriptPath: tc.migEntry,
        env: e,
        userHome: h,
        source: { kind: 'local', dir: feedDir },
        allowLegacyCliFallback: true,
        allowLegacyMigrationToUserRuntime: true,
        restartService: async () => {},
        healthCheck: async () => {},
      });
      expect(res.status, tc.label).toBe(tc.expectStatus);
      if (tc.expectStatus === 'blocked') {
        expect(res).toMatchObject({ status: 'blocked', reason: 'launcher_alignment_unavailable' });
        expect(readFileSync(unit.unitPath, 'utf8')).toBe(unit.originalContent);
        expect(existsSync(join(s, 'daemon-runtime', 'current'))).toBe(false);
      }
    }

    // Windows direct task XML: nodeExe + A allowed; nodeExe + B and standalone(no entryScript) -> nodeExe + A rejected
    const winHome = join(base, 'win-shared-home');
    const winState = join(winHome, '.imcodes');
    mkdirSync(winState, { recursive: true });
    const winEnv = { ...makeScopedEnv(winHome, winState), USERPROFILE: winHome };
    const winNode = 'C:\\Program Files\\nodejs\\node.exe';
    const winEntryA = 'C:\\InstallA\\node_modules\\imcodes\\dist\\src\\index.js';
    const winEntryB = 'C:\\InstallB\\node_modules\\imcodes\\dist\\src\\index.js';
    const directXml = (entry: string) => `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2"><Actions><Exec>
  <Command>${winNode}</Command>
  <Arguments>&quot;${entry}&quot; start --foreground</Arguments>
</Exec></Actions></Task>`;

    const okWinScript = makeTempDir('imcodes-win-shared-ok-');
    await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: okWinScript,
      platform: 'win32',
      runtimeRoot: join(winState, 'daemon-runtime'),
      stagedReleaseDir: join(winState, 'daemon-runtime', 'releases', '2.5.0'),
      targetVersion: '2.5.0',
      stateDir: winState,
      homeDir: winHome,
      env: winEnv,
      keepTargets: [],
      nodeExe: process.execPath,
      helperSourcePaths: { switchHelper: SWITCH_HELPER_SRC, lockIdentity: LOCK_IDENTITY_SRC },
      legacyMigration: true,
      expectedLegacyExecutable: winNode,
      expectedLegacyEntryScript: winEntryA,
      windowsTaskInspector: () => ({ exists: true, xml: directXml(winEntryA) }),
      spawnRunner: () => {},
    });
    expect(JSON.parse(readFileSync(join(okWinScript, 'runtime-upgrade.json'), 'utf8'))).toMatchObject({
      launchTargetSpec: { kind: 'windows_task_xml' },
    });

    for (const bad of [
      { label: 'B task while migrating A', xml: directXml(winEntryB), expectedEntry: winEntryA },
      { label: 'Node+script task in standalone mode', xml: directXml(winEntryA), expectedEntry: undefined },
    ]) {
      const badScript = makeTempDir('imcodes-win-shared-bad-');
      await expect(launchDetachedDaemonRuntimeSwitchRunner({
        scriptDir: badScript,
        platform: 'win32',
        runtimeRoot: join(winState, 'daemon-runtime'),
        stagedReleaseDir: join(winState, 'daemon-runtime', 'releases', '2.5.0'),
        targetVersion: '2.5.0',
        stateDir: winState,
        homeDir: winHome,
        env: winEnv,
        keepTargets: [],
        nodeExe: process.execPath,
        helperSourcePaths: { switchHelper: SWITCH_HELPER_SRC, lockIdentity: LOCK_IDENTITY_SRC },
        legacyMigration: true,
        expectedLegacyExecutable: winNode,
        expectedLegacyEntryScript: bad.expectedEntry,
        windowsTaskInspector: () => ({ exists: true, xml: bad.xml }),
        spawnRunner: () => {},
      }), bad.label).rejects.toThrow(DaemonRuntimeHandoffDeferredError);
      expect(existsSync(join(badScript, 'runtime-upgrade.json'))).toBe(false);
    }
  });

  it('[P0-1/P0-2] migrates Linux systemd unit matching running executable and restores verbatim on rollback; blocks other installation', async () => {
    const homeDir = makeTempDir('imcodes-mig-sysd-');
    const stateDir = join(homeDir, '.imcodes');
    const env = makeScopedEnv(homeDir, stateDir);
    const seaDir = makeTempDir('imcodes-mig-sysd-sea-');
    const legacyBin = join(seaDir, 'imcodes');
    writeFileSync(legacyBin, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    const { unitPath, originalContent } = writeLegacySystemdUnit(homeDir, env, `${legacyBin} start --foreground`);
    const { feedDir } = await buildLocalRuntimeFeed('2.5.0', 'linux');

    // Success path updates ExecStart to ~/.imcodes/daemon-runtime/current/...
    const okRes = await upgradeBundledDaemonRuntime({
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
      restartService: async () => {},
      healthCheck: async () => {},
    });
    expect(okRes).toMatchObject({ status: 'upgraded', writableRootKind: 'user_fallback', rolledBack: false });
    const currentLink = join(stateDir, 'daemon-runtime', 'current');
    expect(readFileSync(unitPath, 'utf8')).toContain(join(currentLink, 'bin', 'node'));
    expect(readFileSync(unitPath, 'utf8')).toContain(join(currentLink, 'package', 'dist', 'src', 'index.js'));

    // Rollback path restores original unit bytes verbatim and removes newly created current symlink.
    const rbHome = makeTempDir('imcodes-mig-sysd-rb-');
    const rbState = join(rbHome, '.imcodes');
    const rbEnv = makeScopedEnv(rbHome, rbState);
    const rbUnit = writeLegacySystemdUnit(rbHome, rbEnv, `${legacyBin} start --foreground`);
    const rbRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.4.0',
      targetVersion: '2.5.0',
      execPath: legacyBin,
      entryScriptPath: legacyBin,
      env: rbEnv,
      userHome: rbHome,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
      restartService: async () => {},
      healthCheck: async (ctx) => {
        if (ctx.phase === 'post_restart') throw new Error('systemd_health_fail');
      },
    });
    expect(rbRes).toMatchObject({ status: 'rolled_back', rolledBack: true, rollbackVerified: true });
    expect(readFileSync(rbUnit.unitPath, 'utf8')).toBe(rbUnit.originalContent);
    expect(existsSync(join(rbState, 'daemon-runtime', 'current'))).toBe(false);

    // Another legitimate install's systemd unit (/other/imcodes) must be blocked.
    const otherHome = makeTempDir('imcodes-mig-sysd-other-');
    const otherState = join(otherHome, '.imcodes');
    const otherEnv = makeScopedEnv(otherHome, otherState);
    writeLegacySystemdUnit(otherHome, otherEnv, '/other/path/imcodes start --foreground');
    const blockedOther = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.4.0',
      targetVersion: '2.5.0',
      execPath: legacyBin,
      entryScriptPath: legacyBin,
      env: otherEnv,
      userHome: otherHome,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
    });
    expect(blockedOther).toMatchObject({ status: 'blocked', reason: 'launcher_alignment_unavailable' });
    expect(existsSync(join(otherState, 'daemon-runtime', 'current'))).toBe(false);
    expect(originalContent.length).toBeGreaterThan(0);
  });

  it('[P0-2] blocks migration before switching when Linux systemd unit is unmanaged', async () => {
    const homeDir = makeTempDir('imcodes-mig-unmanaged-');
    const stateDir = join(homeDir, '.imcodes');
    const env = makeScopedEnv(homeDir, stateDir);
    const legacyBin = join(makeTempDir('imcodes-mig-unm-sea-'), 'imcodes');
    writeFileSync(legacyBin, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    writeLegacySystemdUnit(homeDir, env, '/usr/bin/custom-other-daemon --serve');
    const { feedDir } = await buildLocalRuntimeFeed('2.5.0', 'linux');

    const res = await upgradeBundledDaemonRuntime({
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
    });
    expect(res).toMatchObject({ status: 'blocked', reason: 'launcher_alignment_unavailable' });
    expect(existsSync(join(stateDir, 'daemon-runtime', 'current'))).toBe(false);
  });

  it.runIf(process.platform === 'linux').each([
    { label: 'no prior current', hasStaleCurrent: false, staleVersion: undefined },
    { label: 'unrelated inactive current (9.9.9)', hasStaleCurrent: true, staleVersion: '9.9.9' },
    { label: 'same-target inactive current (2.6.0)', hasStaleCurrent: true, staleVersion: '2.6.0' },
  ])('[P0-3] real detached rollback restores legacy SEA argv ["start","--foreground"], old version 2.4.0, and pointer ($label)', async ({ hasStaleCurrent, staleVersion }) => {
    const base = makeTempDir('imcodes-mig-rb-real-');
    const homeDir = join(base, 'home');
    const stateDir = join(homeDir, '.imcodes');
    const runtimeRoot = join(stateDir, 'daemon-runtime');
    mkdirSync(stateDir, { recursive: true });
    const env = makeScopedEnv(homeDir, stateDir);

    let staleReleaseDir: string | undefined;
    const staleSentinel = 'stale-untouched-sentinel';
    if (hasStaleCurrent && staleVersion) {
      staleReleaseDir = join(runtimeRoot, 'releases', staleVersion);
      mkdirSync(join(staleReleaseDir, 'package'), { recursive: true });
      writeFileSync(join(staleReleaseDir, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: staleVersion }));
      writeFileSync(join(staleReleaseDir, 'sentinel.txt'), staleSentinel);
      symlinkSync(staleReleaseDir, join(runtimeRoot, 'current'));
    }

    const legacyBin = join(base, 'imcodes');
    const argvLog = join(base, 'rollback-argv.log');
    writeArgvRecordingLegacyBinary(legacyBin, stateDir, '2.4.0', argvLog);
    const oldProc = writeFakeDaemonIdentity(stateDir, '2.4.0');

    // Target 2.6.0 starts cleanly for --version probe, then exits 1 on real `start`.
    const { feedDir } = await buildLocalRuntimeFeed('2.6.0', 'linux', {
      includeHelpers: true,
      entryScriptBody: "if (process.argv.includes('--version')) { console.log('2.6.0'); process.exit(0); }\nprocess.exit(1);\n",
    });

    const launchedCmds: Array<{ cmd: string; args: readonly string[] }> = [];
    const res = await upgradeBundledDaemonRuntime({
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
      detachedHandoff: true,
      requireIsolatedHost: true,
      wasRunning: true,
      switchRunnerHostExecutor: makeLocalSwitchRunnerExecutor(launchedCmds),
      healthCheckTimeoutMs: 4_000,
      settleMs: 100,
    });

    expect(res.status, JSON.stringify(res)).toBe('upgraded');
    if (res.status !== 'upgraded') return;
    expect(launchedCmds).toHaveLength(1);
    expect(launchedCmds[0]!.cmd).toBe('systemd-run');
    expect(launchedCmds[0]!.args).toContain(join(res.releaseDir, 'bin', 'node'));
    expect(launchedCmds[0]!.args).not.toContain(legacyBin);
    const outcome = waitForJsonFile(res.detachedResultFile!, 15_000);
    oldProc.stop();
    expect(outcome.status).toBe('rolled_back');

    // Clean up restored legacy daemon PID if still running.
    try {
      const restoredPid = Number(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim());
      if (Number.isInteger(restoredPid) && restoredPid > 1) spawnedPids.push(restoredPid);
    } catch { /* ignore */ }

    const argvLines = readFileSync(argvLog, 'utf8').trim().split('\n');
    expect(JSON.parse(argvLines[argvLines.length - 1]!)).toEqual(['start', '--foreground']);

    const rtJson = JSON.parse(readFileSync(join(stateDir, 'daemon-runtime.json'), 'utf8')) as { version: string };
    expect(rtJson.version).toBe('2.4.0');

    if (hasStaleCurrent && staleReleaseDir) {
      expect(resolve(runtimeRoot, readlinkSync(join(runtimeRoot, 'current')))).toBe(staleReleaseDir);
      expect(readFileSync(join(staleReleaseDir, 'sentinel.txt'), 'utf8')).toBe(staleSentinel);
    } else {
      expect(existsSync(join(runtimeRoot, 'current'))).toBe(false);
    }
  });

  it('[P0-3] migrates legacy 2.4.0 -> 2.6.0 even when inactive current already references releases/2.6.0 (success path + same-version launcher alignment)', async () => {
    const homeDir = makeTempDir('imcodes-mig-same-');
    const stateDir = join(homeDir, '.imcodes');
    const runtimeRoot = join(stateDir, 'daemon-runtime');
    const existingDir = join(runtimeRoot, 'releases', '2.6.0');
    mkdirSync(join(existingDir, 'package'), { recursive: true });
    writeFileSync(join(existingDir, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '2.6.0' }));
    writeFileSync(join(existingDir, 'sentinel.txt'), 'keep-me');
    symlinkSync(existingDir, join(runtimeRoot, 'current'));

    const env = makeScopedEnv(homeDir, stateDir);
    const legacyBin = join(makeTempDir('imcodes-mig-same-sea-'), 'imcodes');
    writeFileSync(legacyBin, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    const { unitPath } = writeLegacySystemdUnit(homeDir, env, `${legacyBin} start --foreground`);
    const { feedDir } = await buildLocalRuntimeFeed('2.6.0', 'linux');

    const res = await upgradeBundledDaemonRuntime({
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
      restartService: async () => {},
      healthCheck: async () => {},
    });
    expect(res).toMatchObject({ status: 'upgraded', targetVersion: '2.6.0', writableRootKind: 'user_fallback', rolledBack: false });
    if (res.status !== 'upgraded') return;
    expect(resolve(res.releaseDir)).not.toBe(resolve(existingDir));
    expect(readFileSync(join(existingDir, 'sentinel.txt'), 'utf8')).toBe('keep-me');
    expect(resolve(runtimeRoot, readlinkSync(join(runtimeRoot, 'current')))).toBe(resolve(res.releaseDir));
    expect(readFileSync(unitPath, 'utf8')).toContain(join(runtimeRoot, 'current', 'bin', 'node'));

    // Same version (2.6.0 -> 2.6.0) with existing current MUST NOT short-circuit to up_to_date in legacy migration mode.
    const sameVerUnitHome = makeTempDir('imcodes-mig-samever-');
    const sameVerState = join(sameVerUnitHome, '.imcodes');
    const sameVerRoot = join(sameVerState, 'daemon-runtime');
    const sameVerExisting = join(sameVerRoot, 'releases', '2.6.0');
    mkdirSync(join(sameVerExisting, 'package'), { recursive: true });
    writeFileSync(join(sameVerExisting, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '2.6.0' }));
    symlinkSync(sameVerExisting, join(sameVerRoot, 'current'));
    const sameVerEnv = makeScopedEnv(sameVerUnitHome, sameVerState);
    const sameVerUnit = writeLegacySystemdUnit(sameVerUnitHome, sameVerEnv, `${legacyBin} start --foreground`);
    const sameRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '2.6.0',
      targetVersion: '2.6.0',
      execPath: legacyBin,
      entryScriptPath: legacyBin,
      env: sameVerEnv,
      userHome: sameVerUnitHome,
      source: { kind: 'local', dir: feedDir },
      allowLegacyCliFallback: true,
      allowLegacyMigrationToUserRuntime: true,
      restartService: async () => {},
      healthCheck: async () => {},
    });
    expect(sameRes.status).toBe('upgraded');
    expect(readFileSync(sameVerUnit.unitPath, 'utf8')).toContain(join(sameVerRoot, 'current', 'bin', 'node'));
  });

  it('[P0-4] prioritizes the actual running npm install over minimal PATH, multiple prefixes, read-only, and git checkouts', () => {
    const base = makeTempDir('imcodes-npm-detect-');
    const prefixA = makeFakeNpmGlobalPrefix(join(base, 'custom-prefix-a'));
    const prefixB = makeFakeNpmGlobalPrefix(join(base, 'path-prefix-b'));
    const separateNodeDir = join(base, 'isolated-node');
    mkdirSync(separateNodeDir, { recursive: true });
    const separateNode = join(separateNodeDir, 'node');
    writeFileSync(separateNode, '#!/bin/sh\n', { mode: 0o755 });

    // Custom prefix + minimal PATH=/usr/bin:/bin must NOT be misclassified as legacy_npm_cli_missing.
    const customRes = resolveLegacyNpmCliFallback({
      platform: 'linux',
      env: { PATH: '/usr/bin:/bin' },
      execPath: separateNode,
      entryScriptPath: prefixA.indexEntry,
      userHome: base,
      stateDir: join(base, '.imcodes'),
    });
    expect(customRes).toMatchObject({
      eligible: true,
      prefixDir: prefixA.prefixDir,
      pkgDir: prefixA.pkgDir,
      nodeBin: separateNode,
    });

    // Multi-prefix: PATH pointing to prefixB must NEVER override running install prefixA.
    const multiRes = resolveLegacyNpmCliFallback({
      platform: 'linux',
      env: { PATH: `${join(prefixB.prefixDir, 'bin')}:/usr/bin:/bin` },
      execPath: separateNode,
      entryScriptPath: prefixA.indexEntry,
      userHome: base,
      stateDir: join(base, '.imcodes'),
    });
    expect(multiRes).toMatchObject({
      eligible: true,
      prefixDir: prefixA.prefixDir,
      pkgDir: prefixA.pkgDir,
    });

    // Running install read-only must return legacy_npm_cli_read_only even when prefixB on PATH is writable.
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const nmDir = join(prefixA.prefixDir, 'lib', 'node_modules');
      chmodSync(nmDir, 0o555);
      chmodRestore.push({ path: nmDir, mode: 0o755 });
      const roRes = resolveLegacyNpmCliFallback({
        platform: 'linux',
        env: { PATH: `${join(prefixB.prefixDir, 'bin')}:/usr/bin:/bin` },
        execPath: separateNode,
        entryScriptPath: prefixA.indexEntry,
        userHome: base,
        stateDir: join(base, '.imcodes'),
      });
      expect(roRes).toMatchObject({
        eligible: false,
        reason: 'legacy_npm_cli_read_only',
        prefixDir: prefixA.prefixDir,
      });
    }

    // Running install inside git checkout must block even when prefixB on PATH is writable.
    const gitRepo = join(base, 'git-repo');
    mkdirSync(join(gitRepo, 'dist', 'src'), { recursive: true });
    execFileSync('git', ['init', '-q', gitRepo]);
    const gitEntry = join(gitRepo, 'dist', 'src', 'index.js');
    writeFileSync(gitEntry, '// dev\n');
    const gitRes = resolveLegacyNpmCliFallback({
      platform: 'linux',
      env: { PATH: `${join(prefixB.prefixDir, 'bin')}:/usr/bin:/bin` },
      execPath: separateNode,
      entryScriptPath: gitEntry,
      userHome: base,
      stateDir: join(base, '.imcodes'),
    });
    expect(gitRes).toMatchObject({
      eligible: false,
      reason: 'legacy_npm_cli_is_git_checkout',
    });
  });

  it('gates migration strictly and preserves dev_symlink_exempt, not_published, and read-only user root guards', async () => {
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'not_running_inside_daemon_runtime',
      fallback: { eligible: false, reason: 'legacy_npm_cli_missing', message: 'missing' },
    })).toBe(true);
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
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'not_running_inside_daemon_runtime',
      fallback: { eligible: false, reason: 'legacy_npm_cli_read_only', message: 'ro', prefixDir: '/usr/local' },
    })).toBe(false);
    expect(canMigrateLegacyCliToUserRuntime({
      bundledReason: 'not_running_inside_daemon_runtime',
      fallback: { eligible: false, reason: 'legacy_npm_cli_is_git_checkout', message: 'git' },
    })).toBe(false);

    const repoDir = makeTempDir('imcodes-mig-git-');
    execFileSync('git', ['init', '-q', repoDir]);
    const devEntry = join(repoDir, 'dist', 'src', 'index.js');
    mkdirSync(join(repoDir, 'dist', 'src'), { recursive: true });
    writeFileSync(devEntry, '// dev\n');
    const homeDir = makeTempDir('imcodes-mig-neg-home-');
    const stateDir = join(homeDir, '.imcodes');
    const env = makeScopedEnv(homeDir, stateDir);
    const { feedDir } = await buildLocalRuntimeFeed('2.8.0', 'linux');

    expect(await upgradeBundledDaemonRuntime({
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
    })).toMatchObject({ status: 'blocked', reason: 'dev_symlink_exempt' });

    const emptyFeed = makeTempDir('imcodes-mig-empty-feed-');
    const legacyBin = join(makeTempDir('imcodes-mig-neg-sea-'), 'imcodes');
    writeFileSync(legacyBin, '#!/bin/sh\necho legacy\n', { mode: 0o755 });
    expect(await upgradeBundledDaemonRuntime({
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
    })).toEqual({
      status: 'fallback_legacy_cli',
      reason: 'daemon_runtime_not_published',
    });
    expect(existsSync(join(stateDir, 'daemon-runtime', 'current'))).toBe(false);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roHome = makeTempDir('imcodes-mig-ro-home-');
      const roState = join(roHome, '.imcodes');
      mkdirSync(roState, { mode: 0o555 });
      chmodRestore.push({ path: roState, mode: 0o755 });
      expect(await upgradeBundledDaemonRuntime({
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
      })).toMatchObject({ status: 'blocked', reason: 'no_writable_runtime_root' });
    }
  });
});
