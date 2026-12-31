import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { win32 as win32Path } from 'node:path';
import { execFileOffMain } from '../util/exec-helper.js';
import logger from '../util/logger.js';

export const WINDOWS_EXTRACT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
export const WINDOWS_EXTRACT_TIMEOUT_MS = 600_000;
export const WINDOWS_ZIP_SRC_ENV = 'IMCODES_ZIP_SRC';
export const WINDOWS_ZIP_DST_ENV = 'IMCODES_ZIP_DST';

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v;
  }
  return undefined;
}

/**
 * Resolve Windows built-in `tar.exe` (preferring `%SystemRoot%\System32\tar.exe`
 * when it exists, falling back to `tar.exe` on PATH).
 */
export function resolveWindowsTarExecutable(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): string {
  const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot')?.trim() || 'C:\\Windows';
  const sys32Tar = win32Path.join(systemRoot, 'System32', 'tar.exe');
  if (fileExists(sys32Tar)) return sys32Tar;
  return 'tar.exe';
}

/**
 * Convert an absolute Windows path into extended-length (`\\?\` or `\\?\UNC\`)
 * form so .NET ZipFile extraction never overflows legacy MAX_PATH (260 chars).
 */
export function toWindowsLongPath(inputPath: string): string {
  const resolved = win32Path.resolve(inputPath);
  if (resolved.startsWith('\\\\?\\')) return resolved;
  if (resolved.startsWith('\\\\')) {
    return `\\\\?\\UNC\\${resolved.slice(2)}`;
  }
  return `\\\\?\\${resolved}`;
}

/**
 * PowerShell fallback script that extracts `$env:IMCODES_ZIP_SRC` into
 * `$env:IMCODES_ZIP_DST` using `.NET ZipFile` with extended-length (`\\?\`)
 * paths, suppressed progress rendering, and strict Zip-Slip rejection.
 * Paths are passed exclusively via environment variables so spaces, single
 * quotes, `$`, and non-ASCII characters can never break quoting or inject code.
 */
export function buildWindowsLongPathZipExtractScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'function ConvertTo-LongPath([string]$p) {',
    "  if ($p.StartsWith('\\\\?\\')) { return $p }",
    "  if ($p.StartsWith('\\\\')) { return '\\\\?\\UNC\\' + $p.Substring(2) }",
    '  $full = [System.IO.Path]::GetFullPath($p)',
    "  if ($full.StartsWith('\\\\?\\')) { return $full }",
    "  if ($full.StartsWith('\\\\')) { return '\\\\?\\UNC\\' + $full.Substring(2) }",
    "  return '\\\\?\\' + $full",
    '}',
    `$src = $env:${WINDOWS_ZIP_SRC_ENV}`,
    `$dst = $env:${WINDOWS_ZIP_DST_ENV}`,
    "if ([string]::IsNullOrWhiteSpace($src) -or [string]::IsNullOrWhiteSpace($dst)) { throw 'Missing zip extraction env paths' }",
    '$srcLong = ConvertTo-LongPath $src',
    '$dstLong = ConvertTo-LongPath $dst',
    "$dstWithSep = $dstLong.TrimEnd('\\', '/') + '\\'",
    '[System.IO.Directory]::CreateDirectory($dstLong) | Out-Null',
    'Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem',
    '$zip = $null',
    'try {',
    '  $zip = [System.IO.Compression.ZipFile]::OpenRead($srcLong)',
    '  foreach ($entry in $zip.Entries) {',
    "    $rawName = $entry.FullName",
    "    if ([string]::IsNullOrEmpty($rawName)) { continue }",
    "    if ($rawName.IndexOf([char]0) -ge 0) { throw \"Zip entry contains NUL byte: $rawName\" }",
    "    $rel = $rawName.Replace('/', '\\')",
    "    if ([System.IO.Path]::IsPathRooted($rel) -or $rel.StartsWith('\\') -or $rel -match '^[A-Za-z]:') {",
    '      throw "Zip entry escapes destination directory (absolute): $rawName"',
    '    }',
    "    $parts = @()",
    "    foreach ($seg in $rel.Split('\\')) {",
    "      if ([string]::IsNullOrEmpty($seg) -or $seg -eq '.') { continue }",
    "      if ($seg -eq '..' -or $seg.Contains(':')) {",
    '        throw "Zip entry escapes destination directory (traversal): $rawName"',
    '      }',
    '      $parts += $seg',
    '    }',
    '    if ($parts.Count -eq 0) { continue }',
    "    $cleanRel = [string]::Join('\\', $parts)",
    '    $targetLong = $dstWithSep + $cleanRel',
    '    if (-not $targetLong.StartsWith($dstWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '      throw "Zip entry escapes destination directory: $rawName"',
    '    }',
    "    if ($rawName.EndsWith('/') -or $rawName.EndsWith('\\')) {",
    '      [System.IO.Directory]::CreateDirectory($targetLong) | Out-Null',
    '      continue',
    '    }',
    '    $parentLong = [System.IO.Path]::GetDirectoryName($targetLong)',
    '    if ($parentLong) { [System.IO.Directory]::CreateDirectory($parentLong) | Out-Null }',
    '    if ([System.IO.File]::Exists($targetLong)) {',
    '      $attrs = [System.IO.File]::GetAttributes($targetLong)',
    '      if ($attrs -band [System.IO.FileAttributes]::ReadOnly) {',
    '        [System.IO.File]::SetAttributes($targetLong, $attrs -band (-bnot [System.IO.FileAttributes]::ReadOnly))',
    '      }',
    '    }',
    '    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetLong, $true)',
    '  }',
    '} finally {',
    '  if ($null -ne $zip) { $zip.Dispose() }',
    '}',
  ].join('\n');
}

