/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_STREAK,
  DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_TOTAL,
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
} from '@shared/supervision-config.js';
import { DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS } from '@shared/supervision-execution-pool.js';
import { CODEX_MODEL_IDS } from '../../src/shared/models/options.js';
import {
  fetchSupervisorDefaults,
  fetchSessionSupervisorDefaults,
  fetchSessionSupervisorDefaultsState,
  fetchSessionSupervisorExecutionPoolCatalog,
  patchSession,
  patchSessionSupervision,
  patchSubSession,
  saveSessionSupervisorDefaults,
  saveSessionSupervisorDefaultsState,
  saveSupervisorDefaults,
  switchExecutionPoolModels,
} from '../src/api.js';

/**
 * The pools a legacy backend+model preference migrates into.
 *
 * A preference written before execution pools existed carries only backend and
 * model, so the normalizer migrates it into a single-config primary pool and
 * marks it configured. Spelling that out here keeps the round-trip exact: the
 * browser must persist exactly what it normalized -- no field invented on the
 * way in, none dropped on the way out to the PUT body.
 */
function migratedPools(agentType: string, providerFamily: string, model: string) {
  return {
    state: 'configured',
    primaryDevelopmentPool: {
      configs: [{
        agentType,
        providerFamily,
        runtimeType: 'transport',
        model,
        capabilityId: `supervision-exec-v1:transport:${agentType}:${providerFamily}:${model}`,
      }],
      controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.primary },
    },
    economyTaskPool: {
      configs: [],
      controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.economy },
    },
  };
}

/** Asserted twice: as the resolved value AND as the persisted PUT payload. */
const EXPECTED_CLAUDE_DEFAULTS = {
  backend: 'claude-code-sdk',
  model: 'sonnet',
  timeoutMs: 30_000,
  promptVersion: 'supervision_decision_v1',
  maxAutoContinueStreak: DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_STREAK,
  maxAutoContinueTotal: DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_TOTAL,
  executionPools: migratedPools('claude-code-sdk', 'anthropic', 'sonnet'),
};

const fetchMock = vi.fn();

