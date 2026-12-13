#!/usr/bin/env node
/**
 * Execute a smoke command under a strict wall-clock deadline (<30s by default),
 * terminating the whole child process group/tree if it exceeds the budget.
 *
 * Usage: node scripts/run-bounded-smoke.mjs [--timeout-ms <ms>] -- <command> [args...]
 */
import { spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_KILL_TIMEOUT_MS = 3_000;

function parseArgs(argv) {
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS;
  const sep = argv.indexOf('--');
  if (sep === -1) {
    throw new Error('Usage: run-bounded-smoke.mjs [--timeout-ms <ms>] [--kill-timeout-ms <ms>] -- <command> [args...]');
  }
  const flags = argv.slice(0, sep);
  const cmdArgs = argv.slice(sep + 1);
  for (let i = 0; i < flags.length; i += 1) {
    if (flags[i] === '--timeout-ms') {
      const parsed = Number(flags[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout-ms: ${flags[i]}`);
      }
      timeoutMs = Math.floor(parsed);
    } else if (flags[i] === '--kill-timeout-ms') {
      const parsed = Number(flags[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --kill-timeout-ms: ${flags[i]}`);
      }
      killTimeoutMs = Math.floor(parsed);
    } else {
      throw new Error(`Unknown flag: ${flags[i]}`);
    }
  }
  if (cmdArgs.length === 0) {
    throw new Error('Missing command after --');
  }
  return { timeoutMs, killTimeoutMs, command: cmdArgs[0], args: cmdArgs.slice(1) };
}

function isWindowsProcessNotFound(result) {
  const combined = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  return result?.status === 128 || /not found/iu.test(combined);
}

/**
 * Terminate a smoke child process and its descendants within a bounded kill budget.
 */
export function killProcessTree(
  child,
  {
    platform = process.platform,
    spawnSyncImpl = spawnSync,
    killImpl = process.kill,
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
    stderr = process.stderr,
  } = {},
) {
  if (!child?.pid) return { ok: true, reason: 'no_pid' };
  if (platform === 'win32') {
    const tk = spawnSyncImpl('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], {
      stdio: 'pipe',
      encoding: 'utf8',
      timeout: killTimeoutMs,
    });
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    if (!tk?.error && !tk?.signal && (tk?.status === 0 || (alreadyExited && isWindowsProcessNotFound(tk)))) {
      return { ok: true, method: 'taskkill', status: tk.status };
    }
    const detail = tk?.error
      ? tk.error.message
      : tk?.signal
        ? `signal ${tk.signal}`
        : `exit ${tk?.status ?? 'unknown'}: ${(tk?.stderr || tk?.stdout || '').trim()}`;
    stderr.write(`Bounded smoke failed to terminate Windows process tree for PID ${child.pid}: ${detail}\n`);
    try {
      child.kill?.('SIGKILL');
    } catch {
      // Child already exited.
    }
    return { ok: false, method: 'taskkill_fallback', detail, status: tk?.status ?? null };
  }
  try {
    killImpl(-child.pid, 'SIGKILL');
    return { ok: true, method: 'posix_group' };
  } catch {
    try {
      child.kill?.('SIGKILL');
      return { ok: true, method: 'posix_child' };
    } catch (err) {
      stderr.write(`Bounded smoke failed to signal PID ${child.pid}: ${err instanceof Error ? err.message : String(err)}\n`);
      return { ok: false, method: 'posix_failed' };
    }
  }
}

export async function runBoundedSmoke({
  timeoutMs = DEFAULT_TIMEOUT_MS,
  killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  command,
  args = [],
  spawnImpl = spawn,
  spawnSyncImpl = spawnSync,
  killImpl = process.kill,
  platform = process.platform,
  nowImpl = () => performance.now(),
  stderr = process.stderr,
}) {
  return new Promise((resolve) => {
    const child = spawnImpl(command, args, {
      stdio: 'inherit',
      detached: platform !== 'win32',
    });
    let timedOut = false;
    let settled = false;
    let hardStopTimer = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardStopTimer) clearTimeout(hardStopTimer);
      resolve(code);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      const cleanupDeadline = nowImpl() + killTimeoutMs;
      stderr.write(`Bounded smoke timed out after ${timeoutMs}ms: ${command}\n`);
      const killOutcome = killProcessTree(child, {
        platform,
        spawnSyncImpl,
        killImpl,
        killTimeoutMs,
        stderr,
      });
      if (settled) return;
      const remainingKillMs = Math.max(0, Math.ceil(cleanupDeadline - nowImpl()));
      const finalizeTimeout = () => {
        if (settled) return;
        stderr.write(
          `Bounded smoke process exit did not arrive within ${killTimeoutMs}ms kill budget (killOk=${String(killOutcome.ok)}); forcing exit 124\n`,
        );
        try {
          child.unref?.();
        } catch {
          // Ignore unref error if already closed.
        }
        finish(124);
      };
      if (remainingKillMs <= 0) {
        finalizeTimeout();
        return;
      }
      hardStopTimer = setTimeout(finalizeTimeout, remainingKillMs);
      hardStopTimer.unref();
    }, timeoutMs);
    timer.unref();

    child.on('error', (err) => {
      stderr.write(`Bounded smoke failed to launch ${command}: ${err.message}\n`);
      finish(1);
    });

    child.on('exit', (code, signal) => {
      if (timedOut) {
        finish(124);
        return;
      }
      if (typeof code === 'number') {
        finish(code);
        return;
      }
      stderr.write(`Bounded smoke killed by signal ${signal ?? 'unknown'}: ${command}\n`);
      finish(1);
    });
  });
}

if (process.argv[1]?.endsWith('run-bounded-smoke.mjs')) {
  const parsed = parseArgs(process.argv.slice(2));
  const code = await runBoundedSmoke(parsed);
  process.exit(code);
}
