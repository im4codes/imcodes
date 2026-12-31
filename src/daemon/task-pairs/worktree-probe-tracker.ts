import { AsyncLocalStorage } from 'node:async_hooks';

const probesByPair = new Map<string, Set<Promise<unknown>>>();
const cleanupDepthByPair = new Map<string, number>();
const cleanupTailByPair = new Map<string, Promise<void>>();
const activeCleanupTokens = new AsyncLocalStorage<Map<string, { active: boolean }>>();

export interface TaskPairWorktreeProbeTestHooks {
  onDrainWait?: (project: string, taskId: string) => void;
  onCleanupQueueWait?: (project: string, taskId: string) => void;
}

let testHooks: TaskPairWorktreeProbeTestHooks | undefined;

export function setTaskPairWorktreeProbeHooksForTests(
  hooks: TaskPairWorktreeProbeTestHooks | undefined,
): void {
  testHooks = hooks;
}

function pairProbeKey(project: string, taskId: string): string {
  return `${project}\0${taskId}`;
}

/**
 * Mark a pair's workspace as entering strip/release cleanup so newly scheduled
 * advisory probes (`integration-drift`, `scheduler` refresh) defer instead of
 * spawning `git -C <worktree>` while `lsof`/`/proc` checks run.
 */
export function beginTaskPairWorkspaceCleanup(project: string, taskId: string): () => void {
  const key = pairProbeKey(project, taskId);
  cleanupDepthByPair.set(key, (cleanupDepthByPair.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (cleanupDepthByPair.get(key) ?? 1) - 1;
    if (next <= 0) cleanupDepthByPair.delete(key);
    else cleanupDepthByPair.set(key, next);
  };
}

export function isTaskPairWorkspaceCleanupActive(project: string, taskId: string): boolean {
  return (cleanupDepthByPair.get(pairProbeKey(project, taskId)) ?? 0) > 0;
}

/**
 * Track a daemon-owned advisory git probe scoped to `(project, taskId)` so
 * terminal workspace cleanup can drain it before running `lsof` / `/proc`
 * active-process checks. Returned promise preserves caller semantics while the
 * internal tracker entry never rejects and always self-cleans on settle.
 */
export function trackTaskPairWorktreeProbe<T>(
  project: string,
  taskId: string,
  promise: Promise<T>,
): Promise<T> {
  const key = pairProbeKey(project, taskId);
  let active = probesByPair.get(key);
  if (!active) {
    active = new Set();
    probesByPair.set(key, active);
  }
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  active.add(settled);
  void settled.finally(() => {
    const current = probesByPair.get(key);
    if (!current) return;
    current.delete(settled);
    if (current.size === 0) probesByPair.delete(key);
  });
  return promise;
}

/**
 * Drain all currently in-flight worktree probes for `(project, taskId)` in a
 * loop so chained follow-up probes (`refresh -> rewrite check -> rebase warn`)
 * settle before workspace stripping or removal scans for active processes.
 * Never call from inside a tracked probe itself.
 */
export async function awaitTaskPairWorktreeProbes(
  project: string,
  taskId: string,
): Promise<void> {
  const key = pairProbeKey(project, taskId);
  while (true) {
    const active = probesByPair.get(key);
    if (!active || active.size === 0) return;
    testHooks?.onDrainWait?.(project, taskId);
    await Promise.all([...active]);
  }
}

/**
 * Serialize cleanup admission per `(project, taskId)` with a FIFO async mutex,
 * drain all in-flight advisory probes for the pair, execute `fn`, and release
 * admission on exit. Re-entrant via a scoped `AsyncLocalStorage` token for
 * nested cleanup helpers (`#cleanupClosedWorkspace` -> `#stripClosedWorkspace`
 * / `#releaseEndedWorkspace`); tokens are invalidated in `finally` so detached
 * async work cannot bypass the mutex after the outer cleanup exits.
 */
export async function runWithTaskPairWorkspaceCleanup<T>(
  project: string,
  taskId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = pairProbeKey(project, taskId);
  const held = activeCleanupTokens.getStore();
  if (held?.get(key)?.active) {
    const release = beginTaskPairWorkspaceCleanup(project, taskId);
    try {
      await awaitTaskPairWorktreeProbes(project, taskId);
      return await fn();
    } finally {
      release();
    }
  }
  // Keep cleanup depth elevated before waiting on `prev` so advisory probes
  // cannot slip in during lock handoff between queued cleanups.
  const release = beginTaskPairWorkspaceCleanup(project, taskId);
  const prev = cleanupTailByPair.get(key);
  let unlock!: () => void;
  const tail = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  cleanupTailByPair.set(key, tail);
  const token = { active: true };
  const nextHeld = new Map(held);
  nextHeld.set(key, token);
  try {
    if (prev) {
      testHooks?.onCleanupQueueWait?.(project, taskId);
      await prev;
    }
    return await activeCleanupTokens.run(nextHeld, async () => {
      await awaitTaskPairWorktreeProbes(project, taskId);
      return await fn();
    });
  } finally {
    token.active = false;
    release();
    unlock();
    if (cleanupTailByPair.get(key) === tail) cleanupTailByPair.delete(key);
  }
}

export function resetTaskPairWorktreeProbesForTests(): void {
  probesByPair.clear();
  cleanupDepthByPair.clear();
  cleanupTailByPair.clear();
  testHooks = undefined;
}
