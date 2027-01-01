import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { isRealImcodesPath, isUnderTestRunner, assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import {
  CLOUD_DOCS_API_PATH,
  CLOUD_DOCS_CONVERT_SUBPATH,
  CLOUD_DOCS_DOCBUILDER_SUBPATH,
  CLOUD_DOCS_FILE_SUBPATH,
  CLOUD_DOCS_HISTORY_ISOLATED_HEADER,
  CLOUD_DOCS_IDENTITY_AUTH_SUBPATH,
  CLOUD_DOCS_INSPECT_SUBPATH,
  CLOUD_DOCS_OPS_SUBPATH,
  CLOUD_DOCS_SESSION_NAME_HEADER,
  CLOUD_DOC_IDENTITY_AUTH_MAX_DOC_IDS,
  CLOUD_DOC_IDENTITY_AUTH_MAX_TARGETS,
  CLOUD_DOC_CONVERT_DEFAULT_TIMEOUT_MS,
  CLOUD_DOC_DOCBUILDER_DEFAULT_TIMEOUT_MS,
  RECENT_DOCUMENTS_API_PATH,
  type CloudDocContentPayload,
  type CloudDocConvertRequest,
  type CloudDocConvertResponse,
  type CloudDocCreateType,
  type CloudDocDocBuilderCreateRequest,
  type CloudDocDocBuilderCreateResponse,
  type CloudDocDocBuilderEditRequest,
  type CloudDocDocBuilderEditResponse,
  type CloudDocEditMode,
  type CloudDocFileUpdateResponse,
  type CloudDocFolder,
  type CloudDocIdentityAuthorizationRequest,
  type CloudDocIdentityAuthorizationResponse,
  type CloudDocInspectRequest,
  type CloudDocInspectResponse,
  type CloudDocItem,
  type CloudDocOpsRequest,
  type CloudDocOpsResponse,
  type CloudDocShareMode,
  type CloudDocShareRecord,
  type CloudDocShareRole,
  type CloudDocShareTargetKind,
  type CloudDocTeamOption,
  type CloudSkillDocIndexResponse,
  type RecentDocumentItem,
  type SharedCloudDocItem,
  type SharedCloudFolderItem,
} from '../../shared/cloud-docs.js';
import {
  KNOWLEDGE_MOUNT_ORG_UNITS_HEADER,
  KNOWLEDGE_MOUNT_PROJECT_KEY_HEADER,
} from '../../shared/knowledge-mounts.js';
import {
  CLOUD_DOC_INDEX_STATUS_API_PATH,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_SEARCH_API_PATH,
  buildCloudDocFolderReindexPath,
  buildCloudDocFolderWikiIndexPath,
  buildCloudDocReindexPath,
  type CloudDocIndexStatusSummary,
  type CloudDocReindexResponse,
  type CloudDocSearchRequest,
  type CloudDocSearchResponse,
  type CloudDocWikiIndexRequest,
  type CloudDocWikiIndexResponse,
} from '../../shared/cloud-doc-search.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const HEAVY_TRANSFER_TIMEOUT_MS = 60_000;
const LONG_RUNNING_TIMEOUT_HEADROOM_MS = 15_000;
export const CLOUD_SKILL_DOCS_CACHE_TTL_MS = 30 * 60_000;
export const CLOUD_SKILL_DOCS_CACHE_SOFT_REFRESH_MS = 5 * 60_000;
const MAX_KNOWN_OWNER_SKILL_TARGETS_PER_SERVER = 64;

interface CachedSkillDocsEntry {
  value: CloudSkillDocIndexResponse;
  expiresAt: number;
  softRefreshAt: number;
  epoch: string;
  requestSeq: number;
}

interface KnownOwnerSkillDocsTarget {
  serverUrl: string;
  serverId: string;
  tokenDigest: string;
  sessionName?: string;
  actorHistoryIsolated: boolean;
  orgUnitIds?: string[];
  projectKey?: string;
}

interface ActiveSkillDocsSeqState {
  latestSeq: number;
  activeCount: number;
}

const cloudSkillDocsCache = new Map<string, CachedSkillDocsEntry>();
const cloudSkillDocsInflight = new Map<string, Promise<CloudSkillDocIndexResponse | null>>();
const cloudSkillDocsInflightSeq = new WeakMap<Promise<CloudSkillDocIndexResponse | null>, number>();
const knownOwnerSkillDocsTargets = new Map<string, KnownOwnerSkillDocsTarget>();
const cloudSkillDocsSeqState = new Map<string, ActiveSkillDocsSeqState>();
let nextSkillDocsRequestSeq = 0;
let inProcessGlobalEpoch = 0;
const inProcessServerEpochs = new Map<string, number>();

function resolveCacheEpochDir(): string | null {
  const override = process.env.IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR?.trim();
  if (override) {
    assertNotRealImcodesPathInTests(override, 'cloud-skill-docs cache epoch dir');
    return override;
  }
  const candidate = join(resolveImcodesHome(), 'cloud-skill-docs-epochs');
  if (isUnderTestRunner() && isRealImcodesPath(candidate)) {
    return null;
  }
  return candidate;
}

function epochFilePath(dir: string, key: string): string {
  const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
  return join(dir, `${digest}.epoch`);
}

function readExternalEpochFile(dir: string, key: string): string {
  try {
    return readFileSync(epochFilePath(dir, key), 'utf8').trim();
  } catch {
    return '';
  }
}

function writeExternalEpochFile(dir: string, key: string, token: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    const target = epochFilePath(dir, key);
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, token, 'utf8');
    try {
      renameSync(tmp, target);
    } catch {
      rmSync(tmp, { force: true });
      writeFileSync(target, token, 'utf8');
    }
  } catch {
    // Best-effort cross-process invalidation marker; in-process epoch still advances.
  }
}

function currentSkillDocsEpoch(serverId: string): string {
  const srv = inProcessServerEpochs.get(serverId) ?? 0;
  const dir = resolveCacheEpochDir();
  if (!dir) {
    return `${inProcessGlobalEpoch}:${srv}::`;
  }
  const extGlobal = readExternalEpochFile(dir, '__global__');
  const extServer = readExternalEpochFile(dir, serverId);
  return `${inProcessGlobalEpoch}:${srv}:${extGlobal}:${extServer}`;
}

export function invalidateCloudSkillDocsIndexCache(serverId?: string): void {
  const cleanServerId = serverId?.trim();
  if (!cleanServerId) {
    inProcessGlobalEpoch += 1;
    cloudSkillDocsCache.clear();
    cloudSkillDocsInflight.clear();
    knownOwnerSkillDocsTargets.clear();
    cloudSkillDocsSeqState.clear();
  } else {
    inProcessServerEpochs.set(cleanServerId, (inProcessServerEpochs.get(cleanServerId) ?? 0) + 1);
    const marker = `::${cleanServerId}::`;
    for (const key of cloudSkillDocsCache.keys()) {
      if (key.includes(marker)) {
        cloudSkillDocsCache.delete(key);
      }
    }
    for (const key of cloudSkillDocsInflight.keys()) {
      if (key.includes(marker)) {
        cloudSkillDocsInflight.delete(key);
      }
    }
    for (const key of cloudSkillDocsSeqState.keys()) {
      if (key.includes(marker)) {
        cloudSkillDocsSeqState.delete(key);
      }
    }
  }
  const dir = resolveCacheEpochDir();
  if (dir) {
    writeExternalEpochFile(dir, cleanServerId || '__global__', `${Date.now()}-${randomUUID()}`);
  }
}

