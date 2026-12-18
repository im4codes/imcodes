import { execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { AGENT_INSTALL_STAGE } from '../../shared/agent-install-progress.js';
import {
  OPENCODE_OFFICIAL_REGISTRY,
  OPENCODE_MIRROR_REGISTRY,
  OPENCODE_MAX_TARBALL_BYTES,
  defaultIsLinuxMusl,
  resolveOpenCodePlatformPackage,
  verifyBufferIntegrity,
  extractBinaryFromTarGz,
  type OpenCodeDistMetadata,
} from '../../shared/opencode-cli.js';
import { imcodesStateDirForHome } from '../util/imcodes-state-dir.js';
import {
  collectConfiguredNonLoopbackUrls,
  createProxyAwareFetch,
  filterCandidatesForIsolation,
  isLoopbackHostname,
  readResponseBufferWithProgress,
  type CliInstallProgressEvent,
} from './cli-install-helpers.js';

export {
  OPENCODE_OFFICIAL_REGISTRY,
  OPENCODE_MIRROR_REGISTRY,
  defaultIsLinuxMusl,
  resolveOpenCodePlatformPackage,
  verifyBufferIntegrity,
  extractBinaryFromTarGz,
  type OpenCodeDistMetadata,
};

const DEFAULT_METADATA_TIMEOUT_MS = 10_000;
const DEFAULT_TARBALL_TIMEOUT_MS = 45_000;
const DEFAULT_VERSION_TIMEOUT_MS = 5_000;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const MAX_TARBALL_BYTES = OPENCODE_MAX_TARBALL_BYTES;

export interface InstallOpenCodeOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  env?: NodeJS.ProcessEnv;
  skip?: boolean;
  registry?: string;
  registries?: string[];
  noFallback?: boolean;
  isolatedTest?: boolean;
  metadataTimeoutMs?: number;
  tarballTimeoutMs?: number;
  versionTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  checkFileExecutable?: (filePath: string) => Promise<boolean>;
  verifyVersion?: (binPath: string, timeoutMs: number) => string | undefined;
  linkFile?: (existingPath: string, newPath: string) => void;
  onProgress?: (event: CliInstallProgressEvent) => void;
  logger?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
  };
}

export interface InstallOpenCodeResult {
  status: 'installed' | 'existing' | 'skipped' | 'unsupported' | 'unverified' | 'failed';
  path?: string;
  version?: string;
  packageName?: string;
  registry?: string;
  reason?: string;
}

export function isOpenCodeOptedOut(opts: { skip?: boolean; env?: NodeJS.ProcessEnv } = {}): boolean {
  if (opts.skip) return true;
  const raw = opts.env?.IMCODES_SKIP_OPENCODE ?? process.env.IMCODES_SKIP_OPENCODE ?? '';
  return /^(1|true|yes)$/i.test(raw.trim());
}

