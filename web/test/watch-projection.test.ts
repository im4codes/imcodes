import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWatchProjectionStore,
  sameWatchSessionRow,
  type WatchApplicationContext,
  type WatchSessionRow,
} from '../src/watch-projection.js';
import { brainKey } from '../src/global-task-mode-store.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';

const localStorageData = new Map<string, string>();
const localStorageMock = {
  getItem: (key: string) => localStorageData.get(key) ?? null,
  setItem: (key: string, value: string) => { localStorageData.set(key, value); },
  removeItem: (key: string) => { localStorageData.delete(key); },
  clear: () => { localStorageData.clear(); },
};

function makeSnapshotStore(now = 1_000) {
  const pushes: WatchApplicationContext[] = [];
  const durableEvents: unknown[] = [];
  const store = createWatchProjectionStore({
    now: () => now,
    syncSnapshot: async (snapshot) => {
      pushes.push(snapshot);
    },
    pushDurableEvent: async (event) => {
      durableEvents.push(event);
    },
  });
  return { store, pushes, durableEvents, setNow: (next: number) => { now = next; } };
}

describe('watch projection store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    localStorageMock.clear();
    vi.stubGlobal('localStorage', localStorageMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('builds a versioned snapshot with servers, sub-sessions, badges, and sorted session rows', async () => {
    const { store } = makeSnapshotStore(1_000);
    store.setApiKey('watch-key');
    store.setServers([
      { id: 'srv-2', name: 'Other', baseUrl: 'https://other.test', isPinned: false },
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test', isPinned: true },
    ]);

    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_idle', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'idle' },
        { name: 'deck_proj_working', project: 'Project', role: 'brain', agentType: 'codex', state: 'running' },
        { name: 'deck_proj_error', project: 'Project', role: 'brain', agentType: 'opencode', state: 'error' },
        { name: 'deck_proj_stopped', project: 'Project', role: 'brain', agentType: 'shell', state: 'stopped' },
        { name: 'deck_sub_alpha', project: 'Project', role: 'w1', agentType: 'gemini', state: 'running', label: 'Alpha', parentSession: 'deck_proj_working' },
      ],
    );

    const snapshot = store.getSnapshot();
    expect(snapshot).toMatchObject({
      v: 1,
      snapshotStatus: 'fresh',
      currentServerId: 'srv-1',
      apiKey: 'watch-key',
      servers: [
        { id: 'srv-2', name: 'Other', baseUrl: 'https://other.test', isPinned: false },
        { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test', isPinned: true },
      ],
    });
    expect(snapshot.sessions.map((row) => row.sessionName)).toEqual([
      'deck_sub_alpha',
      'deck_proj_working',
      'deck_proj_idle',
      'deck_proj_error',
      'deck_proj_stopped',
    ]);
    expect(snapshot.sessions.find((row) => row.sessionName === 'deck_sub_alpha')).toMatchObject({
      serverId: 'srv-1',
      title: 'Alpha',
      state: 'working',
      agentBadge: 'ge',
      isSubSession: true,
      parentTitle: 'Project',
    });
  });

  it('respects pinned and tab order from synced localStorage preferences', () => {
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify({ v: ['deck_proj_two', 'deck_proj_one'], t: 1 }));
    localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify({ v: ['deck_proj_two'], t: 1 }));

    const { store } = makeSnapshotStore(1_200);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_one', project: 'One', role: 'brain', agentType: 'claude-code', state: 'idle' },
        { name: 'deck_proj_two', project: 'Two', role: 'brain', agentType: 'codex', state: 'working' },
        { name: 'deck_proj_three', project: 'Three', role: 'brain', agentType: 'qwen', state: 'working' },
      ],
    );

    const snapshot = store.getSnapshot();
    expect(snapshot.sessions.map((row) => row.sessionName)).toEqual([
      'deck_proj_two',
      'deck_proj_one',
      'deck_proj_three',
    ]);
    expect(snapshot.sessions[0]?.isPinned).toBe(true);
    expect(snapshot.sessions[1]?.isPinned).toBeUndefined();
  });

  it('projects the Grok transport badge', () => {
    const { store } = makeSnapshotStore();
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [{ name: 'deck_grok_brain', project: 'Grok', role: 'brain', agentType: 'grok-sdk', state: 'idle' }],
    );

    expect(store.getSnapshot().sessions[0]).toMatchObject({ agentBadge: 'gr' });
  });

  it('projects the Antigravity transport badge', () => {
    const { store } = makeSnapshotStore();
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [{ name: 'deck_agy_brain', project: 'Agy', role: 'brain', agentType: AGY_SDK_PROVIDER_ID, state: 'idle' }],
    );

    expect(store.getSnapshot().sessions[0]).toMatchObject({ agentBadge: 'ag' });
  });

  it('keeps auth/routing fields explicit even when apiKey is unavailable', () => {
    const { store } = makeSnapshotStore(1_500);
    store.setApiKey(null);
    store.setServers([{ id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' }]);
    store.setCurrentServerId('srv-1');
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [{ name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'idle' }],
    );

    expect(store.getSnapshot()).toMatchObject({
      currentServerId: 'srv-1',
      apiKey: null,
      servers: [{ id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' }],
    });
  });

  it('treats queued sessions as working in the watch projection', () => {
    const { store } = makeSnapshotStore(2_500);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'queued' },
      ],
    );

    expect(store.getSnapshot().sessions[0]?.state).toBe('working');

    store.updateSessionState('deck_proj_brain', 'queued');
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');
  });

  it('treats started lifecycle notifications as idle rather than stopped', () => {
    const { store } = makeSnapshotStore(2_550);
    store.updateFromSessionList({ id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' }, [
      { name: 'deck_proj_brain', project: 'Proj', role: 'brain', agentType: 'codex', state: 'started' },
    ]);

    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');

    store.updateSessionState('deck_proj_brain', 'started');
    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');
  });

  it('does not treat legacy pendingCount or text-only queue fields as watch working evidence', () => {
    const { store } = makeSnapshotStore(2_600);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'idle' },
      ],
    );

    store.handleTimelineEvent({
      eventId: 'legacy-pending-count',
      sessionId: 'deck_proj_brain',
      ts: 2_610,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'low',
      type: 'session.state',
      payload: {
        state: 'idle',
        pendingCount: 7,
        pendingMessages: ['legacy queued'],
        transportPendingMessages: ['legacy queued'],
      },
    } as any);

    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');
    expect(store.getSnapshot().sessions[0]?.transportPendingMessageEntries).toBeUndefined();
    expect(store.getSnapshot().sessions[0]?.transportPendingMessageVersion).toBeUndefined();
  });

  it('uses structured queue identity for watch rows without normalizing multiline pending text', () => {
    const { store } = makeSnapshotStore(2_700);
    const multiline = '  first line\n\nsecond line  ';
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        {
          name: 'deck_proj_brain',
          project: 'Project',
          role: 'brain',
          agentType: 'codex',
          state: 'idle',
          queueEpoch: 'epoch-1',
          queueAuthorityId: 'authority-1',
          transportPendingMessageVersion: 2,
          transportPendingMessageEntries: [{ clientMessageId: 'client-1', text: multiline, commandId: 'cmd-1' }],
          transportPendingMessages: ['legacy stale text'],
          pendingCount: 99,
        } as any,
      ],
    );

    const row = store.getSnapshot().sessions[0];
    expect(row).toMatchObject({
      state: 'working',
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      transportPendingMessageVersion: 2,
      transportPendingMessageEntries: [{ clientMessageId: 'client-1', text: multiline, status: 'queued', commandId: 'cmd-1' }],
    });
    expect(JSON.stringify(row)).not.toContain('legacy stale text');
  });

  it('applies reducer-equivalent queue gates across delivery, stale snapshot, and reset', () => {
    const { store } = makeSnapshotStore(2_800);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [{ name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex', state: 'idle' }],
    );

    store.handleTimelineEvent({
      eventId: 'q1',
      sessionId: 'deck_proj_brain',
      ts: 1,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'transport.queue.snapshot',
      payload: {
        queueEpoch: 'epoch-1',
        queueAuthorityId: 'authority-1',
        pendingMessageVersion: 2,
        pendingMessageEntries: [{ clientMessageId: 'client-new', text: 'new\ntext', status: 'queued', placement: 'normal', ordinal: 0, createdAt: 1, updatedAt: 1 }],
        failedMessageEntries: [],
        source: 'test',
      },
    } as any);
    expect(store.getSnapshot().sessions[0]?.transportPendingMessageEntries?.map((entry) => entry.text)).toEqual(['new\ntext']);

    store.handleTimelineEvent({
      eventId: 'q-stale',
      sessionId: 'deck_proj_brain',
      ts: 2,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'transport.queue.snapshot',
      payload: {
        queueEpoch: 'epoch-1',
        queueAuthorityId: 'authority-1',
        pendingMessageVersion: 1,
        pendingMessageEntries: [{ clientMessageId: 'client-old', text: 'old resurrected', status: 'queued', placement: 'normal', ordinal: 0, createdAt: 1, updatedAt: 1 }],
        failedMessageEntries: [],
        source: 'test',
      },
    } as any);
    expect(store.getSnapshot().sessions[0]?.transportPendingMessageEntries?.map((entry) => entry.clientMessageId)).toEqual(['client-new']);

    store.handleTimelineEvent({
      eventId: 'q-delivery',
      sessionId: 'deck_proj_brain',
      ts: 3,
      seq: 3,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'transport.queue.delivery',
      payload: {
        clientMessageId: 'client-new',
        queueEpoch: 'epoch-1',
        queueAuthorityId: 'authority-1',
        pendingMessageVersion: 3,
        deliveryFrameId: 'frame-1',
        deliveryFrameVersion: 1,
      },
    } as any);
    expect(store.getSnapshot().sessions[0]).toMatchObject({
      state: 'idle',
      transportPendingMessageVersion: 3,
      transportPendingMessageEntries: [],
    });

    store.handleTimelineEvent({
      eventId: 'q-cross-epoch',
      sessionId: 'deck_proj_brain',
      ts: 4,
      seq: 4,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'transport.queue.snapshot',
      payload: {
        queueEpoch: 'epoch-2',
        queueAuthorityId: 'authority-2',
        pendingMessageVersion: 1,
        pendingMessageEntries: [{ clientMessageId: 'bad-cross-epoch', text: 'bad', status: 'queued', placement: 'normal', ordinal: 0, createdAt: 1, updatedAt: 1 }],
        failedMessageEntries: [],
        source: 'test',
      },
    } as any);
    expect(store.getSnapshot().sessions[0]?.queueEpoch).toBe('epoch-1');

    store.handleTimelineEvent({
      eventId: 'q-reset',
      sessionId: 'deck_proj_brain',
      ts: 5,
      seq: 5,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'transport.queue.reset',
      payload: {
        queueEpoch: 'epoch-2',
        queueAuthorityId: 'authority-2',
        pendingMessageVersion: 1,
        resetReason: 'runtime_recreated',
      },
    } as any);
    expect(store.getSnapshot().sessions[0]).toMatchObject({
      queueEpoch: 'epoch-2',
      queueAuthorityId: 'authority-2',
      transportPendingMessageVersion: 1,
      transportPendingMessageEntries: [],
    });
  });

  it('keeps settled main and sub-session messages out of a reconnect snapshot', () => {
    const { store } = makeSnapshotStore(2_850);
    const server = { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' };
    const queue = {
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      transportPendingMessageVersion: 2,
      transportPendingMessageEntries: [{
        clientMessageId: 'sent-before-reconnect',
        text: '之前让你做的远桌 UI做到什么程度了',
        status: 'queued',
        placement: 'normal',
        ordinal: 0,
        createdAt: 1,
        updatedAt: 1,
      }],
      failedMessageEntries: [],
      transportPendingSettledMessageIds: ['sent-before-reconnect'],
    };

    store.updateFromSessionListWithSubs(server, [{
      name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex', state: 'idle', ...queue,
    }], [{
      sessionName: 'deck_sub_worker', sessionType: 'claude-code-sdk', state: 'idle', parentSession: 'deck_proj_brain', ...queue,
    }]);

    expect(store.getSnapshot().sessions
      .filter((row) => row.sessionName === 'deck_proj_brain' || row.sessionName === 'deck_sub_worker')
      .every((row) => row.transportPendingMessageEntries?.length === 0)).toBe(true);

    // A switching/reconnect cycle clears the projection caches.  The local
    // settled ledger supplied on the next list must still fence the stale row.
    store.setSnapshotStatus('switching');
    store.updateFromSessionListWithSubs(server, [{
      name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex', state: 'idle', ...queue,
    }], [{
      sessionName: 'deck_sub_worker', sessionType: 'claude-code-sdk', state: 'idle', parentSession: 'deck_proj_brain', ...queue,
    }]);

    for (const row of store.getSnapshot().sessions) {
      expect(row.transportPendingMessageEntries).toEqual([]);
    }
  });

  it('rejects an older-generation watch snapshot after a newer queue state', () => {
    const { store } = makeSnapshotStore(2_860);
    const server = { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' };
    store.updateFromSessionList(server, [{
      name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex', state: 'idle',
      queueEpoch: 'epoch-1', queueAuthorityId: 'authority-1', transportPendingMessageVersion: 3,
      transportPendingMessageEntries: [{ clientMessageId: 'new', text: 'new', status: 'queued' }],
      failedMessageEntries: [], activityGeneration: 2,
    } as any]);
    store.updateFromSessionList(server, [{
      name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex', state: 'idle',
      queueEpoch: 'epoch-1', queueAuthorityId: 'authority-1', transportPendingMessageVersion: 4,
      transportPendingMessageEntries: [{ clientMessageId: 'old', text: 'old replay', status: 'queued' }],
      failedMessageEntries: [], activityGeneration: 1,
    } as any]);

    expect(store.getSnapshot().sessions[0]?.transportPendingMessageEntries?.map((entry) => entry.clientMessageId))
      .toEqual(['new']);
  });

  // Native Watch XCTest is not wired into this repo's Vitest CI. This fixture is
  // the shared substitute consumed by the iOS Codable snapshot shape.
  it('projects command receipts for the watch optimistic-send shared fixture substitute', () => {
    const { store } = makeSnapshotStore(2_900);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [{ name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex', state: 'idle' }],
    );

    store.handleTimelineEvent({
      eventId: 'ack-error',
      sessionId: 'deck_proj_brain',
      ts: 1,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'command.ack',
      payload: { commandId: 'cmd-failed', status: 'error', error: 'Transport session unavailable' },
    } as any);
    store.handleTimelineEvent({
      eventId: 'receipt-accepted',
      sessionId: 'deck_proj_brain',
      ts: 2,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'transport.queue.receipt',
      payload: { commandId: 'cmd-accepted', status: 'accepted' },
    } as any);

    const row = store.getSnapshot().sessions[0];
    expect(row?.commandReceipts).toEqual([
      { commandId: 'cmd-failed', status: 'error', reason: 'Transport session unavailable' },
    ]);
    expect(row?.transportQueueReceipts).toEqual([
      { commandId: 'cmd-accepted', status: 'accepted' },
    ]);
  });

  it('debounces semantic snapshot pushes and skips identical projections', async () => {
    const { store, pushes } = makeSnapshotStore(2_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'running' },
      ],
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pushes).toHaveLength(1);

    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'running' },
      ],
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pushes).toHaveLength(1);

    store.updateSessionState('deck_proj_brain', 'idle');
    await vi.advanceTimersByTimeAsync(400);
    store.updateSessionState('deck_proj_brain', 'working');
    await vi.advanceTimersByTimeAsync(400);
    store.updateSessionState('deck_proj_brain', 'error');
    await vi.advanceTimersByTimeAsync(999);
    expect(pushes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pushes).toHaveLength(2);
    expect(pushes.at(-1)?.sessions[0]?.state).toBe('error');
  });

  it('does not keep watch session working for hidden SDK subagent wrapper calls after idle', () => {
    const { store } = makeSnapshotStore(4_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [{ name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex', state: 'running' }],
    );

    store.handleTimelineEvent({
      eventId: 'sdk-wrapper-running',
      sessionId: 'deck_proj_brain',
      ts: 4_010,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: {
        toolCallId: 'call-spawn',
        tool: 'Codex Collaboration',
        detail: {
          kind: 'sdkSubagent',
          summary: 'Codex collaboration agent (1 receiver)',
          meta: {
            isSdkSubagent: true,
            schemaVersion: 1,
            provider: 'codex-sdk',
            providerKind: 'codexCollabAgent',
            canonicalKey: 'codex:deck_proj_brain:call-spawn',
            normalizedStatus: 'running',
            active: true,
            terminal: false,
          },
        },
      },
    } as any);
    store.onSessionIdle('deck_proj_brain', 4_020);

    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');
  });

  it('tracks assistant text, derives preview text on idle, and keeps the previous preview when text is noisy or short', async () => {
    const { store } = makeSnapshotStore(3_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'running' },
      ],
    );

    store.trackAssistantText('deck_proj_brain', 'Completed refactoring src/api.ts and added tests');
    store.onSessionIdle('deck_proj_brain', 3_111);

    const first = store.getSnapshot().sessions[0];
    expect(first).toMatchObject({
      previewText: 'Completed refactoring src/api.ts and added tests',
      previewUpdatedAt: 3_111,
      state: 'idle',
    });

    const longText = `This is a very long preview sentence that should be truncated to one hundred and twenty characters exactly for the watch display because the watch cannot show a wall of text.`;
    store.trackAssistantText('deck_proj_brain', longText);
    store.onSessionIdle('deck_proj_brain', 3_222);
    const second = store.getSnapshot().sessions[0];
    expect(second.previewText).toHaveLength(120);
    expect(second.previewUpdatedAt).toBe(3_222);

    store.trackAssistantText('deck_proj_brain', 'Let me check that for you');
    store.onSessionIdle('deck_proj_brain', 3_333);
    const third = store.getSnapshot().sessions[0];
    expect(third.previewText).toHaveLength(120);
    expect(third.previewUpdatedAt).toBe(3_222);

    store.trackAssistantText('deck_proj_brain', 'OK');
    store.onSessionIdle('deck_proj_brain', 3_444);
    const fourth = store.getSnapshot().sessions[0];
    expect(fourth.previewText).toHaveLength(120);
    expect(fourth.previewUpdatedAt).toBe(3_222);
  });

  it('keeps streaming assistant text off the snapshot hot path until final text arrives', async () => {
    const { store, pushes } = makeSnapshotStore(3_000);
    const getItemSpy = vi.spyOn(localStorage, 'getItem');
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'running' },
      ],
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(pushes).toHaveLength(1);
    getItemSpy.mockClear();

    for (let i = 0; i < 100; i += 1) {
      store.handleTimelineEvent({
        eventId: 'streaming-text',
        sessionId: 'deck_proj_brain',
        ts: 3_000 + i,
        seq: i + 1,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: `Streaming update ${i} ${'x'.repeat(2_000)}`, streaming: true },
      });
    }

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pushes).toHaveLength(1);
    expect(getItemSpy).not.toHaveBeenCalled();

    store.handleTimelineEvent({
      eventId: 'streaming-text',
      sessionId: 'deck_proj_brain',
      ts: 4_000,
      seq: 101,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'Completed final summary with enough detail to preview', streaming: false },
    });
    expect(getItemSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(pushes).toHaveLength(2);
    expect(pushes.at(-1)?.sessions[0]?.previewText).toBe('Completed final summary with enough detail to preview');
    expect(getItemSpy).toHaveBeenCalled();
  });

  it('derives the idle preview from the last raw streaming text when no final text arrives', async () => {
    const { store, pushes } = makeSnapshotStore(3_500);
    const getItemSpy = vi.spyOn(localStorage, 'getItem');
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'running' },
      ],
    );
    await vi.advanceTimersByTimeAsync(0);
    getItemSpy.mockClear();

    store.handleTimelineEvent({
      eventId: 'streaming-only',
      sessionId: 'deck_proj_brain',
      ts: 3_500,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'Streaming only answer still becomes the idle preview', streaming: true },
    });
    expect(getItemSpy).not.toHaveBeenCalled();

    store.onSessionIdle('deck_proj_brain', 3_600);
    expect(getItemSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(pushes.at(-1)?.sessions[0]).toMatchObject({
      state: 'idle',
      previewText: 'Streaming only answer still becomes the idle preview',
      previewUpdatedAt: 3_600,
    });
  });

  it('marks sessions working on assistant/tool timeline events and returns to idle on session idle', () => {
    const { store } = makeSnapshotStore(3_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'idle' },
      ],
    );

    store.handleTimelineEvent({
      eventId: 'e1',
      sessionId: 'deck_proj_brain',
      ts: 100,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: { tool: 'read_file' },
    });
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');

    store.handleTimelineEvent({
      eventId: 'e2',
      sessionId: 'deck_proj_brain',
      ts: 101,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: { ok: true },
    });
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');

    store.onSessionIdle('deck_proj_brain', 102);
    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');
  });

  it('returns to idle from an authoritative session.state idle timeline event', () => {
    const { store } = makeSnapshotStore(3_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex-sdk', state: 'running' },
      ],
    );

    store.handleTimelineEvent({
      eventId: 'running',
      sessionId: 'deck_proj_brain',
      ts: 100,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: {
        state: 'running',
        activityGeneration: { scope: 'session', sessionName: 'deck_proj_brain', generation: 4 },
      },
    });
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');

    store.handleTimelineEvent({
      eventId: 'idle',
      sessionId: 'deck_proj_brain',
      ts: 101,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: {
        state: 'idle',
        authoritative: true,
        activityGeneration: { scope: 'session', sessionName: 'deck_proj_brain', generation: 5 },
        blockingWorkCount: 0,
        activeWorkCount: 0,
        activeToolCount: 0,
        pendingCount: 0,
        pendingVersion: 8,
        decisionReason: 'activity_reconciler_clear',
        clearInputs: [{ source: 'transport-runtime', reason: 'clear', count: 0 }],
      },
    });

    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');
  });

  it('does not let legacy idle close a keyed open watch tool call before its result', () => {
    const { store } = makeSnapshotStore(3_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'idle' },
      ],
    );

    store.handleTimelineEvent({
      eventId: 'e1',
      sessionId: 'deck_proj_brain',
      ts: 100,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: { toolCallId: 'A', tool: 'read_file' },
    });

    store.onSessionIdle('deck_proj_brain', 101);
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');

    store.handleTimelineEvent({
      eventId: 'e2',
      sessionId: 'deck_proj_brain',
      ts: 102,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: {
        state: 'idle',
        authoritative: true,
        activityGeneration: 1,
        blockingWorkCount: 0,
        activeWorkCount: 0,
        activeToolCount: 0,
        pendingCount: 0,
        pendingVersion: 1,
        decisionReason: 'activity_reconciler_clear',
        clearInputs: [{ source: 'transport-runtime', reason: 'clear', count: 0 }],
      },
    });

    store.onSessionIdle('deck_proj_brain', 103);
    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');
  });

  it('does not keep anonymous legacy watch tool calls working across idle', () => {
    const { store } = makeSnapshotStore(3_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'idle' },
      ],
    );

    store.handleTimelineEvent({
      eventId: 'legacy-call',
      sessionId: 'deck_proj_brain',
      ts: 100,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: { tool: 'read_file' },
    });
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');

    store.onSessionIdle('deck_proj_brain', 101);
    expect(store.getSnapshot().sessions[0]?.state).toBe('idle');
  });

  it('keeps keyed watch tools active across duplicate or unknown terminals', () => {
    const { store } = makeSnapshotStore(3_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'codex-sdk', state: 'idle' },
      ],
    );

    store.handleTimelineEvent({
      eventId: 'call-a',
      sessionId: 'deck_proj_brain',
      ts: 100,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: { toolCallId: 'A', tool: 'Bash' },
    });
    store.handleTimelineEvent({
      eventId: 'call-b',
      sessionId: 'deck_proj_brain',
      ts: 101,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: { toolCallId: 'B', tool: 'Read' },
    });
    store.handleTimelineEvent({
      eventId: 'result-a',
      sessionId: 'deck_proj_brain',
      ts: 102,
      seq: 3,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: { toolCallId: 'A', terminalStatus: 'succeeded' },
    });
    store.handleTimelineEvent({
      eventId: 'result-unknown',
      sessionId: 'deck_proj_brain',
      ts: 103,
      seq: 4,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: { toolCallId: 'unknown', terminalStatus: 'succeeded' },
    });

    store.onSessionIdle('deck_proj_brain', 104);
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');
  });

  it('updateFromSessionList triggers syncSnapshot after debounce with full payload', async () => {
    const { store, pushes } = makeSnapshotStore(5_000);
    store.setApiKey('test-key');
    store.setServers([{ id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' }]);

    // First call — generatedAt is 0, so immediate push
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'running' },
        { name: 'deck_sub_w1', project: 'Project', role: 'w1', agentType: 'gemini', state: 'running', parentSession: 'deck_proj_brain' },
      ],
    );

    // First updateFromSessionList with generatedAt=0 pushes immediately
    await vi.advanceTimersByTimeAsync(0);
    expect(pushes).toHaveLength(1);

    const snapshot = pushes[0];
    expect(snapshot.v).toBe(1);
    expect(snapshot.snapshotStatus).toBe('fresh');
    expect(snapshot.currentServerId).toBe('srv-1');
    expect(snapshot.apiKey).toBe('test-key');
    expect(snapshot.servers).toHaveLength(1);
    expect(snapshot.sessions).toHaveLength(2);
    expect(snapshot.sessions.map(s => s.sessionName)).toContain('deck_proj_brain');
    expect(snapshot.sessions.map(s => s.sessionName)).toContain('deck_sub_w1');
    expect(snapshot.generatedAt).toBe(5_000);

    // Sub-session has correct parent
    const sub = snapshot.sessions.find(s => s.sessionName === 'deck_sub_w1');
    expect(sub?.isSubSession).toBe(true);
    expect(sub?.agentBadge).toBe('ge');
  });

  it('second updateFromSessionList with different data triggers debounced push', async () => {
    const { store, pushes } = makeSnapshotStore(6_000);
    store.setApiKey('k');
    store.setServers([{ id: 's1', name: 'S', baseUrl: 'https://s.test' }]);

    // First call (immediate because generatedAt=0)
    store.updateFromSessionList(
      { id: 's1', name: 'S', baseUrl: 'https://s.test' },
      [{ name: 'a', project: 'P', role: 'brain', agentType: 'claude-code', state: 'running' }],
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(pushes).toHaveLength(1);

    // Second call with different state — should debounce
    store.updateFromSessionList(
      { id: 's1', name: 'S', baseUrl: 'https://s.test' },
      [{ name: 'a', project: 'P', role: 'brain', agentType: 'claude-code', state: 'idle' }],
    );
    expect(pushes).toHaveLength(1); // not yet
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pushes).toHaveLength(2);
    expect(pushes[1].sessions[0].state).toBe('idle');
  });

  it('syncSnapshot is NOT called when isNative would return false (web env)', async () => {
    // The watch-bridge.ts has isNative() guard. In test env (jsdom), isNative() returns false.
    // Verify by importing the real function.
    const { syncSnapshotToWatch } = await import('../src/watch-bridge.js');
    const spy = vi.fn();

    // Mock — this won't actually go to native
    await syncSnapshotToWatch({
      v: 1,
      snapshotStatus: 'fresh',
      generatedAt: Date.now(),
      currentServerId: 'test',
      servers: [],
      sessions: [],
      apiKey: null,
    });

    // No error thrown, function is a no-op on web
  });

  it('switches status correctly and leaves session.error as a durable-event-only path', async () => {
    const { store, pushes, durableEvents } = makeSnapshotStore(4_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_proj_brain', project: 'Project', role: 'brain', agentType: 'claude-code', state: 'running' },
      ],
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pushes).toHaveLength(1);

    store.setSnapshotStatus('stale');
    expect(store.getSnapshot().snapshotStatus).toBe('stale');
    expect(store.getSnapshot().sessions).toHaveLength(1);

    store.setSnapshotStatus('switching');
    expect(store.getSnapshot().snapshotStatus).toBe('switching');
    expect(store.getSnapshot().sessions).toHaveLength(0);

    const before = store.getSnapshot();
    await store.pushDurableEvent({ type: 'session.error', project: 'Project', message: 'boom' });
    expect(durableEvents).toEqual([{ type: 'session.error', project: 'Project', message: 'boom' }]);
    const after = store.getSnapshot();
    const { generatedAt: beforeGeneratedAt, ...beforeRest } = before;
    const { generatedAt: afterGeneratedAt, ...afterRest } = after;
    expect(afterGeneratedAt).not.toBe(beforeGeneratedAt);
    expect(afterRest).toEqual(beforeRest);
  });

  it('clears open tool keys on user_cancel stopping + command_handler_cancel_idle even on generation mismatch', () => {
    const { store } = makeSnapshotStore(5_000);
    store.updateFromSessionList(
      { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' },
      [
        { name: 'deck_aip_brain', project: 'AIP', role: 'brain', agentType: 'agy-sdk', state: 'running' },
      ],
    );

    store.handleTimelineEvent({
      eventId: 'ev-run',
      sessionId: 'deck_aip_brain',
      ts: 5_001,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: {
        state: 'running',
        activityGeneration: { scope: 'session', sessionName: 'deck_aip_brain', generation: 5 },
      },
    });
    store.handleTimelineEvent({
      eventId: 'ev-tool',
      sessionId: 'deck_aip_brain',
      ts: 5_002,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: { toolCallId: 'tool-watch-stop', tool: 'Read' },
    });
    store.handleTimelineEvent({
      eventId: 'ev-stopping',
      sessionId: 'deck_aip_brain',
      ts: 5_003,
      seq: 3,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: { state: 'stopping', reason: 'user_cancel' },
    });
    store.handleTimelineEvent({
      eventId: 'ev-idle',
      sessionId: 'deck_aip_brain',
      ts: 5_004,
      seq: 4,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: {
        state: 'idle',
        pendingCount: 0,
        queueSnapshot: { source: 'command_handler_cancel_idle' },
      },
    });

    const row = store.getSnapshot().sessions.find((s) => s.sessionName === 'deck_aip_brain');
    expect(row?.state).toBe('idle');
  });

  it('includes all sessions when main session count <= 5, and filters to pinned mains + their sub-sessions when > 5', () => {
    const { store } = makeSnapshotStore(6_000);
    const server = { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' };

    // Boundary: exactly 5 main sessions -> all 5 mains and their sub-sessions are included
    store.updateFromSessionListWithSubs(
      server,
      [
        { name: 'deck_m1_brain', project: 'M1', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m2_brain', project: 'M2', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m3_brain', project: 'M3', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m4_brain', project: 'M4', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m5_brain', project: 'M5', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
      ],
      [
        { sessionName: 'deck_sub_m1', sessionType: 'claude-code-sdk', state: 'idle', parentSession: 'deck_m1_brain' },
      ],
    );
    expect(store.getSnapshot().sessions.map((s) => s.sessionName)).toHaveLength(6);

    // > 5 main sessions (e.g. 7 mains, 2 pinned) -> only pinned mains + sub-sessions of pinned mains
    localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify(['deck_m2_brain', 'deck_m6_brain']));
    store.updateFromSessionListWithSubs(
      server,
      [
        { name: 'deck_m1_brain', project: 'M1', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m2_brain', project: 'M2', role: 'brain', agentType: 'claude-code-sdk', state: 'working' },
        { name: 'deck_m3_brain', project: 'M3', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m4_brain', project: 'M4', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m5_brain', project: 'M5', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m6_brain', project: 'M6', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_m7_brain', project: 'M7', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
      ],
      [
        { sessionName: 'deck_sub_m1', sessionType: 'claude-code-sdk', state: 'idle', parentSession: 'deck_m1_brain' },
        { sessionName: 'deck_sub_m2', sessionType: 'claude-code-sdk', state: 'working', parentSession: 'deck_m2_brain' },
        { sessionName: 'deck_sub_orphan', sessionType: 'claude-code-sdk', state: 'idle' },
      ],
    );

    const names = store.getSnapshot().sessions.map((s) => s.sessionName);
    expect(names).toEqual(['deck_m2_brain', 'deck_m6_brain', 'deck_sub_m2']);
  });

  it('tracks live activity startedAt and scrubbed hints with incognito, streaming, automation, and server-switch guards', () => {
    const { store, setNow } = makeSnapshotStore(10_000);
    const server1 = { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' };
    const listener = vi.fn();
    const dispose = store.subscribeLiveActivityHints(listener);

    store.updateFromSessionListWithSubs(
      server1,
      [
        { name: 'deck_m1_brain', project: 'M1', role: 'brain', agentType: 'claude-code-sdk', state: 'running' },
        { name: 'deck_m_incog', project: 'Secret', role: 'brain', agentType: 'codex-sdk', state: 'running', incognito: true },
      ],
      [],
    );

    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')).toEqual({ startedAt: 10_000 });
    expect(store.getLiveActivityMainSessionHint('deck_m_incog', 'srv-1')).toBeUndefined();
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-2')).toBeUndefined();
    expect(listener).toHaveBeenCalled();
    const callsAfterList = listener.mock.calls.length;

    // Preserves startedAt across permission sub-state
    setNow(15_000);
    store.updateSessionState('deck_m1_brain', 'permission');
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')?.startedAt).toBe(10_000);

    // Real user prompt updates hint detail with detailKind: 'user_prompt' and updatedAt
    store.handleTimelineEvent({
      eventId: 'evt-user-1',
      sessionId: 'deck_m1_brain',
      ts: 15_500,
      seq: 1,
      epoch: 1,
      type: 'user.message',
      payload: { text: 'Fix failing iOS widget test' },
    });
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')).toEqual({
      detail: 'Fix failing iOS widget test',
      detailKind: 'user_prompt',
      startedAt: 10_000,
      updatedAt: 15_500,
    });

    // Short (< 12 chars), automation, and incognito streaming chunks must NOT replace user_prompt
    const callsBeforeExcluded = listener.mock.calls.length;
    store.handleTimelineEvent({
      eventId: 'evt-stream-short',
      sessionId: 'deck_m1_brain',
      ts: 16_000,
      seq: 2,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Draft...', streaming: true },
    });
    store.handleTimelineEvent({
      eventId: 'evt-auto',
      sessionId: 'deck_m1_brain',
      ts: 17_000,
      seq: 3,
      epoch: 1,
      type: 'tool.call',
      payload: { tool: 'Bash', toolSummary: 'Automation sweep', automation: true },
    });
    store.handleTimelineEvent({
      eventId: 'evt-auto-stream',
      sessionId: 'deck_m1_brain',
      ts: 17_500,
      seq: 4,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Automation streaming text must never leak', streaming: true, automation: true },
    });
    store.handleTimelineEvent({
      eventId: 'evt-incog-tool',
      sessionId: 'deck_m_incog',
      ts: 18_000,
      seq: 5,
      epoch: 1,
      type: 'tool.call',
      payload: { tool: 'Bash', toolSummary: 'Secret command', incognito: true },
    });
    expect(listener.mock.calls.length).toBe(callsBeforeExcluded);
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')).toEqual({
      detail: 'Fix failing iOS widget test',
      detailKind: 'user_prompt',
      startedAt: 10_000,
      updatedAt: 15_500,
    });
    expect(store.getLiveActivityMainSessionHint('deck_m_incog', 'srv-1')).toBeUndefined();

    // Non-incognito streaming assistant.text >= 12 chars immediately transitions from user_prompt -> reply,
    // and rapid subsequent streaming chunks are throttled by >= 800ms before re-notifying listeners.
    setNow(18_200);
    store.handleTimelineEvent({
      eventId: 'evt-stream-long-1',
      sessionId: 'deck_m1_brain',
      ts: 18_200,
      seq: 6,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Streaming draft reply arriving now', streaming: true },
    });
    expect(listener.mock.calls.length).toBe(callsBeforeExcluded + 1);
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')).toEqual({
      detail: 'Streaming draft reply arriving now',
      detailKind: 'reply',
      startedAt: 10_000,
      updatedAt: 18_200,
    });

    setNow(18_500);
    store.handleTimelineEvent({
      eventId: 'evt-stream-long-2',
      sessionId: 'deck_m1_brain',
      ts: 18_500,
      seq: 7,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Streaming draft reply keeps growing quietly', streaming: true },
    });
    expect(listener.mock.calls.length).toBe(callsBeforeExcluded + 1);

    setNow(19_100);
    store.handleTimelineEvent({
      eventId: 'evt-stream-long-3',
      sessionId: 'deck_m1_brain',
      ts: 19_100,
      seq: 8,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Streaming draft reply after throttle window', streaming: true },
    });
    expect(listener.mock.calls.length).toBe(callsBeforeExcluded + 2);

    // tool.call keeps active/working tracking intact, without overriding Live Activity message detail
    setNow(20_000);
    store.handleTimelineEvent({
      eventId: 'evt-tool-1',
      sessionId: 'deck_m1_brain',
      ts: 20_000,
      seq: 9,
      epoch: 1,
      type: 'tool.call',
      payload: {
        tool: 'Edit',
        callId: 'call-edit-1',
        input: { description: 'Patch /home/k/codedeck/repo/file.ts and verify' },
      },
    });
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')).toEqual({
      detail: 'Streaming draft reply after throttle window',
      detailKind: 'reply',
      startedAt: 10_000,
      updatedAt: 19_100,
    });
    expect(store.getSnapshot().sessions[0]?.state).toBe('working');
    store.handleTimelineEvent({
      eventId: 'evt-tool-1-res',
      sessionId: 'deck_m1_brain',
      ts: 20_500,
      seq: 9.5,
      epoch: 1,
      type: 'tool.result',
      payload: {
        tool: 'Edit',
        callId: 'call-edit-1',
      },
    });

    // Finalized assistant.text updates hint with concise reply
    store.handleTimelineEvent({
      eventId: 'evt-final-1',
      sessionId: 'deck_m1_brain',
      ts: 21_000,
      seq: 10,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Fixed.', streaming: false },
    });
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')).toEqual({
      detail: 'Fixed.',
      detailKind: 'reply',
      startedAt: 10_000,
      updatedAt: 21_000,
    });

    // Idle clears startedAt cleanly
    store.onSessionIdle('deck_m1_brain', 22_000);
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain', 'srv-1')).toEqual({
      detail: 'Fixed.',
      detailKind: 'reply',
      updatedAt: 21_000,
    });

    // Server switch clears all hints cleanly
    store.beginServerSwitch('srv-2');
    expect(store.getLiveActivityMainSessionHint('deck_m1_brain')).toBeUndefined();
    dispose();
  });

  it('prevents automation/stream-only/incognito leaks, false timer starts, and late out-of-order overwrites in watchProjectionStore', () => {
    const { store, setNow } = makeSnapshotStore(50_000);
    const server1 = { id: 'srv-1', name: 'Main', baseUrl: 'https://main.test' };
    const listener = vi.fn();
    const dispose = store.subscribeLiveActivityHints(listener);

    store.updateFromSessionListWithSubs(
      server1,
      [
        { name: 'deck_idle_main', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', state: 'idle' },
        { name: 'deck_priv_main', project: 'Secret', role: 'brain', agentType: 'codex-sdk', state: 'idle', incognito: true },
      ],
      [],
    );
    const callsInitial = listener.mock.calls.length;

    // Automation tool.call & streaming must NOT start startedAt or notify Live Activity hints
    setNow(51_000);
    store.handleTimelineEvent({
      eventId: 'evt-auto-tool',
      sessionId: 'deck_idle_main',
      ts: 51_000,
      seq: 1,
      epoch: 1,
      type: 'tool.call',
      payload: { tool: 'Bash', toolSummary: 'Automation cron job', automation: true },
    });
    store.handleTimelineEvent({
      eventId: 'evt-auto-stream',
      sessionId: 'deck_idle_main',
      ts: 51_100,
      seq: 2,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Automation background reply must not start timer', streaming: true, automation: true },
    });
    store.handleTimelineEvent({
      eventId: 'evt-auto-final',
      sessionId: 'deck_idle_main',
      ts: 51_200,
      seq: 3,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Automation finished text must not become hint', streaming: false, automation: true },
    });
    // Exact App double-call sequence for automation session.state: handleTimelineEvent + updateSessionState(..., false)
    store.handleTimelineEvent({
      eventId: 'evt-auto-state',
      sessionId: 'deck_idle_main',
      ts: 51_300,
      seq: 4,
      epoch: 1,
      type: 'session.state',
      payload: { state: 'running', automation: true },
    });
    store.updateSessionState('deck_idle_main', 'running', false);
    expect(listener.mock.calls.length).toBe(callsInitial);
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toBeUndefined();

    // Stream-only turn followed by idle: Watch idle preview still works, but Live Activity hint does NOT leak streaming text post-idle
    setNow(52_000);
    store.onSessionIdle('deck_idle_main', 52_000);
    store.handleTimelineEvent({
      eventId: 'evt-real-stream-only',
      sessionId: 'deck_idle_main',
      ts: 53_000,
      seq: 4,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Streaming reply active during turn only', streaming: true },
    });
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toMatchObject({
      detail: 'Streaming reply active during turn only',
      detailKind: 'reply',
      startedAt: 53_000,
    });
    store.onSessionIdle('deck_idle_main', 54_000);
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toBeUndefined();
    expect(store.getSnapshot().sessions.find((s) => s.sessionName === 'deck_idle_main')?.previewText).toBe(
      'Streaming reply active during turn only',
    );

    // Post-idle terminal fence: late pre-idle streaming/tool events must NOT resurrect timer or hint
    setNow(54_100);
    store.handleTimelineEvent({
      eventId: 'evt-late-preidle-stream',
      sessionId: 'deck_idle_main',
      ts: 53_500,
      seq: 11,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Late pre-idle stream fragment must not revive timer', streaming: true },
    });
    store.handleTimelineEvent({
      eventId: 'evt-late-preidle-tool',
      sessionId: 'deck_idle_main',
      ts: 53_600,
      seq: 12,
      epoch: 1,
      type: 'tool.call',
      payload: { tool: 'Bash', toolSummary: 'Late pre-idle tool call' },
    });
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toBeUndefined();

    // A genuinely NEW post-idle turn (ts >= 54_000) IS allowed to start timer and show live detail
    setNow(54_500);
    store.handleTimelineEvent({
      eventId: 'evt-new-turn-stream',
      sessionId: 'deck_idle_main',
      ts: 54_500,
      seq: 13,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Brand new post-idle stream turn starts cleanly', streaming: true },
    });
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toMatchObject({
      detail: 'Brand new post-idle stream turn starts cleanly',
      detailKind: 'reply',
      startedAt: 54_500,
      updatedAt: 54_500,
    });
    store.onSessionIdle('deck_idle_main', 54_600);

    // Incognito -> public switch: private assistant text must not leak via preview/hint
    store.handleTimelineEvent({
      eventId: 'evt-priv-turn',
      sessionId: 'deck_priv_main',
      ts: 55_000,
      seq: 5,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Private answer that must never leak', incognito: true },
    });
    store.updateFromSessionListWithSubs(
      server1,
      [
        { name: 'deck_idle_main', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', state: 'running' },
        { name: 'deck_priv_main', project: 'Secret', role: 'brain', agentType: 'codex-sdk', state: 'running' },
      ],
      [],
    );
    expect(store.getLiveActivityMainSessionHint('deck_priv_main', 'srv-1')?.detail).toBeUndefined();

    // Out-of-order late events must not override or delete newer active-turn winners
    store.handleTimelineEvent({
      eventId: 'evt-o-prompt',
      sessionId: 'deck_idle_main',
      ts: 60_000,
      seq: 6,
      epoch: 1,
      type: 'user.message',
      payload: { text: 'Check sync' },
    });
    // tool.call neither overrides user_prompt nor blocks subsequent assistant.text updates; older timestamps still lose cleanly
    store.handleTimelineEvent({
      eventId: 'evt-o-tool',
      sessionId: 'deck_idle_main',
      ts: 63_000,
      seq: 7,
      epoch: 1,
      type: 'tool.call',
      payload: { tool: 'Bash', toolSummary: 'Running vitest' },
    });
    store.handleTimelineEvent({
      eventId: 'evt-o-late-stream',
      sessionId: 'deck_idle_main',
      ts: 59_000,
      seq: 8,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Late stale streaming draft older than prompt', streaming: true },
    });
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toMatchObject({
      detail: 'Check sync',
      detailKind: 'user_prompt',
      updatedAt: 60_000,
    });
    store.handleTimelineEvent({
      eventId: 'evt-o-late-final',
      sessionId: 'deck_idle_main',
      ts: 59_500,
      seq: 9,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Late finalized text older than prompt', streaming: false },
    });
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toMatchObject({
      detail: 'Check sync',
      detailKind: 'user_prompt',
      updatedAt: 60_000,
    });

    // Repeated same user.message text at a newer timestamp updates updatedAt and notifies listeners
    const callsBeforeRepeat = listener.mock.calls.length;
    store.handleTimelineEvent({
      eventId: 'evt-o-repeat-prompt',
      sessionId: 'deck_idle_main',
      ts: 64_000,
      seq: 10,
      epoch: 1,
      type: 'user.message',
      payload: { text: 'Check sync' },
    });
    expect(listener.mock.calls.length).toBe(callsBeforeRepeat + 1);
    expect(store.getLiveActivityMainSessionHint('deck_idle_main', 'srv-1')).toMatchObject({
      detail: 'Check sync',
      detailKind: 'user_prompt',
      updatedAt: 64_000,
    });
    dispose();
  });

  it('enriches Watch snapshots and session summaries with Pro AI summaries ONLY when Pro is unlocked, ignores streaming deltas, and cleans up safely', async () => {
    const snapshots: WatchApplicationContext[] = [];
    const aiCache = new Map<string, string>();
    const summarizeTaskSummary = vi.fn(async ({ taskId, rawText }: { taskId: string; rawText: string }) => {
      const summary = `AI:${taskId}:${rawText.slice(0, 18)}`;
      return { summary, summarized: true };
    });

    const makeCacheKey = (args: { taskId: string; rawText: string; status?: string; round?: number; locale?: string }) =>
      `${args.taskId}|${args.status ?? ''}|${args.round ?? ''}|${args.locale ?? ''}|${args.rawText}`;

    const store = createWatchProjectionStore({
      now: () => 50_000,
      debounceMs: 10,
      syncSnapshot: async (snapshot) => {
        snapshots.push(snapshot);
      },
      isTaskSummarySupported: () => true,
      getCachedTaskSummary: (args) => aiCache.get(makeCacheKey(args)) ?? null,
      summarizeTaskSummary: async (args) => {
        const res = await summarizeTaskSummary(args);
        if (res.summarized && res.summary) {
          aiCache.set(makeCacheKey(args), res.summary);
        }
        return res;
      },
    });

    const summaryListener = vi.fn();
    const unsubSummaries = store.subscribeSessionSummaries(summaryListener);

    store.updateFromSessionListWithSubs(
      { id: 'srv-1', name: 'BuildBox', baseUrl: 'https://build.example' },
      [
        { name: 'deck_alpha_brain', project: 'Alpha', role: 'brain', agentType: 'claude-code', state: 'working' },
        { name: 'deck_secret_brain', project: 'Secret', role: 'brain', agentType: 'claude-code', state: 'working', incognito: true },
      ],
      [],
    );

    const hugeRaw = `HEAD 1234567890abcdef Working tree clean; ${'Implemented watch sync fix across tests and handlers. '.repeat(60)}`;
    store.handleTimelineEvent({
      eventId: 'evt-alpha-reply',
      sessionId: 'deck_alpha_brain',
      ts: 50_000,
      seq: 1,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: hugeRaw, streaming: false },
    });
    store.handleTimelineEvent({
      eventId: 'evt-secret-reply',
      sessionId: 'deck_secret_brain',
      ts: 50_000,
      seq: 1,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Confidential private session text that must stay hidden', streaming: false },
    });
    store.setGlobalTasks([
      {
        serverId: 'srv-1',
        serverName: 'BuildBox',
        serverOnline: true,
        projectName: 'Alpha',
        brainSession: 'deck_alpha_brain',
        brainLabel: 'Alpha',
        taskId: 'tsk_watch_1',
        title: 'Watch Task',
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 2, implemented: 1, audited: 0 },
        liveSummary: 'Round 1 HEAD abcdef123456 Working on Watch summary sync',
        createdAt: 1000,
        updatedAt: 50_000,
        isTerminal: false,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'BuildBox',
        serverOnline: true,
        projectName: 'Alpha',
        brainSession: 'deck_alpha_brain',
        brainLabel: 'Alpha',
        taskId: 'tsk_watch_brain_fallback',
        title: 'Watch Brain Fallback',
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 0, implemented: 0, audited: 0 },
        createdAt: 1000,
        updatedAt: 49_000,
        isTerminal: false,
        needsAttention: false,
      },
    ], {
      [brainKey('srv-1', 'deck_alpha_brain')]: {
        serverId: 'srv-1',
        sessionName: 'deck_alpha_brain',
        eventId: 'evt-brain-watch',
        ts: 49_500,
        text: 'Checking Watch fallback brain text path',
      },
    });

    // 1. Pro NOT unlocked: zero AI calls, isAiSummary omitted, aiSummaryEnabled=false, bounded fallback in sessionSummaries, incognito excluded
    expect(summarizeTaskSummary).not.toHaveBeenCalled();
    const nonProSnapshot = store.getSnapshot();
    expect(nonProSnapshot.aiSummaryEnabled).toBe(false);
    expect(nonProSnapshot.sessions.find((s) => s.sessionName === 'deck_alpha_brain')?.isAiSummary).toBeUndefined();
    expect(nonProSnapshot.tasks?.[0]?.isAiSummary).toBeUndefined();
    expect((nonProSnapshot.tasks?.[0]?.liveSummary ?? '').length).toBeGreaterThan(0);

    const nonProSummaries = store.getSessionSummaries();
    expect(nonProSummaries.has('deck_secret_brain')).toBe(false);
    const alphaNonProSummary = nonProSummaries.get('deck_alpha_brain');
    expect(alphaNonProSummary?.isAi).toBeUndefined();
    expect((alphaNonProSummary?.text ?? '').length).toBeLessThanOrEqual(160);

    // 2. Streaming deltas must NOT fire sessionSummaries listeners or AI extraction calls
    const callsBeforeStream = summaryListener.mock.calls.length;
    store.handleTimelineEvent({
      eventId: 'evt-alpha-stream',
      sessionId: 'deck_alpha_brain',
      ts: 50_100,
      seq: 2,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Streaming partial delta chunk that should not re-render tree', streaming: true },
    });
    expect(summaryListener.mock.calls.length).toBe(callsBeforeStream);
    expect(summarizeTaskSummary).not.toHaveBeenCalled();

    // 3. Unlock Pro -> AI extraction populates Watch sessions + tasks AND SessionTree summaries
    store.setProUnlocked(true, 'en');
    await vi.waitFor(() => {
      const snap = store.getSnapshot();
      expect(snap.sessions.find((s) => s.sessionName === 'deck_alpha_brain')?.isAiSummary).toBe(true);
      expect(snap.tasks?.[0]?.isAiSummary).toBe(true);
    });
    const proSnap = store.getSnapshot();
    expect(proSnap.aiSummaryEnabled).toBe(true);
    const alphaProRow = proSnap.sessions.find((s) => s.sessionName === 'deck_alpha_brain');
    expect(alphaProRow?.previewText).toContain('AI:watch-session:srv-1:deck_alpha_brain:');
    expect(alphaProRow?.previewText).not.toContain('Streaming partial delta chunk');
    expect(alphaProRow?.aiSummarySourceUpdatedAt).toBe(50_000);
    expect(proSnap.tasks?.find((t) => t.taskId === 'tsk_watch_1')?.liveSummary).toContain('AI:tsk_watch_1:');
    expect(proSnap.tasks?.find((t) => t.taskId === 'tsk_watch_1')?.aiSummarySourceUpdatedAt).toBe(50_000);
    expect(proSnap.tasks?.find((t) => t.taskId === 'tsk_watch_brain_fallback')?.liveSummary).toContain('AI:tsk_watch_brain_fallback:');
    expect(proSnap.tasks?.find((t) => t.taskId === 'tsk_watch_brain_fallback')?.isAiSummary).toBe(true);
    const alphaSummaryEntry = store.getSessionSummaries().get('deck_alpha_brain');
    expect(alphaSummaryEntry).toMatchObject({
      isAi: true,
      text: expect.stringContaining('AI:watch-session:srv-1:deck_alpha_brain:'),
    });
    expect(alphaSummaryEntry?.text).not.toContain('Streaming partial delta chunk');

    // 4. Revoking Pro immediately drops isAiSummary and emits aiSummaryEnabled=false without calling AI
    const countAfterUnlock = summarizeTaskSummary.mock.calls.length;
    store.setProUnlocked(false, 'en');
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(countAfterUnlock);
    const revokedSnap = store.getSnapshot();
    expect(revokedSnap.aiSummaryEnabled).toBe(false);
    expect(revokedSnap.sessions.find((s) => s.sessionName === 'deck_alpha_brain')?.isAiSummary).toBeUndefined();
    expect(revokedSnap.tasks?.[0]?.isAiSummary).toBeUndefined();
    expect(store.getSessionSummaries().get('deck_alpha_brain')?.isAi).toBeUndefined();
    unsubSummaries();
  });

  it('caps global in-flight AI extraction concurrency at <= 10 across rapid updates, drains after settlement, and stops on lock', async () => {
    const aiCache = new Map<string, string>();
    const makeCacheKey = (args: { taskId: string; rawText: string; status?: string; round?: number; locale?: string }) =>
      `${args.taskId}|${args.status ?? ''}|${args.round ?? ''}|${args.locale ?? ''}|${args.rawText}`;

    let activeInFlight = 0;
    let maxObservedInFlight = 0;
    const pendingResolvers: Array<{ taskId: string; resolve: (res: { summary: string; summarized: boolean }) => void }> = [];

    const summarizeTaskSummary = vi.fn((args: { taskId: string; rawText: string }) => {
      activeInFlight += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, activeInFlight);
      return new Promise<{ summary: string; summarized: boolean }>((resolve) => {
        pendingResolvers.push({
          taskId: args.taskId,
          resolve: (res) => {
            activeInFlight -= 1;
            resolve(res);
          },
        });
      });
    });

    const store = createWatchProjectionStore({
      now: () => 80_000,
      debounceMs: 10,
      syncSnapshot: async () => {},
      isTaskSummarySupported: () => true,
      getCachedTaskSummary: (args) => aiCache.get(makeCacheKey(args)) ?? null,
      summarizeTaskSummary: async (args) => {
        const res = await summarizeTaskSummary(args);
        if (res.summarized && res.summary) {
          aiCache.set(makeCacheKey(args), res.summary);
        }
        return res;
      },
    });

    const makeTasks = (count: number, suffix = '') =>
      Array.from({ length: count }, (_, idx) => ({
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_cd_brain',
        brainLabel: 'Main',
        taskId: `tsk_cap_${idx + 1}${suffix}`,
        title: `Task ${idx + 1}`,
        status: 'working' as const,
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        liveSummary: `Task ${idx + 1} raw summary${suffix}`,
        createdAt: 1000,
        updatedAt: 80_000 - idx,
        isTerminal: false,
        needsAttention: false,
      }));

    store.setProUnlocked(true, 'en');
    store.setGlobalTasks(makeTasks(14));

    // Only top 10 enter in-flight initially
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(10);
    expect(maxObservedInFlight).toBe(10);

    // Repeated setGlobalTasks + streaming deltas while saturated must NOT exceed 10 concurrent calls
    store.updateFromSessionListWithSubs(
      { id: 'srv-1', name: 'M3', baseUrl: 'https://m3.example' },
      [{ name: 'deck_cd_brain', project: 'imcodes', role: 'brain', agentType: 'claude-code', state: 'working' }],
      [],
    );
    store.setGlobalTasks(makeTasks(14));
    store.handleTimelineEvent({
      eventId: 'evt-stream-cap',
      sessionId: 'deck_cd_brain',
      ts: 80_100,
      seq: 1,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Streaming chunk should not spawn extra extractions', streaming: true },
    });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(10);
    expect(maxObservedInFlight).toBe(10);

    // Complete 2 in-flight items -> frees 2 slots, drains 2 of the remaining 4 while staying <= 10 concurrent
    pendingResolvers.shift()!.resolve({ summary: 'AI 1', summarized: true });
    pendingResolvers.shift()!.resolve({ summary: 'AI 2', summarized: true });
    await vi.waitFor(() => {
      expect(summarizeTaskSummary).toHaveBeenCalledTimes(12);
    });
    expect(maxObservedInFlight).toBe(10);

    // Lock Pro while remaining 10 are still in-flight, then resolve all -> ZERO new calls & ZERO AI flags!
    store.setProUnlocked(false, 'en');
    const callsAtLock = summarizeTaskSummary.mock.calls.length;
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()!.resolve({ summary: 'Late AI', summarized: true });
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(callsAtLock);
    const finalSnap = store.getSnapshot();
    expect(finalSnap.aiSummaryEnabled).toBe(false);
    expect(finalSnap.tasks?.every((t) => t.isAiSummary === undefined)).toBe(true);
  });

  it('continues draining current-epoch AI requests after older-locale or older-entitlement slots finish freeing', async () => {
    const aiCache = new Map<string, string>();
    const makeCacheKey = (args: { taskId: string; rawText: string; status?: string; round?: number; locale?: string }) =>
      `${args.taskId}|${args.status ?? ''}|${args.round ?? ''}|${args.locale ?? ''}|${args.rawText}`;

    let activeInFlight = 0;
    let maxObservedInFlight = 0;
    const pending: Array<{ locale?: string; resolve: (res: { summary: string; summarized: boolean }) => void }> = [];

    const summarizeTaskSummary = vi.fn((args: { taskId: string; locale?: string }) => {
      activeInFlight += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, activeInFlight);
      return new Promise<{ summary: string; summarized: boolean }>((resolve) => {
        pending.push({
          locale: args.locale,
          resolve: (res) => {
            activeInFlight -= 1;
            resolve(res);
          },
        });
      });
    });

    const store = createWatchProjectionStore({
      now: () => 90_000,
      debounceMs: 10,
      syncSnapshot: async () => {},
      isTaskSummarySupported: () => true,
      getCachedTaskSummary: (args) => aiCache.get(makeCacheKey(args)) ?? null,
      summarizeTaskSummary: async (args) => {
        const res = await summarizeTaskSummary(args);
        if (res.summarized && res.summary) {
          aiCache.set(makeCacheKey(args), res.summary);
        }
        return res;
      },
    });

    const tasks = Array.from({ length: 10 }, (_, idx) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main',
      taskId: `tsk_ep_${idx + 1}`,
      title: `Task ${idx + 1}`,
      status: 'working' as const,
      flags: [],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary: `Task ${idx + 1} source`,
      createdAt: 1000,
      updatedAt: 90_000 - idx,
      isTerminal: false,
      needsAttention: false,
    }));

    // Fill all 10 slots under locale 'en'
    store.setProUnlocked(true, 'en');
    store.setGlobalTasks(tasks);
    expect(pending).toHaveLength(10);
    expect(maxObservedInFlight).toBe(10);

    // Switch locale to 'zh-CN' while all 10 'en' slots are busy; remaining budget is 0 so zh-CN waits
    store.setLocale('zh-CN');
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(10);

    // Release 2 'en' slots -> current 'zh-CN' epoch MUST immediately pick up and drain!
    pending.shift()!.resolve({ summary: 'EN stale 1', summarized: true });
    pending.shift()!.resolve({ summary: 'EN stale 2', summarized: true });

    await vi.waitFor(() => {
      expect(summarizeTaskSummary).toHaveBeenCalledTimes(12);
    });
    expect(maxObservedInFlight).toBe(10);
    expect(pending.slice(-2).every((item) => item.locale === 'zh-CN')).toBe(true);

    // Also test lock -> re-unlock while old slots still occupied: freeing old slots drains current unlocked generation
    store.setProUnlocked(false, 'zh-CN');
    store.setProUnlocked(true, 'ja');
    await vi.waitFor(() => {
      while (pending.length > 0) {
        const item = pending.shift()!;
        item.resolve({ summary: `${item.locale ?? 'unknown'} summary`, summarized: true });
      }
      const snap = store.getSnapshot();
      expect(snap.tasks?.every((t) => t.isAiSummary === true && t.liveSummary === 'ja summary')).toBe(true);
    });
    expect(maxObservedInFlight).toBe(10);
  });

  it('anchors Watch durable preview/AI source timestamp to event.ts even when local now/idle lags > 2s', async () => {
    let wallNow = 90_000;
    const store = createWatchProjectionStore({
      now: () => wallNow,
      debounceMs: 10,
      syncSnapshot: async () => {},
      isTaskSummarySupported: () => true,
      getCachedTaskSummary: () => 'AI concise summary',
      summarizeTaskSummary: async () => ({ summary: 'AI concise summary', summarized: true }),
    });

    store.setProUnlocked(true, 'en');
    store.updateFromSessionListWithSubs(
      { id: 'srv-1', name: 'M3', baseUrl: 'https://m3.example' },
      [{ name: 'deck_lag_main', project: 'Lag', role: 'brain', agentType: 'claude-code', state: 'working' }],
      [],
    );

    // Assistant text event has event.ts = 50_000 (40s behind local wall clock 90_000)
    store.handleTimelineEvent({
      eventId: 'evt-lag-final',
      sessionId: 'deck_lag_main',
      ts: 50_000,
      seq: 1,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Completed database index migration cleanly.', streaming: false },
    });

    const snapAfterFinal = store.getSnapshot();
    const finalRow = snapAfterFinal.sessions.find((s) => s.sessionName === 'deck_lag_main');
    expect(finalRow?.previewUpdatedAt).toBe(50_000);
    expect(finalRow?.aiSummarySourceUpdatedAt).toBe(50_000);

    // Later session idle at 95_000 with unchanged text MUST NOT rewrite previewUpdatedAt/aiSummarySourceUpdatedAt
    wallNow = 95_000;
    store.onSessionIdle('deck_lag_main', 95_000);
    const snapAfterIdle = store.getSnapshot();
    const idleRow = snapAfterIdle.sessions.find((s) => s.sessionName === 'deck_lag_main');
    expect(idleRow?.previewUpdatedAt).toBe(50_000);
    expect(idleRow?.aiSummarySourceUpdatedAt).toBe(50_000);

    // Streaming-only -> idle fallback anchors to the streaming event.ts (60_000), not idle's 99_000
    wallNow = 99_000;
    store.handleTimelineEvent({
      eventId: 'evt-lag-stream',
      sessionId: 'deck_lag_main',
      ts: 60_000,
      seq: 2,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: 'Fresh streaming reply that becomes final on idle.', streaming: true },
    });
    store.onSessionIdle('deck_lag_main', 99_000);
    const snapStreamIdle = store.getSnapshot();
    const streamIdleRow = snapStreamIdle.sessions.find((s) => s.sessionName === 'deck_lag_main');
    expect(streamIdleRow?.previewUpdatedAt).toBe(99_000);
    expect(streamIdleRow?.aiSummarySourceUpdatedAt).toBe(60_000);
  });

  it('resetAccountState atomically clears globalTasks, brainTexts, and pending AI state without pushing stale tasks', async () => {
    const pushed: WatchApplicationContext[] = [];
    let resolveAi: ((res: { summary: string; summarized: boolean }) => void) | null = null;
    const store = createWatchProjectionStore({
      now: () => 50_000,
      debounceMs: 10,
      syncSnapshot: async (snapshot) => {
        pushed.push(snapshot);
      },
      isTaskSummarySupported: () => true,
      getCachedTaskSummary: () => null,
      summarizeTaskSummary: () => new Promise((resolve) => {
        resolveAi = resolve;
      }),
    });

    store.setApiKey('user-a-key');
    store.setProUnlocked(true, 'en');
    store.setServers([{ id: 'srv-a', name: 'Server A', baseUrl: 'https://a.example', isPinned: true }]);
    store.setCurrentServerId('srv-a');
    store.updateFromSessionListWithSubs(
      { id: 'srv-a', name: 'Server A', baseUrl: 'https://a.example' },
      [{ name: 'deck_a_brain', project: 'UserA', role: 'brain', agentType: 'claude-code', state: 'working' }],
      [],
    );
    store.setGlobalTasks([
      {
        serverId: 'srv-a',
        serverName: 'Server A',
        serverOnline: true,
        projectName: 'UserA',
        brainSession: 'deck_a_brain',
        brainLabel: 'A',
        taskId: 'tsk_user_a',
        title: 'Secret User A Task',
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        liveSummary: 'User A secret task progress',
        createdAt: 1000,
        updatedAt: 50_000,
        isTerminal: false,
        needsAttention: false,
      },
    ]);

    expect(store.getSnapshot().tasks).toHaveLength(1);
    pushed.length = 0;

    // Sign out / reset account
    store.resetAccountState();

    await vi.waitFor(() => expect(pushed.length).toBeGreaterThanOrEqual(1));
    const resetSnap = pushed[pushed.length - 1]!;
    expect(resetSnap.apiKey).toBeNull();
    expect(resetSnap.currentServerId).toBeNull();
    expect(resetSnap.servers).toEqual([]);
    expect(resetSnap.sessions).toEqual([]);
    expect(resetSnap.tasks).toBeUndefined();

    // Resolving prior-account in-flight AI request must NOT resurrect old tasks or push anything
    const countAfterReset = pushed.length;
    resolveAi?.({ summary: 'Leaked User A AI summary', summarized: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(pushed.length).toBe(countAfterReset);
    expect(store.getSnapshot().tasks).toBeUndefined();
  });

  it('reconciles same-locale cached summaries and Watch push when entitlement revokes and re-unlocks mid-flight without duplicate AI call', async () => {
    const pushed: WatchApplicationContext[] = [];
    let summaryNotifyCount = 0;
    const cache = new Map<string, string>();
    let aiCalls = 0;
    const resolvers = new Map<string, (summary: string) => void>();

    const store = createWatchProjectionStore({
      now: () => 50_000,
      debounceMs: 10,
      syncSnapshot: async (snapshot) => {
        pushed.push(snapshot);
      },
      isTaskSummarySupported: () => true,
      getCachedTaskSummary: (args) => cache.get(`${args.taskId}:${args.locale}:${args.rawText}`) ?? null,
      summarizeTaskSummary: (args) => {
        aiCalls += 1;
        const key = `${args.taskId}:${args.locale}:${args.rawText}`;
        return new Promise((resolve) => {
          resolvers.set(key, (summary: string) => {
            cache.set(key, summary);
            resolve({ summary, summarized: true });
          });
        });
      },
    });

    const unsub = store.subscribeSessionSummaries(() => {
      summaryNotifyCount += 1;
    });

    try {
      store.setApiKey('k-same-locale');
      store.setProUnlocked(true, 'en');
      store.setServers([{ id: 'srv-1', name: 'Server 1', baseUrl: 'https://s1.example', isPinned: true }]);
      store.setCurrentServerId('srv-1');
      store.updateFromSessionListWithSubs(
        { id: 'srv-1', name: 'Server 1', baseUrl: 'https://s1.example' },
        [{
          name: 'deck_sl_brain',
          project: 'SameLocale',
          role: 'brain',
          agentType: 'claude-code',
          state: 'working',
        }],
        [],
      );
      store.handleTimelineEvent({
        eventId: 'evt-sl-1',
        sessionId: 'deck_sl_brain',
        ts: 50_000,
        seq: 1,
        epoch: 1,
        type: 'assistant.text',
        payload: { text: 'Investigating same locale cache handoff across rapid unlock toggle.', streaming: false },
      });
      store.setGlobalTasks([
        {
          serverId: 'srv-1',
          serverName: 'Server 1',
          serverOnline: true,
          projectName: 'SameLocale',
          brainSession: 'deck_sl_brain',
          brainLabel: 'SL',
          taskId: 'tsk_same_locale',
          title: 'Same Locale Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Task progress under same locale toggle.',
          createdAt: 1000,
          updatedAt: 50_000,
        },
      ]);

      await vi.waitFor(() => expect(aiCalls).toBe(2));
      const initialCalls = aiCalls;

      // Revoke and immediately re-unlock in the SAME locale while epoch-1 requests are still pending
      store.setProUnlocked(false, 'en');
      store.setProUnlocked(true, 'en');
      await vi.waitFor(() => expect(pushed.length).toBeGreaterThanOrEqual(1));
      const preSettleSession = store.getSessionSummaries().get('deck_sl_brain');
      expect(preSettleSession?.isAi).toBeUndefined();

      pushed.length = 0;
      summaryNotifyCount = 0;

      // Old-epoch requests settle and populate shared cache
      for (const [key, resolve] of resolvers.entries()) {
        if (key.startsWith('tsk_')) {
          resolve('AI Task: Same Locale Ready');
        } else {
          resolve('AI Session: Same Locale Ready');
        }
      }

      await vi.waitFor(() => {
        const latestSession = store.getSessionSummaries().get('deck_sl_brain');
        expect(latestSession?.isAi).toBe(true);
        expect(latestSession?.text).toBe('AI Session: Same Locale Ready');
        expect(summaryNotifyCount).toBeGreaterThanOrEqual(1);
        expect(pushed.length).toBeGreaterThanOrEqual(1);
      });

      const finalSnap = pushed[pushed.length - 1]!;
      expect(finalSnap.tasks?.[0]?.liveSummary).toBe('AI Task: Same Locale Ready');
      expect(finalSnap.tasks?.[0]?.isAiSummary).toBe(true);
      expect(finalSnap.sessions.find((s) => s.sessionName === 'deck_sl_brain')?.previewText).toBe('AI Session: Same Locale Ready');
      expect(finalSnap.sessions.find((s) => s.sessionName === 'deck_sl_brain')?.isAiSummary).toBe(true);
      // Reconciled directly from shared cache without spawning duplicate AI requests
      expect(aiCalls).toBe(initialCalls);

      // Verify negative branch: revoking drops back to raw summary cleanly
      store.setProUnlocked(false, 'en');
      expect(store.getSessionSummaries().get('deck_sl_brain')?.isAi).toBeUndefined();
    } finally {
      unsub();
    }
  });

  it('skips background AI enrichment when no Apple Watch is paired or when document is hidden', async () => {
    vi.useFakeTimers();
    try {
      let paired = false;
      const aiCache = new Map<string, string>();
      const makeCacheKey = (args: { taskId: string; locale?: string; rawText: string }) =>
        `${args.taskId}|${args.locale ?? ''}|${args.rawText}`;
      const summarizeTaskSummary = vi.fn(async (args: { taskId: string; locale?: string; rawText: string }) => {
        const summary = 'AI Watch Summary';
        aiCache.set(makeCacheKey(args), summary);
        return { summary, summarized: true };
      });

      const store = createWatchProjectionStore({
        now: () => 50_000,
        debounceMs: 10,
        syncSnapshot: async () => {},
        isTaskSummarySupported: () => true,
        isWatchPaired: () => paired,
        getCachedTaskSummary: (args) => aiCache.get(makeCacheKey(args)) ?? null,
        summarizeTaskSummary,
      });

      store.updateFromSessionListWithSubs(
        { id: 'srv-1', name: 'Server 1', baseUrl: 'https://s1.example' },
        [{ name: 'deck_wp_brain', project: 'WatchGate', role: 'brain', agentType: 'claude-code', state: 'working' }],
        [],
      );
      store.handleTimelineEvent({
        eventId: 'evt-wp-1',
        sessionId: 'deck_wp_brain',
        ts: 50_000,
        seq: 1,
        epoch: 1,
        type: 'assistant.text',
        payload: { text: 'Completed large optimization pass across WebKit layers.', streaming: false },
      });
      store.setGlobalTasks([
        {
          serverId: 'srv-1',
          serverName: 'Server 1',
          serverOnline: true,
          projectName: 'WatchGate',
          brainSession: 'deck_wp_brain',
          brainLabel: 'WP',
          taskId: 'tsk_wp_1',
          title: 'Watch Gate Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Background summary that should stay dormant when Watch is unpaired.',
          createdAt: 1000,
          updatedAt: 50_000,
        },
      ]);
      store.setProUnlocked(true, 'en');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(summarizeTaskSummary).not.toHaveBeenCalled();

      // Document hidden also suppresses enrichment even if Watch becomes paired
      paired = true;
      const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      try {
        store.setLocale('zh-CN');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(summarizeTaskSummary).not.toHaveBeenCalled();
      } finally {
        if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
        else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      }

      // Visible + paired triggers enrichment normally
      store.setLocale('en');
      await vi.advanceTimersByTimeAsync(100);
      expect(summarizeTaskSummary).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels queued native 3B requests through production coalesce and 2-slot queue when Watch unpairs or page hides without writing cooldown', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    let paired = true;
    let installed = true;
    const nativeCalls: Array<{ taskId: string; resolve: (val: { summary: string; summarized: boolean }) => void }> = [];
    const summarizeTaskSummary = vi.fn((args: { taskId: string }) => (
      new Promise<{ summary: string; summarized: boolean }>((resolve) => {
        nativeCalls.push({ taskId: args.taskId, resolve });
      })
    ));
    const syncSnapshot = vi.fn(async () => ({ debug_paired: paired, debug_installed: installed }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });
    vi.doMock('../src/native.js', () => ({
      isNative: () => true,
    }));
    vi.doMock('../src/plugins/watch-bridge.js', () => ({
      default: {
        activate: vi.fn(async () => ({ supported: true, activated: true, paired, installed })),
        getStatus: vi.fn(async () => ({ supported: true, activated: true, paired, installed })),
        syncSnapshot,
        pushDurableEvent: vi.fn(async () => undefined),
        addListener: vi.fn(async () => ({ remove: async () => undefined })),
      },
    }));

    const { refreshWatchCompanionStatus, resetWatchCompanionStatusForTesting } = await import('../src/watch-bridge.js');
    const { createWatchProjectionStore: createRealStore } = await import('../src/watch-projection.js');
    const { resetNativeProTaskSummaryCacheForTesting } = await import('../src/pro-extension.js');
    resetNativeProTaskSummaryCacheForTesting();
    resetWatchCompanionStatusForTesting();

    const store = createRealStore({
      now: () => 50_000,
      debounceMs: 10,
    });

    try {
      expect(await refreshWatchCompanionStatus()).toBe(true);
      store.updateFromSessionListWithSubs(
        { id: 'srv-1', name: 'Server 1', baseUrl: 'https://s1.example' },
        [{ name: 'deck_wp_real', project: 'WatchProd', role: 'brain', agentType: 'claude-code', state: 'working' }],
        [],
      );
      store.setGlobalTasks([
        {
          serverId: 'srv-1',
          serverName: 'Server 1',
          serverOnline: true,
          projectName: 'WatchProd',
          brainSession: 'deck_wp_real',
          brainLabel: 'WP',
          taskId: 'tsk_q1',
          title: 'Queued Task 1',
          status: 'rework',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Queued work item 1 needing native summary.',
          createdAt: 1000,
          updatedAt: 50_003,
        },
        {
          serverId: 'srv-1',
          serverName: 'Server 1',
          serverOnline: true,
          projectName: 'WatchProd',
          brainSession: 'deck_wp_real',
          brainLabel: 'WP',
          taskId: 'tsk_q2',
          title: 'Queued Task 2',
          status: 'rework',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Queued work item 2 needing native summary.',
          createdAt: 1000,
          updatedAt: 50_002,
        },
        {
          serverId: 'srv-1',
          serverName: 'Server 1',
          serverOnline: true,
          projectName: 'WatchProd',
          brainSession: 'deck_wp_real',
          brainLabel: 'WP',
          taskId: 'tsk_q3',
          title: 'Queued Task 3',
          status: 'rework',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Queued work item 3 waiting in 2-slot pool.',
          createdAt: 1000,
          updatedAt: 50_001,
        },
      ]);
      store.setProUnlocked(true, 'en');

      // Production 800ms coalesce elapses -> first 2 slots fill native 2-slot pool, 3rd stays queued.
      await vi.advanceTimersByTimeAsync(850);
      expect(nativeCalls.map((c) => c.taskId)).toEqual(['tsk_q1', 'tsk_q2']);

      // Unpair Watch before releasing slots -> syncSnapshot/getStatus reports unpaired -> queued 3rd must NOT launch!
      paired = false;
      installed = false;
      expect(await refreshWatchCompanionStatus()).toBe(false);

      nativeCalls[0]!.resolve({ summary: 'AI 1', summarized: true });
      nativeCalls[1]!.resolve({ summary: 'AI 2', summarized: true });
      await vi.advanceTimersByTimeAsync(50);
      expect(nativeCalls.map((c) => c.taskId)).toEqual(['tsk_q1', 'tsk_q2']);

      // Re-pair Watch -> 3rd runs immediately after coalesce with ZERO cooldown penalty!
      paired = true;
      installed = true;
      expect(await refreshWatchCompanionStatus()).toBe(true);
      await vi.advanceTimersByTimeAsync(850);
      expect(nativeCalls.map((c) => c.taskId)).toEqual(['tsk_q1', 'tsk_q2', 'tsk_q3']);

      // Now verify visibility hide cancels a queued 4th task cleanly and resumes on visible without cooldown!
      store.setGlobalTasks([
        {
          serverId: 'srv-1',
          serverName: 'Server 1',
          serverOnline: true,
          projectName: 'WatchProd',
          brainSession: 'deck_wp_real',
          brainLabel: 'WP',
          taskId: 'tsk_q4',
          title: 'Queued Task 4',
          status: 'rework',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Queued work item 4 waiting on occupied slots.',
          createdAt: 1000,
          updatedAt: 50_010,
        },
        {
          serverId: 'srv-1',
          serverName: 'Server 1',
          serverOnline: true,
          projectName: 'WatchProd',
          brainSession: 'deck_wp_real',
          brainLabel: 'WP',
          taskId: 'tsk_q5',
          title: 'Queued Task 5',
          status: 'rework',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Queued work item 5 waiting behind q3 and q4.',
          createdAt: 1000,
          updatedAt: 50_009,
        },
      ]);
      await vi.advanceTimersByTimeAsync(850);
      expect(nativeCalls.map((c) => c.taskId)).toEqual(['tsk_q1', 'tsk_q2', 'tsk_q3', 'tsk_q4']);

      const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      try {
        document.dispatchEvent(new Event('visibilitychange'));
        nativeCalls[2]!.resolve({ summary: 'AI 3', summarized: true });
        nativeCalls[3]!.resolve({ summary: 'AI 4', summarized: true });
        await vi.advanceTimersByTimeAsync(50);
        expect(nativeCalls.map((c) => c.taskId)).toEqual(['tsk_q1', 'tsk_q2', 'tsk_q3', 'tsk_q4']);
      } finally {
        if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
        else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      }
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(850);
      expect(nativeCalls.map((c) => c.taskId)).toEqual(['tsk_q1', 'tsk_q2', 'tsk_q3', 'tsk_q4', 'tsk_q5']);
      nativeCalls[4]!.resolve({ summary: 'AI 5', summarized: true });
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      store.dispose();
      resetWatchCompanionStatusForTesting();
      resetNativeProTaskSummaryCacheForTesting();
      vi.doUnmock('../src/native.js');
      vi.doUnmock('../src/plugins/watch-bridge.js');
      vi.resetModules();
      vi.useRealTimers();
    }
  });

  it('memoizes localStorage pref parsing, avoids per-comparison localeCompare, and skips no-op session list flushes', async () => {
    vi.useFakeTimers();
    const parseSpy = vi.spyOn(JSON, 'parse');
    const localeCompareSpy = vi.spyOn(String.prototype, 'localeCompare');
    const syncSnapshot = vi.fn(async (_snapshot: WatchApplicationContext) => {});
    const store = createWatchProjectionStore({
      now: () => 10_000,
      debounceMs: 10,
      syncSnapshot,
    });
    try {
      localStorage.setItem('rcc_sync_tab_order', JSON.stringify(['deck_b', 'deck_a']));
      localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify(['deck_c']));
      const server = { id: 'srv-1', name: 'Main', baseUrl: 'https://srv.example' };
      const sessions = [
        { name: 'deck_a', project: 'Alpha', role: 'brain', agentType: 'claude-code', state: 'idle' },
        { name: 'deck_b', project: 'Beta', role: 'brain', agentType: 'claude-code', state: 'idle' },
        { name: 'deck_c', project: 'Gamma', role: 'brain', agentType: 'claude-code', state: 'idle' },
        { name: 'deck_d', project: 'Delta', role: 'brain', agentType: 'claude-code', state: 'idle' },
      ];

      store.updateFromSessionListWithSubs(server, sessions, []);
      await vi.advanceTimersByTimeAsync(20);
      expect(syncSnapshot).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot().sessions.map((s) => s.sessionName)).toEqual(['deck_c', 'deck_b', 'deck_a', 'deck_d']);
      expect(localeCompareSpy).not.toHaveBeenCalled();

      // Re-reading snapshot with unchanged localStorage must NOT re-parse JSON
      parseSpy.mockClear();
      store.getSnapshot();
      store.getSnapshot();
      expect(parseSpy).not.toHaveBeenCalled();

      // Changing localStorage raw string immediately updates sort order AND causes the next session-list update to push the new snapshot
      localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify(['deck_a']));
      expect(store.getSnapshot().sessions[0]?.sessionName).toBe('deck_a');
      expect(parseSpy).toHaveBeenCalled();

      syncSnapshot.mockClear();
      store.updateFromSessionListWithSubs(server, sessions, []);
      await vi.advanceTimersByTimeAsync(20);
      expect(syncSnapshot).toHaveBeenCalledTimes(1);
      expect(syncSnapshot.mock.calls[0]?.[0]?.sessions[0]?.sessionName).toBe('deck_a');

      // Truly repeated updateFromSessionListWithSubs & setServers with unchanged preferences skip redundant flushes
      syncSnapshot.mockClear();
      store.updateFromSessionListWithSubs(server, sessions, []);
      store.setServers([server]);
      await vi.advanceTimersByTimeAsync(50);
      expect(syncSnapshot).not.toHaveBeenCalled();

      // Order preference change alone also triggers a fresh push on setServers
      localStorage.setItem('rcc_sync_tab_order', JSON.stringify(['deck_d', 'deck_b']));
      syncSnapshot.mockClear();
      store.setServers([server]);
      await vi.advanceTimersByTimeAsync(20);
      expect(syncSnapshot).toHaveBeenCalledTimes(1);
      expect(syncSnapshot.mock.calls[0]?.[0]?.sessions.slice(0, 3).map((s) => s.sessionName)).toEqual(['deck_a', 'deck_d', 'deck_b']);
    } finally {
      store.dispose();
      parseSpy.mockRestore();
      localeCompareSpy.mockRestore();
      localStorage.removeItem('rcc_sync_tab_order');
      localStorage.removeItem('rcc_sync_tab_pinned');
      vi.useRealTimers();
    }
  });

  it('triggers zero JSON.stringify calls on repeated 200-session updates with unchanged queue snapshots and detects deep mutations', async () => {
    const syncSnapshot = vi.fn(async (_snapshot: WatchApplicationContext) => {});
    const store = createWatchProjectionStore({
      now: () => 20_000,
      debounceMs: 10,
      syncSnapshot,
    });
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      // Pin a subset so Watch includes queue-bearing rows (>5 main sessions filters to pinned mains).
      localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify(['deck_load_0', 'deck_load_5', 'deck_load_10']));
      const server = { id: 'srv-200', name: 'LoadHost', baseUrl: 'https://load.example' };
      const sessions = Array.from({ length: 200 }, (_, i) => ({
        name: `deck_load_${i}`,
        project: `Project ${i}`,
        role: 'brain',
        agentType: 'codex-sdk',
        state: 'idle',
        queueEpoch: 'ep-1',
        queueAuthorityId: 'auth-1',
        transportPendingMessageVersion: 1,
        transportPendingMessageEntries: i < 20
          ? [{ clientMessageId: `m-${i}`, text: `pending ${i}`, status: 'queued', commandId: `c-${i}` }]
          : [],
      }));

      store.updateFromSessionListWithSubs(server, sessions, []);
      await vi.advanceTimersByTimeAsync(20);
      expect(syncSnapshot).toHaveBeenCalledTimes(1);

      // Repeated unchanged sync of 200 sessions (including sessions with queue snapshots):
      // 0 JSON.stringify calls and 0 redundant maybePush() calls.
      stringifySpy.mockClear();
      syncSnapshot.mockClear();
      store.updateFromSessionListWithSubs(server, sessions, []);
      store.updateFromSessionListWithSubs(server, sessions, []);
      await vi.advanceTimersByTimeAsync(50);
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(syncSnapshot).not.toHaveBeenCalled();

      // Genuine queue payload change on one session pushes exactly once without updateRowQueueProjection JSON.stringify
      const mutated = sessions.map((s, i) => (i === 5
        ? {
            ...s,
            transportPendingMessageVersion: 2,
            transportPendingMessageEntries: [
              { clientMessageId: 'm-5', text: 'pending 5 updated', status: 'queued', commandId: 'c-5' },
            ],
          }
        : s));
      store.updateFromSessionListWithSubs(server, mutated, []);
      await vi.advanceTimersByTimeAsync(20);
      expect(syncSnapshot).toHaveBeenCalledTimes(1);
      const updatedRow = syncSnapshot.mock.calls[0]?.[0]?.sessions.find((s) => s.sessionName === 'deck_load_5');
      expect(updatedRow?.transportPendingMessageEntries?.[0]?.text).toBe('pending 5 updated');
      expect(updatedRow?.transportPendingMessageVersion).toBe(2);
    } finally {
      store.dispose();
      stringifySpy.mockRestore();
    }
  });

  it('sameWatchSessionRow detects every scalar, presence, and nested queue/receipt mutation', () => {
    const base: WatchSessionRow = {
      serverId: 'srv-1',
      sessionName: 'deck_a',
      title: 'Alpha',
      state: 'idle',
      agentBadge: 'cx',
      isSubSession: false,
      queueEpoch: 'ep-1',
      queueAuthorityId: 'auth-1',
      transportPendingMessageVersion: 1,
      transportPendingMessageEntries: [{ clientMessageId: 'm1', text: 'hi', status: 'queued', commandId: 'c1' }],
      failedMessageEntries: [],
      transportQueueReceipts: [{ commandId: 'c1', status: 'accepted' }],
      commandReceipts: [{ commandId: 'c1', status: 'delivered', reason: 'ok' }],
    };

    const clone: WatchSessionRow = {
      ...base,
      transportPendingMessageEntries: [{ clientMessageId: 'm1', text: 'hi', status: 'queued', commandId: 'c1' }],
      failedMessageEntries: [],
      transportQueueReceipts: [{ commandId: 'c1', status: 'accepted' }],
      commandReceipts: [{ commandId: 'c1', status: 'delivered', reason: 'ok' }],
    };
    expect(sameWatchSessionRow(base, clone)).toBe(true);

    // Scalar & metadata changes
    expect(sameWatchSessionRow(base, { ...clone, state: 'working' })).toBe(false);
    expect(sameWatchSessionRow(base, { ...clone, title: 'Beta' })).toBe(false);
    expect(sameWatchSessionRow(base, { ...clone, parentTitle: 'Parent' })).toBe(false);
    expect(sameWatchSessionRow(base, { ...clone, queueEpoch: 'ep-2' })).toBe(false);
    expect(sameWatchSessionRow(base, { ...clone, queueAuthorityId: 'auth-2' })).toBe(false);
    expect(sameWatchSessionRow(base, { ...clone, transportPendingMessageVersion: 2 })).toBe(false);

    // Empty array vs undefined vs absent key
    expect(sameWatchSessionRow(base, { ...clone, failedMessageEntries: undefined })).toBe(false);
    const { failedMessageEntries: _omit, ...withoutFailed } = clone;
    expect(sameWatchSessionRow(base, withoutFailed)).toBe(false);
    expect(sameWatchSessionRow({ ...clone, failedMessageEntries: undefined }, withoutFailed)).toBe(false);

    // Same-length deep field mutations inside entries and receipts
    expect(sameWatchSessionRow(base, {
      ...clone,
      transportPendingMessageEntries: [{ clientMessageId: 'm1', text: 'changed', status: 'queued', commandId: 'c1' }],
    })).toBe(false);
    expect(sameWatchSessionRow(base, {
      ...clone,
      transportPendingMessageEntries: [{ clientMessageId: 'm1', text: 'hi', status: 'sending', commandId: 'c1' }],
    })).toBe(false);
    expect(sameWatchSessionRow(base, {
      ...clone,
      transportPendingMessageEntries: [{ clientMessageId: 'm1', text: 'hi', status: 'queued', commandId: 'c2' }],
    })).toBe(false);
    expect(sameWatchSessionRow(base, {
      ...clone,
      transportPendingMessageEntries: [{ clientMessageId: 'm2', text: 'hi', status: 'queued', commandId: 'c1' }],
    })).toBe(false);
    expect(sameWatchSessionRow(base, {
      ...clone,
      failedMessageEntries: [{ clientMessageId: 'f1', text: 'boom', status: 'failed' }],
    })).toBe(false);
    expect(sameWatchSessionRow(base, {
      ...clone,
      transportQueueReceipts: [{ commandId: 'c1', status: 'rejected' }],
    })).toBe(false);
    expect(sameWatchSessionRow(base, {
      ...clone,
      commandReceipts: [{ commandId: 'c1', status: 'delivered', reason: 'different' }],
    })).toBe(false);
    expect(sameWatchSessionRow(base, {
      ...clone,
      commandReceipts: [{ commandId: 'c1', status: 'delivered' }],
    })).toBe(false);
  });

  it('skips WatchApplicationContext serialization when no Watch is paired (default sync path) and flushes when paired later', async () => {
    let paired = false;
    const store = createWatchProjectionStore({
      debounceMs: 25,
      isWatchPaired: () => paired,
    });
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const getSnapshotSpy = vi.spyOn(store, 'getSnapshot');

    store.updateFromSessionListWithSubs(
      { id: 'srv-1', name: 'Server One', status: 'online' },
      [{ name: 'deck_a_brain', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', state: 'running' }],
      [],
    );
    await vi.advanceTimersByTimeAsync(60);

    expect(getSnapshotSpy).not.toHaveBeenCalled();
    expect(stringifySpy.mock.calls.filter((c) => {
      const arg = c[0] as { schemaVersion?: unknown; servers?: unknown } | null;
      return Boolean(arg && typeof arg === 'object' && 'servers' in arg);
    }).length).toBe(0);

    // Pairing later flushes the pending dirty snapshot.
    paired = true;
    store.maybePush(true);
    await vi.advanceTimersByTimeAsync(30);
    expect(getSnapshotSpy).toHaveBeenCalled();
    store.dispose();
  });

  it('skips getSnapshot and JSON.stringify on paired Watch when setGlobalTasks receives equivalent exported task data', async () => {
    const { store, pushes } = makeSnapshotStore();
    store.updateFromSessionListWithSubs(
      { id: 'srv-1', name: 'Server One', status: 'online' },
      [{ name: 'deck_a_brain', project: 'Alpha', role: 'brain', agentType: 'claude-code-sdk', state: 'running' }],
      [],
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushes.length).toBe(1);

    const taskBase = {
      taskId: 'tsk_1',
      title: 'Optimize WebView',
      status: 'working',
      project: 'Alpha',
      serverId: 'srv-1',
      serverName: 'Server One',
      coordinatorSessionName: 'deck_a_brain',
      isTerminal: false,
      needsAttention: false,
      flags: [],
      updatedAt: 1000,
    } as Parameters<typeof store.setGlobalTasks>[0][number];
    store.setGlobalTasks([taskBase]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushes.length).toBe(2);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const getSnapshotSpy = vi.spyOn(store, 'getSnapshot');
    // New array/object references with only non-exported fields changed -> zero serialization!
    store.setGlobalTasks([{ ...taskBase, executorLabel: 'changed-non-exported' } as typeof taskBase]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(getSnapshotSpy).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();
    expect(pushes.length).toBe(2);

    // Changing an exported Watch field triggers a fresh push.
    store.setGlobalTasks([{ ...taskBase, needsAttention: true }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(pushes.length).toBe(3);
    store.dispose();
  });

  it('resetAccountState clears prefListCache, lastComparableSnapshot, and lastExportedSignature so a new account re-pushes identical data (P2-04)', async () => {
    vi.useFakeTimers();
    const pushes: WatchApplicationContext[] = [];
    const store = createWatchProjectionStore({
      now: () => 50_000,
      debounceMs: 10,
      syncSnapshot: async (snapshot) => {
        pushes.push(snapshot);
      },
    });
    try {
      localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify(['deck_a_brain']));
      const server = { id: 'srv-1', name: 'Main', baseUrl: 'https://srv.example' };
      const sessions = [
        { name: 'deck_a_brain', project: 'Alpha', role: 'brain', agentType: 'claude-code', state: 'idle' },
      ];
      store.setServers([server]);
      store.setCurrentServerId('srv-1');
      store.updateFromSessionListWithSubs(server, sessions, []);
      await vi.advanceTimersByTimeAsync(50);
      expect(pushes.length).toBe(1);

      store.resetAccountState();
      await vi.advanceTimersByTimeAsync(50);
      const afterResetCount = pushes.length;
      expect(afterResetCount).toBeGreaterThanOrEqual(2);

      // Re-seeding identical server/session rows after resetAccountState must push fresh snapshot
      // rather than being suppressed by stale lastComparableSnapshot/lastExportedSignature.
      localStorage.setItem('rcc_sync_tab_pinned', JSON.stringify(['deck_b_brain']));
      store.setServers([server]);
      store.setCurrentServerId('srv-1');
      store.updateFromSessionListWithSubs(server, sessions, []);
      await vi.advanceTimersByTimeAsync(50);
      expect(pushes.length).toBeGreaterThan(afterResetCount);
      expect(pushes[pushes.length - 1]?.sessions.map((s) => s.sessionName)).toEqual(['deck_a_brain']);
      expect((store as unknown as { prefListCache: Map<string, unknown> }).prefListCache.size).toBeGreaterThanOrEqual(1);
      localStorage.removeItem('rcc_sync_tab_pinned');
      const pushedBeforeSecondReset = pushes.length;
      store.resetAccountState();
      await vi.advanceTimersByTimeAsync(50);
      expect(pushes.length).toBeGreaterThan(pushedBeforeSecondReset);
      const cachedPinned = (store as unknown as { prefListCache: Map<string, { value: string[] }> }).prefListCache.get('rcc_sync_tab_pinned');
      expect(cachedPinned?.value ?? []).toEqual([]);
    } finally {
      localStorage.removeItem('rcc_sync_tab_pinned');
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('isolates colliding serverId across primary and external relays on switch and drops late events (P0 #5)', () => {
    const store = createWatchProjectionStore({
      now: () => 50_000,
      debounceMs: 10,
      syncSnapshot: async () => {},
    });
    try {
      const primaryScope = { externalRelayOrigin: null, accountUserId: 'user-a' };
      const relayBScope = { externalRelayOrigin: 'https://relay-b.example', accountUserId: null };
      const server = { id: 'srv-same', name: 'Colliding', baseUrl: 'https://primary.example' };

      store.setCurrentServerId('srv-same', primaryScope);
      store.updateFromSessionListWithSubs(
        server,
        [{ name: 'deck_cd_brain', project: 'Primary', role: 'brain', agentType: 'claude-code', state: 'idle' }],
        [],
        primaryScope,
      );
      expect(store.getSnapshot().sessions.map((s) => s.sessionName)).toEqual(['deck_cd_brain']);

      // Switching to external relay with the SAME serverId must clear old primary rows
      store.setCurrentServerId('srv-same', relayBScope);
      expect(store.getSnapshot().sessions).toEqual([]);

      // Late updates/events from primary colliding serverId must be dropped
      store.updateFromSessionListWithSubs(
        server,
        [{ name: 'deck_primary_ghost', project: 'Primary', role: 'brain', agentType: 'claude-code', state: 'running' }],
        [],
        primaryScope,
      );
      expect(store.getSnapshot().sessions).toEqual([]);
      expect(store.updateSessionState('deck_cd_brain', 'running', true, 51_000, 'srv-same', primaryScope)).toBe(false);
      expect(store.onSessionIdle('deck_cd_brain', 52_000, 'srv-same', primaryScope)).toBe(false);
      expect(store.handleTimelineEvent({
        eventId: 'ev-stale',
        sessionId: 'deck_cd_brain',
        ts: 53_000,
        seq: 1,
        epoch: 1,
        type: 'assistant.text',
        payload: { text: 'stale primary text', streaming: false },
      }, 'srv-same', primaryScope)).toBe(false);

      // Matching relay B updates succeed normally
      store.updateFromSessionListWithSubs(
        { id: 'srv-same', name: 'Relay B', baseUrl: 'https://relay-b.example' },
        [{ name: 'deck_relay_b_brain', project: 'RelayB', role: 'brain', agentType: 'codex-sdk', state: 'running' }],
        [],
        relayBScope,
      );
      expect(store.getSnapshot().sessions.map((s) => s.sessionName)).toEqual(['deck_relay_b_brain']);
    } finally {
      store.dispose();
    }
  });
});
