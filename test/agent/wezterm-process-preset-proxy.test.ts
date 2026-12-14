import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmuxMocks = vi.hoisted(() => ({
  newSession: vi.fn(async () => {}),
  killSession: vi.fn(async () => {}),
  sessionExists: vi.fn(async () => false),
  isPaneAlive: vi.fn(async () => true),
  respawnPane: vi.fn(async () => {}),
  listSessions: vi.fn(async () => [] as string[]),
  sendKeys: vi.fn(async () => {}),
  sendKey: vi.fn(async () => {}),
  capturePane: vi.fn(async () => [] as string[]),
  showBuffer: vi.fn(async () => ''),
  getPaneId: vi.fn(async () => '%1'),
  getPaneCwd: vi.fn(async () => '/tmp'),
  getPaneStartCommand: vi.fn(async () => 'bash'),
  cleanupOrphanFifos: vi.fn(async () => {}),
}));

const storeMocks = vi.hoisted(() => {
  const records = new Map<string, any>();
  return {
    records,
    getSession: vi.fn((name: string) => records.get(name) ?? null),
    upsertSession: vi.fn((rec: any) => { records.set(rec.name, rec); }),
    removeSession: vi.fn((name: string) => { records.delete(name); }),
    listSessions: vi.fn(() => [...records.values()]),
    updateSessionState: vi.fn(),
  };
});

vi.mock('../../src/agent/tmux.js', () => ({
  BACKEND: 'wezterm',
  ...tmuxMocks,
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
  return {
    ...actual,
    getSession: storeMocks.getSession,
    upsertSession: storeMocks.upsertSession,
    removeSession: storeMocks.removeSession,
    listSessions: storeMocks.listSessions,
    updateSessionState: storeMocks.updateSessionState,
  };
});

vi.mock('../../src/daemon/session-identity-resolver.js', () => ({
  resolveEffectiveIdentityPrompt: vi.fn(async () => undefined),
}));

vi.mock('../../src/daemon/terminal-streamer.js', () => ({
  terminalStreamer: {
    rebindSession: vi.fn(async () => {}),
    stopSession: vi.fn(),
  },
}));

vi.mock('../../src/daemon/session-resource-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/session-resource-service.js')>();
  return {
    ...actual,
    registerTmuxSessionResource: vi.fn(async (record: any) => {
      storeMocks.upsertSession(record);
    }),
    releaseSessionResources: vi.fn((record: any) => actual.releaseSessionResources(record)),
    releaseSessionChildResources: vi.fn(async () => ({ released: 0, failed: 0 })),
  };
});

vi.mock('../../src/daemon/codex-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/codex-watcher.js')>();
  return {
    ...actual,
    startWatching: vi.fn().mockResolvedValue(undefined),
    startWatchingSpecificFile: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn(),
    isWatching: vi.fn(() => false),
    findRolloutPathByUuid: vi.fn().mockResolvedValue(null),
    ensureSessionFile: vi.fn().mockResolvedValue(undefined),
    isFileClaimedByOther: vi.fn(() => false),
    startWatchingById: vi.fn().mockResolvedValue(undefined),
  };
});

import { launchSession, restoreFromStore } from '../../src/agent/session-manager.js';
import { invalidateCache, savePresets } from '../../src/daemon/cc-presets.js';
import { getCodexResponsesProxyRouteCount, shutdownCodexResponsesProxy } from '../../src/daemon/codex-responses-proxy.js';
import { startSubSession, stopSubSession } from '../../src/daemon/subsession-manager.js';
import { trackProcessLaunchWork } from '../helpers/process-launch-work.js';
import { drainSessionTestPersistence } from '../helpers/session-test-persistence.js';

describe('wezterm process-mode codex proxy persistence and restart recovery', () => {
  let stateDir: string;
  let launches: ReturnType<typeof trackProcessLaunchWork>;

  beforeEach(async () => {
    vi.clearAllMocks();
    storeMocks.records.clear();
    tmuxMocks.sessionExists.mockResolvedValue(false);
    launches = trackProcessLaunchWork({ skipPromptPolling: true });
    stateDir = mkdtempSync(join(tmpdir(), 'imcodes-wezterm-proxy-'));
    vi.stubEnv('IMCODES_HOME', stateDir);
    invalidateCache();
  });

  afterEach(async () => {
    await launches.drain();
    await drainSessionTestPersistence();
    await shutdownCodexResponsesProxy({ clearPersisted: true });
    launches.restore();
    invalidateCache();
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('persists and recovers both main and sub-session BYOK Codex proxy routes on BACKEND=wezterm', async () => {
    const mockUpstream = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'wezterm_ok', output: [] }));
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const port = (mockUpstream.address() as import('node:net').AddressInfo).port;

    try {
      await savePresets([
        {
          name: 'WezTermPreset',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
            OPENAI_API_KEY: 'sk-wezterm',
            OPENAI_MODEL: 'wez-qwen',
          },
        },
      ]);

      await launchSession({
        name: 'deck_wez_main_brain',
        projectName: 'wezmain',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'WezTermPreset',
      });
      const mainProxyUrl = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);

      await startSubSession({
        id: 'wezsub1',
        type: 'codex',
        cwd: stateDir,
        ccPreset: 'WezTermPreset',
      });
      const subProxyUrl = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);

      await startSubSession({
        id: 'wezsub_closed',
        type: 'codex',
        cwd: stateDir,
        ccPreset: 'WezTermPreset',
      });
      const closedSubUrl = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);
      await stopSubSession('deck_sub_wezsub_closed');

      await shutdownCodexResponsesProxy();

      tmuxMocks.listSessions.mockResolvedValueOnce(['deck_wez_main_brain', 'deck_sub_wezsub1']);
      tmuxMocks.isPaneAlive.mockResolvedValue(true);
      await restoreFromStore();

      expect((await fetch(`${mainProxyUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);
      expect((await fetch(`${subProxyUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);
      expect((await fetch(`${closedSubUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect(getCodexResponsesProxyRouteCount()).toBe(2);
    } finally {
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    }
  });
});
