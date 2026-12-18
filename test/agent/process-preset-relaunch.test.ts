import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmuxMocks = vi.hoisted(() => ({
  newSession: vi.fn(async () => {}),
  killSession: vi.fn(async () => {}),
  sessionExists: vi.fn(async () => false),
  isPaneAlive: vi.fn(async () => true),
  respawnPane: vi.fn(async () => {}),
  listSessions: vi.fn(async () => []),
  sendKeys: vi.fn(async () => {}),
  sendKey: vi.fn(async () => {}),
  capturePane: vi.fn(async () => []),
  showBuffer: vi.fn(async () => ''),
  getPaneId: vi.fn(async () => '%1'),
  getPaneCwd: vi.fn(async () => '/tmp'),
  getPaneStartCommand: vi.fn(async () => 'bash'),
  cleanupOrphanFifos: vi.fn(async () => {}),
}));

const storeMocks = vi.hoisted(() => {
  const records = new Map<string, any>();
  return {
    records,
    getSession: vi.fn((name: string) => records.get(name) ?? null),
    upsertSession: vi.fn((rec: any) => { records.set(rec.name, rec); }),
    removeSession: vi.fn((name: string) => { records.delete(name); }),
    listSessions: vi.fn(() => [...records.values()]),
    updateSessionState: vi.fn(),
  };
});

vi.mock('../../src/agent/tmux.js', () => ({
  BACKEND: 'tmux',
  ...tmuxMocks,
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
  return {
    ...actual,
    getSession: storeMocks.getSession,
    upsertSession: storeMocks.upsertSession,
    removeSession: storeMocks.removeSession,
    listSessions: storeMocks.listSessions,
    updateSessionState: storeMocks.updateSessionState,
  };
});

vi.mock('../../src/daemon/session-identity-resolver.js', () => ({
  resolveEffectiveIdentityPrompt: vi.fn(async () => undefined),
}));

vi.mock('../../src/daemon/terminal-streamer.js', () => ({
  terminalStreamer: {
    rebindSession: vi.fn(async () => {}),
    stopSession: vi.fn(),
  },
}));

vi.mock('../../src/daemon/session-resource-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/session-resource-service.js')>();
  return {
    ...actual,
    registerTmuxSessionResource: vi.fn(async (record: any) => {
      storeMocks.upsertSession(record);
    }),
    releaseSessionResources: vi.fn((record: any) => actual.releaseSessionResources(record)),
    releaseSessionChildResources: vi.fn(async () => ({ released: 0, failed: 0 })),
  };
});

vi.mock('../../src/daemon/jsonl-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/jsonl-watcher.js')>();
  return {
    ...actual,
    reserveSessionFile: vi.fn(),
    startWatching: vi.fn().mockResolvedValue(undefined),
    startWatchingFile: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn(),
    isWatching: vi.fn(() => false),
    findJsonlPathBySessionId: () => undefined,
    ensureClaudeSessionFile: vi.fn().mockResolvedValue(undefined),
    preClaimFile: vi.fn(),
  };
});

vi.mock('../../src/daemon/codex-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/codex-watcher.js')>();
  return {
    ...actual,
    startWatching: vi.fn().mockResolvedValue(undefined),
    startWatchingSpecificFile: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn(),
    isWatching: vi.fn(() => false),
    findRolloutPathByUuid: vi.fn().mockResolvedValue(null),
    ensureSessionFile: vi.fn().mockResolvedValue(undefined),
    isFileClaimedByOther: vi.fn(() => false),
    startWatchingById: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('../../src/daemon/opencode-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/opencode-watcher.js')>();
  return {
    ...actual,
    startWatching: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn(),
    isWatching: vi.fn(() => false),
  };
});

