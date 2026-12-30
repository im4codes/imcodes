import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { OPENCODE_SDK_AGENT_TYPE } from '../../shared/agent-types.js';
import type { SharedContextRuntimeBackend } from '../../shared/context-types.js';
import type { SharedContextUsageContext } from '../../shared/shared-context-runtime-config.js';
import { listConnectedProviderIds } from '../agent/provider-registry.js';
import {
  evaluateOpenCodeTransportPolicy,
  isEmbeddedOpenCodeRuntimeSupported,
  resolveOpenCodeCliAsyncForSdk,
  type OpenCodeTransportPolicyDecision,
} from '../agent/providers/opencode-cli.js';

export const DEFAULT_COMPRESSION_FALLBACK_TTL_MS = 60_000;

export interface DetectCompressionFallbackOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  ttlMs?: number;
  now?: () => number;
  listConnectedProviders?: () => string[];
  evaluatePolicy?: (options?: { env?: NodeJS.ProcessEnv }) => OpenCodeTransportPolicyDecision;
  isEmbeddedSupported?: () => boolean;
  isExecutableFile?: (filePath: string) => Promise<boolean>;
  resolveCliAsync?: (options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    isExecutableFile: (filePath: string) => Promise<boolean>;
  }) => Promise<string | null>;
}

interface CacheEntry {
  expiresAt: number;
  backends: SharedContextRuntimeBackend[];
}

let cachedFallback: CacheEntry | null = null;
let inFlightDetection: Promise<SharedContextRuntimeBackend[]> | null = null;
let cacheEpoch = 0;

export function __resetCompressionFallbackCacheForTests(): void {
  cachedFallback = null;
  inFlightDetection = null;
  cacheEpoch += 1;
}

async function defaultIsExecutableFile(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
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

async function runFallbackDetection(
  options: DetectCompressionFallbackOptions,
): Promise<SharedContextRuntimeBackend[]> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const evaluatePolicy = options.evaluatePolicy ?? evaluateOpenCodeTransportPolicy;
  const isEmbeddedSupported = options.isEmbeddedSupported ?? isEmbeddedOpenCodeRuntimeSupported;
  const isExecutableFile = options.isExecutableFile
    ?? ((filePath: string) => defaultIsExecutableFile(filePath, platform));
  const resolveCliAsync = options.resolveCliAsync ?? resolveOpenCodeCliAsyncForSdk;

  const policy = evaluatePolicy({ env });
  if (policy.kind === 'invalid_config') {
    return [];
  }
  if (policy.kind === 'embedded') {
    return isEmbeddedSupported() ? [OPENCODE_SDK_AGENT_TYPE] : [];
  }
  const resolvedCli = await resolveCliAsync({ env, platform, isExecutableFile }).catch(() => null);
  if (resolvedCli) {
    return [OPENCODE_SDK_AGENT_TYPE];
  }
  if (!policy.cliForced && isEmbeddedSupported()) {
    return [OPENCODE_SDK_AGENT_TYPE];
  }
  return [];
}

/**
 * Detect locally installed/bundled last-resort compression fallback backends
 * (currently `opencode-sdk`) without main-thread sync subprocesses.
 * Uses a bounded TTL cache and single-flight deduplication for default daemon calls.
 */
export async function detectInstalledCompressionFallbackBackends(
  options?: DetectCompressionFallbackOptions,
): Promise<SharedContextRuntimeBackend[]> {
  const listConnected = options?.listConnectedProviders ?? listConnectedProviderIds;
  if (listConnected().includes(OPENCODE_SDK_AGENT_TYPE)) {
    return [OPENCODE_SDK_AGENT_TYPE];
  }

  const hasCustomOverrides = Boolean(
    options
    && (
      options.env !== undefined
      || options.platform !== undefined
      || options.listConnectedProviders !== undefined
      || options.evaluatePolicy !== undefined
      || options.isEmbeddedSupported !== undefined
      || options.isExecutableFile !== undefined
      || options.resolveCliAsync !== undefined
      || options.ttlMs !== undefined
      || options.now !== undefined
    ),
  );
  if (hasCustomOverrides) {
    return runFallbackDetection(options ?? {});
  }

  const now = Date.now();
  if (cachedFallback && now < cachedFallback.expiresAt) {
    return [...cachedFallback.backends];
  }
  if (inFlightDetection) {
    const shared = await inFlightDetection;
    return [...shared];
  }

  const epoch = cacheEpoch;
  const promise = runFallbackDetection({})
    .then((backends) => {
      if (epoch === cacheEpoch) {
        cachedFallback = {
          expiresAt: Date.now() + DEFAULT_COMPRESSION_FALLBACK_TTL_MS,
          backends,
        };
      }
      return backends;
    })
    .finally(() => {
      if (inFlightDetection === promise) {
        inFlightDetection = null;
      }
    });
  inFlightDetection = promise;
  const result = await promise;
  return [...result];
}

export async function resolveDaemonCompressionUsageContext(options: {
  sessionAgentType?: string | null;
  activeSessionAgentTypes?: ReadonlyArray<string | null | undefined>;
  listConnectedProviders?: () => string[];
  detectFallbackBackends?: () => Promise<SharedContextRuntimeBackend[]>;
} = {}): Promise<SharedContextUsageContext> {
  const availableBackends = (options.listConnectedProviders ?? listConnectedProviderIds)();
  const fallbackBackends = await (
    options.detectFallbackBackends ?? detectInstalledCompressionFallbackBackends
  )().catch(() => [] as SharedContextRuntimeBackend[]);
  return {
    ...(options.sessionAgentType !== undefined ? { sessionAgentType: options.sessionAgentType } : {}),
    ...(options.activeSessionAgentTypes ? { activeSessionAgentTypes: options.activeSessionAgentTypes } : {}),
    ...(availableBackends.length > 0 ? { availableBackends } : {}),
    ...(fallbackBackends.length > 0 ? { fallbackBackends } : {}),
  };
}
