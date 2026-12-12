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

function normalizeFlagName(flag: string): string {
  return flag.startsWith('--') ? `--${flag.slice(2).replace(/_/g, '-')}` : flag;
}

function isInvalidWorkerFlagName(flag: string): boolean {
  const normalized = normalizeFlagName(flag);
  if (WORKER_INVALID_VALUE_FLAGS.has(normalized) || WORKER_INVALID_BARE_FLAGS.has(normalized)) return true;
  return WORKER_INVALID_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function takesOptionalOrRequiredValue(flag: string): boolean {
  const normalized = normalizeFlagName(flag);
  if (WORKER_INVALID_VALUE_FLAGS.has(normalized)) return true;
  return (
    normalized.startsWith('--max-old-space-size')
    || normalized.startsWith('--max-semi-space-size')
    || normalized.startsWith('--inspect')
    || normalized.startsWith('--cpu-prof-')
    || normalized.startsWith('--heap-prof-')
    || normalized.startsWith('--heapsnapshot-')
  );
}

function hasEquivalentFlagPair(argv: readonly string[], normalizedFlag: string, value: string): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      if (normalizeFlagName(token.slice(0, eqIdx)) === normalizedFlag && token.slice(eqIdx + 1) === value) {
        return true;
      }
    } else if (
      i + 1 < argv.length
      && normalizeFlagName(token) === normalizedFlag
      && argv[i + 1] === value
    ) {
      return true;
    }
  }
  return false;
}

function hasEquivalentBareFlag(argv: readonly string[], normalizedFlag: string): boolean {
  return argv.some((token) => !token.includes('=') && normalizeFlagName(token) === normalizedFlag);
}

/**
 * Strip Node.js process-global CLI flags (e.g. `--max-old-space-size`, `--inspect`, `-e`)
 * including Node's underscore aliases (e.g. `--max_old_space_size`) that `worker_threads.Worker`
 * rejects with `ERR_WORKER_INVALID_EXEC_ARGV`, while preserving loader/condition/warning flags
 * and appending `extra` without duplicates (across both `--flag=val` and `--flag val` forms).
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
  for (let i = 0; i < extra.length; i += 1) {
    const arg = extra[i]!;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const normalizedFlag = normalizeFlagName(arg.slice(0, eqIdx));
      const value = arg.slice(eqIdx + 1);
      if (!hasEquivalentFlagPair(out, normalizedFlag, value)) {
        out.push(arg);
      }
      continue;
    }
    if (arg.startsWith('-') && i + 1 < extra.length && !extra[i + 1]!.startsWith('-')) {
      const value = extra[i + 1]!;
      const normalizedFlag = normalizeFlagName(arg);
      if (!hasEquivalentFlagPair(out, normalizedFlag, value)) {
        out.push(arg, value);
      }
      i += 1;
      continue;
    }
    const normalizedFlag = normalizeFlagName(arg);
    if (!hasEquivalentBareFlag(out, normalizedFlag)) {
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