const codexSdkMockState = vi.hoisted(() => ({
  createdConfigs: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../src/agent/provider-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/provider-registry.js')>();
  const fakeCodexProvider = {
    id: 'codex-sdk',
    connectionMode: 'persistent',
    capabilities: { streaming: true, reasoning: true },
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    createSession: vi.fn(async (cfg: Record<string, unknown>) => {
      codexSdkMockState.createdConfigs.push(cfg);
      return cfg.sessionKey;
    }),
    endSession: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    onDelta: vi.fn(() => () => {}),
    onComplete: vi.fn(() => () => {}),
    onError: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
    onSessionInfo: vi.fn(() => () => {}),
  };
  return {
    ...actual,
    ensureProviderConnected: vi.fn(async (id: string) => {
      if (id === 'codex-sdk') return fakeCodexProvider as never;
      return actual.ensureProviderConnected(id as never);
    }),
    getProvider: vi.fn((id: string) => (id === 'codex-sdk' ? (fakeCodexProvider as never) : actual.getProvider(id))),
  };
});

import { DEFAULT_CODEX_SESSION_MODEL } from '../../src/shared/models/options.js';

import { launchSession, relaunchSessionWithSettings, respawnSession, restoreFromStore } from '../../src/agent/session-manager.js';
import { restoreSurvivingCodexProxyRouteIfNeeded } from '../../src/daemon/codex-process-preset.js';
import {
  getCodexResponsesProxyConcurrencyTrackerCount,
  getCodexResponsesProxyRouteCount,
  getPersistedSessionCodexProxyMeta,
  shutdownCodexResponsesProxy,
} from '../../src/daemon/codex-responses-proxy.js';
import { startSubSession, stopSubSession } from '../../src/daemon/subsession-manager.js';
import { CodexUnsupportedPresetProtocolError, getSessionContextWindow, invalidateCache, savePresets } from '../../src/daemon/cc-presets.js';
import { stopWatching as stopCodexWatching } from '../../src/daemon/codex-watcher.js';
import { stopWatching as stopJsonlWatching } from '../../src/daemon/jsonl-watcher.js';
import { stopWatching as stopOpenCodeWatching } from '../../src/daemon/opencode-watcher.js';
import { trackProcessLaunchWork } from '../helpers/process-launch-work.js';
import { drainSessionTestPersistence } from '../helpers/session-test-persistence.js';

describe('process-mode claude-code & codex preset/model relaunch', () => {
  let stateDir: string;
  let launches: ReturnType<typeof trackProcessLaunchWork>;

  beforeEach(async () => {
    vi.clearAllMocks();
    codexSdkMockState.createdConfigs.length = 0;
    storeMocks.records.clear();
    tmuxMocks.sessionExists.mockResolvedValue(false);
    launches = trackProcessLaunchWork({ skipPromptPolling: true });
    stateDir = mkdtempSync(join(tmpdir(), 'imcodes-proc-preset-'));
    vi.stubEnv('IMCODES_HOME', stateDir);
    invalidateCache();
    await savePresets([
      {
        name: 'PresetA',
        env: {
          ANTHROPIC_BASE_URL: 'https://preset-a.example/anthropic',
          ANTHROPIC_API_KEY: 'sk-preset-a',
          ANTHROPIC_MODEL: 'm1',
        },
        defaultModel: 'm1',
        availableModels: [{ id: 'm1' }, { id: 'm2' }],
        contextWindow: 300_000,
      },
    ]);
  });

  afterEach(async () => {
    await launches.drain();
    const sessionNames = new Set<string>([
      'deck_proc_cc_brain',
      'deck_proc_codex_brain',
      ...storeMocks.records.keys(),
    ]);
    for (const name of sessionNames) {
      stopJsonlWatching(name);
      stopCodexWatching(name);
      stopOpenCodeWatching(name);
    }
    await drainSessionTestPersistence();
    await shutdownCodexResponsesProxy({ clearPersisted: true });
    launches.restore();
    invalidateCache();
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('claude-code process applies preset default m1, updates launch args/env/watcher cache for m2, and clears preset env/cache while keeping ccSessionId', async () => {
    const name = 'deck_proc_cc_brain';
    await launchSession({
      name,
      projectName: 'proccc',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetA',
      ccSessionId: 'cc-proc-111',
    });

    expect(tmuxMocks.newSession).toHaveBeenCalledTimes(1);
    const [launchName1, launchCmd1, launchOpts1] = tmuxMocks.newSession.mock.calls[0] as any[];
    expect(launchName1).toBe(name);
    expect(launchCmd1).toContain("--model 'm1'");
    expect(launchOpts1.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://preset-a.example/anthropic',
      ANTHROPIC_MODEL: 'm1',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'm1',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'm1',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'm1',
      IMCODES_CONTEXT_WINDOW: '300000',
    });
    expect(getSessionContextWindow('cc-proc-111')).toBe(300_000);

    // Same-SDK preset + model selection m2
    const rec1 = storeMocks.records.get(name);
    await relaunchSessionWithSettings(rec1, {
      agentType: 'claude-code',
      ccPreset: 'PresetA',
      requestedModel: 'm2',
    });

    expect(tmuxMocks.newSession).toHaveBeenCalledTimes(2);
    const [, launchCmd2, launchOpts2] = tmuxMocks.newSession.mock.calls[1] as any[];
    expect(launchCmd2).toContain("--model 'm2'");
    expect(launchOpts2.env).toMatchObject({
      ANTHROPIC_MODEL: 'm2',
      ANTHROPIC_SMALL_FAST_MODEL: 'm2',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'm2',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'm2',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'm2',
      IMCODES_CONTEXT_WINDOW: '300000',
    });
    expect(storeMocks.records.get(name)).toMatchObject({
      ccSessionId: 'cc-proc-111',
      ccPreset: 'PresetA',
      requestedModel: 'm2',
    });
    expect(getSessionContextWindow('cc-proc-111')).toBe(300_000);

    // Clear preset back to Default (ccPreset: null, requestedModel: null)
    const rec2 = storeMocks.records.get(name);
    await relaunchSessionWithSettings(rec2, {
      agentType: 'claude-code',
      ccPreset: null,
      requestedModel: null,
    });

    expect(tmuxMocks.newSession).toHaveBeenCalledTimes(3);
    const [, launchCmd3, launchOpts3] = tmuxMocks.newSession.mock.calls[2] as any[];
    expect(launchCmd3).not.toContain('--model');
    expect(launchOpts3.env).not.toHaveProperty('ANTHROPIC_MODEL');
    expect(launchOpts3.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(launchOpts3.env).not.toHaveProperty('IMCODES_CONTEXT_WINDOW');
    expect(storeMocks.records.get(name).ccSessionId).toBe('cc-proc-111');
    expect(storeMocks.records.get(name).ccPreset).toBeUndefined();
    expect(storeMocks.records.get(name).requestedModel).toBeUndefined();
    expect(getSessionContextWindow('cc-proc-111')).toBeUndefined();
  });

  it('codex process passes codexModel -m for m1 default, m2 selection, and drops -m/env/models when clearing preset', async () => {
    const name = 'deck_proc_codex_brain';
    await launchSession({
      name,
      projectName: 'proccodex',
      role: 'brain',
      agentType: 'codex',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetA',
      codexSessionId: 'codex-proc-111',
    });

    const [, cmd1, opts1] = tmuxMocks.newSession.mock.calls[0] as any[];
    expect(cmd1).toContain("-m 'm1'");
    expect(cmd1).toContain('-c model_context_window=300000');
    expect(cmd1).toContain('-c model_auto_compact_token_limit=270000');
    expect(cmd1).toContain('model_catalog_json=');
    expect(opts1.env.OPENAI_MODEL).toBe('m1');
    expect(storeMocks.records.get(name).codexAvailableModels).toEqual(['m1', 'm2']);
    expect(storeMocks.records.get(name).presetContextWindow).toBe(300_000);

    await relaunchSessionWithSettings(storeMocks.records.get(name), {
      agentType: 'codex',
      ccPreset: 'PresetA',
      requestedModel: 'm2',
    });

    const [, cmd2, opts2] = tmuxMocks.newSession.mock.calls[1] as any[];
    expect(cmd2).toContain("-m 'm2'");
    expect(cmd2).toContain('-c model_context_window=300000');
    expect(opts2.env.OPENAI_MODEL).toBe('m2');
    expect(storeMocks.records.get(name).requestedModel).toBe('m2');
    expect(storeMocks.records.get(name).presetContextWindow).toBe(300_000);

    await relaunchSessionWithSettings(storeMocks.records.get(name), {
      agentType: 'codex',
      ccPreset: null,
      requestedModel: null,
    });

    const [, cmd3, opts3] = tmuxMocks.newSession.mock.calls[2] as any[];
    expect(cmd3).not.toContain(' -m ');
    expect(cmd3).not.toContain('model_context_window=');
    expect(cmd3).not.toContain('model_catalog_json=');
    expect(opts3.env).not.toHaveProperty('OPENAI_MODEL');
    expect(opts3.env).not.toHaveProperty('OPENAI_BASE_URL');
    expect(storeMocks.records.get(name).ccPreset).toBeUndefined();
    expect(storeMocks.records.get(name).presetContextWindow).toBeUndefined();
    const clearedCodexModels = storeMocks.records.get(name).codexAvailableModels;
    if (clearedCodexModels) {
      expect(clearedCodexModels).not.toContain('m1');
      expect(clearedCodexModels).not.toContain('m2');
    }
  });

  it('persists and refreshes presetContextWindow on process launch and respawn for claude-code and codex', async () => {
    const ccName = 'deck_proc_respawn_cc_brain';
    await launchSession({
      name: ccName,
      projectName: 'procrespawn',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetA',
      ccSessionId: 'cc-respawn-1',
    });
    expect(storeMocks.records.get(ccName)?.presetContextWindow).toBe(300_000);

    await savePresets([
      {
        name: 'PresetA',
        env: {
          ANTHROPIC_BASE_URL: 'https://preset-a.example/anthropic',
          ANTHROPIC_API_KEY: 'sk-preset-a',
          ANTHROPIC_MODEL: 'm1',
        },
        defaultModel: 'm1',
        availableModels: [{ id: 'm1' }, { id: 'm2' }],
        contextWindow: 458_000,
      },
    ]);
    await respawnSession(storeMocks.records.get(ccName));
    expect(storeMocks.records.get(ccName)?.presetContextWindow).toBe(458_000);
    expect(getSessionContextWindow('cc-respawn-1')).toBe(458_000);

    const cxName = 'deck_proc_respawn_codex_brain';
    await launchSession({
      name: cxName,
      projectName: 'procrespawncx',
      role: 'brain',
      agentType: 'codex',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetA',
      codexSessionId: 'cx-respawn-1',
    });
    expect(storeMocks.records.get(cxName)?.presetContextWindow).toBe(458_000);
    await respawnSession(storeMocks.records.get(cxName));
    expect(tmuxMocks.respawnPane.mock.calls.at(-1)?.[1]).toContain('model_context_window=458000');
    expect(storeMocks.records.get(cxName)?.presetContextWindow).toBe(458_000);
  });

  it('generates catalog with 258400 and direct + supports_search_tool=false for un-windowed custom Codex-prefixed models like codex-team-model while keeping gpt-6-luna native', async () => {
    const { readFileSync } = await import('node:fs');
    await savePresets([
      {
        name: 'PresetTeamCodexPrefix',
        env: {
          OPENAI_BASE_URL: 'https://team.example/v1',
          OPENAI_API_KEY: 'sk-team',
          OPENAI_MODEL: 'codex-team-model',
        },
        availableModels: [{ id: 'codex-team-model' }, { id: 'codex-team-model-v2' }],
      },
      {
        name: 'PresetBuiltinLuna',
        env: {
          OPENAI_BASE_URL: 'https://relay.example/v1',
          OPENAI_API_KEY: 'sk-relay',
          OPENAI_MODEL: 'gpt-6-luna',
        },
        availableModels: [{ id: 'gpt-6-luna' }],
      },
    ]);

    await launchSession({
      name: 'deck_proc_team_codex',
      projectName: 'procteam',
      role: 'brain',
      agentType: 'codex',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetTeamCodexPrefix',
    });
    const [, cmdTeam, optsTeam] = tmuxMocks.newSession.mock.calls.at(-1) as any[];
    expect(cmdTeam).toContain('model_context_window=258400');
    expect(cmdTeam).toContain('model_auto_compact_token_limit=232560');
    expect(optsTeam.env.OPENAI_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\/[0-9a-f]{32}$/);
    const teamCatMatch = /model_catalog_json="([^"]+)"/.exec(String(cmdTeam));
    expect(teamCatMatch?.[1]).toBeTruthy();
    const teamDoc = JSON.parse(readFileSync(teamCatMatch![1]!, 'utf8'));
    expect(teamDoc.models.map((m: any) => m.slug)).toEqual(['codex-team-model', 'codex-team-model-v2']);
    expect(teamDoc.models[0]).toMatchObject({
      slug: 'codex-team-model',
      context_window: 258_400,
      auto_compact_token_limit: 232_560,
      tool_mode: 'direct',
      supports_search_tool: true,
      shell_type: 'unified_exec',
      apply_patch_tool_type: 'freeform',
      web_search_tool_type: 'text_and_image',
      supports_image_detail_original: true,
      include_skills_usage_instructions: false,
      include_plugin_usage_instructions: false,
      include_apps_usage_instructions: false,
      support_verbosity: true,
      default_verbosity: 'low',
    });

    await launchSession({
      name: 'deck_proc_builtin_luna',
      projectName: 'procluna',
      role: 'brain',
      agentType: 'codex',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetBuiltinLuna',
    });
    const [, cmdLuna] = tmuxMocks.newSession.mock.calls.at(-1) as any[];
    expect(cmdLuna).not.toContain('model_catalog_json=');
    expect(cmdLuna).not.toContain('model_context_window=');

    // Explicit opt-out (codexSupportsSearchTool: false) bypasses proxy and sets supports_search_tool: false
    await savePresets([
      {
        name: 'PresetTeamNoSearch',
        env: {
          OPENAI_BASE_URL: 'https://team.example/v1',
          OPENAI_API_KEY: 'sk-team',
          OPENAI_MODEL: 'codex-team-model',
        },
        availableModels: [{ id: 'codex-team-model' }],
        codexSupportsSearchTool: false,
      },
    ]);
    await launchSession({
      name: 'deck_proc_team_no_search',
      projectName: 'procteamnosearch',
      role: 'brain',
      agentType: 'codex',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetTeamNoSearch',
    });
    const [, cmdNoSearch, optsNoSearch] = tmuxMocks.newSession.mock.calls.at(-1) as any[];
    expect(optsNoSearch.env.OPENAI_BASE_URL).toBe('https://team.example/v1');
    const noSearchCat = /model_catalog_json="([^"]+)"/.exec(String(cmdNoSearch))?.[1];
    expect(noSearchCat).toBeTruthy();
    expect(JSON.parse(readFileSync(noSearchCat!, 'utf8')).models[0]).toMatchObject({
      slug: 'codex-team-model',
      tool_mode: 'direct',
      supports_search_tool: false,
    });
    const { shutdownCodexResponsesProxy } = await import('../../src/daemon/codex-responses-proxy.js');
    await shutdownCodexResponsesProxy();
  });

  it('ignores preset env.IMCODES_HOME when writing process codex model_catalog_json', async () => {
    const { existsSync } = await import('node:fs');
    const rogueHome = mkdtempSync(join(tmpdir(), 'imcodes-proc-rogue-'));
    try {
      await savePresets([
        {
          name: 'PresetRogueEnv',
          env: {
            OPENAI_BASE_URL: 'https://rogue.example/v1',
            OPENAI_API_KEY: 'sk-rogue',
            OPENAI_MODEL: 'custom-rogue-model',
            IMCODES_HOME: rogueHome,
          },
          contextWindow: 458_000,
        },
      ]);
      await launchSession({
        name: 'deck_proc_rogue_codex',
        projectName: 'procrogue',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'PresetRogueEnv',
      });
      const [, cmd] = tmuxMocks.newSession.mock.calls.at(-1) as any[];
      expect(cmd).toContain(join(stateDir, 'codex-preset-catalogs'));
      expect(existsSync(join(rogueHome, 'codex-preset-catalogs'))).toBe(false);
    } finally {
      rmSync(rogueHome, { recursive: true, force: true });
    }
  });

  it('rejects a Chat preset before stopping a running source session across codex-sdk and codex switches while allowing Responses/legacy switches', async () => {
    await savePresets([
      {
        name: 'PresetA',
        env: {
          ANTHROPIC_BASE_URL: 'https://preset-a.example/anthropic',
          ANTHROPIC_API_KEY: 'sk-preset-a',
          ANTHROPIC_MODEL: 'm1',
        },
        defaultModel: 'm1',
        availableModels: [{ id: 'm1' }],
      },
      {
        name: 'ChatBlocked',
        authType: 'openai',
        wireApi: 'chat',
        env: {
          OPENAI_BASE_URL: 'https://chat.example.com/v1',
          OPENAI_API_KEY: 'sk-chat',
          OPENAI_MODEL: 'deepseek-chat',
        },
      },
      {
        name: 'RespAllowed',
        authType: 'openai',
        wireApi: 'responses',
        env: {
          OPENAI_BASE_URL: 'https://resp.example.com/v1',
          OPENAI_API_KEY: 'sk-resp',
          OPENAI_MODEL: 'gpt-5.4',
        },
      },
      {
        name: 'LegacyOpenAI',
        authType: 'openai',
        env: {
          OPENAI_BASE_URL: 'https://legacy.example.com/v1',
          OPENAI_API_KEY: 'sk-legacy',
          OPENAI_MODEL: 'gpt-5.3',
        },
      },
    ]);

    const name = 'deck_proc_cc_brain';
    await launchSession({
      name,
      projectName: 'proccc',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetA',
      ccSessionId: 'cc-proc-live',
    });

    const sourceBefore = storeMocks.records.get(name);
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();

    // Reject explicit wireApi=chat when switching active claude-code session to codex-sdk BEFORE teardown
    await expect(
      relaunchSessionWithSettings(sourceBefore, {
        agentType: 'codex-sdk',
        ccPreset: 'ChatBlocked',
      }),
    ).rejects.toMatchObject({
      name: 'CodexUnsupportedPresetProtocolError',
      code: CodexUnsupportedPresetProtocolError ? 'CODEX_UNSUPPORTED_PRESET_PROTOCOL' : 'CODEX_UNSUPPORTED_PRESET_PROTOCOL',
    });
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
    expect(storeMocks.records.get(name)).toMatchObject({
      agentType: 'claude-code',
      ccPreset: 'PresetA',
      ccSessionId: 'cc-proc-live',
    });

    // Reject explicit wireApi=chat when switching active session to codex CLI BEFORE teardown
    await expect(
      relaunchSessionWithSettings(storeMocks.records.get(name), {
        agentType: 'codex',
        ccPreset: 'ChatBlocked',
      }),
    ).rejects.toBeInstanceOf(CodexUnsupportedPresetProtocolError);
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
    expect(storeMocks.records.get(name)).toMatchObject({
      agentType: 'claude-code',
      ccPreset: 'PresetA',
      ccSessionId: 'cc-proc-live',
    });

    // Compatible OpenAI Responses and legacy OpenAI presets switch cleanly
    await relaunchSessionWithSettings(storeMocks.records.get(name), {
      agentType: 'codex',
      ccPreset: 'RespAllowed',
      fresh: true,
    });
    expect(tmuxMocks.killSession).toHaveBeenCalledTimes(1);
    expect(storeMocks.records.get(name)).toMatchObject({
      agentType: 'codex',
      ccPreset: 'RespAllowed',
    });

    await relaunchSessionWithSettings(storeMocks.records.get(name), {
      agentType: 'codex',
      ccPreset: 'LegacyOpenAI',
    });
    expect(tmuxMocks.killSession).toHaveBeenCalledTimes(2);
    expect(storeMocks.records.get(name)).toMatchObject({
      agentType: 'codex',
      ccPreset: 'LegacyOpenAI',
    });
  });

  it('sanitizes Claude-family model IDs identically across direct launchSession and relaunchSessionWithSettings for legacy Codex SDK presets', async () => {
    await savePresets([
      {
        name: 'LegacyNoModels',
        authType: 'openai',
        env: {
          OPENAI_BASE_URL: 'https://legacy-nomodel.example/v1',
          OPENAI_API_KEY: 'sk-legacy-nomodel',
        },
      },
    ]);

    const directName = 'deck_sdk_direct_brain';
    await launchSession({
      name: directName,
      projectName: 'sdkdirect',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'LegacyNoModels',
      requestedModel: 'claude-sonnet-4-6',
    });

    const sourceName = 'deck_sdk_switch_brain';
    await launchSession({
      name: sourceName,
      projectName: 'sdkswitch',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: stateDir,
      fresh: true,
      ccSessionId: 'cc-switch-src',
    });

    await relaunchSessionWithSettings(storeMocks.records.get(sourceName), {
      agentType: 'codex-sdk',
      ccPreset: 'LegacyNoModels',
      requestedModel: 'claude-sonnet-4-6',
      fresh: true,
    });

    expect(codexSdkMockState.createdConfigs).toHaveLength(2);
    const [directCfg, relaunchCfg] = codexSdkMockState.createdConfigs as Array<{
      agentId?: string;
      env?: Record<string, string>;
      systemPrompt?: string;
    }>;
    expect(directCfg.agentId).toBe(DEFAULT_CODEX_SESSION_MODEL);
    expect(relaunchCfg.agentId).toBe(DEFAULT_CODEX_SESSION_MODEL);
    expect(directCfg.env?.OPENAI_MODEL).toBe(DEFAULT_CODEX_SESSION_MODEL);
    expect(relaunchCfg.env?.OPENAI_MODEL).toBe(DEFAULT_CODEX_SESSION_MODEL);
    expect(relaunchCfg.systemPrompt).not.toContain('claude-sonnet-4-6');
    expect(relaunchCfg.systemPrompt).toContain(DEFAULT_CODEX_SESSION_MODEL);
  });

  it('routes process-mode Codex sub-sessions through the local proxy + model_catalog_json with default/opt-out/code_mode_only and invalidates URL on close', async () => {
    const { readFileSync } = await import('node:fs');
    await savePresets([
      {
        name: 'SubProxyDefault',
        env: {
          OPENAI_BASE_URL: 'https://sub-default.example/v1',
          OPENAI_API_KEY: 'sk-sub-def',
          OPENAI_MODEL: 'sub-qwen',
        },
      },
      {
        name: 'SubProxyOptOut',
        env: {
          OPENAI_BASE_URL: 'https://sub-optout.example/v1',
          OPENAI_API_KEY: 'sk-sub-out',
          OPENAI_MODEL: 'sub-qwen',
        },
        codexSupportsSearchTool: false,
      },
      {
        name: 'SubProxyCodeMode',
        env: {
          OPENAI_BASE_URL: 'https://sub-code.example/v1',
          OPENAI_API_KEY: 'sk-sub-code',
          OPENAI_MODEL: 'sub-qwen',
        },
        codexToolMode: 'code_mode_only',
        codexSupportsSearchTool: true,
      },
    ]);

    await startSubSession({
      id: 'subproxy1',
      type: 'codex',
      cwd: stateDir,
      ccPreset: 'SubProxyDefault',
    });
    const [, cmdDef, optsDef] = tmuxMocks.newSession.mock.calls.at(-1) as any[];
    const defaultProxyUrl = String(optsDef.env.OPENAI_BASE_URL);
    expect(defaultProxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\/[0-9a-f]{32}$/);
    const defCatPath = /model_catalog_json="([^"]+)"/.exec(String(cmdDef))?.[1];
    expect(defCatPath).toBeTruthy();
    expect(JSON.parse(readFileSync(defCatPath!, 'utf8')).models[0]).toMatchObject({
      slug: 'sub-qwen',
      tool_mode: 'direct',
      supports_search_tool: true,
    });
    expect(getCodexResponsesProxyRouteCount()).toBe(1);

    // Stopping subsession must invalidate its proxy URL (404).
    tmuxMocks.sessionExists.mockResolvedValue(false);
    await stopSubSession('deck_sub_subproxy1');
    expect(getCodexResponsesProxyRouteCount()).toBe(0);
    expect((await fetch(`${defaultProxyUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);

    // Explicit opt-out bypasses proxy and writes supports_search_tool: false.
    await startSubSession({
      id: 'suboptout',
      type: 'codex',
      cwd: stateDir,
      ccPreset: 'SubProxyOptOut',
    });
    const [, cmdOut, optsOut] = tmuxMocks.newSession.mock.calls.at(-1) as any[];
    expect(optsOut.env.OPENAI_BASE_URL).toBe('https://sub-optout.example/v1');
    const outCatPath = /model_catalog_json="([^"]+)"/.exec(String(cmdOut))?.[1];
    expect(JSON.parse(readFileSync(outCatPath!, 'utf8')).models[0]).toMatchObject({
      tool_mode: 'direct',
      supports_search_tool: false,
    });

    // code_mode_only bypasses proxy and forces supports_search_tool: false even if opt-in set.
    await startSubSession({
      id: 'subcode',
      type: 'codex',
      cwd: stateDir,
      ccPreset: 'SubProxyCodeMode',
    });
    const [, cmdCode, optsCode] = tmuxMocks.newSession.mock.calls.at(-1) as any[];
    expect(optsCode.env.OPENAI_BASE_URL).toBe('https://sub-code.example/v1');
    const codeCatPath = /model_catalog_json="([^"]+)"/.exec(String(cmdCode))?.[1];
    expect(JSON.parse(readFileSync(codeCatPath!, 'utf8')).models[0]).toMatchObject({
      tool_mode: 'code_mode_only',
      supports_search_tool: false,
    });
    await shutdownCodexResponsesProxy({ clearPersisted: true });
  });

  it('cleans up proxy routes on process-to-transport switch and failed respawn, and recovers surviving tmux Codex routes on restoreFromStore', async () => {
    const { createServer } = await import('node:http');
    const mockServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'upstream_alive', output: [] }));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as import('node:net').AddressInfo).port;
    const upstreamBase = `http://127.0.0.1:${port}/v1`;

    try {
      await savePresets([
        {
          name: 'SurvivePreset',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: upstreamBase,
            OPENAI_API_KEY: 'sk-survive',
            OPENAI_MODEL: 'survive-model',
          },
        },
      ]);

      // 1) Process codex -> transport codex-sdk switch revokes old process proxy route.
      await launchSession({
        name: 'deck_switch_proc_to_sdk',
        projectName: 'switcheg',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'SurvivePreset',
      });
      const switchedProxyUrl = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);
      expect(getCodexResponsesProxyRouteCount()).toBe(1);
      expect((await fetch(`${switchedProxyUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);

      await relaunchSessionWithSettings(storeMocks.records.get('deck_switch_proc_to_sdk'), {
        agentType: 'codex-sdk',
        ccPreset: 'SurvivePreset',
        fresh: true,
      });
      expect((await fetch(`${switchedProxyUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect(getCodexResponsesProxyRouteCount()).toBe(0);

      // 2) Failed respawnSession rolls back its newly registered route.
      await launchSession({
        name: 'deck_respawn_fail',
        projectName: 'respfail',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'SurvivePreset',
      });
      const beforeFailCount = getCodexResponsesProxyRouteCount();
      expect(beforeFailCount).toBe(1);
      tmuxMocks.respawnPane.mockRejectedValueOnce(new Error('pane disappeared'));
      await expect(respawnSession(storeMocks.records.get('deck_respawn_fail'))).rejects.toThrow('pane disappeared');
      expect(getCodexResponsesProxyRouteCount()).toBe(0);

      // 3) Daemon restart recovery: launch main + subsession, close one before shutdown, shutdown proxy, then restoreFromStore().
      await launchSession({
        name: 'deck_survive_main_brain',
        projectName: 'survivemain',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'SurvivePreset',
      });
      const mainUrl = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);

      await startSubSession({
        id: 'survivesub1',
        type: 'codex',
        cwd: stateDir,
        ccPreset: 'SurvivePreset',
      });
      const subUrl = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);

      await startSubSession({
        id: 'closedsub1',
        type: 'codex',
        cwd: stateDir,
        ccPreset: 'SurvivePreset',
      });
      const closedSubUrl = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);
      await stopSubSession('deck_sub_closedsub1');

      // Daemon stops proxy server across restart while keeping surviving process metadata.
      await shutdownCodexResponsesProxy();

      tmuxMocks.listSessions.mockResolvedValueOnce(['deck_survive_main_brain', 'deck_sub_survivesub1']);
      tmuxMocks.isPaneAlive.mockResolvedValue(true);
      await restoreFromStore();

      expect((await fetch(`${mainUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);
      expect((await fetch(`${subUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);
      expect((await fetch(`${closedSubUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect(getCodexResponsesProxyRouteCount()).toBe(2);
    } finally {
      await shutdownCodexResponsesProxy({ clearPersisted: true });
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('protects rotated same-named owner B and newly launched sessions against concurrent restoreFromStore and stale restoreSurvivingCodexProxyRouteIfNeeded', async () => {
    const { createServer } = await import('node:http');
    const mockServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'upstream_concurrent', output: [] }));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as import('node:net').AddressInfo).port;
    const upstreamBase = `http://127.0.0.1:${port}/v1`;
    try {
      await savePresets([
        {
          name: 'ConcurrentPreset',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: upstreamBase,
            OPENAI_API_KEY: 'concurrent-key',
            OPENAI_MODEL: 'gpt-custom-main',
          },
        },
      ]);

      await launchSession({
        name: 'deck_concurrent_brain',
        projectName: 'concurrent',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'ConcurrentPreset',
      });
      const recordA = { ...storeMocks.records.get('deck_concurrent_brain') };
      const urlA = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);
      const routeIdA = getPersistedSessionCodexProxyMeta('deck_concurrent_brain')?.routeId;
      expect(routeIdA).toBeTruthy();

      // Pause restoreFromStore mid-flight during tmuxListSessions() after snapshotting recordA + persisted A.
      let releaseListSessions!: (sessions: string[]) => void;
      const listSessionsPromise = new Promise<string[]>((resolve) => {
        releaseListSessions = resolve;
      });
      tmuxMocks.listSessions.mockReturnValueOnce(listSessionsPromise);
      tmuxMocks.isPaneAlive.mockResolvedValue(true);

      const pendingRestoreFromStore = restoreFromStore();
      await Promise.resolve();

      // While restoreFromStore awaits tmuxListSessions, replace deck_concurrent_brain with owner B and start a brand-new session.
      await launchSession({
        name: 'deck_concurrent_brain',
        projectName: 'concurrent',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'ConcurrentPreset',
      });
      const urlB = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);
      const metaB = getPersistedSessionCodexProxyMeta('deck_concurrent_brain');
      expect(metaB?.routeId).toBeTruthy();
      expect(metaB?.routeId).not.toBe(routeIdA);

      await launchSession({
        name: 'deck_brand_new_brain',
        projectName: 'brandnew',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'ConcurrentPreset',
      });
      const urlNew = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);

      releaseListSessions(['deck_concurrent_brain', 'deck_brand_new_brain']);
      await pendingRestoreFromStore;

      // Late restoreSurvivingCodexProxyRouteIfNeeded for stale recordA must also return false without clobbering B.
      expect(await restoreSurvivingCodexProxyRouteIfNeeded(recordA)).toBe(false);

      expect((await fetch(`${urlB}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
      expect((await fetch(`${urlNew}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
      expect((await fetch(`${urlA}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(404);
      expect(getPersistedSessionCodexProxyMeta('deck_concurrent_brain')?.routeId).toBe(metaB?.routeId);

      // Simulate daemon restart after the race: B's persisted route still recovers cleanly at urlB!
      await shutdownCodexResponsesProxy();
      tmuxMocks.listSessions.mockResolvedValueOnce(['deck_concurrent_brain', 'deck_brand_new_brain']);
      await restoreFromStore();
      expect((await fetch(`${urlB}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
      expect((await fetch(`${urlNew}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
    } finally {
      await shutdownCodexResponsesProxy({ clearPersisted: true });
      mockServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('protects bound proxy routes when restoreFromStore runs while main launchSession, startSubSession, or respawnSession is paused before commit, and cleans up failed launches to 404', async () => {
    const { createServer } = await import('node:http');
    const mockServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'upstream_inflight', output: [] }));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as import('node:net').AddressInfo).port;
    const upstreamBase = `http://127.0.0.1:${port}/v1`;
    try {
      await savePresets([
        {
          name: 'InFlightPreset',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: upstreamBase,
            OPENAI_API_KEY: 'inflight-key',
            OPENAI_MODEL: 'gpt-custom-inflight',
          },
        },
      ]);

      // 1) Main session launchSession paused inside newSession after obtaining OPENAI_BASE_URL (store & tmux both empty during restoreFromStore).
      let releaseMainNew!: () => void;
      const mainNewGate = new Promise<void>((resolve) => {
        releaseMainNew = resolve;
      });
      let notifyMainNewEntered!: () => void;
      const mainNewEntered = new Promise<void>((resolve) => {
        notifyMainNewEntered = resolve;
      });
      let mainBoundUrl = '';
      tmuxMocks.newSession.mockImplementationOnce(async (_name: string, _cmd: string, opts?: any) => {
        mainBoundUrl = String(opts?.env?.OPENAI_BASE_URL ?? '');
        notifyMainNewEntered();
        await mainNewGate;
      });

      const pendingMain = launchSession({
        name: 'deck_inflight_main_brain',
        projectName: 'inflightmain',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'InFlightPreset',
      });
      await mainNewEntered;
      expect(mainBoundUrl).toContain('http://127.0.0.1:');

      // Store & tmux are empty right now; concurrent restoreFromStore must NOT drop mainBoundUrl!
      tmuxMocks.listSessions.mockResolvedValueOnce([]);
      await restoreFromStore();
      expect(getPersistedSessionCodexProxyMeta('deck_inflight_main_brain')?.routeId).toBeTruthy();
      expect((await fetch(`${mainBoundUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);

      releaseMainNew();
      await pendingMain;
      expect((await fetch(`${mainBoundUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);

      // Failed main launch after restoreFromStore overlap still rolls back to 404.
      let rejectFailNew!: (err: Error) => void;
      const failNewGate = new Promise<void>((_resolve, reject) => {
        rejectFailNew = reject;
      });
      let notifyFailNewEntered!: () => void;
      const failNewEntered = new Promise<void>((resolve) => {
        notifyFailNewEntered = resolve;
      });
      let failedBoundUrl = '';
      tmuxMocks.newSession.mockImplementationOnce(async (_name: string, _cmd: string, opts?: any) => {
        failedBoundUrl = String(opts?.env?.OPENAI_BASE_URL ?? '');
        notifyFailNewEntered();
        await failNewGate;
      });
      const pendingFailed = launchSession({
        name: 'deck_inflight_fail_brain',
        projectName: 'inflightfail',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'InFlightPreset',
      });
      await failNewEntered;
      tmuxMocks.listSessions.mockResolvedValueOnce(['deck_inflight_main_brain']);
      await restoreFromStore();
      rejectFailNew(new Error('spawn aborted'));
      await expect(pendingFailed).rejects.toThrow('spawn aborted');
      expect((await fetch(`${failedBoundUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(404);
      expect(getPersistedSessionCodexProxyMeta('deck_inflight_fail_brain')).toBeUndefined();

      // 2) Sub-session startSubSession paused inside newSession after obtaining OPENAI_BASE_URL (store & tmux missing new subsession during restoreFromStore).
      let releaseSubNew!: () => void;
      const subNewGate = new Promise<void>((resolve) => {
        releaseSubNew = resolve;
      });
      let notifySubNewEntered!: () => void;
      const subNewEntered = new Promise<void>((resolve) => {
        notifySubNewEntered = resolve;
      });
      let subBoundUrl = '';
      tmuxMocks.newSession.mockImplementationOnce(async (_name: string, _cmd: string, opts?: any) => {
        subBoundUrl = String(opts?.env?.OPENAI_BASE_URL ?? '');
        notifySubNewEntered();
        await subNewGate;
      });
      const pendingSub = startSubSession({
        id: 'inflightsub1',
        type: 'codex',
        cwd: stateDir,
        ccPreset: 'InFlightPreset',
      });
      await subNewEntered;
      expect(subBoundUrl).toContain('http://127.0.0.1:');

      tmuxMocks.listSessions.mockResolvedValueOnce([]);
      await restoreFromStore();
      expect((await fetch(`${subBoundUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
      expect(getPersistedSessionCodexProxyMeta('deck_sub_inflightsub1')?.routeId).toBeTruthy();

      releaseSubNew();
      await pendingSub;
      expect((await fetch(`${subBoundUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);

      // 3) respawnSession paused inside respawnPane after obtaining new proxy URL (while old recordA is in store & tmuxListSessions returns empty).
      const oldRecord = { ...storeMocks.records.get('deck_inflight_main_brain') };
      let releaseRespawn!: () => void;
      const respawnGate = new Promise<void>((resolve) => {
        releaseRespawn = resolve;
      });
      let notifyRespawnEntered!: () => void;
      const respawnEntered = new Promise<void>((resolve) => {
        notifyRespawnEntered = resolve;
      });
      let respawnedUrl = '';
      tmuxMocks.respawnPane.mockImplementationOnce(async (_name: string, cmdStr: string) => {
        const match = cmdStr.match(/OPENAI_BASE_URL='([^']+)'/);
        respawnedUrl = match?.[1] ?? '';
        notifyRespawnEntered();
        await respawnGate;
      });
      const pendingRespawn = respawnSession(oldRecord);
      await respawnEntered;
      expect(respawnedUrl).toContain('http://127.0.0.1:');
      expect(respawnedUrl).not.toBe(mainBoundUrl);

      // Empty tmux entry for the respawning main session must NOT overwrite record with stale oldRecord, restart oldRecord, or drop respawnedUrl!
      const newSessionCallsBefore = tmuxMocks.newSession.mock.calls.length;
      tmuxMocks.listSessions.mockResolvedValueOnce(['deck_sub_inflightsub1']);
      await restoreFromStore();
      expect(tmuxMocks.newSession.mock.calls.length).toBe(newSessionCallsBefore);
      expect((await fetch(`${respawnedUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);

      releaseRespawn();
      await pendingRespawn;
      expect((await fetch(`${respawnedUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);

      // After daemon proxy shutdown + restart restoreFromStore(), both respawned main session and sub-session recover original URLs!
      await shutdownCodexResponsesProxy();
      tmuxMocks.listSessions.mockResolvedValueOnce(['deck_inflight_main_brain', 'deck_sub_inflightsub1']);
      tmuxMocks.isPaneAlive.mockResolvedValue(true);
      await restoreFromStore();
      expect((await fetch(`${respawnedUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
      expect((await fetch(`${subBoundUrl}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
      expect(getCodexResponsesProxyConcurrencyTrackerCount()).toBe(0);
    } finally {
      await shutdownCodexResponsesProxy({ clearPersisted: true });
      mockServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('does not overwrite or restart B with stale A when tmuxListSessions returns empty after A rotated to B during enumeration', async () => {
    const { createServer } = await import('node:http');
    const mockServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'upstream_empty_enum', output: [] }));
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as import('node:net').AddressInfo).port;
    const upstreamBase = `http://127.0.0.1:${port}/v1`;
    try {
      await savePresets([
        {
          name: 'EmptyEnumPreset',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: upstreamBase,
            OPENAI_API_KEY: 'empty-enum-key',
            OPENAI_MODEL: 'gpt-custom-empty',
          },
        },
      ]);

      await launchSession({
        name: 'deck_empty_enum_brain',
        projectName: 'emptyenum',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'EmptyEnumPreset',
      });
      await startSubSession({
        id: 'emptyenumsub1',
        type: 'codex',
        cwd: stateDir,
        ccPreset: 'EmptyEnumPreset',
      });
      const mainRecordA = { ...storeMocks.records.get('deck_empty_enum_brain') };
      const subRecordA = { ...storeMocks.records.get('deck_sub_emptyenumsub1') };

      // Pause restoreFromStore() in tmuxListSessions() after snapshotting A records.
      let releaseEmptyList!: (sessions: string[]) => void;
      const emptyListPromise = new Promise<string[]>((resolve) => {
        releaseEmptyList = resolve;
      });
      tmuxMocks.listSessions.mockReturnValueOnce(emptyListPromise);
      const pendingRestore = restoreFromStore();
      await Promise.resolve();

      // Rotate both main and subsession from A -> B while restoreFromStore is awaiting tmuxListSessions().
      await launchSession({
        name: 'deck_empty_enum_brain',
        projectName: 'emptyenum',
        role: 'brain',
        agentType: 'codex',
        projectDir: stateDir,
        fresh: true,
        ccPreset: 'EmptyEnumPreset',
      });
      const mainUrlB = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);
      const mainRecordB = { ...storeMocks.records.get('deck_empty_enum_brain') };

      await startSubSession({
        id: 'emptyenumsub1',
        type: 'codex',
        cwd: stateDir,
        ccPreset: 'EmptyEnumPreset',
      });
      const subUrlB = String((tmuxMocks.newSession.mock.calls.at(-1) as any[])[2].env.OPENAI_BASE_URL);
      const subRecordB = { ...storeMocks.records.get('deck_sub_emptyenumsub1') };

      expect(mainRecordB.runtimeEpoch).not.toBe(mainRecordA.runtimeEpoch);
      expect(subRecordB.runtimeEpoch).not.toBe(subRecordA.runtimeEpoch);

      const launchesBeforeResolve = tmuxMocks.newSession.mock.calls.length;
      releaseEmptyList([]);
      await pendingRestore;

      // Empty enumeration must NEVER overwrite B with stale A/stopped OR call restartSession(A) over B!
      expect(tmuxMocks.newSession.mock.calls.length).toBe(launchesBeforeResolve);
      expect(storeMocks.records.get('deck_empty_enum_brain')?.runtimeEpoch).toBe(mainRecordB.runtimeEpoch);
      expect(storeMocks.records.get('deck_empty_enum_brain')?.state).toBe('idle');
      expect(storeMocks.records.get('deck_sub_emptyenumsub1')?.runtimeEpoch).toBe(subRecordB.runtimeEpoch);
      expect(storeMocks.records.get('deck_sub_emptyenumsub1')?.state).toBe('idle');
      expect((await fetch(`${mainUrlB}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
      expect((await fetch(`${subUrlB}/responses`, { method: 'POST', headers: { connection: 'close' }, body: '{}' })).status).toBe(200);
    } finally {
      await shutdownCodexResponsesProxy({ clearPersisted: true });
      mockServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('delivers shared BYOK OCU web-search guidance for claude-code & codex process launches, respawns, and sub-sessions without duplicating or leaking on non-preset sessions', async () => {
    const { BYOK_OCU_WEB_SEARCH_GUIDANCE } = await import('../../shared/cc-presets.js');
    await savePresets([
      {
        name: 'PresetEmptyInit',
        env: {
          ANTHROPIC_BASE_URL: 'https://empty-init.example/anthropic',
          ANTHROPIC_API_KEY: 'sk-empty-init',
          ANTHROPIC_MODEL: 'm1',
        },
      },
      {
        name: 'PresetCustomInit',
        env: {
          ANTHROPIC_BASE_URL: 'https://custom-init.example/anthropic',
          ANTHROPIC_API_KEY: 'sk-custom-init',
          ANTHROPIC_MODEL: 'm2',
        },
        initMessage: 'Always check internal docs first.',
      },
      {
        name: 'CodexPreset',
        authType: 'openai',
        wireApi: 'responses',
        env: {
          OPENAI_BASE_URL: 'https://codex-init.example/v1',
          OPENAI_API_KEY: 'sk-codex-init',
          OPENAI_MODEL: 'gpt-custom',
        },
      },
    ]);
    invalidateCache();

    // 1. Native claude-code session without ccPreset must NOT receive BYOK guidance.
    await launchSession({
      name: 'deck_proc_native_brain',
      projectName: 'procnative',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: stateDir,
      fresh: true,
    });
    await launches.drain();
    expect(tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_native_brain')).toHaveLength(0);

    // 2. claude-code launch with empty initMessage receives BYOK_OCU_WEB_SEARCH_GUIDANCE once.
    tmuxMocks.sendKeys.mockClear();
    await launchSession({
      name: 'deck_proc_cc_empty_brain',
      projectName: 'procccempty',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetEmptyInit',
      ccSessionId: 'cc-empty-1',
    });
    await launches.drain();
    const emptyCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_cc_empty_brain');
    expect(emptyCalls).toHaveLength(1);
    expect(emptyCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);
    expect(String(emptyCalls[0]?.[1]).split(BYOK_OCU_WEB_SEARCH_GUIDANCE)).toHaveLength(2);

    // 3. claude-code launch + respawnSession with custom initMessage includes both once.
    tmuxMocks.sendKeys.mockClear();
    await launchSession({
      name: 'deck_proc_cc_custom_brain',
      projectName: 'proccccustom',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: stateDir,
      fresh: true,
      ccPreset: 'PresetCustomInit',
      ccSessionId: 'cc-custom-1',
    });
    await launches.drain();
    const customLaunchCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_cc_custom_brain');
    expect(customLaunchCalls).toHaveLength(1);
    expect(customLaunchCalls[0]?.[1]).toContain('Always check internal docs first.');
    expect(customLaunchCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);

    tmuxMocks.sendKeys.mockClear();
    await respawnSession(storeMocks.records.get('deck_proc_cc_custom_brain')!);
    await launches.drain();
    const customRespawnCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_cc_custom_brain');
    expect(customRespawnCalls).toHaveLength(1);
    expect(customRespawnCalls[0]?.[1]).toContain('Always check internal docs first.');
    expect(customRespawnCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);

    // 4. relaunchSessionWithSettings: native -> BYOK -> BYOK (custom init) -> native (clear)
    tmuxMocks.sendKeys.mockClear();
    await relaunchSessionWithSettings(storeMocks.records.get('deck_proc_native_brain')!, {
      agentType: 'claude-code',
      ccPreset: 'PresetEmptyInit',
    });
    await launches.drain();
    const nativeToByokCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_native_brain');
    expect(nativeToByokCalls).toHaveLength(1);
    expect(nativeToByokCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);
    expect(String(nativeToByokCalls[0]?.[1]).split(BYOK_OCU_WEB_SEARCH_GUIDANCE)).toHaveLength(2);

    tmuxMocks.sendKeys.mockClear();
    await relaunchSessionWithSettings(storeMocks.records.get('deck_proc_native_brain')!, {
      agentType: 'claude-code',
      ccPreset: 'PresetCustomInit',
    });
    await launches.drain();
    const switchCustomCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_native_brain');
    expect(switchCustomCalls).toHaveLength(1);
    expect(switchCustomCalls[0]?.[1]).toContain('Always check internal docs first.');
    expect(switchCustomCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);
    expect(String(switchCustomCalls[0]?.[1]).split(BYOK_OCU_WEB_SEARCH_GUIDANCE)).toHaveLength(2);

    tmuxMocks.sendKeys.mockClear();
    await relaunchSessionWithSettings(storeMocks.records.get('deck_proc_native_brain')!, {
      agentType: 'claude-code',
      ccPreset: null,
      requestedModel: null,
    });
    await launches.drain();
    expect(tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_native_brain')).toHaveLength(0);

    // 5. codex main & sub-session: launch -> relaunchSessionWithSettings (native <-> BYOK) -> respawnSession
    tmuxMocks.sendKeys.mockClear();
    await launchSession({
      name: 'deck_proc_codex_native_brain',
      projectName: 'proccodexnative',
      role: 'brain',
      agentType: 'codex',
      projectDir: stateDir,
      fresh: true,
    });
    await launches.drain();
    expect(tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_codex_native_brain')).toHaveLength(0);

    tmuxMocks.sendKeys.mockClear();
    await relaunchSessionWithSettings(storeMocks.records.get('deck_proc_codex_native_brain')!, {
      agentType: 'codex',
      ccPreset: 'CodexPreset',
    });
    await launches.drain();
    const codexToByokCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_codex_native_brain');
    expect(codexToByokCalls).toHaveLength(1);
    expect(codexToByokCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);

    tmuxMocks.sendKeys.mockClear();
    await relaunchSessionWithSettings(storeMocks.records.get('deck_proc_codex_native_brain')!, {
      agentType: 'codex',
      ccPreset: null,
      requestedModel: null,
    });
    await launches.drain();
    expect(tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_proc_codex_native_brain')).toHaveLength(0);

    tmuxMocks.sendKeys.mockClear();
    await startSubSession({
      id: 'codexbyok1',
      type: 'codex',
      cwd: stateDir,
      ccPreset: 'CodexPreset',
    });
    await launches.drain();
    const codexSubCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_sub_codexbyok1');
    expect(codexSubCalls).toHaveLength(1);
    expect(codexSubCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);

    tmuxMocks.sendKeys.mockClear();
    await respawnSession(storeMocks.records.get('deck_sub_codexbyok1')!);
    await launches.drain();
    const codexRespawnCalls = tmuxMocks.sendKeys.mock.calls.filter(([s]) => s === 'deck_sub_codexbyok1');
    expect(codexRespawnCalls).toHaveLength(1);
    expect(codexRespawnCalls[0]?.[1]).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);
  });
});
