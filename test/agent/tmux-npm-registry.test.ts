import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  synchronizePosixSessionNpmRegistryEnv,
  TENCENT_NPM_MIRROR_REGISTRY,
} from '../../shared/npm-registry.js';
import { isKnownTestSessionName } from '../../shared/test-session-guard.js';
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

describe.skipIf(!RUN)('tmux pane env inherits daemon npm_config_registry even on pre-existing tmux server', () => {
  let tmuxDir: string;
  let staleServerTmuxDir: string;
  let isolatedHome: string;
  const previousTmpDir = process.env.TMUX_TMPDIR;
  let tmux: typeof import('../../src/agent/tmux.js');
  const keepaliveSession = 'deck_sub_e2e_npmreg_keepalive';
  const testSession = 'deck_sub_e2e_npmreg_target';
  const explicitSession = 'deck_sub_e2e_npmreg_explicit';

  beforeAll(async () => {
    for (const s of [keepaliveSession, testSession, explicitSession]) {
      expect(isKnownTestSessionName(s)).toBe(true);
    }
    tmuxDir = mkdtempSync(join(tmpdir(), 'imc-tmux-npmreg-'));
    staleServerTmuxDir = mkdtempSync(join(tmpdir(), 'imc-tmux-npmreg-stale-'));
    isolatedHome = mkdtempSync(join(tmpdir(), 'imc-tmux-npmreg-home-'));

    // Server 1: Pre-started tmux server WITHOUT any npm_config_registry / NPM_CONFIG_REGISTRY.
    const cleanServerEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
    delete cleanServerEnv.npm_config_registry;
    delete cleanServerEnv.NPM_CONFIG_REGISTRY;
    execFileSync('tmux', ['new-session', '-d', '-s', keepaliveSession, 'sleep 60'], {
      env: cleanServerEnv,
      stdio: 'ignore',
    });

    // Server 2: Pre-started tmux server ALREADY holding opposite-case lowercase Tencent mirror.
    execFileSync('tmux', ['new-session', '-d', '-s', keepaliveSession, 'sleep 60'], {
      env: {
        ...cleanServerEnv,
        TMUX_TMPDIR: staleServerTmuxDir,
        npm_config_registry: TENCENT_NPM_MIRROR_REGISTRY,
      },
      stdio: 'ignore',
    });

    process.env.TMUX_TMPDIR = tmuxDir;
    tmux = await import('../../src/agent/tmux.js');
  }, 30_000);

  afterAll(() => {
    for (const dir of [tmuxDir, staleServerTmuxDir]) {
      try {
        execFileSync('tmux', ['kill-server'], { env: { ...process.env, TMUX_TMPDIR: dir }, stdio: 'ignore' });
      } catch {
        // ignore if already stopped
      }
      rmSync(dir, { recursive: true, force: true });
    }
    if (previousTmpDir === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = previousTmpDir;
    rmSync(isolatedHome, { recursive: true, force: true });
  });

  it('propagates daemon Tencent mirror registry into both newSession and respawnPane on a pre-existing server', async () => {
    process.env.TMUX_TMPDIR = tmuxDir;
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
    await tmux.sendKeys(testSession, `printf "NEW_NPM_REG=%s\\n" "$(HOME='${isolatedHome}' npm config get registry)"`);
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(testSession, 50)).join('\n');
      expect(pane).toContain(`NEW_NPM_REG=${TENCENT_NPM_MIRROR_REGISTRY}`);
    }, { timeout: 10_000, interval: 50 });

    await tmux.respawnPane(testSession, 'exec sh', { env: mergedEnv });
    await tmux.sendKeys(testSession, `printf "RESPAWN_NPM_REG=%s\\n" "$(HOME='${isolatedHome}' npm config get registry)"`);
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(testSession, 50)).join('\n');
      expect(pane).toContain(`RESPAWN_NPM_REG=${TENCENT_NPM_MIRROR_REGISTRY}`);
    }, { timeout: 10_000, interval: 50 });
  }, 30_000);

  it('overrides stale opposite-case server registry with explicit user NPM_CONFIG_REGISTRY without mutating tmux global env', async () => {
    process.env.TMUX_TMPDIR = staleServerTmuxDir;
    const explicitUrl = 'https://example.org/';
    const daemonBaseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      TMUX_TMPDIR: staleServerTmuxDir,
      LANG: 'zh_CN.UTF-8',
      npm_config_registry: '',
      NPM_CONFIG_REGISTRY: explicitUrl,
    };
    const mergedEnv = buildBundledNodeToolchainEnvOverrides(
      { IMCODES_SESSION: explicitSession },
      { baseEnv: daemonBaseEnv, preferMirror: true },
    );
    expect(mergedEnv.NPM_CONFIG_REGISTRY).toBe(explicitUrl);
    expect(synchronizePosixSessionNpmRegistryEnv(mergedEnv).npm_config_registry).toBe(explicitUrl);

    // Real npm config get registry in newSession pane must read explicitUrl despite stale server npm_config_registry.
    await tmux.newSession(explicitSession, 'sh', { env: mergedEnv });
    await tmux.sendKeys(explicitSession, `printf "NEW_CONFLICT_REG=%s\\n" "$(HOME='${isolatedHome}' npm config get registry)"`);
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(explicitSession, 50)).join('\n');
      expect(pane).toContain(`NEW_CONFLICT_REG=${explicitUrl}`);
    }, { timeout: 10_000, interval: 50 });

    // Real npm config get registry in respawnPane must also read explicitUrl.
    await tmux.respawnPane(explicitSession, 'exec sh', { env: mergedEnv });
    await tmux.sendKeys(explicitSession, `printf "RESPAWN_CONFLICT_REG=%s\\n" "$(HOME='${isolatedHome}' npm config get registry)"`);
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(explicitSession, 50)).join('\n');
      expect(pane).toContain(`RESPAWN_CONFLICT_REG=${explicitUrl}`);
    }, { timeout: 10_000, interval: 50 });

    // Global tmux environment on the pre-existing server must remain untouched.
    const globalEnv = execFileSync('tmux', ['show-environment', '-g'], {
      env: { ...process.env, TMUX_TMPDIR: staleServerTmuxDir },
      encoding: 'utf8',
    });
    expect(globalEnv).toContain(`npm_config_registry=${TENCENT_NPM_MIRROR_REGISTRY}`);
  }, 30_000);
});
