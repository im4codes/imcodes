import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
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

function defaultTmuxSocketForTmpDir(tmuxTmpDir: string): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const socketDir = join(tmuxTmpDir, `tmux-${uid}`);
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  chmodSync(socketDir, 0o700);
  return join(socketDir, 'default');
}

function buildIsolatedSubprocessEnv(
  tmuxTmpDir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, TMUX_TMPDIR: tmuxTmpDir };
  delete env.TMUX;
  delete env.TMUX_PANE;
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined) delete env[key];
  }
  return env;
}

function killOwnedTmuxSockets(sockets: Iterable<string>, allowedRoots: readonly string[]): void {
  for (const socketPath of sockets) {
    if (!socketPath) continue;
    const isOwned = allowedRoots.some((root) => socketPath.startsWith(`${root}${sep}`));
    if (!isOwned) continue;
    try {
      execFileSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    } catch {
      // ignore if already exited
    }
  }
}

function startOwnedIsolatedServer(
  tmuxTmpDir: string,
  keepaliveSession: string,
  envOverrides: Record<string, string | undefined>,
  ownedSockets: string[],
  allowedRoots: readonly string[],
): string {
  const expectedSocket = defaultTmuxSocketForTmpDir(tmuxTmpDir);
  const env = buildIsolatedSubprocessEnv(tmuxTmpDir, envOverrides);
  execFileSync('tmux', ['-S', expectedSocket, 'new-session', '-d', '-s', keepaliveSession, 'sleep 60'], {
    env,
    stdio: 'ignore',
  });
  const actualSocket = execFileSync('tmux', ['-S', expectedSocket, 'display-message', '-p', '#{socket_path}'], {
    env,
    encoding: 'utf8',
  }).trim();
  const realExpected = realpathSync(expectedSocket);
  const realActual = realpathSync(actualSocket);
  if (
    !realActual
    || realActual !== realExpected
    || !allowedRoots.some((root) => realActual.startsWith(`${realpathSync(root)}${sep}`))
  ) {
    throw new Error(`refusing non-isolated tmux socket: expected=${expectedSocket} actual=${actualSocket}`);
  }
  ownedSockets.push(expectedSocket);
  return expectedSocket;
}

