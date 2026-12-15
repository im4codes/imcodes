import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TENCENT_NPM_MIRROR_REGISTRY } from '../../shared/npm-registry.js';
import { buildBundledNodeToolchainEnvOverrides } from '../../src/util/bundled-npm.js';

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const RUN = process.platform !== 'win32' && hasTmux() && !process.env.SKIP_TMUX_TESTS;
const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

describe.skipIf(!RUN)('tmux pane env inherits daemon npm_config_registry even on pre-existing tmux server', () => {
  let tmuxDir: string;
  const previousTmpDir = process.env.TMUX_TMPDIR;
  let tmux: typeof import('../../src/agent/tmux.js');
  const keepaliveSession = 'deck_sub_npmreg_keepalive';
  const testSession = 'deck_sub_npmreg_target';
  const explicitSession = 'deck_sub_npmreg_explicit';

  beforeAll(async () => {
    tmuxDir = mkdtempSync(join(tmpdir(), 'imc-tmux-npmreg-'));
    // Pre-start an isolated tmux server WITHOUT any npm_config_registry / NPM_CONFIG_REGISTRY.
    const cleanServerEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
    delete cleanServerEnv.npm_config_registry;
    delete cleanServerEnv.NPM_CONFIG_REGISTRY;
    execFileSync('tmux', ['new-session', '-d', '-s', keepaliveSession, 'sleep 60'], {
      env: cleanServerEnv,
      stdio: 'ignore',
    });

    process.env.TMUX_TMPDIR = tmuxDir;
    tmux = await import('../../src/agent/tmux.js');
  }, 30_000);

  afterAll(() => {
    try {
      execFileSync('tmux', ['kill-server'], { env: { ...process.env, TMUX_TMPDIR: tmuxDir }, stdio: 'ignore' });
    } catch {
      // ignore if already stopped
    }
    if (previousTmpDir === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = previousTmpDir;
    rmSync(tmuxDir, { recursive: true, force: true });
  });

  it('propagates daemon Tencent mirror registry into both newSession and respawnPane on a pre-existing server', async () => {
    const daemonBaseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      TMUX_TMPDIR: tmuxDir,
      npm_config_registry: TENCENT_NPM_MIRROR_REGISTRY,
    };
    const mergedEnv = buildBundledNodeToolchainEnvOverrides(
      { IMCODES_SESSION: testSession },
      { baseEnv: daemonBaseEnv, configRegistry: null },
    );
    expect(mergedEnv.npm_config_registry).toBe(TENCENT_NPM_MIRROR_REGISTRY);

    await tmux.newSession(testSession, 'sh', { env: mergedEnv });
    await tmux.sendKeys(testSession, 'printf "NEW_REG=%s\\n" "$npm_config_registry"');
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(testSession, 50)).join('\n');
      expect(pane).toContain(`NEW_REG=${TENCENT_NPM_MIRROR_REGISTRY}`);
    }, { timeout: 10_000, interval: 50 });

    const envPrefix = Object.entries(mergedEnv).map(([k, v]) => `export ${k}=${sq(v)}`).join('; ');
    await tmux.respawnPane(testSession, `${envPrefix}; exec sh`);
    await tmux.sendKeys(testSession, 'printf "RESPAWN_REG=%s\\n" "$npm_config_registry"');
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(testSession, 50)).join('\n');
      expect(pane).toContain(`RESPAWN_REG=${TENCENT_NPM_MIRROR_REGISTRY}`);
    }, { timeout: 10_000, interval: 50 });
  }, 30_000);

  it('preserves explicit user NPM_CONFIG_REGISTRY (not masked by empty npm_config_registry) across newSession', async () => {
    const explicitUrl = 'https://corp-mirror.example/npm/';
    const daemonBaseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      TMUX_TMPDIR: tmuxDir,
      LANG: 'zh_CN.UTF-8',
      npm_config_registry: '',
      NPM_CONFIG_REGISTRY: explicitUrl,
    };
    const mergedEnv = buildBundledNodeToolchainEnvOverrides(
      { IMCODES_SESSION: explicitSession },
      { baseEnv: daemonBaseEnv, preferMirror: true },
    );
    expect(mergedEnv.NPM_CONFIG_REGISTRY).toBe(explicitUrl);
    expect(mergedEnv.npm_config_registry).toBeUndefined();

    await tmux.newSession(explicitSession, 'sh', { env: mergedEnv });
    await tmux.sendKeys(explicitSession, 'printf "EXPLICIT_UPPER=%s;LOWER=%s\\n" "$NPM_CONFIG_REGISTRY" "$npm_config_registry"');
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(explicitSession, 50)).join('\n');
      expect(pane).toContain(`EXPLICIT_UPPER=${explicitUrl};LOWER=`);
    }, { timeout: 10_000, interval: 50 });
  }, 30_000);
});
