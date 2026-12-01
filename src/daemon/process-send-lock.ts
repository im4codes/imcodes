/**
 * Shared per-session process stdin mutex so initial-context injection, peer-audit
 * injection, handoff injection, and ordinary session sends serialize without
 * introducing module-link cycles on `command-handler.ts` or `tmux.ts`.
 */
class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async acquire(): Promise<() => void> {
    return new Promise<() => void>((resolve) => {
      const tryLock = () => {
        if (!this.locked) {
          this.locked = true;
          resolve(() => this.release());
        } else {
          this.queue.push(tryLock);
        }
      };
      tryLock();
    });
  }

  private release(): void {
    this.locked = false;
    const next = this.queue.shift();
    if (next) next();
  }
}

const sessionMutexes = new Map<string, AsyncMutex>();

export function getProcessSessionSendMutex(sessionName: string): AsyncMutex {
  let mutex = sessionMutexes.get(sessionName);
  if (!mutex) {
    mutex = new AsyncMutex();
    sessionMutexes.set(sessionName, mutex);
  }
  return mutex;
}

export async function runWithProcessSessionSendLock<T>(sessionName: string, fn: () => Promise<T>): Promise<T> {
  const release = await getProcessSessionSendMutex(sessionName).acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}
