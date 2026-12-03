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

  it('aligns pairEngine resolution with IMCODES_SUPERVISION_ENGINE=legacy deployment override', async () => {
    const { SUPERVISION_AUTO_RESOLVE_ERROR, SUPERVISION_AUTO_RESOLVE_MSG } = await import('../../shared/supervision-auto-resolve.js');
    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const { resolveTaskPairEngineState } = await import('../../src/daemon/task-pairs/engine.js');
    const { getSession, listSessions } = await import('../../src/store/session-store.js');
    const { TASK_PAIR_ENGINE_ENV } = await import('../../shared/task-pair.js');
    const prevEnv = process.env[TASK_PAIR_ENGINE_ENV];
    process.env[TASK_PAIR_ENGINE_ENV] = 'legacy';
    try {
      const link = makeServerLink();
      handleWebCommand({
        type: SUPERVISION_AUTO_RESOLVE_MSG.REQUEST,
        requestId: 'req-env-legacy',
        agentType: 'claude-code-sdk',
      }, link as never);

      await vi.waitFor(() => {
        expect(link.send).toHaveBeenCalledWith(expect.objectContaining({
          type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
          requestId: 'req-env-legacy',
          ok: false,
          error: SUPERVISION_AUTO_RESOLVE_ERROR.PAIR_ENGINE_DISABLED,
        }));
      });

      const brainRow = {
        name: 'deck_proj_brain',
        projectName: 'proj',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        projectDir: '/tmp/proj',
        transportConfig: {
          supervision: {
            mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
            pairEngine: 'pairs',
          },
        },
      };
      vi.mocked(listSessions).mockReturnValue([brainRow as never]);
      vi.mocked(getSession).mockImplementation((name: string) => (name === 'deck_proj_brain' ? brainRow as never : undefined));
      expect(resolveTaskPairEngineState('proj')).toBe('off');
      const items = await buildSessionList();
      expect(items[0]).toMatchObject({
        name: 'deck_proj_brain',
        taskPairEngineState: 'off',
        taskPairEngineEnvDisabled: true,
      });
    } finally {
      if (prevEnv === undefined) delete process.env[TASK_PAIR_ENGINE_ENV];
      else process.env[TASK_PAIR_ENGINE_ENV] = prevEnv;
      vi.mocked(listSessions).mockReturnValue([]);
      vi.mocked(getSession).mockReturnValue(undefined as never);
    }
  });
});