export function __clearCloudSkillDocsIndexCacheForTests(): void {
  cloudSkillDocsCache.clear();
  cloudSkillDocsInflight.clear();
  knownOwnerSkillDocsTargets.clear();
  cloudSkillDocsSeqState.clear();
  nextSkillDocsRequestSeq = 0;
  inProcessGlobalEpoch = 0;
  inProcessServerEpochs.clear();
}

function recordKnownOwnerSkillDocsTarget(cacheKey: string, target: KnownOwnerSkillDocsTarget): void {
  if (knownOwnerSkillDocsTargets.has(cacheKey)) {
    knownOwnerSkillDocsTargets.delete(cacheKey);
  } else {
    let countForServer = 0;
    let oldestKeyForServer: string | undefined;
    for (const [key, entry] of knownOwnerSkillDocsTargets) {
      if (entry.serverId === target.serverId) {
        if (oldestKeyForServer === undefined) oldestKeyForServer = key;
        countForServer += 1;
      }
    }
    if (countForServer >= MAX_KNOWN_OWNER_SKILL_TARGETS_PER_SERVER && oldestKeyForServer !== undefined) {
      knownOwnerSkillDocsTargets.delete(oldestKeyForServer);
    }
  }
  knownOwnerSkillDocsTargets.set(cacheKey, target);
}

/**
 * Best-effort background prewarm of previously cached non-delegated owner Cloud Skill Docs
 * scopes for a server after epoch invalidation / WS reconnect. Never caches or warms
 * delegated shared-machine actors (`sharedMachineAuthority`) and never throws.
 */
export async function prewarmCloudSkillDocsIndexCacheForServer(
  serverId: string,
  creds: Pick<CloudDocsHttpCredentials, 'serverUrl' | 'serverId' | 'token' | 'timeoutMs' | 'fetchImpl' | 'sharedMachineAuthority'>,
): Promise<void> {
  const cleanServerId = serverId.trim();
  const cleanCredServerId = creds.serverId.trim();
  const cleanServerUrl = creds.serverUrl.trim().replace(/\/+$/, '');
  const cleanToken = creds.token.trim();
  if (
    !cleanServerId
    || !cleanServerUrl
    || !cleanToken
    || cleanCredServerId !== cleanServerId
    || creds.sharedMachineAuthority?.trim()
  ) {
    return;
  }

  const tokenDigest = computeCloudSkillDocsAuthorityDigest(cleanToken);
  const tasks: Array<Promise<CloudSkillDocIndexResponse | null>> = [];
  for (const [key, target] of [...knownOwnerSkillDocsTargets.entries()]) {
    if (target.serverId !== cleanServerId || target.serverUrl !== cleanServerUrl) continue;
    if (target.tokenDigest !== tokenDigest) {
      knownOwnerSkillDocsTargets.delete(key);
      continue;
    }
    tasks.push(
      fetchCloudSkillDocsIndex({
        serverUrl: cleanServerUrl,
        serverId: cleanServerId,
        token: cleanToken,
        ...(target.sessionName ? { sessionName: target.sessionName } : {}),
        actorHistoryIsolated: target.actorHistoryIsolated,
        ...(target.orgUnitIds && target.orgUnitIds.length > 0 ? { orgUnitIds: target.orgUnitIds } : {}),
        ...(target.projectKey ? { projectKey: target.projectKey } : {}),
        ...(typeof creds.timeoutMs === 'number' ? { timeoutMs: creds.timeoutMs } : {}),
        ...(creds.fetchImpl ? { fetchImpl: creds.fetchImpl } : {}),
      }, { background: true }).catch(() => null),
    );
  }
  await Promise.allSettled(tasks);
}

async function invalidateCacheOnWriteOk<T extends object>(
  serverId: string,
  promise: Promise<CloudDocsClientResult<T>>,
): Promise<CloudDocsClientResult<T>> {
  const res = await promise;
  if (res.status === 'ok') {
    invalidateCloudSkillDocsIndexCache(serverId);
  }
  return res;
}

export function computeCloudSkillDocsAuthorityDigest(authorityOrToken: string): string {
  return createHash('sha256').update(authorityOrToken, 'utf8').digest('hex').slice(0, 16);
}

export function readCloudSkillDocsCacheEpoch(serverId?: string): string {
  const cleanServerId = serverId?.trim() ?? '';
  return currentSkillDocsEpoch(cleanServerId);
}

async function awaitInflightWithCallerBudget(
  inflight: Promise<CloudSkillDocIndexResponse | null>,
  creds: Pick<CloudDocsHttpCredentials, 'timeoutMs' | 'signal'>,
): Promise<{ timedOut: boolean; aborted: boolean; value: CloudSkillDocIndexResponse | null }> {
  if (creds.signal?.aborted) {
    return { timedOut: false, aborted: true, value: null };
  }
  const hasTimeout = typeof creds.timeoutMs === 'number';
  if (!hasTimeout && !creds.signal) {
    return { timedOut: false, aborted: false, value: await inflight };
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signal = creds.signal;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (outcome: { timedOut: boolean; aborted: boolean; value: CloudSkillDocIndexResponse | null }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onAbort = () => finish({ timedOut: false, aborted: true, value: null });
    signal?.addEventListener('abort', onAbort, { once: true });

    if (hasTimeout) {
      const waitMs = Math.max(0, creds.timeoutMs!);
      timer = setTimeout(() => {
        finish({ timedOut: true, aborted: false, value: null });
      }, waitMs);
      timer.unref?.();
    }

    void inflight.then(
      (value) => finish({ timedOut: false, aborted: false, value }),
      () => finish({ timedOut: false, aborted: false, value: null }),
    );
  });
}

