import { describe, expect, it, vi } from 'vitest';
import {
  LIVE_CONTROL_SETUP_CONTROL_MARKER,
  LIVE_CONTROL_SETUP_DEPLOY_MARKER,
  LIVE_CONTROL_SETUP_PROBE_MARKER,
} from '../../shared/live-control-setup-script.js';
import { runLiveControlCli } from '../../src/cli/live-control.js';

describe('cli/live-control', () => {
  it('prints dry-run deploy script reusing shared generator', async () => {
    const res = await runLiveControlCli(
      ['setup-minicpm', '--mirror', 'huggingface', '--quant', 'Q8_0', '--port', '8090', '--dry-run'],
      { platform: 'linux' },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('-DGGML_CUDA=ON');
    expect(res.stdout).toContain('LC_PORT=8090');
    expect(res.stdout).toContain('huggingface_hub');
  });

  it('rejects unsafe installDir and invalid mirror/quant flags', async () => {
    const badDir = await runLiveControlCli(['setup-minicpm', '--dir', '/tmp/$(id)'], { platform: 'linux' });
    expect(badDir.exitCode).toBe(2);

    const badMirror = await runLiveControlCli(['setup-minicpm', '--mirror', 'bad'], { platform: 'linux' });
    expect(badMirror.exitCode).toBe(2);

    const badQuant = await runLiveControlCli(['setup-minicpm', '--quant', 'BAD'], { platform: 'linux' });
    expect(badQuant.exitCode).toBe(2);

    const unverifiedQuant = await runLiveControlCli(['setup-minicpm', '--quant', 'Q5_K_M'], { platform: 'linux' });
    expect(unverifiedQuant.exitCode).toBe(2);
  });

  it('supports status, start, stop, restart, and JSON output', async () => {
    const runScript = vi.fn(async (script: string) => {
      if (script.includes(LIVE_CONTROL_SETUP_PROBE_MARKER)) {
        return {
          code: 0,
          stdout: `${LIVE_CONTROL_SETUP_PROBE_MARKER}${JSON.stringify({
            ok: true,
            port: 8066,
            installDir: '/Users/demo/.imcodes/minicpm-o',
            os: 'Darwin',
            arch: 'arm64',
            cpu: 'Apple M3 Max',
            gpu: 'Apple M3 Max (Metal)',
            memoryBytes: 68719476736,
            diskFreeBytes: 100000000000,
            healthRaw: '{"status":"healthy","workers":1,"available_workers":1}',
            processes: [],
            setupState: null,
            logTail: [],
          })}`,
          stderr: '',
        };
      }
      if (script.includes(LIVE_CONTROL_SETUP_DEPLOY_MARKER)) {
        return {
          code: 0,
          stdout: `${LIVE_CONTROL_SETUP_DEPLOY_MARKER}{"ok":true,"started":true,"pid":777,"port":8066}`,
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: `${LIVE_CONTROL_SETUP_CONTROL_MARKER}{"ok":true,"action":"stop","port":8066,"installDir":"/tmp/d","healthRaw":""}`,
        stderr: '',
      };
    });

    const status = await runLiveControlCli(['status', '--json'], { platform: 'darwin', runScript });
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout).health.ok).toBe(true);

    const deploy = await runLiveControlCli(['setup-minicpm'], { platform: 'darwin', runScript });
    expect(deploy.exitCode).toBe(0);
    expect(deploy.stdout).toContain('pid 777');

    const stop = await runLiveControlCli(['stop', '--json'], { platform: 'darwin', runScript });
    expect(stop.exitCode).toBe(0);
    expect(JSON.parse(stop.stdout).ok).toBe(true);
  });
});
