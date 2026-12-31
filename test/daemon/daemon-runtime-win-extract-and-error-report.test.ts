import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { DAEMON_UPGRADE_BLOCK_REASON } from '../../shared/daemon-upgrade.js';
import { DAEMON_RUNTIME_CRITICAL_ENTRIES } from '../../scripts/daemon-runtime-artifacts.mjs';
import {
  DAEMON_RUNTIME_LOCK_DIR_NAME,
  DAEMON_RUNTIME_STAGING_PREFIX,
  pruneOldDaemonRuntimeReleases,
  switchDaemonRuntimeCurrentPointer,
  upgradeBundledDaemonRuntime,
} from '../../src/daemon/daemon-runtime-upgrade.js';
import {
  WINDOWS_EXTRACT_MAX_BUFFER_BYTES,
  WINDOWS_ZIP_DST_ENV,
  WINDOWS_ZIP_SRC_ENV,
  buildWindowsLongPathZipExtractScript,
  extractWindowsZipArchive,
  resolveWindowsTarExecutable,
  toWindowsLongPath,
} from '../../src/daemon/daemon-runtime-win-extract.js';
import {
  BUNDLED_UPGRADE_EXCEPTION_DETAIL_MAX_CHARS,
  BUNDLED_UPGRADE_EXCEPTION_RETRY_REASON,
  formatBundledUpgradeErrorDetail,
  reportBundledUpgradeException,
} from '../../src/daemon/daemon-upgrade-error-report.js';
import {
  UpgradeBlockedOutbox,
  parseUpgradeInstallFailedMessage,
  type UpgradeInstallFailedMessage,
} from '../../src/daemon/upgrade-blocked-outbox.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Windows daemon-runtime ZIP extraction & long-path safety', () => {
  it('resolves System32 tar.exe case-insensitively and falls back to tar.exe on PATH', () => {
    expect(
      resolveWindowsTarExecutable(
        { systemroot: 'D:\\Win' },
        (p) => p === 'D:\\Win\\System32\\tar.exe',
      ),
    ).toBe('D:\\Win\\System32\\tar.exe');
    expect(resolveWindowsTarExecutable({ SystemRoot: 'C:\\Windows' }, () => false)).toBe('tar.exe');
  });

  it('normalizes drive and UNC paths to extended-length Windows paths', () => {
    expect(toWindowsLongPath('C:\\Users\\Alice\\AppData\\Local\\Programs\\IM.codes')).toBe(
      '\\\\?\\C:\\Users\\Alice\\AppData\\Local\\Programs\\IM.codes',
    );
    expect(toWindowsLongPath('\\\\?\\C:\\already\\long')).toBe('\\\\?\\C:\\already\\long');
    expect(toWindowsLongPath('\\\\server\\share\\folder\\file.zip')).toBe(
      '\\\\?\\UNC\\server\\share\\folder\\file.zip',
    );
  });

  it('prefers tar.exe with 64 MiB maxBuffer and windowsHide: true without invoking PowerShell', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; opts?: Record<string, unknown> }> = [];
    const mode = await extractWindowsZipArchive(
      "C:\\Users\\O'Brien $test\\runtime.zip",
      "C:\\Users\\O'Brien $test\\releases\\.staging-deadbeef",
      {
        env: { SystemRoot: 'C:\\Windows' },
        fileExists: (p) => p === 'C:\\Windows\\System32\\tar.exe',
        execFileFn: (async (cmd: string, args: readonly string[], opts?: Record<string, unknown>) => {
          calls.push({ cmd, args, opts });
          return { stdout: '', stderr: '' };
        }) as never,
      },
    );

    expect(mode).toBe('tar');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('C:\\Windows\\System32\\tar.exe');
    expect(calls[0]!.args).toEqual([
      '-xf',
      "C:\\Users\\O'Brien $test\\runtime.zip",
      '-C',
      "C:\\Users\\O'Brien $test\\releases\\.staging-deadbeef",
    ]);
    expect(calls[0]!.opts?.maxBuffer).toBe(WINDOWS_EXTRACT_MAX_BUFFER_BYTES);
    expect(calls[0]!.opts?.windowsHide).toBe(true);
  });

  it('resets partial destination and falls back to env-var-passed long-path PowerShell ZipFile when tar.exe fails', async () => {
    const destDir = makeTempDir('win-extract-fallback-');
    writeFileSync(join(destDir, 'partial-leftover.txt'), 'corrupt');

    const src = "C:\\Users\\张三 O'Brien $HOME\\daemon-runtime-win32-x64.zip";
    const calls: Array<{ cmd: string; args: readonly string[]; opts?: Record<string, unknown> }> = [];
    const mode = await extractWindowsZipArchive(src, destDir, {
      env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' },
      fileExists: () => true,
      execFileFn: (async (cmd: string, args: readonly string[], opts?: Record<string, unknown>) => {
        calls.push({ cmd, args, opts });
        if (calls.length === 1) {
          throw new Error('ENOENT: tar.exe exited with code 1');
        }
        return { stdout: '', stderr: '' };
      }) as never,
    });

    expect(mode).toBe('powershell_zipfile');
    expect(calls).toHaveLength(2);
    // Partial leftover from failed tar.exe run MUST have been wiped before PowerShell fallback.
    expect(existsSync(join(destDir, 'partial-leftover.txt'))).toBe(false);
    expect(existsSync(destDir)).toBe(true);

    const psCall = calls[1]!;
    expect(psCall.cmd).toBe('powershell.exe');
    expect(psCall.opts?.maxBuffer).toBe(WINDOWS_EXTRACT_MAX_BUFFER_BYTES);
    expect(psCall.opts?.windowsHide).toBe(true);

    const psEnv = psCall.opts?.env as Record<string, string>;
    expect(psEnv[WINDOWS_ZIP_SRC_ENV]).toBe(toWindowsLongPath(src));
    expect(psEnv[WINDOWS_ZIP_DST_ENV]).toBe(toWindowsLongPath(destDir));

    const script = String(psCall.args[3]);
    expect(script).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(script).toContain('[System.IO.Directory]::CreateDirectory($dstLong) | Out-Null');
    expect(script).toContain('[System.IO.Compression.ZipFile]::OpenRead($srcLong)');
    expect(script).toContain('\\\\?\\');
    // PowerShell 5.1 New-Item rejects -LiteralPath; Expand-Archive fails MAX_PATH.
    expect(script).not.toContain('New-Item');
    expect(script).not.toContain('-LiteralPath');
    expect(script).not.toContain('Expand-Archive');
    // ConvertTo-LongPath must short-circuit \\?\ before calling GetFullPath.
    expect(script.indexOf("if ($p.StartsWith('\\\\?\\')) { return $p }")).toBeLessThan(
      script.indexOf('[System.IO.Path]::GetFullPath($p)'),
    );
    // Paths must NOT be interpolated into the command text (zero injection risk).
    expect(script).not.toContain("O'Brien");
    expect(script).not.toContain('张三');
    expect(script).not.toContain('$HOME');
  });

  it('prefers short stderr over a long Command failed script prefix on PowerShell fallback failure', async () => {
    const destDir = makeTempDir('win-extract-stderr-');
    const longCmdErr = Object.assign(
      new Error(`Command failed: powershell.exe -NoProfile -NonInteractive -Command ${'x'.repeat(2500)}\nAccess denied.`),
      { code: 1, stderr: 'Access to the path is denied.\r\n' },
    );

    let thrown: unknown;
    try {
      await extractWindowsZipArchive('C:\\src\\a.zip', destDir, {
        env: { SystemRoot: 'C:\\Windows' },
        fileExists: () => true,
        execFileFn: (async (_cmd: string, _args: readonly string[], _opts?: unknown) => {
          if (_cmd !== 'powershell.exe') throw new Error('tar missing');
          throw longCmdErr;
        }) as never,
      });
    } catch (err) {
      thrown = err;
    }

    const detail = formatBundledUpgradeErrorDetail(thrown);
    expect(detail).toContain('powershell_zipfile_extract_failed');
    expect(detail).toContain('Access to the path is denied.');
    expect(detail).not.toContain('xxxx');
    expect(detail.length).toBeLessThanOrEqual(BUNDLED_UPGRADE_EXCEPTION_DETAIL_MAX_CHARS);

    // Direct formatting of an execFile error with long Command failed message also prefers stderr.
    const directDetail = formatBundledUpgradeErrorDetail(longCmdErr);
    expect(directDetail).toBe('exit 1: Access to the path is denied.');
  });

  it.skipIf(process.platform !== 'win32')(
    'extracts a real long-path ZIP with special characters through powershell.exe when tar.exe fails',
    async () => {
      const { execFileSync } = await import('node:child_process');
      const root = makeTempDir("win-ps-real O'Brien $1-");
      const deepSegs = ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60), 'd'.repeat(50)];
      const zipPath = join(root, 'fixture.zip');
      const destDir = join(root, 'dest');
      const entryPath = [...deepSegs, 'hello.txt'].join('/');

      const buildZipScript = [
        "$ErrorActionPreference = 'Stop'",
        'Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem',
        "$z = [System.IO.Compression.ZipFile]::Open($env:ZIP_OUT, [System.IO.Compression.ZipArchiveMode]::Create)",
        '$e = $z.CreateEntry($env:ENTRY_NAME)',
        '$w = New-Object System.IO.StreamWriter($e.Open())',
        '$w.Write("ok-long-path")',
        '$w.Dispose()',
        '$z.Dispose()',
      ].join('\n');
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', buildZipScript], {
        env: { ...process.env, ZIP_OUT: zipPath, ENTRY_NAME: entryPath },
        windowsHide: true,
      });

      const mode = await extractWindowsZipArchive(zipPath, destDir, {
        execFileFn: (async (cmd: string, args: readonly string[], opts?: Record<string, unknown>) => {
          if (cmd !== 'powershell.exe') throw new Error('forced tar failure');
          const { execFileOffMain } = await import('../../src/util/exec-helper.js');
          return execFileOffMain(cmd, args, opts);
        }) as never,
      });
      expect(mode).toBe('powershell_zipfile');
      const extracted = toWindowsLongPath(join(destDir, ...deepSegs, 'hello.txt'));
      expect(extracted.length).toBeGreaterThan(260);
      expect(readFileSync(extracted, 'utf8')).toBe('ok-long-path');
    },
  );

  it('enforces Zip-Slip, root-path, drive-letter, NUL, and ADS guards in the fallback script', () => {
    const script = buildWindowsLongPathZipExtractScript();
    expect(script).toContain("$seg -eq '..'");
    expect(script).toContain("$seg.Contains(':')");
    expect(script).toContain('[System.IO.Path]::IsPathRooted($rel)');
    expect(script).toContain("^[A-Za-z]:");
    expect(script).toContain('IndexOf([char]0)');
    expect(script).toContain('StartsWith($dstWithSep, [System.StringComparison]::OrdinalIgnoreCase)');
  });
});

