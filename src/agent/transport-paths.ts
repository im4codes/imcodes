import path from 'node:path';
import { accessSync, closeSync, constants as fsConstants, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { canUseOpenCodeHomeFallbackSync, type ResolveOpenCodeCliOptions } from './opencode-cli-path.js';

export function normalizeTransportCwd(cwd?: string): string | undefined {
  if (typeof cwd !== 'string' || !cwd.trim()) return undefined;
  if (process.platform === 'win32') {
    const absolute = path.win32.isAbsolute(cwd) ? path.win32.normalize(cwd) : path.win32.resolve(cwd);
    return absolute.replace(/\\/g, '/');
  }
  return path.resolve(cwd);
}

/** Canonical directory identity used when matching provider-owned sessions. */
export function canonicalizeTransportCwd(cwd?: string): string | undefined {
  const normalized = normalizeTransportCwd(cwd);
  if (!normalized) return undefined;
  let canonical = normalized;
  try {
    canonical = normalizeTransportCwd(realpathSync.native(normalized)) ?? normalized;
  } catch {
    // The project may be temporarily unavailable; the absolute normalized
    // path is still the safest fail-closed identity available.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/** Resolve a CLI binary name to an absolute path on Windows.
 *
 *  Node's child_process.spawn(name, args) on Windows does NOT search PATH for
 *  `.cmd`/`.bat` extensions when `shell: false`.  npm-installed CLIs are
 *  almost always `.cmd` shims (e.g. `claude.cmd`, `codex.cmd`); npm also
 *  drops a Unix-style extensionless file in the same directory which Windows
 *  cannot execute.
 *
 *  This helper walks PATH manually and tries PATHEXT extensions FIRST so we
 *  prefer `codex.cmd` over the extensionless `codex` shim.  Returns the
 *  absolute path if found, or the original name if not. */
const WIN_DELIMITER = ';';
const DEFAULT_WINDOWS_BINARY_EXTS = ['.com', '.exe', '.bat', '.cmd'] as const;
const SUPPORTED_WIN_BINARY_EXTS = new Set<string>(DEFAULT_WINDOWS_BINARY_EXTS);

export interface WindowsLaunchableCandidateOptions {
  /** Allow the bare input name itself as a final fallback only when the caller passed an explicit path. */
  allowExtensionlessForExplicitPath?: boolean;
}

/** Generate Windows-launchable candidate filenames (.com/.exe/.bat/.cmd) ordered by PATHEXT.
 *  Auto-discovery searches never match extensionless npm Unix shell shims on Windows. */
export function getWindowsLaunchableCandidateNames(
  baseName: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: WindowsLaunchableCandidateOptions = {},
): string[] {
  const pathExtRaw = getWindowsEnvValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  const exts = uniqueNonEmpty(
    pathExtRaw
      .split(WIN_DELIMITER)
      .map((e) => e.trim())
      .filter((e) => SUPPORTED_WIN_BINARY_EXTS.has(e.toLowerCase()))
      .flatMap((e) => [e.toLowerCase(), e]),
  );
  const effectiveExts = exts.length > 0 ? exts : [...DEFAULT_WINDOWS_BINARY_EXTS];
  const ext = path.win32.extname(baseName);
  if (SUPPORTED_WIN_BINARY_EXTS.has(ext.toLowerCase())) {
    return [baseName];
  }
  const withExts = effectiveExts.map((candidateExt) => `${baseName}${candidateExt}`);
  if (opts.allowExtensionlessForExplicitPath) {
    return ext ? [baseName, ...withExts] : [...withExts, baseName];
  }
  return withExts;
}

/** Case-insensitive Windows env lookup (prefers exact casing when both exist). */
export function getWindowsEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = env[key];
  if (typeof exact === 'string') return exact;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return undefined;
}

/** Shallow-copy env omitting keys matched case-insensitively. */
export function omitWindowsEnvKeys(env: NodeJS.ProcessEnv, ...keys: string[]): NodeJS.ProcessEnv {
  const blocked = new Set(keys.map((k) => k.toLowerCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!blocked.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

/** Merge Windows env maps case-insensitively while preserving override key casing. */
export function mergeWindowsEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const keyMap = new Map<string, string>();
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string') continue;
    const lower = k.toLowerCase();
    const prev = keyMap.get(lower);
    if (prev && prev !== k) delete merged[prev];
    merged[k] = v;
    keyMap.set(lower, k);
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      const lower = k.toLowerCase();
      const prev = keyMap.get(lower);
      if (prev && prev !== k) delete merged[prev];
      merged[k] = v;
      keyMap.set(lower, k);
    }
  }
  return merged;
}

export function resolveBinaryOnWindows(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return name;
  // Already absolute and exists as a regular file? Use as-is.
  if (isAbsoluteSmart(name) && isRegularFileSync(name)) return name;
  // Windows path/ext delimiter is always ';'.  Hard-code it instead of
  // importing `delimiter` from node:path because that constant is the host
  // OS delimiter (':' on Linux), which breaks tests that fake
  // `process.platform = 'win32'` on a posix CI runner.
  const pathDirs = uniqueNonEmpty([
    ...(getWindowsEnvValue(env, 'PATH') ?? '').split(WIN_DELIMITER),
    ...getUserNpmCliDirs({ platform: 'win32', env }),
  ]);
  // Only match Windows launchable binary extensions (.com/.exe/.bat/.cmd);
  // never pick up an extensionless npm Unix shell script on Windows.
  const candidateNames = getWindowsLaunchableCandidateNames(name, env);
  for (const dir of pathDirs) {
    for (const candidateName of candidateNames) {
      // Use path.join (native) — works on both Windows runtime and tests
      // that fake `process.platform = 'win32'` on a posix host.
      const candidate = path.join(dir, candidateName);
      if (isRegularFileSync(candidate)) return candidate;
    }
  }
  return name;
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && value.trim().length > 0))];
}

function getWindowsGlobalCliDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const appData = getWindowsEnvValue(env, 'APPDATA');
  const userProfile = getWindowsEnvValue(env, 'USERPROFILE');
  return uniqueNonEmpty([
    appData ? joinSmart(appData, 'npm') : undefined,
    userProfile ? joinSmart(userProfile, 'AppData', 'Roaming', 'npm') : undefined,
  ]);
}

