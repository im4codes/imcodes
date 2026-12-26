import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { MuseCodeSdkProvider } from '../../src/agent/providers/muse-code-sdk.js';
import { ClaudeCodeSdkProvider } from '../../src/agent/providers/claude-code-sdk.js';
import * as localAuthContext from '../../src/agent/local-auth-context.js';
import {
  DEFAULT_CLI_INSTALL_WAIT_MS,
  DEFAULT_FALLBACK_PROBE_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  WELCOME_FALLBACK_PROVIDER_ID,
  WELCOME_PROJECT_NAME,
  WELCOME_SDK_PROBE_ORDER,
  WELCOME_SENTINEL_FILENAME,
  WELCOME_SESSION_LABEL,
  WELCOME_SESSION_NAME,
  maybeBootstrapWelcomeSession,
  probeWelcomeSdkCandidate,
  selectOpenCodeFreeModel,
} from '../../src/daemon/welcome-session-bootstrap.js';

const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'welcome-bootstrap-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('welcome-session-bootstrap', () => {
  it('defines WELCOME_SDK_PROBE_ORDER in expected order (excluding OpenCode fallback and OpenClaw)', () => {
    expect([...WELCOME_SDK_PROBE_ORDER]).toEqual([
      'agy-sdk',
      'codex-sdk',
      'claude-code-sdk',
      'qoder-sdk',
      'copilot-sdk',
      'cursor-headless',
      'grok-sdk',
      'kimi-sdk',
      'muse-code-sdk',
      'hermes-acp',
      'deepseek-harness',
      'pi',
      'codebuddy-cn',
      'codebuddy-international',
      'trae-cli',
      'doubao-cli',
    ]);
    expect(WELCOME_SDK_PROBE_ORDER).not.toContain(WELCOME_FALLBACK_PROVIDER_ID);
    expect(WELCOME_SDK_PROBE_ORDER).not.toContain('openclaw');
  });

  describe('selectOpenCodeFreeModel', () => {
    it('rejects unauthenticated lists, non-opencode models, unconfirmed non-free opencode models, and never re-admits excluded IDs', () => {
      expect(selectOpenCodeFreeModel({
        isAuthenticated: false,
        models: [{ id: 'opencode/gpt-5-nano-free', name: 'Free' }],
      })).toBeNull();

      expect(selectOpenCodeFreeModel({
        isAuthenticated: true,
        models: [
          { id: 'anthropic/claude-sonnet-4-5', name: 'Claude' },
          { id: 'openai/gpt-5', name: 'GPT-5' },
        ],
        defaultModel: 'anthropic/claude-sonnet-4-5',
      })).toBeNull();

      // Unconfirmed non-free OpenCode model or excluded geo-blocked/deprecated models MUST return null.
      for (const blockedOnlyId of [
        'opencode/claude-sonnet-4-6',
        'opencode/other-zen-model',
        'opencode/beam-free',
        'opencode/inkling-2-small-free',
        'opencode/longcat-2.5-free',
      ]) {
        expect(selectOpenCodeFreeModel({
          isAuthenticated: true,
          models: [{ id: blockedOnlyId, name: blockedOnlyId }],
          defaultModel: blockedOnlyId,
        }), `only ${blockedOnlyId}`).toBeNull();
      }

      // OpenCode v1.19.6 real-device model list: never pick beam-free when big-pickle or deepseek-v4.1-flash-free exists.
      expect(selectOpenCodeFreeModel({
        isAuthenticated: true,
        models: [
          { id: 'opencode/beam-free', name: 'Beam Free' },
          { id: 'opencode/inkling-2-small-free', name: 'Inkling' },
          { id: 'opencode/longcat-2.5-free', name: 'Longcat' },
          { id: 'opencode/glm-5.3-flash-free', name: 'GLM Flash Free' },
          { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek v4.1 Flash Free' },
          { id: 'opencode/big-pickle', name: 'Big Pickle' },
        ],
        defaultModel: 'opencode/beam-free',
      })).toBe('opencode/big-pickle');

      expect(selectOpenCodeFreeModel({
        isAuthenticated: true,
        models: [
          { id: 'opencode/beam-free', name: 'Beam Free' },
          { id: 'opencode/glm-5.3-flash-free', name: 'GLM Flash Free' },
          { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek v4.1 Flash Free' },
        ],
      })).toBe('opencode/deepseek-v4.1-flash-free');

      expect(selectOpenCodeFreeModel({
        isAuthenticated: true,
        models: [
          { id: 'opencode/beam-free', name: 'Beam Free' },
          { id: 'opencode/nemotron-3.5-lightning-free', name: 'Nemotron Free' },
          { id: 'opencode/flint-40b-free', name: 'Flint Free' },
        ],
      })).toBe('opencode/nemotron-3.5-lightning-free');

      expect(selectOpenCodeFreeModel({
        isAuthenticated: true,
        models: [
          { id: 'opencode/beam-free', name: 'Beam Free' },
          { id: 'opencode/mimo-v2.6-flash-free', name: 'MiMo Free' },
          { id: 'opencode/iceman-free', name: 'Iceman Free' },
        ],
      })).toBe('opencode/mimo-v2.6-flash-free');

      // Confirmed reliable opencode/ defaultModel wins when eligible.
      expect(selectOpenCodeFreeModel({
        isAuthenticated: true,
        models: [
          { id: 'opencode/big-pickle', name: 'Big Pickle' },
          { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek v4.1 Flash Free' },
        ],
        defaultModel: 'opencode/deepseek-v4.1-flash-free',
      })).toBe('opencode/deepseek-v4.1-flash-free');
    });

    it('never creates Welcome or emits free notice when OpenCode only exposes excluded or unconfirmed non-free models', async () => {
      const stateDir = makeStateDir();
      const launchSession = vi.fn(async () => {});
      const emitTimelineNotice = vi.fn();

      const result = await maybeBootstrapWelcomeSession({
        stateDir,
        allowInTest: true,
        env: {},
        listSessions: () => [],
        detectInstalledAgents: async () => ({ 'opencode-sdk': { installed: true } }),
        ensureProviderConnected: async () => ({
          listModels: async () => ({
            isAuthenticated: true,
            defaultModel: 'opencode/claude-sonnet-4-6',
            models: [
              { id: 'opencode/claude-sonnet-4-6', name: 'Claude' },
              { id: 'opencode/beam-free', name: 'Beam Free' },
              { id: 'opencode/inkling-2-small-free', name: 'Inkling' },
              { id: 'opencode/longcat-2.5-free', name: 'Longcat' },
            ],
          }),
        }),
        launchSession,
        emitTimelineNotice,
      });

      expect(result).toEqual({ status: 'no_available_sdk' });
      expect(launchSession).not.toHaveBeenCalled();
      expect(emitTimelineNotice).not.toHaveBeenCalled();
      expect(existsSync(join(stateDir, WELCOME_SENTINEL_FILENAME))).toBe(false);
    });
  });

  it('rejects Muse static fallback catalog during Welcome probe and succeeds only with live model/list verification', async () => {
    const stateDir = makeStateDir();
    const unauthMuse = new MuseCodeSdkProvider();
    (unauthMuse as unknown as {
      spawned: { connection: { command: (method: string, params: unknown) => Promise<unknown> } };
    }).spawned = {
      connection: {
        command: async () => {
          throw new Error('not logged in');
        },
      },
    };

    // Regular model picker behavior preserved: listModels still returns static fallback + isAuthenticated: true,
    // tagged as static-fallback so Welcome probe rejects it.
    const museFallbackList = await unauthMuse.listModels(true);
    expect(museFallbackList.isAuthenticated).toBe(true);
    expect(museFallbackList.modelCatalogSource).toBe('static-fallback');

    const launchSession = vi.fn(async () => {});
    const emitTimelineNotice = vi.fn();
    const fallbackResult = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'muse-code-sdk': { installed: true },
        'opencode-sdk': { installed: true },
      }),
      ensureProviderConnected: async (id) => {
        if (id === 'muse-code-sdk') return unauthMuse;
        if (id === 'opencode-sdk') {
          return {
            listModels: async () => ({
              isAuthenticated: true,
              models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
            }),
          };
        }
        throw new Error(`unexpected provider ${id}`);
      },
      launchSession,
      emitTimelineNotice,
    });

    expect(fallbackResult).toEqual({
      status: 'created',
      sessionName: WELCOME_SESSION_NAME,
      agentType: 'opencode-sdk',
      model: 'opencode/big-pickle',
      fallbackUsed: true,
    });
    expect(emitTimelineNotice).toHaveBeenCalledTimes(1);

    // Positive control: Muse with live model/list response IS accepted directly without falling back to OpenCode.
    const liveStateDir = makeStateDir();
    const liveMuse = new MuseCodeSdkProvider();
    (liveMuse as unknown as {
      spawned: { connection: { command: (method: string, params: unknown) => Promise<unknown> } };
    }).spawned = {
      connection: {
        command: async () => ({
          models: [{ id: 'muse-spark-1.3', name: 'Muse Spark 1.3' }],
        }),
      },
    };
    const openCodeConnect = vi.fn();
    const liveResult = await maybeBootstrapWelcomeSession({
      stateDir: liveStateDir,
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'muse-code-sdk': { installed: true },
        'opencode-sdk': { installed: true },
      }),
      ensureProviderConnected: async (id) => {
        if (id === 'muse-code-sdk') return liveMuse;
        openCodeConnect(id);
        throw new Error('should not reach opencode');
      },
      launchSession: vi.fn(async () => {}),
    });

    expect(liveResult).toEqual({
      status: 'created',
      sessionName: WELCOME_SESSION_NAME,
      agentType: 'muse-code-sdk',
      model: 'muse-spark-1.3',
      fallbackUsed: false,
    });
    expect(openCodeConnect).not.toHaveBeenCalled();

    // Generic static-fallback guard also rejects any other provider tagged static-fallback (e.g. agy-acp).
    const staticProbe = await probeWelcomeSdkCandidate('agy-sdk', {
      installedAgents: { 'agy-sdk': { installed: true } },
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          modelCatalogSource: 'static-fallback',
          models: [{ id: 'claude-sonnet-4-6' }],
        }),
      }),
    });
    expect(staticProbe).toBeNull();
  });

  it('keeps welcome_opencode_free_model copy strictly single-line and low-key across all 7 locales', () => {
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'ru']) {
      const json = JSON.parse(
        readFileSync(join(process.cwd(), 'web', 'src', 'i18n', 'locales', `${locale}.json`), 'utf8'),
      ) as { chat?: { daemon_notice?: Record<string, string> } };
      const msg = json.chat?.daemon_notice?.welcome_opencode_free_model;
      expect(typeof msg).toBe('string');
      expect(msg).toContain('{{model}}');
      expect(msg).not.toMatch(/[\r\n]/);
      expect(msg).toContain('OpenCode');
      expect(msg).toContain('https://opencode.ai');
      expect(msg).not.toMatch(/Anomaly|BYOK/i);
    }
  });

  it('selects the highest-priority authenticated SDK first without connecting lower-priority SDKs or emitting OpenCode notice', async () => {
    const stateDir = makeStateDir();
    const connectCalls: string[] = [];
    const launchSession = vi.fn(async () => {});
    const emitTimelineNotice = vi.fn();
    const onSessionCreated = vi.fn(async () => {});

    const result = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      now: () => 1_700_000_000_000,
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'agy-sdk': { installed: true, authenticated: true },
        'codex-sdk': { installed: true, authenticated: true },
        'opencode-sdk': { installed: true, authenticated: true },
      }),
      ensureProviderConnected: async (id) => {
        connectCalls.push(id);
        return {
          listModels: async () => ({
            isAuthenticated: true,
            defaultModel: 'claude-opus-4-6',
            models: [{ id: 'claude-opus-4-6', name: 'Opus 4.6' }],
          }),
        };
      },
      launchSession,
      emitTimelineNotice,
      onSessionCreated,
    });

    expect(result).toEqual({
      status: 'created',
      sessionName: WELCOME_SESSION_NAME,
      agentType: 'agy-sdk',
      model: 'claude-opus-4-6',
      fallbackUsed: false,
    });
    expect(connectCalls).toEqual(['agy-sdk']);
    expect(launchSession).toHaveBeenCalledTimes(1);
    expect(launchSession).toHaveBeenCalledWith({
      name: WELCOME_SESSION_NAME,
      projectName: WELCOME_PROJECT_NAME,
      role: 'brain',
      agentType: 'agy-sdk',
      projectDir: join(stateDir, 'projects', WELCOME_PROJECT_NAME),
      fresh: true,
      label: WELCOME_SESSION_LABEL,
      requestedModel: 'claude-opus-4-6',
    });
    expect(existsSync(join(stateDir, 'projects', WELCOME_PROJECT_NAME))).toBe(true);
    expect(emitTimelineNotice).not.toHaveBeenCalled();
    expect(onSessionCreated).toHaveBeenCalledTimes(1);

    const sentinel = JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8'));
    expect(sentinel).toMatchObject({
      status: 'created',
      sessionName: WELCOME_SESSION_NAME,
      agentType: 'agy-sdk',
      model: 'claude-opus-4-6',
      fallbackUsed: false,
      at: 1_700_000_000_000,
    });
  });

  it('skips uninstalled and unauthenticated SDKs in priority order and supplies ccSessionId for claude-code-sdk', async () => {
    const stateDir = makeStateDir();
    const connectCalls: string[] = [];
    const launchSession = vi.fn(async () => {});

    const result = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'agy-sdk': { installed: false },
        'codex-sdk': { installed: true, authenticated: false },
        'claude-code-sdk': { installed: true, authenticated: true },
        'opencode-sdk': { installed: true, authenticated: true },
      }),
      ensureProviderConnected: async (id) => {
        connectCalls.push(id);
        if (id === 'codex-sdk') {
          return {
            listModels: async () => ({
              isAuthenticated: false,
              models: [],
            }),
          };
        }
        return {
          listModels: async () => ({
            isAuthenticated: true,
            defaultModel: 'claude-sonnet-4-6',
            models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }],
          }),
        };
      },
      launchSession,
    });

    expect(result).toEqual({
      status: 'created',
      sessionName: WELCOME_SESSION_NAME,
      agentType: 'claude-code-sdk',
      model: 'claude-sonnet-4-6',
      fallbackUsed: false,
    });
    expect(connectCalls).toEqual(['codex-sdk', 'claude-code-sdk']);
    expect(launchSession).toHaveBeenCalledWith(
      expect.objectContaining({
        name: WELCOME_SESSION_NAME,
        agentType: 'claude-code-sdk',
        requestedModel: 'claude-sonnet-4-6',
        ccSessionId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );
  });

  it('uses real ClaudeCodeSdkProvider.listModels() for welcome selection when authenticated and skips when unauthenticated', async () => {
    const provider = new ClaudeCodeSdkProvider();
    const authSpy = vi.spyOn(localAuthContext, 'detectLocalAuthContext');
    try {
      authSpy.mockResolvedValue({
        providerId: 'claude-code-sdk',
        authenticated: true,
        reusable: true,
        source: 'local',
      } as never);
      const authedCandidate = await probeWelcomeSdkCandidate('claude-code-sdk', {
        installedAgents: { 'claude-code-sdk': { installed: true, authenticated: true } },
        ensureProviderConnected: async () => provider,
      });
      expect(authedCandidate).toEqual({
        providerId: 'claude-code-sdk',
        model: expect.any(String),
      });

      authSpy.mockResolvedValue({
        providerId: 'claude-code-sdk',
        authenticated: false,
        reusable: false,
        reason: 'missing_credentials',
      } as never);
      const unauthedCandidate = await probeWelcomeSdkCandidate('claude-code-sdk', {
        installedAgents: { 'claude-code-sdk': { installed: true, authenticated: true } },
        ensureProviderConnected: async () => provider,
      });
      expect(unauthedCandidate).toBeNull();
    } finally {
      authSpy.mockRestore();
    }
  });

  it('falls back to OpenCode keyless free model and emits one privacy/provider daemon notice', async () => {
    const stateDir = makeStateDir();
    const launchSession = vi.fn(async () => {});
    const emitTimelineNotice = vi.fn();
    const onSessionCreated = vi.fn(async () => {});

    const result = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'agy-sdk': { installed: false },
        'codex-sdk': { installed: true },
        'opencode-sdk': { installed: true },
      }),
      ensureProviderConnected: async (id) => {
        if (id === 'codex-sdk') {
          return {
            listModels: async () => ({ isAuthenticated: false, models: [{ id: 'gpt-5', name: 'GPT-5' }] }),
          };
        }
        if (id === 'opencode-sdk') {
          return {
            listModels: async () => ({
              isAuthenticated: true,
              defaultModel: 'anthropic/claude-sonnet-4-5',
              models: [
                { id: 'anthropic/claude-sonnet-4-5', name: 'Claude' },
                { id: 'opencode/beam-free', name: 'Beam Free' },
                { id: 'opencode/big-pickle', name: 'Big Pickle' },
                { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek v4.1 Flash Free' },
              ],
            }),
          };
        }
        throw new Error(`unexpected provider ${id}`);
      },
      launchSession,
      emitTimelineNotice,
      onSessionCreated,
    });

    expect(result).toEqual({
      status: 'created',
      sessionName: WELCOME_SESSION_NAME,
      agentType: 'opencode-sdk',
      model: 'opencode/big-pickle',
      fallbackUsed: true,
    });
    expect(launchSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentType: 'opencode-sdk',
        requestedModel: 'opencode/big-pickle',
      }),
    );
    expect(emitTimelineNotice).toHaveBeenCalledTimes(1);
    expect(emitTimelineNotice).toHaveBeenCalledWith(
      WELCOME_SESSION_NAME,
      expect.objectContaining({
        streaming: false,
        memoryExcluded: true,
        noticeCode: DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL,
        noticeParams: { model: 'opencode/big-pickle' },
        text: 'Using free starter model (opencode/big-pickle, third-party service; inputs may be used to improve models) — avoid sensitive code; purchase OpenCode credits/plan at https://opencode.ai or switch to your own SDK/model below anytime.',
      }),
    );
    expect(onSessionCreated).toHaveBeenCalledTimes(1);
  });

  it('does not recreate Welcome on subsequent restarts even if Welcome session was deleted', async () => {
    const stateDir = makeStateDir();
    let sessions: Array<{ name: string }> = [];
    const launchSession = vi.fn(async () => {
      sessions.push({ name: WELCOME_SESSION_NAME });
    });

    const first = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => sessions,
      detectInstalledAgents: async () => ({ 'agy-sdk': { installed: true } }),
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          defaultModel: 'gemini-2.5-pro',
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
        }),
      }),
      launchSession,
    });
    expect(first.status).toBe('created');

    // Simulate user deleting the Welcome conversation, then daemon restarting.
    sessions = [];
    const detectAgain = vi.fn(async () => ({ 'agy-sdk': { installed: true } }));
    const second = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => sessions,
      detectInstalledAgents: detectAgain,
      launchSession,
    });

    expect(second).toEqual({ status: 'already_bootstrapped' });
    expect(detectAgain).not.toHaveBeenCalled();
    expect(launchSession).toHaveBeenCalledTimes(1);
  });

  it('writes skipped sentinel and never creates Welcome when existing sessions are already present', async () => {
    const stateDir = makeStateDir();
    const detectInstalledAgents = vi.fn(async () => ({ 'agy-sdk': { installed: true } }));
    const launchSession = vi.fn(async () => {});

    const result = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => [{ name: 'deck_existing_brain' }],
      detectInstalledAgents,
      launchSession,
    });

    expect(result).toEqual({ status: 'skipped_existing_sessions' });
    expect(detectInstalledAgents).not.toHaveBeenCalled();
    expect(launchSession).not.toHaveBeenCalled();

    const sentinel = JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8'));
    expect(sentinel.status).toBe('skipped_existing_sessions');
  });

  it('persists skipped_existing_sessions sentinel when applied remote snapshot has nonzero main or sub-sessions even with empty local store', async () => {
    for (const remoteCounts of [
      { remoteSessionCount: 1, remoteSubSessionCount: 0 },
      { remoteSessionCount: 0, remoteSubSessionCount: 1 },
    ]) {
      const stateDir = makeStateDir();
      const detectInstalledAgents = vi.fn(async () => ({ 'agy-sdk': { installed: true } }));
      const launchSession = vi.fn(async () => {});

      // Empty local listSessions(), but remote applied snapshot proves existing history (e.g. stopped remote session or remote sub-session).
      const first = await maybeBootstrapWelcomeSession({
        stateDir,
        allowInTest: true,
        env: {},
        hasWorkerCreds: true,
        workerSyncOutcome: { status: 'applied', ...remoteCounts },
        listSessions: () => [],
        detectInstalledAgents,
        launchSession,
      });

      expect(first).toEqual({ status: 'skipped_existing_sessions' });
      expect(detectInstalledAgents).not.toHaveBeenCalled();
      expect(launchSession).not.toHaveBeenCalled();
      const sentinel = JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8'));
      expect(sentinel.status).toBe('skipped_existing_sessions');

      // Even if remote history is deleted before the next restart and applied returns 0, sentinel blocks surprise Welcome creation.
      const second = await maybeBootstrapWelcomeSession({
        stateDir,
        allowInTest: true,
        env: {},
        hasWorkerCreds: true,
        workerSyncOutcome: { status: 'applied', remoteSessionCount: 0, remoteSubSessionCount: 0 },
        listSessions: () => [],
        detectInstalledAgents,
        launchSession,
      });
      expect(second).toEqual({ status: 'already_bootstrapped' });
      expect(detectInstalledAgents).not.toHaveBeenCalled();
      expect(launchSession).not.toHaveBeenCalled();
    }
  });

  it('defers while worker sync has not yet returned applied, then bootstraps once clean 0-session sync applies', async () => {
    const stateDir = makeStateDir();
    const launchSession = vi.fn(async () => {});

    // Startup before worker sync or after retryable failure must defer WITHOUT writing sentinel.
    const deferred = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'retryable' },
      listSessions: () => [],
      launchSession,
    });
    expect(deferred).toEqual({ status: 'deferred_worker_sync' });
    expect(existsSync(join(stateDir, WELCOME_SENTINEL_FILENAME))).toBe(false);

    // Clean 0-session worker sync triggers Welcome creation.
    const created = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'applied', remoteSessionCount: 0, remoteSubSessionCount: 0 },
      listSessions: () => [],
      detectInstalledAgents: async () => ({ 'codex-sdk': { installed: true } }),
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          defaultModel: 'gpt-5.4',
          models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        }),
      }),
      launchSession,
    });
    expect(created).toMatchObject({ status: 'created', agentType: 'codex-sdk', model: 'gpt-5.4' });
  });

  it('handles hung/throwing probes via bounded timeout and returns no_available_sdk cleanly when nothing is usable', async () => {
    const stateDir = makeStateDir();
    const launchSession = vi.fn(async () => {});

    const hungProbe = await probeWelcomeSdkCandidate('agy-sdk', {
      installedAgents: { 'agy-sdk': { installed: true } },
      timeoutMs: 25,
      ensureProviderConnected: async () => ({
        listModels: () => new Promise(() => {}),
      }),
    });
    expect(hungProbe).toBeNull();

    const result = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: { IMCODES_SKIP_OPENCODE: '1' },
      probeTimeoutMs: 25,
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'agy-sdk': { installed: true },
        'opencode-sdk': { installed: false },
      }),
      ensureProviderConnected: async () => {
        throw new Error('connect exploded');
      },
      launchSession,
    });

    expect(result).toEqual({ status: 'no_available_sdk' });
    expect(launchSession).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir, WELCOME_SENTINEL_FILENAME))).toBe(false);
  });

  it('skips in test mode by default (even when deps object is passed), honors IMCODES_SKIP_WELCOME_SESSION=1, and guards concurrent calls + mid-probe session arrival', async () => {
    const stateDir = makeStateDir();
    const detectInDefaultTestMode = vi.fn(async () => ({ 'agy-sdk': { installed: true } }));
    const launchInDefaultTestMode = vi.fn(async () => {});
    const defaultTestGuard = await maybeBootstrapWelcomeSession({
      stateDir,
      listSessions: () => [],
      detectInstalledAgents: detectInDefaultTestMode,
      launchSession: launchInDefaultTestMode,
    });
    expect(defaultTestGuard).toEqual({ status: 'skipped_opt_out' });
    expect(detectInDefaultTestMode).not.toHaveBeenCalled();
    expect(launchInDefaultTestMode).not.toHaveBeenCalled();

    const optOut = await maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: { IMCODES_SKIP_WELCOME_SESSION: '1' },
      listSessions: () => [],
    });
    expect(optOut).toEqual({ status: 'skipped_opt_out' });

    // Concurrent calls share single-flight execution; mid-probe session arrival aborts creation.
    let sessions: Array<{ name: string }> = [];
    let resolveProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { resolveProbe = resolve; });
    const ensureConnected = vi.fn(async () => {
      await probeGate;
      return {
        listModels: async () => ({
          isAuthenticated: true,
          defaultModel: 'gemini-2.5-pro',
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
        }),
      };
    });
    const launchSession = vi.fn(async () => {});

    const p1 = maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => sessions,
      detectInstalledAgents: async () => ({ 'agy-sdk': { installed: true } }),
      ensureProviderConnected: ensureConnected,
      launchSession,
    });
    const p2 = maybeBootstrapWelcomeSession({
      stateDir,
      allowInTest: true,
      env: {},
      listSessions: () => sessions,
      detectInstalledAgents: async () => ({ 'agy-sdk': { installed: true } }),
      ensureProviderConnected: ensureConnected,
      launchSession,
    });

    await new Promise((r) => setTimeout(r, 20));
    sessions = [{ name: 'deck_user_created_mid_probe' }];
    resolveProbe();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(ensureConnected).toHaveBeenCalledTimes(1);
    expect(r1).toEqual({ status: 'skipped_existing_sessions' });
    expect(r2).toEqual({ status: 'skipped_existing_sessions' });
    expect(launchSession).not.toHaveBeenCalled();
  });

  it('scopes welcome sentinel by serverId across rebinds and handles legacy unscoped sentinels safely', async () => {
    const stateDir = makeStateDir();
    let sessions: Array<{ name: string }> = [];
    const launchSession = vi.fn(async () => {
      sessions.push({ name: WELCOME_SESSION_NAME });
    });

    // 1) Server 1 creates Welcome and stamps serverId = 'srv-1'
    const first = await maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-1',
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'applied', remoteSessionCount: 0, remoteSubSessionCount: 0 },
      listSessions: () => sessions,
      detectInstalledAgents: async () => ({ 'agy-sdk': { installed: true } }),
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          defaultModel: 'gemini-2.5-pro',
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
        }),
      }),
      launchSession,
    });
    expect(first.status).toBe('created');
    expect(JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8')).serverId).toBe('srv-1');

    // 2) Same serverId restart after user deleted Welcome -> still already_bootstrapped
    sessions = [];
    const sameServerRestart = await maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-1',
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'applied', remoteSessionCount: 0, remoteSubSessionCount: 0 },
      listSessions: () => sessions,
      launchSession,
    });
    expect(sameServerRestart).toEqual({ status: 'already_bootstrapped' });
    expect(launchSession).toHaveBeenCalledTimes(1);

    // 3) Rebinding machine to a brand-new user/server ('srv-2') with 0 sessions creates Welcome for 'srv-2'
    const rebound = await maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-2',
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'applied', remoteSessionCount: 0, remoteSubSessionCount: 0 },
      listSessions: () => sessions,
      detectInstalledAgents: async () => ({ 'codex-sdk': { installed: true } }),
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          defaultModel: 'gpt-5.4',
          models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        }),
      }),
      launchSession,
    });
    expect(rebound).toMatchObject({ status: 'created', agentType: 'codex-sdk', model: 'gpt-5.4' });
    expect(JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8')).serverId).toBe('srv-2');
    expect(launchSession).toHaveBeenCalledTimes(2);

    // 4) Legacy unscoped sentinel (no serverId): blocks when remote sessions > 0, but bootstraps fresh 0-session bound server
    const legacyDir = makeStateDir();
    writeFileSync(join(legacyDir, WELCOME_SENTINEL_FILENAME), JSON.stringify({ status: 'created', at: 100 }));
    const legacyWithRemote = await maybeBootstrapWelcomeSession({
      stateDir: legacyDir,
      serverId: 'srv-legacy-existing',
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'applied', remoteSessionCount: 1, remoteSubSessionCount: 0 },
      listSessions: () => [],
      launchSession,
    });
    expect(legacyWithRemote).toEqual({ status: 'already_bootstrapped' });

    const legacyDeferred = await maybeBootstrapWelcomeSession({
      stateDir: legacyDir,
      serverId: 'srv-legacy-fresh',
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'retryable' },
      listSessions: () => [],
      launchSession,
    });
    expect(legacyDeferred).toEqual({ status: 'deferred_worker_sync' });

    const legacyFresh = await maybeBootstrapWelcomeSession({
      stateDir: legacyDir,
      serverId: 'srv-legacy-fresh',
      allowInTest: true,
      env: {},
      hasWorkerCreds: true,
      workerSyncOutcome: { status: 'applied', remoteSessionCount: 0, remoteSubSessionCount: 0 },
      listSessions: () => [],
      detectInstalledAgents: async () => ({ 'agy-sdk': { installed: true } }),
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          defaultModel: 'gemini-2.5-pro',
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
        }),
      }),
      launchSession,
    });
    expect(legacyFresh).toMatchObject({ status: 'created', agentType: 'agy-sdk' });
    expect(JSON.parse(readFileSync(join(legacyDir, WELCOME_SENTINEL_FILENAME), 'utf8')).serverId).toBe('srv-legacy-fresh');
  });

  it('triggers non-blocking single-flight background OpenCode install, refreshes availability, uses 30s fallback timeout, and respects IMCODES_SKIP_OPENCODE & offline failures', async () => {
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBe(12_000);
    expect(DEFAULT_FALLBACK_PROBE_TIMEOUT_MS).toBe(30_000);

    // 1) IMCODES_SKIP_OPENCODE=1 prevents background install attempts
    const skipDir = makeStateDir();
    const skippedInstall = vi.fn(async () => ({ status: 'installed' }));
    const skippedRes = await maybeBootstrapWelcomeSession({
      stateDir: skipDir,
      serverId: 'srv-skip-oc',
      allowInTest: true,
      env: { IMCODES_SKIP_OPENCODE: '1' },
      listSessions: () => [],
      detectInstalledAgents: async () => ({ 'opencode-sdk': { installed: false } }),
      installOpenCodeCli: skippedInstall,
      launchSession: vi.fn(async () => {}),
    });
    expect(skippedRes).toEqual({ status: 'no_available_sdk' });
    expect(skippedInstall).not.toHaveBeenCalled();

    // 2) Slow/non-resolving installOpenCodeCli MUST NOT block maybeBootstrapWelcomeSession; single-flight prevents duplicate installs;
    // resolving install asynchronously refreshes availability, probes OpenCode with fallback timeout, creates Welcome, and notifies callbacks.
    const stateDir = makeStateDir();
    let openCodeInstalled = false;
    let resolveInstall!: (v: { status: string; path?: string }) => void;
    const installGate = new Promise<{ status: string; path?: string }>((resolve) => {
      resolveInstall = resolve;
    });
    const installMock = vi.fn(async () => await installGate);
    const onAgentsRefreshed = vi.fn();
    const onSessionCreated = vi.fn();
    const emitTimelineNotice = vi.fn();
    const launchSession = vi.fn(async () => {});
    let resolveBgDone!: () => void;
    const bgDone = new Promise<void>((resolve) => { resolveBgDone = resolve; });

    const startedAt = Date.now();
    const firstCall = await maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-bg-oc',
      allowInTest: true,
      env: {},
      probeTimeoutMs: 15,
      fallbackProbeTimeoutMs: 150,
      cliInstallWaitMs: 0,
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'codex-sdk': { installed: false },
        'opencode-sdk': { installed: openCodeInstalled },
      }),
      installOpenCodeCli: installMock,
      onAgentsRefreshed,
      onBackgroundBootstrapResult: () => { resolveBgDone(); },
      ensureProviderConnected: async (id) => {
        if (id === 'opencode-sdk') {
          return {
            listModels: async () => {
              // Slower than primary probeTimeoutMs (15ms) to prove fallbackProbeTimeoutMs (150ms) is used for OpenCode
              await new Promise((r) => setTimeout(r, 30));
              return {
                isAuthenticated: true,
                models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
              };
            },
          };
        }
        throw new Error(`unexpected ${id}`);
      },
      launchSession,
      emitTimelineNotice,
      onSessionCreated,
    });
    expect(Date.now() - startedAt).toBeLessThan(100);
    expect(firstCall).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
    expect(installMock).toHaveBeenCalledTimes(1);

    // Second trigger while background install is still running MUST NOT block or launch duplicate install
    const secondCall = await maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-bg-oc',
      allowInTest: true,
      env: {},
      cliInstallWaitMs: 0,
      listSessions: () => [],
      detectInstalledAgents: async () => ({ 'opencode-sdk': { installed: false } }),
      installOpenCodeCli: installMock,
      launchSession,
    });
    expect(secondCall).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
    expect(installMock).toHaveBeenCalledTimes(1);

    // Finish background install -> availability refresh -> fallback probe -> Welcome session created!
    openCodeInstalled = true;
    resolveInstall({ status: 'installed', path: '/home/u/.opencode/bin/opencode' });
    await bgDone;

    expect(onAgentsRefreshed).toHaveBeenCalledWith(
      expect.objectContaining({ 'opencode-sdk': { installed: true } }),
      expect.any(Number),
    );
    expect(launchSession).toHaveBeenCalledWith(
      expect.objectContaining({
        name: WELCOME_SESSION_NAME,
        agentType: 'opencode-sdk',
        requestedModel: 'opencode/big-pickle',
      }),
    );
    expect(emitTimelineNotice).toHaveBeenCalledTimes(1);
    expect(onSessionCreated).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8')).serverId).toBe('srv-bg-oc');

    // 3) Offline install failure (even fast failure completing mid-probe) fails soft without crashing or writing sentinel
    const offlineDir = makeStateDir();
    let resolveOfflineBg!: () => void;
    const offlineBgPromise = new Promise<void>((resolve) => { resolveOfflineBg = resolve; });
    const offlineInstall = vi.fn(async () => {
      try {
        return { status: 'failed', reason: 'network_error' };
      } finally {
        queueMicrotask(resolveOfflineBg);
      }
    });
    const offlineRes = await maybeBootstrapWelcomeSession({
      stateDir: offlineDir,
      serverId: 'srv-offline',
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({ 'opencode-sdk': { installed: false } }),
      installOpenCodeCli: offlineInstall,
      launchSession: vi.fn(async () => {}),
    });
    expect(offlineRes).toEqual({ status: 'no_available_sdk' });
    await offlineBgPromise;
    await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(join(offlineDir, WELCOME_SENTINEL_FILENAME))).toBe(false);
  });

  it('drains concurrent stale bootstrap in-flight when background install completes so refreshed OpenCode snapshot still probes and creates Welcome once', async () => {
    const stateDir = makeStateDir();
    let openCodeInstalled = false;
    let resolveStalePrimaryProbe!: () => void;
    const stalePrimaryProbeGate = new Promise<void>((resolve) => {
      resolveStalePrimaryProbe = resolve;
    });
    let resolveInstall!: (v: { status: string; path?: string }) => void;
    const installGate = new Promise<{ status: string; path?: string }>((resolve) => {
      resolveInstall = resolve;
    });
    let bgDoneResolve!: () => void;
    const bgDone = new Promise<void>((resolve) => { bgDoneResolve = resolve; });

    let primaryProbeCalls = 0;
    let openCodeProbeCalls = 0;
    const createdSessions: Array<{ name: string }> = [];
    const launchSession = vi.fn(async () => {
      createdSessions.push({ name: WELCOME_SESSION_NAME });
    });

    // 1) Initial startup call sees primary unauthenticated & OpenCode missing -> starts background install and returns immediately
    const startupRes = await maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-interleave',
      allowInTest: true,
      env: {},
      cliInstallWaitMs: 0,
      listSessions: () => createdSessions,
      detectInstalledAgents: async () => ({
        'codex-sdk': { installed: false },
        'opencode-sdk': { installed: openCodeInstalled },
      }),
      installOpenCodeCli: async () => await installGate,
      onBackgroundBootstrapResult: () => { bgDoneResolve(); },
      ensureProviderConnected: async (id) => {
        if (id === 'opencode-sdk') {
          openCodeProbeCalls += 1;
          return {
            listModels: async () => ({
              isAuthenticated: true,
              models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
            }),
          };
        }
        throw new Error(`unexpected ${id}`);
      },
      launchSession,
    });
    expect(startupRes).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
    expect(launchSession).not.toHaveBeenCalled();
    expect(openCodeProbeCalls).toBe(0);

    // 2) Concurrent stale bootstrap (e.g. post-sync or manual call) reads pre-install snapshot and stalls in primary SDK probe
    const staleInFlight = maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-interleave',
      allowInTest: true,
      env: {},
      listSessions: () => createdSessions,
      detectInstalledAgents: async () => ({
        'codex-sdk': { installed: true },
        'opencode-sdk': { installed: false },
      }),
      ensureProviderConnected: async (id) => {
        if (id === 'codex-sdk') {
          primaryProbeCalls += 1;
          await stalePrimaryProbeGate;
          return { listModels: async () => ({ isAuthenticated: false, models: [] }) };
        }
        throw new Error(`stale flight should not probe ${id}`);
      },
      launchSession,
    });

    // Wait briefly so staleInFlight enters singleFlightBySentinel and pauses inside codex-sdk probe
    await new Promise((r) => setTimeout(r, 15));
    expect(primaryProbeCalls).toBe(1);

    // 3) Background install finishes WHILE staleInFlight is still running in singleFlightBySentinel!
    openCodeInstalled = true;
    resolveInstall({ status: 'installed', path: '/home/u/.opencode/bin/opencode' });
    await new Promise((r) => setTimeout(r, 15));

    // Stale flight still blocked -> release it now; background callback MUST wait for it, then re-probe OpenCode once
    resolveStalePrimaryProbe();
    const staleRes = await staleInFlight;
    expect(staleRes).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });

    await bgDone;
    expect(openCodeProbeCalls).toBe(1);
    expect(launchSession).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8')).serverId).toBe('srv-interleave');
  });

  it('hands off clean no_available_sdk (without backgroundInstallActive) after background install hits transient probe or refresh errors', async () => {
    // 1) Install succeeds, follow-up OpenCode probe transiently fails -> final callback receives clean { status: 'no_available_sdk' }
    const transientDir = makeStateDir();
    let installed = false;
    const bgResults1: Array<Record<string, unknown>> = [];
    let bgDone1Resolve!: () => void;
    const bgDone1 = new Promise<void>((resolve) => { bgDone1Resolve = resolve; });

    const r1 = await maybeBootstrapWelcomeSession({
      stateDir: transientDir,
      serverId: 'srv-bg-probe-err',
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({ 'opencode-sdk': { installed } }),
      installOpenCodeCli: async () => {
        installed = true;
        return { status: 'installed', path: '/home/u/.opencode/bin/opencode' };
      },
      ensureProviderConnected: async () => {
        throw new Error('transient catalog fetch timeout');
      },
      onBackgroundBootstrapResult: (res) => {
        bgResults1.push(res as unknown as Record<string, unknown>);
        bgDone1Resolve();
      },
      launchSession: vi.fn(async () => {}),
    });
    expect(r1).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
    await bgDone1;
    expect(bgResults1).toEqual([{ status: 'no_available_sdk' }]);

    // 2) Install succeeds, detectInstalledAgents throws on refresh -> final callback STILL runs with clean { status: 'no_available_sdk' }
    const refreshErrDir = makeStateDir();
    let detectCalls = 0;
    const bgResults2: Array<Record<string, unknown>> = [];
    let bgDone2Resolve!: () => void;
    const bgDone2 = new Promise<void>((resolve) => { bgDone2Resolve = resolve; });

    const r2 = await maybeBootstrapWelcomeSession({
      stateDir: refreshErrDir,
      serverId: 'srv-bg-refresh-err',
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => {
        detectCalls += 1;
        if (detectCalls === 1) return { 'opencode-sdk': { installed: false } };
        throw new Error('transient detect refresh error');
      },
      installOpenCodeCli: async () => ({ status: 'installed', path: '/home/u/.opencode/bin/opencode' }),
      onBackgroundBootstrapResult: (res) => {
        bgResults2.push(res as unknown as Record<string, unknown>);
        bgDone2Resolve();
      },
      launchSession: vi.fn(async () => {}),
    });
    expect(r2).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
    await bgDone2;
    expect(bgResults2).toEqual([{ status: 'no_available_sdk' }]);
  });

  it('schedules background OpenCode CLI install on Node >= 24 when embedded opencode-sdk reports installed=true but no opencode CLI binary exists on disk (both fallback & primary paths), and disconnects timed-out probes', async () => {
    const stateDir = makeStateDir();
    let resolveBg!: () => void;
    const bgDone = new Promise<void>((resolve) => { resolveBg = resolve; });
    const installOpenCodeCli = vi.fn(async () => ({ status: 'installed', path: '/home/u/.opencode/bin/opencode' }));
    const launchSession = vi.fn(async () => {});
    const emitTimelineNotice = vi.fn();

    // Case 1: Node >= 24 reports opencode-sdk installed=true (via embedded SDK), yet hasOpenCodeCliBinary() is false ->
    // MUST still schedule background installOpenCodeCli while embedded opencode-sdk proceeds to create Welcome!
    const embeddedRes = await maybeBootstrapWelcomeSession({
      stateDir,
      serverId: 'srv-node24-no-cli',
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'codex-sdk': { installed: false },
        'opencode-sdk': { installed: true },
      }),
      hasOpenCodeCliBinary: async () => false,
      installOpenCodeCli,
      onBackgroundBootstrapResult: () => { resolveBg(); },
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
        }),
      }),
      launchSession,
      emitTimelineNotice,
    });
    expect(embeddedRes).toMatchObject({
      status: 'created',
      agentType: 'opencode-sdk',
      model: 'opencode/big-pickle',
      fallbackUsed: true,
    });
    await bgDone;
    expect(installOpenCodeCli).toHaveBeenCalledTimes(1);
    expect(launchSession).toHaveBeenCalledTimes(1);

    // Case 2: IMCODES_SKIP_OPENCODE=1 suppresses background install even when hasOpenCodeCliBinary=false
    const skipDir = makeStateDir();
    const skipInstall = vi.fn(async () => ({ status: 'installed' }));
    const skipRes = await maybeBootstrapWelcomeSession({
      stateDir: skipDir,
      serverId: 'srv-skip-node24',
      allowInTest: true,
      env: { IMCODES_SKIP_OPENCODE: '1' },
      listSessions: () => [],
      detectInstalledAgents: async () => ({ 'opencode-sdk': { installed: true } }),
      hasOpenCodeCliBinary: async () => false,
      installOpenCodeCli: skipInstall,
      ensureProviderConnected: async () => ({
        listModels: async () => ({ isAuthenticated: false, models: [] }),
      }),
      launchSession: vi.fn(async () => {}),
    });
    expect(skipRes).toEqual({ status: 'no_available_sdk' });
    expect(skipInstall).not.toHaveBeenCalled();

    // Case 3: When primary SDK succeeds AND no opencode CLI exists on disk, background installOpenCodeCli still runs once
    // on fresh bootstrap, while Welcome is created immediately with the primary SDK and sentinel blocks duplicates.
    const primaryDir = makeStateDir();
    let resolveBgPrimary!: () => void;
    const bgPrimaryDone = new Promise<void>((resolve) => { resolveBgPrimary = resolve; });
    const installPrimaryMock = vi.fn(async () => ({ status: 'installed', path: '/home/u/.opencode/bin/opencode' }));
    const launchPrimary = vi.fn(async () => {});
    const primaryRes = await maybeBootstrapWelcomeSession({
      stateDir: primaryDir,
      serverId: 'srv-primary-with-bg-oc',
      allowInTest: true,
      env: {},
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'codex-sdk': { installed: true },
        'opencode-sdk': { installed: true },
      }),
      hasOpenCodeCliBinary: async () => false,
      installOpenCodeCli: installPrimaryMock,
      onBackgroundBootstrapResult: () => { resolveBgPrimary(); },
      ensureProviderConnected: async () => ({
        listModels: async () => ({
          isAuthenticated: true,
          defaultModel: 'gpt-5.4',
          models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        }),
      }),
      launchSession: launchPrimary,
    });
    await bgPrimaryDone;
    expect(installPrimaryMock).toHaveBeenCalledTimes(1);
    expect(launchPrimary).toHaveBeenCalledTimes(1);
    expect(primaryRes).toMatchObject({ status: 'created', agentType: 'codex-sdk', model: 'gpt-5.4' });

    // Also verify real resolveOpenCodeCliAsyncForSdk resolves null in an isolated empty HOME/PATH without system fallback
    const { resolveOpenCodeCliAsyncForSdk } = await import('../../src/agent/providers/opencode-cli.js');
    const emptyHome = makeStateDir();
    await expect(resolveOpenCodeCliAsyncForSdk({
      env: { HOME: emptyHome, PATH: '' },
      homeDir: emptyHome,
      includeSystemFallback: false,
      isExecutableFile: async () => false,
    })).resolves.toBeNull();

    // Case 4: probeWelcomeSdkCandidate disconnects timed-out provider cleanly and bounds cleanup timeout
    const disconnectSpy = vi.fn(async () => {});
    const timedOutProbe = await probeWelcomeSdkCandidate('opencode-sdk', {
      installedAgents: { 'opencode-sdk': { installed: true } },
      timeoutMs: 20,
      ensureProviderConnected: async () => ({
        listModels: () => new Promise(() => {}),
      }),
      disconnectProvider: disconnectSpy,
    });
    expect(timedOutProbe).toBeNull();
    expect(disconnectSpy).toHaveBeenCalledWith('opencode-sdk');

    // Hung disconnectProvider itself must be bounded by cleanupTimeoutMs so Welcome never blocks indefinitely
    const tCleanup = Date.now();
    const boundedCleanupProbe = await probeWelcomeSdkCandidate('opencode-sdk', {
      installedAgents: { 'opencode-sdk': { installed: true } },
      timeoutMs: 15,
      cleanupTimeoutMs: 30,
      ensureProviderConnected: async () => ({
        listModels: () => new Promise(() => {}),
      }),
      disconnectProvider: () => new Promise(() => {}),
    });
    expect(boundedCleanupProbe).toBeNull();
    expect(Date.now() - tCleanup).toBeLessThan(1_000);
  });

  it('provider-registry probe cancellation unblocks hung connect, keeps cleanup bounded, and never retires shared/replaced session providers', async () => {
    const providerRegistry = await import('../../src/agent/provider-registry.js');
    const { openCodeSdkRuntimeHooks } = await import('../../src/agent/providers/opencode-sdk.js');
    const { openCodeV1RuntimeHooks, resetOpenCodeCliCache } = await import('../../src/agent/providers/opencode-cli.js').then(async (cli) => ({
      ...(await import('../../src/agent/providers/opencode-v1-compat.js')),
      resetOpenCodeCliCache: cli.resetOpenCodeCliCache,
    }));

    const savedSdkStart = openCodeSdkRuntimeHooks.start;
    const savedV1Start = openCodeV1RuntimeHooks.start;
    const savedTransport = process.env.IMCODES_OPENCODE_TRANSPORT;
    process.env.IMCODES_OPENCODE_TRANSPORT = 'embedded';
    resetOpenCodeCliCache();

    const makeMockRuntime = (port: number, opts?: { hangList?: boolean; blockStart?: boolean; onListStarted?: () => void }) => {
      const serverClose = vi.fn(async () => {});
      let resolveStart!: (val: any) => void;
      const startGate = new Promise<any>((resolve) => { resolveStart = resolve; });
      const runtime = {
        client: {
          provider: {
            list: vi.fn(() => {
              opts?.onListStarted?.();
              return opts?.hangList
                ? new Promise(() => {})
                : Promise.resolve({ data: [{ id: 'opencode', name: 'OpenCode', activation: 'enabled' }] });
            }),
          },
          model: {
            list: vi.fn(() => {
              opts?.onListStarted?.();
              return opts?.hangList
                ? new Promise(() => {})
                : Promise.resolve({ data: [{ providerID: 'opencode', modelID: 'big-pickle', name: 'Big Pickle', enabled: true, type: 'chat' }] });
            }),
            default: vi.fn(async () => ({ data: { providerID: 'opencode', modelID: 'big-pickle' } })),
          },
          event: { subscribe: vi.fn(async () => ({ stream: (async function* () {})() })) },
        } as any,
        server: { url: `http://127.0.0.1:${port}`, close: serverClose },
      };
      return { runtime, serverClose, startGate, resolveStart: () => resolveStart(runtime) };
    };

    try {
      await providerRegistry.disconnectAll();

      // 1) Hung connect during probe: timeout aborts sole-owned connect cleanly without wedging future real user sessions
      const hungConnect = makeMockRuntime(42181);
      let connectAborted = false;
      openCodeSdkRuntimeHooks.start = vi.fn((startOpts) => new Promise((_resolve, reject) => {
        startOpts.signal.addEventListener('abort', () => {
          connectAborted = true;
          reject(new Error('probe connect aborted'));
        }, { once: true });
      }));
      const tHungConnect = Date.now();
      const connectTimeoutRes = await probeWelcomeSdkCandidate('opencode-sdk', {
        installedAgents: { 'opencode-sdk': { installed: true } },
        timeoutMs: 25,
        cleanupTimeoutMs: 40,
        ensureProviderConnected: (id, cfg, opts) => providerRegistry.ensureProviderConnected(id, cfg, { ...opts, probe: true }),
        disconnectOwnedProvider: (id, provider) => providerRegistry.disconnectOwnedProbeProvider(id, provider),
      });
      expect(connectTimeoutRes).toBeNull();
      expect(Date.now() - tHungConnect).toBeLessThan(1_000);
      expect(connectAborted).toBe(true);
      expect(providerRegistry.getProvider('opencode-sdk')).toBeUndefined();

      // Subsequent real user connect must succeed cleanly once hung probe was cancelled
      const healthyAfterAbort = makeMockRuntime(42182);
      openCodeSdkRuntimeHooks.start = vi.fn(async () => healthyAfterAbort.runtime);
      const recoveredUser = await providerRegistry.ensureProviderConnected('opencode-sdk', {});
      expect(providerRegistry.getProvider('opencode-sdk')).toBe(recoveredUser);
      await providerRegistry.disconnectAll();
      expect(healthyAfterAbort.serverClose).toHaveBeenCalledTimes(1);

      // 2) Concurrent real user session joins DURING probe listModels -> probe timeout MUST NOT disconnect shared instance!
      let notifyListStarted!: () => void;
      const listStarted = new Promise<void>((resolve) => { notifyListStarted = resolve; });
      const sharedRuntime = makeMockRuntime(42183, { hangList: true, onListStarted: notifyListStarted });
      openCodeSdkRuntimeHooks.start = vi.fn(async () => sharedRuntime.runtime);
      const probePromise = probeWelcomeSdkCandidate('opencode-sdk', {
        installedAgents: { 'opencode-sdk': { installed: true } },
        timeoutMs: 250,
        cleanupTimeoutMs: 50,
        ensureProviderConnected: (id, cfg, opts) => providerRegistry.ensureProviderConnected(id, cfg, { ...opts, probe: true }),
        disconnectOwnedProvider: (id, provider) => providerRegistry.disconnectOwnedProbeProvider(id, provider),
      });
      await listStarted;
      expect(providerRegistry.getProvider('opencode-sdk')).toBeDefined();
      const concurrentUserProvider = await providerRegistry.ensureProviderConnected('opencode-sdk', {});
      expect(await probePromise).toBeNull();
      // Shared instance MUST remain connected & live for the real user session
      expect(providerRegistry.getProvider('opencode-sdk')).toBe(concurrentUserProvider);
      expect(sharedRuntime.serverClose).not.toHaveBeenCalled();

      // 3) Probe timeout on a sole-owned (non-shared) instance whose listModels hangs cleanly disconnects it and unblocks
      await providerRegistry.disconnectAll();
      expect(sharedRuntime.serverClose).toHaveBeenCalledTimes(1);

      const soleHungRuntime = makeMockRuntime(42184, { hangList: true });
      openCodeSdkRuntimeHooks.start = vi.fn(async () => soleHungRuntime.runtime);
      const soleTimeoutRes = await probeWelcomeSdkCandidate('opencode-sdk', {
        installedAgents: { 'opencode-sdk': { installed: true } },
        timeoutMs: 25,
        cleanupTimeoutMs: 50,
        ensureProviderConnected: (id, cfg, opts) => providerRegistry.ensureProviderConnected(id, cfg, { ...opts, probe: true }),
        disconnectOwnedProvider: (id, provider) => providerRegistry.disconnectOwnedProbeProvider(id, provider),
      });
      expect(soleTimeoutRes).toBeNull();
      expect(soleHungRuntime.serverClose).toHaveBeenCalledTimes(1);
      expect(providerRegistry.getProvider('opencode-sdk')).toBeUndefined();

      // 4) disconnectOwnedProbeProvider does NOT retire a newer instance replaced via connectProvider
      const oldRuntime = makeMockRuntime(42185);
      openCodeSdkRuntimeHooks.start = vi.fn(async () => oldRuntime.runtime);
      const oldInstance = await providerRegistry.ensureProviderConnected('opencode-sdk', {}, { probe: true });
      const newRuntime = makeMockRuntime(42186);
      openCodeSdkRuntimeHooks.start = vi.fn(async () => newRuntime.runtime);
      await providerRegistry.connectProvider('opencode-sdk', {});
      const replacementInstance = providerRegistry.getProvider('opencode-sdk');
      expect(replacementInstance).not.toBe(oldInstance);
      await providerRegistry.disconnectOwnedProbeProvider('opencode-sdk', oldInstance);
      expect(providerRegistry.getProvider('opencode-sdk')).toBe(replacementInstance);
      expect(newRuntime.serverClose).not.toHaveBeenCalled();
      expect(hungConnect.serverClose).not.toHaveBeenCalled();
      await providerRegistry.disconnectAll();

      // 5) Hung close gate on timed-out probe instance MUST release runSerialized within cleanupTimeoutMs
      // so subsequent real ensureProviderConnected proceeds immediately, and late gate release cannot clobber replacement!
      let releaseOldCloseGate!: () => void;
      const oldCloseGate = new Promise<void>((resolve) => { releaseOldCloseGate = resolve; });
      const hungCloseRuntime = {
        client: {
          provider: { list: vi.fn(() => new Promise(() => {})) },
          model: { list: vi.fn(() => new Promise(() => {})), default: vi.fn(async () => ({ data: null })) },
          event: { subscribe: vi.fn(async () => ({ stream: (async function* () {})() })) },
        } as any,
        server: {
          url: 'http://127.0.0.1:42187',
          close: vi.fn(async () => oldCloseGate),
        },
      };
      openCodeSdkRuntimeHooks.start = vi.fn(async () => hungCloseRuntime);

      const tHungClose = Date.now();
      const timedOutWithHungClose = await probeWelcomeSdkCandidate('opencode-sdk', {
        installedAgents: { 'opencode-sdk': { installed: true } },
        timeoutMs: 20,
        cleanupTimeoutMs: 25,
        ensureProviderConnected: (id, cfg, opts) => providerRegistry.ensureProviderConnected(id, cfg, { ...opts, probe: true }),
        disconnectOwnedProvider: (id, provider, cleanupMs) => providerRegistry.disconnectOwnedProbeProvider(id, provider, cleanupMs),
      });
      expect(timedOutWithHungClose).toBeNull();
      expect(Date.now() - tHungClose).toBeLessThan(150);

      // Even while oldCloseGate is STILL hanging, a real user ensureProviderConnected MUST connect replacement runtime immediately
      const freshAfterHungClose = makeMockRuntime(42188);
      const replacementStartSpy = vi.fn(async () => freshAfterHungClose.runtime);
      openCodeSdkRuntimeHooks.start = replacementStartSpy;
      const tReplacement = Date.now();
      const replacementUserProvider = await providerRegistry.ensureProviderConnected('opencode-sdk', {});
      expect(Date.now() - tReplacement).toBeLessThan(150);
      expect(replacementStartSpy).toHaveBeenCalledTimes(1);
      expect(providerRegistry.getProvider('opencode-sdk')).toBe(replacementUserProvider);

      // Now release the old close gate and flush microtasks: replacement instance MUST remain live and untouched
      releaseOldCloseGate();
      await new Promise((r) => setTimeout(r, 20));
      expect(providerRegistry.getProvider('opencode-sdk')).toBe(replacementUserProvider);
      expect(freshAfterHungClose.serverClose).not.toHaveBeenCalled();
      await providerRegistry.disconnectAll();
    } finally {
      await providerRegistry.disconnectAll().catch(() => {});
      openCodeSdkRuntimeHooks.start = savedSdkStart;
      openCodeV1RuntimeHooks.start = savedV1Start;
      if (savedTransport !== undefined) process.env.IMCODES_OPENCODE_TRANSPORT = savedTransport;
      else delete process.env.IMCODES_OPENCODE_TRANSPORT;
      resetOpenCodeCliCache();
    }
  });

  it('waits (bounded) for installOpenCodeCli before probing opencode-sdk when no primary SDK is available, and falls back only on timeout or failure', async () => {
    expect(DEFAULT_CLI_INSTALL_WAIT_MS).toBe(45_000);

    // 1) Install succeeds within wait window -> opencode-sdk is probed AFTER install completes & refreshOpenCodeTransport runs (never embedded first)
    const waitDir = makeStateDir();
    const events: string[] = [];
    let cliInstalled = false;
    let resolveBgWait!: () => void;
    const bgWaitDone = new Promise<void>((resolve) => { resolveBgWait = resolve; });
    const launchCliWelcome = vi.fn(async () => {
      events.push(`launch:${cliInstalled ? 'cli' : 'embedded'}`);
    });

    const waitRes = await maybeBootstrapWelcomeSession({
      stateDir: waitDir,
      serverId: 'srv-wait-cli',
      allowInTest: true,
      env: {},
      cliInstallWaitMs: 500,
      listSessions: () => [],
      detectInstalledAgents: async () => {
        events.push(`detect:${cliInstalled ? 'cli' : 'embedded-only'}`);
        return {
          'codex-sdk': { installed: false },
          'opencode-sdk': { installed: true },
        };
      },
      hasOpenCodeCliBinary: async () => cliInstalled,
      installOpenCodeCli: async () => {
        events.push('install:start');
        await new Promise((r) => setTimeout(r, 20));
        cliInstalled = true;
        events.push('install:done');
        return { status: 'installed', path: '/home/u/.opencode/bin/opencode' };
      },
      refreshOpenCodeTransport: async () => {
        events.push(`refreshTransport:${cliInstalled ? 'cli' : 'no-cli'}`);
        return true;
      },
      ensureProviderConnected: async (id) => {
        events.push(`probe:${id}:${cliInstalled ? 'cli' : 'embedded'}`);
        return {
          listModels: async () => ({
            isAuthenticated: true,
            models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
          }),
        };
      },
      launchSession: launchCliWelcome,
      emitTimelineNotice: vi.fn(),
      onBackgroundBootstrapResult: () => { resolveBgWait(); },
    });

    expect(waitRes).toMatchObject({
      status: 'created',
      agentType: 'opencode-sdk',
      model: 'opencode/big-pickle',
      fallbackUsed: true,
    });
    expect(events.slice(0, 6)).toEqual([
      'detect:embedded-only',
      'install:start',
      'install:done',
      'detect:cli',
      'refreshTransport:cli',
      'probe:opencode-sdk:cli',
    ]);
    expect(events).not.toContain('probe:opencode-sdk:embedded');
    expect(events).not.toContain('launch:embedded');
    expect(events).toContain('launch:cli');
    await bgWaitDone;

    // 2) Install times out beyond cliInstallWaitMs -> falls back softly without blocking forever
    const timeoutDir = makeStateDir();
    let releaseSlowInstall!: (v: { status: string; path?: string }) => void;
    const slowInstallGate = new Promise<{ status: string; path?: string }>((resolve) => {
      releaseSlowInstall = resolve;
    });
    let resolveTimeoutBg!: () => void;
    const timeoutBgDone = new Promise<void>((resolve) => { resolveTimeoutBg = resolve; });
    const timeoutEvents: string[] = [];
    let slowInstalled = false;

    const startedAt = Date.now();
    const timeoutRes = await maybeBootstrapWelcomeSession({
      stateDir: timeoutDir,
      serverId: 'srv-wait-timeout',
      allowInTest: true,
      env: {},
      cliInstallWaitMs: 25,
      listSessions: () => [],
      detectInstalledAgents: async () => ({
        'codex-sdk': { installed: false },
        'opencode-sdk': { installed: slowInstalled },
      }),
      hasOpenCodeCliBinary: async () => slowInstalled,
      installOpenCodeCli: async () => await slowInstallGate,
      ensureProviderConnected: async (id) => {
        timeoutEvents.push(`probe:${id}:${slowInstalled ? 'cli' : 'embedded'}`);
        return {
          listModels: async () => ({
            isAuthenticated: true,
            models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
          }),
        };
      },
      launchSession: vi.fn(async () => {
        timeoutEvents.push(`launch:${slowInstalled ? 'cli' : 'embedded'}`);
      }),
      emitTimelineNotice: vi.fn(),
      onBackgroundBootstrapResult: () => { resolveTimeoutBg(); },
    });

    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(timeoutRes).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
    expect(timeoutEvents).toEqual([]);

    // Once the slow install completes later, background task finishes creating Welcome on CLI
    slowInstalled = true;
    releaseSlowInstall({ status: 'installed', path: '/home/u/.opencode/bin/opencode' });
    await timeoutBgDone;
    expect(timeoutEvents).toEqual(['probe:opencode-sdk:cli', 'launch:cli']);
  });
});
