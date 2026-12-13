import type { Writable } from 'node:stream';

export function isBenignPipeCloseError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
}

/**
 * Attach an `error` listener to a short-lived child process `stdin` stream BEFORE
 * writing/ending it. Expected broken-pipe errors (`EPIPE` / `ERR_STREAM_DESTROYED`)
 * when a child exits before draining stdin are ignored so the child exit/close
 * handler remains responsible for status and stderr reporting, while unexpected
 * stream errors are forwarded to `onUnexpectedError`.
 */
export function attachPipeStdinErrorHandler(
  stdin: Writable | { on?: (event: 'error', listener: (err: Error) => void) => unknown } | null | undefined,
  onUnexpectedError?: (err: Error) => void,
): void {
  if (!stdin || typeof stdin.on !== 'function') return;
  stdin.on('error', (err: Error) => {
    if (isBenignPipeCloseError(err)) return;
    onUnexpectedError?.(err instanceof Error ? err : new Error(String(err)));
  });
}