export async function fetchCloudSkillDocsIndex(
  creds: CloudDocsHttpCredentials,
  options: { forceRefresh?: boolean; background?: boolean; _epochRetried?: boolean } = {},
): Promise<CloudSkillDocIndexResponse | null> {
  const cleanServerUrl = creds.serverUrl.trim().replace(/\/+$/, '');
  const cleanServerId = creds.serverId.trim();
  const cleanToken = creds.token.trim();
  if (!cleanServerUrl || !cleanServerId || !cleanToken) return null;

  const startedAt = Date.now();
  const remainingTimeoutMs = (): number | undefined => {
    if (typeof creds.timeoutMs !== 'number') return undefined;
    return Math.max(0, creds.timeoutMs - (Date.now() - startedAt));
  };
  const remainingCreds = (): CloudDocsHttpCredentials => {
    const remaining = remainingTimeoutMs();
    if (remaining === undefined) return creds;
    return { ...creds, timeoutMs: remaining };
  };

  const normalizeIndexResponse = (res: CloudSkillDocIndexResponse): CloudSkillDocIndexResponse => ({
    docs: res.docs,
    foldedFolders: res.foldedFolders,
    totalMatched: typeof res.totalMatched === 'number' ? res.totalMatched : res.docs.length,
    truncated: Boolean(res.truncated),
    ...(res.visibility === 'actor_private' || res.visibility === 'shared_common' ? { visibility: res.visibility } : {}),
    ...(typeof res.audienceDigest === 'string' && res.audienceDigest.length > 0 ? { audienceDigest: res.audienceDigest } : {}),
  });

  const isDelegatedActor = Boolean(creds.sharedMachineAuthority?.trim());
  if (isDelegatedActor) {
    // Delegated shared-machine actors must never share owner or sibling cache/in-flight state.
    const startEpoch = currentSkillDocsEpoch(cleanServerId);
    try {
      const res = await cloudDocsRequest<CloudSkillDocIndexResponse>(
        creds,
        'GET',
        `${CLOUD_DOCS_API_PATH}/skill-index`,
      );
      if (res.status !== 'ok' || !Array.isArray(res.docs) || !Array.isArray(res.foldedFolders)) {
        return null;
      }
      if (currentSkillDocsEpoch(cleanServerId) !== startEpoch) {
        if (!options._epochRetried && !creds.signal?.aborted) {
          return fetchCloudSkillDocsIndex(remainingCreds(), { forceRefresh: true, _epochRetried: true });
        }
        return null;
      }
      return normalizeIndexResponse(res);
    } catch {
      return null;
    }
  }

  const tokenDigest = computeCloudSkillDocsAuthorityDigest(cleanToken);
  const sessionScope = creds.sessionName?.trim() ?? '';
  const historyScope = creds.actorHistoryIsolated === true ? 'isolated' : 'shared';
  const orgScope = creds.orgUnitIds && creds.orgUnitIds.length > 0 ? [...creds.orgUnitIds].sort().join(',') : '';
  const projScope = creds.projectKey?.trim() ?? '';
  const cacheKey = `${cleanServerUrl}::${cleanServerId}::tok:${tokenDigest}::sess:${sessionScope}::hist:${historyScope}::org:${orgScope}::proj:${projScope}`;
  const startEpoch = currentSkillDocsEpoch(cleanServerId);
  const inflightKey = `${cacheKey}::${startEpoch}`;

  const startSkillDocsFetch = (
    fetchCreds: CloudDocsHttpCredentials,
    isBackgroundFetch: boolean,
  ): Promise<CloudSkillDocIndexResponse | null> => {
    const requestSeq = ++nextSkillDocsRequestSeq;
    const prevSeqState = cloudSkillDocsSeqState.get(inflightKey);
    cloudSkillDocsSeqState.set(inflightKey, {
      latestSeq: requestSeq,
      activeCount: (prevSeqState?.activeCount ?? 0) + 1,
    });
    const lookup = (async (): Promise<CloudSkillDocIndexResponse | null> => {
      try {
        const res = await cloudDocsRequest<CloudSkillDocIndexResponse>(
          fetchCreds,
          'GET',
          `${CLOUD_DOCS_API_PATH}/skill-index`,
        );
        if (res.status !== 'ok' || !Array.isArray(res.docs) || !Array.isArray(res.foldedFolders)) {
          return null;
        }
        const value = normalizeIndexResponse(res);
        // Prevent pre-write stale in-flight GET responses from refilling cache OR returning stale startup data.
        const endEpoch = currentSkillDocsEpoch(cleanServerId);
        if (endEpoch !== startEpoch) {
          if (!isBackgroundFetch && !options._epochRetried && !fetchCreds.signal?.aborted) {
            const retryBudget = remainingTimeoutMs();
            if (retryBudget !== undefined && retryBudget <= 0) return null;
            return fetchCloudSkillDocsIndex(remainingCreds(), {
              forceRefresh: options.forceRefresh,
              _epochRetried: true,
            });
          }
          return null;
        }
        // Guard cache publication & return with active sequence state so an older superseded lookup
        // never overwrites newer cache or hands stale/expired data to callers.
        const curSeq = cloudSkillDocsSeqState.get(inflightKey);
        if (curSeq && curSeq.latestSeq !== requestSeq) {
          const latestCached = cloudSkillDocsCache.get(cacheKey);
          if (
            latestCached
            && latestCached.epoch === startEpoch
            && latestCached.expiresAt > Date.now()
            && latestCached.requestSeq > requestSeq
          ) {
            return latestCached.value;
          }
          return null;
        }
        const storedAt = Date.now();
        cloudSkillDocsCache.set(cacheKey, {
          value,
          expiresAt: storedAt + CLOUD_SKILL_DOCS_CACHE_TTL_MS,
          softRefreshAt: storedAt + CLOUD_SKILL_DOCS_CACHE_SOFT_REFRESH_MS,
          epoch: startEpoch,
          requestSeq,
        });
        recordKnownOwnerSkillDocsTarget(cacheKey, {
          serverUrl: cleanServerUrl,
          serverId: cleanServerId,
          tokenDigest,
          ...(sessionScope ? { sessionName: sessionScope } : {}),
          actorHistoryIsolated: creds.actorHistoryIsolated === true,
          ...(creds.orgUnitIds && creds.orgUnitIds.length > 0 ? { orgUnitIds: [...creds.orgUnitIds] } : {}),
          ...(projScope ? { projectKey: projScope } : {}),
        });
        return value;
      } catch {
        return null;
      }
    })().finally(() => {
      if (cloudSkillDocsInflight.get(inflightKey) === lookup) {
        cloudSkillDocsInflight.delete(inflightKey);
      }
      const curSeqState = cloudSkillDocsSeqState.get(inflightKey);
      if (curSeqState) {
        const remainingActive = curSeqState.activeCount - 1;
        if (remainingActive <= 0) {
          cloudSkillDocsSeqState.delete(inflightKey);
        } else {
          curSeqState.activeCount = remainingActive;
        }
      }
    });
    cloudSkillDocsInflightSeq.set(lookup, requestSeq);
    cloudSkillDocsInflight.set(inflightKey, lookup);
    return lookup;
  };

  const awaitInflightWithSupersession = async (
    initialInflight: Promise<CloudSkillDocIndexResponse | null>,
  ): Promise<CloudSkillDocIndexResponse | null> => {
    let currentInflight: Promise<CloudSkillDocIndexResponse | null> | undefined = initialInflight;
    const seen = new Set<Promise<CloudSkillDocIndexResponse | null>>();
    while (currentInflight && !seen.has(currentInflight)) {
      seen.add(currentInflight);
      const waitBudget = remainingTimeoutMs();
      if (waitBudget !== undefined && waitBudget <= 0) {
        return null;
      }
      const awaited = await awaitInflightWithCallerBudget(currentInflight, {
        timeoutMs: waitBudget,
        signal: creds.signal,
      });
      if (awaited.timedOut || awaited.aborted) {
        return null;
      }
      if (currentSkillDocsEpoch(cleanServerId) !== startEpoch) {
        if (awaited.value !== null) {
          return awaited.value;
        }
        if (options.background !== true && !options._epochRetried && !creds.signal?.aborted) {
          const retryBudget = remainingTimeoutMs();
          if (retryBudget !== undefined && retryBudget <= 0) return null;
          return fetchCloudSkillDocsIndex(remainingCreds(), {
            forceRefresh: options.forceRefresh,
            _epochRetried: true,
          });
        }
        return null;
      }
      const seqState = cloudSkillDocsSeqState.get(inflightKey);
      const freshCached = cloudSkillDocsCache.get(cacheKey);
      const waitedSeq = cloudSkillDocsInflightSeq.get(currentInflight);
      if (
        waitedSeq !== undefined
        && freshCached
        && freshCached.epoch === startEpoch
        && freshCached.expiresAt > Date.now()
        && freshCached.requestSeq > waitedSeq
        && (!seqState || freshCached.requestSeq === seqState.latestSeq)
      ) {
        return freshCached.value;
      }
      if (options.background === true) {
        return awaited.value;
      }
      const nextInflight = cloudSkillDocsInflight.get(inflightKey);
      if (nextInflight && !seen.has(nextInflight)) {
        currentInflight = nextInflight;
        continue;
      }
      return awaited.value;
    }
    return null;
  };

  if (!options.forceRefresh) {
    const now = Date.now();
    const cached = cloudSkillDocsCache.get(cacheKey);
    if (cached && cached.expiresAt > now && cached.epoch === startEpoch) {
      if (now >= cached.softRefreshAt && !cloudSkillDocsInflight.has(inflightKey)) {
        const bgCreds = creds.signal ? { ...creds, signal: undefined } : creds;
        void startSkillDocsFetch(bgCreds, true).catch(() => null);
      }
      return cached.value;
    }
    const inflight = cloudSkillDocsInflight.get(inflightKey);
    if (inflight) {
      return awaitInflightWithSupersession(inflight);
    }
  }

  const started = startSkillDocsFetch(creds, options.background === true);
  if (options.background === true) {
    return started;
  }
  return awaitInflightWithSupersession(started);
}

