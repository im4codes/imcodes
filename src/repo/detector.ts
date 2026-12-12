/** Repo detection — platform, CLI, auth, branch. */

import type { RepoContext, RepoPlatform, RepoStatus } from './types.js';
import { getCurrentBranch as getLocalCurrentBranch } from './local-git.js';
import { getRepoGenerationSnapshot } from './generation.js';
import { repoExecFileIdempotent as execFileAsync } from './repo-exec.js';
import {
  formatHostWithNonDefaultPort,
  isValidNetworkPort,
  parseRemoteTarget,
  parseRemoteUrl,
  stripHostPort,
  type ParsedRemoteTarget,
} from '../../shared/canonical-repo.js';

export type { ParsedRemoteTarget };
export { formatHostWithNonDefaultPort, parseRemoteTarget, stripHostPort };


const GH_MIN_VERSION = '2.0.0';
const GLAB_MIN_VERSION = '1.22.0';
const DETECT_REPO_DIRECT_CACHE_TTL_MS = 10_000;

// Known hosts — checked before CLI probe
const KNOWN_HOSTS: Record<string, RepoPlatform> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
};

interface ParsedRemote {
  name: string;
  url: string;
  host: string;
  hostname?: string;
  protocol?: 'http' | 'https' | 'ssh';
  username?: string;
  port?: string;
  hasExplicitPort?: boolean;
  owner: string;
  repo: string;
}

interface DetectRepoCacheEntry {
  ctx: RepoContext;
  expiresAt: number;
}

const detectRepoDirectCache = new Map<string, DetectRepoCacheEntry>();
const detectRepoDirectInflight = new Map<string, Promise<RepoContext>>();

/** Parse `git remote -v` output into structured remotes. */
function parseRemotes(output: string): ParsedRemote[] {
  const seen = new Set<string>();
  const remotes: ParsedRemote[] = [];
  for (const line of output.split('\n')) {
    // format: origin\thttps://github.com/o/r.git (fetch)
    const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)/);
    if (!match) continue;
    const [, name, url] = match;
    if (seen.has(name)) continue;
    seen.add(name);
    const parsedTarget = parseRemoteTarget(url);
    if (parsedTarget) {
      remotes.push({
        name,
        url,
        host: parsedTarget.host,
        hostname: parsedTarget.hostname,
        protocol: parsedTarget.protocol,
        ...(parsedTarget.username ? { username: parsedTarget.username } : {}),
        ...(parsedTarget.port ? { port: parsedTarget.port } : {}),
        hasExplicitPort: parsedTarget.hasExplicitPort,
        owner: parsedTarget.owner,
        repo: parsedTarget.repo,
      });
    }
  }
  return remotes;
}

export interface SshResolutionContext {
  username?: string;
  port?: string;
  hasExplicitPort?: boolean;
}

export interface ResolvedSshEndpoint {
  hostname: string;
  port: string;
  verified: boolean;
}

const SSH_ENDPOINT_CACHE_TTL_MS = 5 * 60 * 1000;
const sshEndpointCache = new Map<string, { value: ResolvedSshEndpoint; expiresAt: number }>();
const sshEndpointInflight = new Map<string, Promise<ResolvedSshEndpoint>>();

function normalizeSshContext(alias: string, context?: SshResolutionContext): {
  bare: string;
  username?: string;
  explicitPort?: string;
  cacheKey: string;
} {
  const bare = stripHostPort(alias).trim();
  const username = context?.username?.trim() || undefined;
  const explicitPort = context?.hasExplicitPort && context.port ? context.port.trim() : undefined;
  const cacheKey = `${username ?? ''}\0${bare.toLowerCase()}\0${explicitPort ?? ''}`;
  return { bare, username, explicitPort, cacheKey };
}

export function parseSshGConfigOutput(stdout: string, fallbackAlias: string): ResolvedSshEndpoint {
  const hostMatch = stdout.match(/^\s*hostname\s+(\S+)/mi);
  const portMatch = stdout.match(/^\s*port\s+(\d+)/mi);
  const parsedPort = portMatch ? portMatch[1]! : '';
  const validPort = Boolean(portMatch && isValidNetworkPort(parsedPort));
  const validHost = Boolean(hostMatch?.[1] && !hostMatch[1].startsWith('-'));
  return {
    hostname: validHost ? hostMatch![1]! : fallbackAlias,
    port: validPort ? parsedPort : '22',
    verified: Boolean(validHost && validPort),
  };
}

