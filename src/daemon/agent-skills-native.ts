import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  chmodSync,
  closeSync,
  createReadStream,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import * as https from 'node:https';
import { homedir } from 'node:os';
import path, { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import * as zlib from 'node:zlib';
import { createGunzip, inflateRawSync } from 'node:zlib';
import { parseDocument } from 'yaml';
import {
  AGENT_SKILL_FILE_NAME,
  AGENT_SKILL_OP_PHASE,
  AGENT_SKILLS_ACTION,
  AGENT_SKILLS_ARCHIVE_LIMITS,
  AGENT_SKILLS_DIRECTORY_SEGMENTS,
  AGENT_SKILLS_ERROR,
  AGENT_SKILLS_GITHUB_ARCHIVE_MIRROR_ENV,
  AGENT_SKILLS_LIMITS,
  AGENT_SKILLS_LOCK_FILE_SEGMENTS,
  isAgentSkillName,
  type AgentSkillOpPhase,
  type AgentSkillsError,
  type AgentSkillsRunRequest,
} from '../../shared/agent-skills.js';
import {
  createProxyAwareFetch,
  isWithinRealRoot,
  readEnvCaseInsensitive,
  resolveProxyUrlForTarget,
  sendManagedNodeRequest,
  validateTarEntryPath,
  type NodeResponseLike,
  type ProxyTransportHooks,
} from '../node/cli-install-helpers.js';
import {
  isFakeIpBenchmarkAddress,
  isForbiddenDnsResolvedAddress,
  isForbiddenIpAddress,
  makePinnedLookupFn,
  normalizeIpHost as normalizeHost,
  parseIpv4Octets,
  parseIpv6Groups,
  type PinnedLookupAddress,
} from '../util/ssrf-ip.js';

export { isFakeIpBenchmarkAddress, isForbiddenIpAddress };

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const BLOCKED_METADATA_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  '169.254.169.254',
  '100.100.100.200',
  'fd00:ec2::254',
]);

export type ResolvedHostAddress = PinnedLookupAddress;

export type HostLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
export type HttpsRequestFn = typeof https.request;

export interface NativeFsOps {
  mkdir?: typeof mkdir;
  rename?: typeof rename;
  rm?: typeof rm;
  lstat?: typeof lstat;
  unlink?: typeof unlink;
  writeFile?: typeof writeFile;
  readFile?: typeof readFile;
}

export interface AgentSkillsNativeResult {
  ok: boolean;
  output: string;
  error?: AgentSkillsError;
  fallbackToCli?: boolean;
  fallbackNames?: string[];
}

export interface AgentSkillsNativeProgress {
  phase?: AgentSkillOpPhase;
  downloadedBytes?: number;
  totalBytes?: number;
  progressPct?: number;
}

export interface AgentSkillsNativeOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  httpsRequestImpl?: HttpsRequestFn;
  proxyTransportHooks?: ProxyTransportHooks;
  lookupHost?: HostLookupFn;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: AgentSkillsNativeProgress) => void;
  runWithCommitLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  onBeforeCommit?: () => boolean;
  onAfterCommit?: () => void;
  fsOps?: NativeFsOps;
}

export type ParsedNativeSkillSource =
  | {
      kind: 'github';
      source: string;
      owner: string;
      repo: string;
      ref?: string;
      subpath?: string;
      canonicalSourceUrl: string;
    }
  | {
      kind: 'archive';
      source: string;
      archiveUrl: string;
      format: 'tar.gz' | 'zip';
      canonicalSourceUrl: string;
    }
  | {
      kind: 'ssrf_blocked';
      reason: string;
    }
  | {
      kind: 'unsupported';
    };

class NativeSkillError extends Error {
  constructor(
    public readonly errorCode: AgentSkillsError,
    message: string,
    public readonly securityBlocked = false,
    public readonly backupPreserved = false,
  ) {
    super(message);
    this.name = 'NativeSkillError';
  }
}

interface DiscoveredSkillCandidate {
  name: string;
  frontmatterName?: string;
  dirName: string;
  sourceDir: string;
  skillPath: string;
}

interface LockFileShape {
  version: number;
  skills: Record<string, Record<string, unknown>>;
  extra: Record<string, unknown>;
}

interface PreparedStagePlan {
  skillName: string;
  stagedPath: string;
  lockSource: string;
  lockSourceType: 'github' | 'https';
  lockSourceUrl: string;
  skillPath: string;
}

interface AppliedTxOp {
  kind: 'replace' | 'remove';
  destPath: string;
  backupPath?: string;
  published: boolean;
}

/** Validate that a remote URL uses HTTPS with no credentials and no loopback/private/metadata host. */
export function assertSafeRemoteHttpsUrl(rawUrl: string, label = 'remote'): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_invalid_${label}_url`, true);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_invalid_${label}_url`, true);
  }
  if (parsed.protocol !== 'https:') {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_forbidden_protocol:${parsed.protocol}`, true);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, 'ssrf_embedded_credentials', true);
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, 'ssrf_empty_host', true);
  }
  if (
    BLOCKED_METADATA_HOSTS.has(host)
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_forbidden_host:${host}`, true);
  }
  if (isForbiddenIpAddress(host)) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_forbidden_ip:${host}`, true);
  }
  return parsed;
}

async function resolveAndValidateHostAddresses(
  hostname: string,
  lookupHost?: HostLookupFn,
): Promise<ResolvedHostAddress[] | undefined> {
  const host = normalizeHost(hostname);
  if (parseIpv4Octets(host)) {
    if (isForbiddenIpAddress(host)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_forbidden_ip:${host}`, true);
    }
    return [{ address: host, family: 4 }];
  }
  if (parseIpv6Groups(host)) {
    if (isForbiddenIpAddress(host)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_forbidden_ip:${host}`, true);
    }
    return [{ address: host, family: 6 }];
  }
  if (!lookupHost) return undefined;

  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookupHost(host);
  } catch (err) {
    throw new NativeSkillError(
      AGENT_SKILLS_ERROR.CLI_FAILED,
      `dns_lookup_failed:${host}:${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `dns_lookup_empty:${host}`);
  }
  const validated: ResolvedHostAddress[] = [];
  for (const record of records) {
    if (isForbiddenDnsResolvedAddress(record.address)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `ssrf_dns_private_ip:${host}->${record.address}`, true);
    }
    const normalizedAddress = normalizeHost(record.address);
    const family: 4 | 6 = record.family === 6 || normalizedAddress.includes(':') ? 6 : 4;
    validated.push({ address: normalizedAddress, family });
  }
  return validated;
}

function validateRepoPart(segment: string): boolean {
  return /^[A-Za-z0-9_.-]+$/u.test(segment) && segment !== '.' && segment !== '..';
}

function validateSafeRelativeSubpath(rawSegments: readonly string[]): string | undefined {
  if (rawSegments.length === 0) return undefined;
  const clean: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('/') || seg.includes('\0')) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, `unsafe_subpath_segment:${seg}`, true);
    }
    clean.push(seg);
  }
  return clean.join('/');
}

