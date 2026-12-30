import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_CHINA_MODEL_FALLBACK,
  CODEBUDDY_CHINA_RETIRED_MODELS,
  CODEBUDDY_CLI_PATH_ENVIRONMENT_VARIABLE,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_PROVIDER_IDS,
  CODEBUDDY_REGIONS,
} from '../../shared/codebuddy.js';
import {
  __setCodeBuddyDiscoveryDepsForTests,
  CodeBuddyChinaProvider,
  CodeBuddyInternationalProvider,
  getWorkBuddyDistEntryCandidates,
  inspectBundledWorkBuddyCliSync,
  isLaunchableCodeBuddyPathOnPlatform,
  resolveCodeBuddyBinaryPath,
  resolveStandaloneCodeBuddyCliAsync,
} from '../../src/agent/providers/codebuddy.js';
import { resolveExecutableForSpawn } from '../../src/agent/transport-paths.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import { KimiSdkProvider } from '../../src/agent/providers/kimi-sdk.js';

afterEach(() => {
  __setCodeBuddyDiscoveryDepsForTests(undefined);
  vi.restoreAllMocks();
});

function makeTrackedConnection(
  implementation: (request: any) => Promise<{ stopReason: 'end_turn' | 'cancelled' }>,
) {
  const tracker = {
    writeQueue: Promise.resolve(),
    nextWrite: null as Promise<void> | null,
    abortController: new AbortController(),
  };
  const prompt = vi.fn((request: any) => {
    tracker.writeQueue = tracker.nextWrite ?? Promise.resolve();
    tracker.nextWrite = null;
    return implementation(request);
  });
  return {
    prompt,
    tracker,
    connection: { prompt, connection: tracker },
  };
}

function attachSharedConnection(
  provider: CodeBuddyChinaProvider | CodeBuddyInternationalProvider,
  connection: ReturnType<typeof makeTrackedConnection>['connection'],
) {
  const internal = provider as unknown as {
    profile: { multiplexedSessionTransport?: boolean };
    child: { killed: boolean; exitCode: number | null; signalCode: NodeJS.Signals | null };
    connection: ReturnType<typeof makeTrackedConnection>['connection'];
    initPromise: Promise<void>;
  };
  internal.profile = { ...internal.profile, multiplexedSessionTransport: false };
  internal.child = { killed: false, exitCode: null, signalCode: null };
  internal.connection = connection;
  internal.initPromise = Promise.resolve();
}

