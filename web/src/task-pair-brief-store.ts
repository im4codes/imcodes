/**
 * On-demand pair briefs.
 *
 * Console snapshot rows carry only a `briefRevision` (a content hash), never the
 * brief text. The text is requested when a viewer actually opens or copies it
 * and cached here BY REVISION: equal revision means equal text, so the cache
 * needs no scoping or invalidation, and a re-sent snapshot or a pair delta that
 * does not touch the brief costs nothing.
 */

import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './stores/auth-scope.js';

/** Bound the cache; briefs are a few KB, this is only a safety net. */
const MAX_CACHED_BRIEFS = 256;
/** An unanswered request (older daemon, dropped frame) becomes a visible, retryable failure. */
export const TASK_PAIR_BRIEF_REQUEST_TIMEOUT_MS = 10_000;

export type TaskPairBriefStatus = 'cached' | 'loading' | 'failed' | 'idle';

type PendingBriefRequest = {
  taskId: string;
  revision: string;
  scopeKey: string;
  seq: number;
  timer: ReturnType<typeof setTimeout>;
};

const cache = new Map<string, string>();
const inflight = new Map<string, PendingBriefRequest>();
const failed = new Set<string>();
const listeners = new Set<() => void>();
let requester: ((taskId: string) => void) | null = null;
let version = 0;
let requestSeq = 0;
let storeGeneration = 0;
let authCleanupRegistered = false;

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearTaskPairBriefStore);
}

function scopedRevisionKey(revision: string): string {
  return `${getCurrentAuthScopeKey()}\0${revision}`;
}

function inflightKey(taskId: string, revision: string, scopeKey = getCurrentAuthScopeKey()): string {
  return `${scopeKey}\0${taskId}\0${revision}`;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

/** Monotonic; changes whenever any brief state changes (for cheap subscriptions). */
export function taskPairBriefStoreVersion(): number {
  return version;
}

export function subscribeTaskPairBriefs(listener: () => void): () => void {
  ensureAuthCleanup();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * The controller that owns the daemon's current subscription registers itself:
 * the daemon answers only for the newest subscription of a scope, so requests
 * go through whichever subscription was started last. Returns an unregister.
 */
export function setTaskPairBriefRequester(next: (taskId: string) => void): () => void {
  ensureAuthCleanup();
  requester = next;
  return () => { if (requester === next) requester = null; };
}

export function getCachedTaskPairBrief(revision: string): string | undefined {
  ensureAuthCleanup();
  const key = scopedRevisionKey(revision);
  const brief = cache.get(key);
  if (brief === undefined) return undefined;
  // Refresh recency so the newest-used briefs survive eviction.
  cache.delete(key);
  cache.set(key, brief);
  return brief;
}

export function taskPairBriefStatus(revision: string): TaskPairBriefStatus {
  ensureAuthCleanup();
  const key = scopedRevisionKey(revision);
  if (cache.has(key)) return 'cached';
  const scopeKey = getCurrentAuthScopeKey();
  for (const entry of inflight.values()) {
    if (entry.scopeKey === scopeKey && entry.revision === revision) return 'loading';
  }
  if (failed.has(key)) return 'failed';
  return 'idle';
}

/** Ask the daemon for a pair's brief unless it is cached or already requested. */
export function requestTaskPairBrief(taskId: string, revision: string): void {
  ensureAuthCleanup();
  const scopeKey = getCurrentAuthScopeKey();
  const revKey = `${scopeKey}\0${revision}`;
  if (cache.has(revKey)) return;
  const key = inflightKey(taskId, revision, scopeKey);
  if (inflight.has(key)) return;
  failed.delete(revKey);
  if (!requester) {
    failed.add(revKey);
    notify();
    return;
  }
  const seq = ++requestSeq;
  const startGen = storeGeneration;
  const entry: PendingBriefRequest = {
    taskId,
    revision,
    scopeKey,
    seq,
    timer: setTimeout(() => {
      if (storeGeneration !== startGen || inflight.get(key) !== entry) return;
      inflight.delete(key);
      failed.add(revKey);
      notify();
    }, TASK_PAIR_BRIEF_REQUEST_TIMEOUT_MS),
  };
  inflight.set(key, entry);
  requester(taskId);
  notify();
}

/** A BRIEF_RESPONSE arrived. `briefRevision`/`brief` are null when the pair has no brief any more. */
export function receiveTaskPairBrief(taskId: string, briefRevision: string | null, brief: string | null): void {
  ensureAuthCleanup();
  const scopeKey = getCurrentAuthScopeKey();
  if (briefRevision !== null && brief !== null) {
    const revKey = `${scopeKey}\0${briefRevision}`;
    cache.delete(revKey);
    cache.set(revKey, brief);
    failed.delete(revKey);
    while (cache.size > MAX_CACHED_BRIEFS) cache.delete(cache.keys().next().value as string);

    const exactKey = inflightKey(taskId, briefRevision, scopeKey);
    const matched = inflight.get(exactKey);
    if (matched) {
      clearTimeout(matched.timer);
      inflight.delete(exactKey);
      // Fail older concurrent revisions for the same taskId once the daemon's
      // current revision arrives, while keeping newer revisions (seq > matched.seq) loading.
      for (const [key, pending] of inflight.entries()) {
        if (pending.scopeKey === scopeKey && pending.taskId === taskId && pending.seq < matched.seq) {
          clearTimeout(pending.timer);
          inflight.delete(key);
          failed.add(`${scopeKey}\0${pending.revision}`);
        }
      }
    }
  } else {
    for (const [key, pending] of inflight.entries()) {
      if (pending.scopeKey === scopeKey && pending.taskId === taskId) {
        clearTimeout(pending.timer);
        inflight.delete(key);
        failed.add(`${scopeKey}\0${pending.revision}`);
      }
    }
  }
  notify();
}

/** Clear cached/pending briefs on logout or account switch. */
export function clearTaskPairBriefStore(): void {
  storeGeneration += 1;
  for (const entry of inflight.values()) clearTimeout(entry.timer);
  inflight.clear();
  cache.clear();
  failed.clear();
  notify();
}

/** Test seam: drop every cached/pending brief and the requester. */
export function resetTaskPairBriefStoreForTests(): void {
  storeGeneration += 1;
  for (const entry of inflight.values()) clearTimeout(entry.timer);
  inflight.clear();
  cache.clear();
  failed.clear();
  requester = null;
  version = 0;
  requestSeq = 0;
  notify();
}