function jsonResponse(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

describe('supervision API helpers', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads supervisor defaults from the shared preference key', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      value: {
        backend: 'codex-sdk',
        model: CODEX_MODEL_IDS[0],
        timeoutMs: 20_000,
        promptVersion: 'custom_prompt_v1',
      },
    }));

    await expect(fetchSupervisorDefaults()).resolves.toEqual({
      backend: 'codex-sdk',
      model: CODEX_MODEL_IDS[0],
      timeoutMs: 30_000,
      promptVersion: 'custom_prompt_v1',
      maxAutoContinueStreak: DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_STREAK,
      maxAutoContinueTotal: DEFAULT_SUPERVISION_MAX_AUTO_CONTINUE_TOTAL,
      executionPools: migratedPools('codex-sdk', 'openai', CODEX_MODEL_IDS[0]),
    });

    expect(fetchMock).toHaveBeenCalledWith(
      `/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`,
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('saves normalized supervisor defaults through the shared preference key', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await expect(saveSupervisorDefaults({
      backend: 'claude-code-sdk',
      model: 'sonnet',
      timeoutMs: 15_000,
      promptVersion: 'supervision_decision_v1',
    })).resolves.toEqual(EXPECTED_CLAUDE_DEFAULTS);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/preferences/${SUPERVISION_USER_DEFAULT_PREF_KEY}`);
    expect(init.method).toBe('PUT');
    // Parse rather than string-compare: the round-trip contract is the VALUE
    // persisted, not the key order the normalizer happens to emit.
    expect(JSON.parse(String(init.body))).toEqual({ value: EXPECTED_CLAUDE_DEFAULTS });
  });

  it('loads the machine owner supervision defaults through a covered session', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      defaults: {
        backend: 'claude-code-sdk',
        model: 'MiniMax-M2.7',
        preset: 'MiniMax Owner',
        timeoutMs: 50_000,
        promptVersion: 'supervision_decision_v1',
      },
    }));

    await expect(fetchSessionSupervisorDefaults('srv owner', 'deck_proj_brain')).resolves.toEqual(expect.objectContaining({
      backend: 'claude-code-sdk',
      model: 'MiniMax-M2.7',
      preset: 'MiniMax Owner',
    }));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv%20owner/sessions/deck_proj_brain/supervision/defaults',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('loads only canonical owner execution-pool catalog rows and rejects malformed authority evidence', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      sessions: [
        {
          sessionName: 'deck_sub_cx',
          parentSession: 'deck_proj_brain',
          type: 'codex-sdk',
          runtimeType: 'transport',
          label: 'Cx',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
          ccPresetId: null,
          capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
          ownerCatalog: true,
        },
        {
          sessionName: 'deck_sub_bad',
          parentSession: 'deck_proj_brain',
          type: 'codex-sdk',
          runtimeType: 'transport',
          label: 'Bad',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
          ccPresetId: null,
          capabilityId: 'forged-capability',
          ownerCatalog: true,
        },
        {
          sessionName: 'deck_sub_unmarked',
          parentSession: 'deck_proj_brain',
          type: 'codex-sdk',
          runtimeType: 'transport',
          label: 'Unmarked',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
          ccPresetId: null,
          capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
        },
      ],
    }));

    await expect(fetchSessionSupervisorExecutionPoolCatalog('srv owner', 'deck/project brain')).resolves.toEqual([
      expect.objectContaining({ sessionName: 'deck_sub_cx', ownerCatalog: true }),
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv%20owner/sessions/deck%2Fproject%20brain/supervision/execution-pool-catalog',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('saves supervision defaults to the machine owner rather than the participant preference', async () => {
    const defaults = {
      backend: 'claude-code-sdk' as const,
      model: 'MiniMax-M2.7',
      preset: 'MiniMax Owner',
      timeoutMs: 50_000,
      promptVersion: 'supervision_decision_v1',
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, defaults }));

    await expect(saveSessionSupervisorDefaults('srv-1', 'deck_proj_brain', defaults)).resolves.toEqual(expect.objectContaining({
      backend: 'claude-code-sdk',
      model: 'MiniMax-M2.7',
      preset: 'MiniMax Owner',
    }));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv-1/sessions/deck_proj_brain/supervision/defaults',
      expect.objectContaining({ method: 'PUT' }),
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      defaults: expect.objectContaining({
        backend: 'claude-code-sdk',
        model: 'MiniMax-M2.7',
        preset: 'MiniMax Owner',
      }),
    });
  });

  it('includes transportConfig and model fields when patching sessions', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await patchSession('srv-1', 'deck_proj_brain', {
      agentType: 'codex-sdk',
      requestedModel: 'gpt-5.4',
      activeModel: 'gpt-5.4',
      effort: 'high',
      transportConfig: { supervision: { mode: 'supervised' } },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv-1/sessions/deck_proj_brain',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          agentType: 'codex-sdk',
          requestedModel: 'gpt-5.4',
          activeModel: 'gpt-5.4',
          effort: 'high',
          transportConfig: { supervision: { mode: 'supervised' } },
        }),
      }),
    );
  });

  it('includes transportConfig and model fields when patching sub-sessions', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await patchSubSession('srv-1', 'sub-1234', {
      type: 'claude-code-sdk',
      requestedModel: 'sonnet',
      activeModel: 'sonnet',
      effort: 'medium',
      transportConfig: { supervision: { mode: 'supervised_audit' } },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv-1/sub-sessions/sub-1234',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          type: 'claude-code-sdk',
          requestedModel: 'sonnet',
          activeModel: 'sonnet',
          effort: 'medium',
          transportConfig: { supervision: { mode: 'supervised_audit' } },
        }),
      }),
    );
  });

  it('patches only supervision through the covered-session endpoint', async () => {
    const transportConfig = { supervision: { mode: 'supervised' } };
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, transportConfig }));

    await expect(patchSessionSupervision('srv-1', 'deck_sub_child', {
      mode: 'supervised',
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      timeoutMs: 30_000,
      promptVersion: 'supervision_decision_v1',
    })).resolves.toEqual(transportConfig);

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv-1/sessions/deck_sub_child/supervision',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          supervision: {
            mode: 'supervised',
            backend: 'codex-sdk',
            model: 'gpt-5.4',
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
          },
        }),
      }),
    );
  });

  it('loads and saves device override state through covered-session defaults API', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      defaults: { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
      accountDefaults: { backend: 'claude-code-sdk', model: 'sonnet' },
      deviceDefaults: { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
    }));

    const loaded = await fetchSessionSupervisorDefaultsState('srv-1', 'deck_proj_brain');
    expect(loaded).toMatchObject({
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
      defaults: { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
      accountDefaults: { backend: 'claude-code-sdk', model: 'sonnet' },
      deviceDefaults: { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      defaults: { backend: 'claude-code-sdk', model: 'sonnet' },
      accountDefaults: { backend: 'claude-code-sdk', model: 'sonnet' },
      deviceDefaults: { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: false,
    }));

    const disabled = await saveSessionSupervisorDefaultsState('srv-1', 'deck_proj_brain', null, {
      deviceOverrideEnabled: false,
    });
    expect(disabled.deviceOverrideEnabled).toBe(false);
    expect(disabled.effectiveScope).toBe('account');
    expect(disabled.accountUpdateFailed).toBeUndefined();
    const [, disableInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(disableInit.body))).toEqual({ deviceOverrideEnabled: false });

    fetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      defaults: { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
      accountDefaults: { backend: 'claude-code-sdk', model: 'sonnet' },
      deviceDefaults: { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: 'Failed to update account-wide defaults; applied locally.',
    }));
    const downgraded = await saveSessionSupervisorDefaultsState(
      'srv-1',
      'deck_proj_brain',
      { backend: 'codex-sdk', model: CODEX_MODEL_IDS[0] },
      { deviceOverrideEnabled: false, scope: 'account' },
    );
    expect(downgraded).toMatchObject({
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: 'Failed to update account-wide defaults; applied locally.',
    });
  });

  it('calls POST /supervision/execution-pool/switch-models with URL-encoded server/session and request payload', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      dryRun: true,
      configUpdated: false,
      changed: true,
      updatedEntries: [],
      unchangedEntries: [],
      matchedEntries: [],
      sessionResults: [],
    }));
    const res = await switchExecutionPoolModels('srv owner', 'deck/proj brain', {
      switches: [{ pool: 'primary', role: 'executor', fromModel: 'sonnet', toModel: 'claude-opus-4-6' }],
      switchSessions: true,
      skipBusySessions: true,
      dryRun: true,
      scope: 'device',
    });
    expect(res).toMatchObject({ ok: true, dryRun: true, changed: true });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv%20owner/sessions/deck%2Fproj%20brain/supervision/execution-pool/switch-models',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          switches: [{ pool: 'primary', role: 'executor', fromModel: 'sonnet', toModel: 'claude-opus-4-6' }],
          switchSessions: true,
          skipBusySessions: true,
          dryRun: true,
          scope: 'device',
        }),
      }),
    );
  });
});
