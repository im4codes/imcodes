// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

import * as api from '../src/api.js';
import { configure, configureExpectedUserId } from '../src/api.js';
import { usePref, __resetPrefCacheForTests } from '../src/hooks/usePref.js';
import {
  clearMessagePinsCache,
  useMessagePins,
} from '../src/hooks/useMessagePins.js';
import {
  clearAllSupervisionTaskConsoleCaches,
  readSupervisionTaskConsoleCache,
  writeSupervisionTaskConsoleCache,
} from '../src/supervision-task-console-cache.js';
import { createSupervisionTaskConsoleState } from '../src/supervision-task-console-reducer.js';
import { createSharedResource, __resetSharedResourcesForTests } from '../src/stores/shared-resource.js';
import {
  listPendingUploadsForKey,
  persistPendingUploadFile,
  resetPendingUploadStoreForTests,
} from '../src/pending-upload-store.js';
import {
  clearAttachmentPreviewCache,
  getAttachmentPreview,
  rememberAttachmentPreview,
} from '../src/attachment-preview-cache.js';
import {
  readCachedTransportModels,
  writeCachedTransportModels,
  __clearTransportModelCacheForTests,
} from '../src/hooks/useTransportModels.js';
import {
  isQuickCollabThreadClosed,
  markQuickCollabThreadClosed,
  __resetQuickCollabAgentsCacheForTests,
} from '../src/hooks/useQuickCollabAgents.js';
import {
  getCachedTaskPairBrief,
  receiveTaskPairBrief,
  resetTaskPairBriefStoreForTests,
  setTaskPairBriefRequester,
} from '../src/task-pair-brief-store.js';
import {
  clearFileBrowserCache,
  getFileBrowserCache,
  makeFileBrowserCacheKey,
  setFileBrowserCache,
} from '../src/file-browser-cache.js';
import {
  clearRepoPageCache,
  getRepoPageCache,
  makeRepoPageCacheKey,
  setRepoPageCache,
} from '../src/repo-page-cache.js';
import {
  clearCachedServerSessions,
  readCachedServerSessions,
  SESSION_LIST_CACHE_STORAGE_KEY,
  writeCachedServerSessions,
} from '../src/session-list-cache.js';
import {
  GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
  clearGlobalTaskModeSessionState,
  globalTaskModeStore,
  setGlobalTaskModeAuthScope,
} from '../src/global-task-mode-store.js';
import {
  clearCostTracker,
  getMonthlyCost,
  getSessionCost,
  recordCost,
} from '../src/cost-tracker.js';
import {
  getSharedChangesKey,
  __resetSharedChangesForTests,
} from '../src/git-status-store.js';
import {
  getSessionRepoContext,
  ingestSessionRepoContext,
  makeSessionRepoContextKey,
  __resetSessionRepoContextStoreForTests,
} from '../src/session-repo-context-store.js';
import {
  clearActiveRulingCache,
  getScopedRulingId,
} from '../src/components/TaskPairDecisionPanel.js';
import {
  buildExecutionPoolQuickSwitchScopeKey,
  resetExecutionPoolQuickSwitchStoreForTests,
} from '../src/execution-pool-quick-switch-store.js';
import {
  clearServerTabState,
  readServerSession,
  readSharedServerSession,
  writeServerSession,
} from '../src/server-tab-state.js';
import {
  registerAuthScopedCleanup,
  __triggerAuthScopedCleanupsForTests,
} from '../src/stores/auth-scope.js';
import {
  readFileRelayMode,
  readServerDefaultUploadTransport,
  saveFileRelayMode,
  saveServerDefaultUploadTransport,
} from '../src/r2-relay-preference.js';
import {
  clearCodexModelPreferences,
  loadCodexModelPreference,
  saveCodexModelPreference,
} from '../src/codex-model-preference.js';
import {
  clearAgyModelPreferences,
  loadAgyModelPreference,
  saveAgyModelPreference,
} from '../src/agy-model-preference.js';
import {
  readPendingMachineTerminalCloses,
  recordPendingMachineTerminalClose,
} from '../src/controlled-node-terminal.js';
import {
  getServerAgentSkillOps,
  markServerSkillInstalled,
  resetAgentSkillsStoreForTests,
  syncServerAgentSkillOps,
  useServerRecentlyInstalledSkills,
} from '../src/api/agent-skills-store.js';
import { render, cleanup, act, waitFor } from '@testing-library/preact';
import { h } from 'preact';
import { useSyncedPreference } from '../src/hooks/useSyncedPreference.js';
import {
  SYNCED_PREF_OWNER_STORAGE_KEY,
  SYNCED_PREF_STORAGE_PREFIX,
} from '@shared/synced-preference.js';
import {
  WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX,
} from '@shared/workspace-aggregate.js';
import { PUSH_BIND_PROMPTED_STORAGE_PREFIX } from '../src/stores/auth-storage-keys.js';
import { FILE_RELAY_MODE } from '@shared/r2-relay.js';
import type { SessionInfo } from '../src/types.js';
import { TASK_PAIR_DECISION_KIND } from '@shared/task-pair-decision.js';
import { AGENT_SKILLS_ACTION, AGENT_SKILL_OP_PHASE } from '@shared/agent-skills.js';
import type { WsClient } from '../src/ws-client.js';

function makeFile(content: string, name: string, type = 'image/png'): File {
  return new File([content], name, { type, lastModified: 1000 });
}

function makeMockWs(origin: string | null = null, accountUserId?: string | null): WsClient {
  return {
    getExternalRelayOrigin: () => origin,
    getExplicitAccountUserId: () => accountUserId,
  } as unknown as WsClient;
}

