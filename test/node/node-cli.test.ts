import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rawTextImportsPlugin } from '../../scripts/esbuild-raw-text-plugin.mjs';
import {
  NODE_CLI_USAGE,
  handleUnsupportedNodeSubcommand,
  resolveSiblingDaemonRuntime,
} from '../../src/node/node-cli.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runPrecheck(args: string[]) {
  let out = '';
  let err = '';
  const res = handleUnsupportedNodeSubcommand(['node', 'imcodes-node', ...args], {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  });
  return { ...res, out, err };
}

describe('imcodes-node CLI subcommand guard', () => {
  it('fails fast with exit code 2 on bind (and bind --help) and unknown subcommands without entering installerLaunch', () => {
    const bindHelp = runPrecheck(['bind', '--help']);
    expect(bindHelp.handled).toBe(true);
    expect(bindHelp.exitCode).toBe(2);
    expect(bindHelp.err).toContain('not supported by the standalone controlled-node executable');

    const bindCmd = runPrecheck(['bind', 'https://app.im.codes/bind/deck_test', 'winbox']);
    expect(bindCmd.handled).toBe(true);
    expect(bindCmd.exitCode).toBe(2);
    expect(bindCmd.err).toContain('not supported by the standalone controlled-node executable');

    const unknown = runPrecheck(['frobnicate', '--flag']);
    expect(unknown.handled).toBe(true);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.err).toContain('unknown command "frobnicate"');
    expect(unknown.err).toContain(NODE_CLI_USAGE);

    const help = runPrecheck(['--help']);
    expect(help.handled).toBe(true);
    expect(help.exitCode).toBe(0);
    expect(help.out).toBe(`${NODE_CLI_USAGE}\n`);
  });

  it('passes through legitimate no-arg service/installer launches and known controlled-node subcommands', () => {
    expect(runPrecheck([])).toMatchObject({ handled: false, exitCode: 0 });
    expect(runPrecheck(['install', '--enroll-stdin'])).toMatchObject({ handled: false, exitCode: 0 });
    expect(runPrecheck(['set-server-url', '--list'])).toMatchObject({ handled: false, exitCode: 0 });
    expect(runPrecheck(['port-forward', 'identity'])).toMatchObject({ handled: false, exitCode: 0 });
    expect(runPrecheck(['--open-local-panel'])).toMatchObject({ handled: false, exitCode: 0 });
    expect(runPrecheck(['--health-watchdog'])).toMatchObject({ handled: false, exitCode: 0 });
    expect(runPrecheck(['--computer-use-helper', '--pipe', 'p'])).toMatchObject({ handled: false, exitCode: 0 });
  });

  it('executes bundled src/node/index.ts cleanly and fails fast on bind and unknown commands without pending_setup', async () => {
    const work = mkdtempSync(join(tmpdir(), 'imcodes-node-cli-bundle-'));
    dirs.push(work);
    const outFile = join(work, 'imcodes-node.cjs');
    const homeDir = join(work, 'home');

    await build({
      entryPoints: ['src/node/index.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: outFile,
      external: ['bufferutil', 'utf8-validate'],
      logLevel: 'silent',
      plugins: [rawTextImportsPlugin],
      define: {
        'process.env.WS_NO_BUFFER_UTIL': '"1"',
        'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
      },
    });

    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, IMCODES_HOME: join(homeDir, '.imcodes') };

    for (const args of [['bind', '--help'], ['bind', 'https://app.im.codes/bind/deck_x', 'host'], ['unknown-cmd']]) {
      const res = spawnSync(process.execPath, [outFile, ...args], {
        encoding: 'utf8',
        timeout: 15_000,
        env,
      });
      expect(res.status, `args=${args.join(' ')} stdout=${res.stdout} stderr=${res.stderr}`).toBe(2);
      const combined = `${res.stdout}\n${res.stderr}`;
      expect(combined).not.toContain('pending_setup');
      expect(combined).not.toContain('requires Administrator');
      expect(combined).not.toContain('Installing IM.codes');
    }

    const helpRes = spawnSync(process.execPath, [outFile, '--help'], {
      encoding: 'utf8',
      timeout: 15_000,
      env,
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('usage: imcodes-node');

    // Packaged layout: place sibling daemon-runtime next to the top-level binary/entry.
    // Even with empty PATH, top-level `bind --help` and `bind <url> <host>` must forward
    // cleanly, preserve exit codes, inject `--skip-controlled-node` for bind, and never enter pending_setup.
    const runtimeDir = join(work, 'daemon-runtime');
    mkdirSync(join(runtimeDir, 'bin'), { recursive: true });
    mkdirSync(join(runtimeDir, 'package', 'dist', 'src'), { recursive: true });
    symlinkSync(process.execPath, join(runtimeDir, 'bin', 'node'));
    writeFileSync(
      join(runtimeDir, 'package', 'dist', 'src', 'index.js'),
      `const args = process.argv.slice(2);
if (args[0] === 'bind' && args.includes('--help')) {
  console.log('Usage: imcodes bind [options] <url> [device-name]');
  process.exit(0);
}
if (args[0] === 'bind' && args[1]?.includes('fail-exit-7')) {
  console.error('simulated bind failure');
  process.exit(7);
}
if (args[0] === 'bind') {
  console.log('FORWARDED_ARGS=' + JSON.stringify(args));
  process.exit(0);
}
process.exit(2);
`,
      'utf8',
    );
    expect(resolveSiblingDaemonRuntime({ execPath: process.execPath, argv1: outFile })).toEqual({
      nodePath: join(runtimeDir, 'bin', 'node'),
      entryPath: join(runtimeDir, 'package', 'dist', 'src', 'index.js'),
    });

    const fwdHelp = spawnSync(process.execPath, [outFile, 'bind', '--help'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...env, PATH: '' },
    });
    expect(fwdHelp.status).toBe(0);
    expect(fwdHelp.stdout).toContain('Usage: imcodes bind');

    const fwdBind = spawnSync(process.execPath, [outFile, 'bind', 'https://app.im.codes/bind/deck_k', 'host1'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...env, PATH: '' },
    });
    expect(fwdBind.status).toBe(0);
    expect(fwdBind.stdout.trim()).toBe('FORWARDED_ARGS=["bind","https://app.im.codes/bind/deck_k","host1","--skip-controlled-node"]');

    const fwdFail = spawnSync(process.execPath, [outFile, 'bind', 'https://app.im.codes/bind/fail-exit-7', 'host1'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...env, PATH: '' },
    });
    expect(fwdFail.status).toBe(7);
    expect(fwdFail.stderr).toContain('simulated bind failure');
  });
});
