const probesByPair = new Map<string, Set<Promise<unknown>>>();
const cleanupDepthByPair = new Map<string, number>();

export interface TaskPairWorktreeProbeTestHooks {
  onDrainWait?: (project: string, taskId: string) => void;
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
 * Enter cleanup admission, drain all in-flight advisory probes for the pair,
 * execute `fn`, and release admission on exit. Re-entrant for nested cleanup
 * helpers (`#cleanupClosedWorkspace` -> `#stripClosedWorkspace` / `#releaseEndedWorkspace`).
 */
export async function runWithTaskPairWorkspaceCleanup<T>(
  project: string,
  taskId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const release = beginTaskPairWorkspaceCleanup(project, taskId);
  try {
    await awaitTaskPairWorktreeProbes(project, taskId);
    return await fn();
  } finally {
    release();
  }
}

export function resetTaskPairWorktreeProbesForTests(): void {
  probesByPair.clear();
  cleanupDepthByPair.clear();
  testHooks = undefined;
}
