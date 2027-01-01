import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getTransportRuntimeMock, getCodexRuntimeConfigMock, peekClaudeUsageQuotaCachedMock } = vi.hoisted(() => ({
  getTransportRuntimeMock: vi.fn(() => undefined),
  peekClaudeUsageQuotaCachedMock: vi.fn(() => null as null | {
    quotaLabel: string;
    quotaMeta: {
      primary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number };
      secondary?: { usedPercent?: number; windowDurationMins?: number; resetsAt?: number };
    };
    fetchedAt: number;
  }),
  getCodexRuntimeConfigMock: vi.fn(async () => ({
    planLabel: 'Pro',
    quotaLabel: '5h 11% 2h03m 4/6 14:40 · 7d 50% 1d04h 4/8 15:48',
    quotaMeta: {
      primary: { usedPercent: 11, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    },
    availableModels: ['gpt-5.5', 'gpt-5.4-mini'],
  })),
}));

vi.mock('../../src/agent/qwen-runtime-config.js', () => ({
  getQwenRuntimeConfig: vi.fn(async () => ({
    authType: 'qwen-oauth',
    authLimit: 'Up to 1,000 requests/day',
    availableModels: ['coder-model'],
  })),
}));

vi.mock('../../src/agent/provider-quota.js', () => ({
  getQwenOAuthQuotaUsageLabel: vi.fn(() => 'today 12/1000 · 1m 1/60'),
}));

vi.mock('../../src/agent/codex-runtime-config.js', () => ({
  getCodexRuntimeConfig: getCodexRuntimeConfigMock,
}));

vi.mock('../../src/agent/claude-usage-quota.js', () => ({
  getClaudeUsageQuota: vi.fn(async () => null),
  peekClaudeUsageQuotaCached: peekClaudeUsageQuotaCachedMock,
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: getTransportRuntimeMock,
}));