function identityTargetBindingKey(target: {
  sessionName: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  actorKind?: 'owner' | 'participant';
  actorUserId?: string | null;
}): string {
  return [
    target.sessionName.trim(),
    target.sessionInstanceId?.trim() ?? '',
    target.runtimeEpoch?.trim() ?? '',
    target.actorKind ?? '',
    target.actorUserId?.trim() ?? '',
  ].join('\0');
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Live (uncached) server check for candidate CloudDoc read access and target session eligibility.
 * Uses the exact canonical per-document ACL on the server, chunked across the shared batch
 * bounds so >500 docs or >500 targets are evaluated without silent truncation.
 */
export async function fetchCloudDocIdentityAuthorizations(
  creds: CloudDocsHttpCredentials,
  request: CloudDocIdentityAuthorizationRequest,
): Promise<CloudDocIdentityAuthorizationResponse | null> {
  const cleanServerUrl = creds.serverUrl.trim().replace(/\/+$/, '');
  const cleanServerId = creds.serverId.trim();
  const cleanToken = creds.token.trim();
  if (!cleanServerUrl || !cleanServerId || !cleanToken || request.targets.length === 0) return null;

  const uniqueDocIds = [...new Set(request.docIds.map((id) => id.trim()).filter(Boolean))];
  const uniqueTargets = [...new Map(request.targets.map((t) => [identityTargetBindingKey(t), t])).values()];
  const docChunks = uniqueDocIds.length > 0
    ? chunkArray(uniqueDocIds, CLOUD_DOC_IDENTITY_AUTH_MAX_DOC_IDS)
    : [[] as string[]];
  const targetChunks = chunkArray(uniqueTargets, CLOUD_DOC_IDENTITY_AUTH_MAX_TARGETS);

  const aggregatedDocSet = new Set<string>();
  const targetStates = new Map<string, {
    target: (typeof uniqueTargets)[number];
    authorizedAllChunks: boolean;
    allowedDocs: Set<string>;
    confirmedBinding?: {
      serverId: string;
      sessionInstanceId: string;
      runtimeEpoch: string;
      actorKind: 'owner' | 'participant';
      actorUserId: string;
      aclEpoch: number;
    };
  }>();
  for (const t of uniqueTargets) {
    targetStates.set(identityTargetBindingKey(t), {
      target: t,
      authorizedAllChunks: true,
      allowedDocs: new Set(),
    });
  }

  let confirmedAclEpoch: number | undefined;

  try {
    for (const targetChunk of targetChunks) {
      for (const docChunk of docChunks) {
        if (creds.signal?.aborted) return null;
        const res = await cloudDocsRequest<CloudDocIdentityAuthorizationResponse>(
          creds,
          'POST',
          `${CLOUD_DOCS_API_PATH}${CLOUD_DOCS_IDENTITY_AUTH_SUBPATH}`,
          { docIds: docChunk, targets: targetChunk },
        );
        if (
          res.status !== 'ok'
          || !Array.isArray(res.allowedDocIds)
          || !Array.isArray(res.authorizedSessionNames)
          || !Array.isArray(res.targets)
        ) {
          return null;
        }
        if (typeof res.aclEpoch === 'number') {
          if (confirmedAclEpoch !== undefined && res.aclEpoch !== confirmedAclEpoch) {
            // Epoch moved mid-batch; fail closed instead of mixing pre- and post-revocation chunks.
            return null;
          }
          confirmedAclEpoch = res.aclEpoch;
        }
        const chunkAllowedDocs = new Set(res.allowedDocIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim()));
        for (const id of chunkAllowedDocs) {
          aggregatedDocSet.add(id);
        }
        const responseTargets = res.targets;

        for (const target of targetChunk) {
          const state = targetStates.get(identityTargetBindingKey(target))!;
          const matchedEntry = responseTargets.find((entry) => {
            if (!entry || entry.authorized !== true) return false;
            if (typeof entry.serverId !== 'string' || entry.serverId.trim() !== cleanServerId) return false;
            if (entry.sessionName !== target.sessionName) return false;
            if (typeof entry.sessionInstanceId !== 'string' || entry.sessionInstanceId.trim() !== target.sessionInstanceId) {
              return false;
            }
            if (typeof entry.runtimeEpoch !== 'string' || entry.runtimeEpoch.trim() !== target.runtimeEpoch) {
              return false;
            }
            if (entry.actorKind !== target.actorKind) return false;
            if (typeof entry.actorUserId !== 'string' || entry.actorUserId.trim().length === 0) return false;
            if (target.actorKind === 'participant') {
              if (!target.actorUserId || entry.actorUserId.trim() !== target.actorUserId) return false;
            } else if (target.actorUserId != null && entry.actorUserId.trim() !== target.actorUserId) {
              return false;
            }
            if (typeof entry.aclEpoch !== 'number' || !Number.isFinite(entry.aclEpoch)) return false;
            if (confirmedAclEpoch !== undefined && entry.aclEpoch !== confirmedAclEpoch) return false;
            if (!Array.isArray(entry.allowedDocIds)) return false;
            return true;
          });
          if (!matchedEntry) {
            state.authorizedAllChunks = false;
            state.allowedDocs.clear();
            state.confirmedBinding = undefined;
            continue;
          }
          if (!state.authorizedAllChunks) continue;
          const nextBinding = {
            serverId: matchedEntry.serverId!.trim(),
            sessionInstanceId: matchedEntry.sessionInstanceId!.trim(),
            runtimeEpoch: matchedEntry.runtimeEpoch!.trim(),
            actorKind: matchedEntry.actorKind!,
            actorUserId: matchedEntry.actorUserId!.trim(),
            aclEpoch: matchedEntry.aclEpoch!,
          };
          if (state.confirmedBinding && (
            state.confirmedBinding.serverId !== nextBinding.serverId
            || state.confirmedBinding.sessionInstanceId !== nextBinding.sessionInstanceId
            || state.confirmedBinding.runtimeEpoch !== nextBinding.runtimeEpoch
            || state.confirmedBinding.actorKind !== nextBinding.actorKind
            || state.confirmedBinding.actorUserId !== nextBinding.actorUserId
            || state.confirmedBinding.aclEpoch !== nextBinding.aclEpoch
          )) {
            state.authorizedAllChunks = false;
            state.allowedDocs.clear();
            state.confirmedBinding = undefined;
            continue;
          }
          state.confirmedBinding = nextBinding;
          const entryDocs = matchedEntry.allowedDocIds
            .filter((id): id is string => typeof id === 'string' && chunkAllowedDocs.has(id.trim()))
            .map((id) => id.trim());
          for (const docId of entryDocs) {
            state.allowedDocs.add(docId);
          }
        }
      }
    }

    const targetsOut: NonNullable<CloudDocIdentityAuthorizationResponse['targets']> = [];
    const authorizedSessionNames: string[] = [];
    for (const { target, authorizedAllChunks, allowedDocs, confirmedBinding } of targetStates.values()) {
      const authorized = authorizedAllChunks && Boolean(confirmedBinding);
      if (authorized) authorizedSessionNames.push(target.sessionName);
      targetsOut.push({
        sessionName: target.sessionName,
        ...(confirmedBinding ? {
          serverId: confirmedBinding.serverId,
          sessionInstanceId: confirmedBinding.sessionInstanceId,
          runtimeEpoch: confirmedBinding.runtimeEpoch,
          actorKind: confirmedBinding.actorKind,
          actorUserId: confirmedBinding.actorUserId,
          aclEpoch: confirmedBinding.aclEpoch,
        } : {}),
        authorized,
        allowedDocIds: authorized ? [...allowedDocs] : [],
      });
    }

    return {
      allowedDocIds: [...aggregatedDocSet],
      authorizedSessionNames: [...new Set(authorizedSessionNames)],
      targets: targetsOut,
      ...(confirmedAclEpoch !== undefined ? { aclEpoch: confirmedAclEpoch } : {}),
    };
  } catch {
    return null;
  }
}

