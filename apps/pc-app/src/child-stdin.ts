/**
 * Shared helpers for guarding and writing to child-process `stdin` pipes without letting
 * asynchronous `EPIPE` / `ERR_STREAM_DESTROYED` events crash the Electron main process.
 */

export interface ChildStdinGuardable {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  end?: () => unknown;
  destroyed?: boolean;
  writableEnded?: boolean;
}

export interface ChildStdinLike<TData extends string | Uint8Array = string | Uint8Array>
  extends ChildStdinGuardable {
  write: (data: TData) => unknown;
}

const guardedStdins = new WeakSet<object>();

/**
 * Idempotently attach a no-op `'error'` listener to a child process stdin stream so
 * asynchronous broken-pipe errors emitted after `write()`/`end()` never throw uncaught.
 */
export function guardChildStdin(stdin: ChildStdinGuardable | null | undefined): void {
  if (!stdin || typeof stdin !== 'object') return;
  if (guardedStdins.has(stdin)) return;
  if (typeof stdin.on !== 'function') return;
  guardedStdins.add(stdin);
  try {
    stdin.on('error', () => {
      // Swallow async broken-pipe / destroyed-stream errors emitted during teardown.
    });
  } catch {
    // Ignore non-standard test doubles whose `.on` throws.
  }
}

/**
 * Guard and write to a child process stdin stream while preserving the 1-argument
 * `stdin.write(data)` signature expected by Node streams and existing unit-test spies.
 */
export function safeWriteChildStdin<TData extends string | Uint8Array>(
  stdin: ChildStdinLike<TData> | null | undefined,
  data: TData,
  opts?: { end?: boolean; onError?: (err: unknown) => void },
): boolean {
  if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
  guardChildStdin(stdin);
  try {
    stdin.write(data);
    if (opts?.end && !stdin.destroyed && !stdin.writableEnded) {
      stdin.end?.();
    }
    return true;
  } catch (err) {
    opts?.onError?.(err);
    return false;
  }
}

/**
 * Guard and end a child process stdin stream safely, ignoring already-closed pipes.
 */
export function safeEndChildStdin(stdin: ChildStdinGuardable | null | undefined): void {
  if (!stdin || stdin.destroyed || stdin.writableEnded) return;
  guardChildStdin(stdin);
  try {
    stdin.end?.();
  } catch {
    // Ignore teardown errors on already-closed stdin.
  }
}
