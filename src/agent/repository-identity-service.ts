import { createHash } from 'node:crypto';
import type { CanonicalRepositoryId, RepositoryAlias } from '../../shared/context-types.js';
import {
  formatCanonicalRepositoryKey,
  formatHostWithNonDefaultPort,
  isValidNetworkPort,
  parseCanonicalRepositoryKey,
  parseRemoteTarget,
  type CanonicalParts,
  type ParsedRemoteTarget,
} from '../../shared/canonical-repo.js';
import {
  getCachedSSHHostEndpoint,
  resolveSSHHostEndpoint,
  type SshResolutionContext,
} from '../repo/detector.js';

export type { CanonicalParts };
export { parseCanonicalRepositoryKey };

export interface RepositoryIdentityInput {
  cwd?: string;
  originUrl?: string | null;
}

export interface RepositorySshResolutionResult {
  hostname: string;
  port?: string | number | null;
  verified?: boolean;
}

export interface RepositoryIdentityServiceOptions {
  resolveSshEndpoint?: (alias: string, context?: SshResolutionContext) => RepositorySshResolutionResult | null;
  resolveSshEndpointAsync?: (alias: string, context?: SshResolutionContext) => Promise<RepositorySshResolutionResult | null>;
}

export interface RepositoryIdentityService {
  resolve(input: RepositoryIdentityInput): CanonicalRepositoryId;
  resolveAsync?(input: RepositoryIdentityInput): Promise<CanonicalRepositoryId>;
  buildAlias(originUrl: string): RepositoryAlias | null;
  buildAliasAsync?(originUrl: string): Promise<RepositoryAlias | null>;
  buildExplicitMigrationAlias(canonicalKey: string, aliasOriginUrl: string): RepositoryAlias | null;
}

function sha(input: string): string {
  return createHash('sha1').update(input).digest('hex').slice(0, 12);
}

function canonicalPart(value: string): string {
  return value.trim().toLowerCase();
}

function formatUnverifiedSshHost(target: ParsedRemoteTarget): string {
  const seed = `${target.username ?? ''}\0${target.hostname.trim().toLowerCase()}\0${target.hasExplicitPort ? (target.port ?? '') : ''}`;
  const safeHost = target.hostname
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'host';
  const suffixPort = target.hasExplicitPort && target.port ? `:${target.port}` : '';
  return `ssh-unverified-${sha(seed)}.${safeHost}${suffixPort}`;
}

function sshContextForTarget(target: ParsedRemoteTarget): SshResolutionContext {
  return {
    ...(target.username ? { username: target.username } : {}),
    ...(target.port ? { port: target.port } : {}),
    hasExplicitPort: target.hasExplicitPort,
  };
}

export class GitOriginRepositoryIdentityService implements RepositoryIdentityService {
  private readonly resolveSshEndpoint: (alias: string, context?: SshResolutionContext) => RepositorySshResolutionResult | null;
  private readonly resolveSshEndpointAsyncFn: (alias: string, context?: SshResolutionContext) => Promise<RepositorySshResolutionResult | null>;

  constructor(options: RepositoryIdentityServiceOptions = {}) {
    this.resolveSshEndpoint = options.resolveSshEndpoint ?? getCachedSSHHostEndpoint;
    this.resolveSshEndpointAsyncFn = options.resolveSshEndpointAsync
      ?? (options.resolveSshEndpoint
        ? async (alias: string, context?: SshResolutionContext) => options.resolveSshEndpoint!(alias, context)
        : resolveSSHHostEndpoint);
  }

