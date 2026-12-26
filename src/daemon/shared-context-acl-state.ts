import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { projectionOwnerCache } from './memory-projection-owner-cache.js';
import { invalidateCloudSkillDocsIndexCache } from './cloud-docs-mcp-client.js';
import { isRealImcodesPath, isUnderTestRunner, assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';

export const SHARED_CONTEXT_ACL_INVALIDATED_EVENT = 'shared_context.acl_invalidated';

const SHARED_MEMORY_SCOPES = new Set(['project_shared', 'workspace_shared', 'org_shared']);

export function isEnterpriseSharedScope(scope: string | undefined | null): boolean {
  return typeof scope === 'string' && SHARED_MEMORY_SCOPES.has(scope);
}

export interface AclEpochSelector {
  actorUserId?: string;
  scope?: string;
  enterpriseId?: string | null;
}

export interface AclInvalidationMeta {
  serverAclEpoch?: number;
  reconnectOnly?: boolean;
}

let currentAclEpoch = 0;
let globalServerAclEpochWatermark = 0;
const scopedAclEpochs = new Map<string, number>();
const scopedServerWatermarks = new Map<string, { selector: AclEpochSelector; epoch: number }>();
const inflightByScopeKey = new Map<string, Set<AbortController>>();
const globalInflightControllers = new Set<AbortController>();
let aclInvalidationListeners = new Set<(epoch: number, selector?: AclEpochSelector, meta?: AclInvalidationMeta) => void>();

function scopeBucketKey(selector?: AclEpochSelector): string {
  const actor = selector?.actorUserId?.trim() || '*';
  const scope = selector?.scope?.trim() || '*';
  const ent = selector?.enterpriseId?.trim() || '*';
  return `${actor}|${scope}|${ent}`;
}

function resolveAclEpochDir(): string | null {
  const override = process.env.IMCODES_ACL_EPOCH_DIR?.trim();
  if (override) {
    assertNotRealImcodesPathInTests(override, 'shared-context ACL epoch dir');
    return override;
  }
  const candidate = join(resolveImcodesHome(), 'shared-context-acl-epochs');
  if (isUnderTestRunner() && isRealImcodesPath(candidate)) {
    return null;
  }
  return candidate;
}

function aclEpochFilePath(dir: string, key = '__global__'): string {
  const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
  return join(dir, `${digest}.epoch`);
}

function readExternalAclEpochToken(key = '__global__'): string {
  const dir = resolveAclEpochDir();
  if (!dir) return '';
  try {
    return readFileSync(aclEpochFilePath(dir, key), 'utf8').trim();
  } catch {
    return '';
  }
}

function writeExternalAclEpochToken(key: string, token: string): void {
  const dir = resolveAclEpochDir();
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const target = aclEpochFilePath(dir, key);
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, token, 'utf8');
    try {
      renameSync(tmp, target);
    } catch {
      rmSync(tmp, { force: true });
      writeFileSync(target, token, 'utf8');
    }
  } catch {
    // Best-effort cross-process propagation; in-process epochs always stay authoritative.
  }
}

export function getCrossProcessAclEpochToken(selector?: AclEpochSelector): string {
  const extGlobal = readExternalAclEpochToken('__global__');
  const actor = selector?.actorUserId?.trim();
  const scope = selector?.scope?.trim();
  const ent = selector?.enterpriseId?.trim();
  const extActor = actor ? readExternalAclEpochToken(`actor:${actor}`) : '';
  const extScope = scope ? readExternalAclEpochToken(`scope:${scope}`) : '';
  const extEnt = ent ? readExternalAclEpochToken(`ent:${ent}`) : '';
  return `${currentAclEpoch}:${getScopedAclEpoch(selector)}:${extGlobal}:${extActor}:${extScope}:${extEnt}`;
}

export function onCrossProcessAclEpochChanged(
  listener: () => void,
  selectorOrGetter?: AclEpochSelector | (() => AclEpochSelector | undefined),
): () => void {
  const dir = resolveAclEpochDir();
  if (!dir) return () => {};
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return () => {};
  }
  const resolveSel = (): AclEpochSelector | undefined => (
    typeof selectorOrGetter === 'function' ? selectorOrGetter() : selectorOrGetter
  );
  let watcher: FSWatcher | null = null;
  let lastToken = getCrossProcessAclEpochToken(resolveSel());
  const notifyIfChanged = () => {
    const sel = resolveSel();
    const nextToken = getCrossProcessAclEpochToken(sel);
    if (nextToken === lastToken) return;
    lastToken = nextToken;
    // Only bump global currentAclEpoch when global file itself changed; scoped updates stay partitioned.
    if (!sel?.actorUserId && !sel?.scope && !sel?.enterpriseId) {
      currentAclEpoch += 1;
    } else if (sel.actorUserId) {
      const k = scopeBucketKey({ actorUserId: sel.actorUserId.trim() });
      scopedAclEpochs.set(k, (scopedAclEpochs.get(k) ?? 0) + 1);
    }
    try {
      listener();
    } catch {
      // Ignore listener failure
    }
  };
  if (process.platform === 'darwin') {
    // On Darwin, ANY directory fs.watch(dir) triggers libuv uv__fsevents_init() and can block
    // close() synchronously in FSEventStreamStop(). Synchronous checkDiskChange() already guards
    // every request with 0ms staleness; keep this background notification via unref'd polling.
    const pollTimer = setInterval(() => {
      notifyIfChanged();
    }, 250);
    pollTimer.unref?.();
    return () => {
      clearInterval(pollTimer);
    };
  }
  try {
    watcher = watch(dir, { persistent: false }, () => {
      notifyIfChanged();
    });
  } catch {
    return () => {};
  }
  return () => {
    try {
      watcher?.close();
    } catch {
      // Ignore close failure
    }
  };
}

