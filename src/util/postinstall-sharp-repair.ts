#!/usr/bin/env node
/**
 * Repair the actual transformers.js import in a fresh process, not just
 * package.json placeholders. Used by published postinstall, staged upgrades
 * (strict result), and explicit checkout repair.
 * Never fail ordinary npm installation; strict callers receive a nonzero
 * result when import still fails. Only sharp-related failures are repaired.
 */
import { existsSync, rmdirSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SHARP_REQUIRED_DEPS } from './sharp-repair-script.js';

const TAG = '[imcodes:postinstall]';

/**
 * Optional verbose mode for diagnostics. The bundled tests opt in via
 * `IMCODES_POSTINSTALL_DEBUG=1`; production npm installs see no extra
 * output. This is the only way to see what happens inside the spawned
 * child on the Windows CI runner where stderr is captured by vitest.
 */
const DEBUG = process.env.IMCODES_POSTINSTALL_DEBUG === '1';
const checkoutRepair = process.argv.includes('--repair-checkout');
const strict = checkoutRepair || process.argv.includes('--strict');
function dbg(msg: string): void {
  if (DEBUG) console.error(`${TAG} dbg: ${msg}`);
}

/** Import from the install root, in a fresh process on every attempt. */
function probeTransformers(pkgRoot: string): string | null {
  const result = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    "try { await import('@huggingface/transformers'); } catch (err) { console.error(err.code || '', err.message || String(err)); process.exitCode = 1; }",
  ], {
    cwd: pkgRoot, encoding: 'utf8', timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  return result.status === 0 ? null
    : String(result.stderr || result.error?.message || `import exited ${result.status ?? result.signal}`).trim();
}

