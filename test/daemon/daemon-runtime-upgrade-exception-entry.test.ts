import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_UPGRADE_BLOCK_REASON } from '../../shared/daemon-upgrade.js';

const mocks = vi.hoisted(() => {
  const store = new Map<string, Record<string, unknown>>();
  const resumeCompression = vi.fn();
  const stopCompression = vi.fn();
  const resumeCompactions = vi.fn();
  const stopCompactions = vi.fn();
  const closeLiveCtx = vi.fn();
  const reopenLiveCtx = vi.fn();
  const fenceRelease = vi.fn();
  const tryAcquireFence = vi.fn(() => fenceRelease);
  const outboxDir = { path: '' };
  return {
    store,
    resumeCompression,
    stopCompression,
    resumeCompactions,
    stopCompactions,
    closeLiveCtx,
    reopenLiveCtx,
    fenceRelease,
    tryAcquireFence,
    outboxDir,
  };
});

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => [...mocks.store.values()]),
  getSession: vi.fn((name: string) => mocks.store.get(name) ?? null),
  upsertSession: vi.fn((record: Record<string, unknown>) => {
    if (typeof record.name === 'string') mocks.store.set(record.name, record);
  }),
  removeSession: vi.fn((name: string) => { mocks.store.delete(name); }),
  updateSessionState: vi.fn(),
}));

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
  reserveSessionFile: vi.fn(),
  reassignSessionFile: vi.fn(),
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
    getCompressionQueueState: vi.fn(() => ({ active: false, activeCount: 0, queued: 0, idle: true })),
    stopAcceptingCompression: mocks.stopCompression,
    resumeAcceptingCompression: mocks.resumeCompression,
  };
});

vi.mock('../../src/daemon/master-compaction-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/master-compaction-registry.js')>();
  return {
    ...actual,
    getInflightMasterCompactionCount: vi.fn(() => 0),
    stopAcceptingMasterCompactions: mocks.stopCompactions,
    resumeAcceptingMasterCompactions: mocks.resumeCompactions,
  };
});

vi.mock('../../src/context/live-context-ingestion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/context/live-context-ingestion.js')>();
  return {
    ...actual,
    closeLiveContextMaterializationAdmission: mocks.closeLiveCtx,
    reopenLiveContextMaterializationAdmission: mocks.reopenLiveCtx,
  };
});

vi.mock('../../src/daemon/p2p-orchestrator.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/p2p-orchestrator.js')>();
  return { ...actual, listP2pRuns: vi.fn(() => []) };
});

vi.mock('../../src/daemon/remote-desktop-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/remote-desktop-registry.js')>();
  return {
    ...actual,
    hasActiveDaemonRemoteDesktopConnections: vi.fn(() => false),
    tryAcquireDaemonRemoteDesktopUpgradeCommitFence: mocks.tryAcquireFence,
  };
});

vi.mock('../../src/daemon/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/direct-file-transfer.js')>();
  return {
    ...actual,
    quiesceDirectFileTransferNative: vi.fn(async () => ({ ok: true })),
  };
});

import { handleWebCommand } from '../../src/daemon/command-handler.js';
import * as daemonRuntimeUpgrade from '../../src/daemon/daemon-runtime-upgrade.js';
import {
  __resetDefaultUpgradeBlockedOutboxForTests,
  parseUpgradeInstallFailedMessage,
  type UpgradeInstallFailedMessage,
} from '../../src/daemon/upgrade-blocked-outbox.js';
import { __resetUpgradeReadinessForTests } from '../../src/daemon/upgrade-readiness.js';
import { DAEMON_VERSION } from '../../src/util/version.js';

const tempDirs: string[] = [];
const prevImcodesHome = process.env.IMCODES_HOME;

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function makeFakeServerLink(sent: UpgradeInstallFailedMessage[]) {
  return {
    send: vi.fn((msg: unknown) => {
      sent.push(msg as UpgradeInstallFailedMessage);
    }),
    trySend: vi.fn((msg: unknown) => {
      sent.push(msg as UpgradeInstallFailedMessage);
      return true;
    }),
  };
}

