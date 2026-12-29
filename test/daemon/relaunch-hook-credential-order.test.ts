import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { HOOK_SESSION_CREDENTIAL_ENV, HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { hookClaimAllowed, hookCredentialMatches } from '../../src/daemon/hook-session-credential.js';
import * as store from '../../src/store/session-store.js';
import { launchTransportSession, stopTransportRuntimeSession } from '../../src/agent/session-manager.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { drainSessionTestPersistence } from '../helpers/session-test-persistence.js';
import { persistedSessions } from '../helpers/session-store-db.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';

const providerState = vi.hoisted(() => ({
  current: undefined as unknown as TransportProvider,
}));

vi.mock('../../src/agent/provider-registry.js', () => ({
  ensureProviderConnected: async () => providerState.current,
  getProvider: () => providerState.current,
}));

vi.mock('../../src/agent/runtime-context-bootstrap.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/runtime-context-bootstrap.js')>();
  return {
    ...actual,
    resolveTransportContextBootstrap: async () => ({ namespace: undefined, diagnostics: [] }),
    buildTransportStartupMemory: async () => undefined,
  };
});

vi.mock('../../src/daemon/session-resource-service.js', () => ({
  registerTmuxSessionResource: async () => undefined,
  releaseSessionChildResources: async () => ({ released: 0, failed: 0 }),
  releaseSessionResources: async () => ({ released: 0, failed: 0 }),
  initializeSessionResourceLifecycle: async () => ({ released: 0, preserved: 0, failed: 0 }),
  resourceOwnerEnv: () => ({}),
}));

vi.mock('../../src/agent/codex-runtime-config.js', () => ({
  getCodexRuntimeConfig: vi.fn(async () => ({})),
}));

function makeFakeProvider(onStartSession: (env: Record<string, string> | undefined) => Promise<void>): TransportProvider {
  return {
    id: 'opencode-sdk',
    connectionMode: 'persistent',
    capabilities: {
      streaming: true,
      toolCalling: true,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
    },
    connect: async () => {},
    disconnect: async () => {},
    isConnected: () => true,
    createSession: async (config) => {
      await onStartSession(config.env);
      return 'fake-provider-sid-1';
    },
    endSession: async () => {},
    send: async () => {},
    listSessions: async () => [],
    listModels: async () => ({ models: [] }),
    onDelta: () => () => {},
    onComplete: () => () => {},
    onError: () => () => {},
    onToolCall: () => () => {},
    onApprovalRequest: () => () => {},
    onSessionInfo: () => () => {},
  } as unknown as TransportProvider;
}