function runRepair(): boolean {
  const pkgRoot = resolve(process.cwd());
  dbg(`pkgRoot=${pkgRoot}`);

  // Only skip the source checkout itself, not an installed package nested
  // inside another git repository.
  if (!strict && existsSync(join(pkgRoot, '.git'))) {
    console.log(`${TAG} dev checkout detected — skipping sharp repair`);
    return true;
  }

  // Quick sanity check: only run the repair when imcodes is actually
  // installed. If we can't see our own dist/ we're being run in some
  // unexpected context (e.g. published-but-not-yet-extracted) — bail.
  if (!checkoutRepair && !existsSync(join(pkgRoot, 'dist'))) {
    console.log(`${TAG} no dist/ at cwd=${pkgRoot} — skipping`);
    return !strict;
  }

  const missing: string[] = [];
  for (const dep of SHARP_REQUIRED_DEPS) {
    const depPkg = join(pkgRoot, 'node_modules', dep, 'package.json');
    if (!existsSync(depPkg)) {
      missing.push(dep);
    }
  }

  const initialFailure = probeTransformers(pkgRoot);
  if (initialFailure === null) {
    dbg('transformers import passed');
    return true;
  }
  // A failed import caused by a different missing package (or a different
  // native runtime) should not be reported as a successful sharp repair.
  if (!/sharp|@img\/|detect-libc|semver/i.test(initialFailure)) {
    console.error(`${TAG} transformers import failed (not a sharp repair): ${initialFailure}`);
    return false;
  }
  console.error(`${TAG} sharp subtree broken (missing: ${missing.join(', ') || 'runtime load'}) — running nested repair`);
  if (initialFailure) console.error(`${TAG} transformers import failed: ${initialFailure}`);

  // Wipe any empty placeholders so the nested install repopulates them
  // cleanly. `rmdirSync` only removes empty dirs — exactly what we want
  // for the npm-global empty-placeholder case. A partially-extracted-
  // but-real install will throw ENOTEMPTY which we silently swallow.
  for (const dep of missing) {
    const depDir = join(pkgRoot, 'node_modules', dep);
    if (existsSync(depDir)) {
      try {
        rmdirSync(depDir);
      } catch {
        // Non-empty or already gone — fine either way.
      }
    }
  }

  // Match the Windows upgrade runner: prefer a direct npm-cli.js invocation
  // (no cmd.exe quoting), otherwise use PATH lookup of the bare shim. A bare
  // "npm" on Windows may resolve to npm.cmd, which cannot be spawned directly.
  const isWindows = process.platform === 'win32';
  let npmExec = process.env.IMCODES_NPM_BIN || process.env.npm_execpath || (isWindows ? 'npm.cmd' : 'npm');
  if (isWindows && /\.(cmd|bat)$/i.test(npmExec) && /[\\/]/.test(npmExec)) {
    const npmDir = win32.dirname(npmExec);
    const cli = [
      win32.join(npmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      win32.join(npmDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ].find(candidate => existsSync(candidate));
    if (cli) npmExec = cli;
  }
  const installArgs = ['install', '--no-save', '--ignore-scripts', '--global=false', '--prefix', pkgRoot, '--include=optional', '--no-audit', '--no-fund', ...(checkoutRepair ? [] : ['--omit=dev']), 'sharp@0.35.5'];
  let cmd = npmExec;
  let argv = installArgs;
  const installEnv = { ...process.env };
  const useShell = isWindows && !/\.(?:[cm]?js|exe|com)$/i.test(npmExec);
  if (/\.[cm]?js$/i.test(npmExec)) {
    cmd = process.execPath;
    argv = [npmExec, ...installArgs];
  } else if (useShell) {
    // cmd.exe handles spaces in PATH directories natively. Do not pass the
    // absolute shim path or package-root path through shell concatenation.
    const npmDir = /[\\/]/.test(npmExec) ? win32.dirname(npmExec) : '';
    cmd = win32.basename(npmExec);
    const pathKey = Object.keys(installEnv).find(key => key.toLowerCase() === 'path');
    const currentPath = installEnv.PATH ?? installEnv.Path ?? (pathKey ? installEnv[pathKey] ?? '' : '');
    for (const key of Object.keys(installEnv)) {
      if (key.toLowerCase() === 'path' || key.toLowerCase() === 'npm_config_prefix') {
        delete installEnv[key];
      }
    }
    installEnv.PATH = npmDir ? [npmDir, currentPath].filter(Boolean).join(win32.delimiter) : currentPath;
    installEnv.npm_config_prefix = pkgRoot;
    const prefixIndex = argv.indexOf('--prefix');
    argv = argv.filter((_, i) => i !== prefixIndex && i !== prefixIndex + 1);
  }
  dbg(`spawn cmd=${cmd} argv=${JSON.stringify(argv)} useShell=${useShell}`);
  // In debug mode, capture stdout/stderr; production keeps inherit so users
  // see npm install progress live.
  const result = spawnSync(cmd, argv, {
    cwd: pkgRoot,
    stdio: DEBUG ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    shell: useShell,
    env: installEnv,
    timeout: 5 * 60_000,
    windowsHide: true,
  });
  dbg(`spawn finished status=${result.status} signal=${result.signal ?? 'none'} error=${result.error ? String(result.error) : 'none'}`);
  if (DEBUG && result.stdout != null) dbg(`child stdout: ${result.stdout.toString()}`);
  if (DEBUG && result.stderr != null) dbg(`child stderr: ${result.stderr.toString()}`);

  const failure = result.status === 0 ? probeTransformers(pkgRoot) : null;
  if (result.status === 0 && failure === null) {
    console.error(`${TAG} sharp repair succeeded (transformers import verified)`);
    return true;
  }
  console.error(
    `${TAG} sharp repair FAILED (exit ${result.status ?? 'unknown'}). `
    + (result.error ? `${result.error.message}. ` : '')
    + (failure ? `Transformers import still fails: ${failure}. ` : '')
    + 'Retry the install with optional dependencies enabled, or run npm run repair:embedding in the imcodes package root. Server embedding fallback remains available.',
  );
  return false;
}

// Top-level guard: this script must NEVER cause `npm install` to fail.
// Anything thrown synchronously gets swallowed; we always exit 0.
let ok = false;
try {
  ok = runRepair();
} catch (err) {
  console.error(`${TAG} unexpected error during sharp repair (non-fatal):`, err);
}
process.exit(strict && !ok ? 1 : 0);