export interface CloudDocsHttpCredentials {
  serverUrl: string;
  serverId: string;
  token: string;
  sharedMachineAuthority?: string | null;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  sessionName?: string;
  actorHistoryIsolated?: boolean;
  orgUnitIds?: readonly string[];
  projectKey?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type CloudDocsClientResult<T extends object> =
  | ({ status: 'ok' } & T)
  | { status: 'error'; reason: MCPErrorReason; message: string; code?: string; httpStatus?: number };

export function sanitizeCloudDocTransferFilename(raw: string): string {
  const parts = raw.trim().split(/[/\\]+/).filter((part) => part.length > 0 && part !== '.' && part !== '..');
  const last = parts.at(-1) ?? '';
  return last ? basename(last) : 'document';
}

export function parseContentDispositionFileName(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''));
      const clean = sanitizeCloudDocTransferFilename(decoded);
      if (clean && clean !== 'document') return clean;
    } catch {
      // Fall through to plain filename parameter parsing.
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(header);
  const rawName = (plainMatch?.[1] ?? plainMatch?.[2] ?? '').trim();
  if (!rawName) return undefined;
  return sanitizeCloudDocTransferFilename(rawName);
}

function mapHttpFailure(status: number, body: Record<string, unknown>): CloudDocsClientResult<never> {
  const errCode = typeof body.error === 'string' ? body.error : '';
  const errMsg = typeof body.message === 'string' && body.message ? `${errCode ? `${errCode}: ` : ''}${body.message}` : errCode;
  const reason: MCPErrorReason =
    status === 401
      ? MCP_ERROR_REASONS.IDENTITY_REJECTED
      : status === 403
        ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
        : status === 409
          ? MCP_ERROR_REASONS.REVISION_CONFLICT
          : status === 400 || status === 404 || status === 413 || status === 422
            ? MCP_ERROR_REASONS.VALIDATION_FAILED
            : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
  return {
    status: 'error',
    reason,
    message: sanitizeMcpErrorMessage(errMsg || `cloud docs request failed (${status})`),
    ...(errCode ? { code: errCode } : {}),
    httpStatus: status,
  };
}

async function executeCloudDocsFetch<T extends object>(
  creds: CloudDocsHttpCredentials,
  method: DaemonHttpMethod,
  apiPath: string,
  init: { jsonBody?: unknown; formData?: FormData; binaryResponse?: false; timeoutMs?: number },
): Promise<CloudDocsClientResult<T>>;
async function executeCloudDocsFetch(
  creds: CloudDocsHttpCredentials,
  method: DaemonHttpMethod,
  apiPath: string,
  init: { binaryResponse: true; timeoutMs?: number },
): Promise<CloudDocsClientResult<{ bytes: Buffer; fileName?: string; contentType?: string; bytesRead: number }>>;
async function executeCloudDocsFetch<T extends object>(
  creds: CloudDocsHttpCredentials,
  method: DaemonHttpMethod,
  apiPath: string,
  init: { jsonBody?: unknown; formData?: FormData; binaryResponse?: boolean; timeoutMs?: number },
): Promise<CloudDocsClientResult<T> | CloudDocsClientResult<{ bytes: Buffer; fileName?: string; contentType?: string; bytesRead: number }>> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  creds.signal?.addEventListener('abort', onAbort, { once: true });
  const effectiveTimeoutMs = creds.timeoutMs ?? init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  timer.unref?.();

  try {
    const url = daemonApiUrl(creds.serverUrl, method, apiPath);
    return await withSharedMachineAuthorityRetry(
      {
        initialAuthority: creds.sharedMachineAuthority ?? null,
        refreshSharedMachineAuthority: creds.refreshSharedMachineAuthority,
      },
      async (authority) => {
        creds.sharedMachineAuthority = authority;
        const headers = daemonServerAuthHeaders(
          { serverId: creds.serverId, token: creds.token, sharedMachineAuthority: authority },
          {
            ...(creds.sessionName?.trim() ? { [CLOUD_DOCS_SESSION_NAME_HEADER]: creds.sessionName.trim() } : {}),
            ...(creds.actorHistoryIsolated !== undefined
              ? { [CLOUD_DOCS_HISTORY_ISOLATED_HEADER]: creds.actorHistoryIsolated ? '1' : '0' }
              : {}),
            ...(creds.orgUnitIds && creds.orgUnitIds.length > 0
              ? { [KNOWLEDGE_MOUNT_ORG_UNITS_HEADER]: creds.orgUnitIds.join(',') }
              : {}),
            ...(creds.projectKey?.trim()
              ? { [KNOWLEDGE_MOUNT_PROJECT_KEY_HEADER]: creds.projectKey.trim() }
              : {}),
            ...(init.jsonBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
        );
        const body = init.formData !== undefined
          ? init.formData
          : init.jsonBody !== undefined
            ? JSON.stringify(init.jsonBody)
            : undefined;

        const response = await (creds.fetchImpl ?? fetch)(url, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal: controller.signal,
        });

        if (!response.ok) {
          const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
          return {
            result: mapHttpFailure(response.status, parsed),
            authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(response, parsed),
          };
        }

        if (init.binaryResponse) {
          const bytes = Buffer.from(await response.arrayBuffer());
          const contentType = response.headers.get('content-type') ?? undefined;
          const fileName = parseContentDispositionFileName(response.headers.get('content-disposition'));
          return {
            result: {
              status: 'ok' as const,
              bytes,
              bytesRead: bytes.length,
              ...(fileName ? { fileName } : {}),
              ...(contentType ? { contentType } : {}),
            },
            authorityInvalidated: false,
          };
        }

        const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof parsed.status === 'string') {
          return {
            result: {
              ...(parsed as T),
              remoteStatus: parsed.status,
              status: 'ok' as const,
            } as CloudDocsClientResult<T>,
            authorityInvalidated: false,
          };
        }
        return {
          result: { status: 'ok' as const, ...(parsed as T) },
          authorityInvalidated: false,
        };
      },
    );
  } catch (err) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    clearTimeout(timer);
    creds.signal?.removeEventListener('abort', onAbort);
  }
}