describe('launchTransportSession hookCredential persistence order', () => {
  const sessionName = 'deck_test_preview_hookcred_brain';
  let home = '';

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), 'imcodes-test-preview-hookcred-'));
    mkdirSync(path.join(home, '.imcodes'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('IMCODES_HOME', path.join(home, '.imcodes'));
    resetTransportQueueStoreForTests();
    store.resetSessionStoreAuthorityForTests();
    await store.loadStore({ probe: false });
  });

  afterEach(async () => {
    await stopTransportRuntimeSession(sessionName).catch(() => {});
    await store.flushStore().catch(() => {});
    await drainSessionTestPersistence();
    resetTransportQueueStoreForTests();
    store.resetSessionStoreAuthorityForTests();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('verifies rotated hookCredential in memory BEFORE createSession finishes and commits cleanly on success', async () => {
    const oldCred = 'old-hook-credential-0123456789abcdef';
    store.upsertSession({
      name: sessionName,
      projectName: 'imcodes-test-preview-hookcred',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      projectDir: home,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      hookCredential: oldCred,
    });

    let passedToProvider: string | undefined;
    let newMatchedDuringCreate = false;
    let oldMatchedDuringCreate = true;
    providerState.current = makeFakeProvider(async (env) => {
      passedToProvider = env?.[HOOK_SESSION_CREDENTIAL_ENV];
      newMatchedDuringCreate = hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: passedToProvider });
      oldMatchedDuringCreate = hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: oldCred });
    });

    await launchTransportSession({
      name: sessionName,
      projectName: 'imcodes-test-preview-hookcred',
      role: 'brain',
      agentType: 'opencode-sdk',
      projectDir: home,
      fresh: true,
      identityPrompt: 'test',
    });

    expect(passedToProvider).toBeTruthy();
    expect(passedToProvider).not.toBe(oldCred);
    expect(newMatchedDuringCreate).toBe(true);
    expect(oldMatchedDuringCreate).toBe(false);
    expect(store.getSession(sessionName)?.hookCredential).toBe(passedToProvider);
    expect(hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: passedToProvider })).toBe(true);
  });

  it('restores prior credential state when createSession throws on a session with an existing credential', async () => {
    const oldCred = 'old-hook-credential-rollback-abcdef';
    store.upsertSession({
      name: sessionName,
      projectName: 'imcodes-test-preview-hookcred',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      projectDir: home,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      hookCredential: oldCred,
    });

    let attemptedCred: string | undefined;
    let sawNewCredDuringStart = false;
    providerState.current = makeFakeProvider(async (env) => {
      attemptedCred = env?.[HOOK_SESSION_CREDENTIAL_ENV];
      sawNewCredDuringStart = hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: attemptedCred });
      throw new Error('simulated initialize failure');
    });

    await expect(launchTransportSession({
      name: sessionName,
      projectName: 'imcodes-test-preview-hookcred',
      role: 'brain',
      agentType: 'opencode-sdk',
      projectDir: home,
      fresh: true,
      identityPrompt: 'test',
    })).rejects.toThrow('simulated initialize failure');

    expect(sawNewCredDuringStart).toBe(true);
    expect(store.getSession(sessionName)?.hookCredential).toBe(oldCred);
    expect(hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: attemptedCred })).toBe(false);
    expect(hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: oldCred })).toBe(true);
  });

  it('clears the pending credential completely when retrying a credential-less error record fails', async () => {
    store.upsertSession({
      name: sessionName,
      projectName: 'imcodes-test-preview-hookcred',
      role: 'brain',
      agentType: 'opencode-sdk',
      runtimeType: 'transport',
      providerId: 'opencode-sdk',
      projectDir: home,
      state: 'error',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
    });
    expect(store.getSession(sessionName)?.hookCredential).toBeUndefined();

    let attemptedCred: string | undefined;
    let matchedDuringCreate = false;
    providerState.current = makeFakeProvider(async (env) => {
      attemptedCred = env?.[HOOK_SESSION_CREDENTIAL_ENV];
      matchedDuringCreate = hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: attemptedCred });
      throw new Error('retry failed');
    });

    await expect(launchTransportSession({
      name: sessionName,
      projectName: 'imcodes-test-preview-hookcred',
      role: 'brain',
      agentType: 'opencode-sdk',
      projectDir: home,
      fresh: true,
      identityPrompt: 'test',
    })).rejects.toThrow('retry failed');

    expect(matchedDuringCreate).toBe(true);
    expect(store.getSession(sessionName)?.hookCredential).toBeUndefined();
    expect(hookCredentialMatches(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: attemptedCred })).toBe(false);
    expect(hookClaimAllowed(sessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: attemptedCred })).toBe(true);
  });

  it('never persists transient transport hookCredential onto an existing process record during process->SDK switch', async () => {
    const switchSessionName = 'deck_p_hookcred_switch';
    const switchHome = mkdtempSync(path.join(tmpdir(), 'imcodes-hookcred-db-'));
    const switchImcodesHome = path.join(switchHome, '.imcodes');
    mkdirSync(switchImcodesHome);
    const processCred = 'persisted-process-credential-112233';
    try {
      vi.stubEnv('HOME', switchHome);
      vi.stubEnv('USERPROFILE', switchHome);
      vi.stubEnv('IMCODES_HOME', switchImcodesHome);
      resetTransportQueueStoreForTests();
      store.resetSessionStoreAuthorityForTests();
      await store.loadStore({ probe: false });
      store.markSessionStoreAuthoritative();

      store.upsertSession({
        name: switchSessionName,
        projectName: 'realproj',
        role: 'brain',
        agentType: 'shell',
        runtimeType: 'process',
        projectDir: switchHome,
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now() - 1000,
        updatedAt: Date.now() - 1000,
        hookCredential: processCred,
      });
      await store.flushStore();

      // Sanity check: the isolated process record is actually persisted before the switch.
      expect(JSON.stringify(persistedSessions(switchHome))).toContain(processCred);

      let sdkCred: string | undefined;
      let sdkMatchedDuringCreate = false;
      let persistedDuringCreate = '';
      providerState.current = makeFakeProvider(async (env) => {
        sdkCred = env?.[HOOK_SESSION_CREDENTIAL_ENV];
        sdkMatchedDuringCreate = hookCredentialMatches(switchSessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: sdkCred });
        // Force SQLite flush mid-initialize while the stored record is still runtimeType: 'process'.
        await store.flushStore();
        persistedDuringCreate = JSON.stringify(persistedSessions(switchHome));
        throw new Error('process-to-sdk init aborted');
      });

      await expect(launchTransportSession({
        name: switchSessionName,
        projectName: 'realproj',
        role: 'brain',
        agentType: 'opencode-sdk',
        projectDir: switchHome,
        fresh: true,
        identityPrompt: 'test',
      })).rejects.toThrow('process-to-sdk init aborted');

      expect(sdkCred).toBeTruthy();
      expect(sdkCred).not.toBe(processCred);
      expect(sdkMatchedDuringCreate).toBe(true);
      expect(persistedDuringCreate).not.toContain(sdkCred!);
      expect(persistedDuringCreate).toContain(processCred);
      expect(store.getSession(switchSessionName)?.hookCredential).toBe(processCred);
      expect(hookCredentialMatches(switchSessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: sdkCred })).toBe(false);
      expect(hookCredentialMatches(switchSessionName, { [HOOK_SESSION_CREDENTIAL_HEADER]: processCred })).toBe(true);
    } finally {
      await stopTransportRuntimeSession(switchSessionName).catch(() => {});
      await store.flushStore().catch(() => {});
      await drainSessionTestPersistence();
      rmSync(switchHome, { recursive: true, force: true });
    }
  });
});