/** Parse a Skill source into a native GitHub/archive spec, SSRF block, or CLI fallback marker. */
export function parseNativeAgentSkillSource(rawSource: string): ParsedNativeSkillSource {
  const source = rawSource.trim();
  if (!source) return { kind: 'unsupported' };

  if (source.includes('://') || /^[a-z][a-z0-9+.-]*:/iu.test(source)) {
    let url: URL;
    try {
      url = assertSafeRemoteHttpsUrl(source, 'source');
    } catch (err) {
      return {
        kind: 'ssrf_blocked',
        reason: err instanceof Error ? err.message : 'ssrf_blocked',
      };
    }

    const lowerPath = url.pathname.toLowerCase();
    if (lowerPath.endsWith('.tar.gz') || lowerPath.endsWith('.tgz') || lowerPath.endsWith('.zip')) {
      return {
        kind: 'archive',
        source,
        archiveUrl: url.toString(),
        format: lowerPath.endsWith('.zip') ? 'zip' : 'tar.gz',
        canonicalSourceUrl: url.toString(),
      };
    }

    const host = normalizeHost(url.hostname);
    if (host === 'github.com' || host === 'www.github.com') {
      let decodedSegments: string[];
      try {
        decodedSegments = url.pathname.split('/').filter(Boolean).map((seg) => decodeURIComponent(seg));
      } catch {
        return { kind: 'unsupported' };
      }
      if (decodedSegments.length === 2) {
        const owner = decodedSegments[0]!;
        const repo = decodedSegments[1]!.replace(/\.git$/iu, '');
        if (!validateRepoPart(owner) || !validateRepoPart(repo)) return { kind: 'unsupported' };
        return {
          kind: 'github',
          source,
          owner,
          repo,
          canonicalSourceUrl: `https://github.com/${owner}/${repo}.git`,
        };
      }
      if (decodedSegments.length >= 4 && decodedSegments[2] === 'tree') {
        const owner = decodedSegments[0]!;
        const repo = decodedSegments[1]!.replace(/\.git$/iu, '');
        const ref = decodedSegments[3]!;
        if (!validateRepoPart(owner) || !validateRepoPart(repo) || !ref || ref === '.' || ref === '..') {
          return { kind: 'unsupported' };
        }
        try {
          const subpath = validateSafeRelativeSubpath(decodedSegments.slice(4));
          return {
            kind: 'github',
            source,
            owner,
            repo,
            ref,
            ...(subpath ? { subpath } : {}),
            canonicalSourceUrl: `https://github.com/${owner}/${repo}.git`,
          };
        } catch (err) {
          return { kind: 'ssrf_blocked', reason: err instanceof Error ? err.message : 'unsafe_subpath' };
        }
      }
    }

    return { kind: 'unsupported' };
  }

  // GitHub shorthand: owner/repo[/subpath...][@ref]
  const atIndex = source.lastIndexOf('@');
  const pathPart = atIndex > 0 ? source.slice(0, atIndex) : source;
  const ref = atIndex > 0 ? source.slice(atIndex + 1) : undefined;
  if (atIndex === 0 || (ref !== undefined && (!ref || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')))) {
    return { kind: 'unsupported' };
  }
  const segments = pathPart.split('/').filter(Boolean);
  if (segments.length < 2) return { kind: 'unsupported' };
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/iu, '');
  if (!validateRepoPart(owner) || !validateRepoPart(repo)) return { kind: 'unsupported' };
  try {
    const subpath = validateSafeRelativeSubpath(segments.slice(2));
    return {
      kind: 'github',
      source,
      owner,
      repo,
      ...(ref ? { ref } : {}),
      ...(subpath ? { subpath } : {}),
      canonicalSourceUrl: `https://github.com/${owner}/${repo}.git`,
    };
  } catch (err) {
    return { kind: 'ssrf_blocked', reason: err instanceof Error ? err.message : 'unsafe_subpath' };
  }
}

async function assertSourceUrlSafeForCliFallback(
  rawSource: string,
  lookupHost?: HostLookupFn,
): Promise<void> {
  const url = assertSafeRemoteHttpsUrl(rawSource, 'cli_fallback');
  await resolveAndValidateHostAddresses(url.hostname, lookupHost);
}

function encodeRefPath(ref: string): string {
  return ref.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function buildMirroredUrl(mirrorBase: string, owner: string, repo: string, encodedRef: string, directUrl: string): string {
  const safeMirror = assertSafeRemoteHttpsUrl(mirrorBase, 'github_mirror').toString();
  if (safeMirror.includes('{url}')) {
    const expanded = safeMirror.replaceAll('{url}', directUrl);
    assertSafeRemoteHttpsUrl(expanded, 'github_mirror_target');
    return expanded;
  }
  const trimmedBase = safeMirror.replace(/\/+$/u, '');
  const rewritten = `${trimmedBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${encodedRef}`;
  assertSafeRemoteHttpsUrl(rewritten, 'github_mirror_target');
  return rewritten;
}

/** Build ordered HTTPS archive candidate URLs for a GitHub skill repository. */
export function buildGitHubArchiveCandidates(
  spec: Extract<ParsedNativeSkillSource, { kind: 'github' }>,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const refs = spec.ref ? [spec.ref] : ['HEAD', 'main', 'master'];
  const mirrorRaw = readEnvCaseInsensitive(env, AGENT_SKILLS_GITHUB_ARCHIVE_MIRROR_ENV)?.trim();
  const ownerEnc = encodeURIComponent(spec.owner);
  const repoEnc = encodeURIComponent(spec.repo);
  const directCodeload = refs.map((r) => `https://codeload.github.com/${ownerEnc}/${repoEnc}/tar.gz/${encodeRefPath(r)}`);
  const candidates: string[] = [];

  if (mirrorRaw) {
    for (let i = 0; i < refs.length; i += 1) {
      candidates.push(buildMirroredUrl(mirrorRaw, spec.owner, spec.repo, encodeRefPath(refs[i]!), directCodeload[i]!));
    }
  }
  candidates.push(...directCodeload);
  candidates.push(
    spec.ref
      ? `https://api.github.com/repos/${ownerEnc}/${repoEnc}/tarball/${encodeRefPath(spec.ref)}`
      : `https://api.github.com/repos/${ownerEnc}/${repoEnc}/tarball`,
  );
  return candidates;
}

function performPinnedHttpsRequest(
  httpsRequestImpl: HttpsRequestFn,
  targetUrl: URL,
  headers: Record<string, string>,
  resolvedAddresses: ResolvedHostAddress[] | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (signal?.aborted) {
    return Promise.reject(new NativeSkillError(AGENT_SKILLS_ERROR.TIMEOUT, 'archive_download_timeout'));
  }
  const hostname = normalizeHost(targetUrl.hostname);
  const port = Number.parseInt(targetUrl.port || '443', 10);
  const pinnedLookup = resolvedAddresses && resolvedAddresses.length > 0
    ? makePinnedLookupFn(resolvedAddresses)
    : undefined;

  return sendManagedNodeRequest(
    (onResponse, onError, registerDestroy) => {
      const req = httpsRequestImpl(
        {
          protocol: 'https:',
          hostname,
          port,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          servername: hostname,
          headers: {
            ...headers,
            Host: targetUrl.host,
            Connection: 'close',
          },
          agent: false,
          ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
        },
        (res) => onResponse(res as unknown as NodeResponseLike),
      );
      registerDestroy(() => req.destroy());
      req.on('error', onError);
      req.end();
    },
    signal,
    (err) => {
      if (err instanceof NativeSkillError) return err;
      if (signal?.aborted) return new NativeSkillError(AGENT_SKILLS_ERROR.TIMEOUT, 'archive_download_timeout');
      return err instanceof Error ? err : new Error(String(err));
    },
  );
}

function resolveEffectiveLookupHost(
  opts: { fetchImpl?: typeof fetch; lookupHost?: HostLookupFn },
): HostLookupFn | undefined {
  if (opts.lookupHost) return opts.lookupHost;
  if (opts.fetchImpl) return undefined;
  return async (hostname: string) => dnsLookup(hostname, { all: true });
}

async function fetchWithSafeRedirects(
  initialUrl: string,
  opts: {
    env: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    httpsRequestImpl: HttpsRequestFn;
    proxyTransportHooks?: ProxyTransportHooks;
    lookupHost?: HostLookupFn;
    signal?: AbortSignal;
  },
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = assertSafeRemoteHttpsUrl(initialUrl, 'download').toString();

  for (let hop = 0; hop <= AGENT_SKILLS_ARCHIVE_LIMITS.MAX_REDIRECT_HOPS; hop += 1) {
    const parsedUrl = new URL(currentUrl);
    const resolvedAddresses = await resolveAndValidateHostAddresses(parsedUrl.hostname, opts.lookupHost);
    const headers: Record<string, string> = {
      'User-Agent': 'imcodes-agent-skills/1.0',
      Accept: 'application/vnd.github+json, application/octet-stream, */*',
    };

    let response: Response;
    const proxyUrl = opts.fetchImpl ? null : resolveProxyUrlForTarget(parsedUrl, opts.env);
    if (opts.fetchImpl) {
      response = await opts.fetchImpl(currentUrl, {
        redirect: 'manual',
        headers,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } else if (proxyUrl) {
      const proxyClient = await createProxyAwareFetch(fetch, opts.env, {
        resolvePinnedAddresses: () => resolvedAddresses ?? [],
        requirePinnedTarget: true,
        transportHooks: opts.proxyTransportHooks,
      });
      try {
        response = await proxyClient.fetchFn(currentUrl, {
          redirect: 'manual',
          headers,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('proxy_pinned_')) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, msg, true);
        }
        throw err;
      } finally {
        await proxyClient.close().catch(() => {});
      }
    } else {
      response = await performPinnedHttpsRequest(
        opts.httpsRequestImpl,
        parsedUrl,
        headers,
        resolvedAddresses,
        opts.signal,
      );
    }

    if ((response as { type?: string }).type === 'opaqueredirect') {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, 'ssrf_opaque_redirect', true);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      await response.body?.cancel?.().catch(() => {});
      if (!location) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `redirect_missing_location:${response.status}`);
      }
      if (hop === AGENT_SKILLS_ARCHIVE_LIMITS.MAX_REDIRECT_HOPS) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'too_many_redirects');
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.INVALID_REQUEST, 'ssrf_invalid_redirect_location', true);
      }
      currentUrl = assertSafeRemoteHttpsUrl(nextUrl.toString(), 'redirect').toString();
      continue;
    }
    return { response, finalUrl: currentUrl };
  }
  throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'too_many_redirects');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof NativeSkillError) throw signal.reason;
  if (signal.reason === AGENT_SKILLS_ERROR.CANCELLED) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CANCELLED, 'Skills operation cancelled.');
  }
  throw new NativeSkillError(AGENT_SKILLS_ERROR.TIMEOUT, 'archive_download_timeout');
}

async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
  opts: {
    signal?: AbortSignal;
    onProgress?: (downloadedBytes: number, totalBytes?: number) => void;
  } = {},
): Promise<Buffer> {
  throwIfAborted(opts.signal);
  const lenHeader = response.headers?.get?.('content-length');
  let declaredTotal: number | undefined;
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `archive_download_limit_exceeded:${declared}`);
    }
    if (Number.isFinite(declared) && declared > 0) {
      declaredTotal = declared;
    }
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    const onAbort = () => {
      void reader.cancel(opts.signal?.reason).catch(() => {});
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        throwIfAborted(opts.signal);
        const step = await reader.read();
        throwIfAborted(opts.signal);
        if (step.done) break;
        const chunk = Buffer.from(step.value);
        total += chunk.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `archive_download_limit_exceeded:${total}`);
        }
        chunks.push(chunk);
        opts.onProgress?.(total, declaredTotal);
      }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const ab = await new Promise<ArrayBuffer>((resolveBuf, rejectBuf) => {
    const onAbort = () => {
      try {
        throwIfAborted(opts.signal);
      } catch (err) {
        rejectBuf(err);
      }
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    response.arrayBuffer().then(
      (buf) => {
        opts.signal?.removeEventListener('abort', onAbort);
        resolveBuf(buf);
      },
      (err) => {
        opts.signal?.removeEventListener('abort', onAbort);
        rejectBuf(err);
      },
    );
  });
  if (ab.byteLength > maxBytes) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `archive_download_limit_exceeded:${ab.byteLength}`);
  }
  opts.onProgress?.(ab.byteLength, declaredTotal ?? (ab.byteLength > 0 ? ab.byteLength : undefined));
  return Buffer.from(ab);
}

function detectArchiveFormat(buf: Buffer, urlHint?: string, explicit?: 'tar.gz' | 'zip'): 'tar.gz' | 'zip' {
  const isZipMagic = buf.length >= 4
    && buf[0] === 0x50
    && buf[1] === 0x4b
    && ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06));
  const isGzipMagic = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const pathname = urlHint ? new URL(urlHint).pathname.toLowerCase() : '';

  if (explicit === 'zip' || pathname.endsWith('.zip')) {
    if (!isZipMagic) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_zip_magic');
    return 'zip';
  }
  if (explicit === 'tar.gz' || pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')) {
    if (!isGzipMagic) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_gzip_magic');
    return 'tar.gz';
  }
  if (isZipMagic) return 'zip';
  if (isGzipMagic) return 'tar.gz';
  throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'unsupported_archive_format');
}

function readTarStr(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function readTarNum(buf: Buffer, start: number, len: number): number {
  const slice = buf.subarray(start, start + len);
  if ((slice[0]! & 0x80) !== 0) {
    let val = 0n;
    for (let i = 1; i < slice.length; i += 1) val = (val << 8n) + BigInt(slice[i]!);
    const n = Number(val);
    if (!Number.isSafeInteger(n) || n < 0) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_tar_size');
    return n;
  }
  const raw = readTarStr(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/u.test(raw)) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_tar_octal_size');
  const n = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(n) || n < 0) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_tar_size');
  return n;
}

function parsePaxHeaderRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = buf.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(' ', pos);
    if (sp === -1) break;
    const len = Number.parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const end = pos + len;
    const rec = text.slice(sp + 1, end).replace(/\n$/u, '');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos = end;
  }
  return out;
}

