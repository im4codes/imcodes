import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { MEMORY_FEATURE_FLAGS_BY_NAME, memoryFeatureFlagEnvKey } from '../../../shared/feature-flags.js';
import { PREFERENCE_FEATURE_ENV_KEY } from '../../../shared/preference-ingest.js';
import { TIMELINE_MESSAGES, TIMELINE_RESPONSE_SOURCES } from '../../../shared/timeline-protocol.js';
import type { TransportProvider } from '../../../src/agent/transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../../shared/agent-message.js';

export const harnessMocks = {
  getSessionMock: vi.fn(),
  upsertSessionMock: vi.fn(),
  getTransportRuntimeMock: vi.fn(),
  emitMock: vi.fn(),
  launchTransportSessionMock: vi.fn().mockResolvedValue(undefined),
  relaunchSessionWithSettingsMock: vi.fn(),
  stopTransportRuntimeSessionMock: vi.fn().mockResolvedValue(undefined),
  resizeSessionMock: vi.fn(),
  terminalSubscribeMock: vi.fn(() => vi.fn()),
  terminalRequestSnapshotMock: vi.fn(),
  supervisionDecideMock: vi.fn(async () => ({ decision: 'complete', reason: 'ok', confidence: 0.9 })),
  queueTaskIntentMock: vi.fn(),
  warnExecutionPoolUnconfiguredMock: vi.fn(),
  cancelForUserStopMock: vi.fn(),
  registerTaskIntentMock: vi.fn(),
  applySnapshotUpdateMock: vi.fn(),
  updateQueuedTaskIntentMock: vi.fn(),
  removeQueuedTaskIntentMock: vi.fn(),
  getQwenRuntimeConfigMock: vi.fn().mockResolvedValue({}),
  searchLocalMemoryMock: vi.fn(),
  searchLocalMemoryAuthorizedMock: vi.fn(),
  searchLocalMemorySemanticMock: vi.fn(),
  getProcessedProjectionStatsMock: vi.fn(() => ({
    totalRecords: 0,
    matchedRecords: 0,
    recentSummaryCount: 0,
    durableCandidateCount: 0,
    projectCount: 0,
    stagedEventCount: 0,
    dirtyTargetCount: 0,
    pendingJobCount: 0,
  })),
  queryPendingContextEventsMock: vi.fn(() => []),
  queryProcessedProjectionsMock: vi.fn(() => []),
  recordMemoryHitsMock: vi.fn(),
  listContextObservationsMock: vi.fn(() => []),
  deleteContextObservationMock: vi.fn(() => true),
  updateContextObservationTextMock: vi.fn(),
  ensureContextNamespaceMock: vi.fn(() => ({
    id: 'pref-namespace',
    key: 'pref-key',
    localTenant: 'daemon-local',
    visibility: 'private',
    createdAt: 1,
    updatedAt: 1,
  })),
  promoteContextObservationMock: vi.fn(() => ({ id: 'audit-1', observationId: 'obs-1', action: 'web_ui_promote' })),
  writeContextObservationMock: vi.fn(),
  historyWorkerDispatchMock: vi.fn(),
  shouldUseHistoryWorkerMock: vi.fn(() => false),
  getProviderMock: vi.fn(),
  ensureProviderConnectedMock: vi.fn(),
  getPresetModelCatalogMock: vi.fn(),
  getPresetMock: vi.fn().mockResolvedValue(undefined),
  getHermesPresetTransportConfigMock: vi.fn().mockResolvedValue({ env: {} }),
  getOpencodePresetTransportConfigMock: vi.fn(),
  getCodexRuntimeConfigMock: vi.fn().mockResolvedValue({}),
  loadPresetsMock: vi.fn().mockResolvedValue([]),
  lookupAttachmentMock: vi.fn(() => undefined),
  buildSessionListMock: vi.fn(async () => []),
  timelineEmitterListeners: [] as Array<(event: any) => void>,
};