describe('handleWebCommand daemon.upgrade exception causal paths', () => {
  let unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections = [];
    process.on('unhandledRejection', onUnhandled);
    mocks.store.clear();
    mocks.resumeCompression.mockClear();
    mocks.stopCompression.mockClear();
    mocks.resumeCompactions.mockClear();
    mocks.stopCompactions.mockClear();
    mocks.closeLiveCtx.mockClear();
    mocks.reopenLiveCtx.mockClear();
    mocks.fenceRelease.mockClear();
    mocks.tryAcquireFence.mockClear();
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-upg-exc-entry-'));
    tempDirs.push(dir);
    mocks.outboxDir.path = dir;
    process.env.IMCODES_HOME = dir;
    __resetDefaultUpgradeBlockedOutboxForTests();
    __resetUpgradeReadinessForTests();
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
    __resetDefaultUpgradeBlockedOutboxForTests();
    __resetUpgradeReadinessForTests();
    if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
    else process.env.IMCODES_HOME = prevImcodesHome;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('catches bundled upgrade exception after beforeDetachedHandoff, emits install_failed once, persists outbox, releases fence & freeze, and allows retry', async () => {
    const sent: UpgradeInstallFailedMessage[] = [];
    const serverLink = makeFakeServerLink(sent);
    vi.spyOn(daemonRuntimeUpgrade, 'inspectDaemonRuntimeMode').mockReturnValue({
      mode: 'bundled',
      reason: 'bundled_exec_path',
      activeRoot: join(mocks.outboxDir.path, 'rt'),
      activeLayout: join(mocks.outboxDir.path, 'rt', 'current'),
    });

    let calls = 0;
    vi.spyOn(daemonRuntimeUpgrade, 'upgradeBundledDaemonRuntime').mockImplementation(async (opts) => {
      calls += 1;
      const commit = await opts.beforeDetachedHandoff?.();
      expect(commit).toEqual({ ok: true });
      throw new Error(`powershell_zipfile_extract_failed (exit 1): PathTooLong-${calls}`);
    });

    for (const attempt of [1, 2]) {
      handleWebCommand(
        {
          type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
          targetVersion: '2026.99.99999',
          upgradeId: `upg-bundled-${attempt}`,
        } as never,
        serverLink as never,
      );
      await waitFor(() => sent.length === attempt);
      await new Promise((r) => setTimeout(r, 30));

      const msg = sent[attempt - 1]!;
      expect(msg.type).toBe(DAEMON_MSG.UPGRADE_BLOCKED);
      expect(msg.reason).toBe(DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED);
      expect(msg.upgradeId).toBe(`upg-bundled-${attempt}`);
      expect(msg.fromVersion).toBe(DAEMON_VERSION);
      expect(msg.targetVersion).toBe('2026.99.99999');
      expect(msg.detail).toContain(`PathTooLong-${attempt}`);
      expect(msg.log).toBe(msg.detail);
      expect(mocks.tryAcquireFence).toHaveBeenCalledTimes(attempt);
      expect(mocks.fenceRelease).toHaveBeenCalledTimes(attempt);
      expect(mocks.resumeCompression).toHaveBeenCalledTimes(attempt);
      expect(mocks.resumeCompactions).toHaveBeenCalledTimes(attempt);
      expect(mocks.reopenLiveCtx).toHaveBeenCalledTimes(attempt);

      const persisted = parseUpgradeInstallFailedMessage(
        readFileSync(join(mocks.outboxDir.path, 'pending-upgrade-blocked.json'), 'utf8'),
      );
      expect(persisted?.failureId).toBe(msg.failureId);
      expect(persisted?.detail).toBe(msg.detail);
    }

    expect(calls).toBe(2);
    expect(sent[0]!.failureId).not.toBe(sent[1]!.failureId);
    expect(unhandledRejections).toEqual([]);
  });

  it('catches legacy-to-user runtime migration exception, emits install_failed once, and releases memory freeze', async () => {
    const sent: UpgradeInstallFailedMessage[] = [];
    const serverLink = makeFakeServerLink(sent);
    vi.spyOn(daemonRuntimeUpgrade, 'inspectDaemonRuntimeMode').mockReturnValue({
      mode: 'legacy_cli',
      reason: 'not_running_inside_daemon_runtime',
    });
    vi.spyOn(daemonRuntimeUpgrade, 'resolveLegacyNpmCliFallback').mockReturnValue({
      eligible: false,
      reason: 'legacy_npm_cli_missing',
      message: 'npm missing',
    } as never);
    vi.spyOn(daemonRuntimeUpgrade, 'canMigrateLegacyCliToUserRuntime').mockReturnValue(true);
    const upgSpy = vi.spyOn(daemonRuntimeUpgrade, 'upgradeBundledDaemonRuntime').mockRejectedValue(
      new Error('migration_extract_failed: Access denied'),
    );

    handleWebCommand(
      {
        type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
        targetVersion: '2026.99.99999',
        upgradeId: 'upg-migration-1',
      } as never,
      serverLink as never,
    );
    await waitFor(() => sent.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    expect(upgSpy).toHaveBeenCalledTimes(1);
    expect(upgSpy.mock.calls[0]![0]).toMatchObject({ allowLegacyMigrationToUserRuntime: true });
    expect(sent[0]!.type).toBe(DAEMON_MSG.UPGRADE_BLOCKED);
    expect(sent[0]!.reason).toBe(DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED);
    expect(sent[0]!.upgradeId).toBe('upg-migration-1');
    expect(sent[0]!.detail).toContain('migration_extract_failed: Access denied');
    expect(mocks.resumeCompression).toHaveBeenCalledTimes(1);
    expect(mocks.resumeCompactions).toHaveBeenCalledTimes(1);
    expect(mocks.reopenLiveCtx).toHaveBeenCalledTimes(1);
    expect(unhandledRejections).toEqual([]);
  });

  it('catches outer handleDaemonUpgrade exception at dispatch site without unhandledRejection', async () => {
    const sent: UpgradeInstallFailedMessage[] = [];
    const serverLink = makeFakeServerLink(sent);
    vi.spyOn(daemonRuntimeUpgrade, 'inspectDaemonRuntimeMode').mockImplementation(() => {
      throw new Error('inspect_mode_exploded');
    });

    handleWebCommand(
      {
        type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
        targetVersion: '2026.99.99999',
        upgradeId: 'upg-dispatch-1',
      } as never,
      serverLink as never,
    );
    await waitFor(() => sent.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    expect(sent).toHaveLength(1);
    expect(sent[0]!.type).toBe(DAEMON_MSG.UPGRADE_BLOCKED);
    expect(sent[0]!.reason).toBe(DAEMON_UPGRADE_BLOCK_REASON.INSTALL_FAILED);
    expect(sent[0]!.upgradeId).toBe('upg-dispatch-1');
    expect(sent[0]!.fromVersion).toBe(DAEMON_VERSION);
    expect(sent[0]!.targetVersion).toBe('2026.99.99999');
    expect(sent[0]!.detail).toBe('inspect_mode_exploded');
    expect(unhandledRejections).toEqual([]);
  });
});