function getScopedAclEpoch(selector?: AclEpochSelector): number {
  if (!selector?.actorUserId && !selector?.scope && !selector?.enterpriseId) {
    return 0;
  }
  const actor = selector.actorUserId?.trim();
  const scope = selector.scope?.trim();
  const ent = selector.enterpriseId?.trim();
  const actors = actor ? [actor, '*'] : ['*'];
  const scopes = scope ? [scope, '*'] : ['*'];
  const ents = ent ? [ent, '*'] : ['*'];
  let sum = 0;
  for (const a of actors) {
    for (const s of scopes) {
      for (const e of ents) {
        if (a === '*' && s === '*' && e === '*') continue;
        sum += scopedAclEpochs.get(`${a}|${s}|${e}`) ?? 0;
      }
    }
  }
  return sum;
}

export function getSharedMemoryAclEpoch(selector?: AclEpochSelector): number {
  return currentAclEpoch + getScopedAclEpoch(selector);
}

function selectorsOverlapInAclState(a?: AclEpochSelector, b?: AclEpochSelector): boolean {
  const actorA = a?.actorUserId?.trim() || undefined;
  const scopeA = a?.scope?.trim() || undefined;
  const entA = a?.enterpriseId?.trim() || undefined;
  const actorB = b?.actorUserId?.trim() || undefined;
  const scopeB = b?.scope?.trim() || undefined;
  const entB = b?.enterpriseId?.trim() || undefined;
  if ((!actorA && !scopeA && !entA) || (!actorB && !scopeB && !entB)) return true;
  if (actorA && actorB && actorA !== actorB) return false;
  if (scopeA && scopeB && scopeA !== scopeB) return false;
  if (entA && entB && entA !== entB) return false;
  return true;
}

export function getKnownServerAclEpochWatermark(selector?: AclEpochSelector): number {
  let maxEpoch = globalServerAclEpochWatermark;
  const hasSelector = Boolean(selector?.actorUserId?.trim() || selector?.scope?.trim() || selector?.enterpriseId?.trim());
  if (!hasSelector) return maxEpoch;
  for (const entry of scopedServerWatermarks.values()) {
    if (selectorsOverlapInAclState(selector, entry.selector) && entry.epoch > maxEpoch) {
      maxEpoch = entry.epoch;
    }
  }
  return maxEpoch;
}

export function onSharedMemoryAclInvalidated(
  listener: (epoch: number, selector?: AclEpochSelector, meta?: AclInvalidationMeta) => void,
): () => void {
  aclInvalidationListeners.add(listener);
  return () => {
    aclInvalidationListeners.delete(listener);
  };
}

function abortControllerSet(set: Set<AbortController> | undefined): void {
  if (!set) return;
  for (const controller of set) {
    try {
      controller.abort(new Error('acl_invalidated'));
    } catch {
      // Ignore abort errors
    }
  }
  set.clear();
}