function validateArchiveEntryPathStrict(rawPath: string, typeflag: string): string | null {
  if (rawPath.includes('\\')) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_archive_backslash:${rawPath}`);
  }
  try {
    return validateTarEntryPath(rawPath, typeflag);
  } catch (err) {
    throw new NativeSkillError(
      AGENT_SKILLS_ERROR.CLI_FAILED,
      err instanceof Error ? err.message : `unsafe_archive_entry:${rawPath}`,
    );
  }
}

/** Decompress and extract a `.tar.gz` file safely into `destDir` with size, count, symlink, and escape limits. */
export async function extractTarGzArchiveSafe(tgzPath: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const canonicalDest = realpathSync(destDir);
  const src = createReadStream(tgzPath);
  const gunzip = createGunzip();
  src.on('error', (err) => gunzip.destroy(err));
  gunzip.on('error', () => { /* handled via async iterator rejection */ });
  src.pipe(gunzip);

  const chunks: Buffer[] = [];
  let avail = 0;
  let ended = false;
  let totalUncompressed = 0;
  const iter = (gunzip as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator]();

  const pull = async (): Promise<boolean> => {
    if (ended) return false;
    const step = await iter.next();
    if (step.done) {
      ended = true;
      return false;
    }
    const buf = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
    if (buf.length > 0) {
      totalUncompressed += buf.length;
      if (totalUncompressed > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_UNCOMPRESSED_BYTES) {
        throw new NativeSkillError(
          AGENT_SKILLS_ERROR.CLI_FAILED,
          `archive_uncompressed_limit_exceeded:${totalUncompressed}`,
        );
      }
      chunks.push(buf);
      avail += buf.length;
    }
    return true;
  };
  const ensureAtLeast = async (n: number): Promise<boolean> => {
    while (avail < n) {
      if (!(await pull())) return false;
    }
    return true;
  };
  const readExact = async (n: number): Promise<Buffer> => {
    if (n === 0) return Buffer.alloc(0);
    if (!(await ensureAtLeast(n))) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'truncated_tar_entry');
    }
    if (chunks[0]!.length >= n) {
      const head = chunks[0]!;
      const out = head.subarray(0, n);
      if (head.length === n) chunks.shift();
      else chunks[0] = head.subarray(n);
      avail -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = chunks[0]!;
      const take = Math.min(head.length, n - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      avail -= take;
      if (take === head.length) chunks.shift();
      else chunks[0] = head.subarray(take);
    }
    return out;
  };
  const skipExact = async (n: number): Promise<void> => {
    let rem = n;
    while (rem > 0) {
      if (avail === 0 && !(await pull())) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'truncated_tar_entry');
      }
      const head = chunks[0]!;
      const take = Math.min(head.length, rem);
      avail -= take;
      rem -= take;
      if (take === head.length) chunks.shift();
      else chunks[0] = head.subarray(take);
    }
  };

  let nextPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};
  let nextGnuLongName: string | null = null;
  let fileCount = 0;
  let dirCount = 0;
  let writtenBytes = 0;
  const seenFoldedPaths = new Set<string>();

  try {
    while (await ensureAtLeast(512)) {
      const header = await readExact(512);
      if (header.every((b) => b === 0)) break;

      const rawName = readTarStr(header, 0, 100);
      const rawPrefix = readTarStr(header, 345, 155);
      const typeByte = header[156]!;
      const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
      let size = readTarNum(header, 124, 12);

      const paxSizeRaw = nextPax.size ?? globalPax.size;
      if (paxSizeRaw !== undefined) {
        const paxSize = Number.parseInt(paxSizeRaw, 10);
        if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_pax_size');
        }
        size = paxSize;
      }
      const padLen = (512 - (size % 512)) % 512;

      if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
        if (size > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_TAR_METADATA_BYTES) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `tar_metadata_entry_too_large:${size}`);
        }
        const dataBuf = await readExact(size);
        if (padLen > 0) await skipExact(padLen);
        if (typeflag === 'x') nextPax = { ...nextPax, ...parsePaxHeaderRecords(dataBuf) };
        else if (typeflag === 'g') globalPax = { ...globalPax, ...parsePaxHeaderRecords(dataBuf) };
        else nextGnuLongName = dataBuf.toString('utf8').replace(/\0.*$/u, '');
        continue;
      }

      const headerCombined = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
      const effectiveRawName = nextPax.path ?? nextGnuLongName ?? globalPax.path ?? headerCombined;
      const effectiveLinkName = nextPax.linkpath ?? readTarStr(header, 157, 100);
      nextPax = {};
      nextGnuLongName = null;

      if (typeflag !== '0' && typeflag !== '5') {
        throw new NativeSkillError(
          AGENT_SKILLS_ERROR.CLI_FAILED,
          `unsafe_tar_entry_type:${typeflag}:${effectiveRawName || effectiveLinkName}`,
        );
      }

      const normalized = validateArchiveEntryPathStrict(effectiveRawName, typeflag);
      if (!normalized) {
        if (size + padLen > 0) await skipExact(size + padLen);
        continue;
      }

      const targetPath = path.join(destDir, ...normalized.split('/'));
      if (typeflag === '5') {
        dirCount += 1;
        if (dirCount > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_DIRECTORIES) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'archive_directory_limit_exceeded');
        }
        mkdirSync(targetPath, { recursive: true });
        if (!isWithinRealRoot(realpathSync(targetPath), canonicalDest, process.platform)) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_target_escape:${normalized}`);
        }
        if (size + padLen > 0) await skipExact(size + padLen);
        continue;
      }

      fileCount += 1;
      if (fileCount > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_FILES) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `archive_file_limit_exceeded:${fileCount}`);
      }
      writtenBytes += size;
      if (writtenBytes > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_UNCOMPRESSED_BYTES) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `archive_uncompressed_limit_exceeded:${writtenBytes}`);
      }
      const folded = normalized.normalize('NFKC').toLocaleLowerCase('en-US');
      if (seenFoldedPaths.has(folded)) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `duplicate_archive_path:${normalized}`);
      }
      seenFoldedPaths.add(folded);

      const parentDir = dirname(targetPath);
      mkdirSync(parentDir, { recursive: true });
      if (!isWithinRealRoot(realpathSync(parentDir), canonicalDest, process.platform)) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_target_escape:${normalized}`);
      }
      const payload = await readExact(size);
      if (padLen > 0) await skipExact(padLen);

      const rawMode = readTarNum(header, 100, 8);
      const safeMode = (rawMode & 0o100) !== 0 ? 0o755 : 0o644;
      writeFileSync(targetPath, payload, { flag: 'wx', ...(process.platform !== 'win32' ? { mode: safeMode } : {}) });
      if (process.platform !== 'win32') chmodSync(targetPath, safeMode);
    }
  } finally {
    src.destroy();
    gunzip.destroy();
  }
}

function readExactFd(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (n <= 0) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'truncated_zip_archive');
    totalRead += n;
  }
  return buf;
}

function computeCrc32(buf: Buffer): number {
  const nativeCrc = (zlib as unknown as { crc32?: (data: Buffer) => number }).crc32;
  if (typeof nativeCrc === 'function') return nativeCrc(buf) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Extract a `.zip` file safely in pure Node, blocking symlinks, encryption, zip bombs, and traversal. */
export function extractZipArchiveSafe(zipPath: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  const canonicalDest = realpathSync(destDir);
  const fd = openSync(zipPath, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize < 22) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_zip_too_small');

    const tailLen = Math.min(fileSize, 65535 + 22);
    const tailStart = fileSize - tailLen;
    const tail = readExactFd(fd, tailStart, tailLen);
    let eocdPos = -1;
    for (let pos = tailLen - 22; pos >= 0; pos -= 1) {
      if (tail.readUInt32LE(pos) !== ZIP_EOCD_SIG) continue;
      if (pos + 22 + tail.readUInt16LE(pos + 20) === tailLen) {
        eocdPos = pos;
        break;
      }
    }
    if (eocdPos === -1) throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_zip_eocd');

    const eocdOffset = tailStart + eocdPos;
    const diskNum = tail.readUInt16LE(eocdPos + 4);
    const cdDisk = tail.readUInt16LE(eocdPos + 6);
    const entriesOnDisk = tail.readUInt16LE(eocdPos + 8);
    const totalEntries = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (
      diskNum === 0xffff || cdDisk === 0xffff || entriesOnDisk === 0xffff
      || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
    ) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'unsupported_zip64_archive');
    }
    if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'unsupported_multipart_zip_archive');
    }
    if (cdOffset + cdSize > eocdOffset) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_zip_central_directory_bounds');
    }
    if (totalEntries > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_FILES + AGENT_SKILLS_ARCHIVE_LIMITS.MAX_DIRECTORIES) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'archive_entry_limit_exceeded');
    }

    const cdBuf = readExactFd(fd, cdOffset, cdSize);
    let pos = 0;
    let totalUncompressed = 0;
    let fileCount = 0;
    let dirCount = 0;
    const seenFoldedPaths = new Set<string>();

    for (let i = 0; i < totalEntries; i += 1) {
      if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== ZIP_CD_SIG) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'invalid_zip_central_header');
      }
      const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
      const gpFlags = cdBuf.readUInt16LE(pos + 8);
      const method = cdBuf.readUInt16LE(pos + 10);
      const crc32 = cdBuf.readUInt32LE(pos + 16);
      const compressedSize = cdBuf.readUInt32LE(pos + 20);
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const extAttr = cdBuf.readUInt32LE(pos + 38);
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
      const entryTotalLen = 46 + nameLen + extraLen + commentLen;
      if (pos + entryTotalLen > cdBuf.length) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'truncated_zip_central_entry');
      }
      const encoding: BufferEncoding = (gpFlags & 0x0800) !== 0 ? 'utf8' : 'latin1';
      const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString(encoding);
      pos += entryTotalLen;

      if ((gpFlags & 0x0001) !== 0) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_encrypted_zip_entry:${rawName}`);
      }
      const hostOs = versionMadeBy >> 8;
      const unixMode = (extAttr >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_zip_symlink:${rawName}`);
      }
      if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_zip_entry_type:${unixMode.toString(8)}:${rawName}`);
      }
      if ((hostOs === 0 || hostOs === 10 || hostOs === 11 || hostOs === 14) && (extAttr & 0x0400) !== 0) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_zip_reparse_point:${rawName}`);
      }

      const isDir = rawName.endsWith('/') || unixMode === 0o040000 || ((extAttr & 0x0010) !== 0 && uncompressedSize === 0 && unixMode === 0);
      const normalized = validateArchiveEntryPathStrict(rawName, isDir ? '5' : '0');

      if (localHeaderOffset + 30 > cdOffset) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `invalid_zip_local_header_offset:${rawName}`);
      }
      const lfh = readExactFd(fd, localHeaderOffset, 30);
      if (lfh.readUInt32LE(0) !== ZIP_LFH_SIG) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `invalid_zip_local_header:${rawName}`);
      }
      const lfhFlags = lfh.readUInt16LE(6);
      if ((lfhFlags & 0x0001) !== 0) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_encrypted_zip_entry:${rawName}`);
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      if (localHeaderOffset + 30 + lfhNameLen + lfhExtraLen > cdOffset) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `truncated_zip_local_header:${rawName}`);
      }
      const lfhEncoding: BufferEncoding = (lfhFlags & 0x0800) !== 0 ? 'utf8' : 'latin1';
      const lfhRawName = readExactFd(fd, localHeaderOffset + 30, lfhNameLen).toString(lfhEncoding);
      const lfhNormalized = validateArchiveEntryPathStrict(lfhRawName, isDir ? '5' : '0');
      if (lfhNormalized !== normalized) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `zip_name_mismatch:${rawName}`);
      }
      const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      if (dataOffset + compressedSize > cdOffset) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `truncated_zip_entry_payload:${rawName}`);
      }

      if (!normalized) continue;

      const targetPath = path.join(destDir, ...normalized.split('/'));
      if (isDir) {
        dirCount += 1;
        if (dirCount > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_DIRECTORIES) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'archive_directory_limit_exceeded');
        }
        mkdirSync(targetPath, { recursive: true });
        if (!isWithinRealRoot(realpathSync(targetPath), canonicalDest, process.platform)) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_target_escape:${normalized}`);
        }
        continue;
      }

      fileCount += 1;
      if (fileCount > AGENT_SKILLS_ARCHIVE_LIMITS.MAX_FILES) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `archive_file_limit_exceeded:${fileCount}`);
      }
      const remaining = AGENT_SKILLS_ARCHIVE_LIMITS.MAX_UNCOMPRESSED_BYTES - totalUncompressed;
      if (uncompressedSize > remaining) {
        throw new NativeSkillError(
          AGENT_SKILLS_ERROR.CLI_FAILED,
          `archive_uncompressed_limit_exceeded:${totalUncompressed + uncompressedSize}`,
        );
      }

      const folded = normalized.normalize('NFKC').toLocaleLowerCase('en-US');
      if (seenFoldedPaths.has(folded)) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `duplicate_archive_path:${normalized}`);
      }
      seenFoldedPaths.add(folded);

      const compressed = compressedSize > 0 ? readExactFd(fd, dataOffset, compressedSize) : Buffer.alloc(0);
      let plain: Buffer;
      if (method === 0) {
        plain = compressed;
      } else if (method === 8) {
        try {
          plain = inflateRawSync(compressed, { maxOutputLength: remaining });
        } catch (err) {
          throw new NativeSkillError(
            AGENT_SKILLS_ERROR.CLI_FAILED,
            `archive_uncompressed_limit_exceeded:${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsupported_zip_compression_method:${method}`);
      }
      if (plain.length !== uncompressedSize) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `zip_size_mismatch:${normalized}`);
      }
      if (computeCrc32(plain) !== crc32) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `zip_crc32_mismatch:${normalized}`);
      }
      totalUncompressed += plain.length;

      const parentDir = dirname(targetPath);
      mkdirSync(parentDir, { recursive: true });
      if (!isWithinRealRoot(realpathSync(parentDir), canonicalDest, process.platform)) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_target_escape:${normalized}`);
      }
      const permBits = (extAttr >>> 16) & 0o777;
      const safeMode = (permBits & 0o100) !== 0 ? 0o755 : 0o644;
      writeFileSync(targetPath, plain, { flag: 'wx', ...(process.platform !== 'win32' ? { mode: safeMode } : {}) });
      if (process.platform !== 'win32') chmodSync(targetPath, safeMode);
    }
    if (pos !== cdBuf.length) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'trailing_zip_central_directory_bytes');
    }
  } finally {
    closeSync(fd);
  }
}