describe('module-level cache & singleton cross-account / cross-relay isolation', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    configure('https://relay-1.example.test');
    configureExpectedUserId('user-a');
    __resetSharedResourcesForTests();
    resetPendingUploadStoreForTests();
    clearAttachmentPreviewCache();
    __clearTransportModelCacheForTests();
    __resetQuickCollabAgentsCacheForTests();
    resetTaskPairBriefStoreForTests();
    clearFileBrowserCache();
    clearRepoPageCache();
    clearCachedServerSessions();
    clearGlobalTaskModeSessionState();
    clearCostTracker();
    __resetSharedChangesForTests();
    __resetSessionRepoContextStoreForTests();
    clearActiveRulingCache();
    resetExecutionPoolQuickSwitchStoreForTests();
    clearServerTabState();
    clearCodexModelPreferences();
    clearAgyModelPreferences();
    resetAgentSkillsStoreForTests();
    __resetPrefCacheForTests();
    clearMessagePinsCache();
    clearAllSupervisionTaskConsoleCaches();
  });

  afterEach(() => {
    cleanup();
    configureExpectedUserId(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('SharedResource resets on native account switch, preserves subscribers, and drops stale in-flight replies', async () => {
    let resolveFirst!: (val: string[] | null) => void;
    let callCount = 0;
    const resource = createSharedResource<string[]>({
      fetcher: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<string[] | null>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(['user-b-alias']);
      },
    });

    const listener = vi.fn();
    const unsub = resource.subscribe(listener);
    const firstPromise = resource.reload();
    expect(resource.peek().loading).toBe(true);

    // Switch account while Account A's fetch is still in flight.
    configureExpectedUserId('user-b');
    expect(resource.peek()).toEqual({
      value: null,
      loaded: false,
      loading: false,
      stale: false,
      error: null,
    });
    expect(listener).toHaveBeenCalled();

    // Late resolution from Account A must be dropped completely.
    resolveFirst(['user-a-secret-alias']);
    await firstPromise;
    expect(resource.peek().value).toBeNull();
    expect(resource.peek().loaded).toBe(false);

    // Subscriber is still attached and reload for Account B succeeds cleanly.
    const second = await resource.reload();
    expect(second).toEqual(['user-b-alias']);
    expect(resource.peek().value).toEqual(['user-b-alias']);
    unsub();
  });

  it('pending-upload-store isolates accountUserId & externalRelayOrigin and wipes on account switch', async () => {
    const fileA = makeFile('secret-from-user-a', 'secret.bin', 'application/octet-stream');
    const saved = await persistPendingUploadFile({
      clientUploadId: 'upl-a-1',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      composerKey: 'composer:srv-1:session:deck_cd_brain',
      file: fileA,
    });
    expect(saved.persisted).toBe(true);

    // Same account sees the file.
    const sameUser = await listPendingUploadsForKey('composer:srv-1:session:deck_cd_brain', 'srv-1');
    expect(sameUser).toHaveLength(1);
    expect(sameUser[0]!.meta.accountUserId).toBe('user-a');

    // Different external relay origin cannot see primary relay upload.
    const otherRelay = await listPendingUploadsForKey(
      'composer:srv-1:session:deck_cd_brain',
      'srv-1',
      { externalRelayOrigin: 'https://relay-2.example.test' },
    );
    expect(otherRelay).toEqual([]);

    // Switching to Account B prevents recovery IMMEDIATELY (even synchronously before wipe completes).
    configureExpectedUserId('user-b');
    const userBEntries = await listPendingUploadsForKey('composer:srv-1:session:deck_cd_brain', 'srv-1');
    expect(userBEntries).toEqual([]);

    // Switching back to Account A also finds nothing because auth change wiped the store.
    configureExpectedUserId('user-a');
    const backToA = await listPendingUploadsForKey('composer:srv-1:session:deck_cd_brain', 'srv-1');
    expect(backToA).toEqual([]);
  });

  it('pending-upload-store rejects unowned legacy records when authenticated and rejects auth records when signed out', async () => {
    const unowned = await persistPendingUploadFile({
      clientUploadId: 'upl-legacy',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      composerKey: 'composer:srv-1:session:deck_cd_brain',
      accountUserId: null,
      file: makeFile('legacy', 'legacy.txt', 'text/plain'),
    });
    expect(unowned.persisted).toBe(true);

    // Authenticated user MUST fail closed on unowned record.
    expect(await listPendingUploadsForKey('composer:srv-1:session:deck_cd_brain', 'srv-1')).toEqual([]);

    // Authenticated upload MUST NOT be visible after logout.
    await persistPendingUploadFile({
      clientUploadId: 'upl-auth-a',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      composerKey: 'composer:srv-1:session:deck_cd_brain',
      file: makeFile('auth-data', 'secret.txt', 'text/plain'),
    });
    configureExpectedUserId(null);
    expect(await listPendingUploadsForKey('composer:srv-1:session:deck_cd_brain', 'srv-1')).toEqual([]);
  });

  it('attachment-preview-cache scopes by (relay, account, server, session, path) and revokes Object URLs on logout', () => {
    let seq = 0;
    const origCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createSpy = vi.fn(() => `blob:mock-${++seq}`);
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createSpy, configurable: true, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeSpy, configurable: true, writable: true });

    try {
      const file = makeFile('png-bytes', 'shot.png', 'image/png');
      rememberAttachmentPreview('/uploads/abc/shot.png', file, { serverId: 'srv-1', sessionName: 'deck_a' });
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(getAttachmentPreview('/uploads/abc/shot.png', { serverId: 'srv-1', sessionName: 'deck_a' })).toBe('blob:mock-1');
      expect(getAttachmentPreview('/uploads/abc/shot.png', { serverId: 'srv-2', sessionName: 'deck_a' })).toBeUndefined();
      expect(getAttachmentPreview('/uploads/abc/shot.png', {
        serverId: 'srv-1',
        sessionName: 'deck_a',
        externalRelayOrigin: 'https://relay-2.example.test',
      })).toBeUndefined();

      // Logout must purge map and revoke Object URLs.
      configureExpectedUserId(null);
      expect(getAttachmentPreview('/uploads/abc/shot.png', { serverId: 'srv-1', sessionName: 'deck_a' })).toBeUndefined();
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-1');
    } finally {
      if (origCreate) Object.defineProperty(URL, 'createObjectURL', origCreate);
      else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
      if (origRevoke) Object.defineProperty(URL, 'revokeObjectURL', origRevoke);
      else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
    }
  });

  it('useTransportModels removes global bare provider fallback and clears cache on auth change', () => {
    writeCachedTransportModels('sess-1\0codex-sdk\0', 'codex-sdk', {
      models: [{ id: 'custom-model-a' }],
      isAuthenticated: true,
    });
    // Another session must NOT inherit custom-model-a via a bare `\0codex-sdk\0` key.
    const otherSession = readCachedTransportModels('sess-2\0codex-sdk\0', 'codex-sdk');
    expect(otherSession?.hasLiveCatalog).toBeFalsy();
    expect(otherSession?.models.some((m) => m.id === 'custom-model-a')).toBe(false);

    // Same session hits live cache under Account A.
    expect(readCachedTransportModels('sess-1\0codex-sdk\0', 'codex-sdk')?.hasLiveCatalog).toBe(true);

    // Switching to Account B clears memory + sessionStorage.
    configureExpectedUserId('user-b');
    const afterSwitch = readCachedTransportModels('sess-1\0codex-sdk\0', 'codex-sdk');
    expect(afterSwitch?.hasLiveCatalog).toBeFalsy();
    expect(sessionStorage.length).toBe(0);
  });

  it('useQuickCollabAgents & task-pair-brief-store scope and clear on auth switch', () => {
    markQuickCollabThreadClosed('thread-1', { serverId: 'srv-1' });
    expect(isQuickCollabThreadClosed('thread-1', { serverId: 'srv-1' })).toBe(true);
    expect(isQuickCollabThreadClosed('thread-1', { serverId: 'srv-2' })).toBe(false);
    expect(isQuickCollabThreadClosed('thread-1', {
      serverId: 'srv-1',
      relayOrigin: 'https://relay-2.example.test',
    })).toBe(false);

    const requester = vi.fn();
    setTaskPairBriefRequester(requester);
    receiveTaskPairBrief('tsk_1', 'rev_same', 'Account A brief');
    expect(getCachedTaskPairBrief('rev_same')).toBe('Account A brief');

    configureExpectedUserId('user-b');
    expect(isQuickCollabThreadClosed('thread-1', { serverId: 'srv-1' })).toBe(false);
    expect(getCachedTaskPairBrief('rev_same')).toBeUndefined();
  });

  it('file-browser-cache, repo-page-cache, and session-list-cache isolate auth scope & relay origin', () => {
    const fbA = makeFileBrowserCacheKey({ serverId: 'srv-1', startPath: '/repo', includeFiles: true, showHidden: false });
    const fbRelay2 = makeFileBrowserCacheKey({
      serverId: 'srv-1',
      externalRelayOrigin: 'https://relay-2.example.test',
      startPath: '/repo',
      includeFiles: true,
      showHidden: false,
    });
    expect(fbA).not.toBe(fbRelay2);
    setFileBrowserCache(fbA, { data: [], currentLabel: '/repo', expandedPaths: [], modifiedFiles: [], updatedAt: 1 });
    expect(getFileBrowserCache(fbA)).not.toBeNull();

    const repoA = makeRepoPageCacheKey({ serverId: 'srv-1', projectDir: '/repo' });
    const repoRelay2 = makeRepoPageCacheKey({
      serverId: 'srv-1',
      externalRelayOrigin: 'https://relay-2.example.test',
      projectDir: '/repo',
    });
    expect(repoA).not.toBe(repoRelay2);
    setRepoPageCache(repoA, {
      context: { owner: 'a' },
      tabs: {
        issues: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        prs: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        branches: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        commits: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        actions: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
      },
      expandedKey: null,
      detailData: [],
      callbacks: [],
      callbackRuntimeEnabled: false,
      updatedAt: 1,
    });
    expect(getRepoPageCache(repoA)).not.toBeNull();

    const sampleSession: SessionInfo = {
      name: 'deck_app_brain',
      project: 'app',
      role: 'brain',
      agentType: 'claude-code-sdk',
      state: 'idle',
    };
    writeCachedServerSessions('srv-1', [sampleSession]);
    expect(readCachedServerSessions('srv-1')).toHaveLength(1);
    expect(readCachedServerSessions('srv-1', undefined, { externalRelayOrigin: 'https://relay-2.example.test' })).toEqual([]);

    configureExpectedUserId('user-b');
    expect(getFileBrowserCache(fbA)).toBeNull();
    expect(getRepoPageCache(repoA)).toBeNull();
    expect(readCachedServerSessions('srv-1')).toEqual([]);
  });

  it('global-task-mode-store preserves pinnedBrains/recentBrains on cold-start hydration, clears previous scope on account/origin switch, and keeps muted filters', () => {
    const scopeA = encodeURIComponent('https://relay-1.example.test|user-a');
    const pinnedKeyA = `${GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY}.v2:${scopeA}`;
    const recentKeyA = `imcodes.global-task-mode.recent-brains.v2:${scopeA}`;
    const mutedServersKeyA = `imcodes.global-task-mode.muted-servers.v2:${scopeA}`;
    localStorage.setItem(pinnedKeyA, JSON.stringify({
      v: [{ serverId: 'srv-1', sessionName: 'deck_a_brain' }],
      t: 100,
    }));
    localStorage.setItem(recentKeyA, JSON.stringify([
      { serverId: 'srv-1', sessionName: 'deck_a_brain', lastUsedAt: 100 },
    ]));
    localStorage.setItem(mutedServersKeyA, JSON.stringify(['srv-muted-a']));

    // Cold-start hydration (null -> A) preserves A's persisted pinned/recent/muted records.
    setGlobalTaskModeAuthScope({ baseUrl: 'https://relay-1.example.test', userId: 'user-a' }, { sync: false });
    expect(globalTaskModeStore.getState().pinnedBrains).toHaveLength(1);
    expect(globalTaskModeStore.getState().recentBrains).toHaveLength(1);
    expect(globalTaskModeStore.getState().mutedServerIds).toEqual(['srv-muted-a']);

    // Direct account switch (A -> B) clears A's persisted pinned/recent keys while preserving muted filters.
    setGlobalTaskModeAuthScope({ baseUrl: 'https://relay-1.example.test', userId: 'user-b' }, { sync: false });
    expect(globalTaskModeStore.getState().pinnedBrains).toEqual([]);
    expect(globalTaskModeStore.getState().recentBrains).toEqual([]);
    expect(localStorage.getItem(pinnedKeyA)).toBeNull();
    expect(localStorage.getItem(recentKeyA)).toBeNull();
    expect(localStorage.getItem(mutedServersKeyA)).toBe(JSON.stringify(['srv-muted-a']));

    // Unscoped/foreign storage event must be ignored while running.
    const foreignHandler = (globalTaskModeStore as unknown as {
      handleStorageEvent: (e: StorageEvent) => void;
      running: boolean;
    });
    const prevRunning = foreignHandler.running;
    foreignHandler.running = true;
    try {
      foreignHandler.handleStorageEvent(new StorageEvent('storage', {
        key: GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
        newValue: JSON.stringify({ v: [{ serverId: 'srv-evil', sessionName: 'deck_evil' }], t: Date.now() }),
      }));
      expect(globalTaskModeStore.getState().pinnedBrains).toEqual([]);
    } finally {
      foreignHandler.running = prevRunning;
    }

    // Switching back to Account A (A -> B -> A) must NOT restore cleared pinned/recent,
    // while mutedServerIds remains preserved.
    setGlobalTaskModeAuthScope({ baseUrl: 'https://relay-1.example.test', userId: 'user-a' }, { sync: false });
    expect(globalTaskModeStore.getState().pinnedBrains).toEqual([]);
    expect(globalTaskModeStore.getState().recentBrains).toEqual([]);
    expect(globalTaskModeStore.getState().mutedServerIds).toEqual(['srv-muted-a']);

    // Signed-in origin switch (relay-1|A -> relay-2|A -> relay-1|A) also clears previous scope pinned/recent keys.
    globalTaskModeStore.togglePinnedBrain({ serverId: 'srv-1', sessionName: 'deck_a_origin1' });
    globalTaskModeStore.recordRecentBrain({ serverId: 'srv-1', sessionName: 'deck_a_origin1' });
    expect(localStorage.getItem(pinnedKeyA)).not.toBeNull();
    expect(localStorage.getItem(recentKeyA)).not.toBeNull();
    setGlobalTaskModeAuthScope({ baseUrl: 'https://relay-2.example.test', userId: 'user-a' }, { sync: false });
    expect(localStorage.getItem(pinnedKeyA)).toBeNull();
    expect(localStorage.getItem(recentKeyA)).toBeNull();
    setGlobalTaskModeAuthScope({ baseUrl: 'https://relay-1.example.test', userId: 'user-a' }, { sync: false });
    expect(globalTaskModeStore.getState().pinnedBrains).toEqual([]);
    expect(globalTaskModeStore.getState().recentBrains).toEqual([]);
    expect(globalTaskModeStore.getState().mutedServerIds).toEqual(['srv-muted-a']);
  });

  it('P2 caches (cost-tracker, git-status, repo-context, ruling, quick-switch, tab-state, model prefs, r2 prefs, controlled-node, agent-skills) isolate and clean up', () => {
    // cost-tracker
    recordCost('deck_cd_brain', 1.25, { serverId: 'srv-1' });
    expect(getSessionCost('deck_cd_brain', { serverId: 'srv-1' })).toBeCloseTo(1.25);
    expect(getSessionCost('deck_cd_brain', { serverId: 'srv-2' })).toBe(0);
    expect(getMonthlyCost()).toBeCloseTo(1.25);

    // git-status-store & session-repo-context-store
    const key1 = getSharedChangesKey(makeMockWs('https://relay-1.example.test'), '/repo', 'srv-1');
    const key2 = getSharedChangesKey(makeMockWs('https://relay-2.example.test'), '/repo', 'srv-1');
    expect(key1).not.toBe(key2);
    ingestSessionRepoContext({ sessionId: 'deck_a', projectDir: '/repo', serverId: 'srv-1', context: { owner: 'user-a' } });
    expect(getSessionRepoContext('deck_a', '/repo', 'srv-1')?.info?.owner).toBe('user-a');

    // TaskPairDecisionPanel ruling cache
    expect(getScopedRulingId('tsk_1', 'r1', 'q1', {
      id: 'dec-a',
      project: 'p',
      taskId: 'tsk_1',
      round: 1,
      kind: TASK_PAIR_DECISION_KIND.DECISION,
      conclusion: 'ok',
      summary: 'ok',
      author: 'user-a',
      at: 1,
    })).toBe('dec-a');

    // execution-pool-quick-switch-store key
    const qsA = buildExecutionPoolQuickSwitchScopeKey('srv-1', 'deck_cd_brain');
    const qsRelay2 = buildExecutionPoolQuickSwitchScopeKey('srv-1', 'deck_cd_brain', {
      externalRelayOrigin: 'https://relay-2.example.test',
    });
    expect(qsA).not.toBe(qsRelay2);

    // server-tab-state
    writeServerSession('srv-1', 'deck_a_brain');
    expect(readServerSession('srv-1')).toBe('deck_a_brain');

    // r2-relay-preference (origin + userId + serverId)
    saveFileRelayMode('user-a', FILE_RELAY_MODE.R2, 'https://relay-1.example.test');
    saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2, 'https://relay-1.example.test');
    expect(readFileRelayMode('user-a', 'https://relay-1.example.test')).toBe(FILE_RELAY_MODE.R2);
    expect(readFileRelayMode('user-a', 'https://relay-2.example.test')).toBe(FILE_RELAY_MODE.DIRECT);
    expect(readServerDefaultUploadTransport('user-a', 'srv-1', 'https://relay-2.example.test')).toBeNull();

    // codex / agy model preferences
    saveCodexModelPreference('gpt-6.2-sol', 'deck_cd_brain');
    saveAgyModelPreference('gemini-helium-high', 'deck_cd_brain');
    expect(loadCodexModelPreference('deck_cd_brain')).toBe('gpt-6.2-sol');
    expect(loadAgyModelPreference('deck_cd_brain')).toBe('gemini-helium-high');

    // controlled-node-terminal encodeURIComponent collision safety
    recordPendingMachineTerminalClose({
      terminalId: 't1',
      reason: 'close',
      serverId: 'a:b',
      accountScope: 'user',
    });
    recordPendingMachineTerminalClose({
      terminalId: 't2',
      reason: 'close',
      serverId: 'b',
      accountScope: 'user:a',
    });
    expect(readPendingMachineTerminalCloses({ serverId: 'a:b', accountScope: 'user' }).map((r) => r.terminalId)).toEqual(['t1']);
    expect(readPendingMachineTerminalCloses({ serverId: 'b', accountScope: 'user:a' }).map((r) => r.terminalId)).toEqual(['t2']);

    // agent-skills-store
    markServerSkillInstalled('srv-1', 'repo:skill-a');
    syncServerAgentSkillOps('srv-1', [{
      opId: 'op-1',
      action: AGENT_SKILLS_ACTION.ADD,
      source: 'repo',
      names: ['skill-a'],
      phase: AGENT_SKILL_OP_PHASE.QUEUED,
      startedAt: Date.now(),
    }]);
    expect(getServerAgentSkillOps('srv-1')).toHaveLength(1);
    let capturedInstalled: ReadonlySet<string> = new Set();
    function Probe() {
      capturedInstalled = useServerRecentlyInstalledSkills('srv-1');
      return null;
    }
    render(h(Probe, {}));
    expect(capturedInstalled.has('repo:skill-a')).toBe(true);

    // Switch account -> every P2 cache clears cleanly.
    configureExpectedUserId('user-b');
    expect(getSessionCost('deck_cd_brain', { serverId: 'srv-1' })).toBe(0);
    expect(getMonthlyCost()).toBe(0);
    expect(getSessionRepoContext('deck_a', '/repo', 'srv-1')).toBeNull();
    expect(getScopedRulingId('tsk_1', 'r1', 'q1')).toBeUndefined();
    expect(readServerSession('srv-1')).toBeNull();
    expect(loadCodexModelPreference('deck_cd_brain')).toBeNull();
    expect(loadAgyModelPreference('deck_cd_brain')).toBeNull();
    expect(getServerAgentSkillOps('srv-1')).toEqual([]);
  });

  it('usePref resets on native account switch and discards in-flight Account A reads', async () => {
    let resolveA!: (val: unknown) => void;
    const getUserPrefSpy = vi.spyOn(api, 'getUserPref').mockImplementation((key) => {
      if (key !== 'pref.test.scope') return Promise.resolve(null);
      if (getUserPrefSpy.mock.calls.length === 1) {
        return new Promise((resolve) => { resolveA = resolve; });
      }
      return Promise.resolve('value-for-b');
    });

    let latest: { value: unknown; loaded: boolean } = { value: null, loaded: false };
    function PrefProbe() {
      const res = usePref<string>('pref.test.scope');
      latest = { value: res.value, loaded: res.loaded };
      return null;
    }

    const { rerender } = render(h(PrefProbe, {}));
    await vi.waitFor(() => expect(getUserPrefSpy).toHaveBeenCalledTimes(1));

    // Switch account before Account A's read finishes.
    configureExpectedUserId('user-b');
    rerender(h(PrefProbe, {}));
    resolveA('secret-value-for-a');
    await Promise.resolve();
    await Promise.resolve();

    await vi.waitFor(() => expect(latest.value).toBe('value-for-b'));
    expect(latest.loaded).toBe(true);
  });

  it('useMessagePins & supervision-task-console-cache isolate relayOrigin/account and clear on auth change', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ pins: [{ id: 'pin-a', serverId: 'srv-1', sessionName: 'deck_a', eventId: 'e1', previewText: 'secret-a', createdAt: 1 }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    let pinsCount = 0;
    function PinProbe(props: { relay?: string | null }) {
      const res = useMessagePins('srv-1', 'deck_a', true, props.relay ? { externalRelayOrigin: props.relay } : undefined);
      pinsCount = res.pins.length;
      return null;
    }
    const view = render(h(PinProbe, {}));
    await vi.waitFor(() => expect(pinsCount).toBe(1));
    fetchSpy.mockClear();

    // Switching account purges cached pins immediately.
    configureExpectedUserId('user-b');
    view.unmount();
    expect(fetchSpy).not.toHaveBeenCalled();

    // supervision-task-console-cache isolates relayOrigin and clears on auth switch.
    const baseState = {
      ...createSupervisionTaskConsoleState({
        projectName: 'proj',
        coordinatorSessionName: 'deck_proj_brain',
      }),
      hasAuthoritativeSnapshot: true,
    };
    writeSupervisionTaskConsoleCache({
      userId: 'user-b',
      serverId: 'srv-1',
      projectName: 'proj',
      coordinatorSessionName: 'deck_proj_brain',
      relayOrigin: 'https://relay-1.example.test',
    }, baseState);
    expect(readSupervisionTaskConsoleCache({
      userId: 'user-b',
      serverId: 'srv-1',
      projectName: 'proj',
      coordinatorSessionName: 'deck_proj_brain',
      relayOrigin: 'https://relay-1.example.test',
    })).not.toBeNull();
    expect(readSupervisionTaskConsoleCache({
      userId: 'user-b',
      serverId: 'srv-1',
      projectName: 'proj',
      coordinatorSessionName: 'deck_proj_brain',
      relayOrigin: 'https://relay-2.example.test',
    })).toBeNull();

    configureExpectedUserId('user-c');
    expect(readSupervisionTaskConsoleCache({
      userId: 'user-b',
      serverId: 'srv-1',
      projectName: 'proj',
      coordinatorSessionName: 'deck_proj_brain',
      relayOrigin: 'https://relay-1.example.test',
    })).toBeNull();
  });

  it('auth-scope runs memory cleanups on cold-start hydration and unauth configure(), and storage cleanups only on logout/switch/signed-in origin change', () => {
    configure('capacitor://localhost');
    configureExpectedUserId(null);

    const memorySpy = vi.fn();
    const storageSpy = vi.fn();
    const unsubMem = registerAuthScopedCleanup(memorySpy);
    const unsubStore = registerAuthScopedCleanup(storageSpy, { scope: 'storage' });
    try {
      // Unauthenticated initial configureApi: memory only, never storage.
      configure('https://app.im.codes');
      expect(memorySpy).toHaveBeenCalledTimes(1);
      expect(storageSpy).toHaveBeenCalledTimes(0);

      // Cold-start hydration (null -> user-a): memory only, never storage.
      configureExpectedUserId('user-a');
      expect(memorySpy).toHaveBeenCalledTimes(2);
      expect(storageSpy).toHaveBeenCalledTimes(0);

      // Signed-in case/trailing-slash equivalent origin: no-op.
      configure('https://APP.im.codes/');
      expect(memorySpy).toHaveBeenCalledTimes(2);
      expect(storageSpy).toHaveBeenCalledTimes(0);

      // Signed-in primary origin switch: BOTH memory and storage.
      configure('https://other.im.codes');
      expect(memorySpy).toHaveBeenCalledTimes(3);
      expect(storageSpy).toHaveBeenCalledTimes(1);

      // Direct account switch: BOTH memory and storage.
      configureExpectedUserId('user-b');
      expect(memorySpy).toHaveBeenCalledTimes(4);
      expect(storageSpy).toHaveBeenCalledTimes(2);

      // Logout: BOTH memory and storage.
      configureExpectedUserId(null);
      expect(memorySpy).toHaveBeenCalledTimes(5);
      expect(storageSpy).toHaveBeenCalledTimes(3);

      // Explicit test trigger always purges storage too.
      __triggerAuthScopedCleanupsForTests();
      expect(memorySpy).toHaveBeenCalledTimes(6);
      expect(storageSpy).toHaveBeenCalledTimes(4);
    } finally {
      unsubMem();
      unsubStore();
    }
  });

  it('preserves persistent caches & legacy reads across Capacitor cold-start hydration, then purges all on logout / signed-in origin switch', async () => {
    // Begin signed out on native Capacitor shell before configure() and user hydration.
    configureExpectedUserId(null);
    configure('capacitor://localhost');

    // Seed persistent caches as they exist on disk before cold-start hydration.
    const sampleSession: SessionInfo = {
      name: 'deck_alpha_brain',
      project: 'alpha',
      role: 'brain',
      agentType: 'claude-code-sdk',
      state: 'idle',
    };
    const appOrigin = 'https://app.im.codes';
    localStorage.setItem('rcc_session_srv-1', 'deck_alpha_brain');
    localStorage.setItem('rcc_session_a/b', 'deck_legacy_slash');
    localStorage.setItem('rcc_shared_session_srv-shared', 'deck_shared_saved');
    localStorage.setItem(SESSION_LIST_CACHE_STORAGE_KEY, JSON.stringify({
      [`${encodeURIComponent(appOrigin)}|\0srv-prehydrate`]: { updatedAt: 1, sessions: [sampleSession] },
      'srv-bare-legacy': { updatedAt: 1, sessions: [sampleSession] },
      [`${encodeURIComponent(appOrigin)}|user-a\0srv-scoped`]: { updatedAt: 1, sessions: [sampleSession] },
    }));

    const repoKey = makeRepoPageCacheKey({
      serverId: 'srv-1',
      projectDir: '/repo',
      externalRelayOrigin: appOrigin,
      accountUserId: 'user-a',
    });
    setRepoPageCache(repoKey, {
      context: { owner: 'user-a' },
      tabs: {
        issues: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        prs: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        branches: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        commits: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
        actions: { items: [], page: 1, hasMore: false, loading: false, refreshing: false, error: null, fetched: false },
      },
      expandedKey: null,
      detailData: [],
      callbacks: [],
      callbackRuntimeEnabled: false,
      updatedAt: 1,
    });
    recordCost('deck_alpha_brain', 2.5, { serverId: 'srv-1', externalRelayOrigin: appOrigin, accountUserId: 'user-a' });
    saveCodexModelPreference('gpt-6.2-sol', 'deck_alpha_brain', { externalRelayOrigin: appOrigin, accountUserId: 'user-a' });
    saveAgyModelPreference('gemini-helium-high', 'deck_alpha_brain', { externalRelayOrigin: appOrigin, accountUserId: 'user-a' });
    const consoleAuth = {
      userId: 'user-a',
      serverId: 'srv-1',
      projectName: 'proj',
      coordinatorSessionName: 'deck_proj_brain',
      relayOrigin: appOrigin,
    };
    writeSupervisionTaskConsoleCache(consoleAuth, {
      ...createSupervisionTaskConsoleState({ projectName: 'proj', coordinatorSessionName: 'deck_proj_brain' }),
      hasAuthoritativeSnapshot: true,
    });
    writeCachedTransportModels('sess-1\0codex-sdk\0', 'codex-sdk', {
      models: [{ id: 'custom-cold-model' }],
      isAuthenticated: true,
    });
    const sessionStorageCountBefore = sessionStorage.length;
    expect(sessionStorageCountBefore).toBeGreaterThan(0);
    await persistPendingUploadFile({
      clientUploadId: 'upl-cold-a',
      serverId: 'srv-1',
      sessionName: 'deck_alpha_brain',
      composerKey: 'composer:srv-1:session:deck_alpha_brain',
      accountUserId: 'user-a',
      file: makeFile('cold-start-bytes', 'cold.bin', 'application/octet-stream'),
    });

    // Touch read paths while unauthenticated so cleanups are guaranteed registered before transitions.
    expect(readServerSession('srv-1')).toBe('deck_alpha_brain');
    expect(readCachedServerSessions('srv-bare-legacy')).toHaveLength(1);

    // Step 1: Native initial configureApi(url) while userId is still null.
    configure(appOrigin);
    expect(localStorage.getItem('rcc_session_srv-1')).toBe('deck_alpha_brain');
    expect(localStorage.getItem('rcc_shared_session_srv-shared')).toBe('deck_shared_saved');
    expect(sessionStorage.length).toBe(sessionStorageCountBefore);

    // Step 2: Cold-start hydration (null -> user-a).
    configureExpectedUserId('user-a');

    // Every persistent store & legacy fallback read remains intact for user-a.
    expect(readServerSession('srv-1')).toBe('deck_alpha_brain');
    expect(readServerSession('a/b')).toBe('deck_legacy_slash');
    expect(readSharedServerSession('srv-shared')).toBe('deck_shared_saved');
    expect(readCachedServerSessions('srv-prehydrate')).toHaveLength(1);
    expect(readCachedServerSessions('srv-bare-legacy')).toHaveLength(1);
    expect(readCachedServerSessions('srv-scoped')).toHaveLength(1);
    // Explicit foreign scope must NEVER fall back to unauth or bare legacy buckets.
    expect(readCachedServerSessions('srv-prehydrate', undefined, { externalRelayOrigin: 'https://other.im.codes' })).toEqual([]);
    expect(readCachedServerSessions('srv-bare-legacy', undefined, { accountUserId: 'user-b' })).toEqual([]);
    expect(getRepoPageCache(repoKey)).not.toBeNull();
    expect(getSessionCost('deck_alpha_brain', { serverId: 'srv-1' })).toBeCloseTo(2.5);
    expect(loadCodexModelPreference('deck_alpha_brain')).toBe('gpt-6.2-sol');
    expect(loadAgyModelPreference('deck_alpha_brain')).toBe('gemini-helium-high');
    expect(readSupervisionTaskConsoleCache(consoleAuth)).not.toBeNull();
    expect(sessionStorage.length).toBe(sessionStorageCountBefore);
    expect(await listPendingUploadsForKey('composer:srv-1:session:deck_alpha_brain', 'srv-1')).toHaveLength(1);

    // Step 3: Real logout (user-a -> null) followed by cold start as user-b leaves ZERO user-a data.
    configureExpectedUserId(null);
    expect(localStorage.getItem('rcc_session_srv-1')).toBeNull();
    expect(localStorage.getItem('rcc_session_a/b')).toBeNull();
    expect(localStorage.getItem('rcc_shared_session_srv-shared')).toBeNull();
    expect(localStorage.getItem(SESSION_LIST_CACHE_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.length).toBe(0);

    configureExpectedUserId('user-b');
    expect(readServerSession('srv-1')).toBeNull();
    expect(readServerSession('a/b')).toBeNull();
    expect(readSharedServerSession('srv-shared')).toBeNull();
    expect(readCachedServerSessions('srv-prehydrate')).toEqual([]);
    expect(readCachedServerSessions('srv-bare-legacy')).toEqual([]);
    expect(readCachedServerSessions('srv-scoped')).toEqual([]);
    expect(getRepoPageCache(repoKey)).toBeNull();
    expect(getSessionCost('deck_alpha_brain', { serverId: 'srv-1' })).toBe(0);
    expect(loadCodexModelPreference('deck_alpha_brain')).toBeNull();
    expect(loadAgyModelPreference('deck_alpha_brain')).toBeNull();
    expect(readSupervisionTaskConsoleCache(consoleAuth)).toBeNull();
    expect(await listPendingUploadsForKey('composer:srv-1:session:deck_alpha_brain', 'srv-1')).toEqual([]);

    // Step 4: Signed-in primary origin switch (https://app.im.codes -> https://other.im.codes while user-b) purges everything.
    localStorage.setItem('rcc_session_srv-b', 'deck_b_brain');
    writeCachedServerSessions('srv-b', [sampleSession]);
    recordCost('deck_b_brain', 1.0, { serverId: 'srv-b' });
    configure('https://other.im.codes');
    expect(localStorage.getItem('rcc_session_srv-b')).toBeNull();
    expect(localStorage.getItem(SESSION_LIST_CACHE_STORAGE_KEY)).toBeNull();
    expect(getSessionCost('deck_b_brain', { serverId: 'srv-b', externalRelayOrigin: appOrigin, accountUserId: 'user-b' })).toBe(0);
  });

  it('purges unvisited persistent caches and lazy-module storage on fresh-module A->B, A->null->B, and signed-in origin switch without prior reads', async () => {
    const sampleSession: SessionInfo = {
      name: 'deck_A_brain',
      project: 'alpha',
      role: 'brain',
      agentType: 'claude-code-sdk',
      state: 'idle',
    };
    const seedDisk = () => {
      localStorage.setItem('rcc_session_srv', 'deck_A_brain');
      localStorage.setItem('rcc_shared_session_srv', 'deck_A_shared');
      localStorage.setItem(SESSION_LIST_CACHE_STORAGE_KEY, JSON.stringify({
        srv: { updatedAt: 1, sessions: [sampleSession] },
      }));
      localStorage.setItem('rcc_cost_ledger', JSON.stringify([{ date: '2026-01-01', week: '2026-W01', month: '2026-01', delta: 3 }]));
      localStorage.setItem('rcc_cost_s_legacy', '3');
      localStorage.setItem('imcodes_repo_page_cache_v1', JSON.stringify({ v: 1, entries: [] }));
      localStorage.setItem('imcodes-codex-model', 'gpt-a');
      localStorage.setItem('imcodes-agy-model', 'gemini-a');
      localStorage.setItem('rcc_supervision_console_cache_v1', '{"v":1}');
      localStorage.setItem('rcc_fb_snapshot_v1:scopeA:srv', '{"savedAt":1}');
      localStorage.setItem(`${GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY}.v2:scopeA`, '{"v":[{"serverId":"srv","sessionName":"deck_A"}],"t":1}');
      localStorage.setItem('imcodes.global-task-mode.recent-brains.v2:scopeA', '[{"serverId":"srv","sessionName":"deck_A","lastUsedAt":1}]');
      localStorage.setItem('imcodes.global-task-mode.muted-servers.v2:scopeA', '["srv-keep"]');
      sessionStorage.setItem('imcodes:transport-models:scopeA\0sess\0agy-sdk\0', '{"models":[]}');
    };
    const expectAllPurgedExceptMuted = () => {
      expect(localStorage.getItem('rcc_session_srv')).toBeNull();
      expect(localStorage.getItem('rcc_shared_session_srv')).toBeNull();
      expect(localStorage.getItem(SESSION_LIST_CACHE_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem('rcc_cost_ledger')).toBeNull();
      expect(localStorage.getItem('rcc_cost_s_legacy')).toBeNull();
      expect(localStorage.getItem('imcodes_repo_page_cache_v1')).toBeNull();
      expect(localStorage.getItem('imcodes-codex-model')).toBeNull();
      expect(localStorage.getItem('imcodes-agy-model')).toBeNull();
      expect(localStorage.getItem('rcc_supervision_console_cache_v1')).toBeNull();
      expect(localStorage.getItem('rcc_fb_snapshot_v1:scopeA:srv')).toBeNull();
      expect(localStorage.getItem(`${GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY}.v2:scopeA`)).toBeNull();
      expect(localStorage.getItem('imcodes.global-task-mode.recent-brains.v2:scopeA')).toBeNull();
      expect(sessionStorage.length).toBe(0);
      // Muted filters stay preserved per P0-6 contract.
      expect(localStorage.getItem('imcodes.global-task-mode.muted-servers.v2:scopeA')).toBe('["srv-keep"]');
    };

    for (const mode of ['A->B', 'A->null->B', 'origin-switch', 'cold-start-preserved'] as const) {
      localStorage.clear();
      sessionStorage.clear();
      vi.resetModules();

      const freshApi = await import('../src/api.js');
      const freshTabs = await import('../src/server-tab-state.js');
      const freshList = await import('../src/session-list-cache.js');
      const freshAuthScope = await import('../src/stores/auth-scope.js');
      const idbDeleteSpy = vi.spyOn(indexedDB, 'deleteDatabase');
      // Deliberately register only a noop memory callback and DO NOT read/write tabs or list before switching.
      freshAuthScope.registerAuthScopedCleanup(() => undefined);

      freshApi.configure('https://origin-1.example.test');
      seedDisk();
      freshApi.configureExpectedUserId('A');

      if (mode === 'cold-start-preserved') {
        expect(freshTabs.readServerSession('srv')).toBe('deck_A_brain');
        expect(freshList.readCachedServerSessions('srv').map((s) => s.name)).toEqual(['deck_A_brain']);
        expect(idbDeleteSpy).not.toHaveBeenCalled();
        idbDeleteSpy.mockRestore();
        continue;
      }

      if (mode === 'A->B') {
        freshApi.configureExpectedUserId('B');
      } else if (mode === 'A->null->B') {
        freshApi.configureExpectedUserId(null);
        freshApi.configureExpectedUserId('B');
      } else {
        freshApi.configure('https://origin-2.example.test');
      }

      expectAllPurgedExceptMuted();
      expect(idbDeleteSpy).toHaveBeenCalledWith('imcodes_pending_uploads_v2');
      expect(freshTabs.readServerSession('srv')).toBeNull();
      expect(freshTabs.readSharedServerSession('srv')).toBeNull();
      expect(freshList.readCachedServerSessions('srv')).toEqual([]);
      idbDeleteSpy.mockRestore();
    }
  });

  it('falls back to legacy unscoped model preference keys only without explicit scope and purges them on logout/account switch', async () => {
    for (const mode of ['A->B', 'A->null->B', 'origin-switch'] as const) {
      localStorage.clear();
      sessionStorage.clear();
      vi.resetModules();

      const freshApi = await import('../src/api.js');
      const freshCodex = await import('../src/codex-model-preference.js');
      const freshAgy = await import('../src/agy-model-preference.js');

      freshApi.configure('https://origin-1.example.test');
      freshApi.configureExpectedUserId('user-a');

      // Seed legacy pre-upgrade bare keys (both session-specific and default)
      localStorage.setItem('imcodes-codex-model', 'gpt-legacy-default');
      localStorage.setItem('imcodes-codex-model:deck_a_codex', 'gpt-legacy-session');
      localStorage.setItem('imcodes-agy-model', 'gemini-legacy-default');
      localStorage.setItem('imcodes-agy-model:deck_a_agy', 'gemini-legacy-session');

      // Without explicit scope, legacy keys are readable on cold start
      expect(freshCodex.loadCodexModelPreference('deck_a_codex')).toBe('gpt-legacy-session');
      expect(freshCodex.loadCodexModelPreference('other_session')).toBe('gpt-legacy-default');
      expect(freshAgy.loadAgyModelPreference('deck_a_agy')).toBe('gemini-legacy-session');
      expect(freshAgy.loadAgyModelPreference('other_session')).toBe('gemini-legacy-default');

      // With explicit scope (externalRelayOrigin or accountUserId), legacy bare keys must NEVER leak
      expect(freshCodex.loadCodexModelPreference('deck_a_codex', { externalRelayOrigin: 'https://relay-ext.example.test' })).toBeNull();
      expect(freshCodex.loadCodexModelPreference('deck_a_codex', { accountUserId: 'user-other' })).toBeNull();
      expect(freshAgy.loadAgyModelPreference('deck_a_agy', { externalRelayOrigin: 'https://relay-ext.example.test' })).toBeNull();
      expect(freshAgy.loadAgyModelPreference('deck_a_agy', { accountUserId: 'user-other' })).toBeNull();

      // Switch account / logout / switch origin -> ALL legacy bare keys must be purged
      if (mode === 'A->B') {
        freshApi.configureExpectedUserId('user-b');
      } else if (mode === 'A->null->B') {
        freshApi.configureExpectedUserId(null);
        expect(localStorage.getItem('imcodes-codex-model')).toBeNull();
        expect(localStorage.getItem('imcodes-codex-model:deck_a_codex')).toBeNull();
        expect(localStorage.getItem('imcodes-agy-model')).toBeNull();
        expect(localStorage.getItem('imcodes-agy-model:deck_a_agy')).toBeNull();
        freshApi.configureExpectedUserId('user-b');
      } else {
        freshApi.configure('https://origin-2.example.test');
      }

      expect(localStorage.getItem('imcodes-codex-model')).toBeNull();
      expect(localStorage.getItem('imcodes-codex-model:deck_a_codex')).toBeNull();
      expect(localStorage.getItem('imcodes-agy-model')).toBeNull();
      expect(localStorage.getItem('imcodes-agy-model:deck_a_agy')).toBeNull();
      expect(freshCodex.loadCodexModelPreference('deck_a_codex')).toBeNull();
      expect(freshCodex.loadCodexModelPreference()).toBeNull();
      expect(freshAgy.loadAgyModelPreference('deck_a_agy')).toBeNull();
      expect(freshAgy.loadAgyModelPreference()).toBeNull();
    }
  });

  it('STG-P0-2: purges rcc_sync_*, workspace aggregate, and push-bind keys on logout/account switch/origin switch while keeping same-user cold start', () => {
    const seed = () => {
      localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`, JSON.stringify({ v: ['srv-uniq-a', 'srv-1'], t: 10 }));
      localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}anonymous:server_order`, JSON.stringify({ v: ['srv-uniq-a'], t: 10 }));
      localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`, JSON.stringify({ v: ['tab-a'], t: 10 }));
      localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}sidebar_pinned_panels`, JSON.stringify({ v: [{ id: 'p1' }], t: 10 }));
      localStorage.setItem(`${WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX}user-a`, '1');
      localStorage.setItem(`${WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX}user-a`, 'srv-1');
      localStorage.setItem(`${PUSH_BIND_PROMPTED_STORAGE_PREFIX}https://relay-1.example.test:user-a`, '["srv-1"]');
    };
    seed();

    // Same-user cold-start hydration (null -> user-a) must NOT wipe persisted keys.
    configureExpectedUserId(null);
    seed();
    configureExpectedUserId('user-a');
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`)).toBeTruthy();
    expect(localStorage.getItem(`${WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX}user-a`)).toBe('1');
    expect(localStorage.getItem(`${PUSH_BIND_PROMPTED_STORAGE_PREFIX}https://relay-1.example.test:user-a`)).toBeTruthy();

    // Real logout (user-a -> null) MUST sweep every single one.
    configureExpectedUserId(null);
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}anonymous:server_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}sidebar_pinned_panels`)).toBeNull();
    expect(localStorage.getItem(`${WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX}user-a`)).toBeNull();
    expect(localStorage.getItem(`${WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX}user-a`)).toBeNull();
    expect(localStorage.getItem(`${PUSH_BIND_PROMPTED_STORAGE_PREFIX}https://relay-1.example.test:user-a`)).toBeNull();

    // Signed-in origin switch also sweeps everything.
    configureExpectedUserId('user-a');
    seed();
    configure('https://relay-2.example.test');
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`)).toBeNull();
    expect(localStorage.getItem(`${WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX}user-a`)).toBeNull();
    expect(localStorage.getItem(`${PUSH_BIND_PROMPTED_STORAGE_PREFIX}https://relay-1.example.test:user-a`)).toBeNull();
  });

  it('STG-P0-2: prevents Account A server_order/tab_order/sidebar_pinned_panels from poisoning Account B on pre-auth mount, SPA transition, and out-of-band swap', async () => {
    const getUserPrefSpy = vi.spyOn(api, 'getUserPref').mockResolvedValue(null);
    const saveUserPrefSpy = vi.spyOn(api, 'saveUserPref').mockResolvedValue(undefined);

    // 1. Pre-/api/auth/me cookie-auth reload (getExpectedUserId() === null): zero API calls & zero anonymous writes.
    configureExpectedUserId(null);
    let preAuthOrder: string[] = ['sentinel'];
    function PreAuthProbe() {
      [preAuthOrder] = useSyncedPreference<string[]>('server_order', [], 0, 'anonymous');
      return null;
    }
    const preView = render(h(PreAuthProbe, {}));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(preAuthOrder).toEqual([]);
    expect(getUserPrefSpy).not.toHaveBeenCalled();
    expect(saveUserPrefSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}anonymous:server_order`)).toBeNull();
    preView.unmount();

    // 2. SPA mounted transition: Account A -> logout (null) -> Account B (unscoped + scoped keys).
    configureExpectedUserId('user-a');
    getUserPrefSpy.mockImplementation(async (key: string) => {
      if (key === 'server_order') return JSON.stringify({ v: ['srv-uniq-a', 'srv-1'], t: 100 });
      if (key === 'tab_order') return JSON.stringify({ v: ['tab-a'], t: 100 });
      if (key === 'sidebar_pinned_panels') return JSON.stringify({ v: ['panel-a'], t: 100 });
      return null;
    });

    let serverOrder: string[] = [];
    let tabOrder: string[] = [];
    let pinnedPanels: string[] = [];
    function SpaProbe({ scope }: { scope: string }) {
      [serverOrder] = useSyncedPreference<string[]>('server_order', [], 0, scope);
      [tabOrder] = useSyncedPreference<string[]>('tab_order', [], 0);
      [pinnedPanels] = useSyncedPreference<string[]>('sidebar_pinned_panels', [], 0);
      return null;
    }
    const spaView = render(h(SpaProbe, { scope: 'user-a' }));
    await waitFor(() => {
      expect(serverOrder).toEqual(['srv-uniq-a', 'srv-1']);
      expect(tabOrder).toEqual(['tab-a']);
      expect(pinnedPanels).toEqual(['panel-a']);
    });

    // Account B has empty server preferences.
    getUserPrefSpy.mockResolvedValue(null);
    saveUserPrefSpy.mockClear();

    await act(async () => {
      configureExpectedUserId(null);
      spaView.rerender(h(SpaProbe, { scope: 'anonymous' }));
    });
    expect(serverOrder).toEqual([]);
    expect(tabOrder).toEqual([]);
    expect(pinnedPanels).toEqual([]);

    await act(async () => {
      configureExpectedUserId('user-b');
      spaView.rerender(h(SpaProbe, { scope: 'user-b' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(serverOrder).toEqual([]);
    expect(tabOrder).toEqual([]);
    expect(pinnedPanels).toEqual([]);
    expect(saveUserPrefSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-b:server_order`)).toBeNull();
    spaView.unmount();

    // 3. Out-of-band cookie swap (cold start as user-b with user-a's owner stamp + unscoped keys left on disk).
    configureExpectedUserId(null);
    localStorage.clear();
    localStorage.setItem(SYNCED_PREF_OWNER_STORAGE_KEY, `${encodeURIComponent('https://relay-1.example.test')}|user-a`);
    localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`, JSON.stringify({ v: ['tab-from-a'], t: 200 }));
    localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`, JSON.stringify({ v: ['srv-uniq-a'], t: 200 }));
    configureExpectedUserId('user-b');
    saveUserPrefSpy.mockClear();
    getUserPrefSpy.mockResolvedValue(null);

    let coldBTabOrder: string[] = ['sentinel'];
    let coldBServerOrder: string[] = ['sentinel'];
    function ColdBProbe() {
      [coldBServerOrder] = useSyncedPreference<string[]>('server_order', [], 0, 'user-b');
      [coldBTabOrder] = useSyncedPreference<string[]>('tab_order', [], 0);
      return null;
    }
    const coldBView = render(h(ColdBProbe, {}));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(coldBServerOrder).toEqual([]);
    expect(coldBTabOrder).toEqual([]);
    expect(saveUserPrefSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`)).toBeNull();
    expect(localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY)).toBe(`${encodeURIComponent('https://relay-1.example.test')}|user-b`);
    coldBView.unmount();

    // 4. Logout transition race: in-flight getUserPref & debounced saveUserPref aborted cleanly.
    let resolveInFlight!: (val: string | null) => void;
    let capturedSignal: AbortSignal | undefined;
    getUserPrefSpy.mockImplementationOnce((_key: string, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return new Promise((resolve) => { resolveInFlight = resolve; });
    });
    saveUserPrefSpy.mockClear();
    vi.useFakeTimers();
    let setRaceVal!: (v: string[]) => void;
    function RaceProbe() {
      const [, setV] = useSyncedPreference<string[]>('server_order', [], 500, 'user-b');
      setRaceVal = setV;
      return null;
    }
    const raceView = render(h(RaceProbe, {}));
    await act(async () => {
      setRaceVal(['srv-b-temp']);
      configureExpectedUserId(null);
      resolveInFlight(JSON.stringify({ v: ['srv-b-late'], t: 9999 }));
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(saveUserPrefSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-b:server_order`)).toBeNull();
    vi.useRealTimers();
    raceView.unmount();
  });

  it('STG-P0-2: ignores cross-tab storage events when disk owner mismatches current auth scope', async () => {
    vi.spyOn(api, 'getUserPref').mockResolvedValue(null);
    vi.spyOn(api, 'saveUserPref').mockResolvedValue(undefined);
    configureExpectedUserId('user-b');

    let tabOrder: string[] = [];
    function Probe() {
      [tabOrder] = useSyncedPreference<string[]>('tab_order', [], 0);
      return null;
    }
    render(h(Probe, {}));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Simulate another tab having switched to user-a and emitted a storage event.
    localStorage.setItem(SYNCED_PREF_OWNER_STORAGE_KEY, `${encodeURIComponent('https://relay-1.example.test')}|user-a`);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: `${SYNCED_PREF_STORAGE_PREFIX}tab_order`,
        newValue: JSON.stringify({ v: ['tab-from-a'], t: 999 }),
      }));
    });
    expect(tabOrder).toEqual([]);
  });

  it('STG-P0-2: full cookie-user-isolated server Map prevents srv-uniq-a -> anonymous:server_order -> saveUserPref -> user-b DB backfill', async () => {
    const serverDb = new Map<string, Map<string, string>>([
      ['user-a', new Map([
        ['server_order', JSON.stringify({ v: ['srv-uniq-a', 'srv-1'], t: 100 })],
        ['tab_order', JSON.stringify({ v: ['tab-a'], t: 100 })],
        ['sidebar_pinned_panels', JSON.stringify({ v: ['panel-a'], t: 100 })],
      ])],
      ['user-b', new Map()],
    ]);
    let cookieUser = 'user-a';
    const bWrites: Array<[string, string]> = [];
    const getSpy = vi.spyOn(api, 'getUserPref').mockImplementation(async (prefKey: string) => (
      serverDb.get(cookieUser)?.get(prefKey) ?? null
    ));
    const saveSpy = vi.spyOn(api, 'saveUserPref').mockImplementation(async (prefKey: string, raw: string) => {
      const bucket = serverDb.get(cookieUser) ?? new Map<string, string>();
      bucket.set(prefKey, raw);
      serverDb.set(cookieUser, bucket);
      if (cookieUser === 'user-b') bWrites.push([prefKey, raw]);
    });

    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // Mount 1: pre-/me cookie=user-a (anonymous scope, expectedUserId=null) -> no read/write/anonymous cache.
    configureExpectedUserId(null);
    let scope = 'anonymous';
    let order: string[] = [];
    let tabs: string[] = [];
    let panels: string[] = [];
    function SessionProbe() {
      [order] = useSyncedPreference<string[]>('server_order', [], 0, scope);
      [tabs] = useSyncedPreference<string[]>('tab_order', [], 0);
      [panels] = useSyncedPreference<string[]>('sidebar_pinned_panels', [], 0);
      return null;
    }
    const mount1 = render(h(SessionProbe, {}));
    await flush();
    expect(getSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}anonymous:server_order`)).toBeNull();

    // /me resolves as user-a -> hydrates user-a cache.
    scope = 'user-a';
    configureExpectedUserId('user-a');
    mount1.rerender(h(SessionProbe, {}));
    await flush();
    expect(order).toEqual(['srv-uniq-a', 'srv-1']);
    expect(tabs).toEqual(['tab-a']);
    expect(panels).toEqual(['panel-a']);
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`)).toContain('srv-uniq-a');

    // Real logout (user-a -> null) sweeps disk and stops sync.
    scope = 'anonymous';
    configureExpectedUserId(null);
    mount1.rerender(h(SessionProbe, {}));
    await flush();
    mount1.unmount();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-a:server_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}anonymous:server_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}sidebar_pinned_panels`)).toBeNull();

    // Cookie switches to user-b; Mount 2 pre-/me must not upload A data into B's server DB.
    cookieUser = 'user-b';
    saveSpy.mockClear();
    const mount2 = render(h(SessionProbe, {}));
    await flush();
    expect(bWrites).toEqual([]);
    expect(serverDb.get('user-b')?.has('server_order')).toBe(false);

    // /me resolves as user-b -> remount & reconcile stay completely free of Account A data.
    scope = 'user-b';
    configureExpectedUserId('user-b');
    mount2.rerender(h(SessionProbe, {}));
    await flush();
    expect(order).toEqual([]);
    expect(tabs).toEqual([]);
    expect(panels).toEqual([]);
    expect(bWrites).toEqual([]);
    expect(serverDb.get('user-b')?.get('server_order')).toBeUndefined();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}user-b:server_order`)).toBeNull();
    mount2.unmount();

    // Cold-start out-of-band swap with stale user-a owner + anonymous/unscoped keys on disk.
    localStorage.setItem(SYNCED_PREF_OWNER_STORAGE_KEY, `${encodeURIComponent('https://relay-1.example.test')}|user-a`);
    localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}anonymous:server_order`, JSON.stringify({ v: ['srv-uniq-a'], t: 200 }));
    localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`, JSON.stringify({ v: ['tab-a'], t: 200 }));
    localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}sidebar_pinned_panels`, JSON.stringify({ v: ['panel-a'], t: 200 }));
    configureExpectedUserId(null);
    cookieUser = 'user-b';
    scope = 'user-b';
    configureExpectedUserId('user-b');
    const mount3 = render(h(SessionProbe, {}));
    await flush();
    expect(order).toEqual([]);
    expect(tabs).toEqual([]);
    expect(panels).toEqual([]);
    expect(bWrites).toEqual([]);
    expect(serverDb.get('user-b')?.size).toBe(0);
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}anonymous:server_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`)).toBeNull();
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}sidebar_pinned_panels`)).toBeNull();
    mount3.unmount();
  });

  it('STG-P0-2: ignores queued StorageEvent from Account A delivered after A->null->B switch and rejects wrong storageArea', async () => {
    vi.spyOn(api, 'getUserPref').mockResolvedValue(null);
    const saveSpy = vi.spyOn(api, 'saveUserPref').mockResolvedValue(undefined);
    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    configureExpectedUserId('user-a');
    let tabOrder: string[] = [];
    function Probe() {
      [tabOrder] = useSyncedPreference<string[]>('tab_order', [], 0);
      return null;
    }
    const view = render(h(Probe, {}));
    await flush();

    // Capture a StorageEvent produced while Account A wrote tab_order=[A-only].
    const staleEventFromA = new StorageEvent('storage', {
      key: `${SYNCED_PREF_STORAGE_PREFIX}tab_order`,
      newValue: JSON.stringify({ v: ['A-only'], t: 200 }),
    });

    // Switch A -> null -> B; verify B has empty state and no tab_order key on disk.
    configureExpectedUserId(null);
    configureExpectedUserId('user-b');
    view.rerender(h(Probe, {}));
    await flush();
    saveSpy.mockClear();
    expect(localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY)).toBe(`${encodeURIComponent('https://relay-1.example.test')}|user-b`);
    expect(localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`)).toBeNull();
    expect(tabOrder).toEqual([]);

    // Deliver the queued stale A event, then trigger focus reconcile (GET -> null).
    await act(async () => {
      window.dispatchEvent(staleEventFromA);
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tabOrder).toEqual([]);
    expect(saveSpy).not.toHaveBeenCalled();

    // Wrong storageArea (sessionStorage) must also be ignored even when disk has data.
    localStorage.setItem(`${SYNCED_PREF_STORAGE_PREFIX}tab_order`, JSON.stringify({ v: ['from-disk'], t: 300 }));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: `${SYNCED_PREF_STORAGE_PREFIX}tab_order`,
        newValue: JSON.stringify({ v: ['from-session'], t: 400 }),
        storageArea: window.sessionStorage,
      }));
    });
    expect(tabOrder).toEqual([]);
    view.unmount();
  });

  it('STG-P0-2: mounted old tab rerender does not reclaim owner or wipe new owner cache, and avoids per-render owner reads', async () => {
    vi.spyOn(api, 'getUserPref').mockResolvedValue(null);
    const saveSpy = vi.spyOn(api, 'saveUserPref').mockResolvedValue(undefined);
    const ownerB = `${encodeURIComponent('https://relay-1.example.test')}|user-b`;
    const tabKey = `${SYNCED_PREF_STORAGE_PREFIX}tab_order`;

    configureExpectedUserId('user-a');
    let setTabOrder!: (v: string[]) => void;
    function Probe({ tick }: { tick: number }) {
      void tick;
      const [, setV] = useSyncedPreference<string[]>('tab_order', [], 0);
      setTabOrder = setV;
      return null;
    }
    const view = render(h(Probe, { tick: 0 }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 100 unrelated rerenders under real api.getExpectedUserId() must not re-read owner key.
    const getSpy = vi.spyOn(Storage.prototype, 'getItem');
    for (let i = 1; i <= 100; i += 1) {
      view.rerender(h(Probe, { tick: i }));
    }
    const ownerReads = getSpy.mock.calls.filter(([k]) => k === SYNCED_PREF_OWNER_STORAGE_KEY).length;
    getSpy.mockRestore();
    expect(ownerReads).toBe(0);

    // Another tab switches owner to user-b and persists tab_order=[B-only].
    localStorage.setItem(SYNCED_PREF_OWNER_STORAGE_KEY, ownerB);
    localStorage.setItem(tabKey, JSON.stringify({ v: ['B-only'], t: 500 }));
    saveSpy.mockClear();

    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: tabKey,
        newValue: JSON.stringify({ v: ['B-only'], t: 500 }),
      }));
    });
    // Rerender old Tab A instance and try writing from it -> must NOT reclaim owner or wipe B-only.
    view.rerender(h(Probe, { tick: 101 }));
    act(() => { setTabOrder(['A-should-not-write']); });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY)).toBe(ownerB);
    expect(JSON.parse(localStorage.getItem(tabKey)!).v).toEqual(['B-only']);
    expect(saveSpy).not.toHaveBeenCalled();
    view.unmount();
  });

  it('STG-P0-2: cross-tab logout removing owner cancels late GET, old setter, debounced save, focus, and same-epoch remount without re-stamping', async () => {
    const ownerA = `${encodeURIComponent('https://relay-1.example.test')}|user-a`;
    const tabKey = `${SYNCED_PREF_STORAGE_PREFIX}tab_order`;

    // 1. First-time unowned migration still preserves existing cache and stamps owner once.
    configureExpectedUserId(null);
    localStorage.setItem(tabKey, JSON.stringify({ v: ['migrated-a'], t: 10 }));
    vi.spyOn(api, 'getUserPref').mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    configureExpectedUserId('user-a');
    let migratedTabs: string[] = [];
    function MigrateProbe() {
      [migratedTabs] = useSyncedPreference<string[]>('tab_order', [], 0);
      return null;
    }
    const migrateView = render(h(MigrateProbe, {}));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(migratedTabs).toEqual(['migrated-a']);
    expect(localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY)).toBe(ownerA);
    migrateView.unmount();

    // 2. Active Account A has a hanging GET; another tab logs out (deletes rcc_sync_* including owner).
    let resolveLateGet!: (val: string | null) => void;
    let capturedSignal: AbortSignal | undefined;
    const getSpy = vi.spyOn(api, 'getUserPref').mockImplementation((_k: string, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return new Promise((resolve) => { resolveLateGet = resolve; });
    });
    const saveSpy = vi.spyOn(api, 'saveUserPref').mockResolvedValue(undefined);

    vi.useFakeTimers();
    let setTabs!: (v: string[]) => void;
    let tabs: string[] = [];
    function ActiveProbe() {
      [tabs, setTabs] = useSyncedPreference<string[]>('tab_order', [], 200);
      return null;
    }
    const view = render(h(ActiveProbe, {}));
    const oldSetter = setTabs;

    // Schedule a debounced save before cross-tab logout happens.
    act(() => { oldSetter(['a-pending']); });
    expect(localStorage.getItem(tabKey)).toContain('a-pending');

    // Simulate another tab running handleLogout() synchronous sweep before /api/auth/logout returns.
    localStorage.removeItem(tabKey);
    localStorage.removeItem(SYNCED_PREF_OWNER_STORAGE_KEY);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: SYNCED_PREF_OWNER_STORAGE_KEY,
        oldValue: ownerA,
        newValue: null,
      }));
    });
    expect(capturedSignal?.aborted).toBe(true);

    // Late GET, old setter, timer flush, and focus must all refuse to write or re-stamp owner.
    await act(async () => {
      resolveLateGet(JSON.stringify({ v: ['a-only'], t: 500 }));
      oldSetter(['a-late']);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(tabKey)).toBeNull();
    expect(saveSpy).not.toHaveBeenCalled();
    expect(tabs).toEqual(['a-pending']); // stale unmount/state never updated with a-only/a-late
    view.unmount();

    // Same-epoch remount after cross-tab owner deletion must not re-stamp or call GET/PUT.
    getSpy.mockClear();
    saveSpy.mockClear();
    const remount = render(h(ActiveProbe, {}));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(tabKey)).toBeNull();
    expect(getSpy).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
    remount.unmount();

    // Also verify storage clear event (event.key === null) cancels active instance.
    configureExpectedUserId(null);
    configureExpectedUserId('user-a');
    let clearSignal: AbortSignal | undefined;
    getSpy.mockImplementationOnce((_k: string, opts?: { signal?: AbortSignal }) => {
      clearSignal = opts?.signal;
      return new Promise(() => undefined);
    });
    const clearView = render(h(ActiveProbe, {}));
    localStorage.clear();
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(clearSignal?.aborted).toBe(true);
    clearView.unmount();
    vi.useRealTimers();
  });
});
