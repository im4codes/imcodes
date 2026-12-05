const cloudDocCommitLocks = new Map<string, Promise<void>>();
export async function lockCloudDocCommit<T>(docId: string, fn: () => Promise<T>): Promise<T> {
  const prev = cloudDocCommitLocks.get(docId) ?? Promise.resolve();
  let releaseNext!: () => void;
  const next = new Promise<void>((resolve) => { releaseNext = resolve; });
  const queued = prev.then(() => next);
  cloudDocCommitLocks.set(docId, queued);
  await prev;
  try {
    return await fn();
  } finally {
    releaseNext();
    if (cloudDocCommitLocks.get(docId) === queued) {
      cloudDocCommitLocks.delete(docId);
    }
  }
}