export function getCachedSSHHostEndpoint(alias: string, context?: SshResolutionContext): ResolvedSshEndpoint | null {
  const { bare, cacheKey } = normalizeSshContext(alias, context);
  if (!bare) return null;
  const cached = sshEndpointCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  return null;
}

/** Resolve SSH alias to actual hostname + port via async `ssh -G` with TTL + inflight deduplication. */
export async function resolveSSHHostEndpoint(
  alias: string,
  context?: SshResolutionContext,
): Promise<ResolvedSshEndpoint> {
  const { bare, username, explicitPort, cacheKey } = normalizeSshContext(alias, context);
  const fallbackPort = explicitPort && isValidNetworkPort(explicitPort) ? explicitPort : '22';
  if (
    !bare
    || bare.startsWith('-')
    || (username && username.startsWith('-'))
    || (explicitPort && !isValidNetworkPort(explicitPort))
  ) {
    return { hostname: bare, port: fallbackPort, verified: false };
  }
  const cached = sshEndpointCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const inflight = sshEndpointInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async (): Promise<ResolvedSshEndpoint> => {
    try {
      const args: string[] = ['-G'];
      if (explicitPort) {
        args.push('-p', explicitPort);
      }
      args.push(username ? `${username}@${bare}` : bare);
      const { stdout } = await execFileAsync('ssh', args, { timeout: 3000 });
      const resolved = parseSshGConfigOutput(stdout, bare);
      if (!resolved.verified) {
        return { hostname: bare, port: fallbackPort, verified: false };
      }
      sshEndpointCache.set(cacheKey, {
        value: resolved,
        expiresAt: Date.now() + SSH_ENDPOINT_CACHE_TTL_MS,
      });
      return resolved;
    } catch {
      return { hostname: bare, port: fallbackPort, verified: false };
    } finally {
      sshEndpointInflight.delete(cacheKey);
    }
  })();
  sshEndpointInflight.set(cacheKey, promise);
  return promise;
}

/**
 * Non-blocking SSH alias lookup backed strictly by cached async resolution
 * (never blocks the daemon event loop with synchronous `ssh -G`).
 */
export function resolveSSHHostEndpointSync(alias: string, context?: SshResolutionContext): ResolvedSshEndpoint {
  const { bare, explicitPort } = normalizeSshContext(alias, context);
  const fallbackPort = explicitPort && isValidNetworkPort(explicitPort) ? explicitPort : '22';
  return getCachedSSHHostEndpoint(bare, context) ?? { hostname: bare, port: fallbackPort, verified: false };
}

export function __clearSshEndpointCacheForTests(): void {
  sshEndpointCache.clear();
  sshEndpointInflight.clear();
}

/** Resolve SSH alias to actual hostname via `ssh -G`. */
async function resolveSSHHost(alias: string, context?: SshResolutionContext): Promise<string> {
  return (await resolveSSHHostEndpoint(alias, context)).hostname;
}

/**
 * Run `glab auth status` and return its combined stdout+stderr (lowercased),
 * even when glab exits non-zero.
 *
 * Why the error path matters: glab returns a non-zero exit code if ANY configured
 * host fails authentication (e.g. an expired gitlab.com token) — but the output
 * still lists every configured host, including the ones that authed fine. The
 * previous `try { ... } catch {}` discarded that output on the throw, so a single
 * broken host (gitlab.com) masked a perfectly-good self-hosted instance and the
 * repo showed up as UNKNOWN. Recovering stdout/stderr from the error object keeps
 * self-hosted detection working regardless of other hosts' state. Returns '' when
 * glab is missing or produced nothing.
 */
async function glabAuthStatusOutput(): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync('glab', ['auth', 'status'], { timeout: 5000 });
    return `${stdout}\n${stderr}`.toLowerCase();
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return `${e.stdout ?? ''}\n${e.stderr ?? ''}`.toLowerCase();
  }
}

