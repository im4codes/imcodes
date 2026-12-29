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

      // Reconnecting after removing deployment env override explicitly emits taskPairEngineEnvDisabled: false
      delete process.env[TASK_PAIR_ENGINE_ENV];
      const clearedItems = await buildSessionList();
      expect(clearedItems[0]).toMatchObject({
        name: 'deck_proj_brain',
        taskPairEngineEnvDisabled: false,
      });
    } finally {
      if (prevEnv === undefined) delete process.env[TASK_PAIR_ENGINE_ENV];
      else process.env[TASK_PAIR_ENGINE_ENV] = prevEnv;
      vi.mocked(listSessions).mockReturnValue([]);
      vi.mocked(getSession).mockReturnValue(undefined as never);
    }
  });

  it('turns real pair heartbeat ON->OFF across transport_config updates while preserving manual pairs and dropping stale lower-version ON after newer OFF', async () => {
    const {
      isPairsEngineProject,
      isTaskPairsAvailable,
      resolveTaskPairEngineState,
      taskPairSupervisionStatus,
    } = await import('../../src/daemon/task-pairs/engine.js');
    const { DAEMON_COMMAND_TYPES } = await import('../../shared/daemon-command-types.js');
    const { getSession, listSessions, upsertSession } = await import('../../src/store/session-store.js');

    const localStore = new Map<string, Record<string, unknown>>([
      ['deck_race_brain', {
        name: 'deck_race_brain',
        projectName: 'race',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        projectDir: '/tmp/race',
        restarts: 0,
        restartTimestamps: [],
        createdAt: 100,
        updatedAt: 100,
      }],
    ]);
    vi.mocked(getSession).mockImplementation((name: string) => localStore.get(name) as never ?? null);
    vi.mocked(listSessions).mockImplementation(() => Array.from(localStore.values()) as never[]);
    vi.mocked(upsertSession).mockImplementation((record) => {
      localStore.set(record.name, record as unknown as Record<string, unknown>);
    });

    try {
      const link = makeServerLink();
      const pools = {
        state: 'configured' as const,
        primaryDevelopmentPool: {
          configs: [configFromExecutionPoolEntry({ provider: 'claude-code-sdk', model: 'sonnet', role: 'both', enabled: true })],
        },
        economyTaskPool: { configs: [] },
      };
      const onConfig = buildTransportConfigWithSupervision(null, parseSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        backend: 'claude-code-sdk',
        model: 'sonnet',
        timeoutMs: 30_000,
        promptVersion: 'supervision_decision_v1',
        executionPools: pools,
      }));
      const offConfig = buildTransportConfigWithSupervision(onConfig, parseSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.OFF,
        backend: 'claude-code-sdk',
        model: 'sonnet',
        timeoutMs: 30_000,
        promptVersion: 'supervision_decision_v1',
        executionPools: pools,
      }));

      // 1) Initial ON (configVersion 200) enables heartbeat
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_race_brain',
        transportConfig: onConfig,
        configVersion: 200,
      }, link as never);
      await vi.waitFor(() => {
        expect(resolveTaskPairEngineState('race')).toBe('pairs');
        expect(link.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_list' }));
      });
      expect(isPairsEngineProject('race')).toBe(true);
      expect(taskPairSupervisionStatus('race')).toEqual({ supervision: 'on', heartbeat: true });
      expect(isTaskPairsAvailable('race')).toBe(true);

      // 2) Turn OFF (configVersion 201) turns audit/supervision mode off while keeping pairs engine/heartbeat active and configured pools preserved
      link.send.mockClear();
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_race_brain',
        transportConfig: offConfig,
        configVersion: 201,
      }, link as never);
      await vi.waitFor(() => {
        expect(taskPairSupervisionStatus('race')).toEqual({ supervision: 'off', heartbeat: true });
        expect(link.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_list' }));
      });
      expect(resolveTaskPairEngineState('race')).toBe('pairs');
      expect(isPairsEngineProject('race')).toBe(true);
      expect(isTaskPairsAvailable('race')).toBe(true);
      expect(parseSessionSupervisionSnapshot(
        (localStore.get('deck_race_brain')?.transportConfig as Record<string, unknown> | undefined)?.supervision,
      )?.executionPools.state).toBe('configured');

      // 3) Stale delayed ON (configVersion 200 < 201) arrives late after OFF -> daemon ignores it!
      applySnapshotUpdateMock.mockClear();
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_race_brain',
        transportConfig: onConfig,
        configVersion: 200,
      }, link as never);
      await Promise.resolve();
      await Promise.resolve();
      expect(applySnapshotUpdateMock).not.toHaveBeenCalled();
      expect(resolveTaskPairEngineState('race')).toBe('pairs');
      expect(taskPairSupervisionStatus('race')).toEqual({ supervision: 'off', heartbeat: true });
      expect(localStore.get('deck_race_brain')?.transportConfigVersion).toBe(201);

      // 4) Backward compatibility: unversioned frame from older server (configVersion omitted) still applies
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_race_brain',
        transportConfig: onConfig,
      }, link as never);
      await vi.waitFor(() => {
        expect(resolveTaskPairEngineState('race')).toBe('pairs');
      });

      // 5) Same-instance SessionRecord rebuild (relaunch omitting transportConfigVersion) keeps version
      //    so a late stale ON (1000 < 1001) after OFF + rebuild is still discarded for both main and sub-sessions
      const actualStore = await vi.importActual<typeof import('../../src/store/session-store.js')>('../../src/store/session-store.js');
      vi.mocked(upsertSession).mockImplementation((record) => {
        const existing = localStore.get(record.name);
        const sameInstance = existing && existing.sessionInstanceId && existing.sessionInstanceId === (record.sessionInstanceId ?? existing.sessionInstanceId);
        const mergedVer = sameInstance
          ? (record.transportConfigVersion ?? existing.transportConfigVersion)
          : record.transportConfigVersion;
        localStore.set(record.name, {
          ...record,
          sessionInstanceId: existing?.sessionInstanceId ?? record.sessionInstanceId ?? 'inst-1',
          ...(mergedVer !== undefined ? { transportConfigVersion: mergedVer } : {}),
        });
      });
      // Establish OFF at configVersion=1001 on both main and sub-session
      localStore.set('deck_sub_worker1', {
        name: 'deck_sub_worker1',
        projectName: 'race',
        role: 'w1',
        agentType: 'claude-code-sdk',
        state: 'idle',
        projectDir: '/tmp/race',
        sessionInstanceId: 'sub-inst-1',
        restarts: 0,
        restartTimestamps: [],
        createdAt: 100,
        updatedAt: 100,
      });
      const existingBrain = localStore.get('deck_race_brain')!;
      existingBrain.sessionInstanceId = 'brain-inst-1';
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_race_brain',
        transportConfig: offConfig,
        configVersion: 1001,
      }, link as never);
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_sub_worker1',
        transportConfig: { provider: { mode: 'off-1001' } },
        configVersion: 1001,
      }, link as never);
      await vi.waitFor(() => {
        expect(localStore.get('deck_race_brain')?.transportConfigVersion).toBe(1001);
        expect(localStore.get('deck_sub_worker1')?.transportConfigVersion).toBe(1001);
      });
      // Simulate ordinary transport relaunch rebuilding records without transportConfigVersion
      upsertSession({
        ...localStore.get('deck_race_brain')!,
        transportConfigVersion: undefined,
      } as never);
      upsertSession({
        ...localStore.get('deck_sub_worker1')!,
        transportConfigVersion: undefined,
      } as never);
      expect(typeof actualStore.upsertSession).toBe('function');
      expect(localStore.get('deck_race_brain')?.transportConfigVersion).toBe(1001);
      expect(localStore.get('deck_sub_worker1')?.transportConfigVersion).toBe(1001);

      // Late delayed configVersion 1000 arrives after rebuild -> both discarded!
      applySnapshotUpdateMock.mockClear();
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_race_brain',
        transportConfig: onConfig,
        configVersion: 1000,
      }, link as never);
      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName: 'deck_sub_worker1',
        transportConfig: { provider: { mode: 'stale-1000' } },
        configVersion: 1000,
      }, link as never);
      await Promise.resolve();
      await Promise.resolve();
      expect(applySnapshotUpdateMock).not.toHaveBeenCalled();
      expect(resolveTaskPairEngineState('race')).toBe('pairs');
      expect(taskPairSupervisionStatus('race')).toEqual({ supervision: 'off', heartbeat: true });
      expect(localStore.get('deck_sub_worker1')?.transportConfig).toEqual({ provider: { mode: 'off-1001' } });
    } finally {
      vi.mocked(listSessions).mockReturnValue([]);
      vi.mocked(getSession).mockReturnValue(undefined as never);
      vi.mocked(upsertSession).mockImplementation(() => undefined);
    }
  });
});
