import { describe, expect, it } from 'vitest';
import {
  LIVE_CONTROL_SETUP_BACKEND_PORT,
  LIVE_CONTROL_SETUP_CONTROL_MARKER,
  LIVE_CONTROL_SETUP_DEPLOY_MARKER,
  LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT,
  LIVE_CONTROL_SETUP_PROBE_MARKER,
  LIVE_CONTROL_SETUP_WORKER_PORT,
  buildMiniCpmControlScript,
  buildMiniCpmDeployScript,
  buildMiniCpmOneLineCommand,
  buildMiniCpmProbeScript,
  parseMiniCpmControlOutput,
  parseMiniCpmDeployOutput,
  parseMiniCpmProbeOutput,
  validateSetupAction,
  validateSetupInstallDir,
  validateSetupMirror,
  validateSetupPort,
  validateSetupQuant,
} from '../../shared/live-control-setup-script.js';

describe('shared/live-control-setup-script', () => {
  it('validates allowlisted parameters and blocks shell injection', () => {
    expect(validateSetupMirror('modelscope')).toEqual({ ok: true, mirror: 'modelscope' });
    expect(validateSetupMirror('huggingface')).toEqual({ ok: true, mirror: 'huggingface' });
    expect(validateSetupMirror('evil.com')).toMatchObject({ ok: false });

    expect(validateSetupQuant('Q4_K_M')).toEqual({ ok: true, quant: 'Q4_K_M' });
    expect(validateSetupQuant('Q5_K_M')).toMatchObject({ ok: false });
    expect(validateSetupQuant('Q8_0')).toEqual({ ok: true, quant: 'Q8_0' });
    expect(validateSetupQuant('Q4;rm -rf /')).toMatchObject({ ok: false });

    expect(validateSetupAction('start')).toEqual({ ok: true, action: 'start' });
    expect(validateSetupAction('stop')).toEqual({ ok: true, action: 'stop' });
    expect(validateSetupAction('restart')).toEqual({ ok: true, action: 'restart' });
    expect(validateSetupAction('status')).toEqual({ ok: true, action: 'status' });
    expect(validateSetupAction('drop')).toMatchObject({ ok: false });

    expect(validateSetupPort(8066)).toEqual({ ok: true, port: 8066 });
    expect(validateSetupPort(0)).toMatchObject({ ok: false });
    expect(validateSetupPort(70000)).toMatchObject({ ok: false });

    expect(validateSetupInstallDir('~/.imcodes/minicpm-o', 'darwin')).toEqual({ ok: true, installDir: '~/.imcodes/minicpm-o' });
    expect(validateSetupInstallDir('/opt/minicpm-o', 'linux')).toEqual({ ok: true, installDir: '/opt/minicpm-o' });
    expect(validateSetupInstallDir('%USERPROFILE%\\.imcodes\\minicpm-o', 'win32')).toEqual({ ok: true, installDir: '%USERPROFILE%/.imcodes/minicpm-o' });

    // Injection & traversal attempts rejected across POSIX and Windows.
    for (const bad of ['/', '~', '~/../etc', '/tmp/a;id', '/tmp/$(whoami)', '/tmp/`id`', '/tmp/a"b', '/tmp/a\nb', 'relative/dir']) {
      expect(validateSetupInstallDir(bad, 'darwin').ok).toBe(false);
    }
    for (const bad of ['C:\\', '%USERPROFILE%', 'C:\\a & calc', 'C:\\a`id`', 'C:\\..\\Windows']) {
      expect(validateSetupInstallDir(bad, 'win32').ok).toBe(false);
    }
  });

  it('builds cross-platform probe, deploy, control, and one-line scripts', () => {
    const macProbe = buildMiniCpmProbeScript({ os: 'darwin', port: 8066 });
    expect(macProbe).toContain('sysctl -n machdep.cpu.brand_string');
    expect(macProbe).toContain(LIVE_CONTROL_SETUP_PROBE_MARKER);

    const linuxDeploy = buildMiniCpmDeployScript({ os: 'linux', mirror: 'huggingface', quant: 'Q8_0', port: 8080 });
    expect(linuxDeploy).toContain('-DGGML_CUDA=ON');
    expect(linuxDeploy).toContain('huggingface_hub');
    expect(linuxDeploy).toContain('lc_spawn_detached "$LC_LOG" bash "$LC_SCRIPT"');
    expect(linuxDeploy).toContain('setup-state.json');
    expect(linuxDeploy).toContain('token2wav-gguf/prompt_cache.gguf');
    expect(linuxDeploy).not.toContain('python3 -m pip install');

    const macDeploy = buildMiniCpmDeployScript({ os: 'darwin', mirror: 'modelscope', quant: 'Q4_K_M' });
    expect(macDeploy).toContain('-DGGML_METAL=ON');
    expect(macDeploy).toContain('modelscope');
    expect(macDeploy).not.toContain('/Users/k/minicpm-o-5_5-bench');
    expect(macDeploy).not.toContain('python3 -m pip install');

    const decodeScriptB64 = (script: string, marker: string) => {
      const matches = [...script.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)];
      const decoded = matches.map((m) => Buffer.from(m[1]!, 'base64').toString('utf8'));
      return decoded.find((s) => s.includes(marker)) ?? null;
    };

    const winDeploy = buildMiniCpmDeployScript({ os: 'win32', mirror: 'modelscope', quant: 'Q4_K_M' });
    expect(winDeploy).toContain('Start-Process');
    expect(winDeploy).toContain('FromBase64String');
    expect(winDeploy).toContain('Enter-LcLck $ld');
    expect(winDeploy).toContain("Set-LcOwner $ld 'deploy'");
    expect(winDeploy).toContain('(Format-LcQArg $sp)');
    const decodedWinDeploy = decodeScriptB64(winDeploy, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
    expect(decodedWinDeploy).not.toBeNull();
    expect(decodedWinDeploy!).not.toContain('%USERPROFILE%');
    expect(decodedWinDeploy!).toContain('LASTEXITCODE');
    expect(decodedWinDeploy!).toContain('llama-omni-server');
    expect(decodedWinDeploy!).toContain('gateway.py');
    expect(decodedWinDeploy!).toContain('worker.py');
    expect(decodedWinDeploy!).toContain('Test-LcHealthReady');
    expect(decodedWinDeploy!).toContain('Invoke-LcOmniInit');
    expect(decodedWinDeploy!).toContain('Enter-LcLock');
    expect(decodedWinDeploy!).toContain('Join-LcWinArgs');
    expect(decodedWinDeploy!).toContain('Format-LcWinArg');
    expect(decodedWinDeploy!).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);

    const winRestart = buildMiniCpmControlScript({ os: 'win32', action: 'restart', port: 8066, installDir: 'C:\\Users\\Alice Smith\\Mini CPM o' });
    expect(winRestart).toContain('Stop-LcPidFile');
    expect(winRestart).toContain('Start-Process');
    expect(winRestart).toContain('Join-LcWinArgs');
    expect(winRestart).toContain('Invoke-LcOmniInit');
    expect(winRestart).toContain('Test-LcHealthReady');
    expect(winRestart).toContain('managed-config.json');
    expect(winRestart).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);

    const winDetachedRestart = buildMiniCpmControlScript({ os: 'win32', action: 'restart', port: 8066, detached: true, installDir: 'C:\\Users\\Alice Smith\\Mini CPM o' });
    expect(winDetachedRestart).toContain('Enter-LcLck $ld');
    expect(winDetachedRestart).toContain("Set-LcOwner $ld 'control'");
    expect(winDetachedRestart).toContain('(Format-LcQArg $sp)');
    expect(winDetachedRestart).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);
    const decodedWinCtrl = decodeScriptB64(winDetachedRestart, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
    expect(decodedWinCtrl).not.toBeNull();
    expect(decodedWinCtrl!).toContain('Join-LcWinArgs');
    expect(decodedWinCtrl!).toContain('Invoke-LcStartAndVerify');
    expect(decodedWinCtrl!).toContain('Enter-LcInheritedOrAcquireLock');
    expect(decodedWinCtrl!).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);

    const winDeploySpace = buildMiniCpmDeployScript({ os: 'win32', mirror: 'modelscope', quant: 'Q4_K_M', installDir: 'C:\\Users\\Alice Smith\\Mini CPM o' });
    expect(winDeploySpace).toContain('Enter-LcLck $ld');
    expect(winDeploySpace).toContain("Set-LcOwner $ld 'deploy'");
    expect(winDeploySpace).toContain('(Format-LcQArg $sp)');
    expect(winDeploySpace).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);
    const decodedWinDeploySpace = decodeScriptB64(winDeploySpace, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
    expect(decodedWinDeploySpace).not.toBeNull();
    expect(decodedWinDeploySpace!).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);
    expect(decodedWinDeploySpace!).toContain('Join-LcWinArgs');
    expect(decodedWinDeploySpace!).toContain('Format-LcWinArg');
    expect(decodedWinDeploySpace!).toContain('Invoke-LcStartAndVerify');
    expect(decodedWinDeploySpace!).toContain('Enter-LcInheritedOrAcquireLock');
    expect(decodedWinDeploySpace!).not.toContain('.deploy.lock');

    const macStop = buildMiniCpmControlScript({ os: 'darwin', action: 'stop', port: 8066 });
    expect(macStop).toContain('lc_stop_pid_file');
    expect(macStop).not.toContain('pkill');

    // POSIX PID/command inspections must pass -ww so narrow terminals (e.g. COLUMNS=40) never truncate long paths.
    // POSIX detached spawns must use lc_spawn_detached (never nohup, which exits 127 under macOS LaunchDaemons).
    const macDetachedStart = buildMiniCpmControlScript({ os: 'darwin', action: 'start', port: 8066, detached: true });
    for (const posixScript of [linuxDeploy, macDeploy, macStop, macDetachedStart]) {
      expect(posixScript).toContain('ps -ww -p "$pid" -o args=');
      expect(posixScript).toContain('["ps", "-ww", "-p", str(pid), "-o", "args="]');
      expect(posixScript).not.toContain('ps -p "$pid" -o args=');
      expect(posixScript).not.toContain('["ps", "-p", str(pid), "-o", "args="]');
      expect(posixScript).toContain('lc_spawn_detached()');
      expect(posixScript).not.toMatch(/\bnohup\b/);
    }

    const cmd = buildMiniCpmOneLineCommand({ os: 'darwin', mirror: 'modelscope', quant: 'Q4_K_M', port: 8066 });
    expect(cmd).toBe("imcodes live-control setup-minicpm --mirror modelscope --quant Q4_K_M --port 8066 --dir '~/.imcodes/minicpm-o'");
  });

  it('keeps complete Windows CreateProcessW commands strictly below 32,767 UTF-16 code units and binds omni-init/lock-reclaim', () => {
    const edgeWrap = (command: string): string => {
      const script = '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); '
        + '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
        + '$OutputEncoding = [Console]::OutputEncoding; '
        + 'try { chcp.com 65001 > $null } catch {}; $global:LASTEXITCODE = 0;\n'
        + command;
      const quoteArg = (a: string) => `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
      return [
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        quoteArg(script),
      ].join(' ');
    };

    const maxSpaceDir = ('C:\\Users\\Alice Smith\\' + 'My AI Tools '.repeat(18) + 'MiniCPM-o').slice(0, 240);
    expect(maxSpaceDir.length).toBe(240);

    const decodeScriptB64 = (script: string, marker: string) => {
      const matches = [...script.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)];
      const decoded = matches.map((m) => Buffer.from(m[1]!, 'base64').toString('utf8'));
      return decoded.find((s) => s.includes(marker)) ?? null;
    };

    for (const mirror of ['modelscope', 'huggingface'] as const) {
      for (const dir of [undefined, maxSpaceDir] as const) {
        const probe = buildMiniCpmProbeScript({ os: 'win32', port: 65535, installDir: dir });
        const deploy = buildMiniCpmDeployScript({ os: 'win32', port: 65535, installDir: dir, mirror, quant: 'Q8_0', waitSeconds: 1800 });
        const ctrlSync = buildMiniCpmControlScript({ os: 'win32', action: 'restart', port: 65535, installDir: dir, waitSeconds: 1800 });
        const ctrlDetStart = buildMiniCpmControlScript({ os: 'win32', action: 'start', port: 65535, installDir: dir, detached: true, waitSeconds: 1800 });
        const ctrlDetRestart = buildMiniCpmControlScript({ os: 'win32', action: 'restart', port: 65535, installDir: dir, detached: true, waitSeconds: 1800 });

        for (const script of [probe, deploy, ctrlSync, ctrlDetStart, ctrlDetRestart]) {
          expect(edgeWrap(script).length).toBeLessThan(32_767);
        }

        expect(deploy).toContain('System.Threading.Mutex');
        expect(deploy).toContain('AbandonedMutexException');
        expect(deploy).not.toContain('.reclaim');
        expect(ctrlDetRestart).toContain('System.Threading.Mutex');
        expect(ctrlDetRestart).toContain('AbandonedMutexException');
        expect(ctrlDetRestart).not.toContain('.reclaim');
        const innerDeploy = decodeScriptB64(deploy, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
        const innerCtrl = decodeScriptB64(ctrlDetRestart, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
        const reservedAliases = new Set([
          'gi', 'md', 'cd', 'ls', 'cp', 'mv', 'rm', 'ri', 'ni', 'si', 'sp', 'gp', 'gc', 'sc', 'ac',
          'sl', 'gl', 'pl', 'cl', 'fl', 'ft', 'fw', 'gv', 'nv', 'rv', 'sv', 'cv', 'iex', 'irm', 'iwr',
          'ps', 'kill', 'cat', 'echo', 'dir', 'type', 'cls', 'sort', 'diff', 'tee', 'man', 'help',
          'h', 'r', 'fc', 'ex', 'lo', 'el', 'xl', 'la', 'q',
        ]);
        for (const body of [deploy, ctrlDetRestart, innerDeploy!, innerCtrl!, ctrlSync]) {
          for (const m of body.matchAll(/\bfunction\s+([A-Za-z0-9_-]+)/g)) {
            expect(reservedAliases.has(m[1]!.toLowerCase())).toBe(false);
          }
        }
        for (const body of [innerDeploy!, innerCtrl!, ctrlSync]) {
          expect(body).toContain('Test-LcOmniInitValid');
          expect(body).toContain('Save-LcOmniInitRecord');
          expect(body).toContain('omni-init.json');
          expect(body).toContain('System.Threading.Mutex');
          expect(body).toContain('AbandonedMutexException');
          expect(body).not.toContain('.reclaim');
        }
      }
    }
  });

  it('parses probe, deploy, and control marker output accurately', () => {
    const probeLine = `${LIVE_CONTROL_SETUP_PROBE_MARKER}${JSON.stringify({
      ok: true,
      port: 8066,
      installDir: '/Users/demo/.imcodes/minicpm-o',
      os: 'Darwin',
      arch: 'arm64',
      cpu: 'Apple M3 Max',
      gpu: 'Apple M3 Max (Metal)',
      memoryBytes: 137438953472,
      diskFreeBytes: 370575671296,
      healthRaw: '{"status":"healthy","workers":1,"available_workers":1}',
      processes: ['gateway.py --port 8066'],
      setupState: null,
      logTail: ['ready'],
    })}`;
    const parsed = parseMiniCpmProbeOutput(`banner\n${probeLine}\n`);
    expect(parsed).toMatchObject({
      ok: true,
      port: 8066,
      hardware: { os: 'Darwin', arch: 'arm64', accelerator: 'metal' },
      health: { ok: true, status: 'healthy', workers: 1, availableWorkers: 1 },
      logTail: ['ready'],
    });

    const deploy = parseMiniCpmDeployOutput(
      `${LIVE_CONTROL_SETUP_DEPLOY_MARKER}{"ok":true,"started":true,"pid":4242,"installDir":"/home/u/.imcodes/minicpm-o","port":8066}`,
    );
    expect(deploy).toEqual({
      ok: true,
      started: true,
      pid: 4242,
      installDir: '/home/u/.imcodes/minicpm-o',
      port: 8066,
    });

    const ctrl = parseMiniCpmControlOutput(
      `${LIVE_CONTROL_SETUP_CONTROL_MARKER}{"ok":true,"action":"status","port":8066,"installDir":"/home/u/.imcodes/minicpm-o","healthRaw":"{\\"status\\":\\"healthy\\",\\"workers\\":1}"}`,
    );
    expect(ctrl?.health.ok).toBe(true);
    expect(ctrl?.action).toBe('status');
  });

  it('defaults internal ports to the canonical constants and allows validated overrides for isolated tests', () => {
    const defaultCtrl = buildMiniCpmControlScript({ os: 'darwin', action: 'start', port: 8066 });
    expect(defaultCtrl).toContain(`--port ${LIVE_CONTROL_SETUP_BACKEND_PORT}`);
    expect(defaultCtrl).toContain(`--internal-port ${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}`);
    expect(defaultCtrl).toContain(`--port ${LIVE_CONTROL_SETUP_WORKER_PORT}`);

    const customCtrl = buildMiniCpmControlScript({
      os: 'darwin',
      action: 'start',
      port: 28066,
      internalGatewayPort: 28067,
      workerPort: 28465,
      backendPort: 29095,
    });
    expect(customCtrl).toContain('--port 29095');
    expect(customCtrl).toContain('--internal-port 28067');
    expect(customCtrl).toContain('--port 28465');
    expect(customCtrl).not.toContain(`--port ${LIVE_CONTROL_SETUP_BACKEND_PORT}`);

    expect(() =>
      buildMiniCpmControlScript({ os: 'linux', action: 'start', port: 28066, backendPort: 0 }),
    ).toThrow(/backendPort/i);
    expect(() =>
      buildMiniCpmDeployScript({ os: 'linux', port: 28066, workerPort: 70000 }),
    ).toThrow(/workerPort/i);
    expect(() =>
      buildMiniCpmDeployScript({ os: 'linux', port: 28066, internalGatewayPort: -1 }),
    ).toThrow(/internalGatewayPort/i);
  });
});
