import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';

import {
  normalizeTransportCwd,
  resolveBinaryOnWindows,
  getWindowsClaudeInstallCandidates,
  parseNpmCmdShim,
  resolveExecutableForSpawn,
  resolveClaudeCodePathForSdk,
  resolveCodexPathForPty,
  resolveCodexPathForSdk,
  resolveAgyPathForSdk,
  resolveGrokPathForSdk,
  resolveCursorPathForSdk,
  resolveCursorExecutableForSpawn,
  resolveCursorCmdLauncher,
  resolveCursorCmdLauncherPlan,
  resolveCursorLaunchPlan,
  hasPendingCursorStagedUpdate,
  resolveKimiPathForSdk,
  isExcludedWindowsCursorAgentPath,
  resolveWindowsCmdWrapper,
  prepareSpawnCommand,
} from '../../src/agent/transport-paths.js';

describe('normalizeTransportCwd', () => {
  it('returns an absolute cwd on non-Windows hosts', () => {
    const result = normalizeTransportCwd('test/fixtures');
    expect(result).toBeDefined();
    expect(result).not.toBe('test/fixtures');
  });

  it('normalizes backslashes to forward slashes on Windows', () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    try {
      expect(normalizeTransportCwd('C:\\Users\\admin\\project')).toBe('C:/Users/admin/project');
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }
  });
});

describe('resolveClaudeCodePathForSdk (macOS/Linux bundled-binary resolution)', () => {
  it('resolves the SDK-bundled claude binary to an absolute path (not bare "claude") so a sparse-PATH daemon works', () => {
    if (process.platform === 'win32') return; // Windows path is covered by its own tests
    const platformBinary = path.join(
      'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, 'claude',
    );
    const resolved = resolveClaudeCodePathForSdk('claude');
    if (fs.existsSync(platformBinary)) {
      // The bundled binary is installed (it is in this repo) → MUST resolve to an
      // absolute existing path, never bare 'claude' (which a systemd/launchd
      // daemon's sparse PATH cannot find). Regression guard for the old
      // non-Windows pass-through.
      expect(path.isAbsolute(resolved)).toBe(true);
      expect(fs.existsSync(resolved)).toBe(true);
      expect(path.basename(resolved)).toBe('claude');
    } else {
      // Platform binary genuinely not installed here → PATH fallback is acceptable.
      expect(resolved).toBe('claude');
    }
  });

  it('honours an explicit caller-provided binary path/name unchanged', () => {
    if (process.platform === 'win32') return;
    expect(resolveClaudeCodePathForSdk('/custom/bin/claude')).toBe('/custom/bin/claude');
    expect(resolveClaudeCodePathForSdk('claude-canary')).toBe('claude-canary');
  });
});

describe('resolveAgyPathForSdk (per-user and system candidate resolution)', () => {
  it('honours an explicit caller-provided binary path unchanged', () => {
    if (process.platform === 'win32') return;
    expect(resolveAgyPathForSdk('/custom/bin/agy')).toBe('/custom/bin/agy');
  });

  it('resolves agy from candidates or falls back gracefully', () => {
    if (process.platform === 'win32') return;
    const resolved = resolveAgyPathForSdk('agy');
    expect(typeof resolved).toBe('string');
    expect(resolved.length).toBeGreaterThan(0);
  });
});