/** Determine platform for a host — known hosts first, SSH alias, then CLI probe. */
async function detectPlatform(
  host: string,
  options?: { protocol?: 'http' | 'https' | 'ssh'; username?: string; port?: string; hasExplicitPort?: boolean },
): Promise<RepoPlatform> {
  const isHttpScheme = options?.protocol === 'http' || options?.protocol === 'https';
  const bareHost = stripHostPort(host);
  // HTTP(S) remotes keep their service port for API/CLI probing; SSH remotes strip transport port.
  const serviceHost = isHttpScheme ? host : bareHost;

  // 1. Known hosts (direct match)
  if (KNOWN_HOSTS[bareHost]) return KNOWN_HOSTS[bareHost];

  // 2. Resolve SSH alias (e.g. github-work → github.com via ~/.ssh/config)
  const resolved = isHttpScheme
    ? bareHost
    : await resolveSSHHost(bareHost, {
        username: options?.username,
        port: options?.port,
        hasExplicitPort: options?.hasExplicitPort,
      });
  if (resolved !== bareHost && KNOWN_HOSTS[resolved]) return KNOWN_HOSTS[resolved];

  // 3. CLI auth host probe — try gh on resolved hostname and HTTP(S) service host
  const hostsToTry = resolved !== bareHost ? [resolved, serviceHost] : [serviceHost];
  for (const h of hostsToTry) {
    try {
      await execFileAsync('gh', ['auth', 'status', '--hostname', h], { timeout: 5000 });
      return 'github';
    } catch { /* not a gh host or gh not installed */ }
  }

  // 4. glab: parse `glab auth status` output for all authenticated hosts (supports
  //    self-hosted GitLab). Uses the resilient reader so glab's non-zero exit when an
  //    unrelated host (e.g. an expired gitlab.com token) fails does NOT hide a
  //    perfectly-good self-hosted host that's present in the same output.
  const glabOutput = await glabAuthStatusOutput();
  for (const h of hostsToTry) {
    if (glabOutput.includes(h.toLowerCase())) return 'gitlab';
  }

  return 'unknown';
}

/** Compare semver strings. Returns -1, 0, or 1. */
function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

