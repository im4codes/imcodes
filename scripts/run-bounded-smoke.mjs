#!/usr/bin/env node
/**
 * Execute a smoke command under a strict wall-clock deadline (<30s by default),
 * terminating the whole child process group/tree if it exceeds the budget.
 *
 * Usage: node scripts/run-bounded-smoke.mjs [--timeout-ms <ms>] -- <command> [args...]
 */
import { spawn, spawnSync } from 'node:child_process';

function parseArgs(argv) {
  let timeoutMs = 25_000;
  let sep = argv.indexOf('--');
  if (sep === -1) {
    throw new Error('Usage: run-bounded-smoke.mjs [--timeout-ms <ms>] -- <command> [args...]');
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
    } else {
      throw new Error(`Unknown flag: ${flags[i]}`);
    }
  }
  if (cmdArgs.length === 0) {
    throw new Error('Missing command after --');
  }
  return { timeoutMs, command: cmdArgs[0], args: cmdArgs.slice(1) };
}

function killProcessTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' });
    try {
      child.kill();
    } catch {
      // Child already exited.
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Child already exited.
    }
  }
}

export async function runBoundedSmoke({ timeoutMs, command, args }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    });
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      process.stderr.write(`Bounded smoke timed out after ${timeoutMs}ms: ${command}\n`);
      killProcessTree(child);
    }, timeoutMs);
    timer.unref();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stderr.write(`Bounded smoke failed to launch ${command}: ${err.message}\n`);
      resolve(1);
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        resolve(124);
        return;
      }
      if (typeof code === 'number') {
        resolve(code);
        return;
      }
      process.stderr.write(`Bounded smoke killed by signal ${signal ?? 'unknown'}: ${command}\n`);
      resolve(1);
    });
  });
}

if (process.argv[1]?.endsWith('run-bounded-smoke.mjs')) {
  const parsed = parseArgs(process.argv.slice(2));
  const code = await runBoundedSmoke(parsed);
  process.exit(code);
}
