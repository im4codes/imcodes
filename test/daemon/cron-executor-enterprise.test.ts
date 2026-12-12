import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getSessionMock, listSessionsMock, sendKeysMock, getTransportRuntimeMock, startP2pRunMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  listSessionsMock: vi.fn(() => []),
  sendKeysMock: vi.fn(),
  getTransportRuntimeMock: vi.fn(),
  startP2pRunMock: vi.fn(),
}));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
  listSessions: listSessionsMock,
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  sessionName: vi.fn((project: string, role: string) => `deck_${project}_${role}`),
  getTransportRuntime: getTransportRuntimeMock,
  ensureTransportRuntimeAvailable: vi.fn(),
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatusAsync: vi.fn(),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: sendKeysMock,
}));

vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({
  startP2pRun: startP2pRunMock,
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    on: vi.fn(() => () => {}),
    emit: vi.fn(),
  },
}));

vi.mock('../../src/util/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { executeCronJob } from '../../src/daemon/cron-executor.js';
import {
  CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
  CRON_MSG,
  type CronAction,
  type CronDispatchMessage,
} from '../../shared/cron-types.js';

describe('executeCronJob enterprise defense-in-depth guard', () => {
  const mockServerLink = {
    send: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
  } as never;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const actions: CronAction[] = [
    { type: 'command', command: '/status' },
    { type: 'send', target: 'brain', message: 'hello' },
    { type: 'p2p', topic: 'sync', mode: 'audit', participants: ['brain'] },
  ];

  it.each(actions)('refuses $type action with enterpriseManaged=true before touching sessions or runners', async (action) => {
    const msg: CronDispatchMessage = {
      type: CRON_MSG.DISPATCH,
      jobId: `job-${action.type}`,
      executionId: `exec-${action.type}`,
      jobName: 'enterprise-blocked',
      serverId: 'srv-ee-1',
      projectName: 'proj',
      targetRole: 'brain',
      enterpriseManaged: true,
      action,
    };

    await executeCronJob(msg, mockServerLink);

    expect(getSessionMock).not.toHaveBeenCalled();
    expect(sendKeysMock).not.toHaveBeenCalled();
    expect(getTransportRuntimeMock).not.toHaveBeenCalled();
    expect(startP2pRunMock).not.toHaveBeenCalled();
    expect((mockServerLink as { send: ReturnType<typeof vi.fn> }).send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: msg.jobId,
      executionId: msg.executionId,
      status: 'error',
      detail: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
    });
  });

  it('refuses dispatches carrying enterpriseId even without enterpriseManaged flag', async () => {
    const msg: CronDispatchMessage = {
      type: CRON_MSG.DISPATCH,
      jobId: 'job-ent-id',
      executionId: 'exec-ent-id',
      jobName: 'enterprise-id-blocked',
      serverId: 'srv-ee-1',
      projectName: 'proj',
      targetRole: 'brain',
      enterpriseId: 'ent-123',
      action: { type: 'send', target: 'brain', message: 'ping' },
    };

    await executeCronJob(msg, mockServerLink);

    expect(getSessionMock).not.toHaveBeenCalled();
    expect((mockServerLink as { send: ReturnType<typeof vi.fn> }).send).toHaveBeenCalledWith({
      type: CRON_MSG.COMMAND_RESULT,
      jobId: 'job-ent-id',
      executionId: 'exec-ent-id',
      status: 'error',
      detail: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
    });
  });
});
