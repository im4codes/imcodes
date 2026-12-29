/**
 * E2E regression test for daemon.upgrade gate.
 *
 * Pins the contract for two production failure modes that left users with a
 * daemon they could not upgrade except by running `imcodes service restart`
 * by hand:
 *
 *   1. Pre-3389fab2: a transport runtime that ratcheted to status='error'
 *      (codex-sdk refresh-token failure, qwen compression timeout) was
 *      treated by the gate as an active turn. Every server-dispatched
 *      `daemon.upgrade` bounced silently with "transport sessions have
 *      active turns", even though session.state was reported as 'idle' and
 *      the user had no in-flight work. This test reproduces the exact
 *      production scenario at the dispatch boundary (handleWebCommand →
 *      handleDaemonUpgrade) and asserts that 'error' MUST NOT block the
 *      upgrade.
 *
 *   2. The negative half of the contract: real in-flight work
 *      ('thinking' / 'streaming') and queued work (sending=true,
 *      pendingCount>0) MUST still block — otherwise an upgrade restart
 *      would silently drop a user's turn.
 *
 * The test drives `handleWebCommand({ type: 'daemon.upgrade' })` through
 * the real `command-handler.ts` dispatch table, with `getTransportRuntime`
 * stubbed to return synthetic runtimes. spawn() and fs writes are mocked
 * so the test never actually runs `npm install -g imcodes@latest` against
 * the host — but everything between WebCommand input and the spawn call
 * is real production code.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { resetConfigCache, setDaemonAutoUpgrade } from '../../src/config.js';
import {
  DAEMON_STARTUP_PHASES,
  DAEMON_UPGRADE_BLOCK_REASON,
  DAEMON_UPGRADE_DEFERRAL,
  DAEMON_UPGRADE_DEFERRAL_FIELD,
  DAEMON_UPGRADE_FORCE_FIELD,
  DAEMON_UPGRADE_PENDING_PHASES_FIELD,
  DAEMON_UPGRADE_RETRY_AFTER_FIELD,
  DAEMON_UPGRADE_STARTUP_RESTORE_TIMEOUT_MS,
  DAEMON_UPGRADE_STARTUP_SETTLE_MS,
  DAEMON_UPGRADE_UNCLEAN_RECOVERY_MS,
} from '../../shared/daemon-upgrade.js';

const mocks = vi.hoisted(() => {
  const upgradeGateTmpDir = `/tmp/imcodes-upgrade-gate-test-${process.pid}`;
  const store = new Map<string, Record<string, any>>();
  const runtimes = new Map<string, { getStatus: () => string; sending: boolean; pendingCount: number }>();
  const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  const spawnedChildren: Array<{
    command: string;
    emit: (event: string, ...args: unknown[]) => void;
  }> = [];
  const writeCalls: Array<{ path: string; data: string }> = [];
  const upgradeBlockedReport = vi.fn(async () => false);
  let compressionState = { active: false, activeCount: 0, queued: 0, idle: true };
  // The other busy gate: P2P runs.
  const p2pRuns: Array<{ id: string; status: string }> = [];
  return {
    upgradeGateTmpDir,
    p2pRuns,
    store,
    runtimes,
    spawnCalls,
    spawnedChildren,
    writeCalls,
    upgradeBlockedReport,
    getCompressionState: () => compressionState,
    setCompressionState: (next: typeof compressionState) => { compressionState = next; },
  };
});

// ── Module mocks ──────────────────────────────────────────────────────────
//
// Match the shape used by sdk-transport-flow.test.ts so command-handler.ts
// can be imported without dragging in the full transport runtime chain.

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => [...mocks.store.values()]),
  getSession: vi.fn((name: string) => mocks.store.get(name) ?? null),
  upsertSession: vi.fn((record: Record<string, any>) => {
    if (record.name) mocks.store.set(record.name, record);
  }),
  removeSession: vi.fn((name: string) => { mocks.store.delete(name); }),
  updateSessionState: vi.fn(),
}));

vi.mock('../../src/daemon/upgrade-blocked-outbox.js', () => ({
  getDefaultUpgradeBlockedOutbox: () => ({
    report: mocks.upgradeBlockedReport,
  }),
}));

vi.mock('../../src/agent/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/session-manager.js')>();
  return {
    ...actual,
    getTransportRuntime: vi.fn((name: string) => mocks.runtimes.get(name) ?? undefined),
  };
});

// spawn() is the smoking gun for "did the upgrade actually proceed?". If
// the gate doesn't block, handleDaemonUpgrade ends up calling
// spawn('wscript', ...) on Windows or spawn('/bin/bash', ...) on
// linux/darwin. We capture every spawn so the test can assert that the
// upgrade either started (gate passed) or didn't (gate blocked), without
// caring about platform.
function captureSpawn(command: string, args: readonly string[]) {
  mocks.spawnCalls.push({ command, args });
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const child = {
    unref: vi.fn(),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const existing = handlers.get(event) ?? [];
      existing.push(handler);
      handlers.set(event, existing);
      return child;
    }),
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
  } as any;
  mocks.spawnedChildren.push({
    command,
    emit: (event, ...eventArgs) => {
      for (const handler of handlers.get(event) ?? []) handler(...eventArgs);
    },
  });
  return child;
}

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn(captureSpawn) };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(captureSpawn) };
});

// fs writes are no-ops so the upgrade script doesn't pollute the host's
// temp dir on every test run. existsSync is left alone — the upgrade
// script branches on whether systemd / launchd / npm.cmd actually exist.
function captureWriteFileSync(path: any, data: any) {
  if (typeof path === 'string') mocks.writeCalls.push({ path, data: typeof data === 'string' ? data : data?.toString?.() ?? '' });
}

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn(captureWriteFileSync),
    // The staged POSIX upgrade copies its installer into the (mocked, never created) script dir.
    copyFileSync: vi.fn(),
    mkdtempSync: vi.fn(() => mocks.upgradeGateTmpDir),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn((path: any, data: any, options?: any) => {
      if (typeof path === 'string' && path.includes('imcodes-upgrade-gate-cfg-')) {
        return actual.writeFileSync(path, data, options);
      }
      return captureWriteFileSync(path, data);
    }),
    // The staged POSIX upgrade copies its installer into the (mocked, never created) script dir.
    copyFileSync: vi.fn(),
    mkdtempSync: vi.fn(() => mocks.upgradeGateTmpDir),
  };
});

// ── Side-effect modules pulled in by command-handler.ts at load time ─────
// These are no-ops for our path; the daemon.upgrade dispatch never touches
// them, but they're required for module load to succeed.

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: vi.fn(),
    on: vi.fn(() => () => {}),
    epoch: 0,
    replay: vi.fn(() => ({ events: [], truncated: false })),
  },
}));

vi.mock('../../src/daemon/transport-history.js', () => ({
  appendTransportEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  listSessions: vi.fn().mockResolvedValue([]),
  newSession: vi.fn().mockResolvedValue(undefined),
  killSession: vi.fn().mockResolvedValue(undefined),
  sessionExists: vi.fn().mockResolvedValue(false),
  isPaneAlive: vi.fn().mockResolvedValue(false),
  respawnPane: vi.fn().mockResolvedValue(undefined),
  sendKeys: vi.fn().mockResolvedValue(undefined),
  sendKey: vi.fn().mockResolvedValue(undefined),
  sendKeysDelayedEnter: vi.fn().mockResolvedValue(undefined),
  sendRawInput: vi.fn().mockResolvedValue(undefined),
  resizeSession: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn().mockResolvedValue(''),
  showBuffer: vi.fn().mockResolvedValue(''),
  getPaneId: vi.fn().mockResolvedValue(undefined),
  getPaneCwd: vi.fn().mockResolvedValue(undefined),
  getPaneStartCommand: vi.fn().mockResolvedValue(''),
  cleanupOrphanFifos: vi.fn().mockResolvedValue(undefined),
  BACKEND: 'tmux',
}));

vi.mock('../../src/daemon/jsonl-watcher.js', () => ({
  reserveSessionFile: vi.fn(), reassignSessionFile: vi.fn(),
  startWatching: vi.fn(),
  startWatchingFile: vi.fn(),
  stopWatching: vi.fn(),
  isWatching: vi.fn(() => false),
  findJsonlPathBySessionId: vi.fn(),
}));

vi.mock('../../src/daemon/codex-watcher.js', () => ({
  startWatching: vi.fn(),
  startWatchingSpecificFile: vi.fn(),
  startWatchingById: vi.fn(),
  stopWatching: vi.fn(),
  isWatching: vi.fn(() => false),
  findRolloutPathByUuid: vi.fn(async () => null),
}));

vi.mock('../../src/daemon/opencode-watcher.js', () => ({
  startWatching: vi.fn(),
  stopWatching: vi.fn(),
  isWatching: vi.fn(() => false),
}));

vi.mock('../../src/agent/structured-session-bootstrap.js', () => ({
  resolveStructuredSessionBootstrap: vi.fn(async (x) => x),
}));

vi.mock('../../src/agent/agent-version.js', () => ({
  getAgentVersion: vi.fn().mockResolvedValue('test-version'),
}));

vi.mock('../../src/repo/cache.js', () => ({
  repoCache: { invalidate: vi.fn() },
}));

vi.mock('../../src/agent/signal.js', () => ({
  setupCCStopHook: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/notify-setup.js', () => ({
  setupCodexNotify: vi.fn().mockResolvedValue(undefined),
  setupOpenCodePlugin: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/qwen-runtime-config.js', () => ({
  getQwenRuntimeConfig: vi.fn(async () => null),
}));

vi.mock('../../src/agent/codex-runtime-config.js', () => ({
  getCodexRuntimeConfig: vi.fn(async () => ({ planLabel: '', quotaLabel: '' })),
}));

vi.mock('../../src/agent/provider-display.js', () => ({
  getQwenDisplayMetadata: vi.fn(() => ({})),
}));

vi.mock('../../src/agent/provider-quota.js', () => ({
  getQwenOAuthQuotaUsageLabel: vi.fn(() => ''),
}));

vi.mock('../../src/agent/brain-dispatcher.js', () => ({
  BrainDispatcher: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })),
}));

vi.mock('../../src/context/summary-compressor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/context/summary-compressor.js')>();
  return {
    ...actual,
    getCompressionQueueState: vi.fn(() => mocks.getCompressionState()),
    stopAcceptingCompression: vi.fn(),
    resumeAcceptingCompression: vi.fn(),
  };
});

vi.mock('../../src/daemon/p2p-orchestrator.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/p2p-orchestrator.js')>();
  return { ...actual, listP2pRuns: vi.fn(() => mocks.p2pRuns) };
});

import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { handleWebCommand } from '../../src/daemon/command-handler.js';
import * as daemonRuntimeUpgrade from '../../src/daemon/daemon-runtime-upgrade.js';
import * as directFileTransfer from '../../src/daemon/direct-file-transfer.js';
import { DaemonRemoteDesktop } from '../../src/daemon/remote-desktop-daemon.js';
import { setDaemonRemoteDesktop } from '../../src/daemon/remote-desktop-registry.js';
import { REMOTE_DESKTOP_MSG, REMOTE_DESKTOP_TERMINAL_REASON } from '../../shared/remote-desktop.js';
import { registerMasterCompaction, resumeAcceptingMasterCompactions } from '../../src/daemon/master-compaction-registry.js';
import { getTransportQueueStore } from '../../src/daemon/transport-queue-store.js';
import { __beginUpgradeReadinessTrackingForTests, __resetUpgradeReadinessForTests } from '../../src/daemon/upgrade-readiness.js';

// ── Helpers ──────────────────────────────────────────────────────────────

const flushAsync = async () => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => process.nextTick(resolve));
  // handleDaemonUpgrade does several `await import(...)` calls before the
  // gate's downstream effects are observable; macro-task tick lets those
  // dynamic imports settle even on slow CI.
  await new Promise((resolve) => setTimeout(resolve, 30));
};

async function waitForCondition(check: () => boolean, timeoutMs = 3000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function addTransportSession(
  name: string,
  runtime: { status?: string; sending?: boolean; pendingCount?: number; backgroundWorkCount?: number },
  overrides: Record<string, any> = {},
) {
  mocks.store.set(name, {
    name,
    projectName: name,
    role: 'brain',
    agentType: 'codex-sdk',
    projectDir: '/tmp/upgrade-gate-e2e',
    state: 'idle',
    runtimeType: 'transport',
    providerId: 'codex-sdk',
    providerSessionId: name,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
  mocks.runtimes.set(name, {
    getStatus: () => runtime.status ?? 'idle',
    sending: runtime.sending ?? false,
    pendingCount: runtime.pendingCount ?? 0,
    backgroundWorkCount: runtime.backgroundWorkCount ?? 0,
  });
}

function getBlockedMessage(serverLink: { send: ReturnType<typeof vi.fn> }) {
  return serverLink.send.mock.calls
    .map((call) => call[0])
    .find((msg) => msg?.type === DAEMON_MSG.UPGRADE_BLOCKED);
}

function stubLegacyNpmCliEligible() {
  return vi.spyOn(daemonRuntimeUpgrade, 'resolveLegacyNpmCliFallback').mockReturnValue({
    eligible: true,
    pkgDir: '/opt/imcodes/lib/node_modules/imcodes',
    prefixDir: '/opt/imcodes',
    nodeBin: process.execPath,
    cliEntry: '/opt/imcodes/lib/node_modules/imcodes/dist/src/cli.js',
  });
}

// Legacy upgrade-gate tests exercise the npm-CLI dispatch path; stub host PATH lookup
// so dev machines whose `imcodes` symlink points into a git checkout stay hermetic.
beforeEach(() => {
  stubLegacyNpmCliEligible();
});

// ── Tests ────────────────────────────────────────────────────────────────

describe('daemon.upgrade gate (e2e regression for 3389fab2)', () => {
  beforeEach(() => {
    mocks.store.clear();
    mocks.runtimes.clear();
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;
    mocks.upgradeBlockedReport.mockClear();
    mocks.setCompressionState({ active: false, activeCount: 0, queued: 0, idle: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ── REGRESSION cases: stuck 'error' must NOT block ─────────────────────

  it("does NOT block daemon.upgrade when a single codex-sdk runtime is stuck in 'error' (production scenario)", async () => {
    // Reproduce the exact production failure mode:
    //   - codex-sdk refresh-token failed at 03:00
    //   - runtime.getStatus() ratcheted to 'error' and never recovered
    //   - session.state remained 'idle' (UI-level), so the user saw no in-flight work
    //   - every server-dispatched daemon.upgrade silently bounced for hours
    //
    // Pre-fix this assertion failed: blockedMessage was defined and
    // mocks.spawnCalls was empty.
    addTransportSession('deck_stuck_codex_brain', { status: 'error' });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});

    expect(getBlockedMessage(serverLink)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  });

  it("does NOT block when both codex-sdk and qwen runtimes are simultaneously stuck in 'error'", async () => {
    // Real-world: a user with two transport sessions hit refresh-token
    // failures in both backends overnight. Pre-fix, both errored sessions
    // contributed to the gate count and the daemon was un-upgradable.
    addTransportSession('deck_stuck_codex_brain', { status: 'error' });
    addTransportSession(
      'deck_stuck_qwen_brain',
      { status: 'error' },
      { agentType: 'qwen', providerId: 'qwen' },
    );

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});

    expect(getBlockedMessage(serverLink)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  });

  it("does NOT block when one session is errored and another is idle", async () => {
    // The mixed-state case: an old errored session sticking around does
    // not become a permanent veto on upgrades for the rest of the daemon.
    addTransportSession('deck_errored_brain', { status: 'error' });
    addTransportSession('deck_idle_brain', { status: 'idle' });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});

    expect(getBlockedMessage(serverLink)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  });

  // ── Real in-flight work must STILL block ───────────────────────────────

  it("blocks daemon.upgrade when a transport session is actually 'thinking'", async () => {
    // The contract's positive half: an upgrade restart while the user is
    // mid-turn would lose the response. The gate must still block here.
    addTransportSession('deck_thinking_brain', { status: 'thinking' });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await flushAsync();

    expect(getBlockedMessage(serverLink)).toMatchObject({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'transport_busy',
      activeSessionNames: ['deck_thinking_brain'],
      blockedSessions: [
        {
          name: 'deck_thinking_brain',
          sessionState: 'idle',
          runtimeType: 'transport',
          transport: {
            status: 'thinking',
            sending: false,
            pendingCount: 0,
            blockReason: 'status_thinking',
          },
        },
      ],
    });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it("blocks daemon.upgrade when a transport session is 'streaming'", async () => {
    addTransportSession('deck_streaming_brain', { status: 'streaming' });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await flushAsync();

    expect(getBlockedMessage(serverLink)).toMatchObject({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'transport_busy',
      activeSessionNames: ['deck_streaming_brain'],
    });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it("blocks daemon.upgrade when sending=true even if status is idle (real send dispatching)", async () => {
    // sending=true means the runtime is mid-await on the provider's
    // send() — restarting drops the request. Still blocks.
    addTransportSession('deck_sending_brain', { status: 'idle', sending: true });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await flushAsync();

    expect(getBlockedMessage(serverLink)).toMatchObject({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'transport_busy',
      activeSessionNames: ['deck_sending_brain'],
    });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it("blocks daemon.upgrade when pendingCount > 0 even if status is idle (queued user messages)", async () => {
    // Pending messages would be lost on restart. Still blocks.
    addTransportSession('deck_queued_brain', { status: 'idle', pendingCount: 2 });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await flushAsync();

    expect(getBlockedMessage(serverLink)).toMatchObject({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'transport_busy',
      activeSessionNames: ['deck_queued_brain'],
    });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it('blocks daemon.upgrade while an idle Claude session owns a detached background Bash', async () => {
    addTransportSession(
      'deck_claude_background_bash',
      { status: 'idle', backgroundWorkCount: 1 },
      { agentType: 'claude-code-sdk', providerId: 'claude-code-sdk' },
    );

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await flushAsync();

    expect(getBlockedMessage(serverLink)).toMatchObject({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'transport_busy',
      activeSessionNames: ['deck_claude_background_bash'],
      blockedSessions: [
        {
          name: 'deck_claude_background_bash',
          transport: {
            status: 'idle',
            backgroundWorkCount: 1,
            blockReason: 'background_work',
          },
        },
      ],
    });
    expect(mocks.spawnCalls).toEqual([]);
  });

  // ── Mixed state: real work blocks even when other sessions are stuck ───

  it("still blocks when one session is 'thinking' and another is stuck 'error' (don't lose work)", async () => {
    // Important: a stuck-error session does not exempt a daemon with
    // genuinely active work elsewhere. The gate filters out 'error' but
    // still reports the busy session.
    addTransportSession('deck_busy_brain', { status: 'thinking' });
    addTransportSession('deck_stuck_brain', { status: 'error' });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await flushAsync();

    const blocked = getBlockedMessage(serverLink);
    expect(blocked).toBeDefined();
    expect(blocked?.activeSessionNames).toContain('deck_busy_brain');
    expect(blocked?.activeSessionNames).not.toContain('deck_stuck_brain');
    expect(mocks.spawnCalls).toEqual([]);
  });

  // ── Empty-state baseline: a clean daemon proceeds ──────────────────────

  it("proceeds with no transport sessions and no P2P runs", async () => {
    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});

    expect(getBlockedMessage(serverLink)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  });

  it('proceeds while memory compression is active and queued', async () => {
    mocks.setCompressionState({ active: true, activeCount: 1, queued: 81, idle: false });

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});

    expect(getBlockedMessage(serverLink)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  });

  it("proceeds when a transport session exists but the runtime has been disposed (getTransportRuntime returns undefined)", async () => {
    // Production edge case: a session record exists in the store but its
    // runtime was disposed (e.g. mid-shutdown, mid-restart). The gate
    // must not treat "no runtime" as "active turn" — that would also
    // forever-block upgrades.
    mocks.store.set('deck_no_runtime_brain', {
      name: 'deck_no_runtime_brain',
      projectName: 'deck_no_runtime_brain',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/upgrade-gate-e2e',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'deck_no_runtime_brain',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });
    // No runtime registered for this session name.

    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});

    expect(getBlockedMessage(serverLink)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  });
});

// ── Forced manual upgrade vs. the daemon's own busy gates ───────────────────
//
// The daemon owns the idle decision. An automatic (or ordinary manual) upgrade
// is held back by every busy gate and says which one; only an operator-confirmed
// manual upgrade carrying `force: true` skips them. Auto/replay ignore `force`.

describe('daemon.upgrade: forced manual upgrade skips only the busy gates', () => {
  type Busy = { name: string; reason: string; arrange: () => void | (() => void) };
  const busyStates: Busy[] = [
    {
      name: 'a running transport turn',
      reason: DAEMON_UPGRADE_BLOCK_REASON.TRANSPORT_BUSY,
      arrange: () => addTransportSession('deck_force_brain', { status: 'thinking' }),
    },
    {
      name: 'a queued transport message',
      reason: DAEMON_UPGRADE_BLOCK_REASON.TRANSPORT_BUSY,
      arrange: () => addTransportSession('deck_force_brain', { status: 'idle', pendingCount: 2 }),
    },
    {
      // 158, 2026-10-07: after a restart the durable queue is rehydrated when the runtime is rebuilt, which is AFTER
      // the first upgrade decision. A session with queued messages and no runtime yet is work waiting to resume.
      name: 'queued messages of a session whose runtime is not rebuilt yet',
      reason: DAEMON_UPGRADE_BLOCK_REASON.TRANSPORT_BUSY,
      arrange: () => {
        addTransportSession('deck_force_brain', { status: 'idle' });
        mocks.runtimes.delete('deck_force_brain');
        const spy = vi.spyOn(getTransportQueueStore(), 'listLiveQueueSessions')
          .mockReturnValue([{ sessionName: 'deck_force_brain', pendingCount: 2, oldestQueuedAt: 1 }]);
        return () => spy.mockRestore();
      },
    },
    {
      name: 'a process (tmux) session mid-turn',
      reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
      arrange: () => {
        mocks.store.set('deck_force_cli', {
          name: 'deck_force_cli', projectName: 'deck_force_cli', role: 'brain', agentType: 'claude-code',
          projectDir: '/tmp/upgrade-gate-e2e', state: 'running', runtimeType: 'process',
          restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
        });
      },
    },
    {
      name: 'an active P2P run',
      reason: DAEMON_UPGRADE_BLOCK_REASON.P2P_ACTIVE,
      arrange: () => { mocks.p2pRuns.push({ id: 'run-1', status: 'running' }); },
    },
    {
      name: 'a master compaction in flight',
      reason: DAEMON_UPGRADE_BLOCK_REASON.MASTER_COMPACTION_ACTIVE,
      arrange: () => {
        // An earlier upgrade in this file froze admission; reopen it so the compaction registers.
        resumeAcceptingMasterCompactions();
        let release: () => void = () => {};
        registerMasterCompaction(() => new Promise<void>((resolve) => { release = resolve; }), { sessionName: 'deck_force_brain' } as never);
        return () => release();
      },
    },
  ];

  let cleanups: Array<() => void> = [];
  beforeEach(() => {
    mocks.store.clear();
    mocks.runtimes.clear();
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;
    mocks.p2pRuns.length = 0;
    mocks.setCompressionState({ active: false, activeCount: 0, queued: 0, idle: true });
    cleanups = [];
  });
  afterEach(() => {
    for (const cleanup of cleanups) cleanup();
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;
    vi.clearAllMocks();
  });

  const run = async (command: Record<string, unknown>) => {
    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test', ...command }, serverLink as any);
    await flushAsync();
    return serverLink;
  };
  const arrange = (busy: Busy) => {
    const cleanup = busy.arrange();
    if (cleanup) cleanups.push(cleanup);
  };

  describe.each(busyStates)('with $name', (busy) => {
    it('holds back an automatic upgrade and names the gate', async () => {
      arrange(busy);
      const link = await run({ source: 'auto' });
      expect(getBlockedMessage(link)).toMatchObject({ reason: busy.reason });
      expect(mocks.spawnCalls).toEqual([]);
    });

    it('holds back a source-less (legacy server) upgrade the same way', async () => {
      arrange(busy);
      const link = await run({});
      expect(getBlockedMessage(link)).toMatchObject({ reason: busy.reason });
      expect(mocks.spawnCalls).toEqual([]);
    });

    it('holds back an ordinary manual upgrade that did not ask to force', async () => {
      arrange(busy);
      const link = await run({ source: 'manual' });
      expect(getBlockedMessage(link)).toMatchObject({ reason: busy.reason });
      expect(mocks.spawnCalls).toEqual([]);
    });

    it.each(['auto', 'replay'])('ignores force on a %s upgrade', async (source) => {
      arrange(busy);
      const link = await run({ source, [DAEMON_UPGRADE_FORCE_FIELD]: true });
      expect(getBlockedMessage(link)).toMatchObject({ reason: busy.reason });
      expect(mocks.spawnCalls).toEqual([]);
    });

    it('ignores a force that is not literally true', async () => {
      arrange(busy);
      for (const force of ['true', 1, 'yes']) {
        const link = await run({ source: 'manual', [DAEMON_UPGRADE_FORCE_FIELD]: force });
        expect(getBlockedMessage(link)).toMatchObject({ reason: busy.reason });
      }
      expect(mocks.spawnCalls).toEqual([]);
    });

    it('goes through for a confirmed manual upgrade with force:true, and logs what it interrupts', async () => {
      arrange(busy);
      const link = await run({ source: 'manual', [DAEMON_UPGRADE_FORCE_FIELD]: true });
      await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});
      expect(getBlockedMessage(link)).toBeUndefined();
      expect(mocks.spawnCalls.length).toBeGreaterThan(0);
    });
  });

  it('a forced upgrade is not a way around the daemon\'s own opt-out for automatic upgrades', async () => {
    process.env.IMCODES_DISABLE_AUTO_UPGRADE = '1';
    const auto = await run({ source: 'auto', [DAEMON_UPGRADE_FORCE_FIELD]: true });
    expect(getBlockedMessage(auto)).toMatchObject({ reason: DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED });
    expect(mocks.spawnCalls).toEqual([]);
    // ...while manual is unaffected by the opt-out.
    const manual = await run({ source: 'manual' });
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});
    expect(getBlockedMessage(manual)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  });

  it('answers a disabled automatic upgrade with an explicit non-retryable receipt instead of silence', async () => {
    process.env.IMCODES_DISABLE_AUTO_UPGRADE = '1';
    const link = await run({});
    expect(getBlockedMessage(link)).toEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED,
      disabledBy: 'env',
    });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it('picks up live config.yaml autoUpgrade toggles without restarting, leaves manual upgrades open, and keeps env override', async () => {
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const prevImcodesHome = process.env.IMCODES_HOME;
    const isolatedHome = realFs.mkdtempSync(join(tmpdir(), 'imcodes-upgrade-gate-cfg-'));
    process.env.IMCODES_HOME = isolatedHome;
    resetConfigCache();
    cleanups.push(() => {
      if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevImcodesHome;
      resetConfigCache();
      rmSync(isolatedHome, { recursive: true, force: true });
    });

    setDaemonAutoUpgrade(false);
    const blockedLink = await run({ source: 'auto' });
    expect(getBlockedMessage(blockedLink)).toEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED,
      disabledBy: 'config',
    });
    expect(mocks.spawnCalls).toEqual([]);

    // Manual forced upgrades remain unaffected while config.yaml disables auto-upgrade.
    const manualLink = await run({ source: 'manual', [DAEMON_UPGRADE_FORCE_FIELD]: true });
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000);
    expect(getBlockedMessage(manualLink)).toBeUndefined();
    expect(mocks.spawnCalls).toHaveLength(1);
    mocks.spawnedChildren[0]?.emit('exit', 1, null);
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;

    // IMCODES_DISABLE_AUTO_UPGRADE still overrides config.yaml true -> disabledBy: 'env'.
    setDaemonAutoUpgrade(true);
    process.env.IMCODES_DISABLE_AUTO_UPGRADE = '1';
    const envBlockedLink = await run({ source: 'auto' });
    expect(getBlockedMessage(envBlockedLink)).toEqual({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: DAEMON_UPGRADE_BLOCK_REASON.AUTO_UPGRADE_DISABLED,
      disabledBy: 'env',
    });
    expect(mocks.spawnCalls).toEqual([]);

    // Clearing the env var with config.yaml=true unblocks source:auto live without restarting.
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;
    const resumedLink = await run({ source: 'auto' });
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000);
    expect(getBlockedMessage(resumedLink)).toBeUndefined();
    expect(mocks.spawnCalls).toHaveLength(1);
    mocks.spawnedChildren[0]?.emit('exit', 1, null);
    resumeAcceptingMasterCompactions();
  });

  it('keeps the safety pre-flights for a forced upgrade: it never downgrades', async () => {
    addTransportSession('deck_force_brain', { status: 'thinking' });
    // 0.0.1 is older than the running daemon: refused with or without force.
    const link = await run({ source: 'manual', targetVersion: '0.0.1', [DAEMON_UPGRADE_FORCE_FIELD]: true });
    await flushAsync();
    expect(mocks.spawnCalls).toEqual([]);
    expect(getBlockedMessage(link)).toBeUndefined();
  });
});

// ── Generated upgrade.sh contract (Linux/macOS) ─────────────────────────
//
// Captured production failure from April 2026: the
// server published `imcodes@2026.4.1951-dev.1930` to npm and broadcast
// `daemon.upgrade { targetVersion }` immediately. The daemon's upgrade
// script ran `npm install -g imcodes@<that version>`, npm hit a regional
// CDN edge that hadn't replicated yet, returned a packument missing the
// new version, and exited with ETARGET. The script then logged
// `install FAILED (exit 0)` (wrong — npm exited 1 but `! cmd` mangled
// `$?`) and aborted with no retry. One bad broadcast = a missed upgrade
// for that release until the server broadcasts again.
//
// These tests pin the post-fix contract for the bash branch:
//   1. Real install exit code is captured (no more "(exit 0)" lie).
//   2. Pinned versions use a cheap registry precheck before heavyweight install.
//   3. Retryable npm errors back off without wiping the entire npm cache.
//   4. Generated bash is syntactically valid.
//
// Skipped on Windows because that branch returns early — see the
// `if (process.platform === 'win32')` block in handleDaemonUpgrade.
const skipOnWindows = process.platform === 'win32' ? describe.skip : describe;

skipOnWindows('daemon.upgrade — Linux/macOS upgrade.sh contract', () => {
  beforeEach(() => {
    mocks.store.clear();
    mocks.runtimes.clear();
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;
    mocks.writeCalls.length = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function captureUpgradeAttempt(): Promise<{
    script: string;
    serverLink: { send: ReturnType<typeof vi.fn> };
  }> {
    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({
      type: 'daemon.upgrade',
      targetVersion: '99.99.99-test',
      upgradeId: 'upgrade-attempt-test',
    } as any, serverLink as any);
    await waitForCondition(
      () => mocks.writeCalls.some((c) => c.path.endsWith('upgrade.sh')),
      5000,
    );
    const script = mocks.writeCalls.find((c) => c.path.endsWith('upgrade.sh'));
    if (!script) throw new Error('upgrade.sh was never written');
    return { script: script.data, serverLink };
  }

  async function captureUpgradeScript(): Promise<string> {
    return (await captureUpgradeAttempt()).script;
  }

  it('captures the real install exit code (regression: pre-fix logged "(exit 0)" on every failure)', async () => {
    const sh = await captureUpgradeScript();
    // Pre-fix used `if ! eval "$NPM_RUN install ..." ; then log "[step 2] install FAILED (exit $?)"`,
    // where $? after the `!` inversion is always 0. Post-fix captures
    // INSTALL_RC=$? on its own line so the logged code is real.
    expect(sh).toMatch(/INSTALL_RC=\$\?/);
    expect(sh).not.toMatch(/install FAILED \(exit \$\?\) — keeping current daemon running/);
  });

  it('prechecks pinned target visibility and retries without wiping the whole npm cache', async () => {
    const sh = await captureUpgradeScript();

    expect(sh).toMatch(/MAX_ATTEMPTS=5/);
    expect(sh).toMatch(/RETRY_DELAYS=\(0 15 30 60 120\)/);
    expect(sh).toContain('registry visibility precheck for');
    expect(sh).toMatch(/PKG_SPEC='imcodes@99\.99\.99-test'/);
    expect(sh).toMatch(/view --prefer-online \$\{REGISTRY_ARG\} \$\(printf '%q' "\$PKG_SPEC"\) version/);
    expect(sh).toContain('target never became visible across $MAX_ATTEMPTS attempts');
    expect(sh).toMatch(/grep -qiE 'code ETARGET\|No matching version found'/);
    // Regression: `npm cache clean --force` made the next successful
    // install redownload the whole SDK dependency graph.
    expect(sh).not.toMatch(/eval "\$NPM_RUN cache clean --force"/);
    // The install itself is the staged helper (it runs `npm install -g --ignore-scripts --prefer-online --prefix <stage>`,
    // pinned in posix-atomic-upgrade.test.ts); it is never the in-place `npm install -g` any more.
    expect(sh).toContain('"$ATOMIC_INSTALLER" stage');
    expect(sh).not.toMatch(/eval "\$NPM_RUN install -g/);
  });

  it('retries transient network failures and tails non-retryable npm output', async () => {
    const sh = await captureUpgradeScript();

    expect(sh).toMatch(/ECONNRESET\|ETIMEDOUT\|EAI_AGAIN/);
    expect(sh).toContain('retryable npm failure ($RETRY_REASON) — retrying');
    expect(sh).toMatch(/non-retryable npm failure — not retrying/);
    expect(sh).toMatch(/tail -20 "\$INSTALL_OUT"/);
  });

  it('cleans stale npm staging before install and retries only matching rename collisions', async () => {
    const sh = await captureUpgradeScript();

    const cleanupIdx = sh.indexOf('cleanup_stale_imcodes_staging_dirs "$GLOBAL_ROOT"');
    // The install is now a STAGED one, done by staged-package-install.mjs (its npm flags are pinned in posix-atomic-upgrade.test.ts).
    const installIdx = sh.indexOf('"$ATOMIC_INSTALLER" stage');
    expect(cleanupIdx).toBeGreaterThan(-1);
    expect(installIdx).toBeGreaterThan(-1);
    expect(cleanupIdx).toBeLessThan(installIdx);
    expect(sh).toContain('is_recoverable_layout_output "$INSTALL_OUT" "$GLOBAL_ROOT"');
    expect(sh).toContain('recover_stale_layout_from_output "$INSTALL_OUT" "$GLOBAL_ROOT"');
    expect(sh).toContain('RETRY_REASON="stale-staging-dir"');
    expect(sh).toMatch(/ENOTEMPTY\|EEXIST/);
    expect(sh).toContain('[ "$error_syscall" = "rename" ]');
    expect(sh).toContain('[ "$error_path" = "$global_root/imcodes" ]');
  });

  it('reports a final detached npm install failure to the server with bounded diagnostics', async () => {
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const statusDir = mocks.upgradeGateTmpDir;
    const statusPath = `${statusDir}/upgrade-status.json`;
    realFs.mkdirSync(statusDir, { recursive: true });
    try {
      const { serverLink } = await captureUpgradeAttempt();
      const bashChild = mocks.spawnedChildren.find((entry) => entry.command === '/bin/bash');
      expect(bashChild).toBeDefined();
      realFs.writeFileSync(statusPath, JSON.stringify({
        state: 'blocked',
        reason: DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
        retryReason: 'stale-staging-dir',
        attempts: 5,
        exitCode: 217,
      }));

      bashChild!.emit('exit', 75, null);

      await vi.waitFor(() => expect(mocks.upgradeBlockedReport).toHaveBeenCalledWith(expect.objectContaining({
        type: DAEMON_MSG.UPGRADE_BLOCKED,
        reason: DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
        upgradeId: 'upgrade-attempt-test',
        retryReason: 'stale-staging-dir',
        attempts: 5,
        exitCode: 217,
      }), expect.any(Function)));
      expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
        reason: DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED,
      }));
    } finally {
      realFs.rmSync(statusPath, { force: true });
    }
  });

  it('uses an atomic single-flight lock before touching the global npm install', async () => {
    const sh = await captureUpgradeScript();

    const lockIdx = sh.indexOf('if mkdir "$UPGRADE_LOCK_DIR"');
    const installIdx = sh.indexOf('"$ATOMIC_INSTALLER" stage');
    const restartIdx = sh.indexOf('log "[step 4] running restart command"');

    // The state directory is resolved by the daemon (IMCODES_HOME aware) and handed to the script, never guessed from $HOME.
    expect(sh).toMatch(/^IMCODES_STATE_DIR='[^']+'$/m);
    expect(sh).toContain('UPGRADE_LOCK_DIR="$IMCODES_STATE_DIR/upgrade.lock.d"');
    expect(sh).not.toContain('$HOME/.imcodes');
    expect(sh).toContain('another upgrade is already running');
    // The EXIT trap releases the lock (and writes the result file the CLI waits for).
    expect(sh).toContain('trap finish_upgrade EXIT');
    expect(sh).toMatch(/finish_upgrade\(\) \{[\s\S]*?release_upgrade_lock/);
    expect(sh).toContain('mv "$UPGRADE_LOCK_DIR" "$STALE_LOCK"');
    expect(lockIdx).toBeGreaterThan(-1);
    expect(installIdx).toBeGreaterThan(-1);
    expect(restartIdx).toBeGreaterThan(-1);
    expect(lockIdx).toBeLessThan(installIdx);
    expect(lockIdx).toBeLessThan(restartIdx);
  });

  it('does not leave a raw 24h cleanup sleeper inside the daemon service cgroup on Linux', async () => {
    const sh = await captureUpgradeScript();

    expect(sh).toContain('schedule_self_cleanup()');
    expect(sh).toContain('systemd-run --user --unit="$CLEANUP_UNIT"');
    expect(sh).toContain('skipped background sleeper on Linux to avoid leaking into imcodes.service cgroup');
    expect(sh).not.toMatch(/sleep 86400 && rm -rf/);
    expect(sh.match(/schedule_self_cleanup/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
  });

  it('repairs shell CLI wrappers after a successful install, even when no restart is needed', async () => {
    const sh = await captureUpgradeScript();

    const repairFnIdx = sh.indexOf('repair_cli_wrappers()');
    const noRestartIdx = sh.indexOf('installed $INSTALLED_VER matches current and the live package verifies — repairing CLI wrappers without restart');
    const launchIdx = sh.indexOf('log "[step 3.5] regenerating launch chain"');
    const repairIdx = sh.indexOf('log "[step 3.6] repairing CLI wrappers"', launchIdx);
    const restartIdx = sh.indexOf('log "[step 4] running restart command"');

    expect(sh).toContain('USER_BIN="$HOME/.local/bin"');
    expect(sh).toContain('USER_SHIM="$USER_BIN/imcodes"');
    expect(sh).toContain('GLOBAL_SHIM="/usr/local/bin/imcodes"');
    expect(sh).toContain('printf \'exec "%s" "%s" "$@"\\n\' "$NODE" "$NEW_IMCODES_SCRIPT"');
    expect(sh).toContain('sudo -n true');
    expect(sh).toContain('sudo install -m 755 "$WRAPPER_TMP" "$GLOBAL_SHIM"');
    expect(repairFnIdx).toBeGreaterThan(-1);
    expect(noRestartIdx).toBeGreaterThan(repairFnIdx);
    expect(repairIdx).toBeGreaterThan(launchIdx);
    expect(repairIdx).toBeLessThan(restartIdx);
  });

  it('generated bash is syntactically valid (`bash -n` passes)', async () => {
    const sh = await captureUpgradeScript();
    // Use vi.importActual to bypass the fs mock above (which captures
    // writes into mocks.writeCalls instead of hitting disk) and the
    // child_process mock (which captures spawn calls). bash -n needs
    // the real script on disk and a real spawn to validate it.
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const realCp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = realFs.mkdtempSync(join(tmpdir(), 'imcodes-bashcheck-'));
    const path = join(dir, 'upgrade.sh');
    try {
      realFs.writeFileSync(path, sh);
      const res = realCp.spawnSync('bash', ['-n', path], { encoding: 'utf8' });
      if (res.status !== 0) {
        throw new Error(`bash -n exited ${res.status}\nstderr:\n${res.stderr}`);
      }
      expect(res.status).toBe(0);
    } finally {
      realFs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


// ── A process that has just started is not an idle process ──────────────────
//
// 158, 2026-10-07: the busy gate held an automatic upgrade 9 times in 20 minutes, the daemon was then killed (ABRT),
// systemd restarted it, and the fresh process upgraded 10 s after boot: it had no in-memory activity yet, and its
// durable queue was rehydrated 2 s AFTER the decision. The restart of the service then killed the sessions that
// were resuming. A server-driven (auto) upgrade now waits for the daemon to settle; manual/forced never do.

describe('daemon.upgrade: a freshly started or crash-recovered daemon takes no automatic upgrade', () => {
  const MINUTE = 60_000;
  const begin = (input: { uptimeMs: number; unclean: boolean; phases?: 'all' | 'none' | readonly string[] }) => {
    __beginUpgradeReadinessTrackingForTests({
      startedAt: Date.now() - input.uptimeMs,
      uncleanPreviousExit: input.unclean,
      phasesDone: input.phases === 'none' ? [] : (input.phases === 'all' || !input.phases ? DAEMON_STARTUP_PHASES : input.phases as never[]),
    });
  };
  const run = async (command: Record<string, unknown> = {}) => {
    const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test', ...command }, serverLink as any);
    await flushAsync();
    return serverLink;
  };
  const proceeded = async (link: { send: ReturnType<typeof vi.fn> }) => {
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000).catch(() => {});
    expect(getBlockedMessage(link)).toBeUndefined();
    expect(mocks.spawnCalls.length).toBeGreaterThan(0);
  };

  beforeEach(() => {
    mocks.store.clear();
    mocks.runtimes.clear();
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;
    mocks.p2pRuns.length = 0;
    mocks.setCompressionState({ active: false, activeCount: 0, queued: 0, idle: true });
    __resetUpgradeReadinessForTests();
  });
  afterEach(() => {
    setDaemonRemoteDesktop(null);
    __resetUpgradeReadinessForTests();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('158: crash, restart, and the fresh idle-looking process is asked 10 s after boot -> deferred, nothing spawned', async () => {
    // Every session looks idle (nothing has resumed yet): only the process age says otherwise.
    addTransportSession('deck_jdzs_brain', { status: 'idle' });
    begin({ uptimeMs: 10_000, unclean: true, phases: 'none' });
    const link = await run({ source: 'auto' });
    const blocked = getBlockedMessage(link);
    expect(blocked).toMatchObject({
      reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
      [DAEMON_UPGRADE_DEFERRAL_FIELD]: DAEMON_UPGRADE_DEFERRAL.STARTING_UP,
    });
    expect(blocked?.[DAEMON_UPGRADE_RETRY_AFTER_FIELD]).toBeGreaterThan(0);
    expect(blocked?.[DAEMON_UPGRADE_PENDING_PHASES_FIELD]).toEqual([...DAEMON_STARTUP_PHASES]);
    expect(mocks.spawnCalls).toEqual([]);
  });

  it('a legacy (source-less) server request is held back too: an older server cannot bypass the daemon', async () => {
    begin({ uptimeMs: 10_000, unclean: true, phases: 'none' });
    const link = await run({});
    expect(getBlockedMessage(link)).toMatchObject({ [DAEMON_UPGRADE_DEFERRAL_FIELD]: DAEMON_UPGRADE_DEFERRAL.STARTING_UP });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it('the receipt rides a legacy retryable busy reason, so a server without the deferral fields never counts it as a failure', async () => {
    begin({ uptimeMs: 1_000, unclean: false, phases: 'none' });
    const link = await run({ source: 'auto' });
    expect(getBlockedMessage(link)?.reason).toBe(DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY);
  });

  it('holds for the settle window even on a CLEAN restart, then proceeds', async () => {
    begin({ uptimeMs: DAEMON_UPGRADE_STARTUP_SETTLE_MS - 5_000, unclean: false, phases: 'all' });
    expect(getBlockedMessage(await run({ source: 'auto' }))).toMatchObject({ [DAEMON_UPGRADE_DEFERRAL_FIELD]: DAEMON_UPGRADE_DEFERRAL.STARTING_UP });
    expect(mocks.spawnCalls).toEqual([]);
    // 5 min + a bit, restore done, previous exit clean: the 15 min recovery window does NOT apply.
    begin({ uptimeMs: DAEMON_UPGRADE_STARTUP_SETTLE_MS + 5_000, unclean: false, phases: 'all' });
    await proceeded(await run({ source: 'auto' }));
  });

  it('waits for the startup restore phases past the settle window, and names the unfinished ones', async () => {
    begin({ uptimeMs: 6 * MINUTE, unclean: false, phases: ['sessions_reconciled'] });
    const blocked = getBlockedMessage(await run({ source: 'auto' }));
    expect(blocked).toMatchObject({ [DAEMON_UPGRADE_DEFERRAL_FIELD]: DAEMON_UPGRADE_DEFERRAL.STARTING_UP });
    expect(blocked?.[DAEMON_UPGRADE_PENDING_PHASES_FIELD]).toEqual(DAEMON_STARTUP_PHASES.filter((phase) => phase !== 'sessions_reconciled'));
    expect(mocks.spawnCalls).toEqual([]);
  });

  it('a wedged restore phase stops holding after its timeout: the version is never pinned forever', async () => {
    begin({ uptimeMs: DAEMON_UPGRADE_STARTUP_RESTORE_TIMEOUT_MS + 5_000, unclean: false, phases: 'none' });
    await proceeded(await run({ source: 'auto' }));
  });

  it('after an UNCLEAN exit it holds for the recovery window, then proceeds (a stale marker cannot refuse forever)', async () => {
    begin({ uptimeMs: 10 * MINUTE, unclean: true, phases: 'all' });
    expect(getBlockedMessage(await run({ source: 'auto' }))).toMatchObject({
      reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY,
      [DAEMON_UPGRADE_DEFERRAL_FIELD]: DAEMON_UPGRADE_DEFERRAL.UNCLEAN_SHUTDOWN_RECOVERY,
    });
    expect(mocks.spawnCalls).toEqual([]);
    begin({ uptimeMs: DAEMON_UPGRADE_UNCLEAN_RECOVERY_MS + 5_000, unclean: true, phases: 'all' });
    await proceeded(await run({ source: 'auto' }));
  });

  it('a settled daemon still obeys every busy gate (the new hold is in addition to them)', async () => {
    addTransportSession('deck_jdzs_brain', { status: 'thinking' });
    begin({ uptimeMs: 30 * MINUTE, unclean: false, phases: 'all' });
    expect(getBlockedMessage(await run({ source: 'auto' }))).toMatchObject({ reason: DAEMON_UPGRADE_BLOCK_REASON.TRANSPORT_BUSY });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it('manual and forced upgrades are operator decisions: they never consult the settle window', async () => {
    begin({ uptimeMs: 5_000, unclean: true, phases: 'none' });
    await proceeded(await run({ source: 'manual' }));
    mocks.spawnCalls.length = 0;
    await proceeded(await run({ source: 'manual', [DAEMON_UPGRADE_FORCE_FIELD]: true }));
  });

  it('force on an auto request does not skip the settle window', async () => {
    begin({ uptimeMs: 5_000, unclean: true, phases: 'none' });
    const link = await run({ source: 'auto', [DAEMON_UPGRADE_FORCE_FIELD]: true });
    expect(getBlockedMessage(link)).toMatchObject({ [DAEMON_UPGRADE_DEFERRAL_FIELD]: DAEMON_UPGRADE_DEFERRAL.STARTING_UP });
    expect(mocks.spawnCalls).toEqual([]);
  });

  it('a process that never began tracking (CLI, tools, tests) is not held', async () => {
    await proceeded(await run({ source: 'auto' }));
  });

  it('blocks non-forced upgrades while Remote Desktop has active connections (immune to MAX_UPGRADE_DEFER_MS) and closes mid-download TOCTOU', async () => {
    let rdActive = true;
    setDaemonRemoteDesktop({ hasActiveConnections: () => rdActive } as never);

    // 1) Initial busy gate blocks auto and unforced manual (even after long deferral — never overridden by MAX_UPGRADE_DEFER_MS).
    const autoLink = await run({ source: 'auto' });
    expect(getBlockedMessage(autoLink)).toMatchObject({ reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY });
    expect(mocks.spawnCalls).toEqual([]);

    const manualUnforced = await run({ source: 'manual' });
    expect(getBlockedMessage(manualUnforced)).toMatchObject({ reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY });
    expect(mocks.spawnCalls).toEqual([]);

    // 2) TOCTOU: RD is idle at initial gate, then becomes active during async registry/R2 download -> blocks right before spawn WITHOUT calling quiesceDirectFileTransferNative!
    const quiesceSpy = vi.spyOn(directFileTransfer, 'quiesceDirectFileTransferNative');
    quiesceSpy.mockClear();
    rdActive = false;
    vi.stubGlobal('fetch', vi.fn(async () => {
      rdActive = true; // RD connects mid-download!
      return new Response(JSON.stringify({ version: '99.99.99-test' }), { status: 200 });
    }));
    const toctouLink = await run({ source: 'auto', targetVersion: 'latest' });
    await waitForCondition(() => Boolean(getBlockedMessage(toctouLink)), 5000).catch(() => {});
    expect(getBlockedMessage(toctouLink)).toMatchObject({ reason: DAEMON_UPGRADE_BLOCK_REASON.SESSION_BUSY });
    expect(mocks.spawnCalls).toEqual([]);
    expect(quiesceSpy).not.toHaveBeenCalled();

    // 2b) Once RD becomes idle, repeated upgrade completes download -> quiesceDirectFileTransferNative ONCE -> spawns ONCE!
    rdActive = false;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ version: '99.99.99-test' }), { status: 200 })));
    const idleRetryLink = await run({ source: 'auto', targetVersion: 'latest' });
    await proceeded(idleRetryLink);
    expect(quiesceSpy).toHaveBeenCalledTimes(1);

    // 3) Explicit manual force:true still honors operator confirmation even when RD is active.
    const forcedLink = await run({ source: 'manual', [DAEMON_UPGRADE_FORCE_FIELD]: true });
    await proceeded(forcedLink);
  });

  it('releases RD commit fence on POSIX child exit (75 & 0) and error while isolating newer overlapping fences', async () => {
    const rdSent: Array<Record<string, unknown>> = [];
    const rd = new DaemonRemoteDesktop({
      platform: 'win32',
      arch: 'x64',
      root: '/tmp/nonexistent-rd-fence-posix',
      trustedSignerSha256: 'a'.repeat(64),
      send: (msg) => { rdSent.push(msg); },
      resolveArtifact: () => null,
      createHost: () => ({
        handle: async () => true,
        close: () => {},
        hasTrackedSessions: () => false,
        activeConnections: () => [],
      }),
    });
    setDaemonRemoteDesktop(rd);

    // 1) Exit 75 (install failure): fenced while running, does NOT release overlapping newer fence, restores PREPARE once all released.
    await proceeded(await run({ source: 'auto', targetVersion: '99.99.99-test' }));
    rdSent.length = 0;
    await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'req-1', sessionId: 'sess-1', capability: 'cap-1' });
    expect(rdSent.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.TERMINAL, reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE });

    const overlappingRelease = rd.tryAcquireUpgradeCommitFence();
    expect(overlappingRelease).not.toBeNull();
    mocks.spawnedChildren[0]!.emit('exit', 75, null);
    await flushAsync();
    expect(mocks.upgradeBlockedReport).toHaveBeenCalledTimes(1);
    rdSent.length = 0;
    await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'req-2', sessionId: 'sess-2', capability: 'cap-2' });
    expect(rdSent.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.TERMINAL, reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE });

    overlappingRelease!();
    rdSent.length = 0;
    await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'req-3', sessionId: 'sess-3', capability: 'cap-3' });
    expect(rdSent.some((m) => m.reason === REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE)).toBe(false);

    // 2) Exit 0 (no-op / downgrade refused without restart): releases fence cleanly.
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;
    await proceeded(await run({ source: 'auto', targetVersion: '99.99.99-test' }));
    mocks.spawnedChildren[0]!.emit('exit', 0, null);
    rdSent.length = 0;
    await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'req-4', sessionId: 'sess-4', capability: 'cap-4' });
    expect(rdSent.some((m) => m.reason === REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE)).toBe(false);

    // 3) Async spawn error event: releases fence cleanly.
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;
    await proceeded(await run({ source: 'auto', targetVersion: '99.99.99-test' }));
    mocks.spawnedChildren[0]!.emit('error', new Error('spawn_enoent'));
    rdSent.length = 0;
    await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'req-5', sessionId: 'sess-5', capability: 'cap-5' });
    expect(rdSent.some((m) => m.reason === REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE)).toBe(false);
  });

  it('tracks bundled handoff_uncertain and Windows upgrade-result.json termination accurately before releasing RD commit fence', async () => {
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const fsMod = await import('node:fs');
    const realDir = realFs.mkdtempSync(join(tmpdir(), 'imcodes-gate-result-'));
    const rdSent: Array<Record<string, unknown>> = [];
    const rd = new DaemonRemoteDesktop({
      platform: 'win32',
      arch: 'x64',
      root: '/tmp/nonexistent-rd-fence-bundled',
      trustedSignerSha256: 'a'.repeat(64),
      send: (msg) => { rdSent.push(msg); },
      resolveArtifact: () => null,
      createHost: () => ({
        handle: async () => true,
        close: () => {},
        hasTrackedSessions: () => false,
        activeConnections: () => [],
      }),
    });
    setDaemonRemoteDesktop(rd);

    const origPlatform = process.platform;
    try {
      // 1) Bundled handoff_uncertain stays fenced until switch-result.json confirms terminal rolled_back/failed.
      vi.spyOn(daemonRuntimeUpgrade, 'inspectDaemonRuntimeMode').mockReturnValue({
        mode: 'bundled',
        activeRoot: join(realDir, 'rt'),
        entryScriptPath: join(realDir, 'rt', 'current', 'package', 'dist', 'src', 'index.js'),
        target: 'linux-x64',
      } as never);
      vi.spyOn(daemonRuntimeUpgrade, 'upgradeBundledDaemonRuntime').mockImplementation(async (opts) => {
        await opts.beforeDetachedHandoff?.();
        return {
          status: 'handoff_uncertain',
          handoffState: 'uncertain',
          targetVersion: '99.99.99-test',
          runtimeRoot: join(realDir, 'rt'),
          releaseDir: join(realDir, 'rt', 'releases', '99.99.99-test'),
          currentLink: join(realDir, 'rt', 'current'),
          writableRootKind: 'state_home',
          detachedScriptDir: realDir,
          detachedIsolationMode: 'systemd_run',
          runnerId: 'runner-1',
          dispatchStage: 'systemd_run',
          message: 'uncertain',
        };
      });

      const bundledLink = await run({ source: 'auto', targetVersion: '99.99.99-test' });
      await waitForCondition(() => bundledLink.send.mock.calls.some((c) => c[0]?.type === DAEMON_MSG.UPGRADING), 5000);
      expect(bundledLink.send.mock.calls.map((c) => c[0])).toContainEqual(expect.objectContaining({ type: DAEMON_MSG.UPGRADING }));

      // Still fenced before switch-result.json exists.
      rdSent.length = 0;
      await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'b-1', sessionId: 'sb-1', capability: 'cap-b' });
      expect(rdSent.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.TERMINAL, reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE });

      // Write rolled_back receipt -> watcher unlocks RD fence.
      realFs.writeFileSync(join(realDir, 'switch-result.json'), JSON.stringify({ status: 'rolled_back' }));
      await waitForCondition(() => (rd as unknown as { upgradeCommitFenceDepth: number }).upgradeCommitFenceDepth === 0, 3000, 25);

      // Verify PREPARE now passes past the fence.
      rdSent.length = 0;
      await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'b-2', sessionId: 'sb-2', capability: 'cap-b' });
      expect(rdSent.some((m) => m.reason === REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE)).toBe(false);

      // 2) Windows legacy upgrade-result.json ('refused' / 'failed') releases fence after launchWindowsUpgrade.
      vi.restoreAllMocks();
      stubLegacyNpmCliEligible();
      setDaemonRemoteDesktop(rd);
      const winDir = join(realDir, 'win');
      realFs.mkdirSync(winDir, { recursive: true });
      vi.mocked(fsMod.mkdtempSync).mockReturnValueOnce(winDir);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

      const winLink = await run({ source: 'auto', targetVersion: '99.99.99-test' });
      await waitForCondition(() => winLink.send.mock.calls.some((c) => c[0]?.type === DAEMON_MSG.UPGRADING), 5000);
      expect(winLink.send.mock.calls.map((c) => c[0])).toContainEqual(expect.objectContaining({ type: DAEMON_MSG.UPGRADING }));

      // Fenced while runner hasn't written upgrade-result.json yet.
      rdSent.length = 0;
      await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'w-1', sessionId: 'sw-1', capability: 'cap-w' });
      expect(rdSent.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.TERMINAL, reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE });

      // Simulate Windows runner completion without restart (refused downgrade / failed).
      realFs.writeFileSync(join(winDir, 'upgrade-result.json'), JSON.stringify({ status: 'refused' }));
      await waitForCondition(() => (rd as unknown as { upgradeCommitFenceDepth: number }).upgradeCommitFenceDepth === 0, 3000, 25);
      rdSent.length = 0;
      await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'w-2', sessionId: 'sw-2', capability: 'cap-w' });
      expect(rdSent.some((m) => m.reason === REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE)).toBe(false);

      // Also verify Windows wscript async error releases its fence immediately.
      const winErrDir = join(realDir, 'win-err');
      realFs.mkdirSync(winErrDir, { recursive: true });
      vi.mocked(fsMod.mkdtempSync).mockReturnValueOnce(winErrDir);
      mocks.spawnedChildren.length = 0;
      await run({ source: 'auto', targetVersion: '99.99.99-test' });
      await waitForCondition(() => mocks.spawnedChildren.length > 0, 5000);
      mocks.spawnedChildren[0]!.emit('error', new Error('wscript_missing'));
      expect((rd as unknown as { upgradeCommitFenceDepth: number }).upgradeCommitFenceDepth).toBe(0);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      vi.restoreAllMocks();
      setDaemonRemoteDesktop(null);
      realFs.rmSync(realDir, { recursive: true, force: true });
    }
  });

  it('keeps Windows RD commit fence locked while still running past 15m, unlocks on late (>15m) terminal receipt, and unlocks when VBS launcher fails with exit 1', async () => {
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const fsMod = await import('node:fs');
    const realDir = realFs.mkdtempSync(join(tmpdir(), 'imcodes-gate-win-slow-'));
    const rdSent: Array<Record<string, unknown>> = [];
    const rd = new DaemonRemoteDesktop({
      platform: 'win32',
      arch: 'x64',
      root: '/tmp/nonexistent-rd-fence-win-slow',
      trustedSignerSha256: 'a'.repeat(64),
      send: (msg) => { rdSent.push(msg); },
      resolveArtifact: () => null,
      createHost: () => ({
        handle: async () => true,
        close: () => {},
        hasTrackedSessions: () => false,
        activeConnections: () => [],
      }),
    });
    setDaemonRemoteDesktop(rd);

    const origPlatform = process.platform;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const waitReal = async (check: () => boolean, maxAttempts = 250) => {
      for (let i = 0; i < maxAttempts; i++) {
        if (check()) return;
        await new Promise<void>((resolve) => {
          const id = setInterval(() => { clearInterval(id); resolve(); }, 20);
        });
      }
    };
    try {
      vi.setSystemTime(1_700_000_000_000);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const winSlowDir = join(realDir, 'slow-win');
      realFs.mkdirSync(winSlowDir, { recursive: true });
      vi.mocked(fsMod.mkdtempSync).mockReturnValueOnce(winSlowDir);

      const serverLink = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
      handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test', source: 'auto' }, serverLink as any);
      await waitReal(() => serverLink.send.mock.calls.some((c) => c[0]?.type === DAEMON_MSG.UPGRADING));
      expect(serverLink.send.mock.calls.map((c) => c[0])).toContainEqual(expect.objectContaining({ type: DAEMON_MSG.UPGRADING }));

      // 1) Still running at 16 minutes (> 15m memory freeze watchdog) without result file -> stays fenced!
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect((rd as unknown as { upgradeCommitFenceDepth: number }).upgradeCommitFenceDepth).toBe(1);
      rdSent.length = 0;
      await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'wslow-1', sessionId: 'sslow-1', capability: 'cap-s' });
      expect(rdSent.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.TERMINAL, reason: REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE });

      // 2) Late terminal failure (>15m, e.g. dual tgz + npm fallback finished at 16m30s) -> unlocks RD fence!
      realFs.writeFileSync(join(winSlowDir, 'upgrade-result.json'), JSON.stringify({ status: 'failed' }));
      await vi.advanceTimersByTimeAsync(35_000);
      expect((rd as unknown as { upgradeCommitFenceDepth: number }).upgradeCommitFenceDepth).toBe(0);
      rdSent.length = 0;
      await rd.handle({ type: REMOTE_DESKTOP_MSG.PREPARE, requestId: 'wslow-2', sessionId: 'sslow-2', capability: 'cap-s' });
      expect(rdSent.some((m) => m.reason === REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE)).toBe(false);

      // 3) VBS launched wscript successfully, WshShell.Run failed and VBS exited 1 -> unlocks immediately!
      const winVbsFailDir = join(realDir, 'vbs-fail');
      realFs.mkdirSync(winVbsFailDir, { recursive: true });
      vi.mocked(fsMod.mkdtempSync).mockReturnValueOnce(winVbsFailDir);
      mocks.spawnedChildren.length = 0;
      const serverLink2 = { send: vi.fn() } as { send: ReturnType<typeof vi.fn> };
      handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test', source: 'auto' }, serverLink2 as any);
      await waitReal(() => mocks.spawnedChildren.length > 0 && serverLink2.send.mock.calls.some((c) => c[0]?.type === DAEMON_MSG.UPGRADING));
      expect((rd as unknown as { upgradeCommitFenceDepth: number }).upgradeCommitFenceDepth).toBe(1);
      mocks.spawnedChildren[0]!.emit('exit', 1, null);
      expect((rd as unknown as { upgradeCommitFenceDepth: number }).upgradeCommitFenceDepth).toBe(0);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      vi.restoreAllMocks();
      setDaemonRemoteDesktop(null);
      realFs.rmSync(realDir, { recursive: true, force: true });
    }
  });
});

describe('daemon.upgrade legacy_cli routing & migration guards (entry point)', () => {
  beforeEach(() => {
    mocks.store.clear();
    mocks.runtimes.clear();
    mocks.spawnCalls.length = 0;
    mocks.spawnedChildren.length = 0;
    mocks.upgradeBlockedReport.mockClear();
    mocks.setCompressionState({ active: false, activeCount: 0, queued: 0, idle: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('migrates legacy_cli + legacy_npm_cli_missing via upgradeBundledDaemonRuntime(allowLegacyMigrationToUserRuntime: true) and degrades cleanly on not_published', async () => {
    vi.spyOn(daemonRuntimeUpgrade, 'inspectDaemonRuntimeMode').mockReturnValue({
      mode: 'legacy_cli',
      reason: 'not_running_inside_daemon_runtime',
    });
    vi.spyOn(daemonRuntimeUpgrade, 'resolveLegacyNpmCliFallback').mockReturnValue({
      eligible: false,
      reason: 'legacy_npm_cli_missing',
      message: 'No installed legacy npm global imcodes package found',
    });
    const upgradeSpy = vi.spyOn(daemonRuntimeUpgrade, 'upgradeBundledDaemonRuntime').mockResolvedValueOnce({
      status: 'fallback_legacy_cli',
      reason: 'daemon_runtime_not_published',
    });

    const serverLink = { send: vi.fn() };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => Boolean(getBlockedMessage(serverLink)));

    expect(upgradeSpy).toHaveBeenCalledTimes(1);
    expect(upgradeSpy.mock.calls[0]?.[0]).toMatchObject({
      allowLegacyMigrationToUserRuntime: true,
      allowLegacyCliFallback: true,
      detachedHandoff: true,
    });
    expect(getBlockedMessage(serverLink)).toMatchObject({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason: 'legacy_npm_cli_missing',
    });
    expect(mocks.spawnCalls).toHaveLength(0);
  });

  it('keeps eligible global npm install on the legacy npm CLI path without invoking migration', async () => {
    vi.spyOn(daemonRuntimeUpgrade, 'inspectDaemonRuntimeMode').mockReturnValue({
      mode: 'legacy_cli',
      reason: 'not_running_inside_daemon_runtime',
    });
    const fallbackSpy = vi.spyOn(daemonRuntimeUpgrade, 'resolveLegacyNpmCliFallback').mockReturnValue({
      eligible: true,
      pkgDir: '/custom-prefix/lib/node_modules/imcodes',
      prefixDir: '/custom-prefix',
      nodeBin: '/isolated/node',
      cliEntry: '/custom-prefix/lib/node_modules/imcodes/dist/src/cli.js',
    });
    const upgradeSpy = vi.spyOn(daemonRuntimeUpgrade, 'upgradeBundledDaemonRuntime');

    const serverLink = { send: vi.fn() };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => mocks.spawnCalls.length > 0, 5000);

    expect(fallbackSpy).toHaveBeenCalledWith(expect.objectContaining({
      entryScriptPath: process.argv[1],
    }));
    expect(upgradeSpy).not.toHaveBeenCalled();
    expect(getBlockedMessage(serverLink)).toBeUndefined();
  });

  it.each([
    { reason: 'legacy_npm_cli_read_only' as const, message: 'read-only prefix' },
    { reason: 'legacy_npm_cli_is_git_checkout' as const, message: 'git checkout' },
  ])('blocks $reason without migrating or spawning npm upgrade', async ({ reason, message }) => {
    vi.spyOn(daemonRuntimeUpgrade, 'inspectDaemonRuntimeMode').mockReturnValue({
      mode: 'legacy_cli',
      reason: 'not_running_inside_daemon_runtime',
    });
    vi.spyOn(daemonRuntimeUpgrade, 'resolveLegacyNpmCliFallback').mockReturnValue({
      eligible: false,
      reason,
      message,
      ...(reason === 'legacy_npm_cli_read_only' ? { prefixDir: '/ro/prefix' } : {}),
    });
    const upgradeSpy = vi.spyOn(daemonRuntimeUpgrade, 'upgradeBundledDaemonRuntime');

    const serverLink = { send: vi.fn() };
    handleWebCommand({ type: 'daemon.upgrade', targetVersion: '99.99.99-test' }, serverLink as any);
    await waitForCondition(() => Boolean(getBlockedMessage(serverLink)));

    expect(upgradeSpy).not.toHaveBeenCalled();
    expect(mocks.spawnCalls).toHaveLength(0);
    expect(getBlockedMessage(serverLink)).toMatchObject({
      type: DAEMON_MSG.UPGRADE_BLOCKED,
      reason,
    });
  });
});
