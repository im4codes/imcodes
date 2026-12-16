/**
 * Shared bounded timeout helpers that always clean up their timer
 * so native bridge IPC and non-transfer API requests never hang indefinitely.
 */
export function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T | Promise<T>,
): Promise<T> {
  if (!promise || typeof (promise as PromiseLike<T>).then !== 'function') {
    return Promise.resolve(promise);
  }
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // Prevent late unhandled rejection if the underlying bridge promise rejects after timeout.
      Promise.resolve(promise).catch(() => {});
      try {
        Promise.resolve(onTimeout()).then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
