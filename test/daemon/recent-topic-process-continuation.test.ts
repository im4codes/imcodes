import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHARED_MACHINE_AUTHORITY_HOOK_PATH } from '../../shared/shared-machine-authority.js';
import { HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { RECENT_TOPIC_ERRORS, RECENT_TOPIC_MCP_TOOLS } from '../../shared/recent-topics.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';

const {
  sessionsMap,
  upsertSessionMock,
  relaunchSessionWithSettingsMock,
  waitForPendingProcessHandoffInjectionMock,
  runWithDeferredProcessHandoffDeliveryMock,
  waitForPendingHandoffBuildMock,
  markProcessHandoffPackConsumedMock,
  sendKeysDelayedEnterMock,
  emitMock,
} = vi.hoisted(() => ({
  sessionsMap: new Map<string, Record<string, unknown>>(),
  upsertSessionMock: vi.fn((rec: Record<string, unknown>) => {
    sessionsMap.set(String(rec.name), { ...rec });
  }),
  relaunchSessionWithSettingsMock: vi.fn().mockResolvedValue(undefined),
  waitForPendingProcessHandoffInjectionMock: vi.fn().mockResolvedValue(undefined),
  runWithDeferredProcessHandoffDeliveryMock: vi.fn(async (_sessionName: string, fn: () => Promise<unknown>) => fn()),
  waitForPendingHandoffBuildMock: vi.fn<() => Promise<{ tracked: boolean; pack?: unknown }>>(async () => ({ tracked: false })),
  markProcessHandoffPackConsumedMock: vi.fn(),
  sendKeysDelayedEnterMock: vi.fn().mockResolvedValue(undefined),
  emitMock: vi.fn(() => ({})),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => Array.from(sessionsMap.values())),
  getSession: vi.fn((name: string) => sessionsMap.get(name) ?? null),
  upsertSession: upsertSessionMock,
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
  loadStore: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  startProject: vi.fn(),
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: vi.fn(() => undefined),
  launchTransportSession: vi.fn(),
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: relaunchSessionWithSettingsMock,
  waitForPendingProcessHandoffInjection: waitForPendingProcessHandoffInjectionMock,
  runWithDeferredProcessHandoffDelivery: runWithDeferredProcessHandoffDeliveryMock,
  waitForPendingHandoffBuild: waitForPendingHandoffBuildMock,
  markProcessHandoffPackConsumed: markProcessHandoffPackConsumedMock,
  stopTransportRuntimeSession: vi.fn(),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: vi.fn(),
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendRawInput: vi.fn(),
  resizeSession: vi.fn(),
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
}));

vi.mock('../../src/router/message-router.js', () => ({ routeMessage: vi.fn() }));
vi.mock('../../src/daemon/terminal-streamer.js', () => ({ terminalStreamer: { subscribe: vi.fn(), unsubscribe: vi.fn(), start: vi.fn(), stop: vi.fn() } }));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: emitMock, on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })) } }));
vi.mock('../../src/daemon/timeline-store.js', () => ({ timelineStore: { append: vi.fn(), read: vi.fn(() => []), readByTypesPreferred: vi.fn(async () => []), clear: vi.fn() } }));
vi.mock('../../src/daemon/watcher-controls.js', () => ({ refreshSessionWatcher: vi.fn() }));
vi.mock('../../src/daemon/subsession-manager.js', () => ({ startSubSession: vi.fn(), stopSubSession: vi.fn(), rebuildSubSessions: vi.fn(), detectShells: vi.fn().mockResolvedValue([]), readSubSessionResponse: vi.fn(), subSessionName: (id: string) => `deck_sub_${id}` }));
vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({ startP2pRun: vi.fn(), cancelP2pRun: vi.fn(), getP2pRun: vi.fn(() => undefined), listP2pRuns: vi.fn(() => []), serializeP2pRun: vi.fn() }));
vi.mock('../../src/daemon/session-list.js', () => ({ buildSessionList: vi.fn(async () => []) }));
vi.mock('../../src/daemon/repo-handler.js', () => ({ handleRepoCommand: vi.fn() }));
vi.mock('../../src/daemon/file-transfer-handler.js', () => ({ handleFileUpload: vi.fn(), handleFileUploadFetch: vi.fn(), handleFileDownload: vi.fn(), createProjectFileHandle: vi.fn(), createProjectFileHandleFromValidatedPath: vi.fn(), tryCreateProjectFileHandle: vi.fn(), lookupAttachment: vi.fn(() => undefined) }));
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/daemon/supervision-automation.js', () => ({ supervisionAutomation: { init: vi.fn(), setServerLink: vi.fn(), cancelSession: vi.fn(), cancelForUserStop: vi.fn(), queueTaskIntent: vi.fn(), updateQueuedTaskIntent: vi.fn(), removeQueuedTaskIntent: vi.fn(), registerTaskIntent: vi.fn(), applySnapshotUpdate: vi.fn() } }));

import { handoffSessionConversation, sendProcessSessionMessageForAutomation } from '../../src/daemon/command-handler.js';
import { closeHookServer, startHookServer } from '../../src/daemon/hook-server.js';
import { createRecentTopicMcpToolHandlers } from '../../src/daemon/recent-topic-mcp-tools.js';
import { resetProcessSessionUserTriggeredTurnsForTests } from '../../src/daemon/session-user-trigger-state.js';

function postAuthorityHook(
  port: number,
  sessionName: string,
  instanceId: string,
  runtimeEpoch: string,
  credential: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify({ sessionInstanceId: instanceId, runtimeEpoch });
    const req = http.request({
      agent: false,
      hostname: '127.0.0.1',
      port,
      path: SHARED_MACHINE_AUTHORITY_HOOK_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(raw)),
        'x-imcodes-session': sessionName,
        [HOOK_SESSION_CREDENTIAL_HEADER]: credential,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.end(raw);
  });
}