export function invalidateSharedMemoryAcl(
  nextEpoch?: number,
  selector?: AclEpochSelector,
  options?: { reconnectOnly?: boolean },
): number {
  const actor = selector?.actorUserId?.trim();
  const scope = selector?.scope?.trim();
  const ent = selector?.enterpriseId?.trim();
  const hasScopedSelector = Boolean(actor || scope || ent);
  const explicitServerEpoch = !options?.reconnectOnly && typeof nextEpoch === 'number' && Number.isFinite(nextEpoch)
    ? Math.trunc(nextEpoch)
    : undefined;

  if (hasScopedSelector) {
    const normalizedSelector: AclEpochSelector = {
      ...(actor ? { actorUserId: actor } : {}),
      ...(scope ? { scope } : {}),
      ...(ent ? { enterpriseId: ent } : {}),
    };
    const exactBucket = scopeBucketKey(normalizedSelector);
    scopedAclEpochs.set(exactBucket, (scopedAclEpochs.get(exactBucket) ?? 0) + 1);
    if (explicitServerEpoch !== undefined) {
      const prev = scopedServerWatermarks.get(exactBucket);
      scopedServerWatermarks.set(exactBucket, {
        selector: normalizedSelector,
        epoch: prev ? Math.max(prev.epoch, explicitServerEpoch) : explicitServerEpoch,
      });
    }
    // Abort ALL in-flight controllers whose (actor, scope, enterpriseId) matches the selector.
    for (const [key, controllers] of inflightByScopeKey.entries()) {
      const [kActor, kScope, kEnt] = key.split('|');
      if (
        (!actor || kActor === actor || kActor === '*')
        && (!scope || kScope === scope || kScope === '*')
        && (!ent || kEnt === ent || kEnt === '*')
      ) {
        abortControllerSet(controllers);
      }
    }
    if (actor) {
      writeExternalAclEpochToken(`actor:${actor}`, `${Date.now()}-${randomUUID()}`);
    } else if (scope) {
      writeExternalAclEpochToken(`scope:${scope}`, `${Date.now()}-${randomUUID()}`);
    } else if (ent) {
      writeExternalAclEpochToken(`ent:${ent}`, `${Date.now()}-${randomUUID()}`);
    } else {
      writeExternalAclEpochToken('__global__', `${Date.now()}-${randomUUID()}`);
    }
  } else {
    currentAclEpoch = explicitServerEpoch !== undefined && explicitServerEpoch > currentAclEpoch
      ? explicitServerEpoch
      : currentAclEpoch + 1;
    if (explicitServerEpoch !== undefined && explicitServerEpoch > globalServerAclEpochWatermark) {
      globalServerAclEpochWatermark = explicitServerEpoch;
    }
    abortControllerSet(globalInflightControllers);
    for (const controllers of inflightByScopeKey.values()) {
      abortControllerSet(controllers);
    }
    inflightByScopeKey.clear();
    writeExternalAclEpochToken('__global__', `${currentAclEpoch}-${Date.now()}-${randomUUID()}`);
  }

  projectionOwnerCache.clear();
  invalidateCloudSkillDocsIndexCache();
  const effectiveEpoch = getSharedMemoryAclEpoch(selector);
  const meta: AclInvalidationMeta | undefined =
    explicitServerEpoch !== undefined || options?.reconnectOnly
      ? {
          ...(explicitServerEpoch !== undefined ? { serverAclEpoch: explicitServerEpoch } : {}),
          ...(options?.reconnectOnly ? { reconnectOnly: true } : {}),
        }
      : undefined;
  for (const listener of aclInvalidationListeners) {
    try {
      listener(effectiveEpoch, selector, meta);
    } catch {
      // Ignore listener failures
    }
  }
  return effectiveEpoch;
}

/**
 * Invalidate local runtime snapshots & overlays during WebSocket reconnect without
 * advancing the known server ACL epoch watermark.
 */
export function invalidateSharedMemoryAclForReconnect(): number {
  return invalidateSharedMemoryAcl(undefined, undefined, { reconnectOnly: true });
}

export function createSharedMemoryAclSignal(
  parentSignalOrSelector?: AbortSignal | (AclEpochSelector & { parentSignal?: AbortSignal }),
  maybeSelector?: AclEpochSelector,
): {
  epoch: number;
  signal: AbortSignal;
  cleanup: () => void;
} {
  const parentSignal = parentSignalOrSelector && 'aborted' in parentSignalOrSelector
    ? parentSignalOrSelector
    : parentSignalOrSelector && 'parentSignal' in parentSignalOrSelector
      ? parentSignalOrSelector.parentSignal
      : undefined;
  const selector = parentSignalOrSelector && !('aborted' in parentSignalOrSelector)
    ? parentSignalOrSelector
    : maybeSelector;
  const epoch = getSharedMemoryAclEpoch(selector);
  const controller = new AbortController();
  const bucketKey = selector ? scopeBucketKey(selector) : null;
  if (bucketKey) {
    let set = inflightByScopeKey.get(bucketKey);
    if (!set) {
      set = new Set();
      inflightByScopeKey.set(bucketKey, set);
    }
    set.add(controller);
  } else {
    globalInflightControllers.add(controller);
  }

  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const cleanup = () => {
    if (bucketKey) {
      inflightByScopeKey.get(bucketKey)?.delete(controller);
    } else {
      globalInflightControllers.delete(controller);
    }
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  };

  return { epoch, signal: controller.signal, cleanup };
}

export function __resetSharedMemoryAclStateForTests(): void {
  currentAclEpoch = 0;
  globalServerAclEpochWatermark = 0;
  scopedAclEpochs.clear();
  scopedServerWatermarks.clear();
  abortControllerSet(globalInflightControllers);
  for (const controllers of inflightByScopeKey.values()) {
    abortControllerSet(controllers);
  }
  inflightByScopeKey.clear();
  aclInvalidationListeners = new Set();
}