/** Resolve user-scoped npm prefix directory used when global prefix is unwritable. */
export function getNpmUserPrefixDir(
  _platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string | null {
  const trimmedHome = homeDir.trim();
  if (!trimmedHome) return null;
  return joinSmart(trimmedHome, '.npm-global');
}

/** Resolve executable bin directory for user-scoped npm global installs. */
export function getNpmUserBinDir(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string | null {
  const prefix = getNpmUserPrefixDir(platform, homeDir);
  if (!prefix) return null;
  return platform === 'win32' ? prefix : joinSmart(prefix, 'bin');
}

/** Trailing candidate dirs checked after PATH for npm-installed CLIs. */
export function getUserNpmCliDirs(opts: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (platform === 'win32' ? (getWindowsEnvValue(env, 'USERPROFILE') || getWindowsEnvValue(env, 'HOME')) : env.HOME) ?? homedir();
  const npmBin = getNpmUserBinDir(platform, homeDir);
  if (platform === 'win32') {
    return uniqueNonEmpty([...getWindowsGlobalCliDirs(env), npmBin ?? undefined]);
  }
  return uniqueNonEmpty([npmBin ?? undefined]);
}

/** Trailing candidate dirs checked after PATH for the standalone Claude CLI (never bundled SDK binaries). */
export function getUserClaudePtyDirs(opts: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (platform === 'win32' ? (getWindowsEnvValue(env, 'USERPROFILE') || getWindowsEnvValue(env, 'HOME')) : env.HOME) ?? homedir();
  const npmBin = getNpmUserBinDir(platform, homeDir);
  if (platform === 'win32') {
    const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA');
    const programFiles = getWindowsEnvValue(env, 'ProgramFiles');
    const programFilesX86 = getWindowsEnvValue(env, 'ProgramFiles(x86)');
    return uniqueNonEmpty([
      ...getWindowsGlobalCliDirs(env),
      homeDir ? joinSmart(homeDir, '.local', 'bin') : undefined,
      npmBin ?? undefined,
      localAppData ? joinSmart(localAppData, 'Programs', 'Claude') : undefined,
      localAppData ? joinSmart(localAppData, 'Programs', 'Claude Code') : undefined,
      programFiles ? joinSmart(programFiles, 'Claude') : undefined,
      programFiles ? joinSmart(programFiles, 'Claude Code') : undefined,
      programFilesX86 ? joinSmart(programFilesX86, 'Claude') : undefined,
      programFilesX86 ? joinSmart(programFilesX86, 'Claude Code') : undefined,
    ]);
  }
  return uniqueNonEmpty([
    homeDir ? joinSmart(homeDir, '.local', 'bin') : undefined,
    homeDir ? joinSmart(homeDir, '.claude', 'local') : undefined,
    npmBin ?? undefined,
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ]);
}

function searchBinaryInDirs(
  name: string,
  dirs: readonly string[],
  opts: {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    isBinaryFile: (filePath: string) => boolean;
  },
): string | null {
  if (opts.platform === 'win32') {
    const candidateNames = getWindowsLaunchableCandidateNames(name, opts.env);
    for (const dir of dirs) {
      for (const candidateName of candidateNames) {
        const candidate = joinSmart(dir, candidateName);
        if (opts.isBinaryFile(candidate)) return candidate;
      }
    }
    return null;
  }
  for (const dir of dirs) {
    const candidate = joinSmart(dir, name);
    if (opts.isBinaryFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a CLI command while preserving explicit overrides and original PATH priority first,
 * falling back to `trailingDirs` (such as `~/.npm-global/bin` or `~/.local/bin`) when absent from PATH.
 */
export function resolveCliBinaryWithFallback(
  binOrPath: string,
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    trailingDirs?: readonly string[];
    preferBareIfOnPath?: boolean;
    isBinaryFile?: (filePath: string) => boolean;
  } = {},
): string {
  const trimmed = binOrPath.trim();
  if (!trimmed || isAbsoluteSmart(trimmed) || hasPathSeparator(trimmed)) {
    return binOrPath;
  }
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const checkFile = opts.isBinaryFile ?? ((filePath: string) => isBundledClaudeBinaryFileSync(filePath, platform));
  const delimiter = platform === 'win32' ? ';' : ':';
  const rawPath = (platform === 'win32' ? getWindowsEnvValue(env, 'PATH') : env.PATH) ?? '';
  const pathDirs = uniqueNonEmpty(rawPath.split(delimiter).map((d) => d.trim()));

  const onPath = searchBinaryInDirs(trimmed, pathDirs, { platform, env, isBinaryFile: checkFile });
  if (onPath) {
    return opts.preferBareIfOnPath ? trimmed : onPath;
  }
  const trailing = uniqueNonEmpty([...(opts.trailingDirs ?? [])]);
  if (trailing.length > 0) {
    const inFallback = searchBinaryInDirs(trimmed, trailing, { platform, env, isBinaryFile: checkFile });
    if (inFallback) return inFallback;
  }
  return trimmed;
}

export function getWindowsClaudeInstallCandidates(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const basename = path.basename(name);
  const hasExt = /\.(?:com|exe|cmd|bat)$/i.test(basename);
  const fileNames = hasExt ? [basename] : [`${basename}.exe`, `${basename}.com`, `${basename}.cmd`, `${basename}.bat`];
  const userProfile = getWindowsEnvValue(env, 'USERPROFILE');
  const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA');
  const programFiles = getWindowsEnvValue(env, 'ProgramFiles');
  const programFilesX86 = getWindowsEnvValue(env, 'ProgramFiles(x86)');
  const dirs = uniqueNonEmpty([
    ...getWindowsGlobalCliDirs(env),
    userProfile ? path.join(userProfile, '.local', 'bin') : undefined,
    localAppData ? path.join(localAppData, 'Programs', 'Claude') : undefined,
    localAppData ? path.join(localAppData, 'Programs', 'Claude Code') : undefined,
    programFiles ? path.join(programFiles, 'Claude') : undefined,
    programFiles ? path.join(programFiles, 'Claude Code') : undefined,
    programFilesX86 ? path.join(programFilesX86, 'Claude') : undefined,
    programFilesX86 ? path.join(programFilesX86, 'Claude Code') : undefined,
  ]);
  return dirs.flatMap((dir) => fileNames.map((fileName) => path.join(dir, fileName)));
}

export function resolveBinaryWithWindowsFallbacks(
  name: string,
  windowsCandidates: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return name;
  for (const candidate of windowsCandidates) {
    if (candidate && isRegularFileSync(candidate)) return candidate;
  }
  return resolveBinaryOnWindows(name, env, platform);
}

/** Common per-user `claude` install locations on macOS/Linux, checked when the
 *  daemon's (systemd/launchd) PATH is too sparse to contain `claude`. */
function getUnixClaudeInstallCandidates(): string[] {
  const home = process.env.HOME;
  return uniqueNonEmpty([
    home ? path.join(home, '.local', 'bin', 'claude') : undefined,
    home ? path.join(home, '.claude', 'local', 'claude') : undefined,
    home ? path.join(home, '.npm-global', 'bin', 'claude') : undefined,
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ]);
}

function isAbsoluteSmart(filePath: string): boolean {
  return path.isAbsolute(filePath) || path.win32.isAbsolute(filePath);
}

function hasPathSeparator(filePath: string): boolean {
  return filePath.includes('/') || filePath.includes('\\');
}

export function joinSmart(base: string, ...segments: string[]): string {
  if (base.includes('\\') || /^[A-Za-z]:/.test(base)) {
    return path.win32.join(base, ...segments);
  }
  return path.join(base, ...segments);
}

function dirnameSmart(filePath: string): string {
  if (filePath.includes('\\') || /^[A-Za-z]:/.test(filePath)) {
    return path.win32.dirname(filePath);
  }
  return path.dirname(filePath);
}

function findPackageRootUpwards(entryFilePath: string, packageName: string): string | null {
  let dir = dirnameSmart(entryFilePath);
  while (true) {
    const pkgJsonPath = joinSmart(dir, 'package.json');
    if (existsSync(pkgJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: unknown };
        if (parsed.name === packageName) return dir;
      } catch {
        return dir;
      }
    }
    const parent = dirnameSmart(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveExportTargetPath(pkgJson: Record<string, unknown>, subpathKey: string): string | null {
  const exportsField = pkgJson.exports;
  if (!exportsField || typeof exportsField !== 'object') {
    return subpathKey === '.' && typeof pkgJson.main === 'string' ? pkgJson.main : null;
  }
  const entry = (exportsField as Record<string, unknown>)[subpathKey];
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as Record<string, unknown>;
  for (const condition of ['node', 'import', 'default', 'require']) {
    const val = record[condition];
    if (typeof val === 'string') return val;
    if (val && typeof val === 'object') {
      const nested = (val as Record<string, unknown>).default;
      if (typeof nested === 'string') return nested;
    }
  }
  return null;
}

/** Resolve the installed root directory of a package via Node's standard
 *  module resolution (`import.meta.resolve`, `createRequire.resolve`, and
 *  `require.resolve.paths` + `exports` target validation). */
export function resolveNodePackageRoot(
  specifier: string,
  packageName = specifier,
): string | null {
  const checkSearchBase = (base: string): string | null => {
    const candidate = joinSmart(base, ...packageName.split('/'));
    const pkgJsonPath = joinSmart(candidate, 'package.json');
    if (!existsSync(pkgJsonPath)) return null;
    if (specifier === packageName) return candidate;
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as Record<string, unknown>;
      const subpath = specifier.startsWith(`${packageName}/`)
        ? `./${specifier.slice(packageName.length + 1)}`
        : '.';
      const target = resolveExportTargetPath(pkgJson, subpath);
      if (target && existsSync(joinSmart(candidate, target))) {
        return candidate;
      }
    } catch {
      // Ignore malformed package.json and continue searching.
    }
    return null;
  };

  try {
    if (typeof import.meta.resolve === 'function') {
      const resolvedUrl = import.meta.resolve(specifier);
      if (resolvedUrl.startsWith('file:')) {
        const resolvedPath = fileURLToPath(resolvedUrl);
        if (existsSync(resolvedPath)) {
          const root = findPackageRootUpwards(resolvedPath, packageName);
          if (root) return root;
        }
      }
    }
  } catch {
    // Fall back to CJS / package.json exports inspection below.
  }

  try {
    const req = createRequire(import.meta.url);
    try {
      const entry = req.resolve(specifier);
      const root = findPackageRootUpwards(entry, packageName);
      if (root) return root;
    } catch {
      // Specifier has no CJS entry or blocks `./package.json` export; check `resolve.paths` + package.json directly.
    }

    const searchPaths = req.resolve.paths(packageName) ?? [];
    for (const base of searchPaths) {
      const matched = checkSearchBase(base);
      if (matched) return matched;
    }
  } catch {
    // Package is not installed in the dependency tree.
  }

  return null;
}

export function isBundledClaudeBinaryFileSync(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface BundledClaudeCandidateOptions {
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture | string;
  env?: NodeJS.ProcessEnv;
  resolvePackageRoot?: (specifier: string, packageName?: string) => string | null;
}

/** Discover platform-bundled native `claude` / `claude.exe` candidates inside
 *  `@anthropic-ai/claude-agent-sdk` and its sibling platform packages, with an
 *  explicit `NODE_PATH` native-asset fallback after standard resolution. */
export function getBundledClaudeBinaryCandidates(opts: BundledClaudeCandidateOptions = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const env = opts.env ?? process.env;
  const resolvePkg = opts.resolvePackageRoot ?? ((spec, pkg) => resolveNodePackageRoot(spec, pkg));
  const suffix = `${platform}-${arch}`;
  const binName = platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates: string[] = [];
  const pkgNames = platform === 'linux'
    ? [`@anthropic-ai/claude-agent-sdk-${suffix}`, `@anthropic-ai/claude-agent-sdk-${suffix}-musl`]
    : [`@anthropic-ai/claude-agent-sdk-${suffix}`];

  for (const pkgName of pkgNames) {
    const root = resolvePkg(pkgName, pkgName);
    if (root) candidates.push(joinSmart(root, binName));
  }
  const mainRoot = resolvePkg('@anthropic-ai/claude-agent-sdk', '@anthropic-ai/claude-agent-sdk');
  if (mainRoot) {
    const scopeDir = dirnameSmart(mainRoot);
    candidates.push(joinSmart(scopeDir, `claude-agent-sdk-${suffix}`, binName));
  }
  const allowNodePathFallback = !opts.resolvePackageRoot || opts.resolvePackageRoot === resolveNodePackageRoot;
  if (allowNodePathFallback && typeof env.NODE_PATH === 'string' && env.NODE_PATH.trim()) {
    const nodePathEntries = uniqueNonEmpty(
      env.NODE_PATH.split(env.NODE_PATH.includes(';') ? ';' : path.delimiter),
    );
    for (const base of nodePathEntries) {
      for (const pkgName of pkgNames) {
        candidates.push(joinSmart(base, ...pkgName.split('/'), binName));
      }
    }
  }
  return uniqueNonEmpty(candidates);
}

/** Locate the native `claude` (`claude.exe` on Windows) binary that ships inside
 *  `@anthropic-ai/claude-agent-sdk`'s platform-specific sibling package. */
function resolveBundledClaudeBinary(
  opts: BundledClaudeCandidateOptions & { isBinaryFile?: (filePath: string) => boolean } = {},
): string | undefined {
  const platform = opts.platform ?? process.platform;
  const checkFile = opts.isBinaryFile ?? ((filePath: string) => isBundledClaudeBinaryFileSync(filePath, platform));
  for (const candidate of getBundledClaudeBinaryCandidates({ ...opts, platform })) {
    if (checkFile(candidate)) return candidate;
  }
  return undefined;
}

export interface ResolveClaudeCodePathOptions extends BundledClaudeCandidateOptions {
  isBinaryFile?: (filePath: string) => boolean;
}

/** Resolve a CLI path suitable for passing to an SDK option like
 *  `pathToClaudeCodeExecutable`.
 *
 *  Windows: preserves explicit paths, resolves bundled native `claude.exe` for
 *  the default `'claude'` binary name, then falls back to common install dirs /
 *  PATH and unwraps npm `.cmd`/`.bat` shims to their `.js`/`.mjs`/`.cjs`
 *  entrypoints or direct native `.exe` targets (zero extra args, within the
 *  wrapper boundary).
 *
 *  macOS/Linux: a daemon launched by systemd/launchd has a sparse PATH that
 *  usually lacks `claude`, so for default `'claude'` we resolve the bundled
 *  binary, then common per-user install locations, then bare PATH lookup.
 *  An explicit caller-provided name/path is always honoured. */
export function resolveClaudeCodePathForSdk(
  name = 'claude',
  opts: ResolveClaudeCodePathOptions = {},
): string {
  const platform = opts.platform ?? process.platform;
  const checkFile = opts.isBinaryFile ?? ((filePath: string) => isBundledClaudeBinaryFileSync(filePath, platform));
  const isDefaultClaude = name === 'claude';

  if (platform === 'win32') {
    if (isAbsoluteSmart(name) || hasPathSeparator(name)) {
      return unwrapWindowsCmdShimForSdkPath(name, checkFile);
    }
    if (isDefaultClaude) {
      const bundled = resolveBundledClaudeBinary({ ...opts, platform, isBinaryFile: checkFile });
      if (bundled) return bundled;
    }
    const resolved = resolveBinaryWithWindowsFallbacks(name, getWindowsClaudeInstallCandidates(name));
    return unwrapWindowsCmdShimForSdkPath(resolved, checkFile);
  }
  if (!isDefaultClaude) return name;
  const bundled = resolveBundledClaudeBinary({ ...opts, platform, isBinaryFile: checkFile });
  if (bundled) return bundled;
  for (const candidate of getUnixClaudeInstallCandidates()) {
    if (checkFile(candidate)) return candidate;
  }
  return name;
}

/**
 * Resolve the standalone `claude` CLI binary for process/PTY sessions (never
 * the SDK-bundled binary). Preserves explicit paths and PATH priority first,
 * then falls back to `~/.local/bin`, `~/.claude/local`, `~/.npm-global/bin`,
 * and Windows Claude/npm directories.
 */
export function resolveClaudeCodePathForPty(
  name = 'claude',
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    isBinaryFile?: (filePath: string) => boolean;
  } = {},
): string {
  return resolveCliBinaryWithFallback(name, {
    platform: opts.platform,
    env: opts.env,
    trailingDirs: getUserClaudePtyDirs(opts),
    preferBareIfOnPath: true,
    isBinaryFile: opts.isBinaryFile,
  });
}

function getWindowsAgyInstallCandidates(name: string): string[] {
  const basename = path.basename(name);
  const hasExt = /\.[^\\/]+$/.test(basename);
  const fileNames = hasExt ? [basename] : [basename, `${basename}.exe`, `${basename}.cmd`, `${basename}.bat`];
  const dirs = uniqueNonEmpty([
    ...getWindowsGlobalCliDirs(),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin') : undefined,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'bin') : undefined,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'antigravity-cli', 'bin') : undefined,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'bin') : undefined,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.gemini', 'antigravity-cli', 'bin') : undefined,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.local', 'bin') : undefined,
  ]);
  return dirs.flatMap((dir) => fileNames.map((fileName) => path.join(dir, fileName)));
}

/** Common per-user `agy` install locations on macOS/Linux, checked when the
 *  daemon's (systemd/launchd) PATH is too sparse to contain `agy`. */
function getUnixAgyInstallCandidates(): string[] {
  const home = process.env.HOME;
  return uniqueNonEmpty([
    home ? path.join(home, '.local', 'bin', 'agy') : undefined,
    home ? path.join(home, '.gemini', 'antigravity-cli', 'bin', 'agy') : undefined,
    home ? path.join(home, '.gemini', 'antigravity', 'bin', 'agy') : undefined,
    home ? path.join(home, '.npm-global', 'bin', 'agy') : undefined,
    '/usr/local/bin/agy',
    '/opt/homebrew/bin/agy',
    '/usr/bin/agy',
    '/bin/agy',
  ]);
}

/** Resolve a CLI path for Google Antigravity (`agy`).
 *  Under systemd/launchd, PATH is often sparse and omits ~/.local/bin/agy.
 *  Checks explicit config, per-user paths, system paths, and PATH. */
export function resolveAgyPathForSdk(name = 'agy'): string {
  if (process.platform === 'win32') {
    const resolved = resolveBinaryWithWindowsFallbacks(name, getWindowsAgyInstallCandidates(name));
    return unwrapNpmCmdShimToJsPath(resolved);
  }
  if (name !== 'agy') {
    if (path.isAbsolute(name)) return name;
    for (const candidate of getUnixAgyInstallCandidates()) {
      if (path.basename(candidate) === name && existsSync(candidate)) return candidate;
    }
    return name;
  }
  for (const candidate of getUnixAgyInstallCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

export type ResolveCodexPathOptions = Pick<ResolveOpenCodeCliOptions, 'env' | 'platform' | 'homeDir' | 'isElevated'>;

function findCodexOnWindowsDirs(dirs: readonly string[], env: NodeJS.ProcessEnv): string | null {
  const pathExtRaw = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  const exts = uniqueNonEmpty(pathExtRaw.split(';').flatMap((e) => [e.toLowerCase(), e]));
  const extsToTry = [...exts, ''];
  for (const dir of dirs) {
    for (const ext of extsToTry) {
      const candidate = path.join(dir, `codex${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveCodexPath(name: string, mode: 'sdk' | 'pty', opts: ResolveCodexPathOptions = {}): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed !== 'codex') {
    return name;
  }
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform === 'win32') {
    const pathDirs = uniqueNonEmpty((env.PATH ?? '').split(';'));
    const onPath = findCodexOnWindowsDirs(pathDirs, env);
    if (onPath) {
      if (mode === 'pty') return trimmed;
      return unwrapNpmCmdShimToJsPath(onPath);
    }
    const globalDirs = uniqueNonEmpty([
      env.APPDATA ? path.join(env.APPDATA, 'npm') : undefined,
      env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Roaming', 'npm') : undefined,
    ]);
    const inGlobal = findCodexOnWindowsDirs(globalDirs, env);
    if (inGlobal) {
      if (mode === 'pty') return inGlobal;
      return unwrapNpmCmdShimToJsPath(inGlobal);
    }
    const home = opts.homeDir ?? (env.USERPROFILE || env.HOME || homedir());
    if (home && canUseOpenCodeHomeFallbackSync('win32', home, { env, isElevated: opts.isElevated })) {
      const homeBin = path.win32.join(home, '.codex', 'bin', 'codex.exe');
      if (isBundledClaudeBinaryFileSync(homeBin, 'win32')) return homeBin;
    }
    return trimmed;
  }
  const pathDirs = (env.PATH ?? '').split(':').map((d) => d.trim()).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'codex');
    if (isBundledClaudeBinaryFileSync(candidate, platform)) {
      return trimmed;
    }
  }
  const home = opts.homeDir ?? (env.HOME || homedir());
  if (home && canUseOpenCodeHomeFallbackSync(platform, home, { env, isElevated: opts.isElevated })) {
    const homeBin = path.join(home, '.codex', 'bin', 'codex');
    if (isBundledClaudeBinaryFileSync(homeBin, platform)) {
      return homeBin;
    }
  }
  return trimmed;
}

export function resolveCodexPathForSdk(name = 'codex', opts: ResolveCodexPathOptions = {}): string {
  return resolveCodexPath(name, 'sdk', opts);
}

export function resolveCodexPathForPty(name = 'codex', opts: ResolveCodexPathOptions = {}): string {
  return resolveCodexPath(name, 'pty', opts);
}

function getUnixMuseCodeInstallCandidates(): string[] {
  const home = process.env.HOME;
  return uniqueNonEmpty([
    home ? path.join(home, '.local', 'bin', 'muse') : undefined,
    home ? path.join(home, '.muse', 'bin', 'muse') : undefined,
    home ? path.join(home, '.npm-global', 'bin', 'muse') : undefined,
    '/usr/local/bin/muse',
    '/opt/homebrew/bin/muse',
    '/usr/bin/muse',
    '/bin/muse',
  ]);
}

/** Resolve a CLI path for Muse Code (`muse`).
 *  Under systemd/launchd, PATH is often sparse and omits ~/.local/bin/muse.
 *  Checks explicit config, per-user paths, system paths, and PATH. */
export function resolveMuseCodePathForSdk(name = 'muse'): string {
  if (process.platform === 'win32') {
    return name;
  }
  if (name !== 'muse') {
    if (path.isAbsolute(name)) return name;
    for (const candidate of getUnixMuseCodeInstallCandidates()) {
      if (path.basename(candidate) === name && existsSync(candidate)) return candidate;
    }
    return name;
  }
  for (const candidate of getUnixMuseCodeInstallCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

function getWindowsGrokInstallCandidates(name: string): string[] {
  const basename = path.basename(name);
  const hasExt = /\.[^\\/]+$/.test(basename);
  const fileNames = hasExt ? [basename] : [basename, `${basename}.exe`, `${basename}.cmd`, `${basename}.bat`];
  const grokHome = process.env.GROK_HOME;
  const dirs = uniqueNonEmpty([
    ...getWindowsGlobalCliDirs(),
    grokHome ? path.join(grokHome, 'bin') : undefined,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.grok', 'bin') : undefined,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'grok', 'bin') : undefined,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'grok') : undefined,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'grok', 'bin') : undefined,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.local', 'bin') : undefined,
  ]);
  return dirs.flatMap((dir) => fileNames.map((fileName) => path.join(dir, fileName)));
}

function getUnixGrokInstallCandidates(): string[] {
  const home = process.env.HOME;
  const grokHome = process.env.GROK_HOME;
  return uniqueNonEmpty([
    grokHome ? path.join(grokHome, 'bin', 'grok') : undefined,
    home ? path.join(home, '.grok', 'bin', 'grok') : undefined,
    home ? path.join(home, '.local', 'bin', 'grok') : undefined,
    home ? path.join(home, '.npm-global', 'bin', 'grok') : undefined,
    '/usr/local/bin/grok',
    '/opt/homebrew/bin/grok',
    '/usr/bin/grok',
    '/bin/grok',
  ]);
}

/** Resolve a CLI path for Grok (`grok`).
 *  Under systemd/launchd, PATH is often sparse and omits ~/.grok/bin or ~/.local/bin.
 *  Checks explicit config, per-user paths, system paths, and PATH. */
export function resolveGrokPathForSdk(name = 'grok'): string {
  if (process.platform === 'win32') {
    const resolved = resolveBinaryWithWindowsFallbacks(name, getWindowsGrokInstallCandidates(name));
    return unwrapNpmCmdShimToJsPath(resolved);
  }
  if (name !== 'grok') {
    if (path.isAbsolute(name)) return name;
    for (const candidate of getUnixGrokInstallCandidates()) {
      if (path.basename(candidate) === name && existsSync(candidate)) return candidate;
    }
    return name;
  }
  for (const candidate of getUnixGrokInstallCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

function isRegularFileSync(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFileSync(filePath: string): boolean {
  if (!isRegularFileSync(filePath)) return false;
  if (process.platform !== 'win32') {
    try {
      accessSync(filePath, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

function getWindowsCursorCandidateDirs(
  env: NodeJS.ProcessEnv = process.env,
  home: string | undefined = env.USERPROFILE,
  joinFn: (...parts: string[]) => string = path.join,
): string[] {
  return uniqueNonEmpty([
    env.LOCALAPPDATA ? joinFn(env.LOCALAPPDATA, 'cursor-agent') : undefined,
    env.LOCALAPPDATA ? joinFn(env.LOCALAPPDATA, 'Programs', 'cursor-agent') : undefined,
    home ? joinFn(home, '.local', 'bin') : undefined,
    home ? joinFn(home, '.cursor', 'bin') : undefined,
  ]);
}

export function getWindowsCursorSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  home: string | undefined = env.USERPROFILE,
  joinFn: (...parts: string[]) => string = path.join,
): string[] {
  return uniqueNonEmpty([
    ...getWindowsCursorCandidateDirs(env, home, joinFn),
    env.APPDATA ? joinFn(env.APPDATA, 'npm') : undefined,
    home ? joinFn(home, 'AppData', 'Roaming', 'npm') : undefined,
  ]);
}

/** Common install locations on macOS/Linux for Cursor Agent CLI (`cursor-agent` or `agent`).
 *  Newer Cursor CLI releases install `agent` alongside (or instead of) `cursor-agent`
 *  under `~/.local/bin`, which sparse systemd/launchd daemon PATHs omit. */
export function getUnixCursorCandidateDirs(
  home: string | undefined = process.env.HOME,
  joinFn: (...parts: string[]) => string = path.posix.join,
): string[] {
  return uniqueNonEmpty([
    home ? joinFn(home, '.local', 'bin') : undefined,
    home ? joinFn(home, '.cursor', 'bin') : undefined,
    home ? joinFn(home, '.npm-global', 'bin') : undefined,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ]);
}

function findExecutableOnUnixDirs(binName: string, extraDirs: string[]): string | null {
  const pathEnv = process.env.PATH ?? '';
  const searchDirs = uniqueNonEmpty([
    ...pathEnv.split(':'),
    ...extraDirs,
  ]);
  for (const dir of searchDirs) {
    const candidate = path.join(dir, binName);
    if (isExecutableFileSync(candidate)) return candidate;
  }
  return null;
}

const SUPPORTED_CURSOR_WIN_EXTS = new Set(['.com', '.exe', '.bat', '.cmd']);

export function getSupportedCursorWindowsExts(pathExtRaw?: string): string[] {
  const raw = pathExtRaw ?? '.COM;.EXE;.BAT;.CMD';
  const filtered = uniqueNonEmpty(raw.split(';'))
    .filter((ext) => SUPPORTED_CURSOR_WIN_EXTS.has(ext.toLowerCase()));
  return uniqueNonEmpty(filtered.flatMap((ext) => [ext.toLowerCase(), ext]));
}

function listWindowsCandidateFilesInDir(dir: string, bin: string, exts: string[]): string[] {
  const hasSupportedExt = [...SUPPORTED_CURSOR_WIN_EXTS].some((ext) => bin.toLowerCase().endsWith(ext));
  const names = hasSupportedExt ? [bin] : exts.map((ext) => `${bin}${ext}`);
  const out: string[] = [];
  for (const fileName of names) {
    const candidate = path.join(dir, fileName);
    if (isRegularFileSync(candidate)) out.push(candidate);
  }
  return out;
}

interface CmdToken {
  value: string;
  quoted: boolean;
}

function splitCmdTokensWithQuotes(line: string): CmdToken[] | null {
  const tokens: CmdToken[] = [];
  let current = '';
  let inQuotes = false;
  let sawQuoteInToken = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      sawQuoteInToken = true;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0 || sawQuoteInToken) {
        tokens.push({ value: current, quoted: sawQuoteInToken });
        current = '';
        sawQuoteInToken = false;
      }
      continue;
    }
    current += ch;
  }
  if (inQuotes) return null;
  if (current.length > 0 || sawQuoteInToken) {
    tokens.push({ value: current, quoted: sawQuoteInToken });
  }
  return tokens;
}

function splitCmdTokens(line: string): string[] {
  return (splitCmdTokensWithQuotes(line) ?? []).map((t) => t.value);
}

function expandBatchString(rawValue: string, dp0: string, vars: Record<string, string>): string {
  const resolveVar = (key: string): string | undefined => {
    const upper = key.toUpperCase();
    const direct = vars[upper] ?? process.env[key] ?? process.env[upper];
    if (direct !== undefined) return direct;
    if (upper === 'SYSTEMROOT') return 'C:\\Windows';
    return undefined;
  };
  const expanded = rawValue
    .replace(/%~dp0\\?/gi, `${dp0}${path.sep}`)
    .replace(/%dp0%[\\/]?/gi, `${dp0}${path.sep}`)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, key: string) => resolveVar(key) ?? m)
    .replace(/!([A-Za-z_][A-Za-z0-9_]*)!/g, (m, key: string) => resolveVar(key) ?? m);
  return expanded;
}

function normalizeBatchPath(rawPath: string): string {
  // Support Windows backslash script separators when tests fake platform='win32' on POSIX temp dirs.
  if (rawPath.startsWith('/')) {
    return path.normalize(rawPath.replace(/\\/g, '/'));
  }
  return path.normalize(rawPath);
}

function baseNameSmart(filePath: string): string {
  return filePath.split(/[\\/]/).at(-1) ?? filePath;
}

function expandBatchPath(rawValue: string, dp0: string, vars: Record<string, string>): string {
  const expanded = expandBatchString(rawValue, dp0, vars);
  return normalizeBatchPath(expanded);
}

const CURSOR_PS1_VERSION_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/i;

function compareCursorVersionDirsDesc(a: string, b: string): number {
  const toSortableParts = (ver: string): { dateNum: number; ver: string } => {
    const datePart = ver.split('-')[0] ?? '';
    const parts = datePart.split('.');
    if (parts.length !== 3) return { dateNum: 0, ver };
    const dateNum = Number(`${parts[0]}${parts[1]!.padStart(2, '0')}${parts[2]!.padStart(2, '0')}`);
    return { dateNum: Number.isFinite(dateNum) ? dateNum : 0, ver };
  };
  const pa = toSortableParts(a);
  const pb = toSortableParts(b);
  if (pb.dateNum !== pa.dateNum) return pb.dateNum - pa.dateNum;
  return b.localeCompare(a, undefined, { numeric: true });
}

function extractPs1FixedNodeFlags(ps1Content: string): string[] {
  const match = ps1Content.match(/&\s+["']?\$[A-Za-z_]\w*["']?\s+([^\r\n]+?)\s+["']?\$scriptPath[\\/][^"'\s]*index\.js["']?\s+\$args/i);
  if (!match?.[1]) return [];
  return splitCmdTokens(match[1]);
}

interface CursorPs1Resolution {
  active: ResolvedExecutable | null;
}

function resolveCursorVersionDirExecutable(verDir: string, fixedFlags: string[]): ResolvedExecutable | null {
  const verNode = joinSmart(verDir, 'node.exe');
  const verIndex = joinSmart(verDir, 'index.js');
  if (isRegularFileSync(verNode) && isRegularFileSync(verIndex)) {
    return { executable: verNode, prependArgs: [...fixedFlags, verIndex] };
  }
  for (const exeName of ['cursor-agent.exe', 'agent.exe']) {
    const exePath = joinSmart(verDir, exeName);
    if (isRegularFileSync(exePath)) return { executable: exePath, prependArgs: [] };
  }
  return null;
}

function sanitizeCursorVersionPinSegment(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\\/:*?"<>|\0\s~]/.test(trimmed)) return null;
  if (trimmed === '.' || trimmed === '..' || trimmed.endsWith('.')) return null;
  if (/\.new$/i.test(trimmed)) return null;
  return trimmed;
}

function parseActiveCursorVersionPin(raw: string): string | null {
  const segment = sanitizeCursorVersionPinSegment(raw);
  if (!segment) return null;
  return CURSOR_PS1_VERSION_RE.test(segment) ? segment : null;
}

function resolveFormalVersionDirExecutable(versionsDir: string, activeVer: string, fixedFlags: string[]): ResolvedExecutable | null {
  const validPin = parseActiveCursorVersionPin(activeVer);
  if (!validPin) return null;
  let matchedName: string | null = null;
  try {
    const entries = readdirSync(versionsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!parseActiveCursorVersionPin(entry.name)) continue;
      if (entry.name.toLowerCase() === validPin.toLowerCase()) {
        matchedName = entry.name;
        break;
      }
    }
  } catch {
    return null;
  }
  if (!matchedName) return null;
  const verDir = joinSmart(versionsDir, matchedName);
  try {
    const resolvedBase = baseNameSmart(realpathSync(verDir));
    if (!parseActiveCursorVersionPin(resolvedBase)) return null;
  } catch {
    return null;
  }
  return resolveCursorVersionDirExecutable(verDir, fixedFlags);
}

function resolveCursorPs1LauncherPlan(ps1Path: string): CursorPs1Resolution | null {
  let content: string;
  try {
    content = readFileSync(ps1Path, 'utf8');
  } catch {
    return null;
  }
  const ps1Dir = dirnameSmart(ps1Path);
  const fixedFlags = extractPs1FixedNodeFlags(content);

  // Case 1: flat package layout with node.exe + index.js in scriptPath (cursor-agent.ps1)
  const flatNode = joinSmart(ps1Dir, 'node.exe');
  const flatIndex = joinSmart(ps1Dir, 'index.js');
  if (isRegularFileSync(flatNode) && isRegularFileSync(flatIndex)) {
    return { active: { executable: flatNode, prependArgs: [...fixedFlags, flatIndex] } };
  }

  const versionsDir = joinSmart(ps1Dir, 'versions');
  const hasPromoteHook = /promote-staged\.cmd/i.test(content) && isRegularFileSync(joinSmart(versionsDir, 'promote-staged.cmd'));

  // Case 2: active.txt version pin (check both scriptPath\active.txt and scriptPath\versions\active.txt)
  for (const activeFile of [joinSmart(ps1Dir, 'active.txt'), joinSmart(versionsDir, 'active.txt')]) {
    if (!isRegularFileSync(activeFile)) continue;
    let rawPin = '';
    try {
      rawPin = readFileSync(activeFile, 'utf8').trim();
    } catch {
      return null;
    }
    const activeVer = sanitizeCursorVersionPinSegment(rawPin);
    if (!activeVer) {
      // Pin points to a staged `.new` name or Windows synonym/traversal path:
      // ignore the invalid pin and fall through to validated formal/staged-promote resolution.
      continue;
    }
    const activeExec = resolveFormalVersionDirExecutable(versionsDir, activeVer, fixedFlags);
    if (activeExec) {
      return { active: activeExec };
    }
    // Never treat an unpromoted `.new` directory as an active direct executable;
    // when promote-staged hook is armed, allow promotion-only attempt (`active: null`).
    if (hasPromoteHook && resolveCursorVersionDirExecutable(joinSmart(versionsDir, `${activeVer}.new`), fixedFlags)) {
      return { active: null };
    }
    // Fail closed if formal pin points to an incomplete/missing directory.
    return null;
  }

  // Case 3: official dist-package cursor-agent.ps1 versioned lookup (only when .ps1 checks $scriptPath\versions + Parse-VersionString/version regex)
  const hasVersionsLookup = /\$scriptPath[\\/]versions/i.test(content) && (/Parse-VersionString/i.test(content) || /versions/i.test(content));
  if (!hasVersionsLookup) return null;

  try {
    const dirEntries = readdirSync(versionsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink());
    const entries = dirEntries
      .filter((entry) => parseActiveCursorVersionPin(entry.name) !== null)
      .map((entry) => entry.name)
      .sort(compareCursorVersionDirsDesc);
    for (const ver of entries) {
      const activeExec = resolveFormalVersionDirExecutable(versionsDir, ver, fixedFlags);
      if (activeExec) {
        return { active: activeExec };
      }
    }
    // A staged `.new` update directory with promote-staged hook proves promotion may be attempted,
    // NEVER that `.new` itself can be launched directly when promotion fails or does not activate it.
    if (hasPromoteHook) {
      const stagedEntries = dirEntries
        .filter((entry) => /\.new$/i.test(entry.name) && parseActiveCursorVersionPin(entry.name.slice(0, -4)) !== null)
        .map((entry) => entry.name)
        .sort((a, b) => compareCursorVersionDirsDesc(a.slice(0, -4), b.slice(0, -4)));
      for (const stagedName of stagedEntries) {
        if (resolveCursorVersionDirExecutable(joinSmart(versionsDir, stagedName), fixedFlags)) {
          return { active: null };
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function isBatchForwardArgsToken(token: string): boolean {
  return /^%(?:\*|~?[0-9]+)$/i.test(token);
}

export interface CursorWindowsLaunchPlan {
  /** Direct Node/binary entrypoint to spawn with user prompts and arbitrary argv (zero PowerShell second hop).
   *  Null when only an unpromoted `.new` staged directory + promote hook exists with no active version yet. */
  direct: ResolvedExecutable | null;
  /** Official wrapper invocation (e.g. `powershell.exe -File cursor-agent.ps1`) used ONLY with
   *  trusted fixed args such as `--version` to execute staged `.new` promotion before re-resolving `direct`. */
  promoteStep?: ResolvedExecutable;
  /** Versions directory where staged `.new` updates live, if applicable. */
  stagedVersionsDir?: string;
}

export function hasPendingCursorStagedUpdate(plan: CursorWindowsLaunchPlan): boolean {
  if (!plan.promoteStep || !plan.stagedVersionsDir) return false;
  try {
    const entries = readdirSync(plan.stagedVersionsDir, { withFileTypes: true });
    return entries.some((entry) => entry.isDirectory() && entry.name.endsWith('.new'));
  } catch {
    return false;
  }
}

/** Resolve ONLY Cursor-specific Windows `.cmd`/`.bat` wrappers into `{ direct, promoteStep }`.
 *  Never guesses arbitrary `versions/` folders for unrecognized `.cmd` files,
 *  and never alters shared non-Cursor provider `resolveExecutableForSpawn()` paths. */
export function resolveCursorCmdLauncherPlan(cmdPath: string, depth = 0): CursorWindowsLaunchPlan | null {
  if (depth > 3) return null;
  const npmScript = parseNpmCmdShim(cmdPath);
  if (npmScript && isRegularFileSync(npmScript)) {
    return { direct: { executable: process.execPath, prependArgs: [npmScript] } };
  }
  let content: string;
  try {
    content = readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const dp0 = dirnameSmart(cmdPath);
  const vars: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^(@?rem\b|::)/i.test(trimmed)) continue;

    // Handle trailing-backslash strip idiom from Cursor's official cursor-agent.cmd:
    //   if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"
    const stripSlashMatch = trimmed.match(/^if\s+"%([A-Za-z_][A-Za-z0-9_]*):~-1%"\s*==\s*"\\"\s+set\s+"?\1=[^"]*"?/i);
    if (stripSlashMatch) {
      const key = stripSlashMatch[1]!.toUpperCase();
      if (vars[key]?.endsWith('\\') || vars[key]?.endsWith('/')) {
        vars[key] = vars[key]!.slice(0, -1);
      }
      continue;
    }

    // Read active version pin if the batch script explicitly reads active.txt into a var:
    //   set /p ACTIVE_VER=<"%~dp0versions\active.txt"
    const setPromptMatch = trimmed.match(/^set\s+\/p\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*<\s*"?([^"\r\n]+)"?$/i);
    if (setPromptMatch) {
      const varKey = setPromptMatch[1]!.toUpperCase();
      const activePath = expandBatchPath(setPromptMatch[2]!.trim(), dp0, vars);
      if (!isRegularFileSync(activePath)) return null;
      try {
        const val = parseActiveCursorVersionPin(readFileSync(activePath, 'utf8'));
        if (!val) return null;
        vars[varKey] = val;
      } catch {
        return null;
      }
      continue;
    }

    const setMatch = trimmed.match(/^set\s+(?:"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"|([A-Za-z_][A-Za-z0-9_]*)=([^\r\n]+?))$/i);
    if (setMatch) {
      const key = (setMatch[1] ?? setMatch[3] ?? '').toUpperCase();
      const rawVal = (setMatch[2] ?? setMatch[4] ?? '').trim();
      if (key && rawVal) {
        vars[key] = expandBatchString(rawVal, dp0, vars);
      }
      continue;
    }

    // Skip installer staged-promote pre-hook (`if exist "%~dp0versions\promote-staged.cmd" call ...`)
    if (/promote-staged\.cmd/i.test(trimmed)) continue;
    if (/^(@?echo|setlocal|endlocal|goto|exit|if\s+errorlevel)\b/i.test(trimmed)) continue;

    // Inspect executable statements that forward CLI arguments (%* / %1) or invoke known launcher targets
    const rawTokens = splitCmdTokens(trimmed);
    if (rawTokens.length === 0) continue;
    const expandedTokens = rawTokens.map((t) => expandBatchString(t, dp0, vars));
    const hasForwardArgs = expandedTokens.some(isBatchForwardArgsToken);
    if (!hasForwardArgs && !/powershell(?:\.exe)?$/i.test(expandedTokens[0] ?? '') && !/(?:cursor-agent|agent)\.ps1$/i.test(expandedTokens.join(' '))) {
      continue;
    }

    const cmdTokens = expandedTokens.filter((t) => !isBatchForwardArgsToken(t));
    const headRaw = cmdTokens[0] ?? '';
    const headBase = baseNameSmart(headRaw).toLowerCase();

    // Case A: official Cursor `.cmd` delegating to `%SystemRoot%\...\powershell.exe ... -File "<ps1>" %*`
    // Use powershell.exe ONLY as `promoteStep` with trusted fixed `--version` when staged `.new` updates exist,
    // while `direct` invokes the resolved bundled node.exe + index.js directly via native Win32 argv.
    if (headBase === 'powershell.exe' || headBase === 'powershell') {
      const fileFlagIdx = cmdTokens.findIndex((t) => /^-file$/i.test(t));
      const ps1TokenIdx = fileFlagIdx >= 0 ? fileFlagIdx + 1 : cmdTokens.findIndex((t) => /\.ps1$/i.test(t));
      const ps1Raw = ps1TokenIdx >= 0 ? cmdTokens[ps1TokenIdx] : undefined;
      if (ps1Raw) {
        const ps1Path = normalizeBatchPath(ps1Raw);
        const ps1Plan = isRegularFileSync(ps1Path) ? resolveCursorPs1LauncherPlan(ps1Path) : null;
        if (ps1Plan) {
          const powershellExe = headRaw.includes('/') || headRaw.includes('\\')
            ? path.win32.normalize(headRaw)
            : headRaw;
          const psArgs = cmdTokens.slice(1).map((tok, i) => (i + 1 === ps1TokenIdx ? ps1Path : tok));
          return {
            direct: ps1Plan.active,
            promoteStep: { executable: powershellExe, prependArgs: psArgs },
            stagedVersionsDir: joinSmart(dirnameSmart(ps1Path), 'versions'),
          };
        }
      }
      continue;
    }

    // Case B: direct node invocation with optional fixed flags before `.js`/`.mjs`/`.cjs` entrypoint
    if (headBase === 'node.exe' || headBase === 'node') {
      const scriptIdx = cmdTokens.findIndex((t, idx) => idx >= 1 && /\.(?:js|mjs|cjs)$/i.test(t));
      if (scriptIdx >= 1) {
        const scriptPath = normalizeBatchPath(cmdTokens[scriptIdx]!);
        if (isRegularFileSync(scriptPath)) {
          const hasExplicitDir = headRaw.includes('/') || headRaw.includes('\\');
          const explicitNode = normalizeBatchPath(headRaw);
          if (hasExplicitDir && !isRegularFileSync(explicitNode)) {
            continue;
          }
          const nodeExe = hasExplicitDir ? explicitNode : process.execPath;
          const fixedArgs = cmdTokens.slice(1, scriptIdx);
          return { direct: { executable: nodeExe, prependArgs: [...fixedArgs, scriptPath] } };
        }
      }
      continue;
    }

    // Case C: direct binary `.exe` invocation with optional fixed flags
    if (/\.exe$/i.test(headRaw) && headBase !== 'cmd.exe') {
      const exePath = normalizeBatchPath(headRaw);
      if (isRegularFileSync(exePath)) {
        return { direct: { executable: exePath, prependArgs: cmdTokens.slice(1) } };
      }
      continue;
    }

    // Case D: nested `.cmd`/`.bat` call (`call "..." %*`)
    if (/^call$/i.test(headBase) && cmdTokens[1] && /\.(?:cmd|bat)$/i.test(cmdTokens[1])) {
      const nestedCmd = normalizeBatchPath(cmdTokens[1]);
      if (nestedCmd.toLowerCase() !== cmdPath.toLowerCase() && isRegularFileSync(nestedCmd)) {
        const nested = resolveCursorCmdLauncherPlan(nestedCmd, depth + 1);
        if (nested) {
          return {
            direct: nested.direct
              ? { executable: nested.direct.executable, prependArgs: [...nested.direct.prependArgs, ...cmdTokens.slice(2)] }
              : null,
            ...(nested.promoteStep ? { promoteStep: nested.promoteStep } : {}),
            ...(nested.stagedVersionsDir ? { stagedVersionsDir: nested.stagedVersionsDir } : {}),
          };
        }
      }
    }
  }

  return null;
}

export function resolveCursorCmdLauncher(cmdPath: string, depth = 0): ResolvedExecutable | null {
  return resolveCursorCmdLauncherPlan(cmdPath, depth)?.direct ?? null;
}

function resolveCursorExplicitWindowsPlan(target: string): CursorWindowsLaunchPlan | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  if (/\.(exe|com)$/i.test(trimmed)) {
    return isRegularFileSync(trimmed) ? { direct: { executable: trimmed, prependArgs: [] } } : null;
  }
  if (/\.(?:js|mjs|cjs)$/i.test(trimmed)) {
    return isRegularFileSync(trimmed) ? { direct: { executable: process.execPath, prependArgs: [trimmed] } } : null;
  }
  if (/\.(cmd|bat)$/i.test(trimmed)) {
    return resolveCursorCmdLauncherPlan(trimmed);
  }
  return null;
}

export function isExcludedWindowsCursorAgentPath(
  candidatePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const normalized = candidatePath.trim().replace(/\//g, '\\').toLowerCase();
  if (!normalized) return false;
  if (/(?:^|\\)\.grok\\bin(?:\\|$)/.test(normalized)) return true;
  const grokHome = getWindowsEnvValue(env, 'GROK_HOME')?.trim();
  if (grokHome) {
    const grokBin = joinSmart(grokHome, 'bin').replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
    if (normalized === grokBin || normalized.startsWith(`${grokBin}\\`)) return true;
  }
  return false;
}

/** Resolve Cursor Agent into a launch plan: `direct` (native binary/Node entrypoint for safe argv prompt delivery)
 *  and optional `promoteStep` (official PowerShell wrapper for fixed `--version` / staged `.new` promotion). */
export function resolveCursorLaunchPlan(nameOrPath = 'cursor-agent'): CursorWindowsLaunchPlan {
  const trimmed = nameOrPath.trim();
  if (process.platform !== 'win32') {
    return { direct: { executable: trimmed || 'cursor-agent', prependArgs: [] } };
  }

  if (trimmed && (isAbsoluteSmart(trimmed) || hasPathSeparator(trimmed))) {
    const explicitPlan = resolveCursorExplicitWindowsPlan(trimmed);
    if (explicitPlan) return explicitPlan;
    return { direct: { executable: trimmed, prependArgs: [] } };
  }

  const exts = getSupportedCursorWindowsExts(process.env.PATHEXT);
  const pathDirs = (process.env.PATH ?? '').split(';');
  const searchDirs = [...pathDirs, ...getWindowsCursorSearchDirs()];
  const bins = !trimmed || trimmed === 'cursor-agent' ? ['cursor-agent', 'agent'] : [trimmed];

  for (const bin of bins) {
    for (const dir of uniqueNonEmpty(searchDirs)) {
      for (const candidate of listWindowsCandidateFilesInDir(dir, bin, exts)) {
        if (bin.toLowerCase() === 'agent' && isExcludedWindowsCursorAgentPath(candidate)) {
          continue;
        }
        if (/\.(exe|com)$/i.test(candidate)) {
          return { direct: { executable: candidate, prependArgs: [] } };
        }
        if (/\.(?:js|mjs|cjs)$/i.test(candidate)) {
          return { direct: { executable: process.execPath, prependArgs: [candidate] } };
        }
        if (/\.(cmd|bat)$/i.test(candidate)) {
          const plan = resolveCursorCmdLauncherPlan(candidate);
          if (plan) return plan;
        }
      }
    }
  }

  return { direct: { executable: trimmed || 'cursor-agent', prependArgs: [] } };
}

/** Resolve Cursor Agent to a directly-launchable `(executable, prependArgs)` spec (always `direct`, never PowerShell). */
export function resolveCursorExecutableForSpawn(nameOrPath = 'cursor-agent'): ResolvedExecutable {
  return resolveCursorLaunchPlan(nameOrPath).direct ?? { executable: nameOrPath.trim() || 'cursor-agent', prependArgs: [] };
}

/** Resolve a CLI path/entry for Cursor Agent (`cursor-agent` or `agent`).
 *  Uses executable regular-file checks on Unix and grounded launchability checks on Windows,
 *  mirroring `probeCursorHeadless()` search order. */
export function resolveCursorPathForSdk(name = 'cursor-agent'): string {
  const trimmed = name.trim();
  if (!trimmed) return name;
  if (process.platform === 'win32') {
    if (isAbsoluteSmart(trimmed) || hasPathSeparator(trimmed)) {
      return trimmed;
    }
    const exts = getSupportedCursorWindowsExts(process.env.PATHEXT);
    const pathDirs = (process.env.PATH ?? '').split(';');
    const searchDirs = [...pathDirs, ...getWindowsCursorSearchDirs()];
    const bins = trimmed === 'cursor-agent' ? ['cursor-agent', 'agent'] : [trimmed];
    for (const bin of bins) {
      for (const dir of uniqueNonEmpty(searchDirs)) {
        for (const candidate of listWindowsCandidateFilesInDir(dir, bin, exts)) {
          if (bin.toLowerCase() === 'agent' && isExcludedWindowsCursorAgentPath(candidate)) {
            continue;
          }
          if (/\.(exe|com)$/i.test(candidate)) return candidate;
          if (/\.(cmd|bat)$/i.test(candidate) && resolveCursorCmdLauncherPlan(candidate)) {
            return candidate;
          }
        }
      }
    }
    return name;
  }
  if (isAbsoluteSmart(trimmed) || hasPathSeparator(trimmed)) {
    return trimmed;
  }
  const candidateDirs = getUnixCursorCandidateDirs();
  const bins = trimmed === 'cursor-agent' ? ['cursor-agent', 'agent'] : [trimmed];
  for (const bin of bins) {
    const found = findExecutableOnUnixDirs(bin, candidateDirs);
    if (found) return found;
  }
  return name;
}

export const KIMI_CLI_PATH_ENV = 'KIMI_CLI_PATH';

function getWindowsKimiPreferredDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const kimiCodeHome = getWindowsEnvValue(env, 'KIMI_CODE_HOME')?.trim();
  const userProfile = getWindowsEnvValue(env, 'USERPROFILE') || getWindowsEnvValue(env, 'HOME');
  return uniqueNonEmpty([
    kimiCodeHome ? joinSmart(kimiCodeHome, 'bin') : undefined,
    userProfile ? joinSmart(userProfile, '.kimi-code', 'bin') : undefined,
  ]);
}

function getWindowsKimiFallbackDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const userProfile = getWindowsEnvValue(env, 'USERPROFILE') || getWindowsEnvValue(env, 'HOME');
  const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA');
  return uniqueNonEmpty([
    ...getUserNpmCliDirs({ platform: 'win32', env }),
    userProfile ? joinSmart(userProfile, '.local', 'bin') : undefined,
    localAppData ? joinSmart(localAppData, 'Programs', 'kimi-code', 'bin') : undefined,
    localAppData ? joinSmart(localAppData, 'bin') : undefined,
  ]);
}

function getUnixKimiInstallCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME?.trim();
  const kimiCodeHome = env.KIMI_CODE_HOME?.trim();
  return uniqueNonEmpty([
    kimiCodeHome ? path.join(kimiCodeHome, 'bin', 'kimi') : undefined,
    home ? path.join(home, '.kimi-code', 'bin', 'kimi') : undefined,
    home ? path.join(home, '.local', 'bin', 'kimi') : undefined,
    home ? path.join(home, '.npm-global', 'bin', 'kimi') : undefined,
    '/opt/homebrew/bin/kimi',
    '/usr/local/bin/kimi',
    '/usr/bin/kimi',
    '/bin/kimi',
  ]);
}

/** Resolve a CLI path for Kimi Code CLI (`kimi`).
 *  Supports both Kimi Code CLI v2 (`@moonshot-ai/kimi-code`, `~/.kimi-code/bin/kimi`, `$KIMI_CODE_HOME/bin/kimi`)
 *  and legacy Python `kimi-cli` 1.x (`~/.local/bin/kimi`) as well as `~/.npm-global` under sparse daemon PATHs. */
export function resolveKimiPathForSdk(
  name = 'kimi',
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = name === 'kimi' ? getWindowsEnvValue(env, KIMI_CLI_PATH_ENV)?.trim() : undefined;
  if (override && existsSync(override)) {
    return platform === 'win32' ? unwrapNpmCmdShimToJsPath(override) : override;
  }
  if (platform === 'win32') {
    if (isAbsoluteSmart(name) || hasPathSeparator(name)) {
      return unwrapNpmCmdShimToJsPath(name);
    }
    const isBinaryFile = (filePath: string) => isRegularFileSync(filePath);
    const preferred = searchBinaryInDirs(name, getWindowsKimiPreferredDirs(env), { platform: 'win32', env, isBinaryFile });
    const resolved = preferred ?? resolveCliBinaryWithFallback(name, {
      platform: 'win32',
      env,
      trailingDirs: getWindowsKimiFallbackDirs(env),
      isBinaryFile,
    });
    return unwrapNpmCmdShimToJsPath(resolved);
  }
  if (name !== 'kimi') {
    if (path.isAbsolute(name) || hasPathSeparator(name)) return name;
    for (const candidate of getUnixKimiInstallCandidates(env)) {
      if (path.basename(candidate) === name && existsSync(candidate)) return candidate;
    }
    return name;
  }
  for (const candidate of getUnixKimiInstallCandidates(env)) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}


/** Result of resolving a binary that may be an npm .cmd shim.
 *  When the resolved path is a real .exe, just `{ executable }`.
 *  When it's a Windows .cmd shim, returns the underlying node script so
 *  callers can spawn `node + scriptPath` directly (works with SDKs that don't
 *  use `shell: true`). */
export interface ResolvedExecutable {
  /** Path that is safe to pass to child_process.spawn without shell:true. */
  executable: string;
  /** Extra args to prepend (e.g. the .js path when executable is node). */
  prependArgs: string[];
}

/** Resolve a CLI to a `(executable, prependArgs)` pair that's safe to pass
 *  directly to `spawn(executable, [...prependArgs, ...userArgs])` without
 *  needing `shell: true`.
 *
 *  - On non-Windows: returns the input unchanged.
 *  - On Windows .exe: returns the .exe.
 *  - On Windows .cmd npm shim: parses the shim, extracts the underlying
 *    `node script.js` invocation, and returns `(node.exe, [scriptPath])`.
 *    This is what the @anthropic-ai/claude-agent-sdk needs because it spawns
 *    `pathToClaudeCodeExecutable` directly without `shell: true`. */
export function resolveExecutableForSpawn(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedExecutable {
  if (platform !== 'win32') {
    return { executable: name, prependArgs: [] };
  }
  const resolved = resolveBinaryOnWindows(name, env, platform);
  // Real binary (.exe / .com): use directly.
  if (/\.(exe|com)$/i.test(resolved)) {
    return { executable: resolved, prependArgs: [] };
  }
  // Node entrypoint (.js / .mjs / .cjs), e.g. unwrapped from an npm .cmd shim by resolveClaudeCodePathForSdk():
  if (/\.(?:js|mjs|cjs)$/i.test(resolved)) {
    return { executable: process.execPath, prependArgs: [resolved] };
  }
  // .cmd / .bat wrapper or npm shim: unwrap into direct node/exe args when possible.
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const unwrapped = resolveWindowsCmdWrapper(resolved);
    if (unwrapped) return unwrapped;
    return { executable: resolved, prependArgs: [] };
  }
  // Fallback: pass through.
  return { executable: resolved, prependArgs: [] };
}

const WIN_CMD_METACHARS_RE = /([()\][%!^"`<>&|;, *?\t])/g;

function escapeWindowsCmdArg(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('Control characters are not allowed in Windows batch wrapper arguments');
  }
  // qntm.org/cmd double-escape for `cmd.exe /d /s /c` forwarding through `.cmd`/`.bat` (`%*`):
  // 1) MSVC-escape `\"` and trailing `\` then wrap in `"`...`"`,
  // 2) double-caret-escape all cmd metacharacters so outer `cmd /c` AND inner `.cmd` batch
  //    expansion cannot enter unescaped `&|<>%` command splitting or env expansion.
  const msvcQuoted = `"${value
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')}"`;
  return msvcQuoted
    .replace(WIN_CMD_METACHARS_RE, '^$1')
    .replace(WIN_CMD_METACHARS_RE, '^$1');
}

export interface PreparedSpawnCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Prepare a `ResolvedExecutable` + argv for `child_process.spawn`/`execFile` with `shell: false`.
 * If Windows resolution still ends in an unwrappable `.cmd`/`.bat` file, routes cleanly through
 * `ComSpec /d /s /c` with metacharacter escaping instead of letting Node throw `EINVAL`.
 */
export function prepareSpawnCommand(
  resolved: ResolvedExecutable,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): PreparedSpawnCommand {
  const combinedArgs = [...resolved.prependArgs, ...args];
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(resolved.executable)) {
    return { command: resolved.executable, args: combinedArgs };
  }
  if (/[\r\n\0"]/.test(resolved.executable)) {
    throw new Error('Invalid control characters or quotes in Windows batch wrapper path');
  }
  const comspec = getWindowsEnvValue(env, 'ComSpec') || getWindowsEnvValue(env, 'COMSPEC') || 'C:\\Windows\\System32\\cmd.exe';
  const escapedExe = resolved.executable.replace(WIN_CMD_METACHARS_RE, '^$1');
  const escapedArgs = combinedArgs.map((arg) => escapeWindowsCmdArg(arg));
  const innerLine = escapedArgs.length > 0 ? `${escapedExe} ${escapedArgs.join(' ')}` : escapedExe;
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${innerLine}"`],
    windowsVerbatimArguments: true,
  };
}

export function terminateChildProcess(child: ChildProcess, escalationMs = 1_500): void {
  if (child.exitCode != null || child.signalCode != null) return;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const markClosed = () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  child.once('close', markClosed);
  child.kill('SIGTERM');
  timer = setTimeout(() => {
    if (!closed) child.kill('SIGKILL');
  }, escalationMs);
  timer.unref?.();
}

function hasDosPeMagicSync(filePath: string): boolean {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(2);
      const bytesRead = readSync(fd, buf, 0, 2, 0);
      return bytesRead === 2 && buf[0] === 0x4d && buf[1] === 0x5a;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

const JS_ENTRYPOINT_EXT_RE = /\.(?:js|mjs|cjs)$/i;
const EXCLUDED_DIRECT_EXE_TARGETS = new Set([
  'node.exe',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
]);

/**
 * Preserve `.cmd`/`.bat` paths in string-returning path APIs unless the shim points to a
 * `.js`/`.mjs`/`.cjs` entrypoint; extensionless npm bins stay as `.cmd` until
 * `resolveExecutableForSpawn()` converts them to `{ executable: node, prependArgs: [bin] }`.
 */
function unwrapNpmCmdShimToJsPath(cmdPath: string): string {
  if (!/\.(cmd|bat)$/i.test(cmdPath)) return cmdPath;
  const target = parseNpmCmdShim(cmdPath);
  return target && JS_ENTRYPOINT_EXT_RE.test(target) ? target : cmdPath;
}

/**
 * Unwrap Windows `.cmd`/`.bat` shims in string-returning Claude SDK path APIs when
 * they resolve cleanly within the original wrapper's canonical boundary to either:
 * - a `.js`/`.mjs`/`.cjs` npm entrypoint, or
 * - a direct native `.exe` target with zero fixed extra args (excluding
 *   `node.exe`, `cmd.exe`, `powershell.exe`, `pwsh.exe`).
 * Extensionless npm bins, fixed-arg wrappers, excluded targets, and escaping/symlinked
 * shims stay as `.cmd` until `resolveClaudeSdkExecutableForSpawn()` / `prepareSpawnCommand()`
 * handle them.
 */
function unwrapWindowsCmdShimForSdkPath(
  cmdPath: string,
  checkFile: (filePath: string) => boolean = isRegularFileSync,
): string {
  if (!/\.(cmd|bat)$/i.test(cmdPath)) return cmdPath;
  const boundaryRoot = dirnameSmart(cmdPath);
  const jsTarget = unwrapNpmCmdShimToJsPath(cmdPath);
  if (
    jsTarget !== cmdPath
    && isWithinCanonicalAllowedWrapperBoundary(boundaryRoot, jsTarget, true)
  ) {
    return jsTarget;
  }
  const wrapped = resolveWindowsCmdWrapper(cmdPath, 0, new Set(), {
    strictBoundaryRoot: boundaryRoot,
    excludedExeTargets: EXCLUDED_DIRECT_EXE_TARGETS,
  });
  if (
    wrapped
    && wrapped.prependArgs.length === 0
    && /\.exe$/i.test(wrapped.executable)
    && !EXCLUDED_DIRECT_EXE_TARGETS.has(baseNameSmart(wrapped.executable).toLowerCase())
    && isWithinCanonicalAllowedWrapperBoundary(boundaryRoot, wrapped.executable, true)
    && isRegularFileSync(wrapped.executable)
    && checkFile(wrapped.executable)
  ) {
    return wrapped.executable;
  }
  return cmdPath;
}

/**
 * Resolve an executable for Claude Agent SDK `spawnClaudeCodeProcess` on Windows
 * using the exact same canonical wrapper boundary and excluded-target rules as
 * `resolveClaudeCodePathForSdk()`. Any rejected, out-of-boundary, symlink-escaping,
 * or excluded `.cmd`/`.bat` wrapper stays as `.cmd` so `prepareSpawnCommand()`
 * routes it safely through `ComSpec /d /s /c` instead of unwrapping it directly.
 */
export function resolveClaudeSdkExecutableForSpawn(
  command: string,
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): ResolvedExecutable {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) {
    return resolveExecutableForSpawn(command, env, platform);
  }
  const wrapped = resolveWindowsCmdWrapper(command, 0, new Set(), {
    strictBoundaryRoot: dirnameSmart(command),
    excludedExeTargets: EXCLUDED_DIRECT_EXE_TARGETS,
  });
  return wrapped ?? { executable: command, prependArgs: [] };
}

function isWithinNormalizedDir(baseDir: string, targetPath: string): boolean {
  const normBase = normalizeBatchPath(baseDir).replace(/\//g, '\\').toLowerCase();
  const normTarget = normalizeBatchPath(targetPath).replace(/\//g, '\\').toLowerCase();
  const rel = path.win32.relative(normBase, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel));
}

function isWithinAllowedWrapperBoundary(dp0: string, candidate: string, allowBinParent: boolean): boolean {
  if (isWithinNormalizedDir(dp0, candidate)) return true;
  if (allowBinParent && baseNameSmart(dp0).toLowerCase() === 'bin') {
    const parent = dirnameSmart(dp0);
    if (parent && parent !== dp0 && isWithinNormalizedDir(parent, candidate)) {
      return true;
    }
  }
  return false;
}

function isWithinCanonicalAllowedWrapperBoundary(
  boundaryRoot: string,
  candidate: string,
  allowBinParent: boolean,
): boolean {
  if (!isWithinAllowedWrapperBoundary(boundaryRoot, candidate, allowBinParent)) {
    return false;
  }
  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = realpathSync(boundaryRoot);
    realCandidate = realpathSync(candidate);
  } catch {
    return false;
  }
  if (isWithinNormalizedDir(realRoot, realCandidate)) return true;
  if (allowBinParent && baseNameSmart(boundaryRoot).toLowerCase() === 'bin') {
    const parent = dirnameSmart(boundaryRoot);
    if (parent && parent !== boundaryRoot) {
      try {
        const realParent = realpathSync(parent);
        return isWithinNormalizedDir(realParent, realCandidate);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function isRelativeBatchPathEscapingBase(baseDir: string, rawToken: string, resolvedPath: string): boolean {
  if (isAbsoluteSmart(rawToken) || /^[a-z]:/i.test(rawToken)) return false;
  const cleaned = rawToken.replace(/^%(?:~dp0|dp0%)[\\/]?/i, '');
  if (!cleaned.includes('..')) return false;
  return !isWithinNormalizedDir(baseDir, resolvedPath);
}

type ParseNpmCmdShimResult =
  | { status: 'matched'; script: string }
  | { status: 'rejected' }
  | { status: 'none' };

const NPM_CMD_SHIM_PREAMBLE_RE = /^endLocal\s*&\s*goto\s+[^&\r\n]+\|\|\s*title\s+[^&\r\n]+&\s*/i;
// Strict standard no-extra-args npm shim invocation line:
// optional cmd-shim preamble (stripped first), node runner token, single "%dp0%\..." / "%~dp0\..." target, trailing %* only.
const STANDARD_NPM_CMD_LINE_RE = /^(?:"%_prog%"|"(?:[^"\r\n]*?[\\/])?node(?:\.exe)?"|node(?:\.exe)?)\s+"%(?:~dp0|dp0%)[\\/]([^"\r\n]+)"\s+%\*\s*$/i;

function stripNpmCmdShimPreamble(trimmedLine: string): string {
  return trimmedLine.replace(NPM_CMD_SHIM_PREAMBLE_RE, '').trim();
}

function parseNpmCmdShimResult(cmdPath: string): ParseNpmCmdShimResult {
  let content: string;
  try {
    content = readFileSync(cmdPath, 'utf8');
  } catch {
    return { status: 'none' };
  }
  const dp0 = dirnameSmart(cmdPath);
  for (const rawLine of content.split(/\r?\n/)) {
    const cmdLine = stripNpmCmdShimPreamble(rawLine.trim());
    if (!cmdLine) continue;
    const match = cmdLine.match(STANDARD_NPM_CMD_LINE_RE);
    if (!match?.[1]) continue;
    const rawInner = match[1].trim();
    if (!rawInner || /[%&|<>^\r\n\0]/.test(rawInner)) return { status: 'rejected' };
    if (/\.(?:exe|com|cmd|bat|ps1|vbs|dll)$/i.test(rawInner)) return { status: 'rejected' };
    const resolved = normalizeBatchPath(joinSmart(dp0, rawInner.split(/[\\/]/).join(path.sep)));
    if (isRelativeBatchPathEscapingBase(dp0, rawInner, resolved)) return { status: 'rejected' };
    if (JS_ENTRYPOINT_EXT_RE.test(rawInner)) {
      return { status: 'matched', script: resolved };
    }
    if (!isRegularFileSync(resolved) || hasDosPeMagicSync(resolved)) return { status: 'rejected' };
    return { status: 'matched', script: resolved };
  }
  return { status: 'none' };
}

/** Parse an npm-generated `.cmd` shim (both `.js`/`.mjs`/`.cjs` and extensionless Node bin targets)
 *  and return the absolute path of the node script it invokes. */
export function parseNpmCmdShim(cmdPath: string): string | null {
  const result = parseNpmCmdShimResult(cmdPath);
  return result.status === 'matched' ? result.script : null;
}

const MAX_CMD_WRAPPER_HOPS = 3;

function usesWrapperRelativeOrVar(rawToken: string, expandedVars: readonly string[], vars: Record<string, string>): boolean {
  if (/^%(?:~dp0|dp0%)/i.test(rawToken) || (!isAbsoluteSmart(rawToken) && !/^[a-z]:/i.test(rawToken))) {
    return true;
  }
  for (const key of expandedVars) {
    if (key in vars) return true;
  }
  return false;
}

function collectReferencedBatchVars(rawToken: string): string[] {
  const keys: string[] = [];
  for (const m of rawToken.matchAll(/%([A-Za-z_][A-Za-z0-9_]*)%|!([A-Za-z_][A-Za-z0-9_]*)!/g)) {
    const key = (m[1] ?? m[2] ?? '').toUpperCase();
    if (key) keys.push(key);
  }
  return keys;
}

function parseNpmCmdShimProgBlock(
  lines: readonly string[],
  startIndex: number,
  dp0: string,
  vars: Record<string, string>,
  taintedVars: ReadonlySet<string>,
): { endIndex: number; resolvedProg: string } | null {
  const headerMatch = lines[startIndex]?.trim().match(/^if\s+exist\s+("(?:[^"\r\n]+)"|[^\s(]+)\s*\(\s*$/i);
  if (!headerMatch) return null;

  const rawProbe = headerMatch[1]!.replace(/^"(.*)"$/, '$1').trim();
  if (!rawProbe) return null;
  const probeRefVars = collectReferencedBatchVars(rawProbe);
  if (probeRefVars.some((ref) => taintedVars.has(ref))) return null;
  const probePath = normalizeBatchPath(expandBatchString(rawProbe, dp0, vars));
  if (baseNameSmart(probePath).toLowerCase() !== 'node.exe') return null;
  if (!isWithinAllowedWrapperBoundary(dp0, probePath, true)) return null;

  let elseIndex = -1;
  let endIndex = -1;
  const maxScan = Math.min(lines.length, startIndex + 12);
  for (let i = startIndex + 1; i < maxScan; i += 1) {
    const t = lines[i]!.trim();
    if (elseIndex === -1 && /^\)\s*else\s*\(\s*$/i.test(t)) {
      elseIndex = i;
      continue;
    }
    if (elseIndex !== -1 && t === ')') {
      endIndex = i;
      break;
    }
  }
  if (elseIndex === -1 || endIndex === -1) return null;

  const thenLines = lines.slice(startIndex + 1, elseIndex).map((l) => l.trim()).filter(Boolean);
  const elseLines = lines.slice(elseIndex + 1, endIndex).map((l) => l.trim()).filter(Boolean);
  if (thenLines.length !== 1 || elseLines.length === 0) return null;

  const parseProgSet = (line: string): string | null => {
    const m = line.match(/^set\s+(?:"_prog=([^"\r\n]*)"|_prog=([^\r\n]+))$/i);
    return m ? (m[1] ?? m[2] ?? '').trim() : null;
  };

  const thenRawVal = parseProgSet(thenLines[0]!);
  if (!thenRawVal) return null;
  if (collectReferencedBatchVars(thenRawVal).some((ref) => taintedVars.has(ref))) return null;
  const thenExpanded = normalizeBatchPath(expandBatchString(thenRawVal, dp0, vars));
  if (thenExpanded.replace(/\//g, '\\').toLowerCase() !== probePath.replace(/\//g, '\\').toLowerCase()) {
    return null;
  }

  let sawElseProg = false;
  for (const line of elseLines) {
    const elseProgVal = parseProgSet(line);
    if (elseProgVal !== null) {
      if (sawElseProg || !/^node(?:\.exe)?$/i.test(elseProgVal)) return null;
      sawElseProg = true;
      continue;
    }
    if (/^set\s+(?:"?pathext=[^"\r\n]*"?)$/i.test(line)) continue;
    return null;
  }
  if (!sawElseProg) return null;

  return {
    endIndex,
    resolvedProg: isRegularFileSync(probePath) ? probePath : 'node',
  };
}

function applyBatchSetStatement(
  trimmed: string,
  dp0: string,
  vars: Record<string, string>,
  taintedVars: Set<string>,
): boolean {
  const setMatch = trimmed.match(/^set\s+(?:"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"|([A-Za-z_][A-Za-z0-9_]*)=([^\r\n]+?))$/i);
  if (!setMatch) return false;
  const key = (setMatch[1] ?? setMatch[3] ?? '').toUpperCase();
  const rawVal = (setMatch[2] ?? setMatch[4] ?? '').trim();
  if (key && rawVal) {
    const refVars = collectReferencedBatchVars(rawVal);
    const expanded = normalizeBatchPath(expandBatchString(rawVal, dp0, vars));
    vars[key] = expanded;
    if (
      refVars.some((ref) => taintedVars.has(ref))
      || ((/^%(?:~dp0|dp0%)/i.test(rawVal) || rawVal.includes('..') || !isAbsoluteSmart(rawVal))
        && !isWithinAllowedWrapperBoundary(dp0, expanded, true))
    ) {
      taintedVars.add(key);
    } else {
      taintedVars.delete(key);
    }
  }
  return true;
}

function detectNpmCmdShimBlockExecutable(lines: readonly string[], dp0: string): string | null {
  const vars: Record<string, string> = {};
  const taintedVars = new Set<string>();
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (applyBatchSetStatement(trimmed, dp0, vars, taintedVars)) continue;
    const block = parseNpmCmdShimProgBlock(lines, i, dp0, vars, taintedVars);
    if (block) return block.resolvedProg !== 'node' ? block.resolvedProg : null;
  }
  return null;
}

export interface ResolveWindowsCmdWrapperOptions {
  /** When set, every nested `call`, node script, explicit node.exe, and direct
   *  `.exe` target (including absolute paths and symlink/junction targets) MUST
   *  resolve canonically within this original wrapper directory (or its parent
   *  when the directory itself is named `bin`). */
  strictBoundaryRoot?: string;
  /** Lowercased executable basenames refused as direct `.exe` unwrap targets. */
  excludedExeTargets?: ReadonlySet<string>;
}

/**
 * Unwrap Windows `.cmd`/`.bat` launchers into a direct `(executable, prependArgs)` target:
 * - standard npm `.cmd` shims (including extensionless Node bin scripts)
 * - nested `call "<target.cmd>" [fixed-args...] %*` chains (max 3 hops, cycle/boundary guarded)
 * - standalone private-Node wrappers (e.g. Qwen `"%ROOT%\node\node.exe" "%ROOT%\lib\cli-entry.js" %*`)
 * - direct `.exe` invocations inside `.cmd`
 */
export function resolveWindowsCmdWrapper(
  cmdPath: string,
  depth = 0,
  visited: Set<string> = new Set(),
  options?: ResolveWindowsCmdWrapperOptions,
): ResolvedExecutable | null {
  if (depth > MAX_CMD_WRAPPER_HOPS) return null;
  const visitKey = cmdPath.trim().replace(/\//g, '\\').toLowerCase();
  if (!visitKey || visited.has(visitKey)) return null;
  visited.add(visitKey);

  let content: string;
  try {
    content = readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }

  const dp0 = dirnameSmart(cmdPath);
  const strictRoot = options?.strictBoundaryRoot;
  const checkTargetBoundary = (candidate: string, needsLexicalCheck: boolean): boolean => {
    if (strictRoot) {
      return isWithinCanonicalAllowedWrapperBoundary(strictRoot, candidate, true);
    }
    if (needsLexicalCheck && !isWithinAllowedWrapperBoundary(dp0, candidate, true)) {
      return false;
    }
    return true;
  };
  const lines = content.split(/\r?\n/);
  const npmResult = parseNpmCmdShimResult(cmdPath);
  if (npmResult.status === 'rejected') return null;
  if (npmResult.status === 'matched') {
    const localNodeExe = detectNpmCmdShimBlockExecutable(lines, dp0);
    if (strictRoot) {
      if (!isWithinCanonicalAllowedWrapperBoundary(strictRoot, npmResult.script, true)) {
        return null;
      }
      if (localNodeExe && !isWithinCanonicalAllowedWrapperBoundary(strictRoot, localNodeExe, true)) {
        return null;
      }
    }
    return { executable: localNodeExe ?? process.execPath, prependArgs: [npmResult.script] };
  }

  const vars: Record<string, string> = {};
  const taintedVars = new Set<string>();

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const trimmed = lines[lineIdx]!.trim();
    if (!trimmed || /^(@?rem\b|::)/i.test(trimmed)) continue;

    const progBlock = parseNpmCmdShimProgBlock(lines, lineIdx, dp0, vars, taintedVars);
    if (progBlock) {
      vars['_PROG'] = progBlock.resolvedProg;
      taintedVars.delete('_PROG');
      lineIdx = progBlock.endIndex;
      continue;
    }

    const stripSlashMatch = trimmed.match(/^if\s+"%([A-Za-z_][A-Za-z0-9_]*):~-1%"\s*==\s*"\\"\s+set\s+"?\1=[^"]*"?/i);
    if (stripSlashMatch) {
      const key = stripSlashMatch[1]!.toUpperCase();
      if (vars[key]?.endsWith('\\') || vars[key]?.endsWith('/')) {
        vars[key] = vars[key]!.slice(0, -1);
      }
      continue;
    }

    if (applyBatchSetStatement(trimmed, dp0, vars, taintedVars)) continue;

    if (/^(@?echo|setlocal|endlocal|goto|exit|if\s+errorlevel)\b/i.test(trimmed) && !NPM_CMD_SHIM_PREAMBLE_RE.test(trimmed)) continue;

    const cmdLine = stripNpmCmdShimPreamble(trimmed);
    if (!cmdLine) continue;

    const rawTokens = splitCmdTokensWithQuotes(cmdLine);
    if (!rawTokens || rawTokens.length < 2) continue;

    const usesImplicitNpmProg = rawTokens[0]!.value.toLowerCase() === '%_prog%' && !('_PROG' in vars);
    const expandedTokens: CmdToken[] = rawTokens.map((t, idx) => {
      if (idx === 0 && usesImplicitNpmProg) {
        const bundledNode = normalizeBatchPath(joinSmart(dp0, 'node.exe'));
        return {
          value: isRegularFileSync(bundledNode) ? bundledNode : 'node',
          quoted: t.quoted,
        };
      }
      return {
        value: expandBatchString(t.value, dp0, vars),
        quoted: t.quoted,
      };
    });

    // Require `%*` strictly as the final unquoted forwarding token with no `%*` or `%1`-`%9` earlier.
    const lastExpanded = expandedTokens.at(-1)!;
    if (lastExpanded.quoted || lastExpanded.value !== '%*') continue;
    const argTokens = expandedTokens.slice(0, -1);
    const rawArgTokens = rawTokens.slice(0, -1);
    if (argTokens.some((tok) => /^%(?:\*|[1-9]|~.+)$/.test(tok.value))) continue;
    if (argTokens.some((tok) => /[\r\n\0]|%[A-Za-z_][A-Za-z0-9_]*%|![A-Za-z_][A-Za-z0-9_]*!/.test(tok.value))) continue;
    if (argTokens.some((tok) => !tok.quoted && /[&|<>^();]/.test(tok.value))) continue;

    const headRawTok = argTokens[0]!;
    const headRaw = headRawTok.value;
    const headRawSource = rawArgTokens[0]!.value;
    const headBase = baseNameSmart(headRaw).toLowerCase();

    if (/^call$/i.test(headBase) && argTokens[1] && /\.(?:cmd|bat)$/i.test(argTokens[1].value)) {
      const targetRawSource = rawArgTokens[1]!.value;
      const targetRefVars = collectReferencedBatchVars(targetRawSource);
      if (targetRefVars.some((ref) => taintedVars.has(ref))) return null;
      const nestedCmd = normalizeBatchPath(argTokens[1].value);
      const needsLexicalCheck = usesWrapperRelativeOrVar(targetRawSource, targetRefVars, vars) || nestedCmd.includes('..');
      if (!checkTargetBoundary(nestedCmd, needsLexicalCheck)) {
        return null;
      }
      if (isRegularFileSync(nestedCmd)) {
        const nested = resolveWindowsCmdWrapper(nestedCmd, depth + 1, visited, options);
        if (nested) {
          return {
            executable: nested.executable,
            prependArgs: [...nested.prependArgs, ...argTokens.slice(2).map((t) => t.value)],
          };
        }
      }
      continue;
    }

    if (headBase === 'node.exe' || headBase === 'node') {
      const scriptIdx = argTokens.findIndex((tok, idx) => idx >= 1 && !tok.value.startsWith('-'));
      if (scriptIdx >= 1) {
        const rawScriptSource = rawArgTokens[scriptIdx]!.value;
        const scriptRefVars = collectReferencedBatchVars(rawScriptSource);
        if (scriptRefVars.some((ref) => taintedVars.has(ref))) return null;
        const rawScript = argTokens[scriptIdx]!.value;
        if (/\.(?:exe|com|cmd|bat|ps1|vbs|dll)$/i.test(rawScript)) return null;
        const scriptPath = normalizeBatchPath(rawScript);
        const scriptNeedsCheck = usesWrapperRelativeOrVar(rawScriptSource, scriptRefVars, vars) || scriptPath.includes('..');
        if (!checkTargetBoundary(scriptPath, scriptNeedsCheck)) {
          return null;
        }
        if (isRegularFileSync(scriptPath) && !hasDosPeMagicSync(scriptPath)) {
          const headRefVars = usesImplicitNpmProg ? [] : collectReferencedBatchVars(headRawSource);
          if (headRefVars.some((ref) => taintedVars.has(ref))) return null;
          const hasExplicitDir = headRaw.includes('/') || headRaw.includes('\\');
          const explicitNode = normalizeBatchPath(headRaw);
          if (hasExplicitDir) {
            const nodeNeedsCheck = usesWrapperRelativeOrVar(headRawSource, headRefVars, vars) || explicitNode.includes('..');
            if (!checkTargetBoundary(explicitNode, nodeNeedsCheck)) {
              return null;
            }
          }
          if (!hasExplicitDir || isRegularFileSync(explicitNode)) {
            const nodeExe = hasExplicitDir ? explicitNode : process.execPath;
            const prependArgs = argTokens.slice(1).map((t, idx) => (idx + 1 === scriptIdx ? scriptPath : t.value));
            return { executable: nodeExe, prependArgs };
          }
        }
      }
      continue;
    }

    if (/\.exe$/i.test(headRaw) && headBase !== 'cmd.exe' && headBase !== 'powershell.exe') {
      if (options?.excludedExeTargets?.has(headBase)) return null;
      const headRefVars = collectReferencedBatchVars(headRawSource);
      if (headRefVars.some((ref) => taintedVars.has(ref))) return null;
      const exePath = normalizeBatchPath(headRaw);
      const exeNeedsCheck = usesWrapperRelativeOrVar(headRawSource, headRefVars, vars) || exePath.includes('..');
      if (!checkTargetBoundary(exePath, exeNeedsCheck)) {
        return null;
      }
      if (isRegularFileSync(exePath)) {
        return { executable: exePath, prependArgs: argTokens.slice(1).map((t) => t.value) };
      }
    }
  }

  return null;
}
