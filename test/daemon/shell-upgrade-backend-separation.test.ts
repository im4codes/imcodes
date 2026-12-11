import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  listSessionsMock,
  getSessionMock,
  upsertSessionMock,
  listTmuxSessionsMock,
  sessionExistsMock,
  isPaneAliveMock,
  getPaneIdMock,
  newSessionMock,
  killSessionMock,
  respawnSessionMock,
} = vi.hoisted(() => ({
  listSessionsMock: vi.fn(() => [] as any[]),
  getSessionMock: vi.fn(),
  upsertSessionMock: vi.fn(),
  listTmuxSessionsMock: vi.fn(async () => [] as string[]),
  sessionExistsMock: vi.fn(async () => false),
  isPaneAliveMock: vi.fn(async () => false),
  getPaneIdMock: vi.fn(async () => '%9'),
  newSessionMock: vi.fn(async () => undefined),
  killSessionMock: vi.fn(async () => undefined),
  respawnSessionMock: vi.fn(async () => true),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: listSessionsMock,
  getSession: getSessionMock,
  upsertSession: upsertSessionMock,
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
  createRuntimeEpoch: vi.fn(() => 'epoch-upgrade'),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  BACKEND: 'tmux',
  listSessions: listTmuxSessionsMock,
  sessionExists: sessionExistsMock,
  isPaneAlive: isPaneAliveMock,
  getPaneId: getPaneIdMock,
  getPaneCwd: vi.fn(async () => '/tmp'),
  getPaneStartCommand: vi.fn(async () => 'sh'),
  getPanePids: vi.fn(async () => []),
  newSession: newSessionMock,
  killSession: killSessionMock,
  sendKeys: vi.fn(async () => undefined),
  sendKeysDelayedEnter: vi.fn(async () => undefined),
  sendRawInput: vi.fn(async () => undefined),
  resizeSession: vi.fn(async () => undefined),
  sendKey: vi.fn(async () => undefined),
  capturePane: vi.fn(async () => []),
  getTerminalBackend: vi.fn(() => 'tmux'),
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn(), on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })), forgetSession: vi.fn() },
}));

vi.mock('../../src/daemon/session-resource-lifecycle.js', () => ({
  initializeSessionResourceLifecycle: vi.fn(async () => ({ released: 0, failed: 0 })),
  releaseSessionResources: vi.fn(async () => ({ released: 0, failed: 0 })),
  releaseSessionChildResources: vi.fn(async () => ({ released: 0, failed: 0 })),
  registerTmuxSessionResource: vi.fn(async () => undefined),
  authorizeClosedSessionRemoval: vi.fn(),
}));

import {
  getLiveSessionTerminalBackend,
  resolvePreferredShellBackend,
  rustPtyHost,
} from '../../src/daemon/rust-pty-host.js';
import { launchSession, restoreFromStore } from '../../src/agent/session-manager.js';
import { checkSessionHealth } from '../../src/daemon/lifecycle.js';

describe('shell/script upgrade backend separation (P0 #1)', () => {
  const tempDirs: string[] = [];
  const prevBin = process.env.IMCODES_EDGE_BIN;
  const store = new Map<string, any>();

  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    listSessionsMock.mockImplementation(() => [...store.values()]);
    getSessionMock.mockImplementation((name: string) => store.get(name));
    upsertSessionMock.mockImplementation((rec: any) => {
      store.set(rec.name, rec);
    });
  });

  afterEach(async () => {
    await rustPtyHost.shutdownAll();
    if (prevBin === undefined) delete process.env.IMCODES_EDGE_BIN;
    else process.env.IMCODES_EDGE_BIN = prevBin;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupFakeEdgeBin(): string {
    const dir = mkdtempSync(join(tmpdir(), 'shell-upgrade-sep-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-edge.mjs');
    writeFileSync(
      fakeBin,
      `import * as readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'machine.terminal.open') {
    emit({ type: 'machine.terminal.opened', terminalId: cmd.terminalId, requestId: cmd.requestId, pid: 4321, shell: 'sh', cols: cmd.cols, rows: cmd.rows });
  } else if (cmd.type === 'machine.terminal.close') {
    emit({ type: 'machine.terminal.exit', terminalId: cmd.terminalId, reason: cmd.reason || 'closed' });
  }
});`,
      'utf8',
    );
    process.env.IMCODES_EDGE_BIN = fakeBin;
    return dir;
  }

  it('keeps surviving legacy tmux shell sessions on tmux while routing new launches through rust-pty', async () => {
    const dir = setupFakeEdgeBin();
    expect(await resolvePreferredShellBackend()).toBe('rust-pty');

    const legacyName = 'deck_legacy_brain';
    store.set(legacyName, {
      name: legacyName,
      projectName: 'legacy',
      role: 'brain',
      agentType: 'shell',
      projectDir: dir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      // terminalBackend omitted: pre-upgrade record
    });

    // Surviving tmux session + live pane
    listTmuxSessionsMock.mockResolvedValue([legacyName]);
    sessionExistsMock.mockImplementation(async (name: string) => name === legacyName);
    isPaneAliveMock.mockImplementation(async (name: string) => name === legacyName);

    await restoreFromStore();

    // Legacy surviving tmux session stays on tmux, never opens rustPtyHost
    expect(rustPtyHost.hasSession(legacyName)).toBe(false);
    expect(store.get(legacyName)?.terminalBackend).toBe('tmux');
    expect(getLiveSessionTerminalBackend(legacyName, store.get(legacyName))).toBe('tmux');

    // Health check must probe tmux (NOT rustPtyHost) and leave legacy session intact
    await checkSessionHealth(store.get(legacyName));
    expect(sessionExistsMock).toHaveBeenCalledWith(legacyName);
    expect(isPaneAliveMock).toHaveBeenCalledWith(legacyName);
    expect(newSessionMock).not.toHaveBeenCalled();

    // Brand-new shell launch uses resolvePreferredShellBackend() -> 'rust-pty'
    const newName = 'deck_modern_brain';
    await launchSession({
      name: newName,
      projectName: 'modern',
      role: 'brain',
      agentType: 'script',
      projectDir: dir,
    });
    expect(rustPtyHost.hasSession(newName)).toBe(true);
    expect(store.get(newName)?.terminalBackend).toBe('rust-pty');
    expect(getLiveSessionTerminalBackend(newName, store.get(newName))).toBe('rust-pty');
    expect(newSessionMock).not.toHaveBeenCalled();
    expect(respawnSessionMock).not.toHaveBeenCalled();
  });
});