describe('buildSessionList', () => {
  beforeEach(async () => {
    vi.resetModules();
    getTransportRuntimeMock.mockReset();
    getTransportRuntimeMock.mockReturnValue(undefined);
    peekClaudeUsageQuotaCachedMock.mockReset();
    peekClaudeUsageQuotaCachedMock.mockReturnValue(null);
    getCodexRuntimeConfigMock.mockReset();
    getCodexRuntimeConfigMock.mockResolvedValue({
      planLabel: 'Pro',
      quotaLabel: '5h 11% 2h03m 4/6 14:40 · 7d 50% 1d04h 4/8 15:48',
      quotaMeta: {
        primary: { usedPercent: 11, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      },
      availableModels: ['gpt-5.5', 'gpt-5.4-mini'],
    });
    const store = await import('../../src/store/session-store.js');
    for (const s of store.listSessions()) store.removeSession(s.name);
    const resend = await import('../../src/daemon/transport-resend-queue.js');
    resend.clearAllResend();
  });

  it('hydrates missing qwen display metadata from runtime config', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_qwen_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'sid-1',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      qwenAuthType: 'qwen-oauth',
      qwenAuthLimit: 'Up to 1,000 requests/day',
      qwenAvailableModels: ['coder-model'],
      modelDisplay: 'coder-model',
      planLabel: 'Free',
      quotaLabel: '1,000/day',
      quotaUsageLabel: 'today 12/1000 · 1m 1/60',
    });
  });

  it('hydrates codex family quota metadata from shared runtime config', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_codex_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'codex',
      runtimeType: 'process',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      planLabel: 'Pro',
      quotaLabel: expect.stringContaining('5h 11%'),
      quotaMeta: expect.objectContaining({
        primary: expect.objectContaining({ usedPercent: 11 }),
      }),
      codexAvailableModels: ['gpt-5.5', 'gpt-5.4-mini'],
    });
  });

  it('prunes expired persisted quotaMeta and quotaLabel across providers on session_list fallback', async () => {
    getCodexRuntimeConfigMock.mockResolvedValue({
      planLabel: 'Pro',
      availableModels: ['gpt-5.5'],
    });
    const expiredReset = Math.floor(Date.now() / 1000) - 86_400 * 42;
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_codex_stale',
      projectName: 'demo',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
      quotaLabel: '7d 100% 11/20 21:54',
      quotaMeta: { primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: expiredReset } },
    });
    store.upsertSession({
      name: 'deck_claude_stale',
      projectName: 'demo',
      role: 'w1',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
      quotaLabel: '7d 99% 10/1 00:00',
      quotaMeta: { secondary: { usedPercent: 99, windowDurationMins: 10_080, resetsAt: expiredReset } },
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    const codexItem = sessions.find((s) => s.name === 'deck_codex_stale');
    const claudeItem = sessions.find((s) => s.name === 'deck_claude_stale');
    expect(codexItem?.quotaLabel).toBeUndefined();
    expect(codexItem?.quotaMeta).toBeUndefined();
    expect(claudeItem?.quotaLabel).toBeUndefined();
    expect(claudeItem?.quotaMeta).toBeUndefined();
  });

  it('does not let an expired disk-restored Claude usage cache re-inject stale quota in session_list', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    peekClaudeUsageQuotaCachedMock.mockReturnValue({
      quotaLabel: '7d 99% 10/1 00:00',
      quotaMeta: {
        secondary: { usedPercent: 99, windowDurationMins: 10_080, resetsAt: nowSec - 120 },
      },
      fetchedAt: Date.now(),
    });
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_claude_cached_expired',
      projectName: 'demo',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
      quotaLabel: '7d 100% 10/1 00:00',
      quotaMeta: { secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: nowSec - 300 } },
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    const item = sessions.find((s) => s.name === 'deck_claude_cached_expired');
    expect(item?.quotaLabel).toBeUndefined();
    expect(item?.quotaMeta).toBeUndefined();
  });

  it('binds quotaPruned strictly to the selected snapshot across live overrides and repeated cold Codex reads', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const active5h = nowSec + 3 * 3600;
    const active7d = nowSec + 5 * 86_400;
    const expired5h = nowSec - 120;

    // Claude: persisted fallback has expired 5h + active 7d, but complete live snapshot overrides it -> quotaPruned MUST NOT leak.
    peekClaudeUsageQuotaCachedMock.mockReturnValue({
      quotaLabel: '5h 12% 3h00m · 7d 34% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: active5h },
        secondary: { usedPercent: 34, windowDurationMins: 10_080, resetsAt: active7d },
      },
      fetchedAt: Date.now(),
    });
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_claude_override_clean',
      projectName: 'demo',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
      quotaLabel: '5h 90% 0m · 7d 20% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: expired5h },
        secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: active7d },
      },
    });
    // Codex: persisted record has expired 5h + active 7d, no runtime -> BOTH cold reads must keep quotaPruned: true.
    store.upsertSession({
      name: 'deck_codex_pruned_twice',
      projectName: 'demo',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
      quotaLabel: '5h 80% 0m · 7d 28% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: expired5h },
        secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: active7d },
      },
    });
    getCodexRuntimeConfigMock.mockResolvedValue({});

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const first = await buildSessionList();
    expect(first.find((s) => s.name === 'deck_claude_override_clean')?.quotaPruned).toBeUndefined();
    expect(first.find((s) => s.name === 'deck_codex_pruned_twice')?.quotaPruned).toBe(true);
    expect(first.find((s) => s.name === 'deck_codex_pruned_twice')?.quotaMeta?.primary).toBeUndefined();
    expect(first.find((s) => s.name === 'deck_codex_pruned_twice')?.quotaMeta?.secondary?.usedPercent).toBe(28);

    // Second cold read after writeback MUST still report quotaPruned: true.
    const second = await buildSessionList();
    expect(second.find((s) => s.name === 'deck_codex_pruned_twice')?.quotaPruned).toBe(true);

    // Fresh complete Codex runtime overrides the pruned record and clears quotaPruned.
    getCodexRuntimeConfigMock.mockResolvedValue({
      quotaLabel: '5h 15% 3h00m · 7d 40% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: active5h },
        secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: active7d },
      },
    });
    const third = await buildSessionList();
    const codexFresh = third.find((s) => s.name === 'deck_codex_pruned_twice');
    expect(codexFresh?.quotaPruned).toBeUndefined();
    expect(codexFresh?.quotaMeta?.primary?.usedPercent).toBe(15);
    expect(codexFresh?.quotaMeta?.secondary?.usedPercent).toBe(40);
    expect(store.getSession('deck_codex_pruned_twice')?.quotaPruned).toBeUndefined();
  });

  it('projects persisted error reasons in session_list items', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_error_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'codex',
      runtimeType: 'process',
      state: 'error',
      error: 'Restart loop detected: more than 3 restarts within 5 minutes',
      restarts: 3,
      restartTimestamps: [1, 2, 3],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'deck_error_brain',
        state: 'error',
        error: 'Restart loop detected: more than 3 restarts within 5 minutes',
      }),
    ]));
  });

  it('preserves stored codex quota metadata when runtime quota probing is temporarily empty', async () => {
    getCodexRuntimeConfigMock.mockResolvedValue({
      availableModels: ['gpt-5.5'],
    });
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_codex_stable_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'codex',
      runtimeType: 'process',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectDir: '/tmp/demo',
      planLabel: 'Pro',
      quotaLabel: '5h 22% 1h10m 4/6 14:40 · 7d 44% 1d04h 4/8 15:48',
      quotaMeta: {
        primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      },
      codexAvailableModels: ['gpt-5.4'],
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      planLabel: 'Pro',
      quotaLabel: '5h 22% 1h10m 4/6 14:40 · 7d 44% 1d04h 4/8 15:48',
      quotaMeta: expect.objectContaining({
        primary: expect.objectContaining({ usedPercent: 22 }),
      }),
      codexAvailableModels: ['gpt-5.5'],
    });
    expect(store.getSession('deck_codex_stable_brain')?.quotaLabel).toBe('5h 22% 1h10m 4/6 14:40 · 7d 44% 1d04h 4/8 15:48');
  });

  it('derives a permission-waiting transport as running but queue entries from SQLite authority', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_qwen_busy_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'sid-busy',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    getTransportRuntimeMock.mockReturnValue({
      getStatus: () => 'permission',
      pendingMessages: ['queued second'],
      pendingEntries: [{ clientMessageId: 'msg-2', text: 'queued second' }],
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'deck_qwen_busy_brain',
        state: 'running',
        pendingMessageEntries: [],
        pendingMessageVersion: 0,
      }),
    ]));
    const item = sessions.find((session) => session.name === 'deck_qwen_busy_brain') as Record<string, unknown>;
    expect(item.transportPendingMessages).toBeUndefined();
    expect(item.transportPendingMessageEntries).toBeUndefined();
  });

  it('nudges an idle transport runtime to drain pending messages before returning the list', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_qwen_idle_pending_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'sid-idle-pending',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    let status = 'idle';
    let pendingMessages = ['queued after idle'];
    let pendingEntries = [{ clientMessageId: 'msg-idle-pending', text: 'queued after idle' }];
    const drainPendingIfIdle = vi.fn(() => {
      status = 'thinking';
      pendingMessages = [];
      pendingEntries = [];
      return true;
    });
    getTransportRuntimeMock.mockReturnValue({
      getStatus: () => status,
      drainPendingIfIdle,
      get pendingMessages() { return pendingMessages; },
      get pendingEntries() { return pendingEntries; },
      pendingVersion: 2,
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();

    expect(drainPendingIfIdle).toHaveBeenCalledWith('session-list');
    expect(sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'deck_qwen_idle_pending_brain',
        state: 'running',
        pendingMessageEntries: [],
        pendingMessageVersion: 0,
      }),
    ]));
    const item = sessions.find((session) => session.name === 'deck_qwen_idle_pending_brain') as Record<string, unknown>;
    expect(item.transportPendingMessages).toBeUndefined();
    expect(item.transportPendingMessageEntries).toBeUndefined();
  });

  it('surfaces resend queue entries when a transport runtime is missing', async () => {
    const store = await import('../../src/store/session-store.js');
    const { enqueueResend, recipientFromSessionRecord } = await import('../../src/daemon/transport-resend-queue.js');
    store.upsertSession({
      name: 'deck_codex_missing_runtime_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'sid-missing-runtime',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    enqueueResend('deck_codex_missing_runtime_brain', {
      recipient: recipientFromSessionRecord(store.getSession('deck_codex_missing_runtime_brain')),
      commandId: 'cmd-offline',
      text: 'queued while offline',
      queuedAt: Date.now(),
    });
    getTransportRuntimeMock.mockReturnValue(undefined);

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();

    expect(sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'deck_codex_missing_runtime_brain',
        state: 'queued',
        pendingMessageEntries: [
          expect.objectContaining({
            clientMessageId: expect.any(String),
            commandId: 'cmd-offline',
            text: 'queued while offline',
          }),
        ],
        pendingMessageVersion: expect.any(Number),
      }),
    ]));
    const item = sessions.find((session) => session.name === 'deck_codex_missing_runtime_brain') as Record<string, unknown>;
    expect(item.transportPendingMessages).toBeUndefined();
    expect(item.transportPendingMessageEntries).toBeUndefined();
    expect(item.queueSnapshot).toEqual(expect.objectContaining({
      type: 'transport.queue.snapshot',
      source: 'session_list',
      pendingMessageVersion: expect.any(Number),
    }));
  });

  it('does not surface expired resend queue entries as pending work', async () => {
    const store = await import('../../src/store/session-store.js');
    const { enqueueResend, recipientFromSessionRecord, RESEND_EXPIRY_MS } = await import('../../src/daemon/transport-resend-queue.js');
    store.upsertSession({
      name: 'deck_codex_expired_resend_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'sid-expired-resend',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    enqueueResend('deck_codex_expired_resend_brain', {
      recipient: recipientFromSessionRecord(store.getSession('deck_codex_expired_resend_brain')),
      commandId: 'cmd-expired',
      text: 'expired queued while offline',
      queuedAt: Date.now() - RESEND_EXPIRY_MS - 1,
    });
    getTransportRuntimeMock.mockReturnValue(undefined);

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();

    expect(sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'deck_codex_expired_resend_brain',
        state: 'running',
        pendingMessageEntries: [],
        failedMessageEntries: [
          expect.objectContaining({
            commandId: 'cmd-expired',
            text: 'expired queued while offline',
            failureReason: 'expired',
          }),
        ],
        pendingMessageVersion: expect.any(Number),
      }),
    ]));
    const item = sessions.find((session) => session.name === 'deck_codex_expired_resend_brain') as Record<string, unknown>;
    expect(item.transportPendingMessages).toBeUndefined();
    expect(item.transportPendingMessageEntries).toBeUndefined();
  });

  it('preset-backed qwen sessions surface preset model + BYO tier, dropping OAuth labels', async () => {
    const store = await import('../../src/store/session-store.js');
    // Persisted record looks like an OAuth qwen session (e.g. created before
    // the preset was added, or inherited from a stale restart) but now has a
    // ccPreset set. The list surface should treat the preset as authoritative.
    store.upsertSession({
      name: 'deck_qwen_preset_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'sid-preset',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ccPreset: 'minimax',
      qwenModel: 'coder-model',
      qwenAuthType: 'qwen-oauth',
      qwenAuthLimit: 'No longer available',
      qwenAvailableModels: ['coder-model'],
      modelDisplay: 'coder-model',
    });

    // Stub dynamic `./cc-presets.js` import — returns a preset pinned to
    // MiniMax-M2.7 via ANTHROPIC_MODEL.
    vi.doMock('../../src/daemon/cc-presets.js', () => ({
      getPreset: vi.fn(async (name: string) => name === 'minimax'
        ? { name: 'minimax', env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' } }
        : undefined),
      getPresetEffectiveModel: vi.fn((preset: { env?: Record<string, string> }) => preset.env?.ANTHROPIC_MODEL),
      getPresetAvailableModelIds: vi.fn((preset: { env?: Record<string, string> }) => preset.env?.ANTHROPIC_MODEL ? [preset.env.ANTHROPIC_MODEL] : []),
    }));

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      ccPreset: 'minimax',
      qwenAuthType: 'api-key',
      qwenAvailableModels: ['MiniMax-M2.7'],
      qwenModel: 'MiniMax-M2.7',
      modelDisplay: 'MiniMax-M2.7',
      planLabel: 'BYO',
    });
    expect(sessions[0].qwenAuthLimit).toBeUndefined();
    expect(sessions[0].quotaLabel).toBeUndefined();
    expect(sessions[0].quotaUsageLabel).toBeUndefined();
  });

  it('preset-backed qwen sessions keep discovered model lists and active selected model', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_qwen_multi_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'sid-preset-multi',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ccPreset: 'minimax',
      qwenModel: 'MiniMax-Text-01',
      qwenAvailableModels: ['coder-model'],
    });

    vi.doMock('../../src/daemon/cc-presets.js', () => ({
      getPreset: vi.fn(async () => ({
        name: 'minimax',
        env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
        defaultModel: 'MiniMax-M2.7',
        availableModels: [
          { id: 'MiniMax-M2.7', name: 'MiniMax M2.7' },
          { id: 'MiniMax-Text-01' },
        ],
      })),
      getPresetEffectiveModel: vi.fn((preset: { defaultModel?: string; env?: Record<string, string> }) => preset.defaultModel ?? preset.env?.ANTHROPIC_MODEL),
      getPresetAvailableModelIds: vi.fn((preset: { availableModels?: Array<{ id: string }> }) => preset.availableModels?.map((item) => item.id) ?? []),
    }));

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions[0]).toMatchObject({
      qwenAuthType: 'api-key',
      qwenAvailableModels: ['MiniMax-M2.7', 'MiniMax-Text-01'],
      qwenModel: 'MiniMax-Text-01',
      modelDisplay: 'MiniMax-Text-01',
      planLabel: 'BYO',
    });
  });

  it('preserves the session transportConfig snapshot in the list surface', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_qwen_brain',
      projectName: 'demo',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'sid-transport',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      transportConfig: {
        supervision: {
          mode: 'supervised_audit',
          backend: 'qwen',
          model: 'qwen3-coder-plus',
          timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
          auditMode: 'audit>plan',
          maxAuditLoops: 2,
          taskRunPromptVersion: 'task_run_status_v1',
        },
      },
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    const sessions = await buildSessionList();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      transportConfig: expect.objectContaining({
        supervision: expect.objectContaining({
          mode: 'supervised_audit',
          auditMode: 'audit>plan',
        }),
      }),
    });
  });

  it('replays the daemon-owned heartbeat deadline in a fresh session_list snapshot', async () => {
    const store = await import('../../src/store/session-store.js');
    store.upsertSession({
      name: 'deck_heartbeat_brain',
      projectName: 'heartbeat',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const projection = await import('../../src/daemon/supervision-heartbeat-projection.js');
    projection.setSupervisionHeartbeatProjection('deck_heartbeat_brain', {
      state: 'armed',
      kind: 'waiting',
      nextHeartbeatAt: 20_000,
      updatedAt: 10_000,
    });

    const { buildSessionList } = await import('../../src/daemon/session-list.js');
    expect(await buildSessionList()).toEqual([
      expect.objectContaining({
        name: 'deck_heartbeat_brain',
        supervisionHeartbeat: {
          state: 'armed',
          kind: 'waiting',
          nextHeartbeatAt: 20_000,
          updatedAt: expect.any(Number),
        },
      }),
    ]);
  });
});