async function resolveArchiveRoot(extractDir: string): Promise<{ repoRoot: string; unwrappedDirName?: string }> {
  const entries = await readdir(extractDir, { withFileTypes: true });
  const hasRootSkill = entries.some((e) => e.isFile() && e.name === AGENT_SKILL_FILE_NAME);
  const hasStandardContainer = entries.some((e) => e.isDirectory() && (e.name === 'skills' || e.name === '.agents'));
  const nonDotEntries = entries.filter((e) => !e.name.startsWith('.'));
  if (!hasRootSkill && !hasStandardContainer && nonDotEntries.length === 1 && nonDotEntries[0]!.isDirectory()) {
    return { repoRoot: join(extractDir, nonDotEntries[0]!.name), unwrappedDirName: nonDotEntries[0]!.name };
  }
  return { repoRoot: extractDir };
}

function sanitizeSkillName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[^a-z0-9]+|[^a-z0-9._-]+$/gu, '');
  return isAgentSkillName(normalized) ? normalized : undefined;
}

async function inspectSkillFileFrontmatter(
  skillDir: string,
  realRoot: string,
): Promise<{ validFile: boolean; frontmatterName?: string; rawFrontmatterName?: string }> {
  const skillFile = join(skillDir, AGENT_SKILL_FILE_NAME);
  let fileStat;
  try {
    fileStat = await lstat(skillFile);
  } catch {
    return { validFile: false };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_SKILL_FILE_BYTES) {
    return { validFile: false };
  }
  const realFile = await realpath(skillFile);
  if (!isWithinRealRoot(realFile, realRoot, process.platform)) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_skill_file_escape:${skillDir}`);
  }
  const content = await readFile(realFile, 'utf8');
  if (!content.trim()) return { validFile: false };
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  if (!match) return { validFile: true };
  try {
    const parsed = parseDocument(match[1], { prettyErrors: false }).toJS({ maxAliasCount: 0 }) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { validFile: true };
    const rawVal = (parsed as Record<string, unknown>).name;
    const rawTrimmed = typeof rawVal === 'string' && rawVal.trim() ? rawVal.trim() : undefined;
    const validFm = rawTrimmed && isAgentSkillName(rawTrimmed) ? rawTrimmed : undefined;
    return {
      validFile: true,
      ...(validFm ? { frontmatterName: validFm } : {}),
      ...(rawTrimmed ? { rawFrontmatterName: rawTrimmed } : {}),
    };
  } catch {
    return { validFile: true };
  }
}

async function collectSkillsInContainer(
  containerDir: string,
  repoRoot: string,
  realRepoRoot: string,
  candidates: DiscoveredSkillCandidate[],
  seenRealDirs: Set<string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(containerDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const skillDir = join(containerDir, entry.name);
    const info = await inspectSkillFileFrontmatter(skillDir, realRepoRoot);
    if (!info.validFile) continue;
    if (info.rawFrontmatterName && !info.frontmatterName) continue;
    const resolvedName = info.frontmatterName ?? (isAgentSkillName(entry.name) ? entry.name : sanitizeSkillName(entry.name));
    if (!resolvedName) continue;
    const realDir = await realpath(skillDir);
    if (seenRealDirs.has(realDir)) continue;
    seenRealDirs.add(realDir);
    const relDir = path.relative(repoRoot, skillDir).split(path.sep).join('/');
    candidates.push({
      name: resolvedName,
      ...(info.frontmatterName ? { frontmatterName: info.frontmatterName } : {}),
      dirName: entry.name,
      sourceDir: skillDir,
      skillPath: relDir ? `${relDir}/${AGENT_SKILL_FILE_NAME}` : AGENT_SKILL_FILE_NAME,
    });
  }
}

async function discoverSkillsInExtractedTree(
  repoRoot: string,
  realRepoRoot: string,
  subpath: string | undefined,
  fallbackRootName: string,
): Promise<DiscoveredSkillCandidate[]> {
  const candidates: DiscoveredSkillCandidate[] = [];
  const seenRealDirs = new Set<string>();

  const scanRoot = subpath ? join(repoRoot, ...subpath.split('/')) : repoRoot;
  let realScanRoot: string;
  try {
    const scanStat = await lstat(scanRoot);
    if (scanStat.isSymbolicLink() || !scanStat.isDirectory()) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `missing_skill_subpath:${subpath ?? ''}`);
    }
    realScanRoot = await realpath(scanRoot);
    if (!isWithinRealRoot(realScanRoot, realRepoRoot, process.platform)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_subpath_escape:${subpath ?? ''}`);
    }
  } catch (err) {
    if (err instanceof NativeSkillError) throw err;
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `missing_skill_subpath:${subpath ?? ''}`);
  }

  const rootInfo = await inspectSkillFileFrontmatter(scanRoot, realRepoRoot);
  await collectSkillsInContainer(join(scanRoot, '.agents', 'skills'), repoRoot, realRepoRoot, candidates, seenRealDirs);
  await collectSkillsInContainer(join(scanRoot, 'skills'), repoRoot, realRepoRoot, candidates, seenRealDirs);

  if (rootInfo.validFile && (!rootInfo.rawFrontmatterName || rootInfo.frontmatterName)) {
    const defaultName = subpath ? basename(scanRoot) : fallbackRootName;
    const resolvedName = rootInfo.frontmatterName ?? sanitizeSkillName(defaultName);
    if (resolvedName && !seenRealDirs.has(realScanRoot)) {
      seenRealDirs.add(realScanRoot);
      const relDir = path.relative(repoRoot, scanRoot).split(path.sep).join('/');
      candidates.push({
        name: resolvedName,
        ...(rootInfo.frontmatterName ? { frontmatterName: rootInfo.frontmatterName } : {}),
        dirName: defaultName,
        sourceDir: scanRoot,
        skillPath: relDir ? `${relDir}/${AGENT_SKILL_FILE_NAME}` : AGENT_SKILL_FILE_NAME,
      });
    }
  }

  if (candidates.length === 0) {
    await collectSkillsInContainer(scanRoot, repoRoot, realRepoRoot, candidates, seenRealDirs);
  }
  return candidates;
}

function normalizeLockSkillPath(rawSkillPath: unknown): string | undefined {
  if (typeof rawSkillPath !== 'string' || !rawSkillPath.trim()) return undefined;
  return rawSkillPath.trim().replace(/\\/gu, '/').replace(/^\/+/u, '');
}

function assertUniqueCandidateNames(candidates: readonly DiscoveredSkillCandidate[]): void {
  const byName = new Map<string, DiscoveredSkillCandidate>();
  for (const candidate of candidates) {
    const existing = byName.get(candidate.name);
    if (existing) {
      throw new NativeSkillError(
        AGENT_SKILLS_ERROR.CLI_FAILED,
        `ambiguous_skill_match:${candidate.name}:${existing.skillPath}:${candidate.skillPath}`,
      );
    }
    byName.set(candidate.name, candidate);
  }
}