export interface ExtractWindowsZipDeps {
  env?: NodeJS.ProcessEnv;
  execFileFn?: typeof execFileOffMain;
  fileExists?: (path: string) => boolean;
  resetDir?: (dir: string) => void;
}

/**
 * Extract a Windows `.zip` daemon-runtime archive using built-in `tar.exe`
 * first (fast native bsdtar with long-path support), falling back to a clean
 * directory reset + long-path-safe PowerShell `.NET ZipFile` extraction with
 * Zip-Slip containment checks if `tar.exe` is missing or fails.
 */
export async function extractWindowsZipArchive(
  archivePath: string,
  destDir: string,
  deps: ExtractWindowsZipDeps = {},
): Promise<'tar' | 'powershell_zipfile'> {
  const env = deps.env ?? process.env;
  const execFileFn = deps.execFileFn ?? execFileOffMain;
  const fileExists = deps.fileExists ?? existsSync;
  const resetDir = deps.resetDir ?? ((dir: string) => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  });

  const tarExe = resolveWindowsTarExecutable(env, fileExists);
  try {
    await execFileFn(tarExe, ['-xf', archivePath, '-C', destDir], {
      maxBuffer: WINDOWS_EXTRACT_MAX_BUFFER_BYTES,
      timeout: WINDOWS_EXTRACT_TIMEOUT_MS,
      windowsHide: true,
    });
    return 'tar';
  } catch (tarErr) {
    logger.warn(
      { err: tarErr, tarExe, archivePath, destDir },
      'daemon-runtime: tar.exe zip extraction failed; resetting destination and falling back to long-path PowerShell ZipFile',
    );
  }

  resetDir(destDir);
  const srcLong = toWindowsLongPath(archivePath);
  const dstLong = toWindowsLongPath(destDir);
  try {
    await execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', buildWindowsLongPathZipExtractScript()],
      {
        env: {
          ...env,
          [WINDOWS_ZIP_SRC_ENV]: srcLong,
          [WINDOWS_ZIP_DST_ENV]: dstLong,
        },
        maxBuffer: WINDOWS_EXTRACT_MAX_BUFFER_BYTES,
        timeout: WINDOWS_EXTRACT_TIMEOUT_MS,
        windowsHide: true,
      },
    );
  } catch (psErr) {
    const errObj = psErr as { code?: unknown; stderr?: unknown; message?: unknown } | null;
    const stderrText = typeof errObj?.stderr === 'string'
      ? errObj.stderr.replace(/[\r\n\t]+/gu, ' ').trim()
      : '';
    const exitPart = (typeof errObj?.code === 'number' || typeof errObj?.code === 'string')
      ? ` (exit ${String(errObj.code)})`
      : '';
    const reason = stderrText
      || (psErr instanceof Error ? psErr.message : String(psErr ?? 'unknown_error'));
    const wrapped = new Error(`powershell_zipfile_extract_failed${exitPart}: ${reason}`, { cause: psErr });
    if (stderrText) {
      (wrapped as Error & { stderr?: string }).stderr = stderrText;
    }
    throw wrapped;
  }
  return 'powershell_zipfile';
}