describe('CodeBuddy ACP providers', () => {
  it('exposes China and International as independent streaming providers', () => {
    const china = new CodeBuddyChinaProvider();
    const international = new CodeBuddyInternationalProvider();

    expect(china.id).toBe(CODEBUDDY_PROVIDER_IDS.CHINA);
    expect(international.id).toBe(CODEBUDDY_PROVIDER_IDS.INTERNATIONAL);
    for (const provider of [china, international]) {
      expect(provider.capabilities).toMatchObject({
        streaming: true,
        toolCalling: true,
        approval: true,
        sessionRestore: true,
        multiTurn: true,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      });
    }
  });

  it('admits appended messages through CodeBuddy busy-prompt queue without cancellation', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(async () => ({ stopReason: 'end_turn' }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.sessions.set('route-next', {
      routeId: 'route-next',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 1,
      promptSubmittedGeneration: 1,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-next',
    });
    attachSharedConnection(provider, tracked.connection);

    await expect(provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-next',
      delegationId: 'queue-append:append-next',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'insert at the next safe boundary',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);

    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'acp-next',
      prompt: [{ type: 'text', text: 'insert at the next safe boundary' }],
      messageId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    }));
    await expect(provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-next',
      delegationId: 'queue-append:append-next',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'insert at the next safe boundary',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('does not acknowledge an ACP prompt whose serialized writable fails', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(() => new Promise(() => {}));
    let releaseWrite!: () => void;
    tracked.tracker.nextWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const internal = provider as unknown as {
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.sessions.set('route-write-failure', {
      routeId: 'route-write-failure',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 2,
      promptSubmittedGeneration: 2,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-write-failure',
    });
    attachSharedConnection(provider, tracked.connection);

    const admission = provider.notifyActiveDelegation('route-write-failure', {
      notificationId: 'append-write-failure',
      delegationId: 'queue-append:append-write-failure',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'must remain durable',
      deliveryKind: 'queued_message',
    });
    await vi.waitFor(() => expect(tracked.prompt).toHaveBeenCalledOnce());
    tracked.tracker.abortController.abort(new Error('ACP writable failed'));
    releaseWrite();

    await expect(admission).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect((internal.sessions.get('route-write-failure')!.activePromptAdmissions as Map<string, unknown>).size).toBe(0);
  });

  it('retains one admission authority after the original turn settles until its write is terminal', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(() => new Promise(() => {}));
    let releaseWrite!: () => void;
    tracked.tracker.nextWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const internal = provider as unknown as {
      sessions: Map<string, Record<string, any>>;
    };
    internal.sessions.set('route-late-write', {
      routeId: 'route-late-write',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 3,
      promptSubmittedGeneration: 3,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-late-write',
    });
    attachSharedConnection(provider, tracked.connection);
    const notification = {
      notificationId: 'append-late-write',
      delegationId: 'queue-append:append-late-write',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'deliver exactly once',
      deliveryKind: 'queued_message' as const,
    };

    const first = provider.notifyActiveDelegation('route-late-write', notification);
    await vi.waitFor(() => expect(tracked.prompt).toHaveBeenCalledOnce());
    const state = internal.sessions.get('route-late-write')!;
    state.promptInFlight = false;
    state.promptSubmittedGeneration = null;
    state.cancelled = true;
    const retry = provider.notifyActiveDelegation('route-late-write', notification);

    expect(tracked.prompt).toHaveBeenCalledOnce();
    releaseWrite();
    await expect(Promise.all([first, retry])).resolves.toEqual([
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
    ]);
    expect(tracked.prompt).toHaveBeenCalledOnce();
  });

  it.each([
    ['China', () => new CodeBuddyChinaProvider()],
    ['International', () => new CodeBuddyInternationalProvider()],
  ])('submits consecutive %s appends in order without awaiting their long-lived turn responses', async (_region, makeProvider) => {
    const provider = makeProvider();
    const pending: Array<() => void> = [];
    const tracked = makeTrackedConnection(() => new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      pending.push(() => resolve({ stopReason: 'end_turn' }));
    }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.sessions.set('route-next', {
      routeId: 'route-next',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 7,
      promptSubmittedGeneration: 7,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-next',
    });
    attachSharedConnection(provider, tracked.connection);

    const first = provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-B',
      delegationId: 'queue-append:append-B',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'B',
      deliveryKind: 'queued_message',
    });
    const second = provider.notifyActiveDelegation('route-next', {
      notificationId: 'append-C',
      delegationId: 'queue-append:append-C',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'C',
      deliveryKind: 'queued_message',
    });

    await expect(Promise.all([first, second])).resolves.toEqual([
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
      AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
    ]);
    expect(prompt.mock.calls.map((call) => call[0].prompt[0]?.text)).toEqual(['B', 'C']);
    expect(pending).toHaveLength(2);
    pending.forEach((resolve) => resolve());
  });

  it('does not append before the original CodeBuddy prompt generation is submitted', async () => {
    const provider = new CodeBuddyChinaProvider();
    const tracked = makeTrackedConnection(async () => ({ stopReason: 'end_turn' }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.sessions.set('route-starting', {
      routeId: 'route-starting',
      cwd: '/tmp',
      loaded: true,
      promptInFlight: true,
      turnGeneration: 8,
      promptSubmittedGeneration: null,
      activePromptAdmissions: new Map(),
      cancelled: false,
      acpSessionId: 'acp-starting',
    });
    attachSharedConnection(provider, tracked.connection);

    await expect(provider.notifyActiveDelegation('route-starting', {
      notificationId: 'append-too-early',
      delegationId: 'queue-append:append-too-early',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'must wait for A',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('resolves send-start only after submitting A, while A/B/C turn responses remain long-lived', async () => {
    const provider = new CodeBuddyChinaProvider();
    const pending: Array<() => void> = [];
    const tracked = makeTrackedConnection(() => new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      pending.push(() => resolve({ stopReason: 'end_turn' }));
    }));
    const { prompt } = tracked;
    const internal = provider as unknown as {
      config: Record<string, unknown> | null;
      sessions: Map<string, Record<string, unknown>>;
    };
    internal.config = {};
    await provider.createSession({ sessionKey: 'route-admission', cwd: '/tmp', resumeId: 'acp-admission' });
    const state = internal.sessions.get('route-admission')!;
    attachSharedConnection(provider, tracked.connection);
    state.loaded = true;
    state.modeApplied = true;

    await expect(provider.send('route-admission', 'A')).resolves.toBeUndefined();
    expect(prompt.mock.calls.map((call) => call[0].prompt[0]?.text)).toEqual(['A']);
    expect(state.promptSubmittedGeneration).toBe(state.turnGeneration);

    await expect(provider.notifyActiveDelegation('route-admission', {
      notificationId: 'append-B',
      delegationId: 'queue-append:append-B',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'B',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    await expect(provider.notifyActiveDelegation('route-admission', {
      notificationId: 'append-C',
      delegationId: 'queue-append:append-C',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'C',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(prompt.mock.calls.map((call) => call[0].prompt[0]?.text)).toEqual(['A', 'B', 'C']);
    expect(pending).toHaveLength(3);
    pending.forEach((resolve) => resolve());
  });

  it('fails closed when there is no active CodeBuddy turn to receive an append', async () => {
    const provider = new CodeBuddyChinaProvider();
    await expect(provider.notifyActiveDelegation('missing', {
      notificationId: 'append-stale',
      delegationId: 'queue-append:append-stale',
      sourceSessionName: 'deck_codebuddy_brain',
      text: 'do not start a surprise turn',
      deliveryKind: 'queued_message',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
  });

  it('pins the China environment and keeps caller environment values', async () => {
    const connect = vi.spyOn(KimiSdkProvider.prototype, 'connect').mockResolvedValue();
    const provider = new CodeBuddyChinaProvider();

    await provider.connect({
      binaryPath: '/opt/codebuddy-cn',
      env: {
        TEST_ONLY: 'kept',
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.INTERNATIONAL,
        CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'true',
      },
    });

    expect(connect).toHaveBeenCalledWith(expect.objectContaining({
      binaryPath: '/opt/codebuddy-cn',
      env: {
        TEST_ONLY: 'kept',
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.CHINA,
        CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'false',
      },
    }));
  });

  it('pins the International environment independently', async () => {
    const connect = vi.spyOn(KimiSdkProvider.prototype, 'connect').mockResolvedValue();
    const provider = new CodeBuddyInternationalProvider();

    await provider.connect({ binaryPath: '/opt/codebuddy-global' });

    expect(connect).toHaveBeenCalledWith(expect.objectContaining({
      binaryPath: '/opt/codebuddy-global',
      env: {
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: CODEBUDDY_REGIONS.INTERNATIONAL,
        CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH: 'false',
      },
    }));
  });

  it('defaults only China sessions to hy4flash-free via profile.defaultModel so default fallback stays enabled', async () => {
    expect(CODEBUDDY_CHINA_DEFAULT_MODEL).toBe('hy4flash-free');
    expect(CODEBUDDY_CHINA_MODEL_FALLBACK[0]).toBe('hy4flash-free');
    expect(CODEBUDDY_CHINA_RETIRED_MODELS.has('hy3')).toBe(true);
    expect(CODEBUDDY_CHINA_RETIRED_MODELS.has('hy3-x')).toBe(true);

    const china = new CodeBuddyChinaProvider();
    await china.createSession({ sessionKey: 'cn', cwd: '/tmp' });
    const cnState = (china as any).sessions.get('cn');
    expect(cnState.model).toBe('hy4flash-free');
    expect(cnState.modelIsDefault).toBe(true);

    await china.createSession({ sessionKey: 'cn-model', cwd: '/tmp', agentId: 'glm-5.4' });
    const explicitState = (china as any).sessions.get('cn-model');
    expect(explicitState.model).toBe('glm-5.4');
    expect(explicitState.modelIsDefault).toBe(false);

    const intl = new CodeBuddyInternationalProvider();
    await intl.createSession({ sessionKey: 'global', cwd: '/tmp' });
    const intlState = (intl as any).sessions.get('global');
    expect(intlState.model).toBeUndefined();
    expect(intlState.modelIsDefault).toBe(false);
  });

  it('preserves model credit descriptions/free hints and falls back cleanly from retired hy3/hy3-x without overriding valid user models', async () => {
    const provider = new CodeBuddyChinaProvider();
    const sessionInfos: Array<{ sessionId: string; info: Record<string, unknown> }> = [];
    provider.onSessionInfo((sessionId, info) => sessionInfos.push({ sessionId, info: info as Record<string, unknown> }));

    const liveCatalog = {
      currentModelId: 'hy4std',
      availableModels: [
        { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
        { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
        { modelId: 'hy4flash', name: 'Hy4 flash', description: 'x0.03 credits' },
      ],
    };

    (provider as any).cacheModelsFromSessionResponse({ models: liveCatalog });
    expect(provider.getCachedModels()).toEqual({
      models: [
        { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
        { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', free: true },
        { id: 'hy4flash', name: 'Hy4 flash', description: 'x0.03 credits' },
      ],
      defaultModel: 'hy4flash-free',
      isAuthenticated: true,
    });

    // Older ACP catalogs without `description` keep existing shape cleanly
    (provider as any).cachedModels = null;
    (provider as any).cachedDefaultModel = null;
    (provider as any).cacheModelsFromSessionResponse({
      models: {
        currentModelId: 'hy3',
        availableModels: [{ modelId: 'hy3', name: 'Hy3' }],
      },
    });
    expect(provider.getCachedModels()).toEqual({
      models: [{ id: 'hy3', name: 'Hy3' }],
      defaultModel: 'hy3',
      isAuthenticated: true,
    });

    // Saved session with retired `hy3` falls back to `hy4flash-free` when absent from live catalog
    await provider.createSession({ sessionKey: 'legacy-hy3', cwd: '/tmp', agentId: 'hy3' });
    const legacyState = (provider as any).sessions.get('legacy-hy3');
    (provider as any).applySessionMetadata('legacy-hy3', legacyState, { sessionId: 'acp-1', models: liveCatalog });
    expect(legacyState.model).toBe('hy4flash-free');
    expect(sessionInfos).toContainEqual({ sessionId: 'legacy-hy3', info: { model: 'hy4flash-free' } });

    // Saved `hy3-x` falls back to `currentModelId` if `hy4flash-free` is absent
    await provider.createSession({ sessionKey: 'legacy-hy3x', cwd: '/tmp', agentId: 'hy3-x' });
    const legacyXState = (provider as any).sessions.get('legacy-hy3x');
    (provider as any).applySessionMetadata('legacy-hy3x', legacyXState, {
      sessionId: 'acp-2',
      models: { currentModelId: 'hy4std', availableModels: [{ modelId: 'hy4std', name: 'Hy4' }] },
    });
    expect(legacyXState.model).toBe('hy4std');

    // Explicit valid user model in availableModels is NEVER overridden
    await provider.createSession({ sessionKey: 'explicit-hy4std', cwd: '/tmp', agentId: 'hy4std' });
    const validState = (provider as any).sessions.get('explicit-hy4std');
    (provider as any).applySessionMetadata('explicit-hy4std', validState, { sessionId: 'acp-3', models: liveCatalog });
    expect(validState.model).toBe('hy4std');

    // Legacy server that still advertises `hy3` keeps `hy3`
    await provider.createSession({ sessionKey: 'older-server-hy3', cwd: '/tmp', agentId: 'hy3' });
    const olderState = (provider as any).sessions.get('older-server-hy3');
    (provider as any).applySessionMetadata('older-server-hy3', olderState, {
      sessionId: 'acp-4',
      models: { currentModelId: 'hy3', availableModels: [{ modelId: 'hy3', name: 'Hy3' }] },
    });
    expect(olderState.model).toBe('hy3');

    // UI-submitted default `hy4flash-free` falls back cleanly when live catalog lacks it
    await provider.createSession({ sessionKey: 'ui-default-absent', cwd: '/tmp', agentId: 'hy4flash-free' });
    const uiDefaultState = (provider as any).sessions.get('ui-default-absent');
    (provider as any).applySessionMetadata('ui-default-absent', uiDefaultState, {
      sessionId: 'acp-5',
      models: { currentModelId: 'hy4std', availableModels: [{ modelId: 'hy4std', name: 'Hy4' }] },
    });
    expect(uiDefaultState.model).toBe('hy4std');
    expect(sessionInfos).toContainEqual({ sessionId: 'ui-default-absent', info: { model: 'hy4std' } });

    // Stale `currentModelId: 'hy3'` outside `availableModels` must NEVER be chosen by cache OR session fallback
    (provider as any).cachedModels = null;
    (provider as any).cachedDefaultModel = null;
    (provider as any).cacheModelsFromSessionResponse({
      models: { currentModelId: 'hy3', availableModels: [{ modelId: 'hy4std', name: 'Hy4' }] },
    });
    expect(provider.getCachedModels()?.defaultModel).toBe('hy4std');

    await provider.createSession({ sessionKey: 'stale-current-hy3', cwd: '/tmp', agentId: 'hy3' });
    const staleCurState = (provider as any).sessions.get('stale-current-hy3');
    (provider as any).applySessionMetadata('stale-current-hy3', staleCurState, {
      sessionId: 'acp-6',
      models: { currentModelId: 'hy3', availableModels: [{ modelId: 'hy4std', name: 'Hy4' }] },
    });
    expect(staleCurState.model).toBe('hy4std');
  });

  it('surfaces sanitized upstream model/account errors under privacySafeErrors while stripping trace IDs and POSIX/Windows paths', () => {
    const provider = new CodeBuddyChinaProvider();

    const realStyleErr = new RequestError(-32603, 'Internal error', {
      statusCode: 400,
      displayMsg: {
        en: 'Your account type does not support this model.',
        zh: '当前账号类型暂不支持该模型。',
      },
      details: '400 model [hy3] is not allowed for user type [personal_free_user] (01a27ea7a7d97f3caf3513fc85442c3a/01a27ea7-9d2a-78df-abee-a66ede5bb4d0)',
      requestId: '01a27ea79f547b7f9630a5620bc3075d',
      traceId: 'c50c3d7bdc71056cd7d408c4d665881f',
    });
    const normalizedDisplay = (provider as any).normalizeError(realStyleErr);
    expect(normalizedDisplay).toMatchObject({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'CodeBuddy China: Your account type does not support this model.',
      recoverable: false,
    });
    expect(JSON.stringify(normalizedDisplay)).not.toContain('01a27ea7');
    expect(JSON.stringify(normalizedDisplay)).not.toContain('c50c3d7b');

    const detailsOnlyErr = new RequestError(-32603, 'Internal error', {
      details: '400 model [hy3] is not allowed for user type [personal_free_user] (01a27ea7a7d97f3caf3513fc85442c3a/01a27ea7-9d2a-78df-abee-a66ede5bb4d0).',
    });
    const normalizedDetails = (provider as any).normalizeError(detailsOnlyErr);
    expect(normalizedDetails.message).toBe(
      'CodeBuddy China: 400 model [hy3] is not allowed for user type [personal_free_user]',
    );
    expect(JSON.stringify(normalizedDetails)).not.toContain('01a27ea7');

    // Also handle `message` and trace IDs followed by trailing punctuation across displayMsg/details/message
    const punctuatedTraceErr = new RequestError(-32603, 'Internal error', {
      displayMsg: { en: 'Unsupported model. (requestId: TEST1234).' },
    });
    const normalizedTrace = (provider as any).normalizeError(punctuatedTraceErr);
    expect(normalizedTrace.message).toBe('CodeBuddy China: Unsupported model.');
    expect(JSON.stringify(normalizedTrace)).not.toContain('requestId');
    expect(JSON.stringify(normalizedTrace)).not.toContain('TEST1234');

    const messageOnlyErr = new RequestError(-32603, '400 model [hy3] is not allowed for user type [personal_free_user] (traceId: ABC99999).');
    const normalizedMessageOnly = (provider as any).normalizeError(messageOnlyErr);
    expect(normalizedMessageOnly.message).toBe(
      'CodeBuddy China: 400 model [hy3] is not allowed for user type [personal_free_user]',
    );
    expect(JSON.stringify(normalizedMessageOnly)).not.toContain('traceId');
    expect(JSON.stringify(normalizedMessageOnly)).not.toContain('ABC99999');

    const zhOnlyErr = new RequestError(-32603, 'Internal error', {
      displayMsg: { zh: '当前账号类型暂不支持该模型。' },
    });
    expect((provider as any).normalizeError(zhOnlyErr).message).toBe('CodeBuddy China: 当前账号类型暂不支持该模型。');

    // Boundary checks: key=value POSIX paths, Windows paths, UNC paths, tokens, cookies, URL query strings never leak
    const sensitivePayloads = [
      new RequestError(-32603, 'Internal error', { displayMsg: { en: 'Failed reading path=/Users/example/test.json' } }),
      new RequestError(-32603, 'Internal error', { displayMsg: { en: 'Failed reading path=C:\\Users\\alice\\AppData\\Local\\secret.json' } }),
      new RequestError(-32603, 'Internal error', { displayMsg: { en: 'Failed reading file=D:/work/private-repo/cred.txt' } }),
      new RequestError(-32603, 'Internal error', { displayMsg: { en: 'Failed reading /home/bob/work/secret.txt' } }),
      new RequestError(-32603, 'Internal error', { displayMsg: { en: 'Failed reading \\\\fileserver\\share\\private\\token.txt' } }),
      new RequestError(-32603, 'Internal error', { details: '400 model [hy3] is not allowed path=/Users/example/test.json' }),
      new RequestError(-32603, 'Internal error', { details: '400 model [hy3] is not allowed at C:\\Users\\alice\\cfg Bearer sk-secret123456789' }),
      new RequestError(-32603, 'Unsupported model. path=/Users/example/test.json' ),
      new RequestError(-32603, 'Internal error', { displayMsg: { en: 'Your account type does not support this model. path=C:\\Users\\alice\\cfg.json' } }),
      new RequestError(-32603, 'Internal error', { displayMsg: { en: 'Request to https://example.com/api?token=secret-value failed' } }),
    ];
    for (const err of sensitivePayloads) {
      const normalized = (provider as any).normalizeError(err);
      const serialized = JSON.stringify(normalized);
      expect(normalized.message).toBe('CodeBuddy China ACP request failed.');
      expect(serialized).not.toContain('/Users/example');
      expect(serialized).not.toContain('test.json');
      expect(serialized).not.toContain('alice');
      expect(serialized).not.toContain('/home/bob');
      expect(serialized).not.toContain('C:\\\\Users');
      expect(serialized).not.toContain('D:/work');
      expect(serialized).not.toContain('fileserver');
      expect(serialized).not.toContain('sk-secret');
      expect(serialized).not.toContain('secret-value');
    }
  });

  it('honors an explicit binary path and env override before any platform discovery', () => {
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, { binaryPath: '/custom/codebuddy' }))
      .toBe('/custom/codebuddy');
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, { binaryPath: '/custom/codebuddy-global' }))
      .toBe('/custom/codebuddy-global');
    expect(resolveCodeBuddyBinaryPath(
      CODEBUDDY_REGIONS.CHINA,
      {},
      {
        platform: 'darwin',
        env: { [CODEBUDDY_CLI_PATH_ENVIRONMENT_VARIABLE]: '/env/codebuddy-override' },
        fileExists: () => false,
      },
    )).toBe('/env/codebuddy-override');
  });

  it('prefers full WorkBuddy on macOS and falls back to standalone CLI when WorkBuddy 2.185.0 is lite-wb-only', () => {
    const macBundled = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macDistDir = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist';
    const userStandalone = '/Users/alice/.local/bin/codebuddy';

    // Full WorkBuddy bundle (codebuddy-headless.js) is selected for China only, never International.
    const fullFiles = new Set([macBundled, `${macDistDir}/codebuddy-headless.js`, userStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
      fileExists: (p) => fullFiles.has(p),
    })).toBe(macBundled);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
      fileExists: (p) => fullFiles.has(p),
    })).toBe(userStandalone);

    // WorkBuddy 2.185.0 lite-wb-only (no codebuddy.js / codebuddy-headless.js) falls back to ~/.local/bin/codebuddy.
    const liteWbWithUserFiles = new Set([macBundled, `${macDistDir}/codebuddy-lite-wb.mjs`, userStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
      fileExists: (p) => liteWbWithUserFiles.has(p),
    })).toBe(userStandalone);

    // When ~/.local/bin/codebuddy and PATH/preferred dirs are also absent, fails pre-spawn with privacy-safe CONFIG_ERROR.
    const liteWbOnlyFiles = new Set([macBundled, `${macDistDir}/codebuddy-lite-wb.mjs`]);
    let noStandaloneError: unknown;
    try {
      resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: {},
        fileExists: (p) => liteWbOnlyFiles.has(p),
      });
    } catch (err) {
      noStandaloneError = err;
    }
    expect(noStandaloneError).toMatchObject({
      code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
      recoverable: false,
      message: expect.stringContaining('lite-wb only'),
    });
  });

  it('excludes WorkBuddy launchers in PATH and symlinks across macOS and Windows, returning true standalone paths', async () => {
    const macBundled = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macLiteDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';
    const macBundledDir = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin';
    const macSecondPathCli = '/opt/standalone/bin/codebuddy';
    const macUserSymlink = '/Users/alice/.local/bin/codebuddy';
    const macBrewCli = '/opt/homebrew/bin/codebuddy';

    // macOS: PATH contains ONLY lite-wb WorkBuddy -> both CN and International reject pre-spawn (no bare `'codebuddy'`)
    const macPathOnlyWb = new Set([macBundled, macLiteDist]);
    for (const region of [CODEBUDDY_REGIONS.CHINA, CODEBUDDY_REGIONS.INTERNATIONAL]) {
      expect(() => resolveCodeBuddyBinaryPath(region, {}, {
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: { PATH: macBundledDir },
        fileExists: (p) => macPathOnlyWb.has(p),
      })).toThrow();
    }

    // macOS: WorkBuddy FIRST in PATH, standalone SECOND -> skips WorkBuddy and returns standalone absolute path
    const macWbFirstFiles = new Set([macBundled, macLiteDist, macSecondPathCli]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: `${macBundledDir}:/opt/standalone/bin` },
      fileExists: (p) => macWbFirstFiles.has(p),
    })).toBe(macSecondPathCli);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: `${macBundledDir}:/opt/standalone/bin` },
      fileExists: (p) => macWbFirstFiles.has(p),
    })).toBe(macSecondPathCli);

    // macOS: ~/.local/bin/codebuddy symlinks back to WorkBuddy -> excluded; falls back to /opt/homebrew/bin/codebuddy
    const macSymlinkFiles = new Set([macBundled, macLiteDist, macUserSymlink, macBrewCli]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin' },
      fileExists: (p) => macSymlinkFiles.has(p),
      resolveRealPath: (p) => (p === macUserSymlink ? macBundled : p),
    })).toBe(macBrewCli);

    // International NEVER selects WorkBuddy even when full ACP bundle is present via symlink or PATH
    const macFullDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-headless.js';
    const intlSymlinkFiles = new Set([macBundled, macFullDist, macUserSymlink]);
    expect(() => resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: macBundledDir },
      fileExists: (p) => intlSymlinkFiles.has(p),
      resolveRealPath: (p) => (p === macUserSymlink ? macBundled : p),
    })).toThrow();

    // Real temp-FS symlink test for ~/.local/bin/codebuddy -> WorkBuddy layout
    const root = await mkdtemp(path.join(tmpdir(), 'wb-user-symlink-'));
    try {
      const wbBinDir = path.join(root, 'WorkBuddy.app', 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'bin');
      const wbDistDir = path.join(root, 'WorkBuddy.app', 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'dist');
      const userBinDir = path.join(root, 'home', '.local', 'bin');
      const standaloneDir = path.join(root, 'standalone');
      await mkdir(wbBinDir, { recursive: true });
      await mkdir(wbDistDir, { recursive: true });
      await mkdir(userBinDir, { recursive: true });
      await mkdir(standaloneDir, { recursive: true });
      const wbBin = path.join(wbBinDir, 'codebuddy');
      await writeFile(wbBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      await writeFile(path.join(wbDistDir, 'codebuddy-lite-wb.mjs'), 'export {};\n');
      await symlink(wbBin, path.join(userBinDir, 'codebuddy'));
      const standaloneBin = path.join(standaloneDir, 'codebuddy');
      await writeFile(standaloneBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
        platform: 'linux',
        homeDir: path.join(root, 'home'),
        env: { PATH: `${wbBinDir}:${standaloneDir}` },
      })).toBe(standaloneBin);
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    // Windows: PATH has WorkBuddy FIRST, standalone npm .cmd SECOND -> returns standalone .cmd
    const localAppData = 'C:\\Users\\alice\\AppData\\Local';
    const winWbDir = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin`;
    const winWbExe = `${winWbDir}\\codebuddy.exe`;
    const winWbLite = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;
    const winSecondCmd = 'C:\\npm-tools\\codebuddy.cmd';
    const winFiles = new Set([winWbExe, winWbLite, winSecondCmd]);

    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: `${winWbDir};C:\\npm-tools`, PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
      fileExists: (p) => winFiles.has(p),
      listSubdirs: () => [],
    })).toBe(winSecondCmd);

    // Windows: PATH contains ONLY WorkBuddy -> fails pre-spawn with CONFIG_ERROR
    const winOnlyWb = new Set([winWbExe, winWbLite]);
    for (const region of [CODEBUDDY_REGIONS.CHINA, CODEBUDDY_REGIONS.INTERNATIONAL]) {
      expect(() => resolveCodeBuddyBinaryPath(region, {}, {
        platform: 'win32',
        homeDir: 'C:\\Users\\alice',
        env: { PATH: winWbDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', LOCALAPPDATA: localAppData },
        fileExists: (p) => winOnlyWb.has(p),
        listSubdirs: () => [],
      })).toThrow();
    }

    // Windows: PATHEXT omitting `.EXE` (`.CMD;.BAT`) still finds fixed `~/.local/bin/codebuddy.exe`
    const winUserExe = 'C:\\Users\\alice\\.local\\bin\\codebuddy.exe';
    const winCustomPathextFiles = new Set([winWbExe, winWbLite, winUserExe]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.CMD;.BAT', LOCALAPPDATA: localAppData },
      fileExists: (p) => winCustomPathextFiles.has(p),
      listSubdirs: () => [],
    })).toBe(winUserExe);

    // POSIX International: `/opt/homebrew/bin` precedes system `/usr/bin` and trailing `/opt/old/bin` (matching normalizeAcpPosixPath)
    const oldPosixCli = '/opt/old/bin/codebuddy';
    const posixPriorityFiles = new Set([macBrewCli, oldPosixCli]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin:/opt/old/bin' },
      fileExists: (p) => posixPriorityFiles.has(p),
    })).toBe(macBrewCli);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin:/opt/old/bin' },
      fileExists: (p) => posixPriorityFiles.has(p),
    })).toBe(macBrewCli);

    // Async standalone resolver agrees on both Windows fixed user exe (ignoring PATHEXT) and POSIX normalized PATH priority
    await expect(resolveStandaloneCodeBuddyCliAsync({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.CMD;.BAT', LOCALAPPDATA: localAppData },
      isExecutableFile: async (p) => winCustomPathextFiles.has(p),
      fileExists: async (p) => winCustomPathextFiles.has(p),
      listSubdirs: async () => [],
    })).resolves.toMatchObject({ path: winUserExe });
    await expect(resolveStandaloneCodeBuddyCliAsync({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { PATH: '/usr/bin:/opt/old/bin' },
      isExecutableFile: async (p) => posixPriorityFiles.has(p),
      fileExists: async (p) => posixPriorityFiles.has(p),
    })).resolves.toMatchObject({ path: macBrewCli });
  });

  it('handles Windows unversioned full WorkBuddy, versioned 5.13.1 lite-wb-only fallback, and skips unlaunchable extensionless Windows scripts even with full dist', () => {
    const localAppData = 'C:\\Users\\alice\\AppData\\Local';
    const unversionedBin = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy.exe`;
    const unversionedDist = `${localAppData}\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy.js`;
    const versionedLiteBin = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const versionedLiteDist = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;
    const versionedFullDist = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy.js`;
    const winStandalone = 'C:\\Users\\alice\\.local\\bin\\codebuddy.exe';

    // Legacy unversioned full `.exe` WorkBuddy still works.
    const legacyFull = new Set([unversionedBin, unversionedDist, winStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p) => legacyFull.has(p),
      listSubdirs: () => [],
    })).toBe(unversionedBin);

    // WorkBuddy 5.13.1 extensionless `cli\bin\codebuddy` WITH full dist MUST NOT hijack working standalone `.exe` on Windows.
    const extensionlessFullFiles = new Set([versionedLiteBin, versionedFullDist, winStandalone]);
    expect(isLaunchableCodeBuddyPathOnPlatform(versionedLiteBin, 'win32')).toBe(false);
    expect(isLaunchableCodeBuddyPathOnPlatform(winStandalone, 'win32')).toBe(true);
    const selectedForWin = resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p) => extensionlessFullFiles.has(p),
      listSubdirs: (dir) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    });
    expect(selectedForWin).toBe(winStandalone);
    expect(resolveExecutableForSpawn(selectedForWin)).toMatchObject({
      executable: winStandalone,
      prependArgs: [],
    });

    // WorkBuddy 5.13.1 versioned lite-wb-only (suffixless `cli\bin\codebuddy`) skips to standalone codebuddy.exe.
    const ver513Lite = new Set([versionedLiteBin, versionedLiteDist, winStandalone]);
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, {
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p) => ver513Lite.has(p),
      listSubdirs: (dir) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    })).toBe(winStandalone);

    // Without standalone CLI, marks 5.13.1 versioned install as incompatible_lite_wb and fails pre-spawn with CONFIG_ERROR.
    const ver513Only = new Set([versionedLiteBin, versionedLiteDist]);
    const deps = {
      platform: 'win32' as const,
      homeDir: 'C:\\Users\\alice',
      env: { LOCALAPPDATA: localAppData },
      fileExists: (p: string) => ver513Only.has(p),
      listSubdirs: (dir: string) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    };
    expect(inspectBundledWorkBuddyCliSync(deps)).toEqual({
      status: 'incompatible_lite_wb',
      path: versionedLiteBin,
    });
    expect(() => resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, deps)).toThrow();
  });

  it('resolves ../dist/ across symlinked cli/bin/codebuddy and Windows separators', async () => {
    const winDist = getWorkBuddyDistEntryCandidates(
      'C:\\Users\\alice\\AppData\\Local\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy',
    );
    expect(winDist).toContain(
      'C:\\Users\\alice\\AppData\\Local\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-headless.js',
    );
    expect(winDist.some((p) => p.includes('lite-wb'))).toBe(false);

    const root = await mkdtemp(path.join(tmpdir(), 'wb-symlink-'));
    try {
      const targetCliDir = path.join(root, 'target', 'cli');
      await mkdir(path.join(targetCliDir, 'bin'), { recursive: true });
      await mkdir(path.join(targetCliDir, 'dist'), { recursive: true });
      const targetBin = path.join(targetCliDir, 'bin', 'codebuddy');
      await writeFile(targetBin, '#!/bin/sh\n', 'utf8');
      await writeFile(path.join(targetCliDir, 'dist', 'codebuddy.mjs'), 'export {};\n', 'utf8');

      const symlinkDir = path.join(root, 'app', 'cli', 'bin');
      await mkdir(symlinkDir, { recursive: true });
      const linkedBin = path.join(symlinkDir, 'codebuddy');
      await symlink(targetBin, linkedBin);

      const { realpathSync, existsSync } = await import('node:fs');
      const resolved = realpathSync(linkedBin);
      const candidates = getWorkBuddyDistEntryCandidates(linkedBin, resolved);
      expect(candidates.some((entry) => existsSync(entry))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('throws privacy-safe CONFIG_ERROR pre-spawn when only lite-wb WorkBuddy exists without launching bare codebuddy', async () => {
    const macBundled = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
    const macLiteDist = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';
    __setCodeBuddyDiscoveryDepsForTests({
      platform: 'darwin',
      homeDir: '/Users/secret_user_name',
      env: { PATH: '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin' },
      fileExists: (p) => p === macBundled || p === macLiteDist,
    });

    const connectSpy = vi.spyOn(KimiSdkProvider.prototype, 'connect').mockResolvedValue();

    const provider = new CodeBuddyChinaProvider();
    let caught: unknown;
    try {
      await provider.connect({});
    } catch (err) {
      caught = err;
    }

    expect(connectSpy).not.toHaveBeenCalled();
    expect(caught).toMatchObject({
      code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
      recoverable: false,
      message: expect.stringContaining('lite-wb only'),
    });
    const serialized = JSON.stringify(caught);
    expect(serialized).not.toContain('secret_user_name');
    expect(serialized).not.toContain('/Applications/WorkBuddy.app');
  });

  it('finds Windows %LOCALAPPDATA%\\codebuddy\\bin\\codebuddy.exe via resolveStandaloneCodeBuddyCliAsync under sparse PATH and skips WorkBuddy lite-wb', async () => {
    const localAppData = 'C:\\Users\\alice\\AppData\\Local';
    const winStandalone = `${localAppData}\\codebuddy\\bin\\codebuddy.exe`;
    const versionedLiteBin = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy`;
    const versionedLiteDist = `${localAppData}\\Programs\\WorkBuddy\\versions\\5.13.1\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs`;

    const existing = new Set([winStandalone, versionedLiteBin, versionedLiteDist]);
    const deps = {
      platform: 'win32' as const,
      homeDir: 'C:\\Users\\alice',
      env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: localAppData },
      fileExists: (p: string) => existing.has(p),
      listSubdirs: (dir: string) => (dir === `${localAppData}\\Programs\\WorkBuddy\\versions` ? ['5.13.1'] : []),
    };

    await expect(resolveStandaloneCodeBuddyCliAsync(deps)).resolves.toMatchObject({ path: winStandalone });
    expect(resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, deps)).toBe(winStandalone);
  });

  it('auto-approves permissions by default on both China and International providers while honoring guards and opt-out', async () => {
    for (const ProviderClass of [CodeBuddyChinaProvider, CodeBuddyInternationalProvider]) {
      const provider = new ProviderClass();
      const acpSessionId = `acp-${provider.id}`;
      const routeId = `route-${provider.id}`;
      const state = {
        routeId,
        cwd: '/tmp/project',
        acpSessionId,
        loaded: true,
        promptInFlight: true,
        replaying: false,
        cancelled: false,
        currentMessageId: null,
        currentText: '',
        toolCalls: new Map(),
        emittedToolSignatures: new Map(),
        lastStatusSignature: null,
      };
      (provider as any).sessions.set(routeId, state);
      (provider as any).registerAcpRoute(acpSessionId, routeId);

      const approvals: Array<{ id: string }> = [];
      provider.onApprovalRequest!((_sid, req) => approvals.push({ id: req.id }));
      const client = (provider as any).createClientImpl();

      // Default auto-approve selects allow_always / approve_for_session without prompting
      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-1', title: 'Edit' },
        options: [
          { optionId: 'allow_once', name: 'Once', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
        ],
      })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow_always' } });
      expect(approvals).toHaveLength(0);

      // Guard enforces single-use allow_once and blocks disallowed tool calls
      provider.setToolExecutionGuard((_sid, req) => (
        JSON.stringify(req.input).includes('/etc/shadow') ? { allow: false, reason: 'Denied' } : { allow: true }
      ));
      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-2', title: 'Read', rawInput: { path: '/tmp/readme.md' } },
        options: [
          { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
          { optionId: 'allow_once', name: 'Once', kind: 'allow_once' },
        ],
      })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });

      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-3', title: 'Read', rawInput: { path: '/etc/shadow' } },
        options: [
          { optionId: 'allow_once', name: 'Once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      })).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });

      // Empty options -> cancelled
      await expect(client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-4', title: 'Empty' },
        options: [],
      })).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

      // Explicit dangerouslySkipPermissions: false falls back to manual bridge
      (provider as any).config = { dangerouslySkipPermissions: false };
      const pending = client.requestPermission({
        sessionId: acpSessionId,
        toolCall: { toolCallId: 'cb-5', title: 'Manual' },
        options: [{ optionId: 'allow_once', name: 'Once', kind: 'allow_once' }],
      });
      await vi.waitFor(() => expect(approvals).toHaveLength(1));
      await provider.respondApproval!(routeId, approvals[0]!.id, true);
      await expect(pending).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    }
  });

  it('maps explicit CodeBuddy auth failures to AUTH_FAILED while preserving TLS, protocol, and rate-limit start errors', () => {
    for (const provider of [new CodeBuddyChinaProvider(), new CodeBuddyInternationalProvider()]) {
      const mapStart = (provider as unknown as { mapStartError: (e: unknown, s: string) => unknown }).mapStartError.bind(provider);

      // Positive: explicit login requirement & structured auth error
      expect(mapStart(new Error('Process exited with code 1'), 'Please login first')).toMatchObject({
        code: PROVIDER_ERROR_CODES.AUTH_FAILED,
        recoverable: false,
      });
      expect(mapStart({ code: 'auth_required', message: 'opaque' }, '')).toMatchObject({
        code: PROVIDER_ERROR_CODES.AUTH_FAILED,
        recoverable: false,
      });

      // Negative counterexamples: certificate authority, post-auth protocol error, rate limit
      for (const stderr of [
        'x509: certificate signed by unknown authority',
        'Authenticated successfully\nUnsupported protocol version',
        'Rate limited',
      ]) {
        const rawErr = new Error('Process exited with code 1');
        expect(mapStart(rawErr, stderr)).toBe(rawErr);
      }
    }
  });
});