function selectAddCandidates(
  discovered: readonly DiscoveredSkillCandidate[],
  requestedNames: readonly string[] | undefined,
): DiscoveredSkillCandidate[] {
  if (!requestedNames || requestedNames.length === 0) {
    assertUniqueCandidateNames(discovered);
    return [...discovered];
  }

  const selected: DiscoveredSkillCandidate[] = [];
  const chosenDirs = new Set<string>();
  const chosenTargetNames = new Set<string>();

  for (const reqName of requestedNames) {
    const matches = discovered.filter((entry) => {
      if (entry.name === reqName) return true;
      // dirName alias only matches if frontmatter didn't explicitly declare a different name
      return entry.dirName === reqName && (!entry.frontmatterName || entry.frontmatterName === reqName);
    });
    if (matches.length === 0) {
      const drifted = discovered.find((entry) => entry.dirName === reqName && entry.frontmatterName && entry.frontmatterName !== reqName);
      if (drifted) {
        throw new NativeSkillError(
          AGENT_SKILLS_ERROR.CLI_FAILED,
          `skill_name_drift:${reqName}->${drifted.frontmatterName}`,
        );
      }
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `requested_skills_not_found:${reqName}`);
    }
    if (matches.length > 1) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `ambiguous_skill_match:${reqName}`);
    }
    const chosen = matches[0]!;
    if (chosenDirs.has(chosen.sourceDir) || chosenTargetNames.has(chosen.name)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `duplicate_requested_skill:${reqName}`);
    }
    chosenDirs.add(chosen.sourceDir);
    chosenTargetNames.add(chosen.name);
    selected.push(chosen);
  }
  return selected;
}

function bindUpdateCandidate(
  discovered: readonly DiscoveredSkillCandidate[],
  targetName: string,
  lockEntry: Record<string, unknown>,
): DiscoveredSkillCandidate {
  const lockSkillPath = normalizeLockSkillPath(lockEntry.skillPath);
  if (lockSkillPath) {
    const pathMatches = discovered.filter((entry) => entry.skillPath === lockSkillPath);
    if (pathMatches.length === 1) {
      const matched = pathMatches[0]!;
      if (matched.frontmatterName && matched.frontmatterName !== targetName) {
        throw new NativeSkillError(
          AGENT_SKILLS_ERROR.CLI_FAILED,
          `skill_name_drift:${targetName}->${matched.frontmatterName}`,
        );
      }
      if (!matched.frontmatterName && matched.name !== targetName && matched.dirName !== targetName) {
        throw new NativeSkillError(
          AGENT_SKILLS_ERROR.CLI_FAILED,
          `skill_name_drift:${targetName}->${matched.name}`,
        );
      }
      return { ...matched, name: targetName };
    }
    if (pathMatches.length > 1) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `ambiguous_skill_match:${targetName}`);
    }
  }

  const nameMatches = discovered.filter((entry) => entry.name === targetName);
  if (nameMatches.length === 1) {
    return nameMatches[0]!;
  }
  if (nameMatches.length > 1) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `ambiguous_skill_match:${targetName}`);
  }

  const driftedByDir = discovered.find((entry) => entry.dirName === targetName && entry.frontmatterName && entry.frontmatterName !== targetName);
  if (driftedByDir) {
    throw new NativeSkillError(
      AGENT_SKILLS_ERROR.CLI_FAILED,
      `skill_name_drift:${targetName}->${driftedByDir.frontmatterName}`,
    );
  }
  throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `requested_skills_not_found:${targetName}`);
}

async function copyDirNoSymlinks(srcDir: string, destDir: string, realSrcRoot: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    const st = await lstat(srcPath);
    if (st.isSymbolicLink()) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_symlink_in_skill:${entry.name}`);
    }
    const realSrc = await realpath(srcPath);
    if (!isWithinRealRoot(realSrc, realSrcRoot, process.platform)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_path_escape_in_skill:${entry.name}`);
    }
    if (st.isDirectory()) {
      await copyDirNoSymlinks(srcPath, destPath, realSrcRoot);
    } else if (st.isFile()) {
      await cp(srcPath, destPath, { dereference: false });
    }
  }
}

