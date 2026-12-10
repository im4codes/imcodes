import { Worker, type WorkerOptions } from 'node:worker_threads';

const WORKER_INVALID_VALUE_FLAGS = new Set([
  '--max-old-space-size',
  '--max-old-space-size-percentage',
  '--max-semi-space-size',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
  '--inspect-wait',
  '--debug-port',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--diagnostic-dir',
  '--redirect-warnings',
  '--title',
  '-e',
  '--eval',
  '-p',
  '--print',
]);

const WORKER_INVALID_BARE_FLAGS = new Set([
  '--cpu-prof',
  '--heap-prof',
  '--prof',
  '-c',
  '--check',
  '-i',
  '--interactive',
]);

const WORKER_INVALID_PREFIXES = [
  '--max-old-space-size',
  '--max-semi-space-size',
  '--inspect',
  '--cpu-prof',
  '--heap-prof',
  '--heapsnapshot',
];

function isInvalidWorkerFlagName(flag: string): boolean {
  if (WORKER_INVALID_VALUE_FLAGS.has(flag) || WORKER_INVALID_BARE_FLAGS.has(flag)) return true;
  return WORKER_INVALID_PREFIXES.some((prefix) => flag.startsWith(prefix));
}

function takesOptionalOrRequiredValue(flag: string): boolean {
  if (WORKER_INVALID_VALUE_FLAGS.has(flag)) return true;
  return (
    flag.startsWith('--max-old-space-size')
    || flag.startsWith('--max-semi-space-size')
    || flag.startsWith('--inspect')
    || flag.startsWith('--cpu-prof-')
    || flag.startsWith('--heap-prof-')
    || flag.startsWith('--heapsnapshot-')
  );
}

/**
 * Strip Node.js process-global CLI flags (e.g. `--max-old-space-size`, `--inspect`, `-e`)
 * that `worker_threads.Worker` rejects with `ERR_WORKER_INVALID_EXEC_ARGV`, while
 * preserving loader/condition/warning flags and appending `extra` without duplicates.
 */
export function sanitizeWorkerExecArgv(
  execArgv: readonly string[],
  extra: readonly string[] = [],
): string[] {
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i]!;
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (isInvalidWorkerFlagName(flagName)) {
      if (eqIdx === -1 && takesOptionalOrRequiredValue(flagName) && i + 1 < execArgv.length && !execArgv[i + 1]!.startsWith('-')) {
        i += 1;
      }
      continue;
    }
    out.push(arg);
  }
  for (const arg of extra) {
    if (!out.includes(arg)) {
      out.push(arg);
    }
  }
  return out;
}

/**
 * Spawn a `Worker` using sanitized `process.execArgv` plus optional `extraExecArgv`.
 * If Node still throws `ERR_WORKER_INVALID_EXEC_ARGV` for an unexpected flag,
 * retries once with only `extraExecArgv` (or default inheritance when empty).
 */
export function spawnWorkerWithSafeExecArgv(
  filename: URL | string,
  options: WorkerOptions,
  extraExecArgv: readonly string[] = [],
): Worker {
  const execArgv = sanitizeWorkerExecArgv(process.execArgv, extraExecArgv);
  try {
    return new Worker(filename, { ...options, execArgv });
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ERR_WORKER_INVALID_EXEC_ARGV') {
      throw err;
    }
    const fallbackOptions: WorkerOptions = { ...options };
    if (extraExecArgv.length > 0) {
      fallbackOptions.execArgv = [...extraExecArgv];
    } else {
      delete fallbackOptions.execArgv;
    }
    return new Worker(filename, fallbackOptions);
  }
}