/** Extract version string from CLI output. */
function extractVersion(output: string): string | null {
  const match = output.match(/(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

/** Check CLI availability and version. */
async function checkCli(
  platform: RepoPlatform,
  cwd: string,
): Promise<{ status: RepoStatus; cliVersion?: string; cliMinVersion?: string }> {
  const cli = platform === 'github' ? 'gh' : 'glab';
  const minVersion = platform === 'github' ? GH_MIN_VERSION : GLAB_MIN_VERSION;

  // Check if CLI exists
  try {
    await execFileAsync('which', [cli], { timeout: 3000 });
  } catch {
    return { status: 'cli_missing' };
  }

  // Check version
  try {
    const { stdout } = await execFileAsync(cli, ['--version'], { timeout: 3000, cwd });
    const version = extractVersion(stdout);
    if (!version) return { status: 'cli_outdated', cliMinVersion: minVersion };
    if (compareSemver(version, minVersion) < 0) {
      return { status: 'cli_outdated', cliVersion: version, cliMinVersion: minVersion };
    }
    return { status: 'ok', cliVersion: version };
  } catch {
    return { status: 'cli_missing' };
  }
}

/** Check CLI auth status. */
async function checkAuth(platform: RepoPlatform, host: string): Promise<boolean> {
  try {
    if (platform === 'github') {
      await execFileAsync('gh', ['auth', 'status', '--hostname', host], { timeout: 5000 });
    } else {
      // glab: verify the specific host appears in `glab auth status` (supports
      // self-hosted). Resilient reader so an unrelated failing host (non-zero exit,
      // e.g. expired gitlab.com) can't hide a target host that authed fine.
      const output = await glabAuthStatusOutput();
      if (!output.includes(host.toLowerCase())) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Get default branch from git. */
async function getDefaultBranch(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', '--short'], { cwd, timeout: 3000 });
    // Returns e.g. "origin/main" — strip the remote prefix
    const full = stdout.trim();
    return full.replace(/^[^/]+\//, '') || undefined;
  } catch {
    return undefined;
  }
}

/** Main detection entry point, uncached. */
async function detectRepoUncached(projectDir: string): Promise<RepoContext> {
  const freshness = getRepoGenerationSnapshot(projectDir);
  const finish = (ctx: RepoContext): RepoContext => ({
    ...ctx,
    ...freshness,
  });

  // 1. Parse remotes
  let remoteOutput: string;
  try {
    const { stdout } = await execFileAsync('git', ['remote', '-v'], { cwd: projectDir, timeout: 5000 });
    remoteOutput = stdout;
  } catch {
    return finish({ info: null, status: 'no_repo' });
  }

  const remotes = parseRemotes(remoteOutput);
  if (remotes.length === 0) {
    return finish({ info: null, status: 'no_repo' });
  }

  // 2. Select remote — prefer 'origin', else multiple_remotes
  let selected: ParsedRemote;
  if (remotes.length === 1) {
    selected = remotes[0];
  } else {
    const origin = remotes.find((r) => r.name === 'origin');
    if (origin) {
      selected = origin;
    } else {
      return finish({
        info: null,
        status: 'multiple_remotes',
        remotes: remotes.map((r) => ({ name: r.name, url: r.url, platform: KNOWN_HOSTS[stripHostPort(r.host)] ?? 'unknown' })),
      });
    }
  }

  const [currentBranch, defaultBranch] = await Promise.all([
    getLocalCurrentBranch(projectDir),
    getDefaultBranch(projectDir),
  ]);

  // 3. Detect platform (resolve SSH aliases like github-work → github.com)
  const isHttpScheme = selected.protocol === 'http' || selected.protocol === 'https';
  const bareSelectedHost = stripHostPort(selected.host);
  const serviceSelectedHost = isHttpScheme ? selected.host : bareSelectedHost;
  const resolvedHost = isHttpScheme
    ? bareSelectedHost
    : await resolveSSHHost(bareSelectedHost, {
        username: selected.username,
        port: selected.port,
        hasExplicitPort: selected.hasExplicitPort,
      });
  const platform = await detectPlatform(selected.host, {
    protocol: selected.protocol,
    username: selected.username,
    port: selected.port,
    hasExplicitPort: selected.hasExplicitPort,
  });
  if (platform === 'unknown') {
    return finish({
      info: { platform, owner: selected.owner, repo: selected.repo, remoteUrl: selected.url, defaultBranch, currentBranch },
      status: 'unknown_platform',
    });
  }

  // Use resolved host for known-host SSH CLI auth checks; keep full HTTP(S) service host (including non-default ports).
  const authHost = isHttpScheme
    ? serviceSelectedHost
    : (KNOWN_HOSTS[resolvedHost] ? resolvedHost : serviceSelectedHost);

  // 4. Check CLI
  const cliCheck = await checkCli(platform, projectDir);
  if (cliCheck.status !== 'ok') {
    return finish({
      info: { platform, owner: selected.owner, repo: selected.repo, remoteUrl: selected.url, defaultBranch, currentBranch },
      status: cliCheck.status,
      cliVersion: cliCheck.cliVersion,
      cliMinVersion: cliCheck.cliMinVersion,
    });
  }

  // 5. Check auth
  const cliAuth = await checkAuth(platform, authHost);
  if (!cliAuth) {
    return finish({
      info: { platform, owner: selected.owner, repo: selected.repo, remoteUrl: selected.url, defaultBranch, currentBranch },
      status: 'unauthorized',
      cliVersion: cliCheck.cliVersion,
      cliAuth: false,
    });
  }

  return finish({
    info: {
      platform,
      owner: selected.owner,
      repo: selected.repo,
      remoteUrl: selected.url,
      defaultBranch,
      currentBranch,
      ...(serviceSelectedHost !== 'github.com' && serviceSelectedHost !== 'gitlab.com'
        ? { apiUrl: `https://${serviceSelectedHost}${platform === 'github' ? '/api/v3' : '/api/v4'}` }
        : {}),
    },
    status: 'ok',
    cliVersion: cliCheck.cliVersion,
    cliAuth: true,
  });
}

/** Main detection entry point. */
export async function detectRepo(projectDir: string): Promise<RepoContext> {
  const freshness = getRepoGenerationSnapshot(projectDir);
  const cacheKey = projectDir;
  const cached = detectRepoDirectCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && cached.ctx.repoGeneration === freshness.repoGeneration) {
    return cached.ctx;
  }

  const inflight = detectRepoDirectInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = detectRepoUncached(projectDir).then((ctx) => {
    detectRepoDirectCache.set(cacheKey, {
      ctx,
      expiresAt: Date.now() + DETECT_REPO_DIRECT_CACHE_TTL_MS,
    });
    return ctx;
  }).finally(() => {
    detectRepoDirectInflight.delete(cacheKey);
  });
  detectRepoDirectInflight.set(cacheKey, promise);
  return promise;
}

export function __clearDetectRepoCacheForTests(): void {
  detectRepoDirectCache.clear();
  detectRepoDirectInflight.clear();
}

// Re-export helpers for testing
export { parseRemoteUrl, parseRemotes, compareSemver, extractVersion };