async function cloudDocsRequest<T extends object>(
  creds: CloudDocsHttpCredentials,
  method: DaemonHttpMethod,
  apiPath: string,
  bodyObj?: unknown,
  timeoutMs?: number,
): Promise<CloudDocsClientResult<T>> {
  return executeCloudDocsFetch<T>(creds, method, apiPath, {
    ...(bodyObj !== undefined ? { jsonBody: bodyObj } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

function longRunningClientTimeoutMs(serverTimeoutMs?: number, fallbackServerMs = CLOUD_DOC_DOCBUILDER_DEFAULT_TIMEOUT_MS): number {
  return (serverTimeoutMs ?? fallbackServerMs) + LONG_RUNNING_TIMEOUT_HEADROOM_MS;
}

export async function cloudDocListClient(
  creds: CloudDocsHttpCredentials,
  input: { folderId?: string; search?: string; includeRecent?: boolean },
): Promise<CloudDocsClientResult<{
  folders: CloudDocFolder[];
  docs: CloudDocItem[];
  sharedFolders: SharedCloudFolderItem[];
  sharedDocs: SharedCloudDocItem[];
  recentDocuments?: RecentDocumentItem[];
}>> {
  const qs = new URLSearchParams();
  if (input.folderId !== undefined) qs.set('folderId', input.folderId);
  if (input.search !== undefined) qs.set('search', input.search);
  const path = `${CLOUD_DOCS_API_PATH}${qs.toString() ? `?${qs.toString()}` : ''}`;

  const mainRes = await cloudDocsRequest<{
    folders: CloudDocFolder[];
    docs: CloudDocItem[];
    sharedFolders: SharedCloudFolderItem[];
    sharedDocs: SharedCloudDocItem[];
  }>(creds, 'GET', path);
  if (mainRes.status !== 'ok') return mainRes;

  if (!input.includeRecent) {
    return mainRes;
  }

  const recentRes = await cloudDocsRequest<{ items: RecentDocumentItem[] }>(creds, 'GET', RECENT_DOCUMENTS_API_PATH);
  if (recentRes.status !== 'ok') return recentRes;
  return {
    ...mainRes,
    recentDocuments: recentRes.items,
  };
}

export async function cloudDocReadClient(
  creds: CloudDocsHttpCredentials,
  input: { docId: string; maxChars?: number },
): Promise<CloudDocsClientResult<CloudDocContentPayload>> {
  const qs = new URLSearchParams();
  if (input.maxChars !== undefined) qs.set('maxChars', String(input.maxChars));
  const path = `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(input.docId)}/content${qs.toString() ? `?${qs.toString()}` : ''}`;
  return cloudDocsRequest<CloudDocContentPayload>(creds, 'GET', path);
}

export async function cloudDocCreateClient(
  creds: CloudDocsHttpCredentials,
  input: {
    kind?: 'doc' | 'folder';
    type?: CloudDocCreateType;
    name?: string;
    folderId?: string | null;
    content?: string;
    engine?: 'docbuilder';
    docbuilderScript?: string;
    argument?: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<CloudDocsClientResult<{ doc?: CloudDocItem; folder?: CloudDocFolder }>> {
  if (input.kind === 'folder') {
    return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<{ folder: CloudDocFolder }>(creds, 'POST', `${CLOUD_DOCS_API_PATH}/folders`, {
      name: input.name ?? '',
      ...(input.folderId !== undefined ? { parentId: input.folderId } : {}),
    }));
  }
  const usesBuilder = input.engine === 'docbuilder' || input.docbuilderScript !== undefined;
  return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<{ doc: CloudDocItem }>(
    creds,
    'POST',
    `${CLOUD_DOCS_API_PATH}/blank`,
    {
      type: input.type,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.docbuilderScript !== undefined ? { docbuilderScript: input.docbuilderScript } : {}),
      ...(input.argument !== undefined ? { argument: input.argument } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    },
    usesBuilder ? longRunningClientTimeoutMs(input.timeoutMs) : undefined,
  ));
}

export async function cloudDocEditClient(
  creds: CloudDocsHttpCredentials,
  input: {
    docId: string;
    content?: string;
    mode?: CloudDocEditMode;
    expectedVersion?: number;
    name?: string;
    folderId?: string | null;
    engine?: 'docbuilder';
    docbuilderScript?: string;
    argument?: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<CloudDocsClientResult<{ doc: CloudDocItem; role?: CloudDocShareRole | 'owner'; bytesWritten?: number }>> {
  let latestDoc: CloudDocItem | undefined;
  let role: CloudDocShareRole | 'owner' | undefined;
  let bytesWritten: number | undefined;
  const usesBuilder = input.engine === 'docbuilder' || input.docbuilderScript !== undefined;

  if (input.content !== undefined || usesBuilder) {
    const contentBody: Record<string, unknown> = {};
    if (input.content !== undefined) contentBody.content = input.content;
    if (input.mode !== undefined) contentBody.mode = input.mode;
    if (input.expectedVersion !== undefined) contentBody.expectedVersion = input.expectedVersion;
    if (input.name !== undefined) contentBody.name = input.name;
    if (input.folderId !== undefined) contentBody.folderId = input.folderId;
    if (input.engine !== undefined) contentBody.engine = input.engine;
    if (input.docbuilderScript !== undefined) contentBody.docbuilderScript = input.docbuilderScript;
    if (input.argument !== undefined) contentBody.argument = input.argument;
    if (input.timeoutMs !== undefined) contentBody.timeoutMs = input.timeoutMs;

    const contentRes = await cloudDocsRequest<{
      ok: true;
      doc: CloudDocItem;
      role?: CloudDocShareRole | 'owner';
      bytesWritten?: number;
    }>(
      creds,
      'PUT',
      `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(input.docId)}/content`,
      contentBody,
      usesBuilder ? longRunningClientTimeoutMs(input.timeoutMs) : undefined,
    );
    if (contentRes.status !== 'ok') return contentRes;
    latestDoc = contentRes.doc;
    role = contentRes.role;
    bytesWritten = contentRes.bytesWritten;
  } else if (input.name !== undefined || input.folderId !== undefined) {
    const patchBody: Record<string, unknown> = {};
    if (input.name !== undefined) patchBody.name = input.name;
    if (input.folderId !== undefined) patchBody.folderId = input.folderId;
    if (input.expectedVersion !== undefined) patchBody.expectedVersion = input.expectedVersion;
    const metaRes = await cloudDocsRequest<{ doc: CloudDocItem }>(
      creds,
      'PATCH',
      `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(input.docId)}`,
      patchBody,
    );
    if (metaRes.status !== 'ok') return metaRes;
    latestDoc = metaRes.doc;
  }

  if (!latestDoc) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'edit requires content, script, name, or folderId',
    };
  }

  invalidateCloudSkillDocsIndexCache(creds.serverId);
  return {
    status: 'ok',
    doc: latestDoc,
    ...(role ? { role } : {}),
    ...(bytesWritten !== undefined ? { bytesWritten } : {}),
  };
}

export async function cloudDocDocBuilderCreateClient(
  creds: CloudDocsHttpCredentials,
  input: CloudDocDocBuilderCreateRequest,
): Promise<CloudDocsClientResult<CloudDocDocBuilderCreateResponse>> {
  return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<CloudDocDocBuilderCreateResponse>(
    creds,
    'POST',
    `${CLOUD_DOCS_API_PATH}${CLOUD_DOCS_DOCBUILDER_SUBPATH}`,
    input,
    longRunningClientTimeoutMs(input.timeoutMs),
  ));
}

export async function cloudDocDocBuilderEditClient(
  creds: CloudDocsHttpCredentials,
  input: { docId: string } & CloudDocDocBuilderEditRequest,
): Promise<CloudDocsClientResult<CloudDocDocBuilderEditResponse>> {
  const { docId, ...body } = input;
  return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<CloudDocDocBuilderEditResponse>(
    creds,
    'POST',
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(docId)}${CLOUD_DOCS_DOCBUILDER_SUBPATH}`,
    body,
    longRunningClientTimeoutMs(body.timeoutMs),
  ));
}

export async function cloudDocConvertClient(
  creds: CloudDocsHttpCredentials,
  input: { docId: string } & CloudDocConvertRequest,
): Promise<CloudDocsClientResult<CloudDocConvertResponse>> {
  const { docId, ...body } = input;
  return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<CloudDocConvertResponse>(
    creds,
    'POST',
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(docId)}${CLOUD_DOCS_CONVERT_SUBPATH}`,
    body,
    longRunningClientTimeoutMs(body.timeoutMs, CLOUD_DOC_CONVERT_DEFAULT_TIMEOUT_MS),
  ));
}

export async function cloudDocInspectClient(
  creds: CloudDocsHttpCredentials,
  input: { docId: string } & CloudDocInspectRequest,
): Promise<CloudDocsClientResult<CloudDocInspectResponse>> {
  const { docId, ...body } = input;
  return cloudDocsRequest<CloudDocInspectResponse>(
    creds,
    'POST',
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(docId)}${CLOUD_DOCS_INSPECT_SUBPATH}`,
    body,
    longRunningClientTimeoutMs(undefined, CLOUD_DOC_DOCBUILDER_DEFAULT_TIMEOUT_MS),
  );
}

export type CloudDocOpsClientPayload = CloudDocOpsResponse & { remoteStatus?: string };

export interface CloudDocOpStatusResponse {
  ok: boolean;
  opId: string;
  docId: string;
  remoteStatus?: string;
  status: string;
  expectedVersion: number;
  appliedVersion?: number;
  result?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export async function cloudDocOpsClient(
  creds: CloudDocsHttpCredentials,
  input: { docId: string } & CloudDocOpsRequest,
): Promise<CloudDocsClientResult<CloudDocOpsClientPayload>> {
  const { docId, ...body } = input;
  return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<CloudDocOpsClientPayload>(
    creds,
    'POST',
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(docId)}${CLOUD_DOCS_OPS_SUBPATH}`,
    body,
    longRunningClientTimeoutMs(undefined, CLOUD_DOC_DOCBUILDER_DEFAULT_TIMEOUT_MS),
  ));
}

