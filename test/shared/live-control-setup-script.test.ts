import { describe, expect, it } from 'vitest';
import {
  LIVE_CONTROL_SETUP_CONTROL_MARKER,
  LIVE_CONTROL_SETUP_DEPLOY_MARKER,
  LIVE_CONTROL_SETUP_PROBE_MARKER,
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
    expect(linuxDeploy).toContain('nohup bash "$LC_SCRIPT"');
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
    expect(winDeploy).toContain('Enter-LcLock');
    const decodedWinDeploy = decodeScriptB64(winDeploy, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
    expect(decodedWinDeploy).not.toBeNull();
    expect(decodedWinDeploy!).not.toContain('%USERPROFILE%');
    expect(decodedWinDeploy!).toContain('LASTEXITCODE');
    expect(decodedWinDeploy!).toContain('llama-omni-server');
    expect(decodedWinDeploy!).toContain('gateway.py');
    expect(decodedWinDeploy!).toContain('worker.py');
    expect(decodedWinDeploy!).toContain('Test-LcHealthReady');
    expect(decodedWinDeploy!).toContain('Invoke-LcOmniInit');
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
    expect(winDetachedRestart).toContain('Join-LcWinArgs');
    expect(winDetachedRestart).toContain("Enter-LcLock $lockDir 'launcher'");
    expect(winDetachedRestart).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);
    const decodedWinCtrl = decodeScriptB64(winDetachedRestart, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
    expect(decodedWinCtrl).not.toBeNull();
    expect(decodedWinCtrl!).toContain('Invoke-LcStartAndVerify');
    expect(decodedWinCtrl!).toContain('Enter-LcInheritedOrAcquireLock');
    expect(decodedWinCtrl!).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);

    const winDeploySpace = buildMiniCpmDeployScript({ os: 'win32', mirror: 'modelscope', quant: 'Q4_K_M', installDir: 'C:\\Users\\Alice Smith\\Mini CPM o' });
    expect(winDeploySpace).toContain('Join-LcWinArgs');
    expect(winDeploySpace).toContain('Format-LcWinArg');
    expect(winDeploySpace).toContain("Set-LcLockOwner $lockDir 'deploy'");
    expect(winDeploySpace).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);
    const decodedWinDeploySpace = decodeScriptB64(winDeploySpace, 'param([Parameter(Mandatory=$true)][string]$InstallDir)');
    expect(decodedWinDeploySpace).not.toBeNull();
    expect(decodedWinDeploySpace!).not.toMatch(/Start-Process[^\n]*-ArgumentList\s+@\(/);
    expect(decodedWinDeploySpace!).toContain('Invoke-LcStartAndVerify');
    expect(decodedWinDeploySpace!).toContain('Enter-LcInheritedOrAcquireLock');
    expect(decodedWinDeploySpace!).not.toContain('.deploy.lock');

    const macStop = buildMiniCpmControlScript({ os: 'darwin', action: 'stop', port: 8066 });
    expect(macStop).toContain('lc_stop_pid_file');
    expect(macStop).not.toContain('pkill');

    const cmd = buildMiniCpmOneLineCommand({ os: 'darwin', mirror: 'modelscope', quant: 'Q4_K_M', port: 8066 });
    expect(cmd).toBe("imcodes live-control setup-minicpm --mirror modelscope --quant Q4_K_M --port 8066 --dir '~/.imcodes/minicpm-o'");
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
});
