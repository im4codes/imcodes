import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExecutionPoolMcpToolHandlers } from '../../src/daemon/execution-pool-mcp-tools.js';
import { mergeDefaultToolDeps, createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import { startHookServer } from '../../src/daemon/hook-server.js';
import { upsertSession, getSession, removeSession } from '../../src/store/session-store.js';
import * as bindFlow from '../../src/bind/bind-flow.js';
import {
  __resetSupervisorDefaultsCacheForTests,
  __setCachedSupervisorDefaultsForTests,
  getCachedSupervisorDefaults,
  getCachedSupervisorDefaultsMeta,
  refreshSupervisorDefaultsCache,
  SupervisorDefaultsAuthorityError,
  updateSupervisorDefaultsCacheWithResult,
} from '../../src/daemon/supervisor-defaults-cache.js';
import { configuredPools } from '../../src/daemon/supervision-auto-provision.js';
import { loadModelTierKnowledge, upsertModelTierKnowledge } from '../../src/daemon/model-tier-knowledge.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { SUPERVISION_MODE, normalizeSupervisorDefaultConfig } from '../../shared/supervision-config.js';
import { buildSupervisionExecutionCapabilityId } from '../../shared/supervision-execution-pool.js';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../shared/hook-session-credential.js';
import { IMCODES_RUNTIME_EPOCH_ENV, IMCODES_SESSION_INSTANCE_ID_ENV } from '../../shared/session-resource-lifecycle.js';
import { HookAuthorityUnavailableError } from '../../src/daemon/hook-port.js';
import { bindProcessSharedMachineActivity, clearProcessSharedMachineAuthoritiesForTests } from '../../src/daemon/shared-machine-authority-context.js';
import { SHARED_MACHINE_ACTIVITY_KIND, SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
} from '../../shared/supervision-config.js';

const tmpKnowledgeDirs: string[] = [];
function makeKnowledgeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-pool-mcp-'));
  tmpKnowledgeDirs.push(dir);
  return join(dir, 'model-tier-knowledge.json');
}
afterEach(() => {
  while (tmpKnowledgeDirs.length > 0) {
    rmSync(tmpKnowledgeDirs.pop()!, { recursive: true, force: true });
  }
});

const caller = { sessionName: 'deck_brain', projectName: 'p', userId: 'u', serverId: 's', providerId: 'p', projectRoot: '/p', transport: 'in_process', namespace: { scope: 'user_private', userId: 'u' } } as McpRuntimeCaller;
function defaults() {
  const config = { agentType: 'codex', providerFamily: 'openai', runtimeType: 'process' as const, model: 'gpt-5.4' };
  return normalizeSupervisorDefaultConfig({ backend: 'codex', model: 'gpt-5.4', executionPools: {
    state: 'configured', primaryDevelopmentPool: { configs: [{ ...config, role: 'executor', capabilityId: buildSupervisionExecutionCapabilityId(config) }], controls: { maxConcurrency: 8 } }, economyTaskPool: { configs: [], controls: { maxConcurrency: 2 } },
  }, mode: SUPERVISION_MODE.SUPERVISED, pairEngine: 'pairs', pairMaxConcurrency: 8 });
}

