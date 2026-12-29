/**
 * Shared Kimi Code CLI home directory & env normalization helpers.
 *
 * Supports both Kimi Code CLI 2.x (`KIMI_CODE_HOME` / `~/.kimi-code`)
 * and legacy Python `kimi-cli` 1.x (`KIMI_SHARE_DIR` / `~/.kimi`).
 */
import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getWindowsEnvValue, omitWindowsEnvKeys, type ResolvedExecutable } from '../transport-paths.js';

const KIMI_CODE_DIR_NAME = '.kimi-code';
const KIMI_LEGACY_DIR_NAME = '.kimi';
const KIMI_CONFIG_FILE_NAME = 'config.toml';
const SKIPPED_RESUME_VIEW_ENTRIES = new Set(['kimi.json', 'logs', 'locks']);
const PRESET_PLACEHOLDER_CREDENTIAL = JSON.stringify({
  access_token: 'imcodes-preset-local',
  refresh_token: '',
  expires_at: 0,
  scope: '',
  token_type: 'Bearer',
  expires_in: 0,
});

/** Read an env var using case-insensitive lookup on Windows and exact match on POSIX. */
export function readKimiEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return platform === 'win32' ? getWindowsEnvValue(env, key) : env[key];
}

function isBinaryInsideKimiCodeDir(bin: ResolvedExecutable | undefined, platform: NodeJS.Platform): boolean {
  if (!bin) return false;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const candidates = [bin.executable, ...bin.prependArgs];
  for (const candidate of candidates) {
    if (!candidate) continue;
    let current = pathMod.dirname(candidate);
    for (let depth = 0; depth < 8; depth++) {
      const base = pathMod.basename(current);
      if (platform === 'win32' ? base.toLowerCase() === KIMI_CODE_DIR_NAME : base === KIMI_CODE_DIR_NAME) {
        return true;
      }
      const parent = pathMod.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return false;
}

/**
 * Resolve the user's base Kimi home directory once so descriptor routing,
 * preset materialization, and default resume views cannot drift.
 *
 * Priority:
 * 1. Explicit `KIMI_CODE_HOME`
 * 2. Explicit `KIMI_SHARE_DIR`
 * 3. Existing `~/.kimi-code` (or binary inside `.kimi-code` when legacy `~/.kimi` does not exist)
 * 4. Legacy `~/.kimi`
 */
export function resolveKimiBaseHomeDir(
  env: NodeJS.ProcessEnv,
  bin?: ResolvedExecutable,
  options?: { platform?: NodeJS.Platform; homeDir?: string },
): string {
  const platform = options?.platform ?? process.platform;
  const explicitCodeHome = readKimiEnvValue(env, 'KIMI_CODE_HOME', platform)?.trim();
  if (explicitCodeHome) return explicitCodeHome;
  const explicitShareDir = readKimiEnvValue(env, 'KIMI_SHARE_DIR', platform)?.trim();
  if (explicitShareDir) return explicitShareDir;

  const homeDir = options?.homeDir ?? os.homedir();
  const kimiCodeDir = path.join(homeDir, KIMI_CODE_DIR_NAME);
  if (existsSync(kimiCodeDir)) return kimiCodeDir;
  const kimiLegacyDir = path.join(homeDir, KIMI_LEGACY_DIR_NAME);
  if (!existsSync(kimiLegacyDir) && isBinaryInsideKimiCodeDir(bin, platform)) {
    return kimiCodeDir;
  }
  return kimiLegacyDir;
}

/**
 * Point both `KIMI_SHARE_DIR` and `KIMI_CODE_HOME` at an isolated preset/resume directory.
 * On Windows, strips opposite-case duplicates first so child processes cannot see stale values.
 */
export function applyIsolatedKimiHomeEnv(
  env: NodeJS.ProcessEnv,
  shareDir: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const base = platform === 'win32'
    ? omitWindowsEnvKeys(env, 'KIMI_CODE_HOME', 'KIMI_SHARE_DIR')
    : env;
  return {
    ...base,
    KIMI_SHARE_DIR: shareDir,
    KIMI_CODE_HOME: shareDir,
  };
}

/** Skip transient, lock, and index entries when mirroring a base Kimi home into a resume view. */
export function shouldSkipKimiResumeViewEntry(
  entryName: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalized = platform === 'win32' ? entryName.toLowerCase() : entryName;
  return SKIPPED_RESUME_VIEW_ENTRIES.has(normalized);
}

function isKimiConfigFileName(entryName: string, platform: NodeJS.Platform): boolean {
  return (platform === 'win32' ? entryName.toLowerCase() : entryName) === KIMI_CONFIG_FILE_NAME;
}

/**
 * Mirror one entry from a user's base Kimi home into an isolated resume metadata view.
 *
 * Directories stay linked (`junction` on Windows, `dir` on POSIX) so sessions and credentials
 * stay live. Regular files try a file symlink first and fall back to a private `0o600` copy
 * when file symlinks are disallowed (e.g. Windows without Developer Mode / EPERM).
 * Failing to mirror `config.toml` throws loudly instead of silently launching with empty config.
 */
export function mirrorKimiResumeViewEntry(
  baseShareDir: string,
  viewDir: string,
  entryName: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (shouldSkipKimiResumeViewEntry(entryName, platform)) return;
  const srcPath = path.join(baseShareDir, entryName);
  const dstPath = path.join(viewDir, entryName);
  const isConfig = isKimiConfigFileName(entryName, platform);
  try {
    const st = statSync(srcPath);
    if (st.isDirectory()) {
      symlinkSync(srcPath, dstPath, platform === 'win32' ? 'junction' : 'dir');
      return;
    }
    if (st.isFile()) {
      try {
        symlinkSync(srcPath, dstPath, 'file');
      } catch {
        const content = readFileSync(srcPath);
        writeFileSync(dstPath, content, { mode: 0o600 });
        chmodSync(dstPath, 0o600);
      }
      return;
    }
    symlinkSync(srcPath, dstPath, 'file');
  } catch (err) {
    if (isConfig) {
      throw new Error(`Failed to mirror Kimi config (${srcPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    /* ignore dangling or unreadable auxiliary entries */
  }
}

/**
 * Write an isolated `0o600` credential file inside a preset share dir.
 * Never symlinks back to the user's real `credentials/kimi-code.json` so preset mutations
 * or token refreshes cannot overwrite the default login state.
 */
export function materializeIsolatedKimiCredentialFile(baseCredPath: string, targetCredPath: string): void {
  let content: Buffer | string = PRESET_PLACEHOLDER_CREDENTIAL;
  if (existsSync(baseCredPath)) {
    try {
      const st = statSync(baseCredPath);
      if (st.isFile()) {
        const existing = readFileSync(baseCredPath);
        if (existing.length > 0) content = existing;
      }
    } catch {
      /* fall back to placeholder credential when existing credential is unreadable */
    }
  }
  writeFileSync(targetCredPath, content, { mode: 0o600 });
  chmodSync(targetCredPath, 0o600);
}