export const createSessionStoreMock = () => ({
  listSessions: vi.fn(() => []),
  getSession: harnessMocks.getSessionMock,
  upsertSession: harnessMocks.upsertSessionMock,
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
});

export const createSessionManagerMock = () => ({
  startProject: vi.fn(),
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: harnessMocks.getTransportRuntimeMock,
  launchTransportSession: harnessMocks.launchTransportSessionMock,
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: harnessMocks.relaunchSessionWithSettingsMock,
  stopTransportRuntimeSession: harnessMocks.stopTransportRuntimeSessionMock,
  resolveSessionName: (providerSid: string) => providerSid,
  isEphemeralProviderSid: () => false,
});

export const createTmuxMock = () => ({
  sendKeys: vi.fn(),
  sendKeysDelayedEnter: vi.fn(),
  sendRawInput: vi.fn(),
  resizeSession: harnessMocks.resizeSessionMock,
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
});

export const createMessageRouterMock = () => ({
  routeMessage: vi.fn(),
});

export const createTerminalStreamerMock = () => ({
  terminalStreamer: {
    subscribe: harnessMocks.terminalSubscribeMock,
    unsubscribe: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    requestSnapshot: harnessMocks.terminalRequestSnapshotMock,
    invalidateSize: vi.fn(),
  },
});

export const createTimelineEmitterMock = () => ({
  timelineEmitter: {
    emit: harnessMocks.emitMock,
    on: vi.fn((cb: (event: any) => void) => {
      harnessMocks.timelineEmitterListeners.push(cb);
      return () => {};
    }),
    off: vi.fn(),
    epoch: 0,
    replay: vi.fn(() => ({ events: [], truncated: false })),
  },
});

export const createTimelineStoreMock = () => ({
  timelineStore: {
    append: vi.fn(),
    read: vi.fn(() => []),
    readPreferred: vi.fn(() => Promise.resolve([])),
    readByTypesPreferred: vi.fn(() => []),
    clear: vi.fn(),
  },
  TimelinePreferredReadError: class TimelinePreferredReadError extends Error {
    readonly reason: string;
    readonly source: string;

    constructor(reason: string, source: string = TIMELINE_RESPONSE_SOURCES.MAIN_SQLITE, message = reason) {
      super(message);
      this.name = 'TimelinePreferredReadError';
      this.reason = reason;
      this.source = source;
    }
  },
});

export const createTimelineHistoryPoolMock = () => ({
  getDefaultTimelineHistoryWorkerPool: vi.fn(() => ({ dispatch: harnessMocks.historyWorkerDispatchMock })),
  shouldUseTimelineHistoryWorkerPool: harnessMocks.shouldUseHistoryWorkerMock,
  TimelineHistoryPoolError: class TimelineHistoryPoolError extends Error {
    readonly reason: string;

    constructor(reason: string) {
      super(reason);
      this.reason = reason;
    }
  },
});

export const createSubsessionManagerMock = () => ({
  startSubSession: vi.fn(),
  stopSubSession: vi.fn(),
  rebuildSubSessions: vi.fn(),
  detectShells: vi.fn().mockResolvedValue([]),
  readSubSessionResponse: vi.fn(),
  subSessionName: (id: string) => `deck_sub_${id}`,
});

export const createP2pOrchestratorMock = () => ({
  startP2pRun: vi.fn(),
  cancelP2pRun: vi.fn(),
  getP2pRun: vi.fn(() => undefined),
  listP2pRuns: vi.fn(() => []),
  serializeP2pRun: vi.fn(),
});

export const createRepoHandlerMock = () => ({
  handleRepoCommand: vi.fn(),
});

export const createFileTransferHandlerMock = () => ({
  handleFileUpload: vi.fn(),
  handleFileUploadFetch: vi.fn(),
  handleFileDownload: vi.fn(),
  createProjectFileHandle: vi.fn(),
  createProjectFileHandleFromValidatedPath: vi.fn(),
  tryCreateProjectFileHandle: vi.fn(),
  lookupAttachment: harnessMocks.lookupAttachmentMock,
});

