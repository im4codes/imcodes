import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { SHARP_REQUIRED_DEPS } from '../../src/util/sharp-repair-script.js';

/**
 * Integration test for the published-tarball postinstall script. We exercise
 * the dist-emitted .js (not the .ts) because that's what npm actually runs
 * on user machines — testing the source would let TS-only fixups silently
 * regress at runtime.
 *
 * Layout each test sets up:
 *   <fakePkgRoot>/
 *     dist/                          (so dev-checkout guard passes)
 *     dist/src/util/postinstall-sharp-repair.js  (built)
 *     node_modules/<dep>/package.json (or absent, per scenario)
 *
 * We never actually want a real `npm install sharp` to run during these
 * tests — it would download ~30 MB and hit the registry. So we stub
 * `npm` by setting `npm_execpath` to a script that records its invocation
 * and exits 0 without doing anything.
 */

const POSTINSTALL_JS = join(
  process.cwd(),
  'dist',
  'src',
  'util',
  'postinstall-sharp-repair.js',
);

describe('postinstall-sharp-repair (built)', () => {
  let workdir: string;
  let stubNpmLog: string;
  let stubNpm: string;

  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), 'imc-postinstall-'));
    // Mark as a "published install" (has dist/), not a dev checkout.
    mkdirSync(join(workdir, 'dist'), { recursive: true });
    // Real Node import with a minimal package fixture; missing sharp (or
    // native entrypoint) fails just as the published transformers import.
    const hfDir = join(workdir, 'node_modules', '@huggingface', 'transformers');
    mkdirSync(hfDir, { recursive: true });
    writeFileSync(join(hfDir, 'package.json'), JSON.stringify({ name: '@huggingface/transformers', type: 'module', exports: './index.js' }));
    writeFileSync(join(hfDir, 'index.js'), "import '../../sharp/index.js';");

    // Stub npm: record args + cwd to a log file, exit 0.
    stubNpmLog = join(workdir, 'npm-invocations.log');
    stubNpm = join(workdir, 'fake-npm.mjs');
    writeFileSync(
      stubNpm,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(stubNpmLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
process.exit(0);
`,
    );
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  /** Run the published postinstall script with the given cwd + npm stub. */
  function runPostinstall(cwd: string): { status: number | null; stdout: string; stderr: string } {
    if (!existsSync(POSTINSTALL_JS)) {
      throw new Error(
        `Built postinstall script missing at ${POSTINSTALL_JS}. ` +
          `Run \`npm run build\` before \`npm test\`.`,
      );
    }
    // Windows env vars are case-insensitive but Node's `process.env` on
    // Windows preserves whichever case the underlying API hands back. If
    // we simply do `{ ...process.env, npm_execpath: stubNpm }`, the
    // inherited key (set by the outer `npm test` lifecycle) may exist
    // under a different casing — both keys then make it into the spawn's
    // env block and Windows' case-insensitive merge picks the inherited
    // (real npm) one, NOT our stub. Real-world hit on the GHA Windows
    // runner: postinstall ran with the toolchain npm-cli.js and the
    // stub log was never written.
    //
    // Fix: strip every case-variant of npm_execpath before injecting the
    // stub so the child sees exactly one key.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === 'npm_execpath') delete env[k];
    }
    env.npm_execpath = stubNpm;
    // Enable verbose logging in the postinstall script so any failure
    // gives us a path-by-path trace (otherwise on Windows CI we have no
    // way to see which guard fired or whether spawn errored).
    env.IMCODES_POSTINSTALL_DEBUG = '1';

    const result = spawnSync(process.execPath, [POSTINSTALL_JS], {
      cwd,
      env,
      encoding: 'utf8',
    });
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  }

  /** Plant a fake package.json for one of sharp's transitive deps. */
  function plantDep(root: string, dep: string) {
    const dir = join(root, 'node_modules', dep);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: dep, version: '0.0.0-stub', main: 'index.js' }));
    writeFileSync(join(dir, 'index.js'), 'module.exports = {};');
  }

  /** Plant an empty placeholder dir (the npm-global bug we self-heal). */
  function plantEmptyPlaceholder(root: string, dep: string) {
    mkdirSync(join(root, 'node_modules', dep), { recursive: true });
  }

  /** Recursive directory listing for failure diagnostics. Truncated to
   * 50 entries to keep test output readable. */
  function listTree(root: string, maxEntries = 50): string {
    const lines: string[] = [];
    function walk(dir: string, prefix: string) {
      if (lines.length >= maxEntries) return;
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (lines.length >= maxEntries) {
          lines.push(`${prefix}…(truncated)`);
          return;
        }
        const abs = join(dir, name);
        let isDir = false;
        try {
          isDir = statSync(abs).isDirectory();
        } catch {
          // ignore
        }
        lines.push(`${prefix}${name}${isDir ? '/' : ''}`);
        if (isDir) walk(abs, prefix + '  ');
      }
    }
    walk(root, '');
    return lines.join('\n');
  }

  it('exits 0 even when no deps are present (must never break npm install)', () => {
    // No deps planted at all → repair should fire but our stub returns 0,
    // so overall exit must be 0.
    const result = runPostinstall(workdir);
    expect(result.status).toBe(0);
  });

  it('skips repair when every required dep already has a package.json', () => {
    for (const dep of SHARP_REQUIRED_DEPS) plantDep(workdir, dep);
    const result = runPostinstall(workdir);
    expect(result.status).toBe(0);
    // Stub log should be absent — npm install was never called.
    expect(existsSync(stubNpmLog)).toBe(false);
  });

  it('triggers nested npm install when ANY required dep is missing', () => {
    // Plant all but the first dep — the absence of just one dep must be
    // enough to trip the repair, matching the bash version's semantics.
    for (const dep of SHARP_REQUIRED_DEPS.slice(1)) plantDep(workdir, dep);

    const result = runPostinstall(workdir);
    const diag = `\n--- script stdout ---\n${result.stdout}\n--- script stderr ---\n${result.stderr}\n--- workdir contents ---\n${listTree(workdir)}\n`;
    expect(result.status, diag).toBe(0);
    // Stub recorded one invocation.
    expect(existsSync(stubNpmLog), `npm stub log missing — script bailed before spawn?${diag}`).toBe(true);
    const lines = readFileSync(stubNpmLog, 'utf8').trim().split('\n');
    expect(lines, diag).toHaveLength(1);
    expect(result.stderr).toContain('Transformers import still fails');
    const { argv, cwd } = JSON.parse(lines[0]);
    expect(argv).toEqual([
      'install',
      '--no-save',
      '--ignore-scripts',
      '--global=false',
      '--prefix',
      cwd,
      '--include=optional',
      '--no-audit',
      '--no-fund',
      '--omit=dev',
      'sharp@0.35.5',
    ]);
    // macOS resolves /var/folders/... → /private/var/folders/... when the
    // child reads cwd, so compare on canonical realpaths.
    expect(realpathSync(cwd)).toBe(realpathSync(workdir));
  });

  it('cleans up empty placeholder dirs before the nested install', () => {
    // The nested install refuses to repopulate dirs that exist with bad
    // metadata — same hazard we mitigate on the daemon-bash path.
    plantEmptyPlaceholder(workdir, 'sharp');
    plantEmptyPlaceholder(workdir, 'detect-libc');
    // Also plant a real one so we know we don't blow it away.
    plantDep(workdir, '@img/colour');
    plantDep(workdir, 'semver');

    const result = runPostinstall(workdir);
    const diag = `\n--- script stdout ---\n${result.stdout}\n--- script stderr ---\n${result.stderr}\n--- workdir contents ---\n${listTree(workdir)}\n`;
    expect(result.status, diag).toBe(0);
    // Empty placeholders should be gone.
    expect(existsSync(join(workdir, 'node_modules', 'sharp')), diag).toBe(false);
    expect(existsSync(join(workdir, 'node_modules', 'detect-libc')), diag).toBe(false);
    // The real one is left alone.
    expect(existsSync(join(workdir, 'node_modules', '@img', 'colour', 'package.json'))).toBe(true);
  });

  it('skips entirely when running inside a git worktree (dev checkout)', () => {
    // Mark the workdir as a git checkout — dev-mode guard kicks in.
    mkdirSync(join(workdir, '.git'), { recursive: true });
    // Even with all deps missing, the script should NOT call npm.
    const result = runPostinstall(workdir);
    expect(result.status).toBe(0);
    expect(existsSync(stubNpmLog)).toBe(false);
    expect(result.stdout).toContain('dev checkout detected');
  });

  it('skips when there is no dist/ at cwd (unexpected install context)', () => {
    rmSync(join(workdir, 'dist'), { recursive: true, force: true });
    const result = runPostinstall(workdir);
    expect(result.status).toBe(0);
    expect(existsSync(stubNpmLog)).toBe(false);
    expect(result.stdout).toContain('no dist/');
  });
});