describe.skipIf(!RUN)('tmux pane env inherits daemon npm_config_registry even on pre-existing tmux server', () => {
  let tmuxDir = '';
  let staleServerTmuxDir = '';
  let isolatedHome = '';
  let cleanSocket = '';
  let staleSocket = '';
  const createdRoots: string[] = [];
  const ownedSockets: string[] = [];

  const previousTmpDir = process.env.TMUX_TMPDIR;
  const previousTmux = process.env.TMUX;
  const previousTmuxPane = process.env.TMUX_PANE;

  let tmux: typeof import('../../src/agent/tmux.js');
  const keepaliveSession = 'deck_sub_e2e_npmreg_keepalive';
  const testSession = 'deck_sub_e2e_npmreg_target';
  const explicitSession = 'deck_sub_e2e_npmreg_explicit';

  beforeAll(async () => {
    for (const s of [keepaliveSession, testSession, explicitSession]) {
      expect(isKnownTestSessionName(s)).toBe(true);
    }

    // Strip any inherited caller tmux session variables so production `tmux.ts`
    // routes strictly via `TMUX_TMPDIR` and never touches a parent tmux server.
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;

    try {
      tmuxDir = mkdtempSync(join(tmpdir(), 'imc-t-clean-'));
      staleServerTmuxDir = mkdtempSync(join(tmpdir(), 'imc-t-stale-'));
      isolatedHome = mkdtempSync(join(tmpdir(), 'imc-t-home-'));
      createdRoots.push(tmuxDir, staleServerTmuxDir, isolatedHome);

      cleanSocket = startOwnedIsolatedServer(
        tmuxDir,
        keepaliveSession,
        { npm_config_registry: undefined, NPM_CONFIG_REGISTRY: undefined },
        ownedSockets,
        createdRoots,
      );
      staleSocket = startOwnedIsolatedServer(
        staleServerTmuxDir,
        keepaliveSession,
        { npm_config_registry: TENCENT_NPM_MIRROR_REGISTRY, NPM_CONFIG_REGISTRY: undefined },
        ownedSockets,
        createdRoots,
      );
      expect(cleanSocket).not.toBe(staleSocket);

      process.env.TMUX_TMPDIR = tmuxDir;
      tmux = await import('../../src/agent/tmux.js');
    } catch (error) {
      killOwnedTmuxSockets(ownedSockets.splice(0), createdRoots);
      if (previousTmpDir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = previousTmpDir;
      if (previousTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = previousTmux;
      if (previousTmuxPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = previousTmuxPane;
      for (const dir of createdRoots.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
      throw error;
    }
  }, 30_000);

  afterAll(() => {
    try {
      killOwnedTmuxSockets(ownedSockets.splice(0), createdRoots);
    } finally {
      if (previousTmpDir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = previousTmpDir;
      if (previousTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = previousTmux;
      if (previousTmuxPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = previousTmuxPane;
      for (const dir of createdRoots.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('propagates daemon Tencent mirror registry into both newSession and respawnPane on a pre-existing server', async () => {
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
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
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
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

    await tmux.newSession(explicitSession, 'sh', { env: mergedEnv });
    await tmux.sendKeys(explicitSession, `printf "NEW_CONFLICT_REG=%s\\n" "$(HOME='${isolatedHome}' npm config get registry)"`);
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(explicitSession, 50)).join('\n');
      expect(pane).toContain(`NEW_CONFLICT_REG=${explicitUrl}`);
    }, { timeout: 10_000, interval: 50 });

    await tmux.respawnPane(explicitSession, 'exec sh', { env: mergedEnv });
    await tmux.sendKeys(explicitSession, `printf "RESPAWN_CONFLICT_REG=%s\\n" "$(HOME='${isolatedHome}' npm config get registry)"`);
    await vi.waitFor(async () => {
      const pane = (await tmux.capturePane(explicitSession, 50)).join('\n');
      expect(pane).toContain(`RESPAWN_CONFLICT_REG=${explicitUrl}`);
    }, { timeout: 10_000, interval: 50 });

    // Global tmux environment on the owned stale server must remain untouched.
    const globalEnv = execFileSync('tmux', ['-S', staleSocket, 'show-environment', '-g'], {
      env: buildIsolatedSubprocessEnv(staleServerTmuxDir),
      encoding: 'utf8',
    });
    expect(globalEnv).toContain(`npm_config_registry=${TENCENT_NPM_MIRROR_REGISTRY}`);
  }, 30_000);

  it('stays isolated from an inherited parent TMUX / TMUX_PANE and leaves the parent server intact after cleanup', async () => {
    const parentRoot = mkdtempSync(join(tmpdir(), 'imc-t-parent-'));
    const parentSocket = join(parentRoot, 'parent.sock');
    const parentSession = 'deck_sub_e2e_npmreg_parent';
    const nestedChildRoot1 = mkdtempSync(join(tmpdir(), 'imc-t-child1-'));
    const nestedChildRoot2 = mkdtempSync(join(tmpdir(), 'imc-t-child2-'));
    const childSession = 'deck_sub_e2e_npmreg_nested';
    expect(isKnownTestSessionName(parentSession)).toBe(true);
    expect(isKnownTestSessionName(childSession)).toBe(true);

    const savedTmux = process.env.TMUX;
    const savedPane = process.env.TMUX_PANE;
    const savedTmpDir = process.env.TMUX_TMPDIR;
    const childSockets: string[] = [];

    try {
      execFileSync('tmux', ['-S', parentSocket, 'new-session', '-d', '-s', parentSession, 'sleep 60'], {
        env: buildIsolatedSubprocessEnv(parentRoot),
        stdio: 'ignore',
      });
      const parentPid = execFileSync('tmux', ['-S', parentSocket, 'display-message', '-p', '#{pid}'], {
        encoding: 'utf8',
      }).trim();

      // Simulate Vitest running nested inside that parent tmux pane.
      process.env.TMUX = `${parentSocket},${parentPid},0`;
      process.env.TMUX_PANE = '%0';

      // Isolation setup strips inherited TMUX/TMUX_PANE before running tmux helpers.
      delete process.env.TMUX;
      delete process.env.TMUX_PANE;

      const s1 = startOwnedIsolatedServer(
        nestedChildRoot1,
        keepaliveSession,
        { npm_config_registry: undefined },
        childSockets,
        [nestedChildRoot1, nestedChildRoot2],
      );
      const s2 = startOwnedIsolatedServer(
        nestedChildRoot2,
        keepaliveSession,
        { npm_config_registry: TENCENT_NPM_MIRROR_REGISTRY },
        childSockets,
        [nestedChildRoot1, nestedChildRoot2],
      );

      expect(s1).not.toBe(s2);
      expect(s1).not.toBe(parentSocket);
      expect(s2).not.toBe(parentSocket);

      process.env.TMUX_TMPDIR = nestedChildRoot1;
      await tmux.newSession(childSession, 'sh', {
        env: buildBundledNodeToolchainEnvOverrides({}, { baseEnv: { PATH: process.env.PATH, LANG: 'zh_CN.UTF-8' } }),
      });
      const childSessions = await tmux.listSessions();
      expect(childSessions).toContain(childSession);
      expect(childSessions).not.toContain(parentSession);

      // Kill ONLY owned child sockets and confirm parent server is completely untouched.
      killOwnedTmuxSockets(childSockets.splice(0), [nestedChildRoot1, nestedChildRoot2]);
      const parentAlive = execFileSync('tmux', ['-S', parentSocket, 'list-sessions', '-F', '#S'], {
        encoding: 'utf8',
      });
      expect(parentAlive).toContain(parentSession);
    } finally {
      killOwnedTmuxSockets(childSockets.splice(0), [nestedChildRoot1, nestedChildRoot2]);
      try {
        execFileSync('tmux', ['-S', parentSocket, 'kill-server'], { stdio: 'ignore' });
      } catch {
        // ignore if already stopped
      }
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
      if (savedTmpDir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = savedTmpDir;
      rmSync(nestedChildRoot1, { recursive: true, force: true });
      rmSync(nestedChildRoot2, { recursive: true, force: true });
      rmSync(parentRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
