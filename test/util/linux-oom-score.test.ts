import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LINUX_AGENT_CHILD_OOM_SCORE_ADJ,
  LINUX_EXEC_CHILD_OOM_SCORE_ADJ,
  LINUX_PTY_SHELL_OOM_SCORE_ADJ,
  ensureLinuxOomWrapperExecutable,
  raiseLinuxChildOomScoreAdj,
  raiseLinuxChildOomScoreAdjForChild,
  spawnWithLinuxOomProtection,
  wrapLinuxAgentCommand,
} from '../../src/util/linux-oom-score.js';
import { buildCopilotClientOptions } from '../../src/agent/copilot-runtime-config.js';

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

const tempRoots: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function runAndWait(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe('linux-oom-score', () => {
  it('defines the monotonic Linux OOM priority hierarchy', () => {
    expect(LINUX_PTY_SHELL_OOM_SCORE_ADJ).toBe(400);
    expect(LINUX_AGENT_CHILD_OOM_SCORE_ADJ).toBe(700);
    expect(LINUX_EXEC_CHILD_OOM_SCORE_ADJ).toBe(800);
    expect(0).toBeLessThan(LINUX_PTY_SHELL_OOM_SCORE_ADJ);
    expect(LINUX_PTY_SHELL_OOM_SCORE_ADJ).toBeLessThan(LINUX_AGENT_CHILD_OOM_SCORE_ADJ);
    expect(LINUX_AGENT_CHILD_OOM_SCORE_ADJ).toBeLessThan(LINUX_EXEC_CHILD_OOM_SCORE_ADJ);
    expect(LINUX_EXEC_CHILD_OOM_SCORE_ADJ).toBeLessThanOrEqual(1000);
  });

  it('raises /proc/<pid>/oom_score_adj monotonically on Linux from lower scores', () => {
    for (const current of ['-100', '0', '200\n', '600\n']) {
      const readMock = vi.fn(() => current);
      const writeMock = vi.fn();
      const res = raiseLinuxChildOomScoreAdj(4242, undefined, {
        platform: 'linux',
        readFileSync: readMock,
        writeFileSync: writeMock,
      });
      expect(res).toEqual({ ok: true, changed: true, score: 700 });
      expect(readMock).toHaveBeenCalledWith('/proc/4242/oom_score_adj', 'utf8');
      expect(writeMock).toHaveBeenCalledWith('/proc/4242/oom_score_adj', '700\n', 'utf8');
    }
  });

  it('never attempts to lower when current oom_score_adj is already >= target', () => {
    for (const current of ['700\n', '800\n', '1000\n']) {
      const readMock = vi.fn(() => current);
      const writeMock = vi.fn();
      const res = raiseLinuxChildOomScoreAdj(99, 700, {
        platform: 'linux',
        readFileSync: readMock,
        writeFileSync: writeMock,
      });
      expect(res).toEqual({ ok: true, changed: false, score: Number.parseInt(current.trim(), 10) });
      expect(writeMock).not.toHaveBeenCalled();
    }
  });

  it('fails open on procfs read and write errors without throwing', () => {
    for (const code of ['ENOENT', 'ESRCH', 'EACCES', 'EPERM', 'EROFS']) {
      const readErr = raiseLinuxChildOomScoreAdj(123, 700, {
        platform: 'linux',
        readFileSync: () => { throw errno(code); },
        writeFileSync: vi.fn(),
      });
      expect(readErr).toEqual({ ok: false, reason: 'fs_error', code });

      const writeErr = raiseLinuxChildOomScoreAdj(123, 700, {
        platform: 'linux',
        readFileSync: () => '200\n',
        writeFileSync: () => { throw errno(code); },
      });
      expect(writeErr).toEqual({ ok: false, reason: 'fs_error', code });
    }
  });

  it('fails open without writing when /proc/<pid>/oom_score_adj content is unparseable or out of range', () => {
    for (const bad of ['', '   ', 'abc', '700 foo', '1500', '-1500']) {
      const writeMock = vi.fn();
      const res = raiseLinuxChildOomScoreAdj(123, 700, {
        platform: 'linux',
        readFileSync: () => bad,
        writeFileSync: writeMock,
      });
      expect(res).toEqual({ ok: false, reason: 'unparseable' });
      expect(writeMock).not.toHaveBeenCalled();
    }
  });

  it('is a pure no-op on non-Linux platforms', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const readMock = vi.fn();
      const writeMock = vi.fn();
      expect(raiseLinuxChildOomScoreAdj(123, 700, { platform, readFileSync: readMock, writeFileSync: writeMock }))
        .toEqual({ ok: false, reason: 'unsupported_platform' });
      expect(raiseLinuxChildOomScoreAdjForChild(
        { pid: 123, exitCode: null, signalCode: null },
        700,
        { platform, readFileSync: readMock, writeFileSync: writeMock },
      )).toEqual({ ok: false, reason: 'unsupported_platform' });
      expect(wrapLinuxAgentCommand('/usr/bin/agent', ['--flag'], { platform }))
        .toEqual({ command: '/usr/bin/agent', args: ['--flag'], wrapped: false });
      expect(ensureLinuxOomWrapperExecutable('/usr/bin/agent', { platform }))
        .toBe('/usr/bin/agent');
      expect(readMock).not.toHaveBeenCalled();
      expect(writeMock).not.toHaveBeenCalled();
    }
  });

  it('rejects invalid PIDs, invalid scores, and exited ChildProcess instances without fs access', () => {
    const readMock = vi.fn();
    const writeMock = vi.fn();
    for (const badPid of [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(raiseLinuxChildOomScoreAdj(badPid, 700, { platform: 'linux', readFileSync: readMock, writeFileSync: writeMock }))
        .toEqual({ ok: false, reason: 'invalid_pid' });
    }
    for (const badScore of [-1, 1001, 1.5, Number.NaN]) {
      expect(raiseLinuxChildOomScoreAdj(10, badScore, { platform: 'linux', readFileSync: readMock, writeFileSync: writeMock }))
        .toEqual({ ok: false, reason: 'invalid_score' });
    }
    expect(raiseLinuxChildOomScoreAdjForChild(null, 700, { platform: 'linux', readFileSync: readMock, writeFileSync: writeMock }))
      .toEqual({ ok: false, reason: 'exited' });
    expect(raiseLinuxChildOomScoreAdjForChild(
      { pid: 10, exitCode: 0, signalCode: null },
      700,
      { platform: 'linux', readFileSync: readMock, writeFileSync: writeMock },
    )).toEqual({ ok: false, reason: 'exited' });
    expect(raiseLinuxChildOomScoreAdjForChild(
      { pid: 10, exitCode: null, signalCode: 'SIGTERM' },
      700,
      { platform: 'linux', readFileSync: readMock, writeFileSync: writeMock },
    )).toEqual({ ok: false, reason: 'exited' });
    expect(readMock).not.toHaveBeenCalled();
    expect(writeMock).not.toHaveBeenCalled();
  });

  it('adjusts live ChildProcess PIDs on Linux via raiseLinuxChildOomScoreAdjForChild', () => {
    const readMock = vi.fn(() => '200\n');
    const writeMock = vi.fn();
    const res = raiseLinuxChildOomScoreAdjForChild(
      { pid: 7777, exitCode: null, signalCode: null },
      undefined,
      { platform: 'linux', readFileSync: readMock, writeFileSync: writeMock },
    );
    expect(res).toEqual({ ok: true, changed: true, score: 700 });
    expect(writeMock).toHaveBeenCalledWith('/proc/7777/oom_score_adj', '700\n', 'utf8');
  });

  it('skips wrapping non-existent explicit paths so Node still emits native ENOENT', () => {
    const missing = '/nonexistent/imcodes-oom-missing-bin';
    expect(wrapLinuxAgentCommand(missing, ['--foo'], { platform: 'linux' }))
      .toEqual({ command: missing, args: ['--foo'], wrapped: false });
    expect(ensureLinuxOomWrapperExecutable(missing, { platform: 'linux' })).toBe(missing);
  });

  it('raises oom_score_adj BEFORE exec so an immediately-forked first tool grandchild inherits 700', async () => {
    const dir = makeTempDir('imcodes-oom-preexec-');
    const procFile = join(dir, 'oom_score_adj');
    const observedFile = join(dir, 'observed.txt');

    // 1. Raises 200 -> 700 BEFORE the agent's very first forked command reads procFile.
    writeFileSync(procFile, '200\n', 'utf8');
    const child1 = spawnWithLinuxOomProtection(
      '/bin/sh',
      ['-c', '/bin/cat "$1" > "$2"', 'agent', procFile, observedFile],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: procFile, targetScore: 700 },
    );
    const res1 = await runAndWait(child1);
    expect(res1.code).toBe(0);
    expect(readFileSync(observedFile, 'utf8')).toBe('700\n');

    // 2. Never lowers a score already >= 700 (e.g. 800 inside nested exec_remote).
    writeFileSync(procFile, '800\n', 'utf8');
    const child2 = spawnWithLinuxOomProtection(
      '/bin/sh',
      ['-c', '/bin/cat "$1" > "$2"', 'agent', procFile, observedFile],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: procFile, targetScore: 700 },
    );
    const res2 = await runAndWait(child2);
    expect(res2.code).toBe(0);
    expect(readFileSync(observedFile, 'utf8')).toBe('800\n');

    // 3. Fail-open on unparseable content, missing file, and read-only file.
    writeFileSync(procFile, 'not-a-number\n', 'utf8');
    const child3 = spawnWithLinuxOomProtection(
      '/bin/sh',
      ['-c', 'printf ok', 'agent'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: procFile, targetScore: 700 },
    );
    expect(await runAndWait(child3)).toMatchObject({ code: 0, stdout: 'ok' });
    expect(readFileSync(procFile, 'utf8')).toBe('not-a-number\n');

    const child4 = spawnWithLinuxOomProtection(
      '/bin/sh',
      ['-c', 'printf still-ok', 'agent'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: join(dir, 'missing_oom_score_adj'), targetScore: 700 },
    );
    expect(await runAndWait(child4)).toMatchObject({ code: 0, stdout: 'still-ok' });

    // 4. Preserves exact argv (spaces, quotes, $VAR, empty arg, Unicode) through exec "$@".
    const weirdArgs = ['hello world', "it's", '"double"', '$HOME', '', '中文参数'];
    writeFileSync(procFile, '200\n', 'utf8');
    const child5 = spawnWithLinuxOomProtection(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...weirdArgs],
      { stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: procFile, targetScore: 700 },
    );
    const res5 = await runAndWait(child5);
    expect(res5.code).toBe(0);
    expect(JSON.parse(res5.stdout)).toEqual(weirdArgs);
    expect(readFileSync(procFile, 'utf8')).toBe('700\n');
  });

  it('materializes reusable executable wrappers for path-only SDKs (Copilot) and wraps .js via nodeExecPath', async () => {
    const dir = makeTempDir('imcodes-oom-wrap-exe-');
    const wrapperDir = join(dir, 'wrappers');
    const procFile = join(dir, 'oom_score_adj');
    const observedFile = join(dir, 'observed.txt');

    // Executable target script.
    const binPath = join(dir, "fake 'agent'");
    writeFileSync(binPath, '#!/bin/sh\n/bin/cat "$1" > "$2"\nprintf "%s" "$3"\n', 'utf8');
    chmodSync(binPath, 0o700);

    const w1 = ensureLinuxOomWrapperExecutable(binPath, { platform: 'linux', wrapperDir, procPath: procFile });
    const w2 = ensureLinuxOomWrapperExecutable(binPath, { platform: 'linux', wrapperDir, procPath: procFile });
    expect(w1).toBe(w2);
    expect(w1.endsWith('.sh')).toBe(true);
    expect(statSync(w1).mode & 0o111).toBeGreaterThan(0);

    writeFileSync(procFile, '200\n', 'utf8');
    const binRes = await runAndWait(spawn(w1, [procFile, observedFile, 'payload with spaces'], { stdio: ['ignore', 'pipe', 'pipe'] }));
    expect(binRes).toMatchObject({ code: 0, stdout: 'payload with spaces' });
    expect(readFileSync(observedFile, 'utf8')).toBe('700\n');

    // `.js` target script wrapped through nodeExecPath so wrapper itself is a `.sh` executable.
    const jsPath = join(dir, 'copilot-cli.js');
    writeFileSync(jsPath, 'const fs=require("fs"); process.stdout.write(JSON.stringify({score:fs.readFileSync(process.argv[2],"utf8"),arg:process.argv[3]}));\n', 'utf8');
    const jsWrapper = ensureLinuxOomWrapperExecutable(jsPath, { platform: 'linux', wrapperDir, procPath: procFile });
    expect(jsWrapper.endsWith('.sh')).toBe(true);
    writeFileSync(procFile, '200\n', 'utf8');
    const jsRes = await runAndWait(spawn(jsWrapper, [procFile, 'hello-js'], { stdio: ['ignore', 'pipe', 'pipe'] }));
    expect(jsRes.code).toBe(0);
    expect(JSON.parse(jsRes.stdout)).toEqual({ score: '700\n', arg: 'hello-js' });

    // buildCopilotClientOptions wraps explicitBinaryPath on Linux, preserves it on darwin,
    // and never re-reads an invalid/relative COPILOT_CLI_PATH from process.env.
    const linuxOpts = buildCopilotClientOptions({}, binPath, { platform: 'linux', wrapperDir, procPath: procFile });
    expect((linuxOpts.runtime as { path?: string }).path).toBe(w1);
    const darwinOpts = buildCopilotClientOptions({}, binPath, { platform: 'darwin', wrapperDir, procPath: procFile });
    expect((darwinOpts.runtime as { path?: string }).path).toBe(binPath);

    const prevCopilotEnv = process.env.COPILOT_CLI_PATH;
    try {
      for (const badEnv of ['/nonexistent/copilot-cli', './relative/copilot-cli']) {
        process.env.COPILOT_CLI_PATH = badEnv;
        expect(buildCopilotClientOptions({}, undefined, { platform: 'linux', wrapperDir, procPath: procFile }))
          .toEqual({ mode: 'coding-agent' });
      }
    } finally {
      if (prevCopilotEnv === undefined) delete process.env.COPILOT_CLI_PATH;
      else process.env.COPILOT_CLI_PATH = prevCopilotEnv;
    }

    // Qoder `.mjs` script entrypoint wrapped through nodeExecPath so the wrapper ends in `.sh`
    // and executes pre-exec OOM adjustment before the SDK-launched script runs.
    const mjsPath = join(dir, 'qoder-cli.mjs');
    writeFileSync(
      mjsPath,
      'import fs from "node:fs"; process.stdout.write(JSON.stringify({score:fs.readFileSync(process.argv[2],"utf8"),arg:process.argv[3]}));\n',
      'utf8',
    );
    const mjsWrapper = ensureLinuxOomWrapperExecutable(mjsPath, { platform: 'linux', wrapperDir, procPath: procFile });
    expect(mjsWrapper.endsWith('.sh')).toBe(true);
    writeFileSync(procFile, '200\n', 'utf8');
    const mjsRes = await runAndWait(spawn(mjsWrapper, [procFile, 'hello-mjs'], { stdio: ['ignore', 'pipe', 'pipe'] }));
    expect(mjsRes.code).toBe(0);
    expect(JSON.parse(mjsRes.stdout)).toEqual({ score: '700\n', arg: 'hello-mjs' });
  });

  it('resolves relative paths against options.cwd and bare commands against options.env.PATH while preserving native ENOENT', async () => {
    const dir = makeTempDir('imcodes-oom-cwd-path-');
    const childCwd = join(dir, 'child-cwd');
    const fakeBinDir = join(dir, 'fake-bin');
    const procFile = join(dir, 'oom_score_adj');
    const observedFile = join(dir, 'observed.txt');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(childCwd, { recursive: true });
    mkdirSync(fakeBinDir, { recursive: true });

    // 1. Relative executable existing ONLY in options.cwd (not daemon cwd) MUST be wrapped and raise to 700.
    const relScript = join(childCwd, 'actual-agent');
    writeFileSync(relScript, '#!/bin/sh\n/bin/cat "$1" > "$2"\n', 'utf8');
    chmodSync(relScript, 0o700);
    writeFileSync(procFile, '200\n', 'utf8');
    const relChild = spawnWithLinuxOomProtection(
      './actual-agent',
      [procFile, observedFile],
      { cwd: childCwd, stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: procFile, targetScore: 700 },
    );
    expect((await runAndWait(relChild)).code).toBe(0);
    expect(readFileSync(observedFile, 'utf8')).toBe('700\n');

    // 2. Bare executable found in options.env.PATH MUST be wrapped and raise to 700.
    const bareBin = join(fakeBinDir, 'fake-oom-agent');
    writeFileSync(bareBin, '#!/bin/sh\n/bin/cat "$1" > "$2"\n', 'utf8');
    chmodSync(bareBin, 0o700);
    writeFileSync(procFile, '200\n', 'utf8');
    const bareChild = spawnWithLinuxOomProtection(
      'fake-oom-agent',
      [procFile, observedFile],
      { env: { PATH: fakeBinDir }, stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: procFile, targetScore: 700 },
    );
    expect((await runAndWait(bareChild)).code).toBe(0);
    expect(readFileSync(observedFile, 'utf8')).toBe('700\n');

    // 3. Explicit empty PATH (`PATH: ''`) resolves empty segment against child cwd (POSIX execvp)
    // and MUST be wrapped and raise to 700 (not skipped!).
    writeFileSync(procFile, '200\n', 'utf8');
    const emptyPathChild = spawnWithLinuxOomProtection(
      'actual-agent',
      [procFile, observedFile],
      { cwd: childCwd, env: { PATH: '' }, stdio: ['ignore', 'pipe', 'pipe'] },
      spawn,
      { platform: 'linux', procPath: procFile, targetScore: 700 },
    );
    expect((await runAndWait(emptyPathChild)).code).toBe(0);
    expect(readFileSync(observedFile, 'utf8')).toBe('700\n');

    // 4. Explicit `env: {}` (PATH omitted):
    //    - Uses Unix default `/usr/bin:/bin`, so bare `sh` IS wrapped and raises to 700.
    //    - Does NOT fall back to daemon process.env.PATH, so daemon-only binaries emit ENOENT.
    const prevPath = process.env.PATH;
    try {
      process.env.PATH = fakeBinDir;
      writeFileSync(procFile, '200\n', 'utf8');
      const wrappedDefaultSh = wrapLinuxAgentCommand('sh', ['-c', 'cat "$1" > "$2"', '_', procFile, observedFile], {
        platform: 'linux',
        cwd: dir,
        env: {},
        procPath: procFile,
        targetScore: 700,
      });
      expect(wrappedDefaultSh.wrapped).toBe(true);
      expect(wrappedDefaultSh.args[3]).toBe('700');
      expect(['/bin/sh', '/usr/bin/sh']).toContain(wrappedDefaultSh.args[4]);
      const defaultShChild = spawnWithLinuxOomProtection(
        'sh',
        ['-c', 'cat "$1" > "$2"', '_', procFile, observedFile],
        { cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'pipe'] },
        spawn,
        { platform: 'linux', procPath: procFile, targetScore: 700 },
      );
      expect((await runAndWait(defaultShChild)).code).toBe(0);
      expect(readFileSync(observedFile, 'utf8')).toBe('700\n');

      expect(wrapLinuxAgentCommand('fake-oom-agent', [], { platform: 'linux', cwd: dir, env: {} }))
        .toEqual({ command: 'fake-oom-agent', args: [], wrapped: false });
      const omittedPathErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        const child = spawnWithLinuxOomProtection(
          'fake-oom-agent',
          [],
          { cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'pipe'] },
          spawn,
          { platform: 'linux', procPath: procFile, targetScore: 700 },
        );
        child.once('error', (err) => resolve(err as NodeJS.ErrnoException));
        child.once('exit', () => resolve(null));
      });
      expect(omittedPathErr?.code).toBe('ENOENT');

      // With `env: undefined`, inherits daemon process.env.PATH -> wrapped and raises to 700.
      writeFileSync(procFile, '200\n', 'utf8');
      const inheritedChild = spawnWithLinuxOomProtection(
        'fake-oom-agent',
        [procFile, observedFile],
        { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
        spawn,
        { platform: 'linux', procPath: procFile, targetScore: 700 },
      );
      expect((await runAndWait(inheritedChild)).code).toBe(0);
      expect(readFileSync(observedFile, 'utf8')).toBe('700\n');
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }

    // 5. Missing bare command stays unwrapped and emits native Node ENOENT error (not exit 127).
    const missingCmd = 'imcodes-nonexistent-oom-bare-cmd';
    expect(wrapLinuxAgentCommand(missingCmd, [], { platform: 'linux', env: { PATH: fakeBinDir } }))
      .toEqual({ command: missingCmd, args: [], wrapped: false });
    const spawnErr = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      const child = spawnWithLinuxOomProtection(
        missingCmd,
        [],
        { env: { PATH: fakeBinDir }, stdio: ['ignore', 'pipe', 'pipe'] },
        spawn,
        { platform: 'linux', procPath: procFile, targetScore: 700 },
      );
      child.once('error', (err) => resolve(err as NodeJS.ErrnoException));
      child.once('exit', () => resolve(null));
    });
    expect(spawnErr?.code).toBe('ENOENT');
  });
});