async function ensureSafeSkillsRootDirs(homeDir: string): Promise<{ resolvedHome: string; realHome: string; agentsDir: string; skillsDir: string; realSkillsDir: string }> {
  const resolvedHome = resolve(homeDir);
  await mkdir(resolvedHome, { recursive: true });
  const realHome = await realpath(resolvedHome);
  const agentsDir = join(resolvedHome, AGENT_SKILLS_DIRECTORY_SEGMENTS[0]);
  const skillsDir = join(resolvedHome, ...AGENT_SKILLS_DIRECTORY_SEGMENTS);

  for (const dir of [agentsDir, skillsDir]) {
    let st;
    try {
      st = await lstat(dir);
    } catch {
      await mkdir(dir, { recursive: true });
      st = await lstat(dir);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_skills_root:${dir}`);
    }
    const realDir = await realpath(dir);
    if (!isWithinRealRoot(realDir, realHome, process.platform)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `unsafe_skills_root_escape:${dir}`);
    }
  }
  return { resolvedHome, realHome, agentsDir, skillsDir, realSkillsDir: await realpath(skillsDir) };
}

/**
 * Strictly read and validate `~/.agents/.skill-lock.json`.
 * Only ENOENT means no lockfile exists yet; any other read/JSON/structure error fails closed
 * so corrupted or unreadable lockfiles are never silently overwritten.
 */
async function readLockFileStrict(
  lockPath: string,
  realHome: string,
  fsOps: NativeFsOps = {},
): Promise<LockFileShape> {
  const lstatFn = fsOps.lstat ?? lstat;
  const readFileFn = fsOps.readFile ?? readFile;

  let st;
  try {
    st = await lstatFn(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { version: AGENT_SKILLS_ARCHIVE_LIMITS.LOCK_VERSION, skills: {}, extra: {} };
    }
    throw new NativeSkillError(
      AGENT_SKILLS_ERROR.CLI_FAILED,
      `lockfile_stat_failed:${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    const realLock = await realpath(lockPath).catch(() => null);
    if (!realLock || !isWithinRealRoot(realLock, realHome, process.platform)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'unsafe_lockfile_symlink');
    }
  } else if (!st.isFile()) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'lockfile_not_regular_file');
  }

  let rawText: string;
  try {
    rawText = await readFileFn(lockPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { version: AGENT_SKILLS_ARCHIVE_LIMITS.LOCK_VERSION, skills: {}, extra: {} };
    }
    throw new NativeSkillError(
      AGENT_SKILLS_ERROR.CLI_FAILED,
      `lockfile_read_failed:${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'lockfile_corrupt_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'lockfile_invalid_root');
  }
  const record = parsed as Record<string, unknown>;
  const version = typeof record.version === 'number' && Number.isFinite(record.version)
    ? record.version
    : AGENT_SKILLS_ARCHIVE_LIMITS.LOCK_VERSION;
  const skills: Record<string, Record<string, unknown>> = {};
  if (record.skills !== undefined) {
    if (!record.skills || typeof record.skills !== 'object' || Array.isArray(record.skills)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, 'lockfile_invalid_skills_map');
    }
    for (const [k, v] of Object.entries(record.skills as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `lockfile_invalid_skill_entry:${k}`);
      }
      skills[k] = { ...(v as Record<string, unknown>) };
    }
  }
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== 'version' && k !== 'skills') extra[k] = v;
  }
  return { version, skills, extra };
}

async function writeLockFileAtomic(
  agentsDir: string,
  lockPath: string,
  lockData: LockFileShape,
  fsOps: NativeFsOps = {},
): Promise<void> {
  const writeFileFn = fsOps.writeFile ?? writeFile;
  const renameFn = fsOps.rename ?? rename;
  const rmFn = fsOps.rm ?? rm;
  const tmpPath = join(agentsDir, `.skill-lock.json.tmp-${randomUUID()}`);
  const payload = {
    version: lockData.version,
    skills: lockData.skills,
    ...lockData.extra,
  };
  try {
    await writeFileFn(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await renameFn(tmpPath, lockPath);
  } catch (err) {
    await rmFn(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function rollbackAppliedOps(
  appliedOps: readonly AppliedTxOp[],
  fsOps: NativeFsOps,
): Promise<{ rollbackError?: string }> {
  const renameFn = fsOps.rename ?? rename;
  const rmFn = fsOps.rm ?? rm;
  const errors: string[] = [];

  for (let i = appliedOps.length - 1; i >= 0; i -= 1) {
    const op = appliedOps[i]!;
    if (op.kind === 'replace') {
      if (op.published) {
        try {
          await rmFn(op.destPath, { recursive: true, force: true });
        } catch (err) {
          errors.push(`remove_published_failed(${op.destPath}): ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }
      if (op.backupPath) {
        try {
          await renameFn(op.backupPath, op.destPath);
        } catch (err) {
          errors.push(`restore_backup_failed(${op.backupPath}->${op.destPath}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else if (op.kind === 'remove' && op.backupPath) {
      try {
        await renameFn(op.backupPath, op.destPath);
      } catch (err) {
        errors.push(`restore_removed_failed(${op.backupPath}->${op.destPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return errors.length > 0 ? { rollbackError: errors.join('; ') } : {};
}

async function withTransactionStagingRoot<T>(
  agentsDir: string,
  prefix: string,
  fsOps: NativeFsOps | undefined,
  fn: (stagingRoot: string) => Promise<T>,
): Promise<T> {
  const mkdirFn = fsOps?.mkdir ?? mkdir;
  const rmFn = fsOps?.rm ?? rm;
  const stagingRoot = join(agentsDir, `${prefix}-${randomUUID()}`);
  let keepStagingForRecovery = false;
  try {
    await mkdirFn(stagingRoot, { recursive: true });
    return await fn(stagingRoot);
  } catch (err) {
    if (err instanceof NativeSkillError && err.backupPreserved) {
      keepStagingForRecovery = true;
    }
    throw err;
  } finally {
    if (!keepStagingForRecovery) {
      await rmFn(stagingRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function commitSkillTransactions(opts: {
  agentsDir: string;
  skillsDir: string;
  lockPath: string;
  initialLockData: LockFileShape;
  stagingRoot: string;
  stagePlans?: readonly PreparedStagePlan[];
  removeTargets?: readonly { name: string; candidatePath: string }[];
  removeLockKeys?: readonly string[];
  fsOps?: NativeFsOps;
}): Promise<void> {
  const fsOps = opts.fsOps ?? {};
  const mkdirFn = fsOps.mkdir ?? mkdir;
  const renameFn = fsOps.rename ?? rename;
  const lstatFn = fsOps.lstat ?? lstat;
  const rmFn = fsOps.rm ?? rm;
  const backupRoot = join(opts.stagingRoot, 'backup');
  const needsBackup = (opts.stagePlans?.length ?? 0) > 0 || (opts.removeTargets?.length ?? 0) > 0;

  const appliedOps: AppliedTxOp[] = [];
  let rollbackPreservedBackup = false;

  try {
    if (needsBackup) {
      await mkdirFn(backupRoot, { recursive: true });
    }

    for (const plan of opts.stagePlans ?? []) {
      const destPath = join(opts.skillsDir, plan.skillName);
      let backupPath: string | undefined;
      try {
        await lstatFn(destPath);
        backupPath = join(backupRoot, plan.skillName);
        await renameFn(destPath, backupPath);
        // Record moved backup IMMEDIATELY so a failure on the second rename restores it cleanly.
        appliedOps.push({ kind: 'replace', destPath, backupPath, published: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw err;
        appliedOps.push({ kind: 'replace', destPath, published: false });
      }
      await renameFn(plan.stagedPath, destPath);
      appliedOps[appliedOps.length - 1]!.published = true;
    }

    for (const rem of opts.removeTargets ?? []) {
      const backupPath = join(backupRoot, rem.name);
      await renameFn(rem.candidatePath, backupPath);
      appliedOps.push({ kind: 'remove', destPath: rem.candidatePath, backupPath, published: true });
    }

    const nextLock: LockFileShape = {
      version: opts.initialLockData.version,
      skills: { ...opts.initialLockData.skills },
      extra: { ...opts.initialLockData.extra },
    };
    const nowIso = new Date().toISOString();
    for (const plan of opts.stagePlans ?? []) {
      const existing = nextLock.skills[plan.skillName] ?? {};
      const existingInstalledAt = typeof existing.installedAt === 'string' && existing.installedAt
        ? existing.installedAt
        : nowIso;
      nextLock.skills[plan.skillName] = {
        ...existing,
        source: plan.lockSource,
        sourceType: plan.lockSourceType,
        sourceUrl: plan.lockSourceUrl,
        skillPath: plan.skillPath,
        installedAt: existingInstalledAt,
        updatedAt: nowIso,
      };
    }
    for (const rem of opts.removeTargets ?? []) {
      delete nextLock.skills[rem.name];
    }
    for (const lockKey of opts.removeLockKeys ?? []) {
      delete nextLock.skills[lockKey];
    }

    await writeLockFileAtomic(opts.agentsDir, opts.lockPath, nextLock, fsOps);
  } catch (err) {
    const rb = await rollbackAppliedOps(appliedOps, fsOps);
    if (rb.rollbackError) {
      rollbackPreservedBackup = true;
      const entries = await readdir(opts.stagingRoot).catch(() => [] as string[]);
      for (const entry of entries) {
        if (entry !== 'backup') {
          await rmFn(join(opts.stagingRoot, entry), { recursive: true, force: true }).catch(() => {});
        }
      }
      const baseMsg = err instanceof Error ? err.message : String(err);
      throw new NativeSkillError(
        AGENT_SKILLS_ERROR.CLI_FAILED,
        `${baseMsg}; rollback failed (${rb.rollbackError}); backup preserved at ${backupRoot}`,
        false,
        true,
      );
    }
    throw err;
  } finally {
    if (!rollbackPreservedBackup) {
      await rmFn(opts.stagingRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function createAttemptStallController(
  outerSignal: AbortSignal | undefined,
  stallTimeoutMs: number,
): {
  signal: AbortSignal;
  resetIdleTimer: () => void;
  didStallTimeout: () => boolean;
  cleanup: () => void;
} {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;
  const onOuterAbort = () => {
    if (timer) clearTimeout(timer);
    ctrl.abort(outerSignal?.reason);
  };
  const resetIdleTimer = () => {
    if (timer) clearTimeout(timer);
    if (ctrl.signal.aborted) return;
    timer = setTimeout(() => {
      stalled = true;
      ctrl.abort(new NativeSkillError(AGENT_SKILLS_ERROR.TIMEOUT, 'archive_download_stall_timeout'));
    }, Math.max(1, stallTimeoutMs));
    timer.unref?.();
  };
  if (outerSignal?.aborted) {
    ctrl.abort(outerSignal.reason);
  } else {
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
    resetIdleTimer();
  }
  return {
    signal: ctrl.signal,
    resetIdleTimer,
    didStallTimeout: () => stalled,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onOuterAbort);
    },
  };
}

async function downloadAndStageArchive(
  parsed: Extract<ParsedNativeSkillSource, { kind: 'github' | 'archive' }>,
  stagingDir: string,
  opts: {
    env: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    httpsRequestImpl?: HttpsRequestFn;
    proxyTransportHooks?: ProxyTransportHooks;
    lookupHost?: HostLookupFn;
    signal?: AbortSignal;
    stallTimeoutMs?: number;
    onProgress?: (progress: AgentSkillsNativeProgress) => void;
  },
): Promise<{ extractDir: string; resolvedArchiveUrl: string }> {
  const lookupHost = resolveEffectiveLookupHost(opts);
  const httpsRequestImpl = opts.httpsRequestImpl ?? https.request;
  const stallTimeoutMs = opts.stallTimeoutMs ?? AGENT_SKILLS_LIMITS.DOWNLOAD_STALL_TIMEOUT_MS;

  const candidateUrls = parsed.kind === 'github'
    ? buildGitHubArchiveCandidates(parsed, opts.env)
    : [parsed.archiveUrl];

  let lastError: unknown;
  let downloaded: { buf: Buffer; finalUrl: string } | null = null;
  const timedOutHosts = new Set<string>();
  for (const candidateUrl of candidateUrls) {
    throwIfAborted(opts.signal);
    const candidateHost = new URL(candidateUrl).hostname;
    if (timedOutHosts.has(candidateHost)) continue;

    opts.onProgress?.({ phase: AGENT_SKILL_OP_PHASE.DOWNLOADING });
    const attempt = createAttemptStallController(opts.signal, stallTimeoutMs);
    try {
      const { response, finalUrl } = await fetchWithSafeRedirects(candidateUrl, {
        env: opts.env,
        fetchImpl: opts.fetchImpl,
        httpsRequestImpl,
        proxyTransportHooks: opts.proxyTransportHooks,
        lookupHost,
        signal: attempt.signal,
      });
      attempt.resetIdleTimer();
      if (!response.ok || response.status === 204 || response.status === 205) {
        await response.body?.cancel?.().catch(() => {});
        lastError = new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `archive_http_${response.status}:${candidateUrl}`);
        continue;
      }
      const buf = await readBoundedResponseBuffer(response, AGENT_SKILLS_ARCHIVE_LIMITS.MAX_DOWNLOAD_BYTES, {
        signal: attempt.signal,
        onProgress: (downloadedBytes, totalBytes) => {
          attempt.resetIdleTimer();
          const progressPct = totalBytes && totalBytes > 0
            ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
            : undefined;
          opts.onProgress?.({
            phase: AGENT_SKILL_OP_PHASE.DOWNLOADING,
            downloadedBytes,
            ...(totalBytes ? { totalBytes } : {}),
            ...(progressPct !== undefined ? { progressPct } : {}),
          });
        },
      });
      downloaded = { buf, finalUrl };
      break;
    } catch (err) {
      if (err instanceof NativeSkillError && err.securityBlocked) throw err;
      throwIfAborted(opts.signal);
      if (attempt.didStallTimeout() || (err instanceof NativeSkillError && err.errorCode === AGENT_SKILLS_ERROR.TIMEOUT)) {
        timedOutHosts.add(candidateHost);
        lastError = err instanceof NativeSkillError && err.errorCode === AGENT_SKILLS_ERROR.TIMEOUT
          ? err
          : new NativeSkillError(AGENT_SKILLS_ERROR.TIMEOUT, 'archive_download_stalled');
      } else {
        lastError = err;
      }
    } finally {
      attempt.cleanup();
    }
  }

  if (!downloaded) {
    if (lastError instanceof NativeSkillError) throw lastError;
    throw new NativeSkillError(
      AGENT_SKILLS_ERROR.CLI_FAILED,
      lastError instanceof Error ? lastError.message : 'archive_download_failed',
    );
  }

  throwIfAborted(opts.signal);
  opts.onProgress?.({
    phase: AGENT_SKILL_OP_PHASE.EXTRACTING,
    downloadedBytes: downloaded.buf.length,
    totalBytes: downloaded.buf.length,
    progressPct: 100,
  });

  const format = detectArchiveFormat(
    downloaded.buf,
    downloaded.finalUrl,
    parsed.kind === 'archive' ? parsed.format : undefined,
  );
  const archiveFile = join(stagingDir, format === 'zip' ? 'archive.zip' : 'archive.tar.gz');
  const extractDir = join(stagingDir, 'extracted');
  await writeFile(archiveFile, downloaded.buf);
  if (format === 'zip') {
    extractZipArchiveSafe(archiveFile, extractDir);
  } else {
    await extractTarGzArchiveSafe(archiveFile, extractDir);
  }
  return { extractDir, resolvedArchiveUrl: downloaded.finalUrl };
}

function archiveFallbackSkillName(parsed: Extract<ParsedNativeSkillSource, { kind: 'github' | 'archive' }>): string {
  if (parsed.kind === 'github') return parsed.repo;
  const base = basename(new URL(parsed.archiveUrl).pathname).replace(/\.(tar\.gz|tgz|zip)$/iu, '');
  return base || 'skill';
}

async function prepareSourceStagePlans(input: {
  parsed: Extract<ParsedNativeSkillSource, { kind: 'github' | 'archive' }>;
  requestedNames?: readonly string[];
  updateTargets?: ReadonlyArray<{ targetName: string; lockEntry: Record<string, unknown> }>;
  stagingGroupDir: string;
  lockSourceOverride?: string;
  lockSourceUrlOverride?: string;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  httpsRequestImpl?: HttpsRequestFn;
  proxyTransportHooks?: ProxyTransportHooks;
  lookupHost?: HostLookupFn;
  signal?: AbortSignal;
  stallTimeoutMs?: number;
  onProgress?: (progress: AgentSkillsNativeProgress) => void;
  fsOps?: NativeFsOps;
}): Promise<PreparedStagePlan[]> {
  const mkdirFn = input.fsOps?.mkdir ?? mkdir;
  await mkdirFn(input.stagingGroupDir, { recursive: true });
  const { extractDir } = await downloadAndStageArchive(input.parsed, input.stagingGroupDir, {
    env: input.env,
    fetchImpl: input.fetchImpl,
    httpsRequestImpl: input.httpsRequestImpl,
    proxyTransportHooks: input.proxyTransportHooks,
    lookupHost: input.lookupHost,
    signal: input.signal,
    stallTimeoutMs: input.stallTimeoutMs,
    onProgress: input.onProgress,
  });
  const { repoRoot, unwrappedDirName } = await resolveArchiveRoot(extractDir);
  const realRepoRoot = await realpath(repoRoot);
  const fallbackRootName = input.parsed.kind === 'archive' && unwrappedDirName && isAgentSkillName(unwrappedDirName)
    ? unwrappedDirName
    : archiveFallbackSkillName(input.parsed);

  const discovered = await discoverSkillsInExtractedTree(
    repoRoot,
    realRepoRoot,
    input.parsed.kind === 'github' ? input.parsed.subpath : undefined,
    fallbackRootName,
  );
  if (discovered.length === 0) {
    throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `no_skills_found_in_source:${input.parsed.source}`);
  }

  let selected: DiscoveredSkillCandidate[];
  if (input.updateTargets && input.updateTargets.length > 0) {
    selected = input.updateTargets.map((target) => bindUpdateCandidate(discovered, target.targetName, target.lockEntry));
  } else {
    selected = selectAddCandidates(discovered, input.requestedNames);
  }

  const plans: PreparedStagePlan[] = [];
  for (const skill of selected) {
    if (!isAgentSkillName(skill.name)) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `invalid_discovered_skill_name:${skill.name}`);
    }
    const stagedPath = join(input.stagingGroupDir, 'staged', skill.name);
    await copyDirNoSymlinks(skill.sourceDir, stagedPath, realRepoRoot);
    plans.push({
      skillName: skill.name,
      stagedPath,
      lockSource: input.lockSourceOverride ?? input.parsed.source,
      lockSourceType: input.parsed.kind === 'github' ? 'github' : 'https',
      lockSourceUrl: input.lockSourceUrlOverride ?? input.parsed.canonicalSourceUrl,
      skillPath: skill.skillPath,
    });
  }
  return plans;
}

async function runNativeRemove(
  names: readonly string[],
  homeDir: string,
  opts: {
    fsOps?: NativeFsOps;
    signal?: AbortSignal;
    onProgress?: (progress: AgentSkillsNativeProgress) => void;
    runWithCommitLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    onBeforeCommit?: () => boolean;
    onAfterCommit?: () => void;
  } = {},
): Promise<AgentSkillsNativeResult> {
  const fsOps = opts.fsOps ?? {};
  if (names.length === 0 || !names.every(isAgentSkillName)) {
    return { ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, output: 'Invalid skill names for remove.' };
  }
  const withCommitLock = opts.runWithCommitLock ?? (async <T>(fn: () => Promise<T>) => await fn());
  return await withCommitLock(async () => {
    throwIfAborted(opts.signal);
    opts.onProgress?.({ phase: AGENT_SKILL_OP_PHASE.INSTALLING });
    const { realHome, agentsDir, skillsDir, realSkillsDir } = await ensureSafeSkillsRootDirs(homeDir);
    const lockPath = join(homeDir, ...AGENT_SKILLS_LOCK_FILE_SEGMENTS);
    const lockData = await readLockFileStrict(lockPath, realHome, fsOps);
    const lstatFn = fsOps.lstat ?? lstat;

    const removeTargets: Array<{ name: string; candidatePath: string }> = [];
    const seenTargets = new Set<string>();
    for (const name of names) {
      if (seenTargets.has(name)) continue;
      seenTargets.add(name);
      if (name.includes('/') || name.includes('\\') || name.includes('..') || !isAgentSkillName(name)) {
        return { ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, output: `Unsafe skill name: ${name}` };
      }
      const candidate = join(skillsDir, name);
      if (dirname(resolve(candidate)) !== resolve(skillsDir) || basename(resolve(candidate)) !== name) {
        return { ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, output: `Path outside skills directory: ${name}` };
      }
      let st;
      try {
        st = await lstatFn(candidate);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
        throw err;
      }
      if (st.isSymbolicLink()) {
        const realTarget = await realpath(candidate).catch(() => null);
        if (realTarget && !isWithinRealRoot(realTarget, realHome, process.platform)) {
          return { ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, output: `Refusing to remove symlink escaping home: ${name}` };
        }
        removeTargets.push({ name, candidatePath: candidate });
        continue;
      }
      const realTarget = await realpath(candidate);
      if (!isWithinRealRoot(realTarget, realSkillsDir, process.platform) || dirname(realTarget) !== realSkillsDir) {
        return { ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, output: `Refusing to remove target outside skills root: ${name}` };
      }
      removeTargets.push({ name, candidatePath: candidate });
    }

    const uniqueNames = [...seenTargets];
    const removeLockKeys = uniqueNames.filter((n) => Object.prototype.hasOwnProperty.call(lockData.skills, n));
    if (removeTargets.length === 0 && removeLockKeys.length === 0) {
      return { ok: true, output: 'No matching installed skills found.' };
    }

    throwIfAborted(opts.signal);
    if (opts.onBeforeCommit && !opts.onBeforeCommit()) {
      throw new NativeSkillError(AGENT_SKILLS_ERROR.CANCELLED, 'Skills operation cancelled.');
    }

    try {
      await withTransactionStagingRoot(agentsDir, '.tmp-remove', fsOps, async (stagingRoot) => {
        await commitSkillTransactions({
          agentsDir,
          skillsDir,
          lockPath,
          initialLockData: lockData,
          stagingRoot,
          removeTargets,
          removeLockKeys,
          fsOps,
        });
      });
    } finally {
      opts.onAfterCommit?.();
    }

    const removedNames = [...new Set([...removeTargets.map((t) => t.name), ...removeLockKeys])];
    return {
      ok: true,
      output: removedNames.length > 0 ? `Removed ${removedNames.join(', ')}` : 'No matching installed skills found.',
    };
  });
}

function buildUpdateSourceFromLock(entry: Record<string, unknown>): {
  source: string;
  sourceUrl?: string;
  parsed: ParsedNativeSkillSource;
} | null {
  const rawSource = typeof entry.source === 'string' ? entry.source.trim() : '';
  const rawSourceUrl = typeof entry.sourceUrl === 'string' ? entry.sourceUrl.trim() : '';
  const rawSkillPath = normalizeLockSkillPath(entry.skillPath) ?? '';

  const candidate = rawSource || rawSourceUrl;
  if (!candidate) return null;
  let parsed = parseNativeAgentSkillSource(candidate);
  if (parsed.kind === 'unsupported' && rawSourceUrl && rawSourceUrl !== candidate) {
    parsed = parseNativeAgentSkillSource(rawSourceUrl);
  }
  if (parsed.kind === 'github' && !parsed.subpath && rawSkillPath) {
    const stripped = rawSkillPath.endsWith(`/${AGENT_SKILL_FILE_NAME}`)
      ? rawSkillPath.slice(0, -(AGENT_SKILL_FILE_NAME.length + 1))
      : rawSkillPath === AGENT_SKILL_FILE_NAME
        ? ''
        : rawSkillPath;
    if (stripped) {
      try {
        parsed = {
          ...parsed,
          subpath: validateSafeRelativeSubpath(stripped.split('/').filter(Boolean)),
        };
      } catch {
        return { source: candidate, ...(rawSourceUrl ? { sourceUrl: rawSourceUrl } : {}), parsed: { kind: 'unsupported' } };
      }
    }
  }
  return { source: rawSource || candidate, ...(rawSourceUrl ? { sourceUrl: rawSourceUrl } : {}), parsed };
}

function lockTargetMatchesSnapshot(
  originalEntry: Record<string, unknown>,
  latestEntry: Record<string, unknown> | undefined,
): boolean {
  if (!latestEntry) return false;
  const norm = (val: unknown): string => (typeof val === 'string' ? val.trim() : '');
  return (
    norm(originalEntry.source) === norm(latestEntry.source)
    && norm(originalEntry.sourceType) === norm(latestEntry.sourceType)
    && norm(originalEntry.sourceUrl) === norm(latestEntry.sourceUrl)
    && (normalizeLockSkillPath(originalEntry.skillPath) ?? '') === (normalizeLockSkillPath(latestEntry.skillPath) ?? '')
    && norm(originalEntry.installedAt) === norm(latestEntry.installedAt)
    && norm(originalEntry.updatedAt) === norm(latestEntry.updatedAt)
    && norm(originalEntry.skillFolderHash) === norm(latestEntry.skillFolderHash)
  );
}

function targetStatMatchesSnapshot(
  initialStat: { ino?: number; ctimeMs?: number } | undefined,
  latestStat: { ino?: number; ctimeMs?: number },
): boolean {
  if (!initialStat) return true;
  if (typeof initialStat.ino === 'number' && typeof latestStat.ino === 'number' && initialStat.ino > 0 && latestStat.ino > 0) {
    if (initialStat.ino !== latestStat.ino) return false;
  }
  if (typeof initialStat.ctimeMs === 'number' && typeof latestStat.ctimeMs === 'number') {
    if (initialStat.ctimeMs !== latestStat.ctimeMs) return false;
  }
  return true;
}

async function runNativeUpdate(
  names: readonly string[] | undefined,
  opts: {
    homeDir: string;
    env: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    httpsRequestImpl?: HttpsRequestFn;
    proxyTransportHooks?: ProxyTransportHooks;
    lookupHost?: HostLookupFn;
    signal?: AbortSignal;
    stallTimeoutMs?: number;
    onProgress?: (progress: AgentSkillsNativeProgress) => void;
    runWithCommitLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    onBeforeCommit?: () => boolean;
    onAfterCommit?: () => void;
    fsOps?: NativeFsOps;
  },
): Promise<AgentSkillsNativeResult> {
  const { realHome, agentsDir, skillsDir } = await ensureSafeSkillsRootDirs(opts.homeDir);
  const lockPath = join(opts.homeDir, ...AGENT_SKILLS_LOCK_FILE_SEGMENTS);
  const withCommitLock = opts.runWithCommitLock ?? (async <T>(fn: () => Promise<T>) => await fn());
  const lockData = await withCommitLock(async () => await readLockFileStrict(lockPath, realHome, opts.fsOps));

  let targets: string[];
  if (names && names.length > 0) {
    targets = [...new Set(names)];
  } else {
    targets = [];
    for (const name of Object.keys(lockData.skills)) {
      if (!isAgentSkillName(name)) continue;
      try {
        if ((await stat(join(skillsDir, name, AGENT_SKILL_FILE_NAME))).isFile()) {
          targets.push(name);
        }
      } catch {
        // Not installed on disk; skip stale lock entry when updating all.
      }
    }
  }

  if (targets.length === 0) {
    return { ok: true, output: 'No managed skills to update.' };
  }

  const groups = new Map<string, {
    parsed: Extract<ParsedNativeSkillSource, { kind: 'github' | 'archive' }>;
    lockSource: string;
    lockSourceUrl?: string;
    updateTargets: Array<{ targetName: string; lockEntry: Record<string, unknown> }>;
  }>();
  const fallbackNames: string[] = [];
  const initialTargetSnapshots = new Map<string, { lockEntry: Record<string, unknown>; stat?: { ino?: number; ctimeMs?: number } }>();
  const lstatFn = opts.fsOps?.lstat ?? lstat;

  for (const name of targets) {
    const entry = lockData.skills[name];
    if (!entry) {
      if (names && names.length > 0) {
        return {
          ok: false,
          error: AGENT_SKILLS_ERROR.CLI_FAILED,
          output: `Skill "${name}" has no source entry in .skill-lock.json.`,
        };
      }
      continue;
    }
    const spec = buildUpdateSourceFromLock(entry);
    if (!spec) {
      if (names && names.length > 0) {
        return {
          ok: false,
          error: AGENT_SKILLS_ERROR.CLI_FAILED,
          output: `Skill "${name}" has no valid source in .skill-lock.json.`,
        };
      }
      continue;
    }
    if (spec.parsed.kind === 'ssrf_blocked') {
      return {
        ok: false,
        error: AGENT_SKILLS_ERROR.INVALID_REQUEST,
        output: `Blocked unsafe update source for ${name}: ${spec.parsed.reason}`,
      };
    }
    if (spec.parsed.kind === 'unsupported') {
      await assertSourceUrlSafeForCliFallback(spec.sourceUrl ?? spec.source, resolveEffectiveLookupHost(opts));
      fallbackNames.push(name);
      continue;
    }
    const key = spec.parsed.kind === 'github'
      ? `github:${spec.parsed.owner}/${spec.parsed.repo}@${spec.parsed.ref ?? ''}#${spec.parsed.subpath ?? ''}`
      : `archive:${spec.parsed.archiveUrl}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        parsed: spec.parsed,
        lockSource: spec.source,
        ...(spec.sourceUrl ? { lockSourceUrl: spec.sourceUrl } : {}),
        updateTargets: [],
      };
      groups.set(key, group);
    }
    group.updateTargets.push({ targetName: name, lockEntry: entry });
    const initialStat = await lstatFn(join(skillsDir, name))
      .then((st) => ({ ino: st.ino, ctimeMs: st.ctimeMs }))
      .catch(() => undefined);
    initialTargetSnapshots.set(name, { lockEntry: entry, ...(initialStat ? { stat: initialStat } : {}) });
  }

  if (groups.size === 0 && fallbackNames.length > 0) {
    return { ok: false, output: '', fallbackToCli: true, fallbackNames };
  }

  // Stage ALL native groups BEFORE committing ANY directory swap or lockfile update.
  const updated = await withTransactionStagingRoot(agentsDir, '.tmp-install', opts.fsOps, async (stagingRoot) => {
    const allPlans: PreparedStagePlan[] = [];
    let groupIdx = 0;
    for (const group of groups.values()) {
      groupIdx += 1;
      const groupPlans = await prepareSourceStagePlans({
        parsed: group.parsed,
        updateTargets: group.updateTargets,
        stagingGroupDir: join(stagingRoot, `group-${groupIdx}`),
        lockSourceOverride: group.lockSource,
        lockSourceUrlOverride: group.lockSourceUrl,
        env: opts.env,
        fetchImpl: opts.fetchImpl,
        httpsRequestImpl: opts.httpsRequestImpl,
        proxyTransportHooks: opts.proxyTransportHooks,
        lookupHost: opts.lookupHost,
        signal: opts.signal,
        stallTimeoutMs: opts.stallTimeoutMs,
        onProgress: opts.onProgress,
        fsOps: opts.fsOps,
      });
      for (const plan of groupPlans) {
        if (allPlans.some((existing) => existing.skillName === plan.skillName)) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `ambiguous_skill_match:${plan.skillName}`);
        }
        allPlans.push(plan);
      }
    }

    await withCommitLock(async () => {
      throwIfAborted(opts.signal);
      opts.onProgress?.({ phase: AGENT_SKILL_OP_PHASE.INSTALLING });
      const latestLockData = await readLockFileStrict(lockPath, realHome, opts.fsOps);
      for (const plan of allPlans) {
        const snapshot = initialTargetSnapshots.get(plan.skillName);
        const latestEntry = latestLockData.skills[plan.skillName];
        if (!snapshot || !lockTargetMatchesSnapshot(snapshot.lockEntry, latestEntry)) {
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `skill_update_conflict:${plan.skillName}`);
        }
        try {
          const latestStat = await lstatFn(join(skillsDir, plan.skillName));
          if (!targetStatMatchesSnapshot(snapshot.stat, latestStat)) {
            throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `skill_update_conflict:${plan.skillName}`);
          }
        } catch (err) {
          if (err instanceof NativeSkillError) throw err;
          throw new NativeSkillError(AGENT_SKILLS_ERROR.CLI_FAILED, `skill_update_conflict:${plan.skillName}`);
        }
      }
      throwIfAborted(opts.signal);
      if (opts.onBeforeCommit && !opts.onBeforeCommit()) {
        throw new NativeSkillError(AGENT_SKILLS_ERROR.CANCELLED, 'Skills operation cancelled.');
      }
      try {
        await commitSkillTransactions({
          agentsDir,
          skillsDir,
          lockPath,
          initialLockData: latestLockData,
          stagingRoot,
          stagePlans: allPlans,
          fsOps: opts.fsOps,
        });
      } finally {
        opts.onAfterCommit?.();
      }
    });

    return allPlans.map((p) => p.skillName);
  });

  return {
    ok: true,
    output: updated.length > 0 ? `Updated ${updated.join(', ')}` : 'No managed skills updated.',
    ...(fallbackNames.length > 0 ? { fallbackToCli: true, fallbackNames } : {}),
  };
}

/**
 * Pure Node.js Agent Skills installer/updater/remover (no npx/npm/git required).
 * Returns `fallbackToCli: true` only when a source format genuinely requires the upstream CLI
 * and passes remote HTTPS + DNS safety admission.
 */
export async function runAgentSkillsNative(
  request: Omit<AgentSkillsRunRequest, 'type' | 'requestId'>,
  options: AgentSkillsNativeOptions = {},
): Promise<AgentSkillsNativeResult> {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? AGENT_SKILLS_LIMITS.RUN_TIMEOUT_MS;
  if (options.signal?.aborted) {
    const cancelled = options.signal.reason === AGENT_SKILLS_ERROR.CANCELLED
      || (options.signal.reason instanceof NativeSkillError && options.signal.reason.errorCode === AGENT_SKILLS_ERROR.CANCELLED);
    return {
      ok: false,
      error: cancelled ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT,
      output: cancelled ? 'Skills operation cancelled.' : 'Skills operation timeout budget exhausted.',
    };
  }
  if (timeoutMs <= 0) {
    return { ok: false, error: AGENT_SKILLS_ERROR.TIMEOUT, output: 'Skills operation timeout budget exhausted.' };
  }
  const abortController = new AbortController();
  const onExternalAbort = () => {
    const cancelled = options.signal?.reason === AGENT_SKILLS_ERROR.CANCELLED
      || (options.signal?.reason instanceof NativeSkillError && options.signal.reason.errorCode === AGENT_SKILLS_ERROR.CANCELLED);
    abortController.abort(
      cancelled
        ? new NativeSkillError(AGENT_SKILLS_ERROR.CANCELLED, 'Skills operation cancelled.')
        : new NativeSkillError(AGENT_SKILLS_ERROR.TIMEOUT, 'archive_download_timeout'),
    );
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timeoutTimer = setTimeout(() => {
    abortController.abort(new NativeSkillError(AGENT_SKILLS_ERROR.TIMEOUT, 'archive_download_timeout'));
  }, timeoutMs);
  timeoutTimer.unref?.();
  const signal = abortController.signal;
  const withCommitLock = options.runWithCommitLock ?? (async <T>(fn: () => Promise<T>) => await fn());

  try {
    if (request.action === AGENT_SKILLS_ACTION.REMOVE) {
      return await runNativeRemove(request.names ?? [], homeDir, {
        fsOps: options.fsOps,
        signal,
        onProgress: options.onProgress,
        runWithCommitLock: withCommitLock,
        onBeforeCommit: options.onBeforeCommit,
        onAfterCommit: options.onAfterCommit,
      });
    }

    if (request.action === AGENT_SKILLS_ACTION.UPDATE) {
      return await runNativeUpdate(request.names, {
        homeDir,
        env,
        fetchImpl: options.fetchImpl,
        httpsRequestImpl: options.httpsRequestImpl,
        proxyTransportHooks: options.proxyTransportHooks,
        lookupHost: options.lookupHost,
        signal,
        stallTimeoutMs: options.stallTimeoutMs,
        onProgress: options.onProgress,
        runWithCommitLock: withCommitLock,
        onBeforeCommit: options.onBeforeCommit,
        onAfterCommit: options.onAfterCommit,
        fsOps: options.fsOps,
      });
    }

    if (request.action === AGENT_SKILLS_ACTION.ADD) {
      const source = request.source?.trim() ?? '';
      const parsed = parseNativeAgentSkillSource(source);
      if (parsed.kind === 'ssrf_blocked') {
        return {
          ok: false,
          error: AGENT_SKILLS_ERROR.INVALID_REQUEST,
          output: `Blocked unsafe skill source (${parsed.reason}).`,
        };
      }
      if (parsed.kind === 'unsupported') {
        await assertSourceUrlSafeForCliFallback(source, resolveEffectiveLookupHost(options));
        return { ok: false, output: '', fallbackToCli: true };
      }

      const { realHome, agentsDir, skillsDir } = await ensureSafeSkillsRootDirs(homeDir);
      const lockPath = join(homeDir, ...AGENT_SKILLS_LOCK_FILE_SEGMENTS);
      // Validate existing lockfile early before downloading, then re-read the
      // latest lockfile inside the commit mutex so concurrent adds merge cleanly.
      await withCommitLock(async () => {
        await readLockFileStrict(lockPath, realHome, options.fsOps);
      });

      const plans = await withTransactionStagingRoot(agentsDir, '.tmp-install', options.fsOps, async (stagingRoot) => {
        const prepared = await prepareSourceStagePlans({
          parsed,
          requestedNames: request.names,
          stagingGroupDir: join(stagingRoot, 'group-1'),
          env,
          fetchImpl: options.fetchImpl,
          httpsRequestImpl: options.httpsRequestImpl,
          proxyTransportHooks: options.proxyTransportHooks,
          lookupHost: options.lookupHost,
          signal,
          stallTimeoutMs: options.stallTimeoutMs,
          onProgress: options.onProgress,
          fsOps: options.fsOps,
        });
        await withCommitLock(async () => {
          throwIfAborted(signal);
          options.onProgress?.({ phase: AGENT_SKILL_OP_PHASE.INSTALLING });
          const latestLockData = await readLockFileStrict(lockPath, realHome, options.fsOps);
          throwIfAborted(signal);
          if (options.onBeforeCommit && !options.onBeforeCommit()) {
            throw new NativeSkillError(AGENT_SKILLS_ERROR.CANCELLED, 'Skills operation cancelled.');
          }
          try {
            await commitSkillTransactions({
              agentsDir,
              skillsDir,
              lockPath,
              initialLockData: latestLockData,
              stagingRoot,
              stagePlans: prepared,
              fsOps: options.fsOps,
            });
          } finally {
            options.onAfterCommit?.();
          }
        });
        return prepared;
      });
      return {
        ok: true,
        output: `Installed ${plans.map((p) => p.skillName).join(', ')}`,
      };
    }

    return { ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, output: 'Unsupported skills action.' };
  } catch (err) {
    if (err instanceof NativeSkillError) {
      return {
        ok: false,
        error: err.errorCode,
        output: err.message,
      };
    }
    return {
      ok: false,
      error: AGENT_SKILLS_ERROR.CLI_FAILED,
      output: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
