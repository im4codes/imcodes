import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_SNAPSHOT_PATH,
  GLOBAL_TASK_TERMINAL_WINDOW_MS,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
  type GlobalTaskBrainSummary,
  type GlobalTaskBrainTextEvent,
  type GlobalTaskServerFrame,
  type GlobalTaskServerSummary,
  type GlobalTaskSummaryRow,
} from '@shared/global-task-mode.js';
import { SESSION_SEND_DELIVERY_MODES } from '@shared/session-send-delivery.js';
import { registerQuickDataSyncListeners } from '../src/stores/quick-data-sync.js';
import { configure as configureApi, configureApiKey, clearApiKey } from '../src/api.js';
import {
  brainKey,
  clearGlobalTaskModeSessionState,
  clearTaskModeOpenPersistence,
  computeDefaultMutedServerIds,
  formatTaskJumpQuote,
  formatTaskReplyMessage,
  GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY,
  GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY,
  GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
  GlobalTaskModeStore,
  matchesPendingTaskQuoteTarget,
  MAX_RECENT_BRAINS,
  readInitialTaskModeOpen,
  RELOAD_INTENT_STORAGE_KEY,
  resolveQuickDispatchBrains,
  sortGlobalTaskCards,
  sortGlobalTaskServers,
  syncTaskModeOpenPersistence,
  TASK_MODE_OPEN_STORAGE_KEY,
} from '../src/global-task-mode-store.js';

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  private listeners = new Map<string, Set<(ev: any) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: any) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }

  simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.emit('open', {});
  }

  simulateMessage(frame: GlobalTaskServerFrame): void {
    this.emit('message', { data: JSON.stringify(frame) });
  }

  simulateUnexpectedClose(code = 1006): void {
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', { code, reason: 'lost' });
  }

  private emit(type: string, ev: any): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(ev);
    }
  }
}

function makeTask(overrides: Partial<GlobalTaskSummaryRow> = {}): GlobalTaskSummaryRow {
  return {
    serverId: 'srv-1',
    serverName: 'Server 1',
    serverOnline: true,
    projectName: 'imcodes',
    brainSession: 'deck_imcodes_brain',
    brainLabel: 'Main Brain',
    taskId: 'tsk_1',
    title: 'Implement feature',
    status: 'working',
    flags: [],
    round: 1,
    checklist: { total: 4, implemented: 2, audited: 1 },
    createdAt: 1_000,
    updatedAt: 2_000,
    isTerminal: false,
    needsAttention: false,
    ...overrides,
  };
}

function makeBrain(overrides: Partial<GlobalTaskBrainSummary> = {}): GlobalTaskBrainSummary {
  return {
    serverId: 'srv-1',
    serverName: 'Server 1',
    serverOnline: true,
    sessionName: 'deck_imcodes_brain',
    projectName: 'imcodes',
    label: 'Main Brain',
    state: 'idle',
    agentType: 'claude-code',
    ...overrides,
  };
}

