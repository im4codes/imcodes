import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { OpencodePresetConfig } from '../../shared/cc-presets.js';
import { OPENCODE_SDK_AGENT_TYPE } from '../../shared/agent-types.js';
import { openCodeV1RuntimeHooks, OpenCodeV1CliProvider } from '../../src/agent/providers/opencode-v1-compat.js';
import {
  MIN_EMBEDDED_OPENCODE_NODE_MAJOR,
  OpenCodeSdkProvider,
  openCodeSdkRuntimeHooks,
} from '../../src/agent/providers/opencode-sdk.js';
import {
  extractOpenCodePresetEnv,
  extractOpenCodePresetSecrets,
  resetOpenCodeCliCache,
  startOpenCodeV2CliHost,
} from '../../src/agent/providers/opencode-cli.js';
import type { SessionConfig } from '../../src/agent/transport-provider.js';

const SUPPORTS_EMBEDDED_OPENCODE_SDK =
  Number.parseInt(process.versions.node.split('.')[0] ?? '', 10) >= MIN_EMBEDDED_OPENCODE_NODE_MAJOR;

function makePresetConfig(opts: {
  name: string;
  baseUrl?: string;
  protocol?: OpencodePresetConfig['protocol'];
  npmPackage?: OpencodePresetConfig['npmPackage'];
  modelBare?: string;
  keyEnvVar?: string;
  contextWindow?: number;
  hostIdentityKey?: string;
}): OpencodePresetConfig {
  const providerId = `imcodes_preset_${opts.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  const modelBare = opts.modelBare ?? 'model-a';
  const npmPackage = opts.npmPackage ?? '@ai-sdk/anthropic';
  const protocol = opts.protocol ?? 'anthropic';
  const baseUrl = opts.baseUrl ?? 'http://127.0.0.1:18099/v1';
  const apiKeyEnvVar = opts.keyEnvVar;
  return {
    presetName: opts.name,
    providerId,
    baseUrl,
    protocol,
    npmPackage,
    providerConfig: {
      [providerId]: {
        npm: npmPackage,
        name: opts.name,
        options: {
          baseURL: baseUrl,
          ...(apiKeyEnvVar ? { apiKey: `{env:${apiKeyEnvVar}}` } : {}),
        },
        models: {
          [modelBare]: {
            name: modelBare,
            ...(opts.contextWindow ? { limit: { context: opts.contextWindow, output: 65536 } } : {}),
          },
        },
      },
    },
    model: `${providerId}/${modelBare}`,
    availableModels: [`${providerId}/${modelBare}`],
    ...(opts.contextWindow ? { contextWindow: opts.contextWindow } : {}),
    ...(apiKeyEnvVar ? { apiKeyEnvVar } : {}),
    hostIdentityKey: opts.hostIdentityKey ?? `key_${opts.name}`,
  };
}

function makeFakeOpencodeV2Script(dir: string, extraBehavior = ''): string {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, 'opencode');
  const js = `#!/usr/bin/env node
const http = require('node:http');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('2.4.2');
  process.exit(0);
}
if (args[0] === 'serve') {
  ${extraBehavior}
  let port = 0;
  let host = '127.0.0.1';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') port = Number(args[++i] || 0);
    if (args[i] === '--hostname') host = args[++i] || '127.0.0.1';
  }
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url && req.url.startsWith('/server/info')) {
      const addr = server.address();
      res.end(JSON.stringify({ urls: ['http://' + host + ':' + addr.port], instance: { directory: process.cwd() } }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(port, host, () => {
    const addr = server.address();
    console.log('opencode server listening on http://' + host + ':' + addr.port);
  });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
  process.on('SIGINT', () => server.close(() => process.exit(0)));
}
`;
  writeFileSync(scriptPath, js, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('opencode BYOK preset integration & isolation', () => {
  const tempDirs: string[] = [];
  const originalSdkStart = openCodeSdkRuntimeHooks.start;
  const originalV1Start = openCodeV1RuntimeHooks.start;

  function mkTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    resetOpenCodeCliCache();
  });

  afterEach(async () => {
    openCodeSdkRuntimeHooks.start = originalSdkStart;
    openCodeV1RuntimeHooks.start = originalV1Start;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('extracts only IMCODES_OC_PRESET_KEY_ env entries and secrets cleanly', () => {
    const env = {
      PATH: '/usr/bin',
      IMCODES_OC_PRESET_KEY_ALPHA: 'secret-alpha',
      IMCODES_OC_PRESET_KEY_EMPTY: '',
      OTHER_TOKEN: 'ignored',
    };
    expect(extractOpenCodePresetEnv(env)).toEqual({
      IMCODES_OC_PRESET_KEY_ALPHA: 'secret-alpha',
    });
    expect(extractOpenCodePresetSecrets(env)).toEqual(['secret-alpha']);
    expect(extractOpenCodePresetEnv(undefined)).toBeUndefined();
    expect(extractOpenCodePresetSecrets(undefined)).toEqual([]);
  });

  it('isolates v2-cli shared hosts per presetIdentityKey, reuses matching hosts, and redacts startup secrets', async () => {
    const dir = mkTemp('oc-v2-host-iso-');
    const binaryPath = makeFakeOpencodeV2Script(dir);
    const ac = new AbortController();

    const presetA = makePresetConfig({
      name: 'PresetA',
      keyEnvVar: 'IMCODES_OC_PRESET_KEY_A',
      hostIdentityKey: 'hash-a',
    });
    const presetB = makePresetConfig({
      name: 'PresetB',
      keyEnvVar: 'IMCODES_OC_PRESET_KEY_B',
      hostIdentityKey: 'hash-b',
    });

    const hostA1 = await startOpenCodeV2CliHost({
      binaryPath,
      hostname: '127.0.0.1',
      port: 0,
      timeout: 5000,
      signal: ac.signal,
      hostGroupKey: 'shared-grp',
      presetIdentityKey: presetA.hostIdentityKey,
      env: { ...process.env, IMCODES_OC_PRESET_KEY_A: 'secret-key-a' },
      config: { provider: presetA.providerConfig },
    });
    const hostA2 = await startOpenCodeV2CliHost({
      binaryPath,
      hostname: '127.0.0.1',
      port: 0,
      timeout: 5000,
      signal: ac.signal,
      hostGroupKey: 'shared-grp',
      presetIdentityKey: presetA.hostIdentityKey,
      env: { ...process.env, IMCODES_OC_PRESET_KEY_A: 'secret-key-a' },
      config: { provider: presetA.providerConfig },
    });
    const hostB = await startOpenCodeV2CliHost({
      binaryPath,
      hostname: '127.0.0.1',
      port: 0,
      timeout: 5000,
      signal: ac.signal,
      hostGroupKey: 'shared-grp',
      presetIdentityKey: presetB.hostIdentityKey,
      env: { ...process.env, IMCODES_OC_PRESET_KEY_B: 'secret-key-b' },
      config: { provider: presetB.providerConfig },
    });

    expect(hostA1.server.url).toBe(hostA2.server.url);
    expect(hostB.server.url).not.toBe(hostA1.server.url);

    await hostA1.server.close();
    await hostA2.server.close();
    await hostB.server.close();

    // Secret redaction if v2 serve crashes before ready printing the preset env key
    const crashDir = mkTemp('oc-v2-crash-');
    const crashBin = makeFakeOpencodeV2Script(
      crashDir,
      "console.error('boom ' + (process.env.IMCODES_OC_PRESET_KEY_CRASH || '')); process.exit(2);",
    );
    const secret = 'sk-v2-crash-secret-9911';
    await expect(startOpenCodeV2CliHost({
      binaryPath: crashBin,
      hostname: '127.0.0.1',
      port: 0,
      timeout: 5000,
      signal: ac.signal,
      hostGroupKey: 'crash-grp',
      presetIdentityKey: 'hash-crash',
      env: { ...process.env, IMCODES_OC_PRESET_KEY_CRASH: secret },
    })).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain('[REDACTED]');
      expect(err.message).not.toContain(secret);
      return true;
    });
  });

  it.skipIf(!SUPPORTS_EMBEDDED_OPENCODE_SDK)(
    'isolates embedded hosts per presetIdentityKey and scopes process.env around OpenCode.create',
    async () => {
      const dbDir = mkTemp('oc-embedded-iso-');
      const dbPath = join(dbDir, 'oc.db');
      const createdCalls: Array<{ content?: string; seenEnvKeyA?: string; seenEnvKeyB?: string }> = [];

      const sdkMod = await import('@opencode/sdk');
      const createSpy = vi.spyOn(sdkMod.OpenCode, 'create').mockImplementation(async (opts: any) => {
        createdCalls.push({
          content: opts?.config?.content,
          seenEnvKeyA: process.env.IMCODES_OC_PRESET_KEY_EMB_A,
          seenEnvKeyB: process.env.IMCODES_OC_PRESET_KEY_EMB_B,
        });
        return {
          client: {
            sessions: {
              list: async () => ({ data: [] }),
            },
            event: {
              subscribe: async () => ({ data: (async function* () {})() }),
            },
          },
          close: vi.fn(async () => {}),
        } as any;
      });

      const ac = new AbortController();
      const presetA = makePresetConfig({
        name: 'EmbA',
        keyEnvVar: 'IMCODES_OC_PRESET_KEY_EMB_A',
        hostIdentityKey: 'emb-a',
      });
      const presetB = makePresetConfig({
        name: 'EmbB',
        keyEnvVar: 'IMCODES_OC_PRESET_KEY_EMB_B',
        hostIdentityKey: 'emb-b',
      });

      const rA1 = await originalSdkStart({
        hostname: '127.0.0.1',
        port: 0,
        timeout: 5000,
        signal: ac.signal,
        databasePath: dbPath,
        presetIdentityKey: presetA.hostIdentityKey,
        env: { IMCODES_OC_PRESET_KEY_EMB_A: 'emb-secret-a' },
        config: { provider: presetA.providerConfig },
      });
      expect(process.env.IMCODES_OC_PRESET_KEY_EMB_A).toBeUndefined();

      const rA2 = await originalSdkStart({
        hostname: '127.0.0.1',
        port: 0,
        timeout: 5000,
        signal: ac.signal,
        databasePath: dbPath,
        presetIdentityKey: presetA.hostIdentityKey,
        env: { IMCODES_OC_PRESET_KEY_EMB_A: 'emb-secret-a' },
        config: { provider: presetA.providerConfig },
      });
      const rB = await originalSdkStart({
        hostname: '127.0.0.1',
        port: 0,
        timeout: 5000,
        signal: ac.signal,
        databasePath: dbPath,
        presetIdentityKey: presetB.hostIdentityKey,
        env: { IMCODES_OC_PRESET_KEY_EMB_B: 'emb-secret-b' },
        config: { provider: presetB.providerConfig },
      });
      expect(process.env.IMCODES_OC_PRESET_KEY_EMB_B).toBeUndefined();

      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(rA1.client).toBe(rA2.client);
      expect(rB.client).not.toBe(rA1.client);
      expect(createdCalls[0].seenEnvKeyA).toBe('emb-secret-a');
      expect(createdCalls[0].content).not.toContain('emb-secret-a');
      expect(createdCalls[1].seenEnvKeyB).toBe('emb-secret-b');
      expect(createdCalls[1].content).not.toContain('emb-secret-b');

      await rA1.server.close();
      await rA2.server.close();
      await rB.server.close();
    },
  );

  it('wires OpenCodeSdkProvider preset config, modelContextWindows, default model, and scrubs preset secrets in errors', async () => {
    const startedOpts: any[] = [];
    const switchModelCalls: any[] = [];
    const secret = 'sk-sdk-provider-secret-4455';
    const preset = makePresetConfig({
      name: 'SdkSecret',
      keyEnvVar: 'IMCODES_OC_PRESET_KEY_SDK',
      contextWindow: 458000,
      modelBare: 'qwen-custom',
    });

    openCodeSdkRuntimeHooks.start = async (opts) => {
      startedOpts.push(opts);
      const sessionApi = {
        create: async () => ({ id: 'sess-sdk-1', directory: '/tmp', data: { id: 'sess-sdk-1', directory: '/tmp' } }),
        switchModel: async (arg: any) => {
          switchModelCalls.push(arg);
          return {};
        },
        prompt: async () => {
          throw new Error(`HTTP 401 unauthorized key=${secret}`);
        },
        promptAsync: async () => {
          throw new Error(`HTTP 401 unauthorized key=${secret}`);
        },
        message: {
          get: async () => {
            const e: any = new Error('not found');
            e.status = 404;
            throw e;
          },
        },
        get: async () => ({ id: 'sess-sdk-1', directory: '/tmp', data: { id: 'sess-sdk-1', directory: '/tmp' } }),
        update: async () => ({ id: 'sess-sdk-1', directory: '/tmp', data: { id: 'sess-sdk-1', directory: '/tmp' } }),
      };
      const client = {
        session: sessionApi,
        sessions: sessionApi,
        provider: {
          list: async () => ({ data: { all: [] } }),
        },
        event: {
          subscribe: async () => ({ data: (async function* () {})(), stream: (async function* () {})() }),
        },
      };
      return {
        client: client as any,
        subscribeEvents: async () => (async function* () {
          await new Promise<void>(() => {});
        })(),
        server: {
          url: 'http://127.0.0.1:41999',
          close: vi.fn(async () => {}),
        },
      };
    };

    const provider = new OpenCodeSdkProvider();
    (provider as any).client = {};
    (provider as any).transportMode = {
      mode: 'embedded',
      reason: 'mock',
    };

    const deltas: any[] = [];
    provider.onDelta((_sid, delta) => deltas.push(delta));

    const cfg: SessionConfig = {
      sessionKey: 'sk-1',
      sessionName: 'deck_app_brain',
      providerId: OPENCODE_SDK_AGENT_TYPE,
      fresh: true,
      cwd: '/tmp',
      env: { IMCODES_OC_PRESET_KEY_SDK: secret },
      opencodePreset: preset,
    };

    const sid = await provider.createSession(cfg);
    expect(startedOpts).toHaveLength(1);
    expect(startedOpts[0].presetIdentityKey).toBe(preset.hostIdentityKey);
    expect(startedOpts[0].env).toMatchObject({ IMCODES_OC_PRESET_KEY_SDK: secret });
    expect(startedOpts[0].config.provider).toEqual(preset.providerConfig);
    expect(JSON.stringify(startedOpts[0].config)).not.toContain(secret);

    const state = (provider as any).sessions.get(sid);
    expect(state.model).toBe(preset.model);
    expect((provider as any).modelContextWindows.get(preset.model)).toBe(458000);

    await expect(provider.send(sid, 'hello')).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain('[REDACTED]');
      expect(err.message).not.toContain(secret);
      return true;
    });
    expect(switchModelCalls).toEqual([
      expect.objectContaining({
        model: expect.objectContaining({
          providerID: preset.providerId,
          id: 'qwen-custom',
        }),
      }),
    ]);

    expect(JSON.stringify(deltas)).not.toContain(secret);
    await provider.endSession(sid);
  });

  it('wires OpenCodeV1CliProvider preset config, modelContextWindows, and scrubs preset secrets after extraRedactionSecrets clear', async () => {
    const startedOpts: any[] = [];
    const secret = 'sk-v1-provider-secret-7788';
    const preset = makePresetConfig({
      name: 'V1Secret',
      keyEnvVar: 'IMCODES_OC_PRESET_KEY_V1',
      contextWindow: 320000,
      modelBare: 'v1-model',
    });

    openCodeV1RuntimeHooks.start = async (opts) => {
      startedOpts.push(opts);
      return {
        server: {
          url: 'http://127.0.0.1:42999',
          close: vi.fn(async () => {}),
        },
        client: {
          session: {
            create: async () => ({ data: { id: 'v1-sess-1', directory: '/tmp' } }),
            get: async () => ({ data: { id: 'v1-sess-1', directory: '/tmp' } }),
            message: async () => {
              const e: any = new Error('not found');
              e.status = 404;
              throw e;
            },
            messages: async () => ({ data: [] }),
            promptAsync: async () => {
              throw new Error(`upstream rejected ${secret}`);
            },
          },
          event: {
            subscribe: async (subOpts?: { signal?: AbortSignal }) => ({
              stream: (async function* () {
                await new Promise<void>((resolve) => {
                  if (subOpts?.signal?.aborted) { resolve(); return; }
                  subOpts?.signal?.addEventListener('abort', () => resolve(), { once: true });
                });
              })(),
            }),
          },
        } as any,
      };
    };

    const provider = new OpenCodeV1CliProvider();
    (provider as any).client = {};
    const cfg: SessionConfig = {
      sessionKey: 'v1-key-1',
      sessionName: 'deck_app_w1',
      providerId: OPENCODE_SDK_AGENT_TYPE,
      fresh: true,
      cwd: '/tmp',
      env: { IMCODES_OC_PRESET_KEY_V1: secret },
      opencodePreset: preset,
    };

    const sid = await provider.createSession(cfg);
    expect(startedOpts).toHaveLength(1);
    expect(startedOpts[0].env).toMatchObject({ IMCODES_OC_PRESET_KEY_V1: secret });
    expect(startedOpts[0].config.provider).toEqual(preset.providerConfig);
    expect(JSON.stringify(startedOpts[0].config)).not.toContain(secret);

    const state = (provider as any).sessions.get(sid);
    expect(state.model).toBe(preset.model);
    expect((provider as any).modelContextWindows.get(preset.model)).toBe(320000);

    await expect(provider.send(sid, 'hello')).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain('[REDACTED]');
      expect(err.message).not.toContain(secret);
      return true;
    });

    await provider.endSession(sid);
  });

  it('launches and restores opencode-sdk with ccPreset in session-manager, fails closed on bad preset, and keeps secrets out of SessionRecord', async () => {
    const home = mkTemp('oc-sm-');
    const imcodesHome = join(home, '.imcodes');
    mkdirSync(imcodesHome, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('IMCODES_HOME', imcodesHome);

    const secret = 'sk-sm-live-secret-112233';
    writeFileSync(
      join(imcodesHome, 'cc-presets.json'),
      JSON.stringify([
        {
          name: 'LocalOpenCode',
          authType: 'openai',
          wireApi: 'chat',
          env: {
            OPENAI_BASE_URL: 'http://127.0.0.1:18099',
            OPENAI_API_KEY: secret,
            OPENAI_MODEL: 'model-1',
          },
          defaultModel: 'model-1',
          availableModels: [{ id: 'model-1' }, { id: 'model-2' }],
          contextWindow: 128000,
        },
        {
          name: 'BadUrlPreset',
          authType: 'openai',
          wireApi: 'chat',
          env: {
            OPENAI_BASE_URL: 'ftp://invalid.example.com',
            OPENAI_API_KEY: 'sk-unused',
            OPENAI_MODEL: 'm1',
          },
        },
      ]),
      'utf8',
    );

    const initializedConfigs: any[] = [];
    const providerRegistry = await import('../../src/agent/provider-registry.js');
    const { launchTransportSession, stopTransportRuntimeSession, getTransportRuntime } = await import('../../src/agent/session-manager.js');
    const { getSession, removeSession, flushStore } = await import('../../src/store/session-store.js');
    const { OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE } = await import('../../shared/cc-presets.js');
    const { switchSessionModelNow, listSessionModelsNow } = await import('../../src/daemon/command-handler.js');

    const stubRuntimeConfigs: any[] = [];
    const fakeAgentIds: string[] = [];
    const fakeSystemPrompts: string[] = [];
    const fakeProvider = {
      id: OPENCODE_SDK_AGENT_TYPE,
      connectionMode: 'persistent' as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: true,
        multiTurn: true,
        attachments: false,
        contextWindow: 200000,
      },
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      createSession: vi.fn(async (cfg: SessionConfig) => {
        initializedConfigs.push(cfg);
        return 'oc-remote-1';
      }),
      endSession: vi.fn(async () => {}),
      send: vi.fn(async () => ({})),
      onDelta: vi.fn(() => () => {}),
      onComplete: vi.fn(() => () => {}),
      onError: vi.fn(() => () => {}),
      setAgentId: vi.fn((id: string) => {
        fakeAgentIds.push(id);
      }),
      setSystemPrompt: vi.fn((p: string) => {
        fakeSystemPrompts.push(p);
      }),
    };
    vi.spyOn(providerRegistry, 'getProvider').mockImplementation((id: string) => (
      id === OPENCODE_SDK_AGENT_TYPE ? (fakeProvider as any) : undefined
    ));
    vi.spyOn(providerRegistry, 'ensureProviderConnected').mockImplementation(async (id: string) => {
      if (id === OPENCODE_SDK_AGENT_TYPE) return fakeProvider as any;
      throw new Error(`Unexpected provider ${id}`);
    });

    const sessionName = `deck_oc_byok_test_${Date.now()}`;
    try {
      await launchTransportSession({
        name: sessionName,
        projectName: 'oc_byok_test',
        role: 'brain',
        agentType: OPENCODE_SDK_AGENT_TYPE,
        projectDir: home,
        fresh: true,
        providerResumeId: 'oc-resume-1',
        ccPreset: 'LocalOpenCode',
        requestedModel: 'model-1',
      });

      expect(initializedConfigs).toHaveLength(1);
      const initCfg = initializedConfigs[0] as SessionConfig;
      expect(initCfg.opencodePreset?.npmPackage).toBe('@ai-sdk/openai-compatible');
      expect(initCfg.opencodePreset?.baseUrl).toBe('http://127.0.0.1:18099/v1');
      expect(initCfg.agentId).toBe('imcodes-localopencode-f4c47e/model-1');
      expect(initCfg.env?.[initCfg.opencodePreset!.apiKeyEnvVar!]).toBe(secret);

      const stored = getSession(sessionName);
      expect(stored?.ccPreset).toBe('LocalOpenCode');
      expect(stored?.requestedModel).toBe('imcodes-localopencode-f4c47e/model-1');
      expect(JSON.stringify(stored)).not.toContain(secret);

      // Listing models uses preset catalog; switching model canonicalizes id and updates presetContextWindow
      const listed = await listSessionModelsNow(sessionName);
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.models).toEqual(['model-1', 'model-2']);
      }

      const runtime = getTransportRuntime(sessionName)!;
      const setAgentSpy = vi.spyOn(runtime, 'setAgentId');
      const switched = await switchSessionModelNow(sessionName, 'model-2');
      expect(switched.ok).toBe(true);
      expect(setAgentSpy).toHaveBeenCalledWith('imcodes-localopencode-f4c47e/model-2');
      expect(getSession(sessionName)?.activeModel).toBe('imcodes-localopencode-f4c47e/model-2');

      await stopTransportRuntimeSession(sessionName);

      // Restore path re-resolves opencodePreset + secret env cleanly
      const { restoreTransportSessions } = await import('../../src/agent/session-manager.js');
      await restoreTransportSessions(OPENCODE_SDK_AGENT_TYPE, { sessionName });
      expect(initializedConfigs).toHaveLength(2);
      const restoreCfg = initializedConfigs[1] as SessionConfig;
      expect(restoreCfg.opencodePreset?.presetName).toBe('LocalOpenCode');
      expect(restoreCfg.agentId).toBe('imcodes-localopencode-f4c47e/model-2');
      expect(restoreCfg.env?.[restoreCfg.opencodePreset!.apiKeyEnvVar!]).toBe(secret);
      await stopTransportRuntimeSession(sessionName);

      // Fail closed on invalid/unsupported preset
      await expect(launchTransportSession({
        name: `${sessionName}_bad`,
        projectName: 'oc_byok_test',
        role: 'w1',
        agentType: OPENCODE_SDK_AGENT_TYPE,
        projectDir: home,
        fresh: true,
        ccPreset: 'BadUrlPreset',
      })).rejects.toMatchObject({ code: OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE });
    } finally {
      stubRuntimeConfigs.length = 0;
      fakeAgentIds.length = 0;
      fakeSystemPrompts.length = 0;
      await stopTransportRuntimeSession(sessionName).catch(() => {});
      removeSession(sessionName);
      removeSession(`${sessionName}_bad`);
      // removeSession() persists asynchronously into the temp IMCODES_HOME; drain it before afterEach removes the dir.
      await flushStore().catch(() => {});
    }
  });

  it.skipIf(!existsSync('/home/k/.opencode/bin/opencode'))(
    'drives real opencode 1.18.4 with openai_responses (@ai-sdk/openai) against a local mock HTTP /v1/responses server',
    async () => {
      const isoRoot = mkTemp('oc-resp-e2e-');
      const isoHome = join(isoRoot, 'home');
      const imcodesHome = join(isoRoot, 'imcodes');
      const projectDir = join(isoRoot, 'proj');
      mkdirSync(isoHome, { recursive: true });
      mkdirSync(imcodesHome, { recursive: true });
      mkdirSync(projectDir, { recursive: true });

      vi.stubEnv('HOME', isoHome);
      vi.stubEnv('XDG_CONFIG_HOME', join(isoHome, '.config'));
      vi.stubEnv('XDG_DATA_HOME', join(isoHome, '.local', 'share'));
      vi.stubEnv('XDG_CACHE_HOME', '/home/k/.cache');
      vi.stubEnv('XDG_STATE_HOME', join(isoHome, '.local', 'state'));
      vi.stubEnv('OPENCODE_DISABLE_MODELS_FETCH', '1');
      vi.stubEnv('IMCODES_HOME', imcodesHome);
      vi.stubEnv('IMCODES_OPENCODE_CLI_BIN', '/home/k/.opencode/bin/opencode');

      const mockSecret = 'sk-mock-responses-990011';
      const seenRequests: Array<{ url: string; auth?: string; body: any }> = [];

      const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsedBody: any = null;
        try {
          parsedBody = rawBody ? JSON.parse(rawBody) : null;
        } catch {
          parsedBody = rawBody;
        }
        seenRequests.push({
          url: req.url || '',
          auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          body: parsedBody,
        });

        if (req.url === '/v1/responses' && req.method === 'POST') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          const events = [
            {
              type: 'response.created',
              response: { id: 'resp_1', object: 'response', status: 'in_progress', model: 'mock-resp-model' },
            },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
            },
            {
              type: 'response.content_part.added',
              item_id: 'msg_1',
              output_index: 0,
              content_index: 0,
              part: { type: 'output_text', text: '' },
            },
            {
              type: 'response.output_text.delta',
              item_id: 'msg_1',
              output_index: 0,
              content_index: 0,
              delta: 'MOCK_RESPONSES_OK',
            },
            {
              type: 'response.output_text.done',
              item_id: 'msg_1',
              output_index: 0,
              content_index: 0,
              text: 'MOCK_RESPONSES_OK',
            },
            {
              type: 'response.content_part.done',
              item_id: 'msg_1',
              output_index: 0,
              content_index: 0,
              part: { type: 'output_text', text: 'MOCK_RESPONSES_OK' },
            },
            {
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'MOCK_RESPONSES_OK' }],
              },
            },
            {
              type: 'response.completed',
              response: {
                id: 'resp_1',
                object: 'response',
                status: 'completed',
                model: 'mock-resp-model',
                usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
              },
            },
          ];
          for (const ev of events) {
            res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          }
          res.end();
          return;
        }
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not found' }));
      });

      await new Promise<void>((resolveListen) => httpServer.listen(0, '127.0.0.1', resolveListen));
      const port = (httpServer.address() as AddressInfo).port;

      try {
        writeFileSync(
          join(imcodesHome, 'cc-presets.json'),
          JSON.stringify([
            {
              name: 'MockResp',
              authType: 'openai',
              wireApi: 'responses',
              env: {
                OPENAI_BASE_URL: `http://127.0.0.1:${port}`,
                OPENAI_API_KEY: mockSecret,
                OPENAI_MODEL: 'mock-resp-model',
              },
              defaultModel: 'mock-resp-model',
              contextWindow: 128000,
            },
          ]),
          'utf8',
        );

        const { getOpencodePresetTransportConfig } = await import('../../src/daemon/cc-presets.js');
        const resolved = await getOpencodePresetTransportConfig('MockResp');
        expect(resolved.opencodePreset.npmPackage).toBe('@ai-sdk/openai');
        expect(resolved.opencodePreset.baseUrl).toBe(`http://127.0.0.1:${port}/v1`);

        const provider = new OpenCodeSdkProvider();
        await provider.connect({});

        const deltas: string[] = [];
        let completedText = '';
        let completedDone = false;
        let resolveDone!: () => void;
        const donePromise = new Promise<void>((resolve) => { resolveDone = resolve; });
        const errors: any[] = [];

        provider.onDelta((_sid, delta) => {
          if (delta.type === 'text' && delta.delta) deltas.push(delta.delta);
        });
        provider.onComplete((_sid, msg) => {
          if (typeof msg.content === 'string') completedText = msg.content;
          completedDone = true;
          resolveDone();
        });
        provider.onError((_sid, err) => {
          errors.push(err);
          resolveDone();
        });

        const sid = await provider.createSession({
          sessionKey: 'mock-resp-1',
          sessionName: 'deck_mock_resp_brain',
          providerId: OPENCODE_SDK_AGENT_TYPE,
          fresh: true,
          cwd: projectDir,
          env: resolved.env,
          opencodePreset: resolved.opencodePreset,
          agentId: resolved.model,
        });

        await provider.send(sid, 'Say MOCK_RESPONSES_OK');
        await Promise.race([
          donePromise,
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for OpenCode mock /v1/responses reply')), 30_000)),
        ]);

        expect(errors).toEqual([]);
        expect(completedDone).toBe(true);
        const combined = completedText || deltas.join('');
        expect(combined).toContain('MOCK_RESPONSES_OK');

        const respHit = seenRequests.find((r) => r.url === '/v1/responses');
        expect(respHit).toBeDefined();
        expect(respHit?.auth).toBe(`Bearer ${mockSecret}`);
        expect(respHit?.body?.model).toBe('mock-resp-model');

        await provider.endSession(sid);
        await provider.disconnect();
      } finally {
        await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
      }
    },
    45_000,
  );

  it('redacts header-only credentials inside pre-shaped ProviderError objects, details, emitError, and retry status events on SDK and v1 providers', async () => {
    const bearerSecret = 'sk-hdr-bearer-only-4242';
    const customHdrSecret = 'tok-hdr-only-8484';

    const headerPreset = makePresetConfig({
      name: 'HdrOnlyLeak',
      modelBare: 'm-hdr',
    });
    const providerId = headerPreset.providerId;
    headerPreset.providerConfig[providerId]!.options.headers = {
      Authorization: '{env:IMCODES_OC_PRESET_KEY_HDR_AUTH}',
      'X-Auth-Token': '{env:IMCODES_OC_PRESET_KEY_HDR_TOK}',
    };

    const envSecrets = {
      IMCODES_OC_PRESET_KEY_HDR_AUTH: `Bearer ${bearerSecret}`,
      IMCODES_OC_PRESET_KEY_HDR_TOK: customHdrSecret,
    };

    const sharedSibling = { siblingSecret: bearerSecret };
    const cyclicNode: Record<string, unknown> = { label: 'root' };
    cyclicNode.self = cyclicNode;
    cyclicNode.leak = `cycle=${customHdrSecret}`;
    let deepNested: Record<string, unknown> = { deepSecret: bearerSecret, [customHdrSecret]: 'secret-in-key' };
    for (let i = 0; i < 16; i += 1) {
      deepNested = { level: i, child: deepNested };
    }
    const structuredErr = {
      code: 'PROVIDER_ERROR',
      recoverable: true,
      message: `upstream echoed Bearer ${bearerSecret} and raw ${customHdrSecret}`,
      details: {
        headerEcho: `token=${bearerSecret}`,
        nested: [`key=${customHdrSecret}`],
        sharedA: sharedSibling,
        sharedB: sharedSibling,
        cyclic: cyclicNode,
        deep: deepNested,
        cause: new Error(`inner cause ${bearerSecret} ${customHdrSecret}`),
        [bearerSecret]: 'dynamic-key-value',
      },
    };

    // 1. OpenCodeSdkProvider: pre-shaped ProviderError + emitError + session.status retry
    openCodeSdkRuntimeHooks.start = async () => {
      const sessionApi = {
        create: async () => ({ id: 'sess-sdk-hdr', directory: '/tmp', data: { id: 'sess-sdk-hdr', directory: '/tmp' } }),
        switchModel: async () => ({}),
        prompt: async () => {
          throw { ...structuredErr };
        },
        message: {
          get: async () => {
            const e: any = new Error('not found');
            e.status = 404;
            throw e;
          },
        },
        get: async () => ({ id: 'sess-sdk-hdr', directory: '/tmp' }),
        update: async () => ({ id: 'sess-sdk-hdr', directory: '/tmp' }),
      };
      return {
        client: {
          session: sessionApi,
          sessions: sessionApi,
          provider: { list: async () => ({ data: { all: [] } }) },
          event: { subscribe: async () => ({ data: (async function* () {})(), stream: (async function* () {})() }) },
        } as any,
        subscribeEvents: async () => (async function* () {
          await new Promise<void>(() => {});
        })(),
        server: { url: 'http://127.0.0.1:41998', close: vi.fn(async () => {}) },
      };
    };

    const sdkProvider = new OpenCodeSdkProvider();
    (sdkProvider as any).client = {};
    (sdkProvider as any).transportMode = { mode: 'embedded', reason: 'mock' };
    const sdkErrors: any[] = [];
    const sdkStatuses: any[] = [];
    sdkProvider.onError((_sid, err) => sdkErrors.push(err));
    sdkProvider.onStatus((_sid, st) => sdkStatuses.push(st));

    const sdkSid = await sdkProvider.createSession({
      sessionKey: 'hdr-sdk',
      sessionName: 'deck_hdr_sdk',
      providerId: OPENCODE_SDK_AGENT_TYPE,
      fresh: true,
      cwd: '/tmp',
      env: envSecrets,
      opencodePreset: headerPreset,
    });

    await expect(sdkProvider.send(sdkSid, 'hi')).rejects.toSatisfy((err: any) => {
      const s = JSON.stringify(err);
      expect(err.message).toContain('[REDACTED]');
      expect(s).not.toContain(bearerSecret);
      expect(s).not.toContain(customHdrSecret);
      expect(err.details?.headerEcho).toContain('[REDACTED]');
      expect(err.details?.nested?.[0]).toContain('[REDACTED]');
      expect(err.details?.sharedA?.siblingSecret).toContain('[REDACTED]');
      expect(err.details?.sharedB?.siblingSecret).toContain('[REDACTED]');
      expect(err.details?.cyclic?.self).toBe('[Circular]');
      expect(err.details?.cause?.message).toContain('[REDACTED]');
      return true;
    });

    const sdkState = (sdkProvider as any).sessions.get(sdkSid);
    sdkState.busy = true;
    (sdkProvider as any).handleEvent({
      type: 'session.status',
      properties: {
        sessionID: 'sess-sdk-hdr',
        status: { type: 'retry', message: `rate limited for ${bearerSecret} / ${customHdrSecret}` },
      },
    });
    expect(JSON.stringify(sdkStatuses)).not.toContain(bearerSecret);
    expect(JSON.stringify(sdkStatuses)).not.toContain(customHdrSecret);

    (sdkProvider as any).emitError(sdkSid, { ...structuredErr });
    expect(JSON.stringify(sdkErrors)).not.toContain(bearerSecret);
    expect(JSON.stringify(sdkErrors)).not.toContain(customHdrSecret);
    await sdkProvider.endSession(sdkSid);

    // 2. OpenCodeV1CliProvider: pre-shaped ProviderError + emitError + session.status retry
    openCodeV1RuntimeHooks.start = async () => ({
      server: { url: 'http://127.0.0.1:42998', close: vi.fn(async () => {}) },
      client: {
        session: {
          create: async () => ({ data: { id: 'v1-sess-hdr', directory: '/tmp' } }),
          get: async () => ({ data: { id: 'v1-sess-hdr', directory: '/tmp' } }),
          message: async () => {
            const e: any = new Error('not found');
            e.status = 404;
            throw e;
          },
          messages: async () => ({ data: [] }),
          promptAsync: async () => {
            throw { ...structuredErr };
          },
        },
        event: {
          subscribe: async (subOpts?: { signal?: AbortSignal }) => ({
            stream: (async function* () {
              await new Promise<void>((resolve) => {
                if (subOpts?.signal?.aborted) { resolve(); return; }
                subOpts?.signal?.addEventListener('abort', () => resolve(), { once: true });
              });
            })(),
          }),
        },
      } as any,
    });

    const v1Provider = new OpenCodeV1CliProvider();
    (v1Provider as any).client = {};
    const v1Errors: any[] = [];
    const v1Statuses: any[] = [];
    v1Provider.onError((_sid, err) => v1Errors.push(err));
    v1Provider.onStatus((_sid, st) => v1Statuses.push(st));

    const v1Sid = await v1Provider.createSession({
      sessionKey: 'hdr-v1',
      sessionName: 'deck_hdr_v1',
      providerId: OPENCODE_SDK_AGENT_TYPE,
      fresh: true,
      cwd: '/tmp',
      env: envSecrets,
      opencodePreset: headerPreset,
    });

    await expect(v1Provider.send(v1Sid, 'hi')).rejects.toSatisfy((err: any) => {
      const s = JSON.stringify(err);
      expect(err.message).toContain('[REDACTED]');
      expect(s).not.toContain(bearerSecret);
      expect(s).not.toContain(customHdrSecret);
      expect(err.details?.headerEcho).toContain('[REDACTED]');
      expect(err.details?.nested?.[0]).toContain('[REDACTED]');
      expect(err.details?.sharedA?.siblingSecret).toContain('[REDACTED]');
      expect(err.details?.sharedB?.siblingSecret).toContain('[REDACTED]');
      expect(err.details?.cyclic?.self).toBe('[Circular]');
      expect(err.details?.cause?.message).toContain('[REDACTED]');
      return true;
    });

    const v1State = (v1Provider as any).sessions.get(v1Sid);
    v1State.busy = true;
    (v1Provider as any).handleEvent(v1State, {
      type: 'session.status',
      properties: {
        sessionID: 'v1-sess-hdr',
        status: { type: 'retry', message: `retry denied ${bearerSecret} ${customHdrSecret}` },
      },
    });
    expect(JSON.stringify(v1Statuses)).not.toContain(bearerSecret);
    expect(JSON.stringify(v1Statuses)).not.toContain(customHdrSecret);

    (v1Provider as any).emitError(v1Sid, { ...structuredErr });
    expect(JSON.stringify(v1Errors)).not.toContain(bearerSecret);
    expect(JSON.stringify(v1Errors)).not.toContain(customHdrSecret);
    await v1Provider.endSession(v1Sid);
  });

  it('keeps running session hot switches working against bound snapshot when preset is deleted, and refuses edited out-of-snapshot switches without destroying the live runtime until explicit restart', async () => {
    const home = mkTemp('oc-hot-edit-');
    const imcodesHome = join(home, '.imcodes');
    mkdirSync(imcodesHome, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('IMCODES_HOME', imcodesHome);

    const presetsPath = join(imcodesHome, 'cc-presets.json');
    const writePreset = (models: string[], baseUrl = 'http://127.0.0.1:18099') => {
      writeFileSync(
        presetsPath,
        JSON.stringify([
          {
            name: 'SnapEdit',
            authType: 'openai',
            wireApi: 'chat',
            env: {
              OPENAI_BASE_URL: baseUrl,
              OPENAI_API_KEY: 'sk-snap-secret',
              OPENAI_MODEL: models[0],
            },
            defaultModel: models[0],
            availableModels: models.map((id) => ({ id })),
            contextWindow: 128000,
          },
        ]),
        'utf8',
      );
    };
    writePreset(['m1', 'm2']);

    const initializedConfigs: SessionConfig[] = [];
    const sentMessages: string[] = [];
    const endCalls: string[] = [];
    const providerRegistry = await import('../../src/agent/provider-registry.js');
    const { launchTransportSession, stopTransportRuntimeSession, getTransportRuntime, relaunchSessionWithSettings } = await import('../../src/agent/session-manager.js');
    const { getSession, removeSession, flushStore } = await import('../../src/store/session-store.js');
    const { switchSessionModelNow, listSessionModelsNow } = await import('../../src/daemon/command-handler.js');

    let seq = 0;
    const fakeProvider = {
      id: OPENCODE_SDK_AGENT_TYPE,
      connectionMode: 'persistent' as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: true,
        multiTurn: true,
        attachments: false,
        contextWindow: 200000,
      },
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      createSession: vi.fn(async (cfg: SessionConfig) => {
        initializedConfigs.push(cfg);
        seq += 1;
        return `oc-snap-${seq}`;
      }),
      endSession: vi.fn(async (sid: string) => {
        endCalls.push(sid);
      }),
      send: vi.fn(async (_sid: string, payload: unknown) => {
        sentMessages.push(typeof payload === 'string' ? payload : JSON.stringify(payload));
        return {};
      }),
      onDelta: vi.fn(() => () => {}),
      onComplete: vi.fn(() => () => {}),
      onError: vi.fn(() => () => {}),
    };
    vi.spyOn(providerRegistry, 'getProvider').mockImplementation((id: string) => (
      id === OPENCODE_SDK_AGENT_TYPE ? (fakeProvider as any) : undefined
    ));
    vi.spyOn(providerRegistry, 'ensureProviderConnected').mockImplementation(async (id: string) => {
      if (id === OPENCODE_SDK_AGENT_TYPE) return fakeProvider as any;
      throw new Error(`Unexpected provider ${id}`);
    });

    const sessionName = `deck_oc_snap_edit_${Date.now()}`;
    try {
      await launchTransportSession({
        name: sessionName,
        projectName: 'oc_snap_edit',
        role: 'brain',
        agentType: OPENCODE_SDK_AGENT_TYPE,
        projectDir: home,
        fresh: true,
        providerResumeId: 'oc-snap-resume-1',
        ccPreset: 'SnapEdit',
        requestedModel: 'm1',
      });

      const initialCfg = initializedConfigs[0]!;
      const providerId = initialCfg.opencodePreset!.providerId;
      const initialRuntime = getTransportRuntime(sessionName)!;
      expect(initialRuntime.getOpencodePreset()?.hostIdentityKey).toBe(initialCfg.opencodePreset!.hostIdentityKey);

      // 1. Delete cc-presets.json while session is live -> hot switch within bound snapshot still works + listing still shows bound models
      rmSync(presetsPath, { force: true });
      const listedAfterDelete = await listSessionModelsNow(sessionName);
      expect(listedAfterDelete.ok).toBe(true);
      if (listedAfterDelete.ok) expect(listedAfterDelete.models).toEqual(['m1', 'm2']);

      const switchInSnap = await switchSessionModelNow(sessionName, 'm2');
      expect(switchInSnap.ok).toBe(true);
      expect(initializedConfigs).toHaveLength(1);
      expect(getSession(sessionName)?.activeModel).toBe(`${providerId}/m2`);

      // 2. Request unknown model while deleted -> refused without mutating record
      const badSwitch = await switchSessionModelNow(sessionName, 'm-nonexistent');
      expect(badSwitch.ok).toBe(false);
      expect(getSession(sessionName)?.activeModel).toBe(`${providerId}/m2`);

      // 3. Edit preset on disk adding m3 + updating baseUrl -> hot switch to m3 refuses cleanly asking for restart
      // AND leaves the existing runtime, providerSessionId, and activeModel intact so turns still run on m2!
      writePreset(['m1', 'm2', 'm3'], 'http://127.0.0.1:18100');
      const blockedEditSwitch = await switchSessionModelNow(sessionName, 'm3');
      expect(blockedEditSwitch.ok).toBe(false);
      expect(blockedEditSwitch.error).toContain('restart');
      expect(endCalls).toEqual([]);
      expect(getTransportRuntime(sessionName)).toBe(initialRuntime);
      expect(getSession(sessionName)?.providerSessionId).toBe('oc-snap-1');
      expect(getSession(sessionName)?.activeModel).toBe(`${providerId}/m2`);

      // Verify existing runtime still accepts a turn after the refused edited-preset switch
      await fakeProvider.send('oc-snap-1', 'still alive after refused switch');
      expect(sentMessages).toEqual(['still alive after refused switch']);

      // 4. Explicit restart applies the updated preset (new hostIdentityKey, new baseUrl, m3 in providerConfig)
      const recordBeforeRestart = getSession(sessionName)!;
      await relaunchSessionWithSettings(recordBeforeRestart, { requestedModel: 'm3' });
      expect(initializedConfigs).toHaveLength(2);
      const updatedCfg = initializedConfigs[1]!;
      expect(updatedCfg.opencodePreset?.baseUrl).toBe('http://127.0.0.1:18100/v1');
      expect(updatedCfg.opencodePreset?.hostIdentityKey).not.toBe(initialCfg.opencodePreset!.hostIdentityKey);
      expect(Object.keys(updatedCfg.opencodePreset!.providerConfig[providerId]!.models)).toContain('m3');
      expect(getTransportRuntime(sessionName)?.getOpencodePreset()?.hostIdentityKey).toBe(updatedCfg.opencodePreset!.hostIdentityKey);
      expect(getSession(sessionName)?.activeModel).toBe(`${providerId}/m3`);
    } finally {
      await stopTransportRuntimeSession(sessionName).catch(() => {});
      removeSession(sessionName);
      await flushStore().catch(() => {});
    }
  });
});