export async function cloudDocOpStatusClient(
  creds: CloudDocsHttpCredentials,
  input: { docId: string; opId: string },
): Promise<CloudDocsClientResult<CloudDocOpStatusResponse>> {
  return cloudDocsRequest<CloudDocOpStatusResponse>(
    creds,
    'GET',
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(input.docId)}${CLOUD_DOCS_OPS_SUBPATH}/${encodeURIComponent(input.opId)}`,
  );
}

export async function cloudDocUploadFileClient(
  creds: CloudDocsHttpCredentials,
  input: {
    fileBytes: Uint8Array | Buffer;
    fileName: string;
    name?: string;
    folderId?: string | null;
    mimeType?: string;
  },
): Promise<CloudDocsClientResult<{ doc: CloudDocItem }>> {
  const form = new FormData();
  const safeFileName = sanitizeCloudDocTransferFilename(input.fileName);
  const blob = new Blob([Uint8Array.from(input.fileBytes)], input.mimeType ? { type: input.mimeType } : undefined);
  form.append('file', blob, safeFileName);
  if (input.name !== undefined) form.append('name', input.name);
  if (input.folderId !== undefined && input.folderId !== null) form.append('folderId', input.folderId);

  return invalidateCacheOnWriteOk(creds.serverId, executeCloudDocsFetch<{ doc: CloudDocItem }>(
    creds,
    'POST',
    `${CLOUD_DOCS_API_PATH}/files`,
    { formData: form, timeoutMs: HEAVY_TRANSFER_TIMEOUT_MS },
  ));
}

export async function cloudDocReplaceFileClient(
  creds: CloudDocsHttpCredentials,
  input: {
    docId: string;
    fileBytes: Uint8Array | Buffer;
    fileName: string;
    name?: string;
    folderId?: string | null;
    expectedVersion?: number;
    mimeType?: string;
  },
): Promise<CloudDocsClientResult<CloudDocFileUpdateResponse>> {
  const form = new FormData();
  const safeFileName = sanitizeCloudDocTransferFilename(input.fileName);
  const blob = new Blob([Uint8Array.from(input.fileBytes)], input.mimeType ? { type: input.mimeType } : undefined);
  form.append('file', blob, safeFileName);
  if (input.name !== undefined) form.append('name', input.name);
  if (input.folderId === null) {
    form.append('folderId', '');
  } else if (input.folderId !== undefined) {
    form.append('folderId', input.folderId);
  }
  if (input.expectedVersion !== undefined) {
    form.append('expectedVersion', String(input.expectedVersion));
  }

  return invalidateCacheOnWriteOk(creds.serverId, executeCloudDocsFetch<CloudDocFileUpdateResponse>(
    creds,
    'PUT',
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(input.docId)}${CLOUD_DOCS_FILE_SUBPATH}`,
    { formData: form, timeoutMs: HEAVY_TRANSFER_TIMEOUT_MS },
  ));
}

