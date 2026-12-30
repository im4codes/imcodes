const probesByPair = new Map<string, Set<Promise<unknown>>>();

function pairProbeKey(project: string, taskId: string): string {
  return `${project}\0${taskId}`;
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
    await Promise.all([...active]);
  }
}

export function resetTaskPairWorktreeProbesForTests(): void {
  probesByPair.clear();
}