export const createProviderSessionsMock = () => ({
  listProviderSessions: vi.fn(() => []),
});

export const createSessionListMock = () => ({
  buildSessionList: harnessMocks.buildSessionListMock,
});

export const createQwenRuntimeConfigMock = () => ({
  getQwenRuntimeConfig: harnessMocks.getQwenRuntimeConfigMock,
});

export const createCodexRuntimeConfigMock = () => ({
  getCodexRuntimeConfig: harnessMocks.getCodexRuntimeConfigMock,
});

export const createProviderRegistryMock = () => ({
  getProvider: harnessMocks.getProviderMock,
  ensureProviderConnected: harnessMocks.ensureProviderConnectedMock,
});

export const createCcPresetsOverrides = () => ({
  getPreset: harnessMocks.getPresetMock,
  getPresetModelCatalog: harnessMocks.getPresetModelCatalogMock,
  getHermesPresetTransportConfig: harnessMocks.getHermesPresetTransportConfigMock,
  getOpencodePresetTransportConfig: harnessMocks.getOpencodePresetTransportConfigMock,
  getPresetTransportOverrides: async (presetName: string) => {
    const p = await harnessMocks.getPresetMock(presetName);
    return p ? { ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}) } : {};
  },
  getQwenPresetTransportConfig: async (presetName: string) => {
    const p = await harnessMocks.getPresetMock(presetName);
    return p ? { env: {}, ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}) } : { env: {} };
  },
  getDshPresetTransportConfig: async (presetName: string) => {
    const p = await harnessMocks.getPresetMock(presetName);
    return p ? { env: {}, ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}) } : { env: {} };
  },
  getPiPresetTransportConfig: async (presetName: string) => {
    const p = await harnessMocks.getPresetMock(presetName);
    return p ? { env: {}, ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}) } : { env: {} };
  },
  getKimiPresetTransportConfig: async (presetName: string) => {
    const p = await harnessMocks.getPresetMock(presetName);
    return p ? { env: {}, ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}) } : { env: {} };
  },
  loadPresets: harnessMocks.loadPresetsMock,
  loadPresetsWithVersion: async () => ({ presets: await harnessMocks.loadPresetsMock(), version: 'test-presets-v1' }),
});

export const createMemorySearchMock = () => ({
  searchLocalMemory: harnessMocks.searchLocalMemoryMock,
  searchLocalMemoryAuthorized: harnessMocks.searchLocalMemoryAuthorizedMock,
  searchLocalMemorySemantic: harnessMocks.searchLocalMemorySemanticMock,
});

export const createContextStoreOverrides = () => ({
  deleteContextObservation: harnessMocks.deleteContextObservationMock,
  updateContextObservationText: harnessMocks.updateContextObservationTextMock,
  getProcessedProjectionStats: harnessMocks.getProcessedProjectionStatsMock,
  queryPendingContextEvents: harnessMocks.queryPendingContextEventsMock,
  queryProcessedProjections: harnessMocks.queryProcessedProjectionsMock,
  recordMemoryHits: harnessMocks.recordMemoryHitsMock,
  listContextObservations: harnessMocks.listContextObservationsMock,
  ensureContextNamespace: harnessMocks.ensureContextNamespaceMock,
  promoteContextObservation: harnessMocks.promoteContextObservationMock,
  writeContextObservation: harnessMocks.writeContextObservationMock,
});

export const createLoggerMock = () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
});