describe('recent-topic process handoff auto-continuation gate (real dispatch -> hook -> MCP)', () => {
  const SESSION = 'deck_proc_topic_gate';
  const INSTANCE = 'inst-proc-1';
  const EPOCH = 'epoch-1';
  const CRED = 'cred-proc-secret';
  let port = 0;
  let hookServer: http.Server | null = null;

  beforeEach(async () => {
    sessionsMap.clear();
    resetProcessSessionUserTriggeredTurnsForTests();
    vi.clearAllMocks();
    sessionsMap.set(SESSION, {
      name: SESSION,
      projectName: 'imcodes',
      projectDir: '/tmp/imcodes',
      state: 'running',
      runtimeType: 'process',
      agentType: 'claude-code',
      sessionInstanceId: INSTANCE,
      runtimeEpoch: EPOCH,
      hookCredential: CRED,
      createdAt: 100,
      updatedAt: 100,
    });
    const started = await startHookServer(() => {}, { port: 0 });
    hookServer = started.server;
    port = started.port;
  });

  afterEach(async () => {
    if (hookServer) {
      await closeHookServer(hookServer);
      hookServer = null;
    }
  });

  it('blocks record_topic and delete_topic on both handoff auto-continuations, and allows real human messages', async () => {
    const recordSpy = vi.fn(async () => ({ status: 'ok' as const, created: true, topic: { id: 'rtop_1' } as never }));
    const deleteSpy = vi.fn(async () => ({ status: 'ok' as const, deleted: true, id: 'rtop_1' }));
    const handlers = createRecentTopicMcpToolHandlers({
      userId: 'user-1',
      namespace: { scope: 'user_private', userId: 'user-1' },
      sessionName: SESSION,
      projectName: 'imcodes',
      projectRoot: '/tmp/imcodes',
      serverId: 'srv-1',
      providerId: 'claude-code',
      transport: 'stdio',
    }, {
      isUserTriggeredTurn: async () => {
        const res = await postAuthorityHook(port, SESSION, INSTANCE, EPOCH, CRED);
        return typeof res.userTriggeredTurn === 'boolean' ? res.userTriggeredTurn : null;
      },
      recordRecentTopic: recordSpy,
      deleteRecentTopic: deleteSpy,
    });

    // 1) First simulate a real human turn on the process session -> allowed.
    await sendProcessSessionMessageForAutomation(SESSION, '帮我修登录 bug');
    expect((await postAuthorityHook(port, SESSION, INSTANCE, EPOCH, CRED)).userTriggeredTurn).toBe(true);
    const humanRec = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ title: '修复登录 bug' });
    expect(humanRec.status).toBe('ok');
    expect(recordSpy).toHaveBeenCalledTimes(1);

    // 2) Handoff auto-continuation WITH pending pack (HANDOFF_AUTO_CONTINUE_PROMPT) -> MUST flip to false and block both writes.
    recordSpy.mockClear();
    const pack = {
      sourceAgentType: 'claude-code',
      text: 'saved handoff context',
      cutoff: { epoch: 1, seq: 1, ts: 1000 },
    };
    sessionsMap.set(SESSION, {
      ...sessionsMap.get(SESSION)!,
      state: 'running',
      crossVendorHandoff: { pending: pack },
    });
    waitForPendingHandoffBuildMock.mockResolvedValue({ tracked: true, pack });
    await handoffSessionConversation(sessionsMap.get(SESSION) as never);
    expect((await postAuthorityHook(port, SESSION, INSTANCE, EPOCH, CRED)).userTriggeredTurn).toBe(false);
    const contRec = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ title: 'auto continue topic' });
    const contDel = await handlers[RECENT_TOPIC_MCP_TOOLS.DELETE]({ id: 'rtop_1' });
    expect(contRec.status).toBe('error');
    expect(contRec.reason).toBe(MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    expect(contRec.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
    expect(contDel.status).toBe('error');
    expect(contDel.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
    expect(recordSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();

    // 3) Handoff fallback auto-continuation WITHOUT pack (HANDOFF_FALLBACK_AUTO_CONTINUE_PROMPT) -> MUST also be false and block both writes.
    await sendProcessSessionMessageForAutomation(SESSION, 'human before fallback');
    expect((await postAuthorityHook(port, SESSION, INSTANCE, EPOCH, CRED)).userTriggeredTurn).toBe(true);
    sessionsMap.set(SESSION, {
      ...sessionsMap.get(SESSION)!,
      state: 'running',
      crossVendorHandoff: undefined,
    });
    waitForPendingHandoffBuildMock.mockResolvedValue({ tracked: true });
    await handoffSessionConversation(sessionsMap.get(SESSION) as never, undefined, undefined, { forceAutoContinue: true });
    expect((await postAuthorityHook(port, SESSION, INSTANCE, EPOCH, CRED)).userTriggeredTurn).toBe(false);
    const fbRec = await handlers[RECENT_TOPIC_MCP_TOOLS.RECORD]({ title: 'fallback topic' });
    const fbDel = await handlers[RECENT_TOPIC_MCP_TOOLS.DELETE]({ id: 'rtop_1' });
    expect(fbRec.status).toBe('error');
    expect(fbRec.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
    expect(fbDel.status).toBe('error');
    expect(fbDel.code).toBe(RECENT_TOPIC_ERRORS.USER_TRIGGER_REQUIRED);
    expect(recordSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });
});
