import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTransportConfigWithSupervision,
  parseSessionSupervisionSnapshot,
  SUPERVISION_MODE,
} from '../../shared/supervision-config.js';
import { configFromExecutionPoolEntry } from '../../shared/execution-pool-mcp.js';

const launchTransportSessionMock = vi.fn(async () => undefined);
const startProjectMock = vi.fn(async () => undefined);
const applySnapshotUpdateMock = vi.fn();

vi.mock('../../src/store/session-store.js', () => ({
  getSession: vi.fn(() => null),
  setSession: vi.fn(),
  upsertSession: vi.fn(),
  removeSession: vi.fn(),
  getAllSessions: vi.fn(() => []),
  listSessions: vi.fn(() => []),
  saveSessions: vi.fn(),
  storeSessions: vi.fn(() => []),
}));

vi.mock('../../src/agent/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/session-manager.js')>();
  return {
    ...actual,
    launchTransportSession: (...args: unknown[]) => launchTransportSessionMock(...args),
    startProject: (...args: unknown[]) => startProjectMock(...args),
  };
});

vi.mock('../../src/daemon/supervision-automation.js', () => ({
  supervisionAutomation: {
    applySnapshotUpdate: (...args: unknown[]) => applySnapshotUpdateMock(...args),
    cancelForUserStop: vi.fn(),
    warnExecutionPoolUnconfigured: vi.fn(),
    queueTaskIntent: vi.fn(),
    registerTaskIntent: vi.fn(),
  },
}));

describe('handleStart initial supervision transportConfig persistence', () => {
  let handleWebCommand: (msg: unknown, serverLink: never) => void;

  beforeAll(async () => {
    ({ handleWebCommand } = await import('../../src/daemon/command-handler.js'));
  }, 30_000);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeServerLink() {
    return {
      send: vi.fn(),
      sendBinary: vi.fn(),
      isConnected: vi.fn(() => true),
      supportsIncognitoSessions: vi.fn(() => true),
      close: vi.fn(),
    };
  }

  it('forwards validated supervised_audit transportConfig to launchTransportSession and applies snapshot immediately', async () => {
    const snap = parseSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      backend: 'claude-code-sdk',
      model: 'sonnet',
      timeoutMs: 30_000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [configFromExecutionPoolEntry({ provider: 'claude-code-sdk', model: 'sonnet', role: 'both', enabled: true })],
        },
        economyTaskPool: { configs: [] },
      },
    })!;
    const transportConfig = buildTransportConfigWithSupervision(null, snap)!;
    const link = makeServerLink();

    handleWebCommand({
      type: 'session.start',
      project: 'nondevdemo',
      dir: '/tmp/nondevdemo',
      agentType: 'claude-code-sdk',
      transportConfig,
    }, link as never);

    await vi.waitFor(() => {
      expect(launchTransportSessionMock).toHaveBeenCalledTimes(1);
    });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'deck_nondevdemo_brain',
        transportConfig: expect.objectContaining({
          supervision: expect.objectContaining({
            mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
            backend: 'claude-code-sdk',
            model: 'sonnet',
          }),
        }),
      }),
    );
    expect(applySnapshotUpdateMock).toHaveBeenCalledWith(
      'deck_nondevdemo_brain',
      expect.objectContaining({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      }),
    );
  });

  it('rejects session.start with unconfigured supervised_audit pool before launching session', async () => {
    const link = makeServerLink();

    handleWebCommand({
      type: 'session.start',
      project: 'badpooldemo',
      dir: '/tmp/badpooldemo',
      agentType: 'claude-code-sdk',
      transportConfig: {
        supervision: {
          mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
          backend: 'claude-code-sdk',
          model: 'sonnet',
          timeoutMs: 30_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 2,
          maxAutoContinueStreak: 3,
          maxAutoContinueTotal: 10,
          maxAuditLoops: 3,
          taskRunPromptVersion: 'task_run_v1',
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: { configs: [] },
            economyTaskPool: { configs: [] },
          },
        },
      },
    }, link as never);

    await vi.waitFor(() => {
      expect(link.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'session.error',
          project: 'badpooldemo',
        }),
      );
    });
    expect(launchTransportSessionMock).not.toHaveBeenCalled();
  });
});