  private formatResolved(
    originUrl: string,
    target: ParsedRemoteTarget,
    resolved: RepositorySshResolutionResult | null,
  ): CanonicalRepositoryId {
    let effectiveHost = target.host;
    let sshVerified = true;

    if (target.kind === 'scp' || target.protocol === 'ssh') {
      if (resolved && resolved.verified !== false) {
        const resolvedHostname = resolved.hostname?.trim();
        const rawTrustedPort = resolved.port === undefined || resolved.port === null
          ? ''
          : String(resolved.port).trim();
        const trustedPortValid = rawTrustedPort === ''
          ? target.hasExplicitPort
          : isValidNetworkPort(rawTrustedPort);
        const effectivePort = target.hasExplicitPort
          ? (target.port?.trim() ?? '')
          : rawTrustedPort;
        if (
          resolvedHostname
          && !resolvedHostname.startsWith('-')
          && trustedPortValid
          && isValidNetworkPort(effectivePort)
        ) {
          effectiveHost = formatHostWithNonDefaultPort(resolvedHostname, effectivePort, '22');
          sshVerified = true;
        } else {
          effectiveHost = formatUnverifiedSshHost(target);
          sshVerified = false;
        }
      } else {
        // Missing cache or failed ssh -G: never pretend equivalence for public hosts or explicit-port IPs;
        // OpenSSH HostName/Port directives can rewrite any SSH target.
        effectiveHost = formatUnverifiedSshHost(target);
        sshVerified = false;
      }
    }

    const host = canonicalPart(effectiveHost);
    const owner = canonicalPart(target.owner);
    const repo = canonicalPart(target.repo);
    return {
      kind: 'git-origin',
      key: formatCanonicalRepositoryKey({ host, owner, repo }),
      host,
      owner,
      repo,
      originUrl,
      sshVerified,
    };
  }

  resolve(input: RepositoryIdentityInput): CanonicalRepositoryId {
    const originUrl = input.originUrl?.trim();
    if (originUrl) {
      const target = parseRemoteTarget(originUrl);
      if (target) {
        let resolved: RepositorySshResolutionResult | null = null;
        if (target.kind === 'scp' || target.protocol === 'ssh') {
          try {
            resolved = this.resolveSshEndpoint(target.hostname, sshContextForTarget(target));
          } catch {
            resolved = { hostname: target.hostname, port: target.port ?? '22', verified: false };
          }
        }
        return this.formatResolved(originUrl, target, resolved);
      }
    }

    const cwd = input.cwd?.trim() || 'unknown-cwd';
    return {
      kind: 'local-fallback',
      key: `local/${sha(cwd)}`,
      originUrl: undefined,
    };
  }

  async resolveAsync(input: RepositoryIdentityInput): Promise<CanonicalRepositoryId> {
    const originUrl = input.originUrl?.trim();
    if (originUrl) {
      const target = parseRemoteTarget(originUrl);
      if (target) {
        let resolved: RepositorySshResolutionResult | null = null;
        if (target.kind === 'scp' || target.protocol === 'ssh') {
          try {
            resolved = await this.resolveSshEndpointAsyncFn(target.hostname, sshContextForTarget(target));
          } catch {
            resolved = { hostname: target.hostname, port: target.port ?? '22', verified: false };
          }
        }
        return this.formatResolved(originUrl, target, resolved);
      }
    }
    return this.resolve(input);
  }

  buildAlias(originUrl: string): RepositoryAlias | null {
    const canonical = this.resolve({ originUrl });
    if (canonical.kind !== 'git-origin' || canonical.sshVerified === false) return null;
    return {
      aliasKey: originUrl.trim(),
      canonicalKey: canonical.key,
      reason: 'ssh-https-equivalent',
      ...(canonical.host ? { resolvedAliasHost: canonical.host } : {}),
    };
  }

  async buildAliasAsync(originUrl: string): Promise<RepositoryAlias | null> {
    const canonical = await this.resolveAsync({ originUrl });
    if (canonical.kind !== 'git-origin' || canonical.sshVerified === false) return null;
    return {
      aliasKey: originUrl.trim(),
      canonicalKey: canonical.key,
      reason: 'ssh-https-equivalent',
      ...(canonical.host ? { resolvedAliasHost: canonical.host } : {}),
    };
  }

  buildExplicitMigrationAlias(canonicalKey: string, aliasOriginUrl: string): RepositoryAlias | null {
    const canonical = parseCanonicalRepositoryKey(canonicalKey);
    const aliasTarget = parseRemoteTarget(aliasOriginUrl.trim());
    if (!canonical || !aliasTarget) return null;
    if (canonical.owner !== canonicalPart(aliasTarget.owner) || canonical.repo !== canonicalPart(aliasTarget.repo)) return null;
    return {
      aliasKey: aliasOriginUrl.trim(),
      canonicalKey,
      reason: 'explicit-migration',
    };
  }
}
