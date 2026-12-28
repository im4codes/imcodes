import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVitestMainMaxOldSpaceSizeMb } from './vitest-memory-cap.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/vitest/vitest.mjs');

const mainMaxOldSpaceMb = resolveVitestMainMaxOldSpaceSizeMb();
const child = spawn(
  process.execPath,
  [`--max-old-space-size=${mainMaxOldSpaceMb}`, VITEST_BIN, 'run', ...process.argv.slice(2)],
  { stdio: 'inherit' },
);

const forwardedSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const signalHandlers = new Map();
for (const sig of forwardedSignals) {
  const handler = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(sig);
      } catch {
        // Child already exited between check and signal delivery.
      }
    }
  };
  signalHandlers.set(sig, handler);
  process.on(sig, handler);
}

const cleanupSignals = () => {
  for (const [sig, handler] of signalHandlers) {
    process.removeListener(sig, handler);
  }
};

child.on('error', (err) => {
  cleanupSignals();
  console.error(err);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  cleanupSignals();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