export const createImcDirMock = () => ({
  ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'),
  imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`),
});

export const createSupervisionBrokerMock = () => ({
  supervisionBroker: {
    decide: harnessMocks.supervisionDecideMock,
  },
});

export const createSupervisionAutomationMock = () => ({
  supervisionAutomation: {
    init: vi.fn(),
    setServerLink: vi.fn(),
    cancelSession: vi.fn(),
    cancelForUserStop: harnessMocks.cancelForUserStopMock,
    queueTaskIntent: harnessMocks.queueTaskIntentMock,
    warnExecutionPoolUnconfigured: harnessMocks.warnExecutionPoolUnconfiguredMock,
    registerTaskIntent: harnessMocks.registerTaskIntentMock,
    applySnapshotUpdate: harnessMocks.applySnapshotUpdateMock,
    updateQueuedTaskIntent: harnessMocks.updateQueuedTaskIntentMock,
    removeQueuedTaskIntent: harnessMocks.removeQueuedTaskIntentMock,
  },
});

export const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitForAsync(predicate: () => boolean | Promise<boolean>, attempts = 25): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (await predicate()) return;
    await flushAsync();
  }
  if (!(await predicate())) throw new Error('Timed out waiting for async condition');
}

export function timelineEvent(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'evt',
    sessionId: 'deck_transport_brain',
    ts: 1,
    seq: 1,
    epoch: 0,
    source: 'daemon',
    confidence: 'high',
    type: 'tool.result',
    payload: {},
    ...overrides,
  };
}

export function enableMemoryFoundationFlags(): void {
  vi.stubEnv(memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry), '1');
  vi.stubEnv(memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.observationStore), '1');
}

export function enablePreferenceFeature(): void {
  enableMemoryFoundationFlags();
  vi.stubEnv(PREFERENCE_FEATURE_ENV_KEY, '1');
}

export function enableMdIngestFeature(): void {
  enableMemoryFoundationFlags();
  vi.stubEnv(memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.mdIngest), '1');
}

export function localMemoryManagementContext() {
  return {
    actorId: 'operator-1',
    userId: 'operator-1',
    role: 'user',
    source: 'local_daemon',
  };
}

export function makeRuntimeProvider(sendImpl: ReturnType<typeof vi.fn>): TransportProvider {
  let deltaCb: ((sid: string, d: MessageDelta) => void) | null = null;
  let completeCb: ((sid: string, m: AgentMessage) => void) | null = null;
  let errorCb: ((sid: string, e: { code: string; message: string; recoverable: boolean }) => void) | null = null;
  return {
    id: 'mock-sdk',
    connectionMode: 'persistent',
    sessionOwnership: 'provider',
    capabilities: {
      streaming: true,
      toolCalling: false,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
      contextSupport: 'full-normalized-context-injection',
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    createSession: vi.fn().mockResolvedValue('sess-1'),
    endSession: vi.fn(),
    send: sendImpl,
    cancel: vi.fn(),
    onDelta: (cb: (sid: string, d: MessageDelta) => void) => {
      deltaCb = cb;
      return () => { deltaCb = null; };
    },
    onComplete: (cb: (sid: string, m: AgentMessage) => void) => {
      completeCb = cb;
      return () => { completeCb = null; };
    },
    onError: (cb: (sid: string, e: { code: string; message: string; recoverable: boolean }) => void) => {
      errorCb = cb;
      return () => { errorCb = null; };
    },
    onApprovalRequest: vi.fn(),
    respondApproval: vi.fn().mockResolvedValue(undefined),
    __testCallbacks: { deltaCb, completeCb, errorCb },
  } as unknown as TransportProvider;
}

export function emptyMemorySearchResult() {
  return {
    items: [],
    stats: {
      totalRecords: 0,
      matchedRecords: 0,
      recentSummaryCount: 0,
      durableCandidateCount: 0,
      projectCount: 0,
      stagedEventCount: 0,
      dirtyTargetCount: 0,
      pendingJobCount: 0,
    },
  };
}

export function firstInvocationOrder(matcher: (call: unknown[]) => boolean): number {
  const index = harnessMocks.emitMock.mock.calls.findIndex((call) => matcher(call));
  if (index < 0) return Number.POSITIVE_INFINITY;
  return harnessMocks.emitMock.mock.invocationCallOrder[index] ?? Number.POSITIVE_INFINITY;
}

export interface TransportQueueSuiteHooks {
  resetMemoryFeatureConfigStoreForTests: () => void;
  resetTransportListModelsCacheForTests: () => void;
  clearAllTransportQueueRevisions: () => void;
  resetTransportQueueStoreForTests: () => void;
  clearTimelineDetailStore: () => void;
}

export function createTransportQueueSuiteContext(hooks: TransportQueueSuiteHooks) {
  let memoryFeatureConfigTempDir: string | null = null;
  let sessionWorkingTempDir: string | null = null;
  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
  };

  function hasTimelineReply(requestId: string): boolean {
    return serverLink.send.mock.calls.some(([message]) =>
      message.type === TIMELINE_MESSAGES.REPLAY && message.requestId === requestId);
  }

  async function waitForTimelineReplies(...requestIds: string[]): Promise<void> {
    await waitForAsync(() => requestIds.every(hasTimelineReply));
  }

  function setupBeforeEach(): void {
    vi.clearAllMocks();
    serverLink.send.mockReset();
    serverLink.sendBinary.mockReset();
    serverLink.sendTimelineEvent.mockReset();
    memoryFeatureConfigTempDir = mkdtempSync(join(tmpdir(), 'imcodes-memory-feature-flags-'));
    vi.stubEnv('IMCODES_MEMORY_FEATURE_CONFIG_PATH', join(memoryFeatureConfigTempDir, 'feature-flags.json'));
    hooks.resetMemoryFeatureConfigStoreForTests();
    sessionWorkingTempDir = mkdtempSync(join(tmpdir(), 'imcodes-session-working-dir-'));
    harnessMocks.supervisionDecideMock.mockResolvedValue({ decision: 'complete', reason: 'ok', confidence: 0.9 });
    harnessMocks.getQwenRuntimeConfigMock.mockResolvedValue({});
    harnessMocks.getCodexRuntimeConfigMock.mockResolvedValue({});
    harnessMocks.getPresetMock.mockResolvedValue(undefined);
    harnessMocks.historyWorkerDispatchMock.mockReset();
    harnessMocks.shouldUseHistoryWorkerMock.mockReset();
    harnessMocks.shouldUseHistoryWorkerMock.mockReturnValue(false);
    harnessMocks.getProviderMock.mockReset();
    harnessMocks.ensureProviderConnectedMock.mockReset();
    harnessMocks.getPresetModelCatalogMock.mockReset();
    harnessMocks.lookupAttachmentMock.mockReset();
    harnessMocks.lookupAttachmentMock.mockReturnValue(undefined);
    harnessMocks.buildSessionListMock.mockReset();
    harnessMocks.buildSessionListMock.mockResolvedValue([]);
    hooks.resetTransportListModelsCacheForTests();
    hooks.clearAllTransportQueueRevisions();
    hooks.resetTransportQueueStoreForTests();
    hooks.clearTimelineDetailStore();
    harnessMocks.searchLocalMemoryMock.mockResolvedValue(emptyMemorySearchResult());
    harnessMocks.searchLocalMemoryAuthorizedMock.mockReturnValue(emptyMemorySearchResult());
    harnessMocks.searchLocalMemorySemanticMock.mockResolvedValue(emptyMemorySearchResult());
    harnessMocks.getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
    });
  }

  function setupAfterEach(): void {
    hooks.resetMemoryFeatureConfigStoreForTests();
    hooks.clearAllTransportQueueRevisions();
    hooks.resetTransportQueueStoreForTests();
    vi.unstubAllEnvs();
    if (memoryFeatureConfigTempDir) {
      rmSync(memoryFeatureConfigTempDir, { recursive: true, force: true });
      memoryFeatureConfigTempDir = null;
    }
    if (sessionWorkingTempDir) {
      rmSync(sessionWorkingTempDir, { recursive: true, force: true });
      sessionWorkingTempDir = null;
    }
  }

  return {
    serverLink,
    getSessionWorkingTempDir: () => sessionWorkingTempDir,
    hasTimelineReply,
    waitForTimelineReplies,
    setupBeforeEach,
    setupAfterEach,
  };
}
