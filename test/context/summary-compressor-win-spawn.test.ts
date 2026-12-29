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

  it('unwraps fixed-arg .cmd shims and falls back to ComSpec /d /s /c for unwrappable .cmd wrappers on win32', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-win-spawn-'));
    try {
      const exeDir = path.join(tmpDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
      fs.mkdirSync(exeDir, { recursive: true });
      const claudeExe = path.join(exeDir, 'claude.exe');
      fs.writeFileSync(claudeExe, 'MZfake');

      const fixedArgsCmd = path.join(tmpDir, 'claude-fixed.cmd');
      fs.writeFileSync(
        fixedArgsCmd,
        '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" --fixed %*\r\n',
      );
      const unwrappableCmd = path.join(tmpDir, 'claude-tail.cmd');
      fs.writeFileSync(
        unwrappableCmd,
        '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %* --tail\r\n',
      );

      const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
      const fakeSpawn = vi.fn((command: string, args: string[], options: Record<string, unknown>) => {
        calls.push({ command, args, options });
        return new EventEmitter() as never;
      });
      const spawner = createWindowsSafeSdkSpawner('win32', fakeSpawn as never)!;
      expect(spawner).toBeTypeOf('function');

      const abort = new AbortController();
      const env = { COMSPEC: 'C:\\Windows\\System32\\cmd.exe', TEST_VAR: '1' };

      // Fixed-arg .cmd unwraps directly to claude.exe with --fixed prepended (no shell/EINVAL)
      spawner({ command: fixedArgsCmd, args: ['-p', 'hi'], cwd: tmpDir, env, signal: abort.signal });
      expect(calls[0]!.command).toBe(claudeExe);
      expect(calls[0]!.args).toEqual(['--fixed', '-p', 'hi']);
      expect(calls[0]!.options).toMatchObject({
        detached: false,
        cwd: tmpDir,
        env,
        signal: abort.signal,
        shell: false,
        windowsHide: true,
      });

      // Unwrappable .cmd routes cleanly through ComSpec /d /s /c with windowsVerbatimArguments
      spawner({ command: unwrappableCmd, args: ['-p', 'hi'], cwd: tmpDir, env, signal: abort.signal });
      expect(calls[1]!.command).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(calls[1]!.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(calls[1]!.options).toMatchObject({
        detached: false,
        cwd: tmpDir,
        env,
        signal: abort.signal,
        shell: false,
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