describe('execution pool MCP tools', () => {
  it('gets the configured pool and preserves explicit role', async () => {
    const handlers = createExecutionPoolMcpToolHandlers(caller, { getDefaults: defaults, isProjectBrain: () => true });
    await expect(handlers.execution_pool_get()).resolves.toMatchObject({ status: 'ok', configured: true, entries: [{ role: 'executor', enabled: true }], autoPairingEnabled: true });
  });

  it('refuses local GET and SET when authority cannot be resolved, including learning-only edits', async () => {
    const reject = async () => { throw new SupervisorDefaultsAuthorityError('authority lookup failed'); };
    const saveKnowledge = vi.fn();
    const handlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: reject, setDefaults: reject, saveKnowledge, isProjectBrain: () => true,
    });
    const forbidden = { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN };
    const learnedModelTiers = [{ provider: 'codex-sdk', model: 'test-model', tier: 'secondary' }];
    await expect(handlers.execution_pool_get()).resolves.toMatchObject(forbidden);
    await expect(handlers.execution_pool_set({ learnedModelTiers })).resolves.toMatchObject(forbidden);
    await expect(handlers.execution_pool_set({ learnedModelTiers, concurrencyCap: 2 })).resolves.toMatchObject(forbidden);
    expect(saveKnowledge).not.toHaveBeenCalled();
  });
  it('sets entries and policy through the Brain-only gate', async () => {
    let saved = defaults();
    const setDefaults = vi.fn(async (_caller, mutate) => { saved = mutate(saved); return saved; });
    const handlers = createExecutionPoolMcpToolHandlers(caller, { getDefaults: () => saved, setDefaults, isProjectBrain: () => true });
    const result = await handlers.execution_pool_set({ entries: [{ model: 'gpt-5.4', provider: 'codex', role: 'auditor' }], autoPairingEnabled: true, auditByDefault: true, concurrencyCap: 4 });
    expect(result).toMatchObject({ status: 'ok', entries: [{ role: 'auditor' }], auditByDefault: true, concurrencyCap: 4 });
    expect(setDefaults).toHaveBeenCalledOnce();
  });
  it('sets gemini-3.8-flash-high executor and gpt-6.1-sol auditor entries and maps to modern transport runtimes', async () => {
    let saved = defaults();
    const setDefaults = vi.fn(async (_caller, mutate) => { saved = mutate(saved); return saved; });
    const handlers = createExecutionPoolMcpToolHandlers(caller, { getDefaults: () => saved, setDefaults, isProjectBrain: () => true });
    const result = await handlers.execution_pool_set({
      entries: [
        { model: 'gemini-3.8-flash-high', provider: 'google', role: 'executor' },
        { model: 'gpt-6.1-sol', provider: 'openai', role: 'auditor' },
      ],
      autoPairingEnabled: true,
    });
    expect(result).toMatchObject({
      status: 'ok',
      entries: [
        { model: 'gemini-3.8-flash-high', role: 'executor' },
        { model: 'gpt-6.1-sol', role: 'auditor' },
      ],
      autoPairingEnabled: true,
    });
    expect(saved.executionPools.primaryDevelopmentPool.configs).toMatchObject([
      { agentType: 'agy-sdk', providerFamily: 'google', runtimeType: 'transport', model: 'gemini-3.8-flash-high', role: 'executor' },
      { agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-6.1-sol', role: 'auditor' },
    ]);
  });
  it('maps generic google provider to agy-sdk transport and rejects explicit deprecated gemini/gemini-sdk providers', async () => {
    let saved = defaults();
    const setDefaults = vi.fn(async (_caller, mutate) => { saved = mutate(saved); return saved; });
    const handlers = createExecutionPoolMcpToolHandlers(caller, { getDefaults: () => saved, setDefaults, isProjectBrain: () => true });

    // 1. Generic google maps to agy-sdk transport even for legacy Gemini model names
    const res1 = await handlers.execution_pool_set({
      entries: [{ model: 'gemini-2.5-pro', provider: 'google', role: 'executor' }],
    });
    expect(res1).toMatchObject({ status: 'ok', entries: [{ role: 'executor' }] });
    expect(saved.executionPools.primaryDevelopmentPool.configs[0]).toMatchObject({
      agentType: 'agy-sdk',
      providerFamily: 'google',
      runtimeType: 'transport',
      model: 'gemini-2.5-pro',
      role: 'executor',
    });

    // 2. Explicit deprecated 'gemini' / 'gemini-sdk' providers are rejected cleanly
    await expect(handlers.execution_pool_set({
      entries: [{ model: 'gemini-3.8-flash-high', provider: 'gemini', role: 'executor' }],
    })).resolves.toMatchObject({ status: 'error' });
    await expect(handlers.execution_pool_set({
      entries: [{ model: 'gemini-3.8-flash-high', provider: 'gemini-sdk', role: 'executor' }],
    })).resolves.toMatchObject({ status: 'error' });

    // 3. Explicit provider 'agy-sdk' maps to agy-sdk transport regardless of model
    const res3 = await handlers.execution_pool_set({
      entries: [{ model: 'gemini-2.5-pro', provider: 'agy-sdk', role: 'executor' }],
    });
    expect(res3).toMatchObject({ status: 'ok' });
    expect(saved.executionPools.primaryDevelopmentPool.configs[0]).toMatchObject({
      agentType: 'agy-sdk',
      providerFamily: 'google',
      runtimeType: 'transport',
      model: 'gemini-2.5-pro',
      role: 'executor',
    });

    // 4. Whitespace trimming and case-insensitivity
    const res4 = await handlers.execution_pool_set({
      entries: [{ model: '  gemini-4-argon-medium  ', provider: '  Google  ', role: 'auditor' }],
    });
    expect(res4).toMatchObject({ status: 'ok' });
    expect(saved.executionPools.primaryDevelopmentPool.configs[0]).toMatchObject({
      agentType: 'agy-sdk',
      providerFamily: 'google',
      runtimeType: 'transport',
      model: 'gemini-4-argon-medium',
      role: 'auditor',
    });
  });
  it('reports persistence failure rather than projecting an unsaved role as success', async () => {
    const handlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: defaults, setDefaults: async () => null, isProjectBrain: () => true,
    });
    await expect(handlers.execution_pool_set({ entries: [{ model: 'gpt-5.4', provider: 'codex', role: 'auditor' }] }))
      .resolves.toMatchObject({ status: 'error', reason: 'internal_error' });
    await expect(handlers.execution_pool_get()).resolves.toMatchObject({ entries: [{ role: 'executor' }] });
  });
  it('refuses mutation from a non-Brain and reports unconfigured pools', async () => {
    const handlers = createExecutionPoolMcpToolHandlers(caller, { getDefaults: () => null, isProjectBrain: () => true });
    await expect(handlers.execution_pool_get()).resolves.toMatchObject({ status: 'ok', configured: false, askUser: expect.stringContaining('execution_pool_set') });
    const unauthorized = createExecutionPoolMcpToolHandlers(caller, { getDefaults: () => defaults(), isProjectBrain: () => false });
    await expect(unauthorized.execution_pool_set({ autoPairingEnabled: true })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    await expect(unauthorized.execution_pool_get()).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
  });

  it('supports unknown-model detection -> learnedModelTiers disk persistence -> cross-instance recommendation & atomic batch pool save', async () => {
    const knowledgeFile = makeKnowledgeFile();
    let saved = normalizeSupervisorDefaultConfig({
      backend: 'claude-code-sdk',
      model: 'sonnet',
      executionPools: {
        state: 'legacy_unconfigured',
        primaryDevelopmentPool: { configs: [] },
        economyTaskPool: { configs: [] },
      },
    });
    const setDefaults = vi.fn(async (_caller, mutate) => { saved = mutate(saved); return saved; });

    const makeHandlers = () => createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults,
      isProjectBrain: () => true,
      loadKnowledge: () => loadModelTierKnowledge(knowledgeFile),
      saveKnowledge: (updates) => upsertModelTierKnowledge(updates, knowledgeFile),
      probeSdks: () => ({
        currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet' },
        sdks: [
          {
            provider: 'claude-code-sdk',
            providerFamily: 'anthropic',
            loggedIn: true,
            models: ['claude-aurora-7', 'sonnet', 'haiku'],
            tiers: { secondary: 'sonnet', flagship: 'sonnet', economy: 'haiku' },
            unknownModels: ['claude-aurora-7'],
            source: 'live_catalog',
          },
          {
            provider: 'codex-sdk',
            providerFamily: 'openai',
            loggedIn: true,
            models: ['gpt-7-quasar', 'gpt-8-sol', 'gpt-8-luna'],
            tiers: { secondary: 'gpt-8-sol', flagship: 'gpt-8-sol', economy: 'gpt-8-luna' },
            unknownModels: ['gpt-7-quasar'],
            source: 'live_catalog',
          },
        ],
      }),
    });

    // 1. Initial get flags both unknown models and sets needsModelResearch: true
    const firstGet = await makeHandlers().execution_pool_get();
    expect(firstGet).toMatchObject({
      status: 'ok',
      configured: false,
      needsModelResearch: true,
      unknownModels: [
        { provider: 'claude-code-sdk', model: 'claude-aurora-7' },
        { provider: 'codex-sdk', model: 'gpt-7-quasar' },
      ],
      customAllowed: true,
    });

    // 2. Learning model tiers ONLY must NOT touch or mutate existing pool defaults
    const learnResult = await makeHandlers().execution_pool_set({
      learnedModelTiers: [
        { provider: 'claude-code-sdk', model: 'claude-aurora-7', tier: 'flagship', source: 'web_search' },
        { provider: 'codex-sdk', model: 'gpt-7-quasar', tier: 'secondary', source: 'web_search' },
      ],
    });
    expect(setDefaults).not.toHaveBeenCalled();
    expect(learnResult).toMatchObject({
      status: 'ok',
      configured: false,
      learnedModelsUpdated: 2,
      needsModelResearch: false,
      unknownModels: [],
    });

    // 3. New handler instance reloads persisted knowledge from disk and surfaces newly learned models in presets with auto-apply guidance
    const reloadedGet = await makeHandlers().execution_pool_get();
    expect(reloadedGet).toMatchObject({
      status: 'ok',
      needsModelResearch: false,
      unknownModels: [],
      recommendedPresets: expect.arrayContaining([
        expect.objectContaining({
          id: 'balanced_cross_vendor',
          recommended: true,
          primaryEntries: [
            { provider: 'claude-code-sdk', model: 'sonnet', role: 'executor', enabled: true },
            { provider: 'codex-sdk', model: 'gpt-8-sol', role: 'auditor', enabled: true },
          ],
          economyEntries: [
            { provider: 'claude-code-sdk', model: 'haiku', role: 'both', enabled: true },
          ],
        }),
      ]),
    });
    expect(String(reloadedGet.askUser)).toContain('directly apply the recommended: true preset via execution_pool_set');
    expect(String(reloadedGet.askUser)).toContain('without waiting for confirmation');
    expect(String(reloadedGet.askUser)).toContain('scope: "device"');
    expect(String(reloadedGet.askUser)).toContain('actual concurrencyCap returned by execution_pool_set');
    expect(String(reloadedGet.askUser)).toContain('Settings → Execution Pool');
    expect(String(reloadedGet.askUser)).toContain('executionPoolHandled: true');
    expect(String(reloadedGet.askUser)).not.toContain('Wait for user confirmation before calling execution_pool_set');

    const { PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_GUIDANCE } = await import('../../src/daemon/execution-pool-mcp-tools.js');
    expect(PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_GUIDANCE).toContain('actual concurrencyCap returned by execution_pool_set');
    expect(PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_GUIDANCE).toContain('brainModelHint');
    expect(PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_GUIDANCE).toContain('Settings → Execution Pool');

    // 4. Atomic batch write of primaryEntries + economyEntries accepts completely new/unknown model IDs and returns custom concurrencyCap
    const batchResult = await makeHandlers().execution_pool_set({
      primaryEntries: [
        { provider: 'claude-code-sdk', model: 'claude-aurora-7', role: 'executor' },
        { provider: 'codex-sdk', model: 'gpt-7-quasar', role: 'auditor' },
      ],
      economyEntries: [
        { provider: 'codex-sdk', model: 'nova-x1', role: 'both' },
      ],
      concurrencyCap: 7,
      autoPairingEnabled: true,
      auditByDefault: true,
    });
    expect(setDefaults).toHaveBeenCalledOnce();
    expect(batchResult).toMatchObject({
      status: 'ok',
      configured: true,
      autoPairingEnabled: true,
      auditByDefault: true,
      concurrencyCap: 7,
      entries: [
        { provider: 'claude-code-sdk', model: 'claude-aurora-7', role: 'executor', pool: 'primary', enabled: true },
        { provider: 'codex-sdk', model: 'gpt-7-quasar', role: 'auditor', pool: 'primary', enabled: true },
        { provider: 'codex-sdk', model: 'nova-x1', role: 'both', pool: 'economy', enabled: true },
      ],
    });
  });

  it('rejects ambiguous entries + primaryEntries combination and invalid learnedModelTiers payloads', async () => {
    let saved = defaults();
    const handlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults: async (_caller, mutate) => { saved = mutate(saved); return saved; },
      isProjectBrain: () => true,
    });
    await expect(handlers.execution_pool_set({
      entries: [{ provider: 'codex-sdk', model: 'gpt-6-sol' }],
      primaryEntries: [{ provider: 'codex-sdk', model: 'gpt-6-sol' }],
    })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
    await expect(handlers.execution_pool_set({
      learnedModelTiers: [{ provider: 'codex-sdk', model: 'x', tier: 'invalid-tier' }],
    })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
  });

  it.each(['daemon RPC', 'legacy stdio fallback'])('reads and saves a shared host pool with live owner authority through %s', async (path) => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-pool-rpc-'));
    tmpKnowledgeDirs.push(dir);
    const rpcSessionName = 'deck_brain_rpc_test';
    const brainRecord = {
      name: rpcSessionName,
      projectName: 'p-rpc',
      role: 'brain' as const,
      agentType: 'claude-code-sdk',
      projectDir: dir,
      state: 'running' as const,
      sessionInstanceId: 'inst-rpc-1',
      runtimeEpoch: 'epoch-rpc-1',
      hookCredential: 'cred-rpc-1',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    };
    upsertSession(brainRecord);
    const persistedBrain = getSession(rpcSessionName)!;
    const sessionInstanceId = persistedBrain.sessionInstanceId ?? 'inst-rpc-1';
    const runtimeEpoch = persistedBrain.runtimeEpoch ?? 'epoch-rpc-1';
    const identity = { sessionInstanceId, runtimeEpoch };
    const ownerAuthority = 'test-owner-authority';
    bindProcessSharedMachineActivity(rpcSessionName, identity, {
      kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER,
      authority: ownerAuthority,
    });
    __resetSupervisorDefaultsCacheForTests();
    const initialUnconfigured = normalizeSupervisorDefaultConfig({
      backend: 'claude-code-sdk',
      model: 'sonnet',
      executionPools: {
        state: 'legacy_unconfigured',
        primaryDevelopmentPool: { configs: [] },
        economyTaskPool: { configs: [] },
      },
    });
    __setCachedSupervisorDefaultsForTests(initialUnconfigured);

    let remoteAccountDefaults: Record<string, unknown> = initialUnconfigured;
    let remoteDeviceOverride: { enabled: boolean; defaults: Record<string, unknown> } | null = null;
    let savedScope: string | undefined;
    let savedDefaults: Record<string, unknown> | undefined;
    vi.spyOn(bindFlow, 'loadCredentials').mockResolvedValue({
      workerUrl: 'http://127.0.0.1:9',
      serverId: 's',
      token: 'tok-test',
    } as any);
    let rejectWrite = false;
    const participantAuthority = 'test-participant-authority';
    const fetchDefaults = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const authHeader = new Headers(init?.headers).get(SHARED_MACHINE_AUTHORITY_HEADER);
      if (authHeader !== ownerAuthority && authHeader !== participantAuthority) {
        return Response.json({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' }, { status: 403 });
      }
      const isParticipantAuth = authHeader === participantAuthority;
      savedScope = undefined;
      savedDefaults = undefined;
      if ((init?.method ?? 'GET') === 'PUT') {
        if (rejectWrite) return Response.json({ error: 'forbidden' }, { status: 403 });
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: Record<string, unknown>; scope?: string };
        if (isParticipantAuth && body.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT) {
          return Response.json({ error: 'forbidden', reason: 'shared_participant_account_defaults_forbidden' }, { status: 403 });
        }
        if (body.defaults) {
          if (isParticipantAuth || body.scope === SUPERVISION_DEFAULTS_SCOPE.DEVICE || (body.scope === undefined && remoteDeviceOverride?.enabled)) {
            remoteDeviceOverride = { enabled: true, defaults: body.defaults };
            savedScope = SUPERVISION_DEFAULTS_SCOPE.DEVICE;
            savedDefaults = body.defaults;
          } else {
            remoteAccountDefaults = body.defaults;
            savedScope = SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
            savedDefaults = body.defaults;
          }
        }
      }
      const effectiveDefaults = remoteDeviceOverride?.enabled ? remoteDeviceOverride.defaults : remoteAccountDefaults;
      const scope = remoteDeviceOverride?.enabled ? SUPERVISION_DEFAULTS_SCOPE.DEVICE : SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
      return new Response(JSON.stringify({
        defaults: effectiveDefaults,
        ...(isParticipantAuth ? {} : { accountDefaults: remoteAccountDefaults }),
        deviceOverrideEnabled: Boolean(remoteDeviceOverride?.enabled),
        scope,
        ...(savedScope ? { savedScope, savedDefaults } : {}),
        writableScope: isParticipantAuth ? SUPERVISION_DEFAULTS_SCOPE.DEVICE : SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
        supportedScopes: isParticipantAuth
          ? [SUPERVISION_DEFAULTS_SCOPE.DEVICE]
          : [SUPERVISION_DEFAULTS_SCOPE.ACCOUNT, SUPERVISION_DEFAULTS_SCOPE.DEVICE],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchDefaults);

    const started = await startHookServer(vi.fn(), {
      authorityHome: dir,
      memoryMcpServerId: 's',
      bindListener: (srv) => new Promise((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(0, '127.0.0.1', () => resolveListen());
      }),
    });

    const rpcCaller: McpRuntimeCaller = {
      sessionName: rpcSessionName,
      projectName: 'p-rpc',
      userId: 'u',
      serverId: 's',
      providerId: 'claude-code-sdk',
      projectRoot: dir,
      transport: 'stdio',
      namespace: { scope: 'user_private', userId: 'u' },
    };
    const env = {
      [IMCODES_SESSION_INSTANCE_ID_ENV]: sessionInstanceId,
      [IMCODES_RUNTIME_EPOCH_ENV]: runtimeEpoch,
      [HOOK_SESSION_CREDENTIAL_ENV]: 'cred-rpc-1',
    };
    const mergedDeps = mergeDefaultToolDeps(
      rpcCaller,
      {},
      { sessionName: rpcSessionName, sessionInstanceId, runtimeEpoch },
      {
        env,
        hookCredential: 'cred-rpc-1',
        resolveHookPort: async () => started.port,
        resolveHookAuthority: async () => ({ ok: true, port: started.port, source: 'test' } as any),
      },
    );
    if (path === 'legacy stdio fallback') {
      mergedDeps.invokeDaemonExecutionPoolTool = async () => {
        throw Object.assign(new Error('legacy hook status 404'), { statusCode: 404 });
      };
    }
    const server = createMemoryMcpServer(rpcCaller, mergedDeps, {}, { isProjectBrain: () => true }, { toolCatalogMode: 'static_full' });
    const client = new Client({ name: 'pool-rpc-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      // Before execution_pool_set: daemon cache is unconfigured
      expect(configuredPools(brainRecord)).toBeUndefined();

      const toolResponse = await client.callTool({
        name: 'execution_pool_set',
        arguments: {
          primaryEntries: [
            { provider: 'claude-code-sdk', model: 'claude-fable-6', role: 'executor' },
            { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor' },
          ],
          autoPairingEnabled: true,
          auditByDefault: true,
        },
      });
      if ((toolResponse as { isError?: boolean }).isError) {
        throw new Error(`Unexpected MCP tool error: ${JSON.stringify(toolResponse)}`);
      }
      const structured = (toolResponse as { structuredContent?: Record<string, unknown> }).structuredContent;
      expect(structured).toMatchObject({
        status: 'ok',
        configured: true,
        autoPairingEnabled: true,
        auditByDefault: true,
      });

      // Immediately after execution_pool_set (no WS SUPERVISOR_DEFAULTS_CHANGED received):
      // main daemon cache & configuredPools() already reflect the new cross-SDK pool!
      const poolsAfter = configuredPools(brainRecord);
      expect(poolsAfter?.state).toBe('configured');
      expect(poolsAfter?.primaryDevelopmentPool.configs).toMatchObject([
        { agentType: 'claude-code-sdk', model: 'claude-fable-6', role: 'executor' },
        { agentType: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor' },
      ]);
      expect(getCachedSupervisorDefaults()?.executionPools.state).toBe('configured');

      const read = () => client.callTool({ name: 'execution_pool_get', arguments: {} });
      const setCap = () => client.callTool({ name: 'execution_pool_set', arguments: { concurrencyCap: 6 } });
      await expect(read()).resolves.toMatchObject({ structuredContent: { status: 'ok', configured: true } });
      expect(fetchDefaults.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PUT', 'GET']);

      const forbidden = { structuredContent: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN } };
      rejectWrite = true;
      await expect(setCap()).resolves.toMatchObject(forbidden);
      expect(fetchDefaults.mock.calls.at(-1)?.[1]?.method).toBe('PUT');
      rejectWrite = false;

      clearProcessSharedMachineAuthoritiesForTests();
      // A missing owner token is refused by the shared host despite the warm cache.
      await expect(read()).resolves.toMatchObject(forbidden);
      await expect(setCap()).resolves.toMatchObject(forbidden);
      expect(fetchDefaults.mock.calls.at(-1)?.[1]?.method).toBe('GET');

      bindProcessSharedMachineActivity(rpcSessionName, identity, {
        kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'participant-user-1', authority: participantAuthority,
      });
      const accountSnapshotBeforeParticipant = JSON.stringify(remoteAccountDefaults);
      // Verified participant can read effective pool (seeing writableScope='device').
      // On new daemon RPC, participant write succeeds with scope='device'; on legacy 404 daemon hook,
      // explicit/participant scoped writes fail closed with FEATURE_DISABLED requiring daemon upgrade.
      const partReadRes = await read();
      expect(partReadRes.structuredContent).toMatchObject({
        status: 'ok',
        configured: true,
        writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      });
      if (path === 'daemon RPC') {
        await expect(setCap()).resolves.toMatchObject({
          structuredContent: {
            status: 'ok',
            configured: true,
            concurrencyCap: 6,
            scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
            deviceOverrideEnabled: true,
            writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
            notice: expect.stringContaining('device-local override'),
          },
        });
        // Owner account-wide defaults remained untouched; PUT carried scope='device'.
        expect(JSON.stringify(remoteAccountDefaults)).toBe(accountSnapshotBeforeParticipant);
        const lastParticipantPut = JSON.parse(String(fetchDefaults.mock.calls.at(-1)?.[1]?.body ?? '{}'));
        expect(lastParticipantPut.scope).toBe(SUPERVISION_DEFAULTS_SCOPE.DEVICE);
      } else {
        await expect(setCap()).resolves.toMatchObject({
          structuredContent: {
            status: 'error',
            reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
            message: expect.stringContaining('upgrade or restart'),
          },
        });
        expect(JSON.stringify(remoteAccountDefaults)).toBe(accountSnapshotBeforeParticipant);
      }

      // Participant explicitly requesting scope='account' downgrades to scope='device' with failure notice
      // on daemon RPC (never mutating owner account defaults); legacy 404 daemon hook still fails closed.
      if (path === 'daemon RPC') {
        await expect(client.callTool({
          name: 'execution_pool_set',
          arguments: { concurrencyCap: 3, scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT },
        })).resolves.toMatchObject({
          structuredContent: {
            status: 'ok',
            configured: true,
            concurrencyCap: 3,
            scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
            savedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
            deviceOverrideEnabled: true,
            writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
            accountUpdateFailed: true,
            downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
            accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
            notice: expect.stringContaining('device-local override'),
          },
        });
        expect(JSON.stringify(remoteAccountDefaults)).toBe(accountSnapshotBeforeParticipant);
      } else {
        const beforeLegacyRefusal = fetchDefaults.mock.calls.length;
        await expect(client.callTool({
          name: 'execution_pool_set',
          arguments: { concurrencyCap: 3, scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT },
        })).resolves.toMatchObject({
          structuredContent: {
            status: 'error',
            reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
            message: expect.stringContaining('upgrade or restart'),
          },
        });
        expect(fetchDefaults).toHaveBeenCalledTimes(beforeLegacyRefusal);
        expect(JSON.stringify(remoteAccountDefaults)).toBe(accountSnapshotBeforeParticipant);
      }

      // Mixed owner+participant window loses authority and fails closed.
      bindProcessSharedMachineActivity(rpcSessionName, identity, {
        kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: ownerAuthority,
      });
      const beforeMixedRequests = fetchDefaults.mock.calls.length;
      await expect(read()).resolves.toMatchObject(forbidden);
      await expect(setCap()).resolves.toMatchObject(forbidden);
      if (path === 'daemon RPC') {
        expect(fetchDefaults).toHaveBeenCalledTimes(beforeMixedRequests);
      } else {
        // Legacy stdio fallback drops the authority header (zero token leakage) and lets the server reject both calls.
        const mixedCalls = fetchDefaults.mock.calls.slice(beforeMixedRequests);
        expect(mixedCalls).toHaveLength(2);
        for (const [, init] of mixedCalls) {
          const headers = new Headers(init?.headers);
          expect(headers.get('x-imcodes-shared-machine-authority')).toBeNull();
        }
      }
    } finally {
      await client.close();
      await new Promise<void>((resolveClose) => started.server.close(() => resolveClose()));
      removeSession(rpcSessionName);
      clearProcessSharedMachineAuthoritiesForTests();
      __resetSupervisorDefaultsCacheForTests();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('falls back to local execution_pool_get on ECONNREFUSED, timeout, and legacy 404 while refusing auth rejections and ambiguous SET commits', async () => {
    let saved = defaults();
    const setDefaults = vi.fn(async (_caller, mutate) => { saved = mutate(saved); return saved; });
    const probeSdks = vi.fn(async () => ({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet' },
      sdks: [],
    }));

    // 1. Legacy 404 -> both GET and SET safely fall back to local handlers
    const handlers404 = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults,
      probeSdks,
      isProjectBrain: () => true,
      invokeDaemonTool: async () => {
        const err = new Error('hook send failed with status 404') as Error & { statusCode?: number };
        err.statusCode = 404;
        throw err;
      },
    });
    await expect(handlers404.execution_pool_get()).resolves.toMatchObject({ status: 'ok', configured: true });
    await expect(handlers404.execution_pool_set({ autoPairingEnabled: false })).resolves.toMatchObject({ status: 'ok', autoPairingEnabled: false });
    expect(probeSdks).toHaveBeenCalledTimes(2);
    expect(setDefaults).toHaveBeenCalledTimes(1);

    // 2. Hook unreachable (ECONNREFUSED / HookAuthorityUnavailableError) -> GET falls back locally; SET preserves daemon boundary
    setDefaults.mockClear();
    const handlersConnRefused = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults,
      probeSdks,
      isProjectBrain: () => true,
      invokeDaemonTool: async () => {
        const err = new Error('connect ECONNREFUSED 127.0.0.1:59999') as NodeJS.ErrnoException;
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });
    await expect(handlersConnRefused.execution_pool_get()).resolves.toMatchObject({ status: 'ok', configured: true });
    await expect(handlersConnRefused.execution_pool_set({ autoPairingEnabled: true })).resolves.toMatchObject({
      status: 'error',
      reason: 'internal_error',
    });
    expect(setDefaults).not.toHaveBeenCalled();

    const handlersHookUnavailable = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults,
      probeSdks,
      isProjectBrain: () => true,
      invokeDaemonTool: async () => {
        throw new HookAuthorityUnavailableError('hook_port_missing', '/execution-pool/tool', 'missing');
      },
    });
    await expect(handlersHookUnavailable.execution_pool_get()).resolves.toMatchObject({ status: 'ok', configured: true });

    // 3. Hook request timeout -> GET falls back locally; SET does NOT blindly rewrite ambiguous commit outcome
    const handlersTimeout = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults,
      probeSdks,
      isProjectBrain: () => true,
      invokeDaemonTool: async () => {
        throw new Error('hook request timed out after 120000ms');
      },
    });
    await expect(handlersTimeout.execution_pool_get()).resolves.toMatchObject({ status: 'ok', configured: true });
    await expect(handlersTimeout.execution_pool_set({ autoPairingEnabled: true })).resolves.toMatchObject({
      status: 'error',
      reason: 'internal_error',
      message: expect.stringContaining('read execution_pool_get before retrying'),
    });
    expect(setDefaults).not.toHaveBeenCalled();

    // 4. Auth / scope refusal (403) -> NEVER falls back on GET or SET
    probeSdks.mockClear();
    const handlersAuthDenied = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults,
      probeSdks,
      isProjectBrain: () => true,
      invokeDaemonTool: async () => {
        const err = new Error('daemon_execution_pool_identity_unavailable') as Error & { statusCode?: number };
        err.statusCode = 403;
        throw err;
      },
    });
    await expect(handlersAuthDenied.execution_pool_get()).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    await expect(handlersAuthDenied.execution_pool_set({ autoPairingEnabled: true })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(probeSdks).not.toHaveBeenCalled();
    expect(setDefaults).not.toHaveBeenCalled();
  });

  it('switches askUser guidance to ask-user-first without announcing an active pool when only unknown models exist and recommendedPresets is empty', async () => {
    const { classifySdkModelTiers } = await import('../../shared/supervision-execution-pool.js');
    const classified = classifySdkModelTiers('codex-sdk', ['nova-x1']);
    expect(classified.unknownModels).toEqual(['nova-x1']);
    expect(classified.tiers).toEqual({});

    const handlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => normalizeSupervisorDefaultConfig({
        backend: 'codex-sdk',
        model: 'nova-x1',
        executionPools: {
          state: 'legacy_unconfigured',
          primaryDevelopmentPool: { configs: [] },
          economyTaskPool: { configs: [] },
        },
      }),
      isProjectBrain: () => true,
      loadKnowledge: () => [],
      probeSdks: () => ({
        currentBrain: { provider: 'codex-sdk', providerFamily: 'openai', model: 'nova-x1' },
        sdks: [
          {
            provider: 'codex-sdk',
            providerFamily: 'openai',
            loggedIn: true,
            ...classified,
            source: 'live_catalog',
          },
        ],
      }),
    });

    const res = await handlers.execution_pool_get();
    expect(res).toMatchObject({
      status: 'ok',
      configured: false,
      needsModelResearch: true,
      unknownModels: [{ provider: 'codex-sdk', model: 'nova-x1' }],
      recommendedPresets: [],
    });
    expect(String(res.askUser)).toContain('recommendedPresets remains empty');
    expect(String(res.askUser)).toContain('ask the user');
    expect(String(res.askUser)).not.toContain('without waiting for approval');
  });

  it('returns concurrencyCap 15 by default and preserves explicit custom concurrencyCap values', async () => {
    const defaulted = normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-6-luna' });
    const defaultHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => defaulted,
      isProjectBrain: () => true,
      loadKnowledge: () => [],
    });
    await expect(defaultHandlers.execution_pool_get()).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 15,
    });

    const explicit = normalizeSupervisorDefaultConfig({
      backend: 'codex-sdk',
      model: 'gpt-6-luna',
      pairMaxConcurrency: 12,
    });
    const explicitHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => explicit,
      isProjectBrain: () => true,
      loadKnowledge: () => [],
    });
    await expect(explicitHandlers.execution_pool_get()).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 12,
    });
  });

  it('enforces scope boundaries for verified participant, external CLI, ambiguous, sub-session, and owner device-scope calls', async () => {
    let saved = defaults();
    const seenSetOpts: Array<{ scope?: string } | undefined> = [];
    const setDefaults = vi.fn(async (_caller, mutate, opts) => {
      seenSetOpts.push(opts);
      saved = mutate(saved);
      return saved;
    });

    // 1. Verified participant turn: GET returns writableScope='device', SET forces scope='device', scope='account' returns SCOPE_FORBIDDEN
    const participantHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      getDefaultsMeta: () => ({ scope: 'account', deviceOverrideEnabled: false, writableScope: 'device' }),
      setDefaults,
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'participant' }),
    });
    await expect(participantHandlers.execution_pool_get()).resolves.toMatchObject({
      status: 'ok',
      scope: 'account',
      deviceOverrideEnabled: false,
      writableScope: 'device',
      notice: expect.stringContaining('device-local override'),
    });
    await expect(participantHandlers.execution_pool_set({ concurrencyCap: 5 })).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 5,
      scope: 'device',
      deviceOverrideEnabled: true,
      writableScope: 'device',
    });
    expect(seenSetOpts.at(-1)).toEqual({
      scope: 'device',
      auditSource: {
        toolName: 'execution_pool_set',
        sourceSessionName: 'deck_brain',
        sourceProjectName: 'p',
      },
    });
    await expect(participantHandlers.execution_pool_set({ concurrencyCap: 3, scope: 'account' })).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 3,
      scope: 'device',
      savedScope: 'device',
      deviceOverrideEnabled: true,
      writableScope: 'device',
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: expect.stringContaining('device-local override'),
    });
    expect(seenSetOpts.at(-1)).toEqual({
      scope: 'device',
      auditSource: {
        toolName: 'execution_pool_set',
        sourceSessionName: 'deck_brain',
        sourceProjectName: 'p',
      },
    });

    // 1b. Shared-host owner turn (writableScope='device'): GET notices device-local restriction,
    //     omitted scope saves to device, explicit scope='account' downgrades to device with failure notice.
    const sharedOwnerHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      getDefaultsMeta: () => ({ scope: 'account', deviceOverrideEnabled: false, writableScope: 'device' }),
      setDefaultsWithResult: async (_caller, mutate, opts) => {
        seenSetOpts.push(opts);
        saved = mutate(saved);
        return {
          defaults: saved,
          effectiveDefaults: saved,
          scope: 'device',
          savedScope: 'device',
          deviceOverrideEnabled: true,
          writableScope: 'device',
          supportedScopes: ['device'],
        };
      },
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
    });
    await expect(sharedOwnerHandlers.execution_pool_get()).resolves.toMatchObject({
      status: 'ok',
      writableScope: 'device',
      notice: expect.stringContaining('device-local override'),
    });
    const sharedOwnerAccountRes = await sharedOwnerHandlers.execution_pool_set({ concurrencyCap: 4, scope: 'account' });
    expect(sharedOwnerAccountRes).toMatchObject({
      status: 'ok',
      concurrencyCap: 4,
      scope: 'device',
      savedScope: 'device',
      deviceOverrideEnabled: true,
      writableScope: 'device',
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: expect.stringContaining('device-local override'),
    });
    expect(seenSetOpts.at(-1)?.scope).toBe('account');
    const sharedOwnerOmitRes = await sharedOwnerHandlers.execution_pool_set({ concurrencyCap: 5 });
    expect(sharedOwnerOmitRes).toMatchObject({
      status: 'ok',
      concurrencyCap: 5,
      scope: 'device',
      savedScope: 'device',
      writableScope: 'device',
      notice: expect.stringContaining('device-local override'),
    });
    expect(sharedOwnerOmitRes.accountUpdateFailed).toBeUndefined();

    // 1c. Unshared-host owner: writableScope='account', supportedScopes=['account','device'].
    //     GET omits device-only notice; explicit scope='account' updates account defaults directly (even with active device override);
    //     omitted scope and explicit scope='device' still write device-local override.
    try {
      __resetSupervisorDefaultsCacheForTests();
      let liveAccount = defaults();
      vi.spyOn(bindFlow, 'loadCredentials').mockResolvedValue({
        workerUrl: 'http://127.0.0.1:9',
        serverId: 's-unshared',
        token: 'tok-test',
      } as any);
      const putScopes: Array<string | undefined> = [];
      let deviceOverride: ReturnType<typeof defaults> | null = null;
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          return Response.json({
            defaults: deviceOverride ?? liveAccount,
            accountDefaults: liveAccount,
            deviceDefaults: deviceOverride,
            deviceOverrideEnabled: deviceOverride != null,
            scope: deviceOverride != null ? 'device' : 'account',
            writableScope: 'account',
            supportedScopes: ['account', 'device'],
            revision: 1,
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { defaults?: Record<string, unknown>; scope?: string };
        putScopes.push(body.scope);
        if (body.scope === 'account') {
          liveAccount = normalizeSupervisorDefaultConfig(body.defaults ?? liveAccount);
          return Response.json({
            ok: true,
            defaults: deviceOverride ?? liveAccount,
            accountDefaults: liveAccount,
            deviceDefaults: deviceOverride,
            savedDefaults: liveAccount,
            scope: deviceOverride != null ? 'device' : 'account',
            savedScope: 'account',
            deviceOverrideEnabled: deviceOverride != null,
            writableScope: 'account',
            supportedScopes: ['account', 'device'],
            revision: 2,
          });
        }
        deviceOverride = normalizeSupervisorDefaultConfig(body.defaults ?? liveAccount);
        return Response.json({
          ok: true,
          defaults: deviceOverride,
          accountDefaults: liveAccount,
          deviceDefaults: deviceOverride,
          savedDefaults: deviceOverride,
          scope: 'device',
          savedScope: 'device',
          deviceOverrideEnabled: true,
          writableScope: 'account',
          supportedScopes: ['account', 'device'],
          revision: 3,
        });
      }));
      await refreshSupervisorDefaultsCache();
      expect(getCachedSupervisorDefaultsMeta()?.writableScope).toBe('account');

      const unsharedOwnerHandlers = createExecutionPoolMcpToolHandlers(caller, {
        getDefaults: () => getCachedSupervisorDefaults() ?? liveAccount,
        getDefaultsMeta: () => getCachedSupervisorDefaultsMeta(),
        setDefaultsWithResult: (_caller, mutate, opts) => updateSupervisorDefaultsCacheWithResult(mutate, opts),
        isProjectBrain: () => true,
        resolveTurnAccess: async () => ({ kind: 'owner' }),
      });
      const unsharedGet = await unsharedOwnerHandlers.execution_pool_get();
      expect(unsharedGet).toMatchObject({
        status: 'ok',
        concurrencyCap: liveAccount.pairMaxConcurrency,
        writableScope: 'account',
      });
      expect(unsharedGet.notice).toBeUndefined();

      const unsharedAccountRes = await unsharedOwnerHandlers.execution_pool_set({
        concurrencyCap: 9,
        scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      });
      expect(unsharedAccountRes).toMatchObject({
        status: 'ok',
        concurrencyCap: 9,
        scope: 'account',
        savedScope: 'account',
        deviceOverrideEnabled: false,
        writableScope: 'account',
      });
      expect(unsharedAccountRes.accountUpdateFailed).toBeUndefined();
      expect(liveAccount.pairMaxConcurrency).toBe(9);
      expect(deviceOverride).toBeNull();

      // Omitted scope still writes device-local override.
      const unsharedOmitRes = await unsharedOwnerHandlers.execution_pool_set({ concurrencyCap: 4 });
      expect(unsharedOmitRes).toMatchObject({
        status: 'ok',
        concurrencyCap: 4,
        scope: 'device',
        savedScope: 'device',
        deviceOverrideEnabled: true,
        writableScope: 'account',
        notice: expect.stringContaining('device-local override'),
      });
      expect(liveAccount.pairMaxConcurrency).toBe(9);
      expect(deviceOverride?.pairMaxConcurrency).toBe(4);

      // Explicit scope='account' while device override is active updates account and preserves device override with clear notice.
      const unsharedAccountWithOverrideRes = await unsharedOwnerHandlers.execution_pool_set({
        concurrencyCap: 6,
        scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      });
      expect(unsharedAccountWithOverrideRes).toMatchObject({
        status: 'ok',
        concurrencyCap: 6,
        scope: 'account',
        savedScope: 'account',
        effectiveScope: 'device',
        deviceOverrideEnabled: true,
        writableScope: 'account',
        notice: expect.stringContaining('retains its active device-local override'),
      });
      expect(liveAccount.pairMaxConcurrency).toBe(6);
      expect(deviceOverride?.pairMaxConcurrency).toBe(4);
      expect(putScopes).toEqual(['account', 'device', 'account']);
    } finally {
      __resetSupervisorDefaultsCacheForTests();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }

    // 2. External CLI / ambiguous participant / forbidden turn access -> both GET and SET rejected
    const forbiddenHandlers = createExecutionPoolMcpToolHandlers(
      { ...caller, isParticipantTurn: true, userId: IMCODES_EXTERNAL_CLI_SENDER, participantAuthority: null },
      { getDefaults: () => saved, setDefaults, isProjectBrain: () => true },
    );
    await expect(forbiddenHandlers.execution_pool_get()).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    await expect(forbiddenHandlers.execution_pool_set({ concurrencyCap: 2 })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    // 3. Non-Brain sub-session in participant turn -> rejected
    const subSessionParticipant = createExecutionPoolMcpToolHandlers(
      { ...caller, sessionName: 'deck_w1', isParticipantTurn: true, userId: 'part-1', participantAuthority: 'trg_part' },
      { getDefaults: () => saved, setDefaults, isProjectBrain: () => false },
    );
    await expect(subSessionParticipant.execution_pool_get()).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    await expect(subSessionParticipant.execution_pool_set({ concurrencyCap: 2 })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });

    // 4. Owner explicit scope='device' and omitted scope both forward scope='device' cleanly
    const ownerHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults,
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
    });
    await expect(ownerHandlers.execution_pool_set({ concurrencyCap: 7, scope: 'device' })).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 7,
      notice: expect.stringContaining('device-local override'),
    });
    expect(seenSetOpts.at(-1)).toEqual({
      scope: 'device',
      auditSource: {
        toolName: 'execution_pool_set',
        sourceSessionName: 'deck_brain',
        sourceProjectName: 'p',
      },
    });
    await expect(ownerHandlers.execution_pool_set({ concurrencyCap: 8 })).resolves.toMatchObject({ status: 'ok', concurrencyCap: 8 });
    expect(seenSetOpts.at(-1)).toEqual({
      scope: 'device',
      auditSource: {
        toolName: 'execution_pool_set',
        sourceSessionName: 'deck_brain',
        sourceProjectName: 'p',
      },
    });

    // 5. Unsupported-scope error from old server maps to feature_disabled without throwing unhandled rejection
    const { SupervisorDefaultsUnsupportedScopeError } = await import('../../src/daemon/supervisor-defaults-cache.js');
    const oldServerHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaultsWithResult: async () => {
        throw new SupervisorDefaultsUnsupportedScopeError('server does not support explicit scope');
      },
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
    });
    await expect(oldServerHandlers.execution_pool_set({ concurrencyCap: 7, scope: 'device' })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    });

    // 6. Owner explicit scope='account' is unconditionally downgraded to scope='device' with downgrade notice
    const deviceUpdated = normalizeSupervisorDefaultConfig({
      backend: 'codex-sdk',
      model: 'device-model',
      pairMaxConcurrency: 7,
    });
    const downgradedHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => deviceUpdated,
      setDefaultsWithResult: async () => ({
        defaults: deviceUpdated,
        effectiveDefaults: deviceUpdated,
        savedScope: 'device',
        scope: 'device',
        deviceOverrideEnabled: true,
        writableScope: 'device',
        supportedScopes: ['device'],
      }),
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
    });
    await expect(downgradedHandlers.execution_pool_set({ concurrencyCap: 7, scope: 'account' })).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 7,
      scope: 'device',
      savedScope: 'device',
      deviceOverrideEnabled: true,
      writableScope: 'device',
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: expect.stringContaining('device-local override'),
    });
  });

  it('routes delegated writes through SET_SCOPED (preserving owner account scope, defaulting omitted to device), fails closed on old main daemons, and normalizes participant GET metadata', async () => {
    const saved = defaults();
    const accountWrites: Array<Record<string, unknown>> = [];
    const rpcCalls: Array<{ name: string; input: unknown }> = [];
    const fallbackSet = vi.fn(async () => saved);

    // Test double simulating a 32ece24d4 daemon hook-server:
    // - execution_pool_get returns writableScope='account';
    // - execution_pool_set strips scope and writes account (must NEVER be called);
    // - execution_pool_set_scoped rejects with HTTP 400 daemon_execution_pool_tool_forbidden.
    const oldDaemonRpc = async (name: string, input?: unknown): Promise<Record<string, unknown>> => {
      rpcCalls.push({ name, input });
      if (name === 'execution_pool_get') {
        return {
          status: 'ok',
          concurrencyCap: saved.pairMaxConcurrency,
          writableScope: 'account',
        };
      }
      if (name === 'execution_pool_set') {
        const raw = (input && typeof input === 'object') ? { ...(input as Record<string, unknown>) } : {};
        delete raw.scope; // old validator stripped scope!
        accountWrites.push(raw);
        return { status: 'ok', concurrencyCap: raw.concurrencyCap ?? saved.pairMaxConcurrency };
      }
      const err = new Error('daemon_execution_pool_tool_forbidden') as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    };

    const ownerOldDaemonHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults: fallbackSet,
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: oldDaemonRpc,
    });

    // Delegated GET preserves owner writableScope='account' from the main daemon.
    await expect(ownerOldDaemonHandlers.execution_pool_get()).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: saved.pairMaxConcurrency,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
    });

    // All delegated write variants route to execution_pool_set_scoped (preserving owner scope='account',
    // defaulting omitted scope to 'device'), fail closed with FEATURE_DISABLED on old daemons, and NEVER call unscoped SET.
    await expect(ownerOldDaemonHandlers.execution_pool_set({ concurrencyCap: 7, scope: 'device' })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    });
    await expect(ownerOldDaemonHandlers.execution_pool_set({ concurrencyCap: 7, scope: 'account' })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    });
    await expect(ownerOldDaemonHandlers.execution_pool_set({ concurrencyCap: 6 })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    });
    expect(accountWrites).toHaveLength(0);
    expect(fallbackSet).not.toHaveBeenCalled();
    expect(rpcCalls).toEqual([
      { name: 'execution_pool_get', input: {} },
      { name: 'execution_pool_set_scoped', input: { concurrencyCap: 7, scope: 'device' } },
      { name: 'execution_pool_set_scoped', input: { concurrencyCap: 7, scope: 'account' } },
      { name: 'execution_pool_set_scoped', input: { concurrencyCap: 6, scope: 'device' } },
    ]);

    // Current main daemon delegated write: owner scope='account' forwards and preserves savedScope='account'.
    const currentDaemonCalls: Array<{ name: string; input: unknown }> = [];
    const ownerCurrentDaemonHandlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async (name, input) => {
        currentDaemonCalls.push({ name, input });
        return {
          status: 'ok',
          concurrencyCap: (input as Record<string, unknown>).concurrencyCap,
          writableScope: 'account',
          scope: 'account',
          savedScope: 'account',
          deviceOverrideEnabled: false,
        };
      },
    });
    const delegatedAccountRes = await ownerCurrentDaemonHandlers.execution_pool_set({ concurrencyCap: 5, scope: 'account' });
    expect(delegatedAccountRes).toMatchObject({
      status: 'ok',
      concurrencyCap: 5,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      savedScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
    });
    expect(delegatedAccountRes.accountUpdateFailed).toBeUndefined();
    expect(currentDaemonCalls).toEqual([
      { name: 'execution_pool_set_scoped', input: { concurrencyCap: 5, scope: 'account' } },
    ]);

    // Participant turns still normalize GET to participant device-only notice, force SET_SCOPED(device),
    // and attach participant downgrade metadata when caller passed scope='account'.
    const participantCaller: McpRuntimeCaller = {
      ...caller,
      userId: 'participant-user-1',
      isParticipantTurn: true,
      participantAuthority: 'sma.jwt.part.1',
    };
    const partOldDaemonHandlers = createExecutionPoolMcpToolHandlers(participantCaller, {
      getDefaults: () => saved,
      setDefaults: fallbackSet,
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'participant' }),
      invokeDaemonTool: oldDaemonRpc,
    });
    await expect(partOldDaemonHandlers.execution_pool_get()).resolves.toMatchObject({
      status: 'ok',
      writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      notice: expect.stringContaining('Shared session participant turn'),
    });
    await expect(partOldDaemonHandlers.execution_pool_set({ concurrencyCap: 9 })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    });
    await expect(partOldDaemonHandlers.execution_pool_set({ concurrencyCap: 9, scope: 'device' })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    });
    expect(accountWrites).toHaveLength(0);
    expect(fallbackSet).not.toHaveBeenCalled();

    const partAcceptingDaemon = createExecutionPoolMcpToolHandlers(participantCaller, {
      getDefaults: () => saved,
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'participant' }),
      invokeDaemonTool: async (name, input) => {
        expect(name).toBe('execution_pool_set_scoped');
        expect((input as Record<string, unknown>).scope).toBe('device');
        return {
          status: 'ok',
          concurrencyCap: (input as Record<string, unknown>).concurrencyCap,
          writableScope: 'account',
          scope: 'device',
          savedScope: 'device',
        };
      },
    });
    await expect(partAcceptingDaemon.execution_pool_set({ concurrencyCap: 5, scope: 'account' })).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 5,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: expect.stringContaining('device-local override'),
    });

    // Owner against a shared-host main daemon preserves the daemon's device-only downgrade result.
    const sharedHostAcceptingDaemon = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async (name, input) => {
        expect(name).toBe('execution_pool_set_scoped');
        expect((input as Record<string, unknown>).scope).toBe('account');
        return {
          status: 'ok',
          concurrencyCap: (input as Record<string, unknown>).concurrencyCap,
          writableScope: 'device',
          scope: 'device',
          savedScope: 'device',
          accountUpdateFailed: true,
          downgradedFromScope: 'account',
          accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
          notice: 'Account-wide defaults could not be updated; saved as device-local override instead.',
        };
      },
    });
    await expect(sharedHostAcceptingDaemon.execution_pool_set({ concurrencyCap: 5, scope: 'account' })).resolves.toMatchObject({
      status: 'ok',
      concurrencyCap: 5,
      writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: expect.stringContaining('device-local override'),
    });

    // Pre-RPC 404 daemons also fail closed on explicit scope writes instead of falling back locally.
    const handlers404ExplicitScope = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaults: fallbackSet,
      isProjectBrain: () => true,
      invokeDaemonTool: async () => {
        const err = new Error('hook request failed with status 404') as Error & { statusCode?: number };
        err.statusCode = 404;
        throw err;
      },
    });
    await expect(handlers404ExplicitScope.execution_pool_set({ concurrencyCap: 7, scope: 'device' })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    });
    expect(fallbackSet).not.toHaveBeenCalled();
  });

  it('conservatively reports writableScope="device" when server metadata omits writableScope or is cleared by push', async () => {
    try {
      __resetSupervisorDefaultsCacheForTests();
      const baseAccount = defaults();
      vi.spyOn(bindFlow, 'loadCredentials').mockResolvedValue({
        workerUrl: 'http://127.0.0.1:9',
        serverId: 's-old-meta',
        token: 'tok-test',
      } as any);
      // Old server returns valid defaults on GET without writableScope/supportedScopes capability fields.
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({
        defaults: baseAccount,
        revision: 1,
      })));
      await refreshSupervisorDefaultsCache();
      expect(getCachedSupervisorDefaultsMeta()).toBeNull();

      const handlers = createExecutionPoolMcpToolHandlers(caller, {
        getDefaults: () => getCachedSupervisorDefaults() ?? baseAccount,
        getDefaultsMeta: () => getCachedSupervisorDefaultsMeta(),
        setDefaultsWithResult: async (_caller, mutate) => {
          const updated = mutate(baseAccount);
          return {
            defaults: updated,
            effectiveDefaults: updated,
            scope: 'device',
            savedScope: 'device',
            deviceOverrideEnabled: true,
          };
        },
        isProjectBrain: () => true,
        resolveTurnAccess: async () => ({ kind: 'owner' }),
      });

      await expect(handlers.execution_pool_get()).resolves.toMatchObject({
        status: 'ok',
        writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
        notice: expect.stringContaining('unconfirmed'),
      });
      await expect(handlers.execution_pool_set({ concurrencyCap: 4 })).resolves.toMatchObject({
        status: 'ok',
        concurrencyCap: 4,
        writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      });

      // Even if preMeta previously said 'account', a write response omitting writableScope stays conservative ('device').
      const stalePreMetaHandlers = createExecutionPoolMcpToolHandlers(caller, {
        getDefaults: () => baseAccount,
        getDefaultsMeta: () => ({ scope: 'account', deviceOverrideEnabled: false, writableScope: 'account' }),
        setDefaultsWithResult: async (_caller, mutate) => {
          const updated = mutate(baseAccount);
          return {
            defaults: updated,
            effectiveDefaults: updated,
            scope: 'account',
            savedScope: 'account',
            deviceOverrideEnabled: false,
          };
        },
        isProjectBrain: () => true,
        resolveTurnAccess: async () => ({ kind: 'owner' }),
      });
      await expect(stalePreMetaHandlers.execution_pool_set({ concurrencyCap: 5, scope: 'account' })).resolves.toMatchObject({
        status: 'ok',
        concurrencyCap: 5,
        writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      });
    } finally {
      __resetSupervisorDefaultsCacheForTests();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('passes execution_pool_set auditSource with caller sessionName and projectName through setDefaultsWithResult', async () => {
    let saved = defaults();
    const setDefaultsWithResult = vi.fn(async (_caller, mutate) => {
      saved = mutate(saved);
      return {
        defaults: saved,
        effectiveDefaults: saved,
        scope: 'account' as const,
        savedScope: 'account' as const,
        deviceOverrideEnabled: false,
      };
    });
    const handlers = createExecutionPoolMcpToolHandlers(caller, {
      getDefaults: () => saved,
      setDefaultsWithResult,
      isProjectBrain: () => true,
    });

    const result = await handlers.execution_pool_set({
      entries: [{ model: 'gpt-5.4', provider: 'codex', role: 'executor' }],
      concurrencyCap: 6,
    });
    expect(result).toMatchObject({ status: 'ok', concurrencyCap: 6 });
    expect(setDefaultsWithResult).toHaveBeenCalledWith(
      caller,
      expect.any(Function),
      {
        scope: 'device',
        auditSource: {
          toolName: 'execution_pool_set',
          sourceSessionName: 'deck_brain',
          sourceProjectName: 'p',
        },
      },
    );
  });
});
