import nodePath from 'node:path';

interface FsMutationLockEntry {
  paths: string[];
  done: Promise<void>;
}

const fsMutationLockEntries: FsMutationLockEntry[] = [];

export function fsPathContainsOrEquals(rootPath: string, candidatePath: string): boolean {
  const root = nodePath.resolve(rootPath);
  const candidate = nodePath.resolve(candidatePath);
  if (root === candidate) return true;
  const rel = nodePath.relative(root, candidate);
  if (rel === '') return true;
  return !nodePath.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${nodePath.sep}`);
}

export function fsPathsIntersect(pathsA: readonly string[], pathsB: readonly string[]): boolean {
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (fsPathContainsOrEquals(a, b) || fsPathContainsOrEquals(b, a)) return true;
    }
  }
  return false;
}

/**
 * Serialize overlapping filesystem operations across equal, ancestor, and descendant paths
 * using a strict-DAG barrier (only waits on intersecting ops registered earlier) while
 * allowing disjoint paths to run in parallel.
 */
export async function withFsPathsMutationLock<T>(targetPaths: readonly string[], fn: () => Promise<T>): Promise<T> {
  const paths = [...new Set(targetPaths.map((p) => nodePath.resolve(p)))];
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entry: FsMutationLockEntry = { paths, done };
  const blockers = fsMutationLockEntries
    .filter((existing) => fsPathsIntersect(existing.paths, paths))
    .map((existing) => existing.done);
  fsMutationLockEntries.push(entry);
  try {
    if (blockers.length > 0) {
      await Promise.all(blockers);
    }
    return await fn();
  } finally {
    const idx = fsMutationLockEntries.indexOf(entry);
    if (idx >= 0) fsMutationLockEntries.splice(idx, 1);
    release();
  }
}