function getPathModule(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (key in env) return env[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

async function defaultCheckFileExecutable(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (platform === 'win32') return true;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isWithinRealRoot(targetReal: string, rootReal: string, platform: NodeJS.Platform): boolean {
  const p = getPathModule(platform);
  const normTarget = platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const normRoot = platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const rel = p.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

function assertExistingDirSafeWithinHome(dirPath: string, canonicalHome: string, label: string, platform: NodeJS.Platform): boolean {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`unsafe_symlink_target:${label}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`unsafe_non_directory_target:${label}`);
  }
  const realDir = realpathSync(dirPath);
  if (!isWithinRealRoot(realDir, canonicalHome, platform)) {
    throw new Error(`unsafe_target_escape:${label}`);
  }
  return true;
}

function ensureSafeOpenCodePaths(homeDir: string, binDir: string, destPath: string, platform: NodeJS.Platform, createDirs: boolean): void {
  const p = getPathModule(platform);
  const opencodeDir = p.join(homeDir, '.opencode');

  if (!existsSync(homeDir)) {
    if (!createDirs) return;
    mkdirSync(homeDir, { recursive: true });
  }
  if (lstatSync(homeDir).isSymbolicLink()) {
    throw new Error('unsafe_symlink_target:homeDir');
  }
  const canonicalHome = realpathSync(homeDir);

  if (!assertExistingDirSafeWithinHome(opencodeDir, canonicalHome, '.opencode', platform)) {
    if (!createDirs) return;
    mkdirSync(opencodeDir);
    assertExistingDirSafeWithinHome(opencodeDir, canonicalHome, '.opencode', platform);
  }

  if (!assertExistingDirSafeWithinHome(binDir, canonicalHome, '.opencode/bin', platform)) {
    if (!createDirs) return;
    mkdirSync(binDir);
    assertExistingDirSafeWithinHome(binDir, canonicalHome, '.opencode/bin', platform);
  }

  try {
    const destStat = lstatSync(destPath);
    if (destStat.isSymbolicLink()) {
      throw new Error('unsafe_symlink_target:opencode');
    }
    const realParent = realpathSync(p.dirname(destPath));
    if (!isWithinRealRoot(realParent, canonicalHome, platform)) {
      throw new Error('unsafe_target_escape:opencode');
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

export async function isOpenCodeAlreadyInstalled(opts: {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  checkFileExecutable?: (filePath: string) => Promise<boolean>;
} = {}): Promise<string | null> {
  const platform = opts.platform ?? process.platform;
  const p = getPathModule(platform);
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const isExec = opts.checkFileExecutable ?? ((filePath: string) => defaultCheckFileExecutable(filePath, platform));
  const delimiter = platform === 'win32' ? ';' : ':';
  const rawPath = (platform === 'win32' ? readEnvCaseInsensitive(env, 'PATH') : env.PATH) ?? '';
  const pathDirs = rawPath.split(delimiter).map((d) => d.trim()).filter(Boolean);

  if (platform === 'win32') {
    const pathext = (readEnvCaseInsensitive(env, 'PATHEXT') ?? DEFAULT_PATHEXT)
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean);
    const candidates = ['opencode.exe', ...pathext.map((ext) => `opencode${ext.toLowerCase()}`), 'opencode'];
    const uniqueNames = [...new Set(candidates)];
    for (const dir of pathDirs) {
      for (const name of uniqueNames) {
        const candidate = p.join(dir, name);
        if (await isExec(candidate)) return candidate;
      }
    }
    if (homeDir) {
      const binDir = p.join(homeDir, '.opencode', 'bin');
      const homeBin = p.join(binDir, 'opencode.exe');
      if (platform === process.platform) {
        ensureSafeOpenCodePaths(homeDir, binDir, homeBin, platform, false);
      }
      if (await isExec(homeBin)) return homeBin;
    }
    return null;
  }

  for (const dir of pathDirs) {
    const candidate = p.join(dir, 'opencode');
    if (await isExec(candidate)) return candidate;
  }
  if (homeDir) {
    const binDir = p.join(homeDir, '.opencode', 'bin');
    const homeBin = p.join(binDir, 'opencode');
    if (platform === process.platform) {
      ensureSafeOpenCodePaths(homeDir, binDir, homeBin, platform, false);
    }
    if (await isExec(homeBin)) return homeBin;
  }
  return null;
}

export function normalizeRegistryUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function resolveCandidateRegistries(opts: {
  registry?: string;
  registries?: string[];
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  noFallback?: boolean;
  isolatedTest?: boolean;
} = {}): string[] {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const isolatedTest = opts.isolatedTest || /^(1|true|yes)$/i.test((env.IMCODES_OPENCODE_ISOLATED_TEST ?? '').trim());
  const candidates: Array<string | null> = [];

  if (Array.isArray(opts.registries) && opts.registries.length > 0) {
    for (const r of opts.registries) candidates.push(normalizeRegistryUrl(r));
    return filterCandidatesForIsolation(
      [...new Set(candidates.filter((v): v is string => Boolean(v)))],
      isolatedTest,
    );
  }

  candidates.push(normalizeRegistryUrl(opts.registry));
  candidates.push(normalizeRegistryUrl(env.IMCODES_OPENCODE_REGISTRY));
  if (!isolatedTest) {
    candidates.push(normalizeRegistryUrl(env.IMCODES_NPM_REGISTRY));
  }

  if (homeDir && !isolatedTest) {
    const installJsonPath = path.join(imcodesStateDirForHome(homeDir, env), 'install.json');
    try {
      if (existsSync(installJsonPath)) {
        const parsed = JSON.parse(readFileSync(installJsonPath, 'utf8')) as { registry?: unknown };
        candidates.push(normalizeRegistryUrl(parsed?.registry));
      }
    } catch {
      // ignore malformed install.json
    }
  }

  const noFallback = opts.noFallback || /^(1|true|yes)$/i.test((env.IMCODES_OPENCODE_NO_FALLBACK ?? '').trim());
  if (!isolatedTest && !noFallback) {
    candidates.push(OPENCODE_OFFICIAL_REGISTRY);
    candidates.push(OPENCODE_MIRROR_REGISTRY);
  }

  return filterCandidatesForIsolation(
    [...new Set(candidates.filter((v): v is string => Boolean(v)))],
    isolatedTest,
  );
}

function defaultVerifyVersion(binPath: string, timeoutMs: number): string | undefined {
  const out = execFileSync(binPath, ['--version'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const firstLine = String(out).split(/\r?\n/)[0]?.trim();
  return firstLine || undefined;
}

function buildAbortSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

const MAX_REDIRECT_HOPS = 5;

function validateDownloadUrl(
  rawUrl: string,
  allowedProto: string,
  strictOrigin?: string,
  isolatedTest = false,
): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && !(allowedProto === 'http:' && parsed.protocol === 'http:')) {
    throw new Error(`unsafe_tarball_protocol:${parsed.protocol}`);
  }
  if (isolatedTest && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(`disallowed_non_loopback_isolated_origin:${parsed.origin}`);
  }
  if (strictOrigin && parsed.origin !== strictOrigin) {
    throw new Error(`disallowed_external_origin:${parsed.origin}`);
  }
  return parsed.toString();
}

async function fetchWithSafeRedirects(
  fetchFn: typeof fetch,
  initialUrl: string,
  opts: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    allowedProto: string;
    strictOrigin?: string;
    isolatedTest?: boolean;
  },
): Promise<Response> {
  let currentUrl = validateDownloadUrl(initialUrl, opts.allowedProto, opts.strictOrigin, opts.isolatedTest);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const res = await fetchFn(currentUrl, {
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      redirect: 'manual',
    });
    if ((res as { type?: string }).type === 'opaqueredirect') {
      throw new Error('unexpected_opaque_redirect');
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) {
        throw new Error(`redirect_missing_location:${res.status}`);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error('too_many_redirects');
      }
      currentUrl = validateDownloadUrl(
        new URL(location, currentUrl).toString(),
        opts.allowedProto,
        opts.strictOrigin,
        opts.isolatedTest,
      );
      continue;
    }
    return res;
  }
  throw new Error('too_many_redirects');
}

export async function installOpenCodeCli(opts: InstallOpenCodeOptions = {}): Promise<InstallOpenCodeResult> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const homeDir = opts.homeDir ?? homedir();
  const pathMod = getPathModule(platform);
  const fetchFn = opts.fetchImpl ?? fetch;
  const verifyVer = opts.verifyVersion ?? defaultVerifyVersion;
  const linkFn = opts.linkFile ?? linkSync;
  const metadataTimeoutMs = opts.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  const tarballTimeoutMs = opts.tarballTimeoutMs ?? DEFAULT_TARBALL_TIMEOUT_MS;
  const versionTimeoutMs = opts.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
  const isolatedTest = Boolean(opts.isolatedTest || /^(1|true|yes)$/i.test((env.IMCODES_OPENCODE_ISOLATED_TEST ?? '').trim()));

  if (isOpenCodeOptedOut({ skip: opts.skip, env })) {
    opts.logger?.info?.('skipping OpenCode CLI install (IMCODES_SKIP_OPENCODE / --skip)');
    return { status: 'skipped' };
  }

  let existing: string | null;
  try {
    existing = await isOpenCodeAlreadyInstalled({
      homeDir,
      platform,
      env,
      checkFileExecutable: opts.checkFileExecutable,
    });
  } catch (pathErr) {
    const reason = pathErr instanceof Error ? pathErr.message : String(pathErr);
    opts.logger?.warn?.(`unsafe OpenCode target path: ${reason}`);
    return { status: 'failed', reason };
  }
  if (existing) {
    opts.logger?.info?.(`found existing opencode CLI at ${existing} — keeping existing install`);
    return { status: 'existing', path: existing };
  }

  const packageName = resolveOpenCodePlatformPackage({ platform, arch, isMusl: opts.isMusl });
  if (!packageName) {
    opts.logger?.info?.(`OpenCode CLI binary unavailable for ${platform}/${arch}; skipping`);
    return { status: 'unsupported', reason: `unsupported_platform:${platform}/${arch}` };
  }

  const registries = resolveCandidateRegistries({
    registry: opts.registry,
    registries: opts.registries,
    env,
    homeDir,
    noFallback: opts.noFallback,
    isolatedTest,
  });

  if (registries.length === 0) {
    const rejected = isolatedTest
      ? collectConfiguredNonLoopbackUrls([
          ...(opts.registries ?? []),
          opts.registry,
          env.IMCODES_OPENCODE_REGISTRY,
        ])
      : [];
    return {
      status: 'failed',
      packageName,
      reason: rejected.length > 0 ? `disallowed_non_loopback_isolated_origin:${rejected[0]}` : 'no_valid_registry',
    };
  }

  const binaryName = platform === 'win32' ? 'opencode.exe' : 'opencode';
  const entryCandidates = [`package/bin/${binaryName}`];
  const binDir = pathMod.join(homeDir, '.opencode', 'bin');
  const destPath = pathMod.join(binDir, binaryName);
  const proxy = await createProxyAwareFetch(fetchFn, env, { isolatedTest });

  let lastReason = 'unknown_error';

  try {
    for (const registry of registries) {
      try {
        const regUrl = new URL(registry);
        const regProto = regUrl.protocol;
        const strictOrigin = isolatedTest ? regUrl.origin : undefined;

        const metaUrl = `${registry}/${encodeURIComponent(packageName)}/latest`;
        opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.RESOLVING });
        const metaRes = await fetchWithSafeRedirects(proxy.fetchFn, metaUrl, {
          headers: { accept: 'application/json' },
          signal: buildAbortSignal(metadataTimeoutMs),
          allowedProto: regProto,
          strictOrigin,
          isolatedTest,
        });
        if (!metaRes.ok) {
          throw new Error(`metadata_http_${metaRes.status}`);
        }
        const meta = await metaRes.json() as { version?: unknown; dist?: OpenCodeDistMetadata };
        const dist = meta?.dist;
        const tarballUrl = typeof dist?.tarball === 'string' ? dist.tarball.trim() : '';
        if (!tarballUrl) throw new Error('missing_tarball_url');
        validateDownloadUrl(tarballUrl, regProto, strictOrigin, isolatedTest);

        const tarRes = await fetchWithSafeRedirects(proxy.fetchFn, tarballUrl, {
          signal: buildAbortSignal(tarballTimeoutMs),
          allowedProto: regProto,
          strictOrigin,
          isolatedTest,
        });
        if (!tarRes.ok) {
          throw new Error(`tarball_http_${tarRes.status}`);
        }
      opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.DOWNLOADING, percent: 0 });
      const tgzBuffer = await readResponseBufferWithProgress(tarRes, {
        maxBytes: MAX_TARBALL_BYTES,
        onProgress: (p) => {
          opts.onProgress?.({
            stage: AGENT_INSTALL_STAGE.DOWNLOADING,
            ...(p.percent !== undefined ? { percent: p.percent } : {}),
          });
        },
      });

      verifyBufferIntegrity(tgzBuffer, dist!);
      opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.EXTRACTING });
      const binaryBuf = extractBinaryFromTarGz(tgzBuffer, entryCandidates);

      if (platform === process.platform) {
        ensureSafeOpenCodePaths(homeDir, binDir, destPath, platform, true);
      } else {
        mkdirSync(binDir, { recursive: true });
      }

      const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const tmpPath = pathMod.join(binDir, `.tmp-${uniqueSuffix}-${binaryName}`);
      const metaVersion = typeof meta.version === 'string' ? meta.version.trim() : undefined;
      let detectedVersion: string | undefined;

      try {
        writeFileSync(tmpPath, binaryBuf, {
          flag: 'wx',
          ...(platform !== 'win32' ? { mode: 0o755 } : {}),
        });
        if (platform !== 'win32') {
          chmodSync(tmpPath, 0o755);
        }

        opts.onProgress?.({ stage: AGENT_INSTALL_STAGE.VERIFYING });
        try {
          detectedVersion = verifyVer(tmpPath, versionTimeoutMs);
        } catch (verErr) {
          const msg = verErr instanceof Error ? verErr.message : String(verErr);
          opts.logger?.warn?.(`staged OpenCode CLI version probe failed: ${msg}`);
          return {
            status: 'unverified',
            version: metaVersion,
            packageName,
            registry,
            reason: msg,
          };
        }

        let publishedAsExisting = false;
        try {
          linkFn(tmpPath, destPath);
        } catch (linkErr: unknown) {
          const code = (linkErr as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'EEXIST') {
            publishedAsExisting = true;
          } else {
            throw linkErr;
          }
        }

        if (publishedAsExisting) {
          opts.logger?.info?.(`found concurrent opencode CLI at ${destPath} — keeping existing install`);
          return {
            status: 'existing',
            path: destPath,
            version: detectedVersion || metaVersion,
            packageName,
            registry,
          };
        }
      } finally {
        try {
          rmSync(tmpPath, { force: true });
        } catch { /* ignore cleanup error */ }
      }

      if (platform !== 'win32') {
        try {
          accessSync(destPath, fsConstants.X_OK);
        } catch {
          chmodSync(destPath, 0o755);
        }
      }

      const finalVersion = detectedVersion || metaVersion;
      opts.logger?.info?.(`installed opencode CLI${finalVersion ? ` (${finalVersion})` : ''} at ${destPath}`);
      return {
        status: 'installed',
        path: destPath,
        version: finalVersion,
        packageName,
        registry,
      };
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
      opts.logger?.warn?.(`attempt from ${registry} failed (${lastReason})`);
    }
  }
  } finally {
    await proxy.close();
  }

  return {
    status: 'failed',
    packageName,
    reason: lastReason,
  };
}

function parseCliArgs(argv: string[]): {
  homeDir?: string;
  skip: boolean;
  registry?: string;
  noFallback: boolean;
  isolatedTest: boolean;
  strict: boolean;
  quiet: boolean;
  timeoutMs?: number;
} {
  const out: ReturnType<typeof parseCliArgs> = {
    skip: false,
    noFallback: false,
    isolatedTest: false,
    strict: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--home' && i + 1 < argv.length) {
      out.homeDir = argv[++i];
    } else if (arg === '--registry' && i + 1 < argv.length) {
      out.registry = argv[++i];
    } else if (arg === '--timeout-ms' && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed > 0) out.timeoutMs = parsed;
    } else if (arg === '--skip') {
      out.skip = true;
    } else if (arg === '--no-fallback') {
      out.noFallback = true;
    } else if (arg === '--isolated-test') {
      out.isolatedTest = true;
      out.noFallback = true;
    } else if (arg === '--strict') {
      out.strict = true;
    } else if (arg === '--quiet') {
      out.quiet = true;
    }
  }
  return out;
}

export async function runInstallOpenCodeCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseCliArgs(argv);
  const logger = args.quiet
    ? {}
    : {
        info: (msg: string) => console.log(`[opencode-install] ${msg}`),
        warn: (msg: string) => console.error(`[opencode-install] WARNING: ${msg}`),
      };
  try {
    const res = await installOpenCodeCli({
      ...(args.homeDir ? { homeDir: args.homeDir } : {}),
      ...(args.registry ? { registry: args.registry } : {}),
      ...(args.skip ? { skip: true } : {}),
      ...(args.noFallback ? { noFallback: true } : {}),
      ...(args.isolatedTest ? { isolatedTest: true } : {}),
      ...(args.timeoutMs ? { metadataTimeoutMs: args.timeoutMs, tarballTimeoutMs: args.timeoutMs } : {}),
      logger,
    });
    if ((res.status === 'failed' || res.status === 'unverified') && args.strict) {
      return 1;
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!args.quiet) console.error(`[opencode-install] WARNING: ${msg}`);
    return args.strict ? 1 : 0;
  }
}

function isMainModule(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runInstallOpenCodeCli(process.argv.slice(2));
  process.exitCode = code;
}