describe('global-task-mode-store', () => {
  const OriginalWebSocket = globalThis.WebSocket;
  const OriginalFetch = globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let ticketCount = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    clearGlobalTaskModeSessionState();
    MockWebSocket.instances = [];
    ticketCount = 0;
    configureApi('https://app.im.codes');
    configureApiKey('test-bearer-key');

    fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        ticketCount += 1;
        return new Response(JSON.stringify({ ticket: `ticket-${ticketCount}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/session/send')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ tasks: [], brains: [], servers: [], ts: Date.now() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    clearGlobalTaskModeSessionState();
    clearApiKey();
    vi.useRealTimers();
    globalThis.WebSocket = OriginalWebSocket;
    globalThis.fetch = OriginalFetch;
  });

  it('opens strictly 1 WebSocket connection even across 30+ servers, sends set_filter, and closes on stop()', async () => {
    const store = new GlobalTaskModeStore();
    store.setMutedServerIds(['srv-muted']);

    await store.start();
    await store.start(); // duplicate start must not create another connection
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws = MockWebSocket.instances[0]!;
    expect(ws.url).toBe(`wss://app.im.codes${GLOBAL_TASK_WS_PATH}?ticket=ticket-1`);
    ws.simulateOpen();
    expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: ['srv-muted'],
    });

    const servers: GlobalTaskServerSummary[] = Array.from({ length: 30 }, (_, idx) => ({
      id: `srv-${idx + 1}`,
      name: `Node ${idx + 1}`,
      online: true,
    }));
    const tasks = servers.map((srv, idx) => makeTask({ serverId: srv.id, serverName: srv.name, taskId: `tsk_${idx + 1}` }));
    const brains = servers.map((srv) => makeBrain({ serverId: srv.id, serverName: srv.name }));
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      tasks,
      brains,
      servers,
      ts: 12345,
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(store.getState().servers).toHaveLength(30);
    expect(store.getState().tasks).toHaveLength(30);

    store.stop();
    expect(ws.closeCalls).toHaveLength(1);
    expect(store.getState().connected).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('reconnects with exponential backoff after unexpected disconnect', async () => {
    const store = new GlobalTaskModeStore();
    await store.start();
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;
    ws1.simulateOpen();
    ws1.simulateUnexpectedClose();

    expect(store.getState().connected).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(MockWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await vi.runOnlyPendingTimersAsync();
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;
    expect(ws2.url).toContain('ticket=ticket-2');
    ws2.simulateOpen();
    expect(store.getState().connected).toBe(true);
    store.stop();
  });

  it('merges snapshot, upsert, server_state, mutedServerIds filtering, and deduplicated brain_text', async () => {
    const store = new GlobalTaskModeStore();
    const receivedBrainTexts: GlobalTaskBrainTextEvent[] = [];
    const unsubText = store.subscribeBrainText((ev) => receivedBrainTexts.push(ev));

    await store.start();
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      servers: [
        { id: 'srv-1', name: 'Node 1', online: true },
        { id: 'srv-2', name: 'Node 2', online: true },
      ],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'brain_1', label: 'B1' }),
        makeBrain({ serverId: 'srv-2', sessionName: 'brain_2', label: 'B2' }),
      ],
      tasks: [
        makeTask({ serverId: 'srv-1', taskId: 'tsk_1', status: 'working', updatedAt: 100 }),
        makeTask({ serverId: 'srv-2', taskId: 'tsk_2', status: 'queued', updatedAt: 50 }),
      ],
      ts: 1000,
    });

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({
        serverId: 'srv-1',
        taskId: 'tsk_1',
        status: 'in_audit',
        checklist: { total: 4, implemented: 4, audited: 2 },
        updatedAt: 300,
      }),
    });
    expect(store.getState().tasks.find((t) => t.taskId === 'tsk_1')?.checklist).toEqual({
      total: 4,
      implemented: 4,
      audited: 2,
    });

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SERVER_STATE,
      serverId: 'srv-1',
      online: false,
    });
    expect(store.getState().servers.find((s) => s.id === 'srv-1')?.online).toBe(false);
    expect(store.getState().tasks.find((t) => t.serverId === 'srv-1')?.serverOnline).toBe(false);
    expect(store.getState().brains.find((b) => b.serverId === 'srv-1')?.serverOnline).toBe(false);

    // Brain text delivery + eventId dedup
    const brainEvent: GlobalTaskBrainTextEvent = {
      serverId: 'srv-1',
      serverName: 'Node 1',
      sessionName: 'brain_1',
      projectName: 'imcodes',
      eventId: 'evt-1',
      text: 'Task audit passed cleanly.',
      ts: 400,
    };
    ws.simulateMessage({ type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT, event: brainEvent });
    ws.simulateMessage({ type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT, event: brainEvent });
    expect(receivedBrainTexts).toHaveLength(1);
    expect(store.getLatestBrainText('srv-1', 'brain_1')?.text).toBe('Task audit passed cleanly.');

    // Muting srv-2 filters tasks/brains immediately & sends set_filter to server
    store.setMutedServerIds(['srv-2']);
    expect(store.getState().tasks.some((t) => t.serverId === 'srv-2')).toBe(false);
    expect(store.getState().brains.some((b) => b.serverId === 'srv-2')).toBe(false);
    expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: ['srv-2'],
    });

    // Ignored brain_text for muted srv-2
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
      event: { ...brainEvent, serverId: 'srv-2', sessionName: 'brain_2', eventId: 'evt-muted' },
    });
    expect(receivedBrainTexts).toHaveLength(1);

    // Revocation snapshot (server removed from snapshot.servers) purges cached latestBrainTexts/tasks/brains
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      servers: [{ id: 'srv-2', name: 'Node 2', online: true }],
      brains: [],
      tasks: [],
      ts: 2000,
    });
    expect(store.getLatestBrainText('srv-1', 'brain_1')).toBeUndefined();

    unsubText();
    store.stop();
  });

  it('formats task reply prefixes in zh and en without duplicate wrapping', () => {
    expect(formatTaskReplyMessage('Fix\nBug\r\nTitle', '请继续', 'zh-CN')).toBe(
      '[关于任务「Fix Bug Title」]\n请继续',
    );
    expect(formatTaskReplyMessage('Fix Bug Title', 'Please check logs', 'en-US')).toBe(
      '[Regarding task "Fix Bug Title"]\nPlease check logs',
    );
    const alreadyZh = '[关于任务「Fix Bug Title」]\n请继续';
    expect(formatTaskReplyMessage('Fix Bug Title', alreadyZh, 'zh-CN')).toBe(alreadyZh);
    const alreadyEn = '[Regarding task "Fix Bug Title"]\nCheck';
    expect(formatTaskReplyMessage('Fix Bug Title', alreadyEn, 'en-US')).toBe(alreadyEn);
  });

  it('sorts active cards by priority and terminal cards by updatedAt desc', () => {
    const sorted = sortGlobalTaskCards([
      makeTask({ taskId: 'done_old', status: 'done', isTerminal: true, updatedAt: 100 }),
      makeTask({ taskId: 'done_new', status: 'cancelled', isTerminal: true, updatedAt: 900 }),
      makeTask({ taskId: 'queued', status: 'queued', updatedAt: 800 }),
      makeTask({ taskId: 'passed', status: 'passed', updatedAt: 700 }),
      makeTask({ taskId: 'working_old', status: 'working', updatedAt: 300 }),
      makeTask({ taskId: 'audit_new', status: 'in_audit', updatedAt: 600 }),
      makeTask({ taskId: 'attention', status: 'awaiting_brain_decision', needsAttention: true, updatedAt: 200 }),
    ]);
    expect(sorted.map((t) => t.taskId)).toEqual([
      'attention',
      'audit_new',
      'working_old',
      'passed',
      'queued',
      'done_new',
      'done_old',
    ]);
  });

  it('sends global Brain messages with or without taskTitle and updates recentBrains capped at 8', async () => {
    const store = new GlobalTaskModeStore();
    await store.sendGlobalBrainMessage({
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      text: 'Approve merge',
      taskTitle: 'Global Store',
      locale: 'zh-CN',
      projectName: 'imcodes',
      label: 'A Brain',
    });

    const firstCall = fetchSpy.mock.calls.find((c) => String(c[0]).includes('/api/server/srv-1/session/send'));
    expect(firstCall).toBeDefined();
    const firstBody = JSON.parse(String((firstCall![1] as RequestInit).body));
    expect(firstBody.sessionName).toBe('deck_a_brain');
    expect(firstBody.text).toBe('[关于任务「Global Store」]\nApprove merge');
    expect(firstBody.deliveryMode).toBe(SESSION_SEND_DELIVERY_MODES.APPEND);

    for (let i = 0; i < 10; i++) {
      await store.sendGlobalBrainMessage({
        serverId: `srv-${i}`,
        sessionName: `brain_${i}`,
        text: `Raw dispatch ${i}`,
      });
    }

    const lastCall = fetchSpy.mock.calls.at(-1)!;
    expect(String(lastCall[0])).toContain('/api/server/srv-9/session/send');
    const lastBody = JSON.parse(String((lastCall[1] as RequestInit).body));
    expect(lastBody.text).toBe('Raw dispatch 9');
    expect(lastBody.deliveryMode).toBe(SESSION_SEND_DELIVERY_MODES.APPEND);
    expect(store.getState().recentBrains).toHaveLength(MAX_RECENT_BRAINS);
    expect(store.getState().recentBrains[0]?.sessionName).toBe('brain_9');
  });

  it('rejects blank/whitespace-only messages and trims message text with or without taskTitle in append mode', async () => {
    const store = new GlobalTaskModeStore();
    await expect(store.sendGlobalBrainMessage({
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      text: '   \n\t  ',
    })).rejects.toThrow('message text is required');
    await expect(store.sendGlobalBrainMessage({
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      text: '  ',
      taskTitle: 'Build',
    })).rejects.toThrow('message text is required');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(store.getState().recentBrains).toHaveLength(0);

    await store.sendGlobalBrainMessage({
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      text: '  hello append  ',
    });
    await store.sendGlobalBrainMessage({
      serverId: 'srv-1',
      sessionName: 'deck_a_brain',
      text: '  check logs  ',
      taskTitle: 'Build',
      locale: 'en-US',
    });

    const sendCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/session/send'));
    expect(sendCalls).toHaveLength(2);
    expect(JSON.parse(String((sendCalls[0]![1] as RequestInit).body))).toMatchObject({
      text: 'hello append',
      deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND,
    });
    expect(JSON.parse(String((sendCalls[1]![1] as RequestInit).body))).toMatchObject({
      text: '[Regarding task "Build"]\ncheck logs',
      deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND,
    });
  });

  it('resolves quick dispatch Brains with pinned sessions only, keeping recent metadata and muted exclusion', () => {
    const brains: GlobalTaskBrainSummary[] = [
      makeBrain({ serverId: 'srv-1', sessionName: 'b1', label: 'One', serverOnline: true }),
      makeBrain({ serverId: 'srv-2', sessionName: 'b2', label: 'Two', serverOnline: true }),
      makeBrain({ serverId: 'srv-3', sessionName: 'b3', label: 'Three', serverOnline: false }),
    ];
    const quick = resolveQuickDispatchBrains(
      [
        { serverId: 'srv-2', sessionName: 'b2', label: 'Two' },
        { serverId: 'srv-1', sessionName: 'b1', label: 'One' },
      ],
      [
        { serverId: 'srv-3', sessionName: 'b3', lastUsedAt: 500 },
        { serverId: 'srv-1', sessionName: 'b1', lastUsedAt: 400 },
        { serverId: 'srv-2', sessionName: 'b2', lastUsedAt: 900 },
      ],
      brains,
      ['srv-1'],
    );
    // srv-1 is muted, srv-3 is only recent (unpinned) -> only pinned+unmuted srv-2 appears
    expect(quick.map((item) => ({ s: item.serverId, pinned: item.pinned, recent: item.recent }))).toEqual([
      { s: 'srv-2', pinned: true, recent: true },
    ]);
  });

  it('includes ONLY Tier 0 (serverPinned+sessionPinned) and Tier 1 (sessionPinned) in strict priority order, excluding all unpinned sessions', () => {
    const brains: GlobalTaskBrainSummary[] = [
      // Unpinned server + unpinned session (online, recently used) -> MUST be excluded
      makeBrain({ serverId: 'srv-plain-1', serverName: 'Plain 1', serverOnline: true, sessionName: 's_plain', label: 'Plain' }),
      // Pinned server + unpinned session -> MUST be excluded
      makeBrain({ serverId: 'srv-pin-b', serverName: 'Pinned B', serverOnline: true, sessionName: 's_pin_srv_only', label: 'PinSrvOnly' }),
      // Tier 1: unpinned server + workspace pinned session (same sessionName as Tier 0!)
      makeBrain({ serverId: 'srv-plain-2', serverName: 'Plain 2', serverOnline: true, sessionName: 'deck_shared_brain', label: 'SharedOnPlain' }),
      // Tier 1: unpinned server + task-mode starred session
      makeBrain({ serverId: 'srv-plain-1', serverName: 'Plain 1', serverOnline: true, sessionName: 's_starred_plain', label: 'StarredOnPlain' }),
      // Tier 0: pinned server (offline!) + workspace pinned session -> still stays Tier 0 above online Tier 1
      makeBrain({ serverId: 'srv-pin-b', serverName: 'Pinned B', serverOnline: false, sessionName: 'deck_shared_brain', label: 'SharedOnPinBOffline' }),
      // Tier 0: pinned server + workspace pinned session (online)
      makeBrain({ serverId: 'srv-pin-a', serverName: 'Pinned A', serverOnline: true, sessionName: 's_ws_pin_a', label: 'WsPinA' }),
      // Tier 0: pinned server + task-mode starred session
      makeBrain({ serverId: 'srv-pin-a', serverName: 'Pinned A', serverOnline: true, sessionName: 's_star_pin_a', label: 'StarPinA' }),
      // Muted pinned server -> must still be excluded
      makeBrain({ serverId: 'srv-pin-muted', serverName: 'Pinned Muted', serverOnline: true, sessionName: 's_ws_pin_a', label: 'MutedPin' }),
    ];

    const quick = resolveQuickDispatchBrains(
      [
        { serverId: 'srv-pin-a', sessionName: 's_star_pin_a', label: 'StarPinA' },
        { serverId: 'srv-plain-1', sessionName: 's_starred_plain', label: 'StarredOnPlain' },
      ],
      [
        { serverId: 'srv-plain-1', sessionName: 's_plain', lastUsedAt: 9_000 },
        { serverId: 'srv-pin-b', sessionName: 's_pin_srv_only', lastUsedAt: 8_000 },
        { serverId: 'srv-plain-2', sessionName: 'deck_shared_brain', lastUsedAt: 5_000 },
      ],
      brains,
      ['srv-pin-muted'],
      {
        pinnedServerIds: new Set(['srv-pin-a', 'srv-pin-b', 'srv-pin-muted']),
        pinnedSessionNames: new Set(['deck_shared_brain', 's_ws_pin_a']),
        serverOrder: ['srv-pin-b', 'srv-pin-a', 'srv-plain-2', 'srv-plain-1'],
        tabOrder: ['s_ws_pin_a', 'deck_shared_brain'],
      },
    );

    expect(quick.map((item) => `${item.serverId}:${item.sessionName}`)).toEqual([
      // Tier 0: explicit star first, then online before offline (same recent=0)
      'srv-pin-a:s_star_pin_a',
      'srv-pin-a:s_ws_pin_a',
      'srv-pin-b:deck_shared_brain',
      // Tier 1: explicit star first, then workspace pinned session (recent)
      'srv-plain-1:s_starred_plain',
      'srv-plain-2:deck_shared_brain',
    ]);
    expect(quick[0]).toMatchObject({ serverPinned: true, sessionPinned: true });
    expect(quick[2]).toMatchObject({ serverPinned: true, sessionPinned: true, serverOnline: false });
    expect(quick[3]).toMatchObject({ serverPinned: false, sessionPinned: true });
    expect(quick[4]).toMatchObject({ serverPinned: false, sessionPinned: true });
  });

  it('breaks ties within a tier by star order, lastUsedAt, online, serverOrder, tabOrder, and label', () => {
    const brains: GlobalTaskBrainSummary[] = [
      makeBrain({ serverId: 'srv-b', serverName: 'Zulu', serverOnline: true, sessionName: 'tab-2', label: 'Beta' }),
      makeBrain({ serverId: 'srv-a', serverName: 'Alpha', serverOnline: true, sessionName: 'tab-1', label: 'Alpha' }),
      makeBrain({ serverId: 'srv-a', serverName: 'Alpha', serverOnline: true, sessionName: 'tab-0', label: 'Gamma' }),
    ];

    const quick = resolveQuickDispatchBrains(
      [],
      [],
      brains,
      [],
      {
        pinnedServerIds: new Set(['srv-a', 'srv-b']),
        pinnedSessionNames: new Set(['tab-0', 'tab-1', 'tab-2']),
        serverOrder: ['srv-b', 'srv-a'],
        tabOrder: ['tab-1', 'tab-0'],
      },
    );

    // All Tier 0, unstarred, same lastUsedAt, all online -> serverOrder puts srv-b first, then tabOrder puts tab-1 before tab-0
    expect(quick.map((b) => `${b.serverId}:${b.sessionName}`)).toEqual([
      'srv-b:tab-2',
      'srv-a:tab-1',
      'srv-a:tab-0',
    ]);
  });

  it('sorts servers with pinned servers first (by serverOrder then name), then online-first unpinned servers', () => {
    const servers: GlobalTaskServerSummary[] = [
      { id: 'u-off', name: 'A-Offline', online: false },
      { id: 'u-on-b', name: 'B-Online', online: true },
      { id: 'u-on-a', name: 'A-Online', online: true },
      { id: 'p-off', name: 'Z-PinnedOffline', online: false },
      { id: 'p-on', name: 'M-PinnedOnline', online: true },
    ];

    const sorted = sortGlobalTaskServers(
      servers,
      new Set(['p-off', 'p-on']),
      ['p-off', 'u-on-b'],
    );

    expect(sorted.map((s) => s.id)).toEqual([
      'p-off',
      'p-on',
      'u-on-b',
      'u-on-a',
      'u-off',
    ]);
  });

  it('computes default muted servers from pinnedServerIds, never auto-mutes direct shares (including org_oversight + direct share), and falls back cleanly when none match', () => {
    const servers: GlobalTaskServerSummary[] = [
      { id: 'srv-pin', name: 'Pinned', online: true },
      { id: 'srv-a', name: 'A', online: true },
      { id: 'srv-b', name: 'B', online: false },
      { id: 'srv-org', name: 'Org Oversight', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' },
      { id: 'srv-org-scoped', name: 'Org Scoped', online: true, scope: 'sessions', accessScope: 'org_oversight', shareRole: 'viewer', allowedBrainSessions: ['brain_org'] },
      { id: 'srv-org-mixed-part', name: 'Org Mixed Part', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer', hasDirectShare: true, sessionRoles: { brain_part: 'participant' } },
      { id: 'srv-org-mixed-legacy', name: 'Org Mixed Legacy', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer', sessionRoles: { brain_part: 'participant' } },
      { id: 'srv-org-mixed-view', name: 'Org Mixed View', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer', hasDirectShare: true },
      { id: 'srv-part', name: 'Shared Device', online: true, accessScope: 'server_share', shareRole: 'participant', hasDirectShare: true },
      { id: 'srv-sess', name: 'Shared Project', online: true, scope: 'sessions', accessScope: 'session_share', shareRole: 'participant', hasDirectShare: true, allowedBrainSessions: ['brain_1'] },
      { id: 'srv-view', name: 'Shared Viewer', online: true, accessScope: 'server_share', shareRole: 'viewer', hasDirectShare: true },
    ];

    expect(computeDefaultMutedServerIds(servers, new Set(['srv-pin']))).toEqual(['srv-a', 'srv-b']);
    expect(computeDefaultMutedServerIds(servers, new Set(['srv-pin', 'srv-a', 'srv-b']))).toEqual([]);
    expect(computeDefaultMutedServerIds(servers, new Set())).toEqual([]);
    expect(computeDefaultMutedServerIds(servers, undefined)).toEqual([]);
    expect(computeDefaultMutedServerIds(servers, new Set(['srv-missing']))).toEqual([]);
    expect(computeDefaultMutedServerIds([], new Set(['srv-pin']))).toEqual([]);
  });

  it('applies default muted filter idempotently without writing localStorage and never overwrites explicit user choices', async () => {
    const store = new GlobalTaskModeStore();
    expect(store.hasExplicitMutedServerFilter()).toBe(false);

    await store.start();
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();
    // Consume initial SET_FILTER on open
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: [] },
    ]);

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 1_000,
      servers: [
        { id: 'srv-pin', name: 'Pinned', online: true },
        { id: 'srv-unpin', name: 'Unpinned', online: true },
      ],
      tasks: [
        makeTask({ serverId: 'srv-pin', taskId: 'tsk_pin' }),
        makeTask({ serverId: 'srv-unpin', taskId: 'tsk_unpin' }),
      ],
      brains: [
        makeBrain({ serverId: 'srv-pin', sessionName: 's_pin' }),
        makeBrain({ serverId: 'srv-unpin', sessionName: 's_unpin' }),
      ],
    });

    const listener = vi.fn();
    store.subscribe(listener);

    // First default application mutes unpinned server and syncs SET_FILTER, without touching localStorage
    expect(store.applyDefaultMutedServerIds(['srv-unpin'])).toBe(true);
    expect(store.getState().mutedServerIds).toEqual(['srv-unpin']);
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['tsk_pin']);
    expect(store.getState().brains.map((b) => b.sessionName)).toEqual(['s_pin']);
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)).toBeNull();
    expect(store.hasExplicitMutedServerFilter()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: [] },
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: ['srv-unpin'] },
    ]);

    // Idempotent re-application does not emit or send SET_FILTER
    expect(store.applyDefaultMutedServerIds(['srv-unpin'])).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ws.sent).toHaveLength(2);

    // Explicit user toggle to unmute all persists '[]' and blocks default override
    store.toggleMutedServer('srv-unpin');
    expect(store.hasExplicitMutedServerFilter()).toBe(true);
    expect(store.getState().mutedServerIds).toEqual([]);
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)).toBe('[]');
    expect(store.applyDefaultMutedServerIds(['srv-unpin'])).toBe(false);
    expect(store.getState().mutedServerIds).toEqual([]);

    // clearSessionState resets explicit flag
    store.clearSessionState();
    expect(store.hasExplicitMutedServerFilter()).toBe(false);

    // Pre-existing explicit '[]' in localStorage is respected by fresh store instance
    localStorage.setItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY, '[]');
    const restored = new GlobalTaskModeStore();
    expect(restored.hasExplicitMutedServerFilter()).toBe(true);
    expect(restored.applyDefaultMutedServerIds(['srv-unpin'])).toBe(false);
    expect(restored.getState().mutedServerIds).toEqual([]);
  });

  it('filters out terminal tasks older than 2 days on SNAPSHOT and UPSERT while preserving older active tasks', async () => {
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const store = new GlobalTaskModeStore();
    await store.start();
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      servers: [{ id: 'srv-1', name: 'Node 1', online: true }],
      brains: [],
      tasks: [
        makeTask({ taskId: 'active_5d', status: 'working', isTerminal: false, updatedAt: now - 5 * 24 * 60 * 60 * 1000 }),
        makeTask({ taskId: 'done_boundary', status: 'done', isTerminal: true, updatedAt: now - GLOBAL_TASK_TERMINAL_WINDOW_MS }),
        makeTask({ taskId: 'done_1d', status: 'done', isTerminal: true, updatedAt: now - 24 * 60 * 60 * 1000 }),
        makeTask({ taskId: 'done_stale', status: 'done', isTerminal: true, updatedAt: now - GLOBAL_TASK_TERMINAL_WINDOW_MS - 1 }),
        makeTask({ taskId: 'cancelled_stale', status: 'cancelled', isTerminal: true, updatedAt: now - 3 * 24 * 60 * 60 * 1000 }),
      ],
      ts: now,
    });

    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['active_5d', 'done_1d', 'done_boundary']);

    // Stale terminal UPSERT for an unseen task is ignored
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({
        taskId: 'unseen_stale_done',
        status: 'done',
        isTerminal: true,
        updatedAt: now - GLOBAL_TASK_TERMINAL_WINDOW_MS - 1,
      }),
    });
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['active_5d', 'done_1d', 'done_boundary']);

    // Stale terminal UPSERT closing an active task removes it from state instead of leaving an active ghost
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({
        taskId: 'active_5d',
        status: 'done',
        isTerminal: true,
        updatedAt: now - GLOBAL_TASK_TERMINAL_WINDOW_MS - 1_000,
      }),
    });
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['done_1d', 'done_boundary']);

    // Recent terminal UPSERT is retained
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({
        taskId: 'done_fresh',
        status: 'cancelled',
        isTerminal: true,
        updatedAt: now - 1_000,
      }),
    });
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['done_fresh', 'done_1d', 'done_boundary']);

    store.stop();
  });

  it('delivers global_tasks.notification frames with eventId dedup regardless of Task Mode UI mutedServerIds and refcounts acquire()', async () => {
    const store = new GlobalTaskModeStore();
    const received: unknown[] = [];
    const unsub = store.subscribeNotifications((ev) => received.push(ev));

    const release1 = store.acquire();
    const release2 = store.acquire();
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();

    // Mute srv-2 in Task Mode UI — notification frames for srv-2 still propagate to desktop notifier
    store.setMutedServerIds(['srv-2']);
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.NOTIFICATION,
      event: {
        eventId: 'notif-evt-1',
        title: 'Srv2 · brain',
        body: 'Waiting input',
        notificationType: 'waiting_input',
        serverId: 'srv-2',
        session: 'deck_srv2_brain',
        ts: 5000,
      },
    });
    // Duplicate eventId is dropped
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.NOTIFICATION,
      event: {
        eventId: 'notif-evt-1',
        title: 'Srv2 · brain',
        body: 'Waiting input',
        notificationType: 'waiting_input',
        serverId: 'srv-2',
        session: 'deck_srv2_brain',
        ts: 5000,
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ eventId: 'notif-evt-1', serverId: 'srv-2' });

    // Releasing first consumer keeps connection open; releasing last stops it
    release1();
    expect(ws.closeCalls).toHaveLength(0);
    expect(ws.readyState).toBe(MockWebSocket.OPEN);
    release2();
    expect(ws.closeCalls).toHaveLength(1);
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    unsub();
  });

  it('resolves readable display labels and ignores stale internal session IDs in pinned/recent storage', () => {
    const store = new GlobalTaskModeStore();
    // Stale internal ID stored as label falls back cleanly to projectName / live formatted label
    const resolved = resolveQuickDispatchBrains(
      [
        { serverId: 'srv-1', sessionName: 'deck_cd_brain', label: 'deck_cd_brain', projectName: 'cd' },
        { serverId: 'srv-1', sessionName: 'deck_discord_brain', label: 'discord:1476187408042033309#general', projectName: 'discord-proj' },
      ],
      [],
      [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_cd_brain', label: 'deck_cd_brain', projectName: 'cd' }),
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_discord_brain', label: 'discord:1476187408042033309#general', projectName: 'discord-proj' }),
      ],
      [],
    );
    expect(resolved.find((b) => b.sessionName === 'deck_cd_brain')?.label).toBe('cd');
    expect(resolved.find((b) => b.sessionName === 'deck_discord_brain')?.label).toBe('discord#general');

    store.togglePinnedBrain({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      label: 'deck_cd_brain',
      projectName: 'cd',
    });
    expect(store.getState().pinnedBrains[0]?.label).toBe('cd');

    store.recordRecentBrain({
      serverId: 'srv-1',
      sessionName: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
      label: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
    });
    expect(store.getState().recentBrains[0]?.label).toBeUndefined();

    // Stale internal-only entries with no projectName and no live snapshot must never expose raw IDs
    const staleInternalOnly = resolveQuickDispatchBrains(
      [
        { serverId: 'srv-1', sessionName: 'deck_cd_brain', label: 'deck_cd_brain' },
        { serverId: 'srv-1', sessionName: 'bootmainxowfy6', label: 'bootmainxowfy6' },
        { serverId: 'srv-1', sessionName: 'deck_sub_pair_auto_6ac6fe82aa0aecfc', label: 'deck_sub_pair_auto_6ac6fe82aa0aecfc' },
      ],
      [],
      [],
      [],
    );
    expect(staleInternalOnly.find((b) => b.sessionName === 'deck_cd_brain')?.label).toBe('Brain');
    expect(staleInternalOnly.find((b) => b.sessionName === 'bootmainxowfy6')?.label).toBe('Brain');
    expect(staleInternalOnly.find((b) => b.sessionName === 'deck_sub_pair_auto_6ac6fe82aa0aecfc')?.label).toBe('Worker');
    for (const item of staleInternalOnly) {
      expect(item.label).not.toMatch(/^(deck_|bootmain)/);
    }
  });

  it('syncs pinnedBrains account-wide via LWW user preferences, migrates legacy arrays, and prevents stale GET/out-of-order PUT races', async () => {
    let remotePrefValue: string | null = JSON.stringify({
      v: [{ serverId: 'srv-remote', sessionName: 'deck_remote_brain', label: 'Remote', projectName: 'remote' }],
      t: 5_000,
    });
    const savedPrefPayloads: string[] = [];
    let holdFirstGet: ((value: Response) => void) | null = null;
    let deferFirstGet = false;

    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        ticketCount += 1;
        return new Response(JSON.stringify({ ticket: `ticket-${ticketCount}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/preferences/${GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY}`)) {
        if (method === 'PUT') {
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { value?: string };
          if (typeof parsedBody.value === 'string') {
            remotePrefValue = parsedBody.value;
            savedPrefPayloads.push(parsedBody.value);
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (deferFirstGet) {
          deferFirstGet = false;
          return await new Promise<Response>((resolve) => {
            holdFirstGet = resolve;
          });
        }
        return new Response(JSON.stringify({ value: remotePrefValue }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // 1. Fresh untouched device (and legacy empty [] in localStorage) must adopt server stars, never overwrite with []
    localStorage.setItem(GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY, '[]');
    const store = new GlobalTaskModeStore();
    expect(store.getState().pinnedBrains).toEqual([]);
    await store.start();
    await vi.waitFor(() => {
      expect(store.getState().pinnedBrains).toEqual([
        { serverId: 'srv-remote', sessionName: 'deck_remote_brain', label: 'Remote', projectName: 'remote' },
      ]);
    });
    expect(savedPrefPayloads).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY)!)).toEqual({
      v: [{ serverId: 'srv-remote', sessionName: 'deck_remote_brain', label: 'Remote', projectName: 'remote' }],
      t: 5_000,
    });

    // 2. Focus / online / visibilitychange wakes adopt newer stars added on another device
    remotePrefValue = JSON.stringify({
      v: [
        { serverId: 'srv-remote', sessionName: 'deck_remote_brain', label: 'Remote', projectName: 'remote' },
        { serverId: 'srv-phone', sessionName: 'deck_phone_brain', label: 'Phone', projectName: 'phone' },
      ],
      t: 9_000,
    });
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => {
      expect(store.getState().pinnedBrains).toHaveLength(2);
    });
    expect(store.getState().pinnedBrains[1]?.sessionName).toBe('deck_phone_brain');

    // Cross-tab storage event updates without redundant PUT
    const countBeforeStorage = savedPrefPayloads.length;
    window.dispatchEvent(new StorageEvent('storage', {
      key: GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
      newValue: JSON.stringify({
        v: [{ serverId: 'srv-tab', sessionName: 'deck_tab_brain', label: 'Tab', projectName: 'tab' }],
        t: 10_000,
      }),
    }));
    expect(store.getState().pinnedBrains).toEqual([
      { serverId: 'srv-tab', sessionName: 'deck_tab_brain', label: 'Tab', projectName: 'tab' },
    ]);
    expect(savedPrefPayloads).toHaveLength(countBeforeStorage);

    // 3. stop() detaches lifecycle listeners so subsequent focus/online events do not fetch
    store.stop();
    const fetchCallsAfterStop = fetchSpy.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    expect(fetchSpy.mock.calls.length).toBe(fetchCallsAfterStop);

    // 4. Rapid double-toggling while an earlier GET is in flight must not revert to stale GET response
    vi.setSystemTime(20_000);
    deferFirstGet = true;
    await store.start();
    expect(holdFirstGet).not.toBeNull();
    store.togglePinnedBrain({ serverId: 'srv-fast-1', sessionName: 'deck_fast_1', label: 'Fast1', projectName: 'f1' });
    store.togglePinnedBrain({ serverId: 'srv-fast-2', sessionName: 'deck_fast_2', label: 'Fast2', projectName: 'f2' });

    holdFirstGet!(new Response(JSON.stringify({
      value: JSON.stringify({
        v: [{ serverId: 'srv-stale', sessionName: 'deck_stale', label: 'Stale', projectName: 'stale' }],
        t: 15_000,
      }),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await vi.waitFor(() => {
      expect(savedPrefPayloads.length).toBeGreaterThanOrEqual(2);
    });
    expect(store.getState().pinnedBrains.map((b) => b.sessionName)).toEqual([
      'deck_tab_brain',
      'deck_fast_1',
      'deck_fast_2',
    ]);
    const latestRemote = JSON.parse(remotePrefValue!) as { v: Array<{ sessionName: string }>; t: number };
    expect(latestRemote.v.map((b) => b.sessionName)).toEqual([
      'deck_tab_brain',
      'deck_fast_1',
      'deck_fast_2',
    ]);
    expect(latestRemote.t).toBeGreaterThanOrEqual(20_001);
    store.stop();

    // 5. Legacy non-empty plain-array localStorage data backfills to server when remote is null
    localStorage.setItem(
      GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
      JSON.stringify([{ serverId: 'srv-legacy', sessionName: 'deck_legacy_brain', label: 'Legacy', projectName: 'legacy' }]),
    );
    remotePrefValue = null;
    savedPrefPayloads.length = 0;
    const legacyStore = new GlobalTaskModeStore();
    expect(legacyStore.getState().pinnedBrains).toEqual([
      { serverId: 'srv-legacy', sessionName: 'deck_legacy_brain', label: 'Legacy', projectName: 'legacy' },
    ]);
    await legacyStore.start();
    await vi.waitFor(() => {
      expect(savedPrefPayloads).toHaveLength(1);
    });
    expect(JSON.parse(savedPrefPayloads[0]!)).toEqual({
      v: [{ serverId: 'srv-legacy', sessionName: 'deck_legacy_brain', label: 'Legacy', projectName: 'legacy' }],
      t: 1,
    });
    legacyStore.stop();
  });
});

describe('task mode open-state persistence', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sessionStorage.clear();
    localStorage.clear();
  });

  it('restores via sessionStorage or reload-intent on standard browser without polluting localStorage across tabs', () => {
    expect(readInitialTaskModeOpen()).toBe(false);

    syncTaskModeOpenPersistence(true);
    expect(sessionStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBe('1');
    // Standard multi-tab browser must not set localStorage so new tabs stay on Workspace
    expect(localStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBeNull();
    expect(readInitialTaskModeOpen()).toBe(true);

    // Even if localStorage somehow had '1', another browser tab with fresh sessionStorage ignores it
    sessionStorage.clear();
    localStorage.setItem(TASK_MODE_OPEN_STORAGE_KEY, '1');
    expect(readInitialTaskModeOpen()).toBe(false);

    // Reload intent JSON restores open state
    localStorage.clear();
    sessionStorage.setItem(RELOAD_INTENT_STORAGE_KEY, JSON.stringify({ serverId: 'srv-1', showTaskMode: true }));
    expect(readInitialTaskModeOpen()).toBe(true);

    // Clearing removes task mode key and clears showTaskMode from reload-intent while keeping serverId
    clearTaskModeOpenPersistence();
    expect(sessionStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(sessionStorage.getItem(RELOAD_INTENT_STORAGE_KEY)!)).toEqual({ serverId: 'srv-1' });
    expect(readInitialTaskModeOpen()).toBe(false);
  });

  it('persists and restores via localStorage on Capacitor native and Electron pc-app cold starts', () => {
    // Capacitor native
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    syncTaskModeOpenPersistence(true);
    expect(localStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBe('1');
    sessionStorage.clear();
    expect(readInitialTaskModeOpen()).toBe(true);
    clearTaskModeOpenPersistence();
    expect(localStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBeNull();
    expect(readInitialTaskModeOpen()).toBe(false);

    // Electron pc-app
    vi.unstubAllGlobals();
    vi.stubGlobal('__IMCODES_PC_APP__', { isElectron: true });
    syncTaskModeOpenPersistence(true);
    expect(localStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBe('1');
    sessionStorage.clear();
    expect(readInitialTaskModeOpen()).toBe(true);
    syncTaskModeOpenPersistence(false);
    expect(localStorage.getItem(TASK_MODE_OPEN_STORAGE_KEY)).toBeNull();
  });

  it('yields on explicit shared routes and degrades gracefully when Web Storage throws', () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    syncTaskModeOpenPersistence(true);
    expect(readInitialTaskModeOpen({ isSharedRoute: true })).toBe(false);

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });

    expect(() => syncTaskModeOpenPersistence(true)).not.toThrow();
    expect(() => clearTaskModeOpenPersistence()).not.toThrow();
    expect(readInitialTaskModeOpen()).toBe(false);
  });

  it('formats and targets task-jump quotes across servers cleanly', () => {
    expect(formatTaskJumpQuote('Fix\nlogin\r\nretry', 'zh-CN')).toBe('[关于任务「Fix login retry」]');
    expect(formatTaskJumpQuote('Fix\nlogin', 'en-US')).toBe('[Regarding task "Fix login"]');
    expect(formatTaskJumpQuote('   ', 'zh-CN')).toBe('');
    expect(formatTaskReplyMessage('Fix login', 'Start check', 'en-US')).toBe('[Regarding task "Fix login"]\nStart check');

    const pending = {
      serverId: 'srv-2',
      sessionName: 'deck_sub_brain2',
      quote: '[Regarding task "Cross server"]',
      nonce: 4,
    };
    expect(matchesPendingTaskQuoteTarget(pending, 'srv-1', 'deck_sub_brain2')).toBe(false);
    expect(matchesPendingTaskQuoteTarget(pending, 'srv-2', 'deck_sub_brain2')).toBe(true);
    expect(matchesPendingTaskQuoteTarget(pending, 'srv-2', 'deck_sub_other', 'brain2')).toBe(true);
    expect(matchesPendingTaskQuoteTarget(pending, 'srv-2', 'deck_other')).toBe(false);
  });

  it('persists mutedProjectKeys, toggles department groups, clears on logout, and respects muted projects & share roles in quick dispatch', () => {
    const store = new GlobalTaskModeStore();
    const s1: GlobalTaskServerSummary = {
      id: 'srv-grp-1',
      name: 'Eng Node 1',
      online: true,
      accessScope: 'org_oversight',
      shareRole: 'viewer',
      groupId: 'grp-eng',
      groupName: 'Engineering',
    };
    const s2: GlobalTaskServerSummary = {
      id: 'srv-grp-2',
      name: 'Eng Node 2',
      online: true,
      accessScope: 'server_share',
      shareRole: 'participant',
      groupId: 'grp-eng',
      groupName: 'Engineering',
    };
    // Exercise public store snapshot path cleanly
    (store as any).applySnapshot({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 5_000,
      servers: [s1, s2],
      brains: [
        {
          serverId: 'srv-grp-1',
          serverName: 'Eng Node 1',
          serverOnline: true,
          sessionName: 'deck_a_brain',
          projectName: 'alpha',
          label: 'Alpha',
          state: 'idle',
          agentType: 'claude-code',
          accessScope: 'org_oversight',
          shareRole: 'viewer',
          groupId: 'grp-eng',
          groupName: 'Engineering',
        },
        {
          serverId: 'srv-grp-2',
          serverName: 'Eng Node 2',
          serverOnline: true,
          sessionName: 'deck_b_brain',
          projectName: 'beta',
          label: 'Beta',
          state: 'idle',
          agentType: 'claude-code',
          accessScope: 'server_share',
          shareRole: 'participant',
          groupId: 'grp-eng',
          groupName: 'Engineering',
        },
      ],
      tasks: [],
    });

    const mutedProjKey = brainKey('srv-grp-1', 'deck_a_brain');
    store.toggleMutedProject(mutedProjKey);
    expect(store.getState().mutedProjectKeys).toEqual([mutedProjKey]);
    expect(JSON.parse(localStorage.getItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY)!)).toEqual([mutedProjKey]);

    const reloaded = new GlobalTaskModeStore();
    expect(reloaded.getState().mutedProjectKeys).toEqual([mutedProjKey]);

    const quick = resolveQuickDispatchBrains(
      [
        { serverId: 'srv-grp-1', sessionName: 'deck_a_brain', label: 'Alpha', projectName: 'alpha' },
        { serverId: 'srv-grp-2', sessionName: 'deck_b_brain', label: 'Beta', projectName: 'beta' },
      ],
      [],
      store.getState().brains,
      [],
      undefined,
      store.getState().mutedProjectKeys,
    );
    expect(quick.map((b) => b.sessionName)).toEqual(['deck_b_brain']);
    expect(quick[0]?.shareRole).toBe('participant');
    expect(quick[0]?.groupId).toBe('grp-eng');

    // Toggle entire department group off then on
    store.toggleMutedGroup('grp-eng');
    expect(store.getState().mutedServerIds.sort()).toEqual(['srv-grp-1', 'srv-grp-2']);
    store.toggleMutedGroup('grp-eng');
    expect(store.getState().mutedServerIds).toEqual([]);

    store.clearSessionState();
    expect(store.getState().mutedProjectKeys).toEqual([]);
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY)).toBeNull();
  });

  it('cascades group filters from a virtual root across three levels, without touching unrelated or cyclic groups', () => {
    const store = new GlobalTaskModeStore();
    const servers = [
      { id: 'mid-server', groupId: 'mid', parentGroupId: 'root', parentGroupName: 'Root' },
      { id: 'leaf-server', groupId: 'leaf', parentGroupId: 'mid' },
      { id: 'deep-server', groupId: 'deep', parentGroupId: 'leaf' },
      { id: 'unrelated', groupId: 'flat' },
      { id: 'cycle-a', groupId: 'a', parentGroupId: 'b' },
      { id: 'cycle-b', groupId: 'b', parentGroupId: 'a' },
      { id: 'self-cycle', groupId: 'self', parentGroupId: 'self' },
    ].map((server) => ({ ...server, name: server.id, online: true }));
    (store as any).applySnapshot({ servers, brains: [], tasks: [] });

    store.toggleMutedServer('deep-server');
    store.toggleMutedGroup('root');
    expect(store.getState().mutedServerIds).toEqual([]);
    store.toggleMutedGroup('root');
    expect(new Set(store.getState().mutedServerIds)).toEqual(new Set(['mid-server', 'leaf-server', 'deep-server']));
    store.toggleMutedGroup('leaf');
    expect(store.getState().mutedServerIds).toEqual(['mid-server']);
    store.toggleMutedGroup('a');
    store.toggleMutedGroup('self');
    expect(new Set(store.getState().mutedServerIds)).toEqual(new Set(['mid-server', 'cycle-a', 'self-cycle']));
  });

  it('prunes latestBrainTexts, rejects stale BRAIN_TEXT, and excludes pinned brains when a session is revoked on the same server (P0-4)', async () => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'tok-p04' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const store = new GlobalTaskModeStore();
    const release = store.acquire();
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();

    store.togglePinnedBrain({ serverId: 'srv-1', sessionName: 'deck_proj_b', label: 'ProjB', projectName: 'projB' });
    store.togglePinnedBrain({ serverId: 'srv-1', sessionName: 'deck_proj_a', label: 'ProjA', projectName: 'projA' });

    const now = Date.now();
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: now,
      servers: [{ id: 'srv-1', name: 'Host 1', online: true, accessScope: 'server_share', shareRole: 'participant' }],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_proj_a', label: 'ProjA', projectName: 'projA', shareRole: 'participant' }),
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_proj_b', label: 'ProjB', projectName: 'projB', shareRole: 'participant' }),
      ],
      tasks: [],
    });
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
      event: { serverId: 'srv-1', serverName: 'Host 1', sessionName: 'deck_proj_a', projectName: 'projA', eventId: 'evt-a-1', text: 'Allowed text', ts: now },
    });
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
      event: { serverId: 'srv-1', serverName: 'Host 1', sessionName: 'deck_proj_b', projectName: 'projB', eventId: 'evt-b-1', text: 'Secret projB text', ts: now },
    });
    expect(Object.keys(store.getState().latestBrainTexts).sort()).toEqual([
      brainKey('srv-1', 'deck_proj_a'),
      brainKey('srv-1', 'deck_proj_b'),
    ]);

    // Narrow access on the SAME srv-1 from full -> sessions keeping ONLY deck_proj_a
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: now + 1000,
      servers: [{ id: 'srv-1', name: 'Host 1', online: true, accessScope: 'session_share', shareRole: 'participant' }],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_proj_a', label: 'ProjA', projectName: 'projA', accessScope: 'session_share', shareRole: 'participant' }),
      ],
      tasks: [],
    });

    expect(Object.keys(store.getState().latestBrainTexts)).toEqual([brainKey('srv-1', 'deck_proj_a')]);
    // Late BRAIN_TEXT for revoked deck_proj_b MUST be dropped
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
      event: { serverId: 'srv-1', serverName: 'Host 1', sessionName: 'deck_proj_b', projectName: 'projB', eventId: 'evt-b-late', text: 'Late secret', ts: now + 2000 },
    });
    expect(store.getState().latestBrainTexts[brainKey('srv-1', 'deck_proj_b')]).toBeUndefined();

    // Pinned deck_proj_b must be omitted from resolveQuickDispatchBrains!
    const quick = resolveQuickDispatchBrains(
      store.getState().pinnedBrains,
      [],
      store.getState().brains,
      store.getState().mutedServerIds,
      { servers: store.getState().servers },
      store.getState().mutedProjectKeys,
    );
    expect(quick.map((q) => q.sessionName)).toEqual(['deck_proj_a']);
    release();
    vi.unstubAllGlobals();
  });

  it('partitions mutedServerIds and mutedProjectKeys per userId+baseUrl and preserves them across logout/account-switch while migrating legacy keys (P0-6)', () => {
    localStorage.setItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY, JSON.stringify(['legacy-srv']));
    localStorage.setItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY, JSON.stringify(['legacy-srv:legacy-proj']));

    const store = new GlobalTaskModeStore();
    // Account A on base1 migrates legacy keys once and customizes filters
    store.setAuthScope({ userId: 'user-A', baseUrl: 'https://cloud.a.test/' }, { sync: false });
    expect(store.getState().mutedServerIds).toEqual(['legacy-srv']);
    expect(store.getState().mutedProjectKeys).toEqual(['legacy-srv:legacy-proj']);
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)).toBeNull();

    store.setMutedServerIds(['srv-A']);
    store.setMutedProjectKeys(['srv-A:projA']);

    // Logout -> clearSessionState wipes in-memory state WITHOUT erasing user-A's scoped storage
    store.clearSessionState();
    expect(store.getState().mutedServerIds).toEqual([]);
    expect(store.getState().mutedProjectKeys).toEqual([]);

    // Login Account B on same server -> isolated clean state
    store.setAuthScope({ userId: 'user-B', baseUrl: 'https://cloud.a.test' }, { sync: false });
    expect(store.getState().mutedServerIds).toEqual([]);
    expect(store.getState().mutedProjectKeys).toEqual([]);
    store.setMutedServerIds(['srv-B']);
    store.setMutedProjectKeys(['srv-B:projB']);

    // Login Account A on a DIFFERENT server -> isolated by baseUrl origin
    store.clearSessionState();
    store.setAuthScope({ userId: 'user-A', baseUrl: 'https://other.b.test' }, { sync: false });
    expect(store.getState().mutedServerIds).toEqual([]);

    // Switch back to Account A on original server -> Account A's exact filters return!
    store.clearSessionState();
    store.setAuthScope({ userId: 'user-A', baseUrl: 'https://cloud.a.test' }, { sync: false });
    expect(store.getState().mutedServerIds).toEqual(['srv-A']);
    expect(store.getState().mutedProjectKeys).toEqual(['srv-A:projA']);
  });

  it('drops out-of-scope UPSERT alongside BRAIN_TEXT while keeping pinnedBrains preferences and owner/allowed UPSERTs (R3 P0-2)', async () => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'tok-p02-upsert' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const store = new GlobalTaskModeStore();
    configureApi('https://app.im.codes');
    configureApiKey('test-bearer-key');
    store.togglePinnedBrain({ serverId: 'srv-1', sessionName: 'deck_proj_b', label: 'ProjB', projectName: 'projB' });
    const release = store.acquire();
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();

    const now = Date.now();
    // Narrowed to session_share with ONLY deck_proj_a; full owner server srv-owner keeps owner access
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: now,
      servers: [
        { id: 'srv-1', name: 'Shared Host', online: true, accessScope: 'session_share', shareRole: 'participant' },
        { id: 'srv-owner', name: 'Owner Host', online: true, accessScope: 'owner', shareRole: 'owner' },
      ],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_proj_a', label: 'ProjA', projectName: 'projA', accessScope: 'session_share', shareRole: 'participant' }),
      ],
      tasks: [],
    });

    // Negative controls: UPSERT for revoked deck_proj_b on srv-1 AND unknown server srv-revoked are DROPPED
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({ serverId: 'srv-1', brainSession: 'deck_proj_b', taskId: 'tsk_revoked_b' }),
    });
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({ serverId: 'srv-revoked', brainSession: 'deck_any', taskId: 'tsk_revoked_srv' }),
    });
    expect(store.getState().tasks).toEqual([]);

    // Positive controls: allowed session_share UPSERT and owner UPSERT apply; pinnedBrains preference stays intact
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({ serverId: 'srv-1', brainSession: 'deck_proj_a', taskId: 'tsk_allowed_a' }),
    });
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({ serverId: 'srv-owner', brainSession: 'deck_new_own', taskId: 'tsk_owner_new' }),
    });
    expect(store.getState().tasks.map((t) => t.taskId).sort()).toEqual(['tsk_allowed_a', 'tsk_owner_new']);
    expect(store.getState().pinnedBrains.map((p) => p.sessionName)).toEqual(['deck_proj_b']);
    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('falls back to fenced HTTP snapshot when WS is closed or send throws and rejects out-of-order HTTP stats (R3 P0-3)', async () => {
    MockWebSocket.instances = [];
    configureApi('https://app.im.codes');
    configureApiKey('test-bearer-key');
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    let resolveReq1!: (res: Response) => void;
    let resolveReq2!: (res: Response) => void;
    let resolveReq3!: (res: Response) => void;
    const requestedUrls: string[] = [];
    const abortedSignals: boolean[] = [];
    let callIdx = 0;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return Promise.resolve(new Response(JSON.stringify({ ticket: 'tok-p03-http' }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (url.includes(GLOBAL_TASK_SNAPSHOT_PATH)) {
        requestedUrls.push(url);
        const idx = ++callIdx;
        const idxZero = idx - 1;
        abortedSignals[idxZero] = false;
        init?.signal?.addEventListener('abort', () => { abortedSignals[idxZero] = true; });
        return new Promise<Response>((resolve) => {
          if (idx === 1) resolveReq1 = resolve;
          else if (idx === 2) resolveReq2 = resolve;
          else resolveReq3 = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }));
    }));

    const store = new GlobalTaskModeStore();
    const release = store.acquire();
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();
    // Force WS send failure on filter mutation to test out-of-order HTTP fallback
    ws.send = () => { throw new Error('ws send failed'); };

    const projB = brainKey('srv-1', 'deck_b');
    const projC = brainKey('srv-1', 'deck_c');
    // Toggle 1 -> wait until HTTP request 1 is in-flight over fetch, then immediately Toggle 2 -> aborts req1!
    store.setMutedProjectKeys([projB]);
    await vi.waitFor(() => expect(requestedUrls.length).toBe(1));
    store.setMutedProjectKeys([projB, projC]);

    await vi.waitFor(() => expect(requestedUrls.length).toBe(2));
    expect(abortedSignals[0]).toBe(true);

    // Response 2 (newer filter) arrives FIRST with authoritative stats h24=4
    resolveReq2(new Response(JSON.stringify({
      ts: 2_000,
      servers: [{ id: 'srv-1', name: 'Host 1', online: true }],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_a', label: 'A', projectName: 'a' }),
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_b', label: 'B', projectName: 'b' }),
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_c', label: 'C', projectName: 'c' }),
      ],
      tasks: [makeTask({ serverId: 'srv-1', brainSession: 'deck_a', taskId: 'tsk_new_filter' })],
      stats: {
        h24: { completedCount: 4, avgDurationMs: 12_000 },
        h48: { completedCount: 4, avgDurationMs: 12_000 },
        w1: { completedCount: 8, avgDurationMs: 12_000 },
        m1: { completedCount: 16, avgDurationMs: 12_000 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await vi.waitFor(() => expect(store.getState().stats?.h24.completedCount).toBe(4));

    // Late Response 1 (stale filter) arrives OUT OF ORDER with stats h24=99 -> MUST be rejected!
    resolveReq1(new Response(JSON.stringify({
      ts: 1_000,
      servers: [{ id: 'srv-1', name: 'Host 1', online: true }],
      brains: [],
      tasks: [makeTask({ serverId: 'srv-1', brainSession: 'deck_c', taskId: 'tsk_stale_filter' })],
      stats: {
        h24: { completedCount: 99, avgDurationMs: 99_000 },
        h48: { completedCount: 99, avgDurationMs: 99_000 },
        w1: { completedCount: 99, avgDurationMs: 99_000 },
        m1: { completedCount: 99, avgDurationMs: 99_000 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await new Promise((r) => setTimeout(r, 20));
    expect(store.getState().stats?.h24.completedCount).toBe(4);
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['tsk_new_filter']);
    // Closed-WS toggle also falls back to HTTP snapshot & ignores late HTTP after WS reconnect snapshot
    ws.simulateUnexpectedClose();
    store.setMutedProjectKeys([projB]);
    await vi.waitFor(() => expect(requestedUrls.length).toBe(3));
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(2), { timeout: 3_000 });
    const ws2 = MockWebSocket.instances[1]!;
    ws2.simulateOpen();
    ws2.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 3_000,
      servers: [{ id: 'srv-1', name: 'Host 1', online: true }],
      brains: [makeBrain({ serverId: 'srv-1', sessionName: 'deck_a', label: 'A', projectName: 'a' })],
      tasks: [makeTask({ serverId: 'srv-1', brainSession: 'deck_a', taskId: 'tsk_ws_won' })],
      stats: {
        h24: { completedCount: 7, avgDurationMs: 5_000 },
        h48: { completedCount: 7, avgDurationMs: 5_000 },
        w1: { completedCount: 7, avgDurationMs: 5_000 },
        m1: { completedCount: 7, avgDurationMs: 5_000 },
      },
    });
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['tsk_ws_won']);
    expect(store.getState().stats?.h24.completedCount).toBe(7);
    resolveReq3(new Response(JSON.stringify({
      ts: 2_500,
      servers: [{ id: 'srv-1', name: 'Host 1', online: true }],
      brains: [],
      tasks: [makeTask({ serverId: 'srv-1', brainSession: 'deck_a', taskId: 'tsk_late_http' })],
      stats: {
        h24: { completedCount: 88, avgDurationMs: 88_000 },
        h48: { completedCount: 88, avgDurationMs: 88_000 },
        w1: { completedCount: 88, avgDurationMs: 88_000 },
        m1: { completedCount: 88, avgDurationMs: 88_000 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['tsk_ws_won']);
    expect(store.getState().stats?.h24.completedCount).toBe(7);

    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('distinguishes full vs session-scoped org_oversight on events, cache pruning, and quick dispatch while preserving viewer role (R4 P0-2)', async () => {
    MockWebSocket.instances = [];
    configureApi('https://app.im.codes');
    configureApiKey('test-bearer-key');
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(
      new Response(JSON.stringify({ ticket: 'tok-p02-org' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    )));
    const store = new GlobalTaskModeStore();
    await store.start();
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 1_000,
      servers: [
        { id: 'srv-org-full', name: 'Org Full', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' },
        { id: 'srv-org-scoped', name: 'Org Scoped', online: true, scope: 'sessions', accessScope: 'org_oversight', shareRole: 'viewer' },
        { id: 'srv-org-legacy', name: 'Org Legacy', online: true, accessScope: 'org_oversight', shareRole: 'viewer' },
      ],
      brains: [
        makeBrain({ serverId: 'srv-org-full', sessionName: 'deck_known_full', label: 'Known Full', accessScope: 'org_oversight', shareRole: 'viewer' }),
        makeBrain({ serverId: 'srv-org-scoped', sessionName: 'deck_known_scoped', label: 'Known Scoped', accessScope: 'org_oversight', shareRole: 'viewer' }),
        makeBrain({ serverId: 'srv-org-legacy', sessionName: 'deck_known_legacy', label: 'Known Legacy', accessScope: 'org_oversight', shareRole: 'viewer' }),
      ],
      tasks: [],
    });

    // Post-snapshot events for newly created brains:
    // Positive: full org_oversight accepts new brain UPSERT + BRAIN_TEXT
    // Negative: scoped org_oversight & legacy org_oversight (omitted scope) reject unseen brain events
    for (const [srvId, sessName, tid, evtId] of [
      ['srv-org-full', 'deck_new_full', 'tsk_new_full', 'evt_new_full'],
      ['srv-org-scoped', 'deck_new_scoped', 'tsk_new_scoped', 'evt_new_scoped'],
      ['srv-org-legacy', 'deck_new_legacy', 'tsk_new_legacy', 'evt_new_legacy'],
    ] as const) {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: makeTask({
          serverId: srvId,
          brainSession: sessName,
          taskId: tid,
          accessScope: 'org_oversight',
          shareRole: 'viewer',
        }),
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: srvId,
          serverName: srvId,
          sessionName: sessName,
          eventId: evtId,
          text: `msg ${srvId}`,
          ts: 2_000,
        },
      });
    }

    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['tsk_new_full']);
    expect(store.getLatestBrainText('srv-org-full', 'deck_new_full')?.text).toBe('msg srv-org-full');
    expect(store.getLatestBrainText('srv-org-scoped', 'deck_new_scoped')).toBeUndefined();
    expect(store.getLatestBrainText('srv-org-legacy', 'deck_new_legacy')).toBeUndefined();

    // Viewer role remains non-sendable in quick dispatch
    const quick = resolveQuickDispatchBrains(
      [{ serverId: 'srv-org-full', sessionName: 'deck_known_full', label: 'Known Full' }],
      [],
      store.getState().brains,
      [],
      { servers: store.getState().servers },
      [],
    );
    expect(quick).toEqual([]);

    // Cache pruning on next snapshot keeps authorized full-scope brain text once listed and excludes revoked/unseen scoped brains
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 3_000,
      servers: [
        { id: 'srv-org-full', name: 'Org Full', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' },
        { id: 'srv-org-scoped', name: 'Org Scoped', online: true, scope: 'sessions', accessScope: 'org_oversight', shareRole: 'viewer' },
      ],
      brains: [
        makeBrain({ serverId: 'srv-org-full', sessionName: 'deck_new_full', label: 'New Full', accessScope: 'org_oversight', shareRole: 'viewer' }),
        makeBrain({ serverId: 'srv-org-scoped', sessionName: 'deck_known_scoped', label: 'Known Scoped', accessScope: 'org_oversight', shareRole: 'viewer' }),
      ],
      tasks: [],
    });
    expect(store.getLatestBrainText('srv-org-full', 'deck_new_full')?.text).toBe('msg srv-org-full');
    expect(store.getLatestBrainText('srv-org-scoped', 'deck_new_scoped')).toBeUndefined();
    expect(store.getLatestBrainText('srv-org-legacy', 'deck_new_legacy')).toBeUndefined();

    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('prevents unconfirmed initial WS snapshot from overwriting filtered stats or aborting matching HTTP fallback when SET_FILTER fails on reconnect (R4 P0-3)', async () => {
    MockWebSocket.instances = [];
    configureApi('https://app.im.codes');
    configureApiKey('test-bearer-key');
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);

    const httpUrls: string[] = [];
    const aborted: boolean[] = [];
    const resolvers: Array<(res: Response) => void> = [];

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return Promise.resolve(new Response(JSON.stringify({ ticket: 'tok-r4-p03' }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (url.includes(GLOBAL_TASK_SNAPSHOT_PATH)) {
        httpUrls.push(url);
        const idx = httpUrls.length - 1;
        aborted[idx] = false;
        init?.signal?.addEventListener('abort', () => { aborted[idx] = true; });
        return new Promise<Response>((resolve) => {
          resolvers[idx] = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }));
    }));

    const store = new GlobalTaskModeStore();
    store.setMutedServerIds(['srv-2']);
    const release = store.acquire();
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws1 = MockWebSocket.instances[0]!;
    ws1.simulateOpen();
    ws1.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 1_000,
      filterConfirmed: true,
      appliedFilter: { mutedServerIds: ['srv-2'], mutedProjectKeys: [] },
      servers: [
        { id: 'srv-1', name: 'Host 1', online: true },
        { id: 'srv-2', name: 'Host 2', online: true },
      ],
      brains: [makeBrain({ serverId: 'srv-1', sessionName: 'deck_a' })],
      tasks: [
        makeTask({
          serverId: 'srv-1',
          brainSession: 'deck_a',
          taskId: 'tsk_initial_filtered',
          scheduling: { dependsOn: ['tsk_dep_same'], dependencyTitles: { tsk_dep_same: 'Same ACL Dep' } },
        }),
      ],
      stats: {
        h24: { completedCount: 4, avgDurationMs: 10_000 },
        h48: { completedCount: 4, avgDurationMs: 10_000 },
        w1: { completedCount: 4, avgDurationMs: 10_000 },
        m1: { completedCount: 4, avgDurationMs: 10_000 },
      },
    });
    expect(store.getState().stats?.h24.completedCount).toBe(4);

    // Disconnect and reconnect; first SET_FILTER on open fails -> unified fallback starts HTTP request!
    ws1.simulateUnexpectedClose();
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(2), { timeout: 3_000 });
    const ws2 = MockWebSocket.instances[1]!;
    ws2.send = () => { throw new Error('reconnect set_filter send failed'); };
    ws2.simulateOpen();

    // Sync open fallback launched HTTP snapshot with mutedServerIds=srv-2
    await vi.waitFor(() => expect(httpUrls.length).toBe(1));
    expect(httpUrls[0]).toContain('mutedServerIds=srv-2');

    // Server sends initial unconfirmed WS SNAPSHOT (with SAME ACL [srv-1, srv-2], and unfiltered stats=99!) BEFORE HTTP resolves
    ws2.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 2_000,
      filterConfirmed: false,
      appliedFilter: { mutedServerIds: [], mutedProjectKeys: [] },
      servers: [
        { id: 'srv-1', name: 'Host 1', online: true },
        { id: 'srv-2', name: 'Host 2', online: true },
      ],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_a' }),
        makeBrain({ serverId: 'srv-2', sessionName: 'deck_b' }),
      ],
      tasks: [
        makeTask({ serverId: 'srv-1', brainSession: 'deck_a', taskId: 'tsk_initial_filtered' }),
        makeTask({ serverId: 'srv-2', brainSession: 'deck_b', taskId: 'tsk_unfiltered_noise' }),
      ],
      stats: {
        h24: { completedCount: 99, avgDurationMs: 99_000 },
        h48: { completedCount: 99, avgDurationMs: 99_000 },
        w1: { completedCount: 99, avgDurationMs: 99_000 },
        m1: { completedCount: 99, avgDurationMs: 99_000 },
      },
    });

    // Unconfirmed same-ACL initial WS snapshot preserves HTTP fallback, scheduling, and filtered stats!
    expect(aborted[0]).toBe(false);
    expect(store.getState().servers.map((s) => s.id)).toEqual(['srv-1', 'srv-2']);
    expect(store.getState().stats?.h24.completedCount).toBe(4);
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['tsk_initial_filtered']);
    expect(store.getState().tasks[0]?.scheduling).toEqual({
      dependsOn: ['tsk_dep_same'],
      dependencyTitles: { tsk_dep_same: 'Same ACL Dep' },
    });

    // HTTP fallback arrives AFTER initial WS snapshot -> delivers authoritative filtered tasks, servers, and stats!
    resolvers[0]!(new Response(JSON.stringify({
      ts: 3_000,
      servers: [
        { id: 'srv-1', name: 'Host 1', online: true },
        { id: 'srv-2', name: 'Host 2', online: true },
      ],
      brains: [makeBrain({ serverId: 'srv-1', sessionName: 'deck_a' })],
      tasks: [makeTask({ serverId: 'srv-1', brainSession: 'deck_a', taskId: 'tsk_http_authoritative' })],
      stats: {
        h24: { completedCount: 12, avgDurationMs: 6_000 },
        h48: { completedCount: 12, avgDurationMs: 6_000 },
        w1: { completedCount: 12, avgDurationMs: 6_000 },
        m1: { completedCount: 12, avgDurationMs: 6_000 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await vi.waitFor(() => expect(store.getState().stats?.h24.completedCount).toBe(12));
    expect(store.getState().servers.map((s) => s.id)).toEqual(['srv-1', 'srv-2']);
    expect(store.getState().tasks.map((t) => t.taskId)).toEqual(['tsk_http_authoritative']);

    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('invalidates in-flight older HTTP and clears stale stats when ACL-only WS snapshot revokes/narrows permissions, and uses mute-independent allowedBrainSessions (R5 P0-2)', async () => {
    MockWebSocket.instances = [];
    configureApi('https://app.im.codes');
    configureApiKey('test-bearer-key');
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);

    const httpUrls: string[] = [];
    const aborted: boolean[] = [];
    const resolvers: Array<(res: Response) => void> = [];

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return Promise.resolve(new Response(JSON.stringify({ ticket: 'tok-r5-p02' }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (url.includes(GLOBAL_TASK_SNAPSHOT_PATH)) {
        httpUrls.push(url);
        const idx = httpUrls.length - 1;
        aborted[idx] = false;
        init?.signal?.addEventListener('abort', () => { aborted[idx] = true; });
        return new Promise<Response>((resolve) => {
          resolvers[idx] = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }));
    }));

    const store = new GlobalTaskModeStore();
    store.setMutedServerIds(['srv-muted-proj']);
    const release = store.acquire();
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws1 = MockWebSocket.instances[0]!;
    ws1.simulateOpen();
    ws1.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 1_000,
      filterConfirmed: true,
      appliedFilter: { mutedServerIds: ['srv-muted-proj'], mutedProjectKeys: [] },
      servers: [
        { id: 'srv-1', name: 'Host 1', online: true },
        { id: 'srv-2', name: 'Host 2', online: true, scope: 'full', accessScope: 'server_share', shareRole: 'participant' },
        {
          id: 'srv-muted-proj',
          name: 'Muted Project Server',
          online: true,
          scope: 'sessions',
          allowedBrainSessions: ['deck_allowed'],
          accessScope: 'session_share',
          shareRole: 'participant',
        },
      ],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_a' }),
        makeBrain({ serverId: 'srv-2', sessionName: 'deck_b', accessScope: 'server_share', shareRole: 'participant' }),
      ],
      tasks: [
        makeTask({
          serverId: 'srv-1',
          brainSession: 'deck_a',
          taskId: 'tsk_kept',
          scheduling: {
            dependsOn: ['tsk_dep_a', 'tsk_dep_b'],
            dependencyTitles: { tsk_dep_a: 'Alpha Dep', tsk_dep_b: 'Beta Secret Dep' },
            completedDepIds: ['tsk_dep_b'],
            note: 'Waiting on deps',
          },
        }),
        makeTask({
          serverId: 'srv-1',
          brainSession: 'deck_a',
          taskId: 'tsk_omitted_from_acl_snap',
          scheduling: {
            manual: true,
            dependsOn: ['tsk_dep_b'],
            dependencyTitles: { tsk_dep_b: 'Beta Secret Dep' },
            completedDepIds: ['tsk_dep_b'],
            note: 'Manual wait preserved',
          },
        }),
        makeTask({ serverId: 'srv-2', brainSession: 'deck_b', taskId: 'tsk_srv2_revoked', accessScope: 'server_share', shareRole: 'participant' }),
      ],
      stats: {
        h24: { completedCount: 10, avgDurationMs: 10_000 },
        h48: { completedCount: 10, avgDurationMs: 10_000 },
        w1: { completedCount: 10, avgDurationMs: 10_000 },
        m1: { completedCount: 10, avgDurationMs: 10_000 },
      },
    });
    expect(store.getState().stats?.h24.completedCount).toBe(10);

    // Closed WS + filter toggle starts HTTP fallback #0 BEFORE revocation happens on server!
    ws1.simulateUnexpectedClose();
    store.setMutedProjectKeys([brainKey('srv-1', 'deck_muted_p')]);
    await vi.waitFor(() => expect(httpUrls.length).toBe(1));

    // Reconnect WS where SET_FILTER fails, and initial unconfirmed WS SNAPSHOT delivers REVOKED srv-2!
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(2), { timeout: 3_000 });
    const ws2 = MockWebSocket.instances[1]!;
    ws2.send = () => { throw new Error('ws2 set_filter failed'); };
    ws2.simulateOpen();
    await vi.waitFor(() => expect(httpUrls.length).toBe(2));

    // Initial unconfirmed WS SNAPSHOT has srv-2 revoked!
    ws2.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 2_000,
      filterConfirmed: false,
      appliedFilter: { mutedServerIds: [], mutedProjectKeys: [] },
      servers: [
        { id: 'srv-1', name: 'Host 1', online: true },
        {
          id: 'srv-muted-proj',
          name: 'Muted Project Server',
          online: true,
          scope: 'sessions',
          allowedBrainSessions: ['deck_allowed'],
          accessScope: 'session_share',
          shareRole: 'participant',
        },
      ],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_a' }),
        makeBrain({ serverId: 'srv-muted-proj', sessionName: 'deck_allowed', accessScope: 'session_share', shareRole: 'participant' }),
      ],
      tasks: [
        makeTask({
          serverId: 'srv-1',
          brainSession: 'deck_a',
          taskId: 'tsk_kept',
          scheduling: {
            dependsOn: ['tsk_dep_a'],
            dependencyTitles: { tsk_dep_a: 'Alpha Dep' },
            hiddenDependencyCount: 1,
            note: 'Waiting on deps',
          },
        }),
      ],
      stats: {
        h24: { completedCount: 77, avgDurationMs: 77_000 },
        h48: { completedCount: 77, avgDurationMs: 77_000 },
        w1: { completedCount: 77, avgDurationMs: 77_000 },
        m1: { completedCount: 77, avgDurationMs: 77_000 },
      },
    });

    // Substantive ACL change resets stale stats to null, revokes srv-2 + task, aborts pre-revocation HTTP,
    // replaces still-visible task scheduling with projected deps (or sanitizes omitted task scheduling),
    // and triggers fresh HTTP refetch!
    expect(aborted[1]).toBe(true);
    expect(store.getState().stats).toBeNull();
    expect(store.getState().servers.map((s) => s.id)).toEqual(['srv-1', 'srv-muted-proj']);
    expect(store.getState().tasks.map((t) => t.taskId).sort()).toEqual(['tsk_kept', 'tsk_omitted_from_acl_snap']);
    expect(store.getState().tasks.find((t) => t.taskId === 'tsk_kept')?.scheduling).toEqual({
      dependsOn: ['tsk_dep_a'],
      dependencyTitles: { tsk_dep_a: 'Alpha Dep' },
      hiddenDependencyCount: 1,
      note: 'Waiting on deps',
    });
    expect(store.getState().tasks.find((t) => t.taskId === 'tsk_omitted_from_acl_snap')?.scheduling).toEqual({
      manual: true,
      hiddenDependencyCount: 1,
      note: 'Manual wait preserved',
    });
    await vi.waitFor(() => expect(httpUrls.length).toBe(3));

    // Stale pre-revocation HTTP #1 arrives late with srv-2, tsk_srv2_revoked, and stats=10 -> MUST NOT restore!
    resolvers[1]!(new Response(JSON.stringify({
      ts: 1_500,
      servers: [
        { id: 'srv-1', name: 'Host 1', online: true },
        { id: 'srv-2', name: 'Host 2', online: true, scope: 'full', accessScope: 'server_share', shareRole: 'participant' },
      ],
      brains: [
        makeBrain({ serverId: 'srv-1', sessionName: 'deck_a' }),
        makeBrain({ serverId: 'srv-2', sessionName: 'deck_b', accessScope: 'server_share', shareRole: 'participant' }),
      ],
      tasks: [
        makeTask({ serverId: 'srv-1', brainSession: 'deck_a', taskId: 'tsk_kept' }),
        makeTask({ serverId: 'srv-2', brainSession: 'deck_b', taskId: 'tsk_srv2_revoked', accessScope: 'server_share', shareRole: 'participant' }),
      ],
      stats: {
        h24: { completedCount: 10, avgDurationMs: 10_000 },
        h48: { completedCount: 10, avgDurationMs: 10_000 },
        w1: { completedCount: 10, avgDurationMs: 10_000 },
        m1: { completedCount: 10, avgDurationMs: 10_000 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(store.getState().stats).toBeNull();
    expect(store.getState().servers.map((s) => s.id)).toEqual(['srv-1', 'srv-muted-proj']);
    expect(store.getState().tasks.map((t) => t.taskId).sort()).toEqual(['tsk_kept', 'tsk_omitted_from_acl_snap']);
    expect(store.getState().tasks.find((t) => t.taskId === 'tsk_kept')?.scheduling?.dependencyTitles).toEqual({ tsk_dep_a: 'Alpha Dep' });

    // Authoritative refetched HTTP #2 resolves -> applies clean narrowed stats & mute-independent allowedBrainSessions
    resolvers[2]!(new Response(JSON.stringify({
      ts: 3_000,
      servers: [
        { id: 'srv-1', name: 'Host 1', online: true },
        {
          id: 'srv-muted-proj',
          name: 'Muted Project Server',
          online: true,
          scope: 'sessions',
          allowedBrainSessions: ['deck_allowed'],
          accessScope: 'session_share',
          shareRole: 'participant',
        },
      ],
      brains: [makeBrain({ serverId: 'srv-1', sessionName: 'deck_a' })],
      tasks: [makeTask({ serverId: 'srv-1', brainSession: 'deck_a', taskId: 'tsk_kept' })],
      stats: {
        h24: { completedCount: 3, avgDurationMs: 4_000 },
        h48: { completedCount: 3, avgDurationMs: 4_000 },
        w1: { completedCount: 3, avgDurationMs: 4_000 },
        m1: { completedCount: 3, avgDurationMs: 4_000 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await vi.waitFor(() => expect(store.getState().stats?.h24.completedCount).toBe(3));

    // Unmute srv-muted-proj (note brains list had zero entries for it while muted!) ->
    // mute-independent allowedBrainSessions STILL allows deck_allowed and rejects deck_forbidden!
    store.setMutedServerIds([]);
    ws2.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({ serverId: 'srv-muted-proj', brainSession: 'deck_allowed', taskId: 'tsk_allowed_unmuted' }),
    });
    ws2.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: makeTask({ serverId: 'srv-muted-proj', brainSession: 'deck_forbidden', taskId: 'tsk_forbidden_unmuted' }),
    });
    expect(store.getState().tasks.map((t) => t.taskId).sort()).toEqual(['tsk_allowed_unmuted', 'tsk_kept']);

    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('forwards quick_data.updated frames over global-task WS to quick-data sync listeners', async () => {
    const receivedVersions: Array<string | null | undefined> = [];
    registerQuickDataSyncListeners({
      onServerUpdate: (version) => {
        receivedVersions.push(version);
      },
      onReconnect: () => {},
    });

    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ts: 1000,
      servers: [],
      brains: [],
      tasks: [],
      stats: null,
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    configureApi('https://hub.example');
    configureApiKey('tok-qd-ws');

    const store = new GlobalTaskModeStore();
    const release = store.acquire();
    await new Promise((r) => setTimeout(r, 20));
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws.simulateOpen();
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.QUICK_DATA_UPDATED,
      version: 'qd-ver-123',
    });

    expect(receivedVersions).toEqual(['qd-ver-123']);

    registerQuickDataSyncListeners({
      onServerUpdate: () => {},
      onReconnect: () => {},
    });
    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('signals quick-data reconnect lifecycle on global-task WS first open vs reconnect', async () => {
    const reconnectFlags: Array<boolean | undefined> = [];
    registerQuickDataSyncListeners({
      onServerUpdate: () => {},
      onReconnect: (opts) => {
        reconnectFlags.push(opts?.isReconnect);
      },
    });

    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ts: 1000,
      servers: [],
      brains: [],
      tasks: [],
      stats: null,
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    configureApi('https://hub.example');
    configureApiKey('tok-qd-reconnect');

    const store = new GlobalTaskModeStore();
    const release = store.acquire();
    await new Promise((r) => setTimeout(r, 20));
    const ws1 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws1.simulateOpen();
    expect(reconnectFlags).toEqual([false]);

    ws1.simulateUnexpectedClose(1006);
    await new Promise((r) => setTimeout(r, 1100));
    const ws2 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws2.simulateOpen();
    expect(reconnectFlags).toEqual([false, true]);

    registerQuickDataSyncListeners({
      onServerUpdate: () => {},
      onReconnect: () => {},
    });
    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('applies global_tasks.brain_state immutably with ts ordering, mute guards, session_share ACL, and org_oversight exclusion', async () => {
    const snapPayload = {
      ts: 1000,
      servers: [
        { id: 'srv-owned', name: 'Owned', online: true, accessScope: 'owner' as const },
        { id: 'srv-part', name: 'Partial', online: true, accessScope: 'session_share' as const, sessionRoles: { deck_allowed_brain: 'participant' as const } },
        { id: 'srv-org', name: 'Org', online: true, accessScope: 'org_oversight' as const },
      ],
      brains: [
        makeBrain({ serverId: 'srv-owned', sessionName: 'deck_owned_brain', state: 'running', accessScope: 'owner' }),
        makeBrain({ serverId: 'srv-part', sessionName: 'deck_allowed_brain', state: 'running', accessScope: 'session_share', shareRole: 'participant' }),
        makeBrain({ serverId: 'srv-org', sessionName: 'deck_org_brain', state: 'running', accessScope: 'org_oversight', shareRole: 'viewer' }),
      ],
      tasks: [],
      stats: null,
    };
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'tok-ticket-bs' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify(snapPayload), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    configureApi('https://hub.example');
    configureApiKey('tok-brain-state');

    const store = new GlobalTaskModeStore();
    const release = store.acquire();
    await new Promise((r) => setTimeout(r, 20));
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws.simulateOpen();
    ws.simulateMessage({ type: GLOBAL_TASK_MODE_MSG.SNAPSHOT, ...snapPayload });
    await vi.waitFor(() => expect(store.getState().brains).toHaveLength(3));

    const prevBrainsRef = store.getState().brains;

    // 1. Valid BRAIN_STATE updates owned and granted session_share brains immutably
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'idle',
      ts: 1200,
    });
    expect(store.getState().brains).not.toBe(prevBrainsRef);
    expect(store.getState().brains.find((b) => b.sessionName === 'deck_owned_brain')?.state).toBe('idle');

    // 2. Stale out-of-order BRAIN_STATE with older ts is ignored
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'running',
      ts: 1150,
    });
    expect(store.getState().brains.find((b) => b.sessionName === 'deck_owned_brain')?.state).toBe('idle');

    // 3. Newer ts transitions idle -> running cleanly
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'running',
      ts: 1250,
    });
    expect(store.getState().brains.find((b) => b.sessionName === 'deck_owned_brain')?.state).toBe('running');

    // 4. Granted session_share updates while org_oversight stays ignored
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-part',
      sessionName: 'deck_allowed_brain',
      state: 'idle',
      ts: 1200,
    });
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-org',
      sessionName: 'deck_org_brain',
      state: 'idle',
      ts: 1200,
    });
    expect(store.getState().brains.find((b) => b.sessionName === 'deck_allowed_brain')?.state).toBe('idle');
    expect(store.getState().brains.find((b) => b.sessionName === 'deck_org_brain')?.state).toBe('running');

    // 5. Muted project or muted server blocks updates
    store.setMutedProjectKeys([brainKey('srv-owned', 'deck_owned_brain')]);
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'idle',
      ts: 1300,
    });
    expect(store.getState().brains.find((b) => b.sessionName === 'deck_owned_brain')?.state).toBe('running');

    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('preserves newer WS BRAIN_STATE across delayed HTTP fallback snapshot and keeps monotonic ts against late stale frames while pruning revoked entries', async () => {
    const staleHttpSnap = {
      ts: 900,
      servers: [{ id: 'srv-owned', name: 'Owned', online: true, accessScope: 'owner' as const }],
      brains: [makeBrain({ serverId: 'srv-owned', sessionName: 'deck_owned_brain', state: 'running', accessScope: 'owner' })],
      tasks: [],
      stats: null,
    };
    let resolveDelayedHttpSnapshot!: (resp: Response) => void;
    let snapshotCallCount = 0;

    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'tok-race-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes(GLOBAL_TASK_SNAPSHOT_PATH)) {
        snapshotCallCount += 1;
        if (snapshotCallCount === 1) {
          return await new Promise<Response>((resolve) => {
            resolveDelayedHttpSnapshot = resolve;
          });
        }
        return new Response(JSON.stringify({
          ts: 1500,
          servers: [],
          brains: [],
          tasks: [],
          stats: null,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    configureApi('https://hub.example');
    configureApiKey('tok-race');

    const store = new GlobalTaskModeStore();
    const release = store.acquire();
    await new Promise((r) => setTimeout(r, 20));
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws.simulateOpen();

    // Seed initial snapshot, then trigger HTTP snapshot that hangs in-flight while WS delivers newer BRAIN_STATE 'idle'
    ws.simulateMessage({ type: GLOBAL_TASK_MODE_MSG.SNAPSHOT, ...staleHttpSnap });
    await vi.waitFor(() => expect(store.getState().brains).toHaveLength(1));

    const httpPromise = (store as unknown as { fetchSnapshotHttp: () => Promise<unknown> }).fetchSnapshotHttp();
    await vi.waitFor(() => expect(typeof resolveDelayedHttpSnapshot).toBe('function'));

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'idle',
      ts: 1200,
    });
    expect(store.getState().brains[0]?.state).toBe('idle');

    // Delayed HTTP snapshot ('running', ts: 900) resolves now — MUST NOT overwrite 'idle' with stale 'running'!
    resolveDelayedHttpSnapshot(new Response(JSON.stringify(staleHttpSnap), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    await httpPromise;
    expect(store.getState().brains[0]?.state).toBe('idle');

    // A stale delayed BRAIN_STATE ('running', ts: 1150 < 1200) arriving AFTER applySnapshot must STILL be rejected!
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'running',
      ts: 1150,
    });
    expect(store.getState().brains[0]?.state).toBe('idle');

    // If a subsequent snapshot revokes access (omits srv-owned/deck_owned_brain), it is cleanly removed/pruned
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 1600,
      servers: [],
      brains: [],
      tasks: [],
      stats: null,
    });
    expect(store.getState().brains).toHaveLength(0);

    // Cross-pod post-commit ordering (snapshot.ts=1100 pre-commit 'running', BRAIN_STATE ts=1200 post-commit 'idle'):
    // Both arrival orders converge to 'idle', and older stale frames (< 1200) stay rejected.
    // Order A: pre-commit snapshot (ts=1100) arrives first, then post-commit BRAIN_STATE (ts=1200)
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 1100,
      servers: [{ id: 'srv-owned', name: 'Owned', online: true, accessScope: 'owner' }],
      brains: [makeBrain({ serverId: 'srv-owned', sessionName: 'deck_owned_brain', state: 'running', accessScope: 'owner' })],
      tasks: [],
      stats: null,
    });
    expect(store.getState().brains[0]?.state).toBe('running');
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'idle',
      ts: 1200,
    });
    expect(store.getState().brains[0]?.state).toBe('idle');

    // Order B: post-commit BRAIN_STATE (ts=2200, 'idle') arrives first, then delayed pre-commit WS snapshot (ts=2100, 'running')
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'running',
      ts: 2000,
    });
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'idle',
      ts: 2200,
    });
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: 2100,
      servers: [{ id: 'srv-owned', name: 'Owned', online: true, accessScope: 'owner' }],
      brains: [makeBrain({ serverId: 'srv-owned', sessionName: 'deck_owned_brain', state: 'running', accessScope: 'owner' })],
      tasks: [],
      stats: null,
    });
    expect(store.getState().brains[0]?.state).toBe('idle');
    // Stale frame older than post-commit 2200 is still rejected
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
      serverId: 'srv-owned',
      sessionName: 'deck_owned_brain',
      state: 'running',
      ts: 2150,
    });
    expect(store.getState().brains[0]?.state).toBe('idle');

    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('delivers cross-server ask.answer.resolved frames to subscribers and isolates listener errors', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 't-ask' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ tasks: [], brains: [], servers: [], stats: null, ts: Date.now() }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));
    configureApi('https://hub.example');
    configureApiKey('tok-ask');

    const store = new GlobalTaskModeStore();
    const received: unknown[] = [];
    const badUnsub = store.subscribeAskAnswerResolved(() => {
      throw new Error('listener boom');
    });
    const goodUnsub = store.subscribeAskAnswerResolved((frame) => {
      received.push(frame);
    });
    const release = store.acquire();
    await new Promise((r) => setTimeout(r, 20));
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws.simulateOpen();

    // Missing toolUseId and eventId -> ignored.
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED,
      serverId: 'srv-a',
      sessionName: 'deck_main_brain',
      disposition: 'answered',
      resolvedAt: 1000,
    });
    expect(received).toHaveLength(0);

    // Valid cross-server frame delivers even after sibling listener throws.
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED,
      serverId: 'srv-a',
      sessionName: 'deck_main_brain',
      toolUseId: 'toolu_cross_1',
      eventId: 'evt_cross_1',
      answer: 'Ship it',
      disposition: 'answered',
      resolvedAt: 2000,
    });
    expect(received).toEqual([{
      type: GLOBAL_TASK_MODE_MSG.ASK_ANSWER_RESOLVED,
      serverId: 'srv-a',
      sessionName: 'deck_main_brain',
      toolUseId: 'toolu_cross_1',
      eventId: 'evt_cross_1',
      answer: 'Ship it',
      disposition: 'answered',
      resolvedAt: 2000,
    }]);

    badUnsub();
    goodUnsub();
    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });

  it('replaces and clears stale groupAncestors and ownerLabel during ACL-only snapshot updates', async () => {
    const store = new GlobalTaskModeStore();
    await store.start();
    const ws = MockWebSocket.instances[0]!;
    ws.simulateOpen();
    const now = Date.now();

    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: now,
      servers: [
        {
          id: 'srv-org',
          name: 'Org Host',
          online: true,
          accessScope: 'org_oversight',
          shareRole: 'viewer',
          groupId: 'grp-pay',
          groupName: 'Payments',
          groupAncestors: [{ id: 'grp-root', name: 'Company' }, { id: 'grp-be', name: 'Backend' }],
          ownerLabel: 'Alice',
        },
      ],
      brains: [
        {
          serverId: 'srv-org',
          serverName: 'Org Host',
          serverOnline: true,
          sessionName: 'deck_pay_brain',
          projectName: 'payments',
          label: 'Payments Brain',
          state: 'idle',
          agentType: 'claude-code',
          accessScope: 'org_oversight',
          shareRole: 'viewer',
          groupId: 'grp-pay',
          groupName: 'Payments',
          groupAncestors: [{ id: 'grp-root', name: 'Company' }, { id: 'grp-be', name: 'Backend' }],
          ownerLabel: 'Alice',
        },
      ],
      tasks: [
        {
          serverId: 'srv-org',
          serverName: 'Org Host',
          serverOnline: true,
          projectName: 'payments',
          brainSession: 'deck_pay_brain',
          brainLabel: 'Payments Brain',
          taskId: 'tsk_acl_meta',
          title: 'Meta update task',
          status: 'working',
          flags: [],
          round: 0,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now - 1000,
          updatedAt: now - 500,
          isTerminal: false,
          needsAttention: false,
          accessScope: 'org_oversight',
          shareRole: 'viewer',
          groupId: 'grp-pay',
          groupName: 'Payments',
          groupAncestors: [{ id: 'grp-root', name: 'Company' }, { id: 'grp-be', name: 'Backend' }],
          ownerLabel: 'Alice',
        },
      ],
    });

    // Simulate an ACL-only snapshot (via muted project / non-empty update) where groupAncestors & ownerLabel are removed
    ws.simulateMessage({
      type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
      ts: now + 100,
      servers: [
        {
          id: 'srv-org',
          name: 'Org Host',
          online: true,
          accessScope: 'org_oversight',
          shareRole: 'viewer',
        },
      ],
      brains: [],
      tasks: [],
      appliedFilter: { mutedServerIds: ['srv-org'], mutedProjectKeys: [] },
    });

    // Manually re-apply ACL-only path to verify stale fields are stripped when server metadata is removed
    (store as unknown as {
      applyAclOnlyFromSnapshot: (s: GlobalTaskSnapshotResponse) => void;
    }).applyAclOnlyFromSnapshot({
      ts: now + 200,
      servers: [
        {
          id: 'srv-org',
          name: 'Org Host',
          online: true,
          accessScope: 'org_oversight',
          shareRole: 'viewer',
        },
      ],
      brains: [],
      tasks: [],
      appliedFilter: { mutedServerIds: [], mutedProjectKeys: [] },
    });

    const state = store.getState();
    expect(state.servers[0]?.groupAncestors).toBeUndefined();
    expect(state.servers[0]?.ownerLabel).toBeUndefined();
    expect(state.servers[0]?.groupId).toBeUndefined();
    store.stop();
  });

  it('applies BRAIN_STATE only to directly shared sessions on mixed direct + oversight servers', async () => {
    const now = Date.now();
    const snapPayload = {
      ts: now,
      servers: [
        {
          id: 'srv-mix',
          name: 'Mixed Scoped',
          online: true,
          scope: 'sessions' as const,
          accessScope: 'session_share' as const,
          shareRole: 'participant' as const,
          hasDirectShare: true,
          hasOrgOversight: true,
          directSharedBrainSessions: ['deck_dir_a'],
          allowedBrainSessions: ['deck_dir_a', 'deck_ovs_b'],
          sessionRoles: { deck_dir_a: 'participant' as const, deck_ovs_b: 'viewer' as const },
        },
        {
          id: 'srv-fv',
          name: 'Full Oversight + Viewer',
          online: true,
          scope: 'full' as const,
          accessScope: 'org_oversight' as const,
          shareRole: 'viewer' as const,
          hasDirectShare: true,
          hasOrgOversight: true,
          directSharedBrainSessions: ['deck_view_a'],
        },
      ],
      brains: [
        makeBrain({
          serverId: 'srv-mix', serverName: 'Mixed Scoped', serverOnline: true,
          sessionName: 'deck_dir_a', projectName: 'a', label: 'A', state: 'running',
          accessScope: 'session_share', shareRole: 'participant',
        }),
        makeBrain({
          serverId: 'srv-mix', serverName: 'Mixed Scoped', serverOnline: true,
          sessionName: 'deck_ovs_b', projectName: 'b', label: 'B', state: 'running',
          accessScope: 'session_share', shareRole: 'viewer',
        }),
        makeBrain({
          serverId: 'srv-fv', serverName: 'Full Oversight + Viewer', serverOnline: true,
          sessionName: 'deck_view_a', projectName: 'va', label: 'VA', state: 'running',
          accessScope: 'org_oversight', shareRole: 'viewer',
        }),
        makeBrain({
          serverId: 'srv-fv', serverName: 'Full Oversight + Viewer', serverOnline: true,
          sessionName: 'deck_ovs_sib', projectName: 'vs', label: 'VS', state: 'running',
          accessScope: 'org_oversight', shareRole: 'viewer',
        }),
      ],
      tasks: [],
      stats: null,
    };

    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'tok-ticket-mix-bs' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify(snapPayload), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    configureApi('https://hub.example');
    configureApiKey('tok-mix-bs');

    const store = new GlobalTaskModeStore();
    const release = store.acquire();
    await new Promise((r) => setTimeout(r, 20));
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws.simulateOpen();
    ws.simulateMessage({ type: GLOBAL_TASK_MODE_MSG.SNAPSHOT, ...snapPayload });
    await vi.waitFor(() => expect(store.getState().brains).toHaveLength(4));

    for (const [serverId, sessionName] of [
      ['srv-mix', 'deck_dir_a'],
      ['srv-mix', 'deck_ovs_b'],
      ['srv-fv', 'deck_view_a'],
      ['srv-fv', 'deck_ovs_sib'],
    ] as const) {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_STATE,
        serverId,
        sessionName,
        state: 'idle',
        ts: now + 100,
      });
    }

    const byKey = new Map(store.getState().brains.map((b) => [`${b.serverId}:${b.sessionName}`, b.state]));
    expect(byKey.get('srv-mix:deck_dir_a')).toBe('idle');
    expect(byKey.get('srv-mix:deck_ovs_b')).toBe('running');
    expect(byKey.get('srv-fv:deck_view_a')).toBe('idle');
    expect(byKey.get('srv-fv:deck_ovs_sib')).toBe('running');

    release();
    store.stop();
    clearApiKey();
    vi.unstubAllGlobals();
  });
});
