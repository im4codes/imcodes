import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createWindowsSafeSdkSpawner } from '../../src/context/summary-compressor.js';

describe('summary-compressor Windows-safe SDK spawner', () => {
  it('returns undefined on non-Windows platforms', () => {
    expect(createWindowsSafeSdkSpawner('linux')).toBeUndefined();
    expect(createWindowsSafeSdkSpawner('darwin')).toBeUndefined();
  });

  it('unwraps in-boundary fixed-arg .cmd shims, keeps out-of-boundary/symlink/excluded targets wrapped via ComSpec, and ignores stderr', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-win-spawn-'));
    try {
      const npmDir = path.join(tmpDir, 'npm');
      const exeDir = path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(exeDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const claudeExe = path.join(exeDir, 'claude.exe');
      const outsideExe = path.join(outsideDir, 'claude.exe');
      const fakePwshExe = path.join(npmDir, 'pwsh.exe');
      fs.writeFileSync(claudeExe, 'MZfake');
      fs.writeFileSync(outsideExe, 'MZfake');
      fs.writeFileSync(fakePwshExe, 'MZfake');

      const outsideInnerCmd = path.join(outsideDir, 'inner.cmd');
      fs.writeFileSync(outsideInnerCmd, `@ECHO off\r\n"${outsideExe}" %*\r\n`);
      fs.symlinkSync(outsideDir, path.join(npmDir, 'linked'), 'dir');

      const fixedArgsCmd = path.join(npmDir, 'claude-fixed.cmd');
      fs.writeFileSync(
        fixedArgsCmd,
        '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" --fixed %*\r\n',
      );
      const unwrappableCmd = path.join(npmDir, 'claude-tail.cmd');
      fs.writeFileSync(
        unwrappableCmd,
        '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %* --tail\r\n',
      );
      const absOutsideCmd = path.join(npmDir, 'abs-outside.cmd');
      fs.writeFileSync(absOutsideCmd, `@ECHO off\r\n"${outsideExe}" %*\r\n`);
      const nestedCrossDirCmd = path.join(npmDir, 'nested-outside.cmd');
      fs.writeFileSync(nestedCrossDirCmd, `@ECHO off\r\ncall "${outsideInnerCmd}" %*\r\n`);
      const symlinkExeCmd = path.join(npmDir, 'symlink-exe.cmd');
      fs.writeFileSync(symlinkExeCmd, '@ECHO off\r\n"%dp0%\\linked\\claude.exe" %*\r\n');
      const pwshCmd = path.join(npmDir, 'pwsh-wrap.cmd');
      fs.writeFileSync(pwshCmd, `@ECHO off\r\n"${fakePwshExe}" %*\r\n`);

      const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
      const fakeSpawn = vi.fn((command: string, args: string[], options: Record<string, unknown>) => {
        calls.push({ command, args, options });
        return new EventEmitter() as never;
      });
      const spawner = createWindowsSafeSdkSpawner('win32', fakeSpawn as never)!;
      expect(spawner).toBeTypeOf('function');

      const abort = new AbortController();
      const env = { COMSPEC: 'C:\\Windows\\System32\\cmd.exe', TEST_VAR: '1' };

      // 1. In-boundary fixed-arg .cmd unwraps directly to claude.exe with --fixed prepended and stderr ignored
      spawner({ command: fixedArgsCmd, args: ['-p', 'hi'], cwd: npmDir, env, signal: abort.signal });
      expect(calls[0]!.command).toBe(claudeExe);
      expect(calls[0]!.args).toEqual(['--fixed', '-p', 'hi']);
      expect(calls[0]!.options).toMatchObject({
        detached: false,
        cwd: npmDir,
        env,
        signal: abort.signal,
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
      });

      // 2. Unwrappable, out-of-boundary, nested cross-dir, symlink-escaping, and excluded pwsh.exe wrappers
      //    MUST all stay wrapped through ComSpec /d /s /c instead of directly unwrapping.
      for (const blocked of [unwrappableCmd, absOutsideCmd, nestedCrossDirCmd, symlinkExeCmd, pwshCmd]) {
        const before = calls.length;
        spawner({ command: blocked, args: ['-p', 'hi'], cwd: npmDir, env, signal: abort.signal });
        const call = calls[before]!;
        expect(call.command, blocked).toBe('C:\\Windows\\System32\\cmd.exe');
        expect(call.args.slice(0, 3), blocked).toEqual(['/d', '/s', '/c']);
        expect(call.options, blocked).toMatchObject({
          detached: false,
          cwd: npmDir,
          env,
          signal: abort.signal,
          stdio: ['pipe', 'pipe', 'ignore'],
          shell: false,
          windowsVerbatimArguments: true,
          windowsHide: true,
        });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not deadlock when a child writes 1 MiB to stderr before outputting stdout and exiting', async () => {
    const spawner = createWindowsSafeSdkSpawner('win32')!;
    const child = spawner({
      command: process.execPath,
      args: ['-e', 'process.stderr.write("x".repeat(1024 * 1024), () => { process.stdout.write("done\\n"); });'],
      env: { ...process.env },
    });

    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child deadlocked on stderr pipe')), 5_000);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(exitCode).toBe(0);
    expect(stdout).toBe('done\n');
  });
});