export async function cloudDocDownloadFileClient(
  creds: CloudDocsHttpCredentials,
  input: { docId: string },
): Promise<CloudDocsClientResult<{ bytes: Buffer; fileName?: string; contentType?: string; bytesRead: number }>> {
  return executeCloudDocsFetch(
    creds,
    'GET',
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(input.docId)}/download?download=1`,
    { binaryResponse: true, timeoutMs: HEAVY_TRANSFER_TIMEOUT_MS },
  );
}

export async function cloudDocDeleteClient(
  creds: CloudDocsHttpCredentials,
  input: { targetKind?: CloudDocShareTargetKind; id: string },
): Promise<CloudDocsClientResult<{ ok: true; deletedFolderIds?: string[] }>> {
  const path = input.targetKind === 'folder'
    ? `${CLOUD_DOCS_API_PATH}/folders/${encodeURIComponent(input.id)}`
    : `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(input.id)}`;
  return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<{ ok: true; deletedFolderIds?: string[] }>(creds, 'DELETE', path));
}

export async function cloudDocShareClient(
  creds: CloudDocsHttpCredentials,
  input: {
    action: 'list' | 'list_teams' | 'grant' | 'revoke';
    targetKind?: CloudDocShareTargetKind;
    targetId?: string;
    shareId?: string;
    shareMode?: CloudDocShareMode;
    targetTeamId?: string;
    targetUserId?: string;
    targetUsername?: string;
    role?: CloudDocShareRole;
    allowDownload?: boolean;
  },
): Promise<CloudDocsClientResult<{
  shares?: CloudDocShareRecord[];
  teams?: CloudDocTeamOption[];
  share?: CloudDocShareRecord;
  ok?: boolean;
}>> {
  if (input.action === 'list_teams') {
    return cloudDocsRequest<{ teams: CloudDocTeamOption[] }>(creds, 'GET', `${CLOUD_DOCS_API_PATH}/teams`);
  }
  if (input.action === 'list') {
    const kind = input.targetKind ?? 'doc';
    const targetId = input.targetId?.trim() ?? '';
    if (!targetId) {
      return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'targetId is required for list' };
    }
    return cloudDocsRequest<{ shares: CloudDocShareRecord[] }>(
      creds,
      'GET',
      `${CLOUD_DOCS_API_PATH}/shares/${encodeURIComponent(kind)}/${encodeURIComponent(targetId)}`,
    );
  }
  if (input.action === 'revoke') {
    const shareId = input.shareId?.trim() ?? '';
    if (!shareId) {
      return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'shareId is required for revoke' };
    }
    return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<{ ok: true }>(
      creds,
      'DELETE',
      `${CLOUD_DOCS_API_PATH}/shares/${encodeURIComponent(shareId)}`,
    ));
  }
  const targetId = input.targetId?.trim() ?? '';
  if (!targetId || !input.shareMode || !input.role) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'targetId, shareMode, and role are required for grant',
    };
  }
  return invalidateCacheOnWriteOk(creds.serverId, cloudDocsRequest<{ share: CloudDocShareRecord }>(creds, 'POST', `${CLOUD_DOCS_API_PATH}/shares`, {
    targetKind: input.targetKind ?? 'doc',
    targetId,
    shareMode: input.shareMode,
    ...(input.targetTeamId !== undefined ? { targetTeamId: input.targetTeamId } : {}),
    ...(input.targetUserId !== undefined ? { targetUserId: input.targetUserId } : {}),
    ...(input.targetUsername !== undefined ? { targetUsername: input.targetUsername } : {}),
    role: input.role,
    ...(input.allowDownload !== undefined ? { allowDownload: input.allowDownload } : {}),
  }));
}

export async function cloudDocSearchClient(
  creds: CloudDocsHttpCredentials,
  input: CloudDocSearchRequest,
): Promise<CloudDocsClientResult<CloudDocSearchResponse>> {
  return cloudDocsRequest<CloudDocSearchResponse>(creds, 'POST', CLOUD_DOC_SEARCH_API_PATH, {
    query: input.query,
    ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.maxChunksPerDoc !== undefined ? { maxChunksPerDoc: input.maxChunksPerDoc } : {}),
  });
}

export async function cloudDocIndexStatusClient(
  creds: CloudDocsHttpCredentials,
  input?: { folderId?: string | null },
): Promise<CloudDocsClientResult<CloudDocIndexStatusSummary>> {
  const qs = new URLSearchParams();
  if (input?.folderId) {
    qs.set('folderId', input.folderId);
  }
  const path = qs.toString()
    ? `${CLOUD_DOC_INDEX_STATUS_API_PATH}?${qs.toString()}`
    : CLOUD_DOC_INDEX_STATUS_API_PATH;
  return cloudDocsRequest<CloudDocIndexStatusSummary>(creds, 'GET', path);
}

export async function cloudDocReindexClient(
  creds: CloudDocsHttpCredentials,
  input: { docId?: string; folderId?: string; force?: boolean; limit?: number },
): Promise<CloudDocsClientResult<CloudDocReindexResponse>> {
  if (input.docId) {
    return cloudDocsRequest<CloudDocReindexResponse>(
      creds,
      'POST',
      buildCloudDocReindexPath(input.docId),
      { ...(input.force !== undefined ? { force: input.force } : {}) },
    );
  }
  const folderKey = input.folderId?.trim() || CLOUD_DOC_ROOT_FOLDER_KEY;
  return cloudDocsRequest<CloudDocReindexResponse>(
    creds,
    'POST',
    buildCloudDocFolderReindexPath(folderKey),
    {
      ...(input.force !== undefined ? { force: input.force } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    },
  );
}

export async function cloudDocWikiIndexClient(
  creds: CloudDocsHttpCredentials,
  input: { folderId?: string | null } & CloudDocWikiIndexRequest,
): Promise<CloudDocsClientResult<CloudDocWikiIndexResponse>> {
  const folderKey = input.folderId?.trim() || CLOUD_DOC_ROOT_FOLDER_KEY;
  return invalidateCacheOnWriteOk(
    creds.serverId,
    cloudDocsRequest<CloudDocWikiIndexResponse>(
      creds,
      'POST',
      buildCloudDocFolderWikiIndexPath(folderKey),
      { ...(input.name !== undefined ? { name: input.name } : {}) },
    ),
  );
}