describe('compact staging directory & cleanup compatibility', () => {
  it('uses a compact .staging-<8hex> name compatible with pruneOldDaemonRuntimeReleases', () => {
    const src = readFileSync(join(process.cwd(), 'src/daemon/daemon-runtime-upgrade.ts'), 'utf8');
    expect(src).toContain('`${DAEMON_RUNTIME_STAGING_PREFIX}${randomBytes(4).toString(\'hex\')}`');
    expect(src).not.toContain('`${DAEMON_RUNTIME_STAGING_PREFIX}${targetVer}-${process.pid}-${randomBytes(4).toString(\'hex\')}`');

    const root = makeTempDir('dr-compact-staging-');
    const releasesDir = join(root, 'releases');
    const keepRelease = join(releasesDir, '2026.12.11380');
    const stagingDir = join(releasesDir, `${DAEMON_RUNTIME_STAGING_PREFIX}a1b2c3d4`);
    mkdirSync(keepRelease, { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    expect(stagingDir.endsWith('.staging-a1b2c3d4')).toBe(true);

    pruneOldDaemonRuntimeReleases(root, [keepRelease]);
    expect(existsSync(stagingDir)).toBe(false);
    expect(existsSync(keepRelease)).toBe(true);
  });
});

describe('bundled upgrade exception reporting & UpgradeBlockedOutbox detail persistence', () => {
  it('formats bounded single-line detail and preserves it through UpgradeBlockedOutbox persistence and replay', async () => {
    expect(formatBundledUpgradeErrorDetail(new Error(''))).toBe('Error');
    expect(formatBundledUpgradeErrorDetail('')).toBe('unknown_error');
    const huge = `bad\n\t${'x'.repeat(2000)}`;
    const bounded = formatBundledUpgradeErrorDetail(new Error(huge));
    expect(bounded.length).toBe(BUNDLED_UPGRADE_EXCEPTION_DETAIL_MAX_CHARS);
    expect(bounded.includes('\n')).toBe(false);

    const dir = makeTempDir('ub-outbox-detail-');
    const outboxFile = join(dir, 'pending-upgrade-blocked.json');
    const outbox = new UpgradeBlockedOutbox(outboxFile, () => 1_700_000_000_000);

    const sent: UpgradeInstallFailedMessage[] = [];
    const msg = await reportBundledUpgradeException({
      err: new Error('extract failed: PathTooLongException on win32'),
      fromVersion: '2026.12.11380',
      targetVersion: '2026.12.11498',
      upgradeId: 'upg-123',
      outbox,
      send: (m) => {
        sent.push(m);
        return false; // simulate offline WS during failure
      },
      context: 'bundled_upgrade',
      ts: 1_700_000_000_000,
      failureId: 'fail-123',
    });

    expect(msg.type).toBe(DAEMON_MSG.UPGRADE_BLOCKED);
    expect(msg.reason).toBe(DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED);
    expect(msg.retryReason).toBe(BUNDLED_UPGRADE_EXCEPTION_RETRY_REASON);
    expect(msg.exitCode).toBe(1);
    expect(msg.detail).toBe('extract failed: PathTooLongException on win32');
    expect(msg.log).toBe(msg.detail);
    expect(sent).toHaveLength(1);

    // Persisted record MUST round-trip with bounded `detail` intact.
    const parsed = parseUpgradeInstallFailedMessage(readFileSync(outboxFile, 'utf8'));
    expect(parsed).toEqual(msg);

    // Reconnect replay delivers the exact record with `detail`.
    const replayed: UpgradeInstallFailedMessage[] = [];
    const flushed = await outbox.flushOnReconnect((m) => {
      replayed.push(m);
      return true;
    }, '2026.12.11380');
    expect(flushed).toBe(true);
    expect(replayed).toEqual([msg]);

    // Legacy records without `detail` remain valid, while oversized/empty `detail` is rejected.
    const legacy = { ...msg };
    delete legacy.detail;
    expect(parseUpgradeInstallFailedMessage(JSON.stringify(legacy))?.detail).toBeUndefined();
    expect(parseUpgradeInstallFailedMessage(JSON.stringify({ ...msg, detail: '' }))).toBeNull();
    expect(parseUpgradeInstallFailedMessage(JSON.stringify({ ...msg, detail: 'z'.repeat(1025) }))).toBeNull();
  });

  it('falls back to direct send when outbox persist fails and never rejects', async () => {
    const dir = makeTempDir('ub-outbox-fail-');
    // Blocking directory at outbox file path forces write/rename failure.
    const blockedPath = join(dir, 'pending-upgrade-blocked.json');
    mkdirSync(blockedPath);
    const outbox = new UpgradeBlockedOutbox(blockedPath, () => 1_700_000_000_000);

    const directSent: UpgradeInstallFailedMessage[] = [];
    const msg = await reportBundledUpgradeException({
      err: new Error('Authenticode check crashed'),
      fromVersion: '2026.12.11380',
      targetVersion: '2026.12.11498',
      upgradeId: 'upg-fallback',
      outbox,
      send: (m) => {
        directSent.push(m);
        return true;
      },
      context: 'dispatch',
    });

    expect(directSent).toHaveLength(1);
    expect(directSent[0]!.detail).toBe('Authenticode check crashed');
    expect(directSent[0]!.failureId).toBe(msg.failureId);
  });

  it('cleans staging dir and releases upgrade lock when extractArchive throws so a retry can proceed', async () => {
    const homeDir = makeTempDir('dr-retry-home-');
    const stateDir = join(homeDir, '.imcodes');
    const root = join(homeDir, 'daemon-runtime');
    const releasesDir = join(root, 'releases');
    const currentRelease = join(releasesDir, '2026.12.11380');
    const releaseEntry = join(currentRelease, 'package', 'dist', 'src', 'index.js');
    mkdirSync(join(currentRelease, 'package', 'dist', 'src'), { recursive: true });
    writeFileSync(join(currentRelease, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '2026.12.11380' }));
    writeFileSync(releaseEntry, '// current\n');
    writeFileSync(join(currentRelease, 'node.exe'), 'fake-node');
    switchDaemonRuntimeCurrentPointer(root, currentRelease, 'linux');
    const currentEntry = join(root, 'current', 'package', 'dist', 'src', 'index.js');

    const localFeedDir = makeTempDir('dr-retry-feed-');
    const zipBytes = Buffer.from('fake-win32-zip-bytes', 'utf8');
    const zipSha = createHash('sha256').update(zipBytes).digest('hex');
    writeFileSync(join(localFeedDir, 'daemon-runtime-win32-x64.zip'), zipBytes);
    const manifest = {
      schemaVersion: 1,
      artifact: {
        fileName: 'daemon-runtime-win32-x64.zip',
        format: 'zip' as const,
        os: 'win32' as const,
        arch: 'x64' as const,
        size: zipBytes.length,
        sha256: zipSha,
        authenticodeSignerSha256: 'b'.repeat(64),
      },
      entrypoint: { node: 'node.exe', script: 'package/dist/src/index.js' },
      toolchain: {
        nodeVersion: 'v24.16.0',
        nodeProvider: 'official-node' as const,
        nodeArchive: 'node-v24.16.0-win-x64.zip',
        nodeArchiveSha256: 'c'.repeat(64),
      },
      build: { commit: '1234567abcdef', version: '2026.12.11498' },
      totalUncompressedBytes: (DAEMON_RUNTIME_CRITICAL_ENTRIES.length + 1) * 10,
      fileCount: DAEMON_RUNTIME_CRITICAL_ENTRIES.length + 1,
      files: [
        { path: 'node.exe', size: 10, sha256: 'd'.repeat(64), executable: true },
        ...DAEMON_RUNTIME_CRITICAL_ENTRIES.map((p) => ({
          path: p,
          size: 10,
          sha256: 'e'.repeat(64),
          executable: false,
        })),
      ],
    };
    writeFileSync(join(localFeedDir, 'daemon-runtime-win32-x64.manifest.json'), JSON.stringify(manifest));

    let attempts = 0;
    const baseOpts = {
      currentVersion: '2026.12.11380',
      targetVersion: '2026.12.11498',
      platform: 'win32' as const,
      arch: 'x64' as const,
      userHome: homeDir,
      runtimeRootOverride: root,
      execPath: join(root, 'current', 'node.exe'),
      env: { HOME: homeDir, IMCODES_HOME: stateDir, USERPROFILE: homeDir },
      entryScriptPath: currentEntry,
      source: { kind: 'local' as const, dir: localFeedDir },
      extractArchive: async ({ destDir }: { destDir: string }) => {
        attempts += 1;
        writeFileSync(join(destDir, 'partial.txt'), 'half-extracted');
        throw new Error(`extract_boom_${attempts}`);
      },
    };

    const outbox = new UpgradeBlockedOutbox(join(stateDir, 'pending-upgrade-blocked.json'));
    const reported: UpgradeInstallFailedMessage[] = [];

    for (const expectedAttempt of [1, 2]) {
      await expect(upgradeBundledDaemonRuntime(baseOpts)).rejects.toThrow(`extract_boom_${expectedAttempt}`);
      // Upgrade lock must have been released and no .staging-* dir left behind.
      expect(existsSync(join(stateDir, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);
      expect(
        readdirSync(releasesDir).filter((name) => name.startsWith(DAEMON_RUNTIME_STAGING_PREFIX)),
      ).toEqual([]);
      await reportBundledUpgradeException({
        err: new Error(`extract_boom_${expectedAttempt}`),
        fromVersion: '2026.12.11380',
        targetVersion: '2026.12.11498',
        outbox,
        send: (m) => {
          reported.push(m);
          return true;
        },
      });
    }

    expect(attempts).toBe(2);
    expect(reported).toHaveLength(2);
    expect(reported[0]!.detail).toBe('extract_boom_1');
    expect(reported[1]!.detail).toBe('extract_boom_2');
    expect(reported[0]!.failureId).not.toBe(reported[1]!.failureId);
  });
});