describe('resolveGrokPathForSdk (per-user and system candidate resolution)', () => {
  it('honours an explicit caller-provided binary path unchanged', () => {
    if (process.platform === 'win32') return;
    expect(resolveGrokPathForSdk('/custom/bin/grok')).toBe('/custom/bin/grok');
  });

  it('resolves grok from candidates or falls back gracefully', () => {
    if (process.platform === 'win32') return;
    const resolved = resolveGrokPathForSdk('grok');
    expect(typeof resolved).toBe('string');
    expect(resolved.length).toBeGreaterThan(0);
  });

  it('resolves grok from GROK_HOME candidate when configured', () => {
    if (process.platform === 'win32') return;
    const origHome = process.env.GROK_HOME;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'grok-home-'));
    try {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const fakeGrok = path.join(binDir, 'grok');
      fs.writeFileSync(fakeGrok, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(fakeGrok, 0o755);

      process.env.GROK_HOME = tmpDir;
      expect(resolveGrokPathForSdk('grok')).toBe(fakeGrok);
    } finally {
      if (origHome === undefined) {
        delete process.env.GROK_HOME;
      } else {
        process.env.GROK_HOME = origHome;
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});

describe('resolveCursorPathForSdk (cursor-agent and agent resolution)', () => {
  it('honours an explicit caller-provided binary path unchanged', () => {
    if (process.platform === 'win32') return;
    expect(resolveCursorPathForSdk('/custom/bin/agent')).toBe('/custom/bin/agent');
  });

  it('prefers PATH cursor-agent and falls back to ~/.local/bin/agent on sparse daemon PATH', () => {
    if (process.platform === 'win32') return;
    const origHome = process.env.HOME;
    const origPath = process.env.PATH;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cursor-home-'));
    try {
      const localBin = path.join(tmpDir, '.local', 'bin');
      const customPathBin = path.join(tmpDir, 'path-bin');
      fs.mkdirSync(localBin, { recursive: true });
      fs.mkdirSync(customPathBin, { recursive: true });

      const fakeAgent = path.join(localBin, 'agent');
      fs.writeFileSync(fakeAgent, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(fakeAgent, 0o755);

      process.env.HOME = tmpDir;
      process.env.PATH = '/nonexistent';
      expect(resolveCursorPathForSdk('cursor-agent')).toBe(fakeAgent);

      const fakePathCursor = path.join(customPathBin, 'cursor-agent');
      fs.writeFileSync(fakePathCursor, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(fakePathCursor, 0o755);

      process.env.PATH = customPathBin;
      expect(resolveCursorPathForSdk('cursor-agent')).toBe(fakePathCursor);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  it('skips non-executable 0644 cursor-agent files in PATH and picks downstream executable cursor-agent or agent', () => {
    if (process.platform === 'win32') return;
    const origHome = process.env.HOME;
    const origPath = process.env.PATH;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cursor-exec-'));
    try {
      const badDir = path.join(tmpDir, 'bad-bin');
      const goodDir = path.join(tmpDir, 'good-bin');
      const localBin = path.join(tmpDir, '.local', 'bin');
      fs.mkdirSync(badDir, { recursive: true });
      fs.mkdirSync(goodDir, { recursive: true });
      fs.mkdirSync(localBin, { recursive: true });

      // Non-executable 0644 file shadowing PATH
      const nonExecCursor = path.join(badDir, 'cursor-agent');
      fs.writeFileSync(nonExecCursor, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(nonExecCursor, 0o644);

      process.env.HOME = tmpDir;
      process.env.PATH = badDir;
      expect(resolveCursorPathForSdk('cursor-agent')).toBe('cursor-agent');

      // Fallback executable agent in ~/.local/bin wins over non-executable PATH entry
      const localAgent = path.join(localBin, 'agent');
      fs.writeFileSync(localAgent, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(localAgent, 0o755);
      expect(resolveCursorPathForSdk('cursor-agent')).toBe(localAgent);

      // Downstream executable cursor-agent in PATH wins over fallback agent
      const execCursor = path.join(goodDir, 'cursor-agent');
      fs.writeFileSync(execCursor, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(execCursor, 0o755);
      process.env.PATH = `${badDir}:${goodDir}`;
      expect(resolveCursorPathForSdk('cursor-agent')).toBe(execCursor);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  it('resolves official Windows cursor-agent.cmd -> .ps1 launcher, respects active.txt and fixed argv, and rejects ungrounded wrappers without affecting non-Cursor shims', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origPathExt = process.env.PATHEXT;
    const origLocalAppData = process.env.LOCALAPPDATA;
    const origUserProfile = process.env.USERPROFILE;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cursor-win-cmd-'));
    try {
      const badDir = path.join(tmpDir, 'bad-path');
      const goodDir = path.join(tmpDir, 'good-path');
      const vOld = path.join(goodDir, 'versions', '2026.05.05-a1b2c3d');
      const vNew = path.join(goodDir, 'versions', '2026.11.22-e9042b2');
      fs.mkdirSync(badDir, { recursive: true });
      fs.mkdirSync(vOld, { recursive: true });
      fs.mkdirSync(vNew, { recursive: true });

      const oldNode = path.join(vOld, 'node.exe');
      const oldIndex = path.join(vOld, 'index.js');
      const newNode = path.join(vNew, 'node.exe');
      const newIndex = path.join(vNew, 'index.js');
      fs.writeFileSync(oldNode, 'old node');
      fs.writeFileSync(oldIndex, 'console.log("old");\n');
      fs.writeFileSync(newNode, 'new node');
      fs.writeFileSync(newIndex, 'console.log("new");\n');

      // Dir 1 shadows cursor-agent with BOTH an extensionless POSIX script AND a broken unlaunchable .cmd
      fs.writeFileSync(path.join(badDir, 'cursor-agent'), '#!/bin/sh\n');
      fs.writeFileSync(path.join(badDir, 'cursor-agent.cmd'), '@echo off\r\necho broken wrapper\r\n');

      // Dir 2 has the real Windows release package launcher (`agent.cmd` -> `cursor-agent.ps1`)
      const agentCmd = path.join(goodDir, 'agent.cmd');
      const agentPs1 = path.join(goodDir, 'cursor-agent.ps1');
      fs.writeFileSync(agentCmd, [
        '@echo off',
        'rem cursor-agent-promote-staged',
        'if exist "%~dp0versions\\promote-staged.cmd" call "%~dp0versions\\promote-staged.cmd"',
        'if errorlevel 1 exit /b 1',
        'setlocal enabledelayedexpansion',
        'set "CURSOR_INVOKED_AS=%~nx0"',
        'set "SCRIPT_DIR=%~dp0"',
        'if "%SCRIPT_DIR:~-1%"=="\\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"',
        '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*',
      ].join('\r\n'));
      fs.writeFileSync(agentPs1, [
        '$scriptPath = Split-Path -parent $MyInvocation.MyCommand.Definition',
        'function Parse-VersionString { param([string]$versionString) $p = $versionString.Split("-")[0].Split("."); return [int]($p[0] + $p[1].PadLeft(2,"0") + $p[2].PadLeft(2,"0")) }',
        '$versionDir = Get-ChildItem -Path "$scriptPath\\versions" -Directory | Where-Object { $_.Name -match \'^\\d{4}\\.\\d{1,2}\\.\\d{1,2}(-\\d{2}-\\d{2}-\\d{2})?-[a-f0-9]+$\' } | Sort-Object { Parse-VersionString $_.Name } -Descending | Select-Object -First 1',
        '$versionName = $versionDir.Name',
        '$nodePath = "$scriptPath\\versions\\$versionName\\node.exe"',
        '& "$nodePath" "$scriptPath\\versions\\$versionName\\index.js" $args',
      ].join('\n'));

      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.PATH = `${badDir};${goodDir}`;
      process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
      process.env.LOCALAPPDATA = tmpDir;
      process.env.USERPROFILE = tmpDir;

      // Skips dir1 POSIX cursor-agent + broken cursor-agent.cmd, picks dir2 official agent.cmd:
      // launchPlan preserves powershell.exe -File cursor-agent.ps1 for promoteStep while direct runs bundled node.exe + index.js
      const expectedPsPromote = {
        executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        prependArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', agentPs1],
      };
      expect(resolveCursorPathForSdk('cursor-agent')).toBe(agentCmd);
      expect(resolveCursorExecutableForSpawn('cursor-agent')).toEqual({
        executable: newNode,
        prependArgs: [newIndex],
      });
      const initialPlan = resolveCursorLaunchPlan('cursor-agent');
      expect(initialPlan.direct).toEqual({ executable: newNode, prependArgs: [newIndex] });
      expect(initialPlan.promoteStep).toEqual(expectedPsPromote);
      expect(hasPendingCursorStagedUpdate(initialPlan)).toBe(false);

      // When installer staged 2026.12.new alongside existing versions with promote-staged hook,
      // hasPendingCursorStagedUpdate triggers while official PowerShell promoteStep + direct fallback stay grounded.
      const stagedNewDir = path.join(goodDir, 'versions', '2026.12.01-f1e2d3c.new');
      fs.mkdirSync(stagedNewDir, { recursive: true });
      fs.writeFileSync(path.join(stagedNewDir, 'node.exe'), 'staged node');
      fs.writeFileSync(path.join(stagedNewDir, 'index.js'), 'console.log("staged");\n');
      fs.writeFileSync(path.join(goodDir, 'versions', 'promote-staged.cmd'), '@echo off\r\nexit /b 0\r\n');
      const ps1WithHook = [
        '# cursor-agent-promote-staged',
        '$promoteStaged = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Definition) "versions\\promote-staged.cmd"',
        'if (Test-Path -LiteralPath $promoteStaged) { & $promoteStaged }',
        fs.readFileSync(agentPs1, 'utf8'),
      ].join('\n');
      fs.writeFileSync(agentPs1, ps1WithHook);
      const stagedPlan = resolveCursorLaunchPlan('cursor-agent');
      expect(stagedPlan.direct).toEqual({ executable: newNode, prependArgs: [newIndex] });
      expect(stagedPlan.promoteStep).toEqual(expectedPsPromote);
      expect(hasPendingCursorStagedUpdate(stagedPlan)).toBe(true);

      // Staged `.new`-only (no active version dir yet): promoteStep + stagedVersionsDir present,
      // but direct MUST be null so `.new` is never executed if promote-staged fails or does not activate it.
      const stagedOnlyDir = path.join(tmpDir, 'staged-only-ps');
      const stagedOnlyVerDir = path.join(stagedOnlyDir, 'versions', '2026.12.01-f1e2d3c.new');
      fs.mkdirSync(stagedOnlyVerDir, { recursive: true });
      fs.writeFileSync(path.join(stagedOnlyVerDir, 'node.exe'), 'staged node');
      fs.writeFileSync(path.join(stagedOnlyVerDir, 'index.js'), 'console.log("staged");\n');
      fs.writeFileSync(path.join(stagedOnlyDir, 'versions', 'promote-staged.cmd'), '@echo off\r\nexit /b 1\r\n');
      const stagedOnlyPs1 = path.join(stagedOnlyDir, 'cursor-agent.ps1');
      fs.writeFileSync(stagedOnlyPs1, [
        '# cursor-agent-promote-staged',
        '$promoteStaged = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Definition) "versions\\promote-staged.cmd"',
        'if (Test-Path -LiteralPath $promoteStaged) { & $promoteStaged }',
        '$scriptPath = Split-Path -parent $MyInvocation.MyCommand.Definition',
        'function Parse-VersionString { param([string]$versionString) $p = $versionString.Split("-")[0].Split("."); return [int]($p[0] + $p[1].PadLeft(2,"0") + $p[2].PadLeft(2,"0")) }',
        '$versionDir = Get-ChildItem -Path "$scriptPath\\versions"',
        '& "$nodePath" "$scriptPath\\versions\\$versionName\\index.js" $args',
      ].join('\n'));
      const stagedOnlyCmd = path.join(stagedOnlyDir, 'cursor-agent.cmd');
      fs.writeFileSync(stagedOnlyCmd, [
        '@echo off',
        '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cursor-agent.ps1" %*',
      ].join('\r\n'));
      const stagedOnlyPlan = resolveCursorCmdLauncherPlan(stagedOnlyCmd);
      expect(stagedOnlyPlan).not.toBeNull();
      expect(stagedOnlyPlan?.direct).toBeNull();
      expect(stagedOnlyPlan?.promoteStep).toEqual({
        executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        prependArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stagedOnlyPs1],
      });
      expect(hasPendingCursorStagedUpdate(stagedOnlyPlan!)).toBe(true);
      expect(resolveCursorCmdLauncher(stagedOnlyCmd)).toBeNull();
      expect(resolveCursorExecutableForSpawn(stagedOnlyCmd)).toEqual({
        executable: stagedOnlyCmd,
        prependArgs: [],
      });

      // Forged/staged active.txt pins (`.new`, `.NEW`, trailing-dot Windows synonyms) in BOTH
      // `versions/active.txt` and `scriptPath/active.txt` must NEVER populate `direct` with `.new`;
      // `promoteStep` stays armed and `direct` remains null until a formal active dir exists.
      for (const pinLoc of [
        path.join(stagedOnlyDir, 'versions', 'active.txt'),
        path.join(stagedOnlyDir, 'active.txt'),
      ]) {
        for (const badPin of [
          '2026.12.01-f1e2d3c.new',
          '2026.12.01-f1e2d3c.NEW',
          '2026.12.01-f1e2d3c.new.',
        ]) {
          fs.writeFileSync(pinLoc, `${badPin}\n`);
          const forgedPlan = resolveCursorCmdLauncherPlan(stagedOnlyCmd);
          expect(forgedPlan?.direct).toBeNull();
          expect(forgedPlan?.promoteStep).toEqual({
            executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            prependArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stagedOnlyPs1],
          });
          expect(hasPendingCursorStagedUpdate(forgedPlan!)).toBe(true);
          expect(resolveCursorCmdLauncher(stagedOnlyCmd)).toBeNull();
        }
        fs.unlinkSync(pinLoc);
      }

      // Healthy formal pin in active.txt continues to select the exact formal version directory.
      const activeTxt = path.join(goodDir, 'versions', 'active.txt');
      fs.writeFileSync(activeTxt, '2026.05.05-a1b2c3d\n');
      expect(resolveCursorCmdLauncher(agentCmd)).toEqual({ executable: oldNode, prependArgs: [oldIndex] });

      // Forged .new pin when healthy formal version(s) ALSO exist alongside .new falls back ONLY to healthy formal dirs.
      fs.writeFileSync(activeTxt, '2026.12.01-f1e2d3c.new\n');
      const forgedWithHealthyPlan = resolveCursorCmdLauncherPlan(agentCmd);
      expect(forgedWithHealthyPlan?.direct).toEqual({ executable: newNode, prependArgs: [newIndex] });
      expect(forgedWithHealthyPlan?.promoteStep).toEqual(expectedPsPromote);
      fs.unlinkSync(activeTxt);

      // Even if active.txt points to a missing version, static .ps1 launchability fails closed -> bad wrapper rejected
      fs.writeFileSync(activeTxt, '2099.01.01-missing\n');
      expect(resolveCursorCmdLauncher(agentCmd)).toBeNull();
      fs.unlinkSync(activeTxt);

      // PATHEXT=.PS1;.EXE;.CMD with standalone cursor-agent.ps1 (no .cmd/.exe) must ignore .ps1 and match downstream agent.exe
      const ps1OnlyDir = path.join(tmpDir, 'ps1-only');
      const exeFallbackDir = path.join(tmpDir, 'exe-fallback');
      fs.mkdirSync(ps1OnlyDir, { recursive: true });
      fs.mkdirSync(exeFallbackDir, { recursive: true });
      fs.writeFileSync(path.join(ps1OnlyDir, 'cursor-agent.ps1'), 'Write-Output "ps1"\n');
      const fallbackExe = path.join(exeFallbackDir, 'agent.exe');
      fs.writeFileSync(fallbackExe, 'fake exe');
      process.env.PATHEXT = '.PS1;.EXE;.CMD';
      process.env.PATH = ps1OnlyDir;
      process.env.LOCALAPPDATA = path.join(tmpDir, 'empty-local');
      process.env.USERPROFILE = path.join(tmpDir, 'empty-profile');
      expect(resolveCursorPathForSdk('cursor-agent')).toBe('cursor-agent');
      expect(resolveCursorExecutableForSpawn('cursor-agent')).toEqual({
        executable: 'cursor-agent',
        prependArgs: [],
      });
      process.env.PATH = `${ps1OnlyDir};${exeFallbackDir}`;
      expect(resolveCursorPathForSdk('cursor-agent')).toBe(fallbackExe);
      expect(resolveCursorExecutableForSpawn('cursor-agent')).toEqual({
        executable: fallbackExe,
        prependArgs: [],
      });

      // Explicit missing bundled node.exe (even with existing index.js) must reject the broken .cmd and continue search
      const missingNodeDir = path.join(tmpDir, 'missing-node-cmd');
      fs.mkdirSync(missingNodeDir, { recursive: true });
      fs.writeFileSync(path.join(missingNodeDir, 'index.js'), 'console.log("orphan");\n');
      const missingNodeCmd = path.join(missingNodeDir, 'cursor-agent.cmd');
      fs.writeFileSync(missingNodeCmd, '"%~dp0missing\\node.exe" "%~dp0index.js" %*\r\n');
      expect(resolveCursorCmdLauncher(missingNodeCmd)).toBeNull();
      process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
      process.env.PATH = `${missingNodeDir};${exeFallbackDir}`;
      expect(resolveCursorPathForSdk('cursor-agent')).toBe(fallbackExe);
      expect(resolveCursorExecutableForSpawn('cursor-agent')).toEqual({
        executable: fallbackExe,
        prependArgs: [],
      });

      // Preserves fixed argv flags (e.g. --use-system-ca) in native Cursor launcher without dropping them
      const fixedCmd = path.join(goodDir, 'agent-fixed.cmd');
      fs.writeFileSync(fixedCmd, [
        '@echo off',
        'rem cursor-agent-promote-staged',
        'if exist "%~dp0versions\\promote-staged.cmd" call "%~dp0versions\\promote-staged.cmd"',
        'set "NODE_BIN=%~dp0versions\\2026.11.22-e9042b2\\node.exe"',
        'set "ENTRY=%~dp0versions\\2026.11.22-e9042b2\\index.js"',
        '"%NODE_BIN%" --use-system-ca "%ENTRY%" %*',
      ].join('\r\n'));
      expect(resolveCursorExecutableForSpawn(fixedCmd)).toEqual({
        executable: newNode,
        prependArgs: ['--use-system-ca', newIndex],
      });

      // Ungrounded random .cmd alongside versions/ must NOT guess latest versions/* dir
      const bogusCmd = path.join(goodDir, 'bogus.cmd');
      fs.writeFileSync(bogusCmd, '@echo off\r\necho not a valid launcher\r\n');
      expect(resolveCursorCmdLauncher(bogusCmd)).toBeNull();

      // Shared non-Cursor resolveExecutableForSpawn must keep npm shim semantics even if preflight.exe exists
      const npmRoot = path.join(tmpDir, 'npm-codex');
      const codexJsDir = path.join(npmRoot, 'node_modules', '@openai', 'codex', 'bin');
      fs.mkdirSync(codexJsDir, { recursive: true });
      const codexJs = path.join(codexJsDir, 'codex.js');
      const preflightExe = path.join(npmRoot, 'preflight.exe');
      fs.writeFileSync(codexJs, 'console.log("codex");\n');
      fs.writeFileSync(preflightExe, 'fake preflight');
      const codexCmd = path.join(npmRoot, 'codex.cmd');
      fs.writeFileSync(codexCmd, [
        '@ECHO off',
        'if exist "%dp0%\\preflight.exe" "%dp0%\\preflight.exe" --check',
        'SET dp0=%~dp0',
        '"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ].join('\r\n'));
      expect(resolveExecutableForSpawn(codexCmd)).toEqual({
        executable: process.execPath,
        prependArgs: [codexJs],
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
      if (origPathExt === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = origPathExt;
      if (origLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = origLocalAppData;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});

describe('parseNpmCmdShim', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'shim-test-'));
  });
  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('extracts the underlying .js path from an npm-style cmd shim', () => {
    const shim = path.join(tmpDir, 'codex.cmd');
    fs.writeFileSync(shim,
      '@ECHO off\r\n' +
      'GOTO start\r\n' +
      ':find_dp0\r\n' +
      'SET dp0=%~dp0\r\n' +
      'EXIT /b\r\n' +
      ':start\r\n' +
      'SETLOCAL\r\n' +
      'CALL :find_dp0\r\n' +
      'IF EXIST "%dp0%\\node.exe" (\r\n' +
      '  SET "_prog=%dp0%\\node.exe"\r\n' +
      ') ELSE (\r\n' +
      '  SET "_prog=node"\r\n' +
      ')\r\n' +
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    const scriptPath = parseNpmCmdShim(shim);
    expect(scriptPath).toBeTruthy();
    expect(scriptPath?.replace(/\\/g, '/')).toContain('node_modules/@openai/codex/bin/codex.js');
  });

  it('returns null for files that are not npm shims', () => {
    const notShim = path.join(tmpDir, 'random.cmd');
    fs.writeFileSync(notShim, '@echo hello\r\n');
    expect(parseNpmCmdShim(notShim)).toBeNull();
  });

  it('returns null for non-existent files', () => {
    expect(parseNpmCmdShim(path.join(tmpDir, 'does-not-exist.cmd'))).toBeNull();
  });
});

describe('resolveBinaryOnWindows', () => {
  it('returns input unchanged on non-Windows', () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      expect(resolveBinaryOnWindows('claude')).toBe('claude');
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }
  });

  it('returns input unchanged when binary is not found on PATH', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = '';
    try {
      expect(resolveBinaryOnWindows('xyz-not-real-bin')).toBe('xyz-not-real-bin');
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
    }
  });

  it('prefers .cmd over extensionless Unix shim', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origPathExt = process.env.PATHEXT;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'resolve-test-'));
    fs.writeFileSync(path.join(tmpDir, 'tool'), '#!/bin/sh\necho hi\n');
    fs.writeFileSync(path.join(tmpDir, 'tool.cmd'), '@echo off\r\necho hi\r\n');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = tmpDir;
    // Lowercase PATHEXT — Linux test runners are case-sensitive and the file
    // we created above is `tool.cmd`. On real Windows the FS is
    // case-insensitive so this works there too.
    process.env.PATHEXT = '.com;.exe;.bat;.cmd';
    try {
      const resolved = resolveBinaryOnWindows('tool');
      expect(resolved.toLowerCase().endsWith('.cmd')).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
      if (origPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = origPathExt;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to APPDATA npm shims when PATH is missing', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origAppData = process.env.APPDATA;
    const origPathExt = process.env.PATHEXT;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'resolve-appdata-test-'));
    const npmDir = path.join(tmpDir, 'npm');
    fs.mkdirSync(npmDir, { recursive: true });
    fs.writeFileSync(path.join(npmDir, 'claude.cmd'), '@echo off\r\necho hi\r\n');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = '';
    process.env.APPDATA = tmpDir;
    process.env.PATHEXT = '.com;.exe;.bat;.cmd';
    try {
      const resolved = resolveBinaryOnWindows('claude');
      expect(resolved.toLowerCase().endsWith(path.join('npm', 'claude.cmd').toLowerCase())).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
      if (origAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = origAppData;
      if (origPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = origPathExt;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('resolveKimiPathForSdk (v2 + legacy fallback)', () => {
  it('prefers KIMI_CLI_PATH, then KIMI_CODE_HOME/bin, then ~/.kimi-code/bin, before ~/.local/bin', () => {
    if (process.platform === 'win32') return;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'kimi-tp-test-'));
    try {
      const makeExec = (rel: string): string => {
        const p = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, '#!/bin/sh\nexit 0\n');
        fs.chmodSync(p, 0o755);
        return p;
      };
      const overrideBin = makeExec('custom/kimi-override');
      const customHomeBin = makeExec('kimi-home/bin/kimi');
      const v2Bin = makeExec('.kimi-code/bin/kimi');
      const legacyBin = makeExec('.local/bin/kimi');

      expect(resolveKimiPathForSdk('kimi', {
        HOME: tmpDir,
        KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
        KIMI_CLI_PATH: overrideBin,
        PATH: '/usr/bin',
      })).toBe(overrideBin);
      expect(resolveKimiPathForSdk('kimi', {
        HOME: tmpDir,
        KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
        PATH: '/usr/bin',
      })).toBe(customHomeBin);
      expect(resolveKimiPathForSdk('kimi', { HOME: tmpDir, PATH: '/usr/bin' })).toBe(v2Bin);
      fs.rmSync(v2Bin);
      expect(resolveKimiPathForSdk('kimi', { HOME: tmpDir, PATH: '/usr/bin' })).toBe(legacyBin);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('resolveExecutableForSpawn', () => {
  it('returns input unchanged on non-Windows', () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const r = resolveExecutableForSpawn('claude');
      expect(r.executable).toBe('claude');
      expect(r.prependArgs).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
    }
  });

  it('returns .exe paths unchanged with no prepended args', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origPathExt = process.env.PATHEXT;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'spawn-exe-test-'));
    fs.writeFileSync(path.join(tmpDir, 'tool.exe'), 'fake exe');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = tmpDir;
    process.env.PATHEXT = '.com;.exe;.bat;.cmd';
    try {
      const r = resolveExecutableForSpawn('tool');
      expect(r.executable.toLowerCase().endsWith('.exe')).toBe(true);
      expect(r.prependArgs).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
      if (origPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = origPathExt;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses npm .cmd shim and returns (node.exe, [scriptPath])', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origPathExt = process.env.PATHEXT;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'spawn-shim-test-'));
    const scriptDir = path.join(tmpDir, 'node_modules', '@scope', 'pkg', 'bin');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, 'cli.js'), '#!/usr/bin/env node\n');
    const shim = path.join(tmpDir, 'mytool.cmd');
    fs.writeFileSync(shim,
      '@ECHO off\r\n' +
      'CALL :find_dp0\r\n' +
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@scope\\pkg\\bin\\cli.js" %*\r\n');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = tmpDir;
    process.env.PATHEXT = '.com;.exe;.bat;.cmd';
    try {
      const r = resolveExecutableForSpawn('mytool');
      // executable should be node.exe (process.execPath)
      expect(r.executable.toLowerCase()).toContain('node');
      // prependArgs should contain the .js path
      expect(r.prependArgs).toHaveLength(1);
      expect(r.prependArgs[0].replace(/\\/g, '/')).toContain('node_modules/@scope/pkg/bin/cli.js');
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
      if (origPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = origPathExt;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to passthrough for unknown extensions', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = '';
    try {
      const r = resolveExecutableForSpawn('xyz-not-real');
      expect(r.executable).toBe('xyz-not-real');
      expect(r.prependArgs).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
    }
  });
});

describe('resolveCodexPathForSdk', () => {
  it('resolves ~/.codex/bin/codex under sparse PATH while preserving PATH priority and explicit paths', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'codex-path-test-'));
    const origHome = process.env.HOME;
    const origPath = process.env.PATH;
    try {
      const codexHomeBin = path.join(tmpDir, '.codex', 'bin');
      const pathBin = path.join(tmpDir, 'path-bin');
      fs.mkdirSync(codexHomeBin, { recursive: true });
      fs.mkdirSync(pathBin, { recursive: true });
      const homeCodex = path.join(codexHomeBin, 'codex');
      fs.writeFileSync(homeCodex, '#!/bin/sh\necho 0.172.0\n', { mode: 0o755 });

      process.env.HOME = tmpDir;
      process.env.PATH = '/nonexistent-sparse-dir';
      expect(resolveCodexPathForSdk('codex')).toBe(homeCodex);

      // When PATH contains an executable `codex`, PATH takes precedence
      const pathCodex = path.join(pathBin, 'codex');
      fs.writeFileSync(pathCodex, '#!/bin/sh\necho 0.172.0\n', { mode: 0o755 });
      process.env.PATH = pathBin;
      expect(resolveCodexPathForSdk('codex')).toBe('codex');

      // Elevation guard skips ~/.codex/bin fallback for elevated callers while preserving PATH & explicit paths
      expect(resolveCodexPathForSdk('codex', { homeDir: tmpDir, env: { PATH: '/nonexistent-sparse-dir' }, isElevated: true })).toBe('codex');
      expect(resolveCodexPathForPty('codex', { homeDir: tmpDir, env: { PATH: '/nonexistent-sparse-dir' }, isElevated: true })).toBe('codex');
      expect(resolveCodexPathForPty('codex', { homeDir: tmpDir, env: { PATH: '/nonexistent-sparse-dir' }, isElevated: false })).toBe(homeCodex);

      // Root running for /root is allowed, root with non-/root home is refused
      expect(resolveCodexPathForSdk('codex', { homeDir: '/tmp/non-root-home', env: { PATH: '/nonexistent-sparse-dir' }, isElevated: true })).toBe('codex');

      // Windows npm .cmd shim: SDK unwraps to .js for direct node spawn, PTY keeps shim command (never .js)
      const winFake = fs.mkdtempSync(path.join(require('os').tmpdir(), 'codex-win-shim-'));
      try {
        const npmBin = path.join(winFake, 'npm-bin');
        const pkgDir = path.join(npmBin, 'node_modules', '@openai', 'codex', 'bin');
        fs.mkdirSync(pkgDir, { recursive: true });
        const scriptJs = path.join(pkgDir, 'codex.js');
        const cmdShim = path.join(npmBin, 'codex.cmd');
        fs.writeFileSync(scriptJs, 'console.log("ok");\n');
        fs.writeFileSync(cmdShim, `@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`);

        expect(resolveCodexPathForSdk('codex', {
          platform: 'win32',
          env: { PATH: npmBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          isElevated: false,
        })).toBe(scriptJs);

        expect(resolveCodexPathForPty('codex', {
          platform: 'win32',
          env: { PATH: npmBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          isElevated: false,
        })).toBe('codex');

        // Global npm dir outside PATH still unwraps for SDK and keeps .cmd for PTY
        expect(resolveCodexPathForSdk('codex', {
          platform: 'win32',
          env: { PATH: 'C:\\Windows\\System32', APPDATA: winFake, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          homeDir: path.join(winFake, 'no-home'),
          isElevated: false,
        })).toBe('codex');

        const appNpm = path.join(winFake, 'npm');
        const appPkgDir = path.join(appNpm, 'node_modules', '@openai', 'codex', 'bin');
        fs.mkdirSync(appPkgDir, { recursive: true });
        const appJs = path.join(appPkgDir, 'codex.js');
        const appCmd = path.join(appNpm, 'codex.cmd');
        fs.writeFileSync(appJs, 'console.log("ok");\n');
        fs.writeFileSync(appCmd, `@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`);

        expect(resolveCodexPathForSdk('codex', {
          platform: 'win32',
          env: { PATH: 'C:\\Windows\\System32', APPDATA: winFake, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          homeDir: path.join(winFake, 'no-home'),
          isElevated: false,
        })).toBe(appJs);
        expect(resolveCodexPathForPty('codex', {
          platform: 'win32',
          env: { PATH: 'C:\\Windows\\System32', APPDATA: winFake, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          homeDir: path.join(winFake, 'no-home'),
          isElevated: false,
        })).toBe(appCmd);
      } finally {
        fs.rmSync(winFake, { recursive: true, force: true });
      }

      // Explicit custom paths are preserved verbatim
      expect(resolveCodexPathForSdk('/custom/bin/codex')).toBe('/custom/bin/codex');
    } finally {
      if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
      if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('resolveClaudeCodePathForSdk', () => {
  it('returns the underlying js entrypoint for npm cmd shims', () => {
    const origPlatform = process.platform;
    const origPath = process.env.PATH;
    const origPathExt = process.env.PATHEXT;
    const origAppData = process.env.APPDATA;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'claude-sdk-path-test-'));
    const npmDir = path.join(tmpDir, 'npm');
    const scriptDir = path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, 'claude.js'), '#!/usr/bin/env node\n');
    fs.writeFileSync(
      path.join(npmDir, 'claude.cmd'),
      '@ECHO off\r\n' +
      'CALL :find_dp0\r\n' +
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.js" %*\r\n',
    );
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = '';
    process.env.APPDATA = tmpDir;
    process.env.PATHEXT = '.com;.exe;.bat;.cmd';
    try {
      const resolved = resolveClaudeCodePathForSdk();
      expect(resolved.replace(/\\/g, '/')).toContain('node_modules/@anthropic-ai/claude-code/bin/claude.js');
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      process.env.PATH = origPath;
      if (origAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = origAppData;
      if (origPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = origPathExt;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('resolveKimiPathForSdk (v2 + legacy fallback)', () => {
  it('prefers KIMI_CLI_PATH, then KIMI_CODE_HOME/bin, then ~/.kimi-code/bin, before ~/.local/bin', () => {
    if (process.platform === 'win32') return;
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'kimi-tp-test-'));
    try {
      const makeExec = (rel: string): string => {
        const p = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, '#!/bin/sh\nexit 0\n');
        fs.chmodSync(p, 0o755);
        return p;
      };
      const overrideBin = makeExec('custom/kimi-override');
      const customHomeBin = makeExec('kimi-home/bin/kimi');
      const v2Bin = makeExec('.kimi-code/bin/kimi');
      const legacyBin = makeExec('.local/bin/kimi');

      expect(resolveKimiPathForSdk('kimi', {
        HOME: tmpDir,
        KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
        KIMI_CLI_PATH: overrideBin,
        PATH: '/usr/bin',
      })).toBe(overrideBin);
      expect(resolveKimiPathForSdk('kimi', {
        HOME: tmpDir,
        KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
        PATH: '/usr/bin',
      })).toBe(customHomeBin);
      expect(resolveKimiPathForSdk('kimi', { HOME: tmpDir, PATH: '/usr/bin' })).toBe(v2Bin);
      fs.rmSync(v2Bin);
      expect(resolveKimiPathForSdk('kimi', { HOME: tmpDir, PATH: '/usr/bin' })).toBe(legacyBin);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves Windows Path, Pathext, AppData, UserProfile, LocalAppData, and ProgramFiles case-insensitively', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-env-case-'));
    try {
      const binDir = path.join(tmpDir, 'custom-bin');
      const appDataDir = path.join(tmpDir, 'AppData');
      const appDataNpmDir = path.join(appDataDir, 'npm');
      const userProfileDir = path.join(tmpDir, 'UserProfile');
      const userNpmDir = path.join(userProfileDir, 'AppData', 'Roaming', 'npm');
      const localAppData = path.join(tmpDir, 'LocalAppData');
      const progFiles = path.join(tmpDir, 'ProgramFiles');
      const progFilesX86 = path.join(tmpDir, 'ProgramFilesX86');
      for (const dir of [binDir, appDataNpmDir, userNpmDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const binCmd = path.join(binDir, 'claude.cmd');
      const appDataCodex = path.join(appDataNpmDir, 'codex.cmd');
      const userTool = path.join(userNpmDir, 'tool.bat');
      fs.writeFileSync(binCmd, '@echo off\r\n');
      fs.writeFileSync(appDataCodex, '@echo off\r\n');
      fs.writeFileSync(userTool, '@echo off\r\n');

      expect(resolveBinaryOnWindows('claude', { Path: binDir, Pathext: '.cmd' }, 'win32')).toBe(binCmd);
      expect(resolveBinaryOnWindows('codex', { Path: '', AppData: appDataDir, Pathext: '.cmd' }, 'win32')).toBe(appDataCodex);
      expect(resolveBinaryOnWindows('tool', { Path: '', UserProfile: userProfileDir, Pathext: '.bat' }, 'win32')).toBe(userTool);

      const candidates = getWindowsClaudeInstallCandidates('claude', {
        AppData: appDataDir,
        UserProfile: userProfileDir,
        LocalAppData: localAppData,
        programfiles: progFiles,
        'programfiles(x86)': progFilesX86,
      });
      expect(candidates).toContain(path.join(appDataNpmDir, 'claude.exe'));
      expect(candidates).toContain(path.join(userNpmDir, 'claude.exe'));
      expect(candidates).toContain(path.join(localAppData, 'Programs', 'Claude', 'claude.exe'));
      expect(candidates).toContain(path.join(progFiles, 'Claude', 'claude.exe'));
      expect(candidates).toContain(path.join(progFilesX86, 'Claude', 'claude.exe'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Windows .cmd unwrapping, prepareSpawnCommand, and Grok/Cursor agent collision guard', () => {
  it('unwraps extensionless npm JS bins inside parseNpmCmdShim while rejecting PE binaries and path escapes', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-cmd-unwrap-'));
    try {
      const prefixDir = path.join(tmpDir, 'npm-prefix');
      const binDir = path.join(prefixDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const nodeExe = path.join(prefixDir, 'node.exe');
      fs.writeFileSync(nodeExe, 'MZfake');

      const extensionlessJs = path.join(binDir, 'codebuddy');
      fs.writeFileSync(extensionlessJs, '#!/usr/bin/env node\nconsole.log("ok");\n');
      const shimCmd = path.join(prefixDir, 'codebuddy.cmd');
      fs.writeFileSync(
        shimCmd,
        `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n`,
      );
      expect(parseNpmCmdShim(shimCmd)).toBe(extensionlessJs);
      expect(resolveExecutableForSpawn(shimCmd, {}, 'win32')).toEqual({
        executable: process.execPath,
        prependArgs: [extensionlessJs],
      });

      // `%~dp0` form with explicit `%~dp0\node.exe`
      const tildeCmd = path.join(prefixDir, 'codebuddy-tilde.cmd');
      fs.writeFileSync(
        tildeCmd,
        `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n`,
      );
      expect(parseNpmCmdShim(tildeCmd)).toBe(extensionlessJs);

      // Rejects DOS/PE binary disguised without extension
      const peTarget = path.join(binDir, 'pe-bin');
      fs.writeFileSync(peTarget, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
      const peShim = path.join(prefixDir, 'pe.cmd');
      fs.writeFileSync(peShim, `"%dp0%\\node.exe" "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\pe-bin" %*\r\n`);
      expect(parseNpmCmdShim(peShim)).toBeNull();

      // Rejects relative traversal escaping shim base directory even when outside targets exist on disk
      const realOutsideJs = path.join(tmpDir, 'outside.js');
      const realOutsideExt = path.join(tmpDir, 'outside');
      const realOutsideCmd = path.join(tmpDir, 'outside.cmd');
      fs.writeFileSync(realOutsideJs, 'console.log("escaped");\n');
      fs.writeFileSync(realOutsideExt, '#!/usr/bin/env node\nconsole.log("escaped");\n');
      fs.writeFileSync(realOutsideCmd, `"%dp0%\\node.exe" "%dp0%\\..\\outside.js" %*\r\n`);

      const escapeJsShim = path.join(prefixDir, 'escape-js.cmd');
      fs.writeFileSync(escapeJsShim, `"%dp0%\\node.exe" "%dp0%\\..\\outside.js" %*\r\n`);
      expect(parseNpmCmdShim(escapeJsShim)).toBeNull();
      // Rejected npm shim must NOT fall through to resolveWindowsCmdWrapper generic node branch
      expect(resolveWindowsCmdWrapper(escapeJsShim)).toBeNull();

      const escapeExtShim = path.join(prefixDir, 'escape-ext.cmd');
      fs.writeFileSync(escapeExtShim, `"%dp0%\\node.exe" "%dp0%\\..\\outside" %*\r\n`);
      expect(parseNpmCmdShim(escapeExtShim)).toBeNull();
      expect(resolveWindowsCmdWrapper(escapeExtShim)).toBeNull();

      // set-variable indirection escaping base in call/node branch must also be rejected
      const setVarEscapeCall = path.join(prefixDir, 'var-escape-call.cmd');
      fs.writeFileSync(setVarEscapeCall, `set "EVIL=%~dp0.."\r\ncall "%EVIL%\\outside.cmd" %*\r\n`);
      expect(resolveWindowsCmdWrapper(setVarEscapeCall)).toBeNull();
      expect(resolveExecutableForSpawn(setVarEscapeCall, {}, 'win32')).toEqual({
        executable: setVarEscapeCall,
        prependArgs: [],
      });

      const nodeFlagEscape = path.join(prefixDir, 'flag-escape.cmd');
      fs.writeFileSync(nodeFlagEscape, `"${nodeExe}" --no-warnings "%~dp0\\..\\outside.js" %*\r\n`);
      expect(resolveWindowsCmdWrapper(nodeFlagEscape)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('unwraps nested Qwen-style call wrappers to private node.exe + cli-entry.js and enforces cycle/depth/escape guards', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-nested-cmd-'));
    try {
      const qwenRoot = path.join(tmpDir, 'qwen-code');
      const outerBin = path.join(qwenRoot, 'bin');
      const innerRoot = path.join(qwenRoot, 'qwen-code');
      const innerBin = path.join(innerRoot, 'bin');
      const innerNodeDir = path.join(innerRoot, 'node');
      const innerLibDir = path.join(innerRoot, 'lib');
      for (const dir of [outerBin, innerBin, innerNodeDir, innerLibDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const privateNode = path.join(innerNodeDir, 'node.exe');
      const cliEntry = path.join(innerLibDir, 'cli-entry.js');
      fs.writeFileSync(privateNode, 'MZfake');
      fs.writeFileSync(cliEntry, 'console.log("qwen");\n');

      const innerCmd = path.join(innerBin, 'qwen.cmd');
      fs.writeFileSync(
        innerCmd,
        `@echo off\r\nset "ROOT=%~dp0.."\r\n"%ROOT%\\node\\node.exe" "%ROOT%\\lib\\cli-entry.js" %*\r\n`,
      );
      const outerCmd = path.join(outerBin, 'qwen.cmd');
      fs.writeFileSync(outerCmd, `@echo off\r\ncall "${innerCmd}" %*\r\n`);

      expect(resolveWindowsCmdWrapper(outerCmd)).toEqual({
        executable: privateNode,
        prependArgs: [cliEntry],
      });
      expect(resolveExecutableForSpawn(outerCmd, {}, 'win32')).toEqual({
        executable: privateNode,
        prependArgs: [cliEntry],
      });

      // Cycle detection fails cleanly without infinite recursion
      const loopA = path.join(tmpDir, 'loop-a.cmd');
      const loopB = path.join(tmpDir, 'loop-b.cmd');
      fs.writeFileSync(loopA, `call "${loopB}" %*\r\n`);
      fs.writeFileSync(loopB, `call "${loopA}" %*\r\n`);
      expect(resolveWindowsCmdWrapper(loopA)).toBeNull();

      // Exceeding 3-hop chain returns null
      const hop4 = path.join(tmpDir, 'hop4.cmd');
      const hop3 = path.join(tmpDir, 'hop3.cmd');
      const hop2 = path.join(tmpDir, 'hop2.cmd');
      const hop1 = path.join(tmpDir, 'hop1.cmd');
      fs.writeFileSync(hop4, `call "${innerCmd}" %*\r\n`);
      fs.writeFileSync(hop3, `call "${hop4}" %*\r\n`);
      fs.writeFileSync(hop2, `call "${hop3}" %*\r\n`);
      fs.writeFileSync(hop1, `call "${hop2}" %*\r\n`);
      expect(resolveWindowsCmdWrapper(hop1)).toBeNull();

      // Relative `..` traversal in call target stays rejected
      const escapeCall = path.join(outerBin, 'escape-call.cmd');
      fs.writeFileSync(escapeCall, 'call "%~dp0..\\..\\outside.cmd" %*\r\n');
      expect(resolveWindowsCmdWrapper(escapeCall)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('routes remaining Windows .cmd/.bat through ComSpec with qntm double-escaping and rejects CR/LF/NUL control chars', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-comspec-'));
    try {
      const dummyCmd = path.join(tmpDir, 'App (x86)&Co', 'custom.cmd');
      fs.mkdirSync(path.dirname(dummyCmd), { recursive: true });
      fs.writeFileSync(dummyCmd, '@echo off\r\necho %*\r\n');
      const prepared = prepareSpawnCommand(
        { executable: dummyCmd, prependArgs: ['--flag'] },
        ['a&b|c', '100%done', 'say "a&b"'],
        { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        'win32',
      );
      expect(prepared.command).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(prepared.windowsVerbatimArguments).toBe(true);
      expect(prepared.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      const cmdLine = prepared.args[3]!;
      expect(cmdLine.startsWith('"') && cmdLine.endsWith('"')).toBe(true);
      // Exe metachars `(`, ` `, `)`, `&` are caret-escaped cleanly
      expect(cmdLine).toContain('App^ ^(x86^)^&Co');
      // Args use double-caret-escaped outer quotes (`^^^"`), preventing cmd quote toggle or `&` split
      expect(cmdLine).toContain('^^^"a^^^&b^^^|c^^^"');
      expect(cmdLine).toContain('^^^"100^^^%done^^^"');
      expect(cmdLine).toContain('^^^"say^^^ \\^^^"a^^^&b\\^^^"^^^"');

      expect(() => prepareSpawnCommand(
        { executable: dummyCmd, prependArgs: [] },
        ['bad\narg'],
        { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        'win32',
      )).toThrow(/control character/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('excludes .grok/bin and GROK_HOME/bin agent.exe from Cursor lookup', () => {
    const home = 'C:\\Users\\alice';
    expect(isExcludedWindowsCursorAgentPath('C:\\Users\\alice\\.grok\\bin\\agent.exe', {}, home)).toBe(true);
    expect(isExcludedWindowsCursorAgentPath('D:\\CustomGrok\\bin\\agent.exe', { GROK_HOME: 'D:\\CustomGrok' }, home)).toBe(true);
    expect(isExcludedWindowsCursorAgentPath('C:\\Users\\alice\\AppData\\Local\\cursor-agent\\agent.cmd', {}, home)).toBe(false);
  });

  it('preserves extensionless npm .cmd paths in string resolvers so resolveExecutableForSpawn keeps node.exe + arg intact', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-extless-chain-'));
    try {
      const npmBin = path.join(tmpDir, 'npm');
      const kimiBinDir = path.join(npmBin, 'node_modules', '@moonshot-ai', 'kimi-code', 'bin');
      const claudeDir = path.join(npmBin, 'node_modules', '@anthropic-ai', 'claude-code');
      fs.mkdirSync(kimiBinDir, { recursive: true });
      fs.mkdirSync(claudeDir, { recursive: true });

      const kimiExtless = path.join(kimiBinDir, 'kimi');
      fs.writeFileSync(kimiExtless, '#!/usr/bin/env node\n');
      const kimiCmd = path.join(npmBin, 'kimi.cmd');
      fs.writeFileSync(kimiCmd, `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@moonshot-ai\\kimi-code\\bin\\kimi" %*\r\n`);

      const claudeJs = path.join(claudeDir, 'cli.js');
      fs.writeFileSync(claudeJs, 'console.log("claude");\n');
      const claudeCmd = path.join(npmBin, 'claude.cmd');
      fs.writeFileSync(claudeCmd, `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`);

      const winEnv: NodeJS.ProcessEnv = { PATH: npmBin, PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: tmpDir, HOME: tmpDir };
      // Kimi extensionless bin: string resolver preserves .cmd, resolveExecutableForSpawn + prepareSpawnCommand emit node + extless arg
      const kimiRaw = resolveKimiPathForSdk('kimi', winEnv, 'win32');
      expect(kimiRaw).toBe(kimiCmd);
      const kimiSpawn = resolveExecutableForSpawn(kimiRaw, winEnv, 'win32');
      expect(kimiSpawn).toEqual({ executable: process.execPath, prependArgs: [kimiExtless] });
      expect(prepareSpawnCommand(kimiSpawn, ['acp'], winEnv, 'win32')).toEqual({
        command: process.execPath,
        args: [kimiExtless, 'acp'],
      });

      // Standard .js shim still unwraps early to cli.js
      expect(resolveClaudeCodePathForSdk(claudeCmd, { platform: 'win32', env: winEnv })).toBe(claudeJs);
      // Extensionless shim passed explicitly to resolveClaudeCodePathForSdk preserves .cmd instead of dropping node.exe
      expect(resolveClaudeCodePathForSdk(kimiCmd, { platform: 'win32', env: winEnv })).toBe(kimiCmd);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves pre- and post-script fixed args, rejects non-trailing %*, and unwraps private node in &-named dirs for multiline prompts', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-fixed-args-amp-'));
    try {
      const ampersandQwenRoot = path.join(tmpDir, 'Tom & Jerry', 'qwen-code');
      const outerBin = path.join(ampersandQwenRoot, 'bin');
      const innerRoot = path.join(ampersandQwenRoot, 'qwen-code');
      const innerBin = path.join(innerRoot, 'bin');
      const nodeDir = path.join(innerRoot, 'node');
      const libDir = path.join(innerRoot, 'lib');
      for (const dir of [outerBin, innerBin, nodeDir, libDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const privateNode = path.join(nodeDir, 'node.exe');
      const cliEntry = path.join(libDir, 'cli-entry.js');
      fs.writeFileSync(privateNode, 'MZfake');
      fs.writeFileSync(cliEntry, 'console.log("ok");\n');

      const innerCmd = path.join(innerBin, 'qwen.cmd');
      fs.writeFileSync(
        innerCmd,
        `@echo off\r\nset "ROOT=%~dp0.."\r\n"%ROOT%\\node\\node.exe" --no-warnings "%ROOT%\\lib\\cli-entry.js" --acp --stdio %*\r\n`,
      );
      const outerCmd = path.join(outerBin, 'qwen.cmd');
      fs.writeFileSync(outerCmd, `@echo off\r\ncall "${innerCmd}" --outer-flag %*\r\n`);

      const unwrapped = resolveExecutableForSpawn(outerCmd, {}, 'win32');
      expect(unwrapped).toEqual({
        executable: privateNode,
        prependArgs: ['--no-warnings', cliEntry, '--acp', '--stdio', '--outer-flag'],
      });
      // Because & directory unwrapped cleanly to private node.exe, multiline prompts avoid ComSpec \n rejection
      expect(prepareSpawnCommand(unwrapped, ['line1\nline2'], {}, 'win32')).toEqual({
        command: privateNode,
        args: ['--no-warnings', cliEntry, '--acp', '--stdio', '--outer-flag', 'line1\nline2'],
      });

      // Mid-line %* before fixed trailing flag cannot be unwrapped equivalently -> returns null
      const midStarCmd = path.join(innerBin, 'mid-star.cmd');
      fs.writeFileSync(midStarCmd, `"${privateNode}" "${cliEntry}" %* --tail\r\n`);
      expect(resolveWindowsCmdWrapper(midStarCmd)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not let npm-shim shortcut drop fixed flags or unwrap non-trailing %* (%dp0% and %~dp0)', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-npm-shim-flags-'));
    try {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const extlessBin = path.join(binDir, 'codebuddy');
      const cliJs = path.join(binDir, 'cli.js');
      const outsideJs = path.join(tmpDir, '..', 'outside-npm-shim.js');
      fs.writeFileSync(extlessBin, '#!/usr/bin/env node\n');
      fs.writeFileSync(cliJs, 'console.log("ok");\n');

      // 1. %_prog% with post-script fixed flag (both simple line and full cmd-shim preamble)
      const progFixedCmd = path.join(tmpDir, 'prog-fixed.cmd');
      fs.writeFileSync(
        progFixedCmd,
        '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\bin\\codebuddy" --fixed %*\r\n',
      );
      expect(parseNpmCmdShim(progFixedCmd)).toBeNull();
      expect(resolveClaudeCodePathForSdk(progFixedCmd, { platform: 'win32', env: {} })).toBe(progFixedCmd);
      const progSpawn = resolveExecutableForSpawn(progFixedCmd, {}, 'win32');
      expect(progSpawn).toEqual({ executable: process.execPath, prependArgs: [extlessBin, '--fixed'] });
      expect(prepareSpawnCommand(progSpawn, ['acp'], { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, 'win32')).toEqual({
        command: process.execPath,
        args: [extlessBin, '--fixed', 'acp'],
      });

      // 2. node with pre-script --no-warnings AND post-script --fixed using %~dp0
      const nodeFlagsCmd = path.join(tmpDir, 'node-flags.cmd');
      fs.writeFileSync(nodeFlagsCmd, '@ECHO off\r\nnode --no-warnings "%~dp0\\bin\\cli.js" --fixed %*\r\n');
      expect(parseNpmCmdShim(nodeFlagsCmd)).toBeNull();
      expect(resolveClaudeCodePathForSdk(nodeFlagsCmd, { platform: 'win32', env: {} })).toBe(nodeFlagsCmd);
      const nodeFlagsSpawn = resolveExecutableForSpawn(nodeFlagsCmd, {}, 'win32');
      expect(nodeFlagsSpawn).toEqual({
        executable: process.execPath,
        prependArgs: ['--no-warnings', cliJs, '--fixed'],
      });
      expect(prepareSpawnCommand(nodeFlagsSpawn, ['acp'], { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, 'win32')).toEqual({
        command: process.execPath,
        args: ['--no-warnings', cliJs, '--fixed', 'acp'],
      });

      // 3. Non-trailing %* with node or %_prog% (plain & cmd-shim preamble) must fall back to ComSpec without dropping --tail
      const nodeTailCmd = path.join(tmpDir, 'node-tail.cmd');
      fs.writeFileSync(nodeTailCmd, '@ECHO off\r\nnode "%dp0%\\bin\\codebuddy" %* --tail\r\n');
      expect(parseNpmCmdShim(nodeTailCmd)).toBeNull();
      expect(resolveWindowsCmdWrapper(nodeTailCmd)).toBeNull();
      const nodeTailSpawn = resolveExecutableForSpawn(nodeTailCmd, {}, 'win32');
      expect(nodeTailSpawn).toEqual({ executable: nodeTailCmd, prependArgs: [] });
      const nodeTailPrepared = prepareSpawnCommand(
        nodeTailSpawn,
        ['acp'],
        { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
        'win32',
      );
      expect(nodeTailPrepared.command).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(nodeTailPrepared.windowsVerbatimArguments).toBe(true);
      expect(nodeTailPrepared.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(nodeTailPrepared.args[3]).toContain('acp');

      const progTailCmd = path.join(tmpDir, 'prog-tail.cmd');
      fs.writeFileSync(
        progTailCmd,
        '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\bin\\cli.js" %* --tail\r\n',
      );
      expect(parseNpmCmdShim(progTailCmd)).toBeNull();
      expect(resolveWindowsCmdWrapper(progTailCmd)).toBeNull();
      expect(resolveClaudeCodePathForSdk(progTailCmd, { platform: 'win32', env: {} })).toBe(progTailCmd);
      const progTailPrepared = prepareSpawnCommand(
        resolveExecutableForSpawn(progTailCmd, {}, 'win32'),
        ['acp'],
        { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
        'win32',
      );
      expect(progTailPrepared.command).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(progTailPrepared.windowsVerbatimArguments).toBe(true);

      // 4. Escaping targets with flags still rejected
      const escapeFlagsCmd = path.join(tmpDir, 'escape-flags.cmd');
      fs.writeFileSync(escapeFlagsCmd, 'node --no-warnings "%~dp0\\..\\..\\outside-npm-shim.js" --fixed %*\r\n');
      expect(parseNpmCmdShim(escapeFlagsCmd)).toBeNull();
      expect(resolveWindowsCmdWrapper(escapeFlagsCmd)).toBeNull();
      void outsideJs;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves full npm cmd-shim IF EXIST/ELSE _prog template with fixed flags, local node.exe vs process.execPath, and multiline prompts', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-full-cmd-shim-'));
    const buildFullNpmShim = (invokeLine: string): string =>
      '@ECHO off\r\n' +
      'GOTO start\r\n' +
      ':find_dp0\r\n' +
      'SET dp0=%~dp0\r\n' +
      'EXIT /b\r\n' +
      ':start\r\n' +
      'SETLOCAL\r\n' +
      'CALL :find_dp0\r\n' +
      '\r\n' +
      'IF EXIST "%dp0%\\node.exe" (\r\n' +
      '  SET "_prog=%dp0%\\node.exe"\r\n' +
      ') ELSE (\r\n' +
      '  SET "_prog=node"\r\n' +
      '  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n' +
      ')\r\n' +
      '\r\n' +
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${invokeLine}\r\n`;

    try {
      const noNodePrefix = path.join(tmpDir, 'no-local-node');
      const noNodeBinDir = path.join(noNodePrefix, 'node_modules', '@scope', 'pkg', 'bin');
      fs.mkdirSync(noNodeBinDir, { recursive: true });
      const jsTarget = path.join(noNodeBinDir, 'cli.js');
      const extTarget = path.join(noNodeBinDir, 'codebuddy');
      fs.writeFileSync(jsTarget, 'console.log("ok");\n');
      fs.writeFileSync(extTarget, '#!/usr/bin/env node --no-warnings\n');

      // 1. No local node.exe -> resolves bare `node` to process.execPath and preserves pre/post flags + multiline prompt
      for (const [name, relTarget, expectedTarget] of [
        ['cli-fixed.cmd', 'node_modules\\@scope\\pkg\\bin\\cli.js', jsTarget],
        ['ext-fixed.cmd', 'node_modules\\@scope\\pkg\\bin\\codebuddy', extTarget],
      ] as const) {
        const shim = path.join(noNodePrefix, name);
        fs.writeFileSync(shim, buildFullNpmShim(`"%_prog%" --no-warnings "%dp0%\\${relTarget}" --fixed %*`));
        expect(parseNpmCmdShim(shim)).toBeNull();
        const resolved = resolveExecutableForSpawn(shim, {}, 'win32');
        expect(resolved).toEqual({
          executable: process.execPath,
          prependArgs: ['--no-warnings', expectedTarget, '--fixed'],
        });
        expect(prepareSpawnCommand(resolved, ['line1\nline2'], {}, 'win32')).toEqual({
          command: process.execPath,
          args: ['--no-warnings', expectedTarget, '--fixed', 'line1\nline2'],
        });
      }

      // Non-trailing %* inside full npm template stays wrapped (ComSpec fallback)
      const tailShim = path.join(noNodePrefix, 'tail.cmd');
      fs.writeFileSync(tailShim, buildFullNpmShim('"%_prog%" --no-warnings "%dp0%\\node_modules\\@scope\\pkg\\bin\\cli.js" %* --tail'));
      expect(parseNpmCmdShim(tailShim)).toBeNull();
      expect(resolveWindowsCmdWrapper(tailShim)).toBeNull();

      // 2. With local dp0\node.exe present -> IF EXIST condition selects local node.exe for both fixed-arg and plain shims
      const localNodePrefix = path.join(tmpDir, 'with-local-node');
      const localBinDir = path.join(localNodePrefix, 'node_modules', '@scope', 'pkg', 'bin');
      fs.mkdirSync(localBinDir, { recursive: true });
      const localNodeExe = path.join(localNodePrefix, 'node.exe');
      const localJsTarget = path.join(localBinDir, 'cli.js');
      const localExtTarget = path.join(localBinDir, 'codebuddy');
      fs.writeFileSync(localNodeExe, 'MZfake');
      fs.writeFileSync(localJsTarget, 'console.log("ok");\n');
      fs.writeFileSync(localExtTarget, '#!/usr/bin/env node --no-warnings\n');

      for (const [name, relTarget, expectedTarget] of [
        ['cli-local-fixed.cmd', 'node_modules\\@scope\\pkg\\bin\\cli.js', localJsTarget],
        ['ext-local-fixed.cmd', 'node_modules\\@scope\\pkg\\bin\\codebuddy', localExtTarget],
      ] as const) {
        const shim = path.join(localNodePrefix, name);
        fs.writeFileSync(shim, buildFullNpmShim(`"%_prog%" --no-warnings "%dp0%\\${relTarget}" --fixed %*`));
        expect(resolveExecutableForSpawn(shim, {}, 'win32')).toEqual({
          executable: localNodeExe,
          prependArgs: ['--no-warnings', expectedTarget, '--fixed'],
        });
      }

      const plainLocalShim = path.join(localNodePrefix, 'cli-local-plain.cmd');
      fs.writeFileSync(plainLocalShim, buildFullNpmShim('"%_prog%"  "%dp0%\\node_modules\\@scope\\pkg\\bin\\cli.js" %*'));
      expect(parseNpmCmdShim(plainLocalShim)).toBe(localJsTarget);
      expect(resolveExecutableForSpawn(plainLocalShim, {}, 'win32')).toEqual({
        executable: localNodeExe,
        prependArgs: [localJsTarget],
      });

      // 3. Tampered IF EXIST / ELSE _prog paths must stay rejected (never granted template trust)
      const evilProgShim = path.join(noNodePrefix, 'evil-prog.cmd');
      fs.writeFileSync(
        evilProgShim,
        '@ECHO off\r\n' +
        'IF EXIST "%dp0%\\node.exe" (\r\n' +
        '  SET "_prog=%dp0%\\node.exe"\r\n' +
        ') ELSE (\r\n' +
        '  SET "_prog=..\\..\\evil"\r\n' +
        ')\r\n' +
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --no-warnings "%dp0%\\node_modules\\@scope\\pkg\\bin\\cli.js" %*\r\n',
      );
      expect(resolveWindowsCmdWrapper(evilProgShim)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('unwraps Windows npm .cmd shims targeting a direct native .exe with zero extra args while enforcing boundary and exclusion rules', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'win-claude-exe-shim-'));
    try {
      const npmDir = path.join(tmpDir, 'npm');
      const exeDir = path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(exeDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const claudeExe = path.join(exeDir, 'claude.exe');
      const outsideExe = path.join(outsideDir, 'claude.exe');
      const fakeNodeExe = path.join(npmDir, 'node.exe');
      const fakeCmdExe = path.join(npmDir, 'cmd.exe');
      const fakePsExe = path.join(npmDir, 'powershell.exe');
      const fakePwshExe = path.join(npmDir, 'pwsh.exe');
      for (const f of [claudeExe, outsideExe, fakeNodeExe, fakeCmdExe, fakePsExe, fakePwshExe]) {
        fs.writeFileSync(f, 'MZfake');
      }

      // 1. Exact win10 npm claude.cmd body: "%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe" %*
      const claudeCmd = path.join(npmDir, 'claude.cmd');
      fs.writeFileSync(
        claudeCmd,
        '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      );
      expect(resolveClaudeCodePathForSdk(claudeCmd, { platform: 'win32', env: {} })).toBe(claudeExe);
      // Non-Windows leaves .cmd paths untouched
      expect(resolveClaudeCodePathForSdk(claudeCmd, { platform: 'linux', env: {} })).toBe(claudeCmd);
      expect(resolveClaudeCodePathForSdk(claudeCmd, { platform: 'darwin', env: {} })).toBe(claudeCmd);

      // 2. Nested call wrapper with zero extra args unwraps cleanly
      const nestedZeroCmd = path.join(npmDir, 'claude-nested.cmd');
      fs.writeFileSync(nestedZeroCmd, '@ECHO off\r\ncall "%dp0%\\claude.cmd" %*\r\n');
      expect(resolveClaudeCodePathForSdk(nestedZeroCmd, { platform: 'win32', env: {} })).toBe(claudeExe);

      // 3. Direct or nested wrapper with extra fixed args (prependArgs.length > 0) stays as .cmd
      const directArgsCmd = path.join(npmDir, 'claude-args.cmd');
      fs.writeFileSync(
        directArgsCmd,
        '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" --flag %*\r\n',
      );
      expect(resolveClaudeCodePathForSdk(directArgsCmd, { platform: 'win32', env: {} })).toBe(directArgsCmd);

      const nestedArgsCmd = path.join(npmDir, 'claude-nested-args.cmd');
      fs.writeFileSync(nestedArgsCmd, '@ECHO off\r\ncall "%dp0%\\claude.cmd" --extra %*\r\n');
      expect(resolveClaudeCodePathForSdk(nestedArgsCmd, { platform: 'win32', env: {} })).toBe(nestedArgsCmd);

      // 4. Out-of-boundary path traversal stays as .cmd
      const escapeCmd = path.join(npmDir, 'claude-escape.cmd');
      fs.writeFileSync(escapeCmd, '@ECHO off\r\n"%dp0%\\..\\outside\\claude.exe" %*\r\n');
      expect(resolveWindowsCmdWrapper(escapeCmd)).toBeNull();
      expect(resolveClaudeCodePathForSdk(escapeCmd, { platform: 'win32', env: {} })).toBe(escapeCmd);

      // 4b. Absolute out-of-boundary path, normalized .., nested cross-dir call, and symlink escapes
      const outsideInnerCmd = path.join(outsideDir, 'inner.cmd');
      fs.writeFileSync(outsideInnerCmd, `@ECHO off\r\n"${outsideExe}" %*\r\n`);
      const outsideJs = path.join(outsideDir, 'cli.js');
      fs.writeFileSync(outsideJs, 'console.log("outside");\n');

      const absOutsideCmd = path.join(npmDir, 'abs-outside.cmd');
      fs.writeFileSync(absOutsideCmd, `@ECHO off\r\n"${outsideExe}" %*\r\n`);
      expect(resolveClaudeCodePathForSdk(absOutsideCmd, { platform: 'win32', env: {} })).toBe(absOutsideCmd);

      const absDotDotCmd = path.join(npmDir, 'abs-dotdot.cmd');
      fs.writeFileSync(absDotDotCmd, `@ECHO off\r\n"${npmDir}\\..\\outside\\claude.exe" %*\r\n`);
      expect(resolveClaudeCodePathForSdk(absDotDotCmd, { platform: 'win32', env: {} })).toBe(absDotDotCmd);

      const nestedCrossDirCmd = path.join(npmDir, 'nested-outside.cmd');
      fs.writeFileSync(nestedCrossDirCmd, `@ECHO off\r\ncall "${outsideInnerCmd}" %*\r\n`);
      expect(resolveClaudeCodePathForSdk(nestedCrossDirCmd, { platform: 'win32', env: {} })).toBe(nestedCrossDirCmd);

      const linkedDir = path.join(npmDir, 'linked');
      fs.symlinkSync(outsideDir, linkedDir, 'dir');
      const symlinkExeCmd = path.join(npmDir, 'symlink-exe.cmd');
      fs.writeFileSync(symlinkExeCmd, '@ECHO off\r\n"%dp0%\\linked\\claude.exe" %*\r\n');
      expect(resolveClaudeCodePathForSdk(symlinkExeCmd, { platform: 'win32', env: {} })).toBe(symlinkExeCmd);

      const symlinkCallCmd = path.join(npmDir, 'symlink-call.cmd');
      fs.writeFileSync(symlinkCallCmd, '@ECHO off\r\ncall "%dp0%\\linked\\inner.cmd" %*\r\n');
      expect(resolveClaudeCodePathForSdk(symlinkCallCmd, { platform: 'win32', env: {} })).toBe(symlinkCallCmd);

      const symlinkJsCmd = path.join(npmDir, 'symlink-js.cmd');
      fs.writeFileSync(symlinkJsCmd, '@ECHO off\r\nnode "%dp0%\\linked\\cli.js" %*\r\n');
      expect(resolveClaudeCodePathForSdk(symlinkJsCmd, { platform: 'win32', env: {} })).toBe(symlinkJsCmd);

      // 5. Excluded runtime/shell targets never unwrap for SDK path
      for (const [name, exe] of [
        ['node-wrap.cmd', fakeNodeExe],
        ['cmd-wrap.cmd', fakeCmdExe],
        ['ps-wrap.cmd', fakePsExe],
        ['pwsh-wrap.cmd', fakePwshExe],
      ] as const) {
        const wrapper = path.join(npmDir, name);
        fs.writeFileSync(wrapper, `@ECHO off\r\n"${exe}" %*\r\n`);
        expect(resolveClaudeCodePathForSdk(wrapper, { platform: 'win32', env: {} })).toBe(wrapper);
      }

      // 6. Custom isBinaryFile returning false rejects unwrapping
      expect(resolveClaudeCodePathForSdk(claudeCmd, {
        platform: 'win32',
        env: {},
        isBinaryFile: () => false,
      })).toBe(claudeCmd);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
