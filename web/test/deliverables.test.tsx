// @vitest-environment jsdom
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_MEDIA_CATEGORIES,
  DELIVERABLE_SCOPES,
  DELIVERABLE_SOURCES,
  deliverableItemIdentityKey,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import { resolveLocalParentDir } from '@shared/chat-local-path.js';
import {
  __resetDeliverableNavigationForTests,
  broadcastDeliverablesChanged,
  clearPendingDeliverableOpenRemote,
  clearPendingDeliverableSourceJump,
  emitDeliverableActionNotice,
  formatDeliverableCountSup,
  peekPendingDeliverableOpenRemote,
  peekPendingDeliverableSourceJump,
  requestDeliverableOpenRemote,
  requestDeliverableSourceJump,
  subscribeDeliverableActionNotice,
} from '../src/deliverable-navigation.js';
import {
  matchDeliverablesToTimelineItems,
  resolveDeliverableAnchorTarget,
} from '../src/deliverable-capsule-matching.js';
import { DeliverablesBar } from '../src/components/DeliverablesBar.js';
import { DeliverableInlineCapsules } from '../src/components/DeliverableInlineCapsules.js';
import { ChatDeliverableBookmarkContext } from '../src/chat-path-actions.js';
import { ChatMarkdown } from '../src/components/ChatMarkdown.js';
import { localDeliverablePathLookupKey, useDeliverables } from '../src/hooks/useDeliverables.js';
import { inspectLocalPathMetadata } from '../src/util/deliverable-file-download.js';
import {
  formatDeliverableItemQuote,
  formatDeliverableQuote,
  isDeliverableItemQuotable,
  isDeliverableQuotable,
} from '../src/util/deliverable-quote.js';
import { ChatView } from '../src/components/ChatView.js';
import { __resetRunKeysForTests } from '../src/components/chat-run-keys.js';
import { domNodeToPlainText } from '../src/util/dom-to-text.js';
import { TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';
import type { TimelineEvent, WsClient } from '../src/ws-client.js';

const showToolCallsPref = vi.hoisted(() => ({ value: true }));
vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: showToolCallsPref.value,
    rawValue: showToolCallsPref.value,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: async () => undefined,
    set: () => undefined,
    reload: async () => true,
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (
      opts ? `${key}(${JSON.stringify(opts)})` : key
    ),
    i18n: { resolvedLanguage: 'en', language: 'en' },
  }),
}));

const apiMocks = vi.hoisted(() => ({
  listDeliverables: vi.fn(),
  getDeliverable: vi.fn(),
  recordDeliverable: vi.fn(),
  updateDeliverable: vi.fn(),
  deleteDeliverable: vi.fn(),
}));

vi.mock('../src/api/deliverables.js', () => ({
  listDeliverables: (...args: unknown[]) => apiMocks.listDeliverables(...args),
  getDeliverable: (...args: unknown[]) => apiMocks.getDeliverable(...args),
  recordDeliverable: (...args: unknown[]) => apiMocks.recordDeliverable(...args),
  updateDeliverable: (...args: unknown[]) => apiMocks.updateDeliverable(...args),
  deleteDeliverable: (...args: unknown[]) => apiMocks.deleteDeliverable(...args),
}));

function makeItem(overrides: Partial<DeliverableItem> = {}): DeliverableItem {
  return {
    id: overrides.id ?? 'item_1',
    deliverableId: overrides.deliverableId ?? 'del_1',
    sortOrder: overrides.sortOrder ?? 0,
    kind: overrides.kind ?? DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
    name: overrides.name ?? 'report.pdf',
    note: overrides.note ?? '',
    serverId: 'serverId' in overrides ? (overrides.serverId ?? null) : 'srv_1',
    serverName: 'serverName' in overrides ? (overrides.serverName ?? null) : 'Box 1',
    targetPath: 'targetPath' in overrides ? (overrides.targetPath ?? null) : '/work/report.pdf',
    cloudDocId: overrides.cloudDocId ?? null,
    targetUrl: overrides.targetUrl ?? null,
    mediaCategory: overrides.mediaCategory ?? DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT,
    mimeType: overrides.mimeType ?? 'application/pdf',
    sizeBytes: overrides.sizeBytes ?? 2048,
    createdAt: overrides.createdAt ?? 1_000,
  };
}

function makeDeliverable(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  const id = overrides.id ?? 'del_1';
  return {
    id,
    serverId: 'serverId' in overrides ? (overrides.serverId ?? null) : 'srv_1',
    serverName: 'serverName' in overrides ? (overrides.serverName ?? null) : 'Box 1',
    sessionName: overrides.sessionName ?? 'deck_demo_brain',
    projectName: overrides.projectName ?? 'demo',
    projectDir: overrides.projectDir ?? '/work',
    sourceEventId: overrides.sourceEventId !== undefined ? overrides.sourceEventId : null,
    sourceEventTs: overrides.sourceEventTs !== undefined ? overrides.sourceEventTs : null,
    title: overrides.title ?? 'Release Bundle',
    summary: overrides.summary ?? 'All final artifacts',
    tags: overrides.tags ?? ['release'],
    dedupKey: overrides.dedupKey ?? null,
    source: overrides.source ?? DELIVERABLE_SOURCES.MCP,
    pinned: overrides.pinned ?? false,
    pinnedAt: overrides.pinnedAt ?? null,
    createdAt: overrides.createdAt ?? 10_000,
    updatedAt: overrides.updatedAt ?? 10_000,
    items: overrides.items ?? [makeItem({ deliverableId: id })],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetDeliverableNavigationForTests();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Deliverables helpers', () => {
  it('formats superscript counts accurately across boundaries', () => {
    expect(formatDeliverableCountSup(0)).toBeNull();
    expect(formatDeliverableCountSup(-3)).toBeNull();
    expect(formatDeliverableCountSup(1)).toBe('1');
    expect(formatDeliverableCountSup(99)).toBe('99');
    expect(formatDeliverableCountSup(100)).toBe('99+');
    expect(formatDeliverableCountSup(9999)).toBe('99+');
  });

  it('resolves POSIX, Windows, and UNC parent directories without truncating root files', () => {
    expect(resolveLocalParentDir('/report.pdf')).toBe('/');
    expect(resolveLocalParentDir('/work/sub/report.pdf')).toBe('/work/sub');
    expect(resolveLocalParentDir('/work/sub/')).toBe('/work');
    expect(resolveLocalParentDir('/')).toBe('/');
    expect(resolveLocalParentDir('C:\\report.pdf')).toBe('C:\\');
    expect(resolveLocalParentDir('C:\\work\\sub\\report.pdf')).toBe('C:\\work\\sub');
    expect(resolveLocalParentDir('\\\\srv\\share\\report.pdf')).toBe('\\\\srv\\share');
    expect(resolveLocalParentDir('bare.txt', '/fallback')).toBe('/fallback');
  });

  it('never attaches mid-turn AI deliverables to prior turns and keeps missing manual bookmarks pending', () => {
    // Regression counterexample from audit:
    // prior-turn ended at 8000, deliverable recorded at 10000, current-turn 12000-14000.
    const adjacentTimeline = [
      { key: 'prior-turn', type: 'assistant-block' as const, eventIds: ['evt_prior'], ts: 6_000, lastTs: 8_000 },
      { key: 'current-turn', type: 'assistant-block' as const, eventIds: ['evt_curr'], ts: 12_000, lastTs: 14_000 },
    ];
    const midTurnAi = makeDeliverable({
      id: 'd_mid_turn',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 10_000,
      createdAt: 10_000,
    });
    const mappedAdj = matchDeliverablesToTimelineItems([midTurnAi], adjacentTimeline, 'srv_1', 'deck_demo_brain');
    expect(mappedAdj.get('prior-turn')).toBeUndefined();
    expect(mappedAdj.get('current-turn')?.map((d) => d.id)).toEqual(['d_mid_turn']);

    // Turn boundaries: user message at 15000 started a new turn that has no reply yet.
    const turnTimeline = [
      { key: 'u0', type: 'event' as const, eventId: 'evt_u0', eventType: 'user.message', ts: 1_000 },
      { key: 'a0', type: 'assistant-block' as const, eventIds: ['evt_a0'], ts: 2_000, lastTs: 8_000 },
      { key: 'u1', type: 'event' as const, eventId: 'evt_u1', eventType: 'user.message', ts: 15_000 },
    ];
    const pendingTurnAi = makeDeliverable({
      id: 'd_pending_turn',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 16_000,
      createdAt: 16_000,
    });
    const manualMissing = makeDeliverable({
      id: 'd_manual_scrolled',
      source: DELIVERABLE_SOURCES.MANUAL,
      sourceEventId: 'evt_old_missing',
      sourceEventTs: 2_500,
      createdAt: 2_500,
    });
    const mappedTurn = matchDeliverablesToTimelineItems(
      [pendingTurnAi, manualMissing],
      turnTimeline,
      'srv_1',
      'deck_demo_brain',
    );
    expect(mappedTurn.size).toBe(0);

    // Hidden tool.call eventId resolved via fullEvents onto its owning turn's assistant-block.
    const toolHiddenTimeline = [
      { key: 'u0', type: 'event' as const, eventId: 'evt_u0', eventType: 'user.message', ts: 1_000 },
      { key: 'a0', type: 'assistant-block' as const, eventIds: ['evt_a0'], ts: 2_000, lastTs: 5_000 },
      { key: 'u1', type: 'event' as const, eventId: 'evt_u1', eventType: 'user.message', ts: 9_000 },
      { key: 'a1', type: 'assistant-block' as const, eventIds: ['evt_a1'], ts: 12_000, lastTs: 14_000 },
    ];
    const fullEvents = [
      { eventId: 'evt_u0', type: 'user.message', ts: 1_000 },
      { eventId: 'evt_a0', type: 'assistant.text', ts: 5_000 },
      { eventId: 'evt_u1', type: 'user.message', ts: 9_000 },
      { eventId: 'evt_tool_hidden', type: 'tool.call', ts: 10_000 },
      { eventId: 'evt_a1', type: 'assistant.text', ts: 14_000 },
    ];
    const hiddenToolDeliverable = makeDeliverable({
      id: 'd_hidden_tool',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: 'evt_tool_hidden',
      sourceEventTs: 10_000,
      createdAt: 10_000,
    });
    const resolved = resolveDeliverableAnchorTarget(
      hiddenToolDeliverable,
      toolHiddenTimeline,
      'srv_1',
      'deck_demo_brain',
      fullEvents,
    );
    expect(resolved?.itemKey).toBe('a1');

    // tool-activity item carrying eventIds does NOT swallow assignment without rendering a capsule.
    const withToolActivity = [
      { key: 'ta_1', type: 'tool-activity' as const, eventIds: ['evt_tool_hidden'], ts: 10_000, lastTs: 10_500 },
      ...toolHiddenTimeline.slice(3),
    ];
    const mappedTool = matchDeliverablesToTimelineItems(
      [hiddenToolDeliverable],
      withToolActivity,
      'srv_1',
      'deck_demo_brain',
    );
    expect(mappedTool.get('ta_1')).toBeUndefined();
    expect(mappedTool.get('a1')?.map((d) => d.id)).toEqual(['d_hidden_tool']);

    // Unloaded AND out-of-window hidden tool events MUST return null instead of
    // attaching to or highlighting an unrelated newer reply (audit counterexample).
    const oldToolDeliverable = makeDeliverable({
      id: 'd_old_1100',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: 'evt_tool_1100',
      sourceEventTs: 1_100,
      createdAt: 1_100,
    });
    const newerOnlyWindow = [
      { key: 'a_8000', type: 'assistant-block' as const, eventIds: ['evt_a_8000'], ts: 8_000, lastTs: 8_200 },
      { key: 'u_9000', type: 'event' as const, eventId: 'evt_u_9000', eventType: 'user.message', ts: 9_000 },
      { key: 'a_9100', type: 'assistant-block' as const, eventIds: ['evt_a_9100'], ts: 9_100, lastTs: 9_400 },
    ];
    // Case 1: event not loaded in fullEvents at all.
    expect(resolveDeliverableAnchorTarget(
      oldToolDeliverable,
      newerOnlyWindow,
      'srv_1',
      'deck_demo_brain',
      [{ eventId: 'evt_a_8000', type: 'assistant.text', ts: 8_000 }],
    )).toBeNull();
    expect(matchDeliverablesToTimelineItems(
      [oldToolDeliverable],
      newerOnlyWindow,
      'srv_1',
      'deck_demo_brain',
      [{ eventId: 'evt_a_8000', type: 'assistant.text', ts: 8_000 }],
    ).size).toBe(0);

    // Case 2: event IS loaded in fullEvents, but its turn lies outside the visible window.
    const fullWithOldTurn = [
      { eventId: 'evt_u_900', type: 'user.message', ts: 900 },
      { eventId: 'evt_tool_1100', type: 'tool.call', ts: 1_100 },
      { eventId: 'evt_a_1500', type: 'assistant.text', ts: 1_500 },
      { eventId: 'evt_u_7900', type: 'user.message', ts: 7_900 },
      { eventId: 'evt_a_8000', type: 'assistant.text', ts: 8_000 },
      { eventId: 'evt_u_9000', type: 'user.message', ts: 9_000 },
      { eventId: 'evt_a_9100', type: 'assistant.text', ts: 9_100 },
    ];
    expect(resolveDeliverableAnchorTarget(
      oldToolDeliverable,
      newerOnlyWindow,
      'srv_1',
      'deck_demo_brain',
      fullWithOldTurn,
    )).toBeNull();
    expect(matchDeliverablesToTimelineItems(
      [oldToolDeliverable],
      newerOnlyWindow,
      'srv_1',
      'deck_demo_brain',
      fullWithOldTurn,
    ).size).toBe(0);

    // Case 3: sourceEventId is null and anchorTs predates the visible window.
    const oldNoEventId = makeDeliverable({
      id: 'd_old_no_eid',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 1_100,
      createdAt: 1_100,
    });
    expect(resolveDeliverableAnchorTarget(
      oldNoEventId,
      newerOnlyWindow,
      'srv_1',
      'deck_demo_brain',
      undefined,
      { hasOlderEvents: true },
    )).toBeNull();
  });

  it('tracks navigation requestId cleanup and emits chat-level error notices', () => {
    const req = requestDeliverableSourceJump({
      serverId: 'srv_offline',
      sessionName: 'deck_a_brain',
      eventId: 'evt_1',
    });
    expect(req.requestId).toBeTruthy();
    expect(peekPendingDeliverableSourceJump()?.requestId).toBe(req.requestId);
    clearPendingDeliverableSourceJump(req.requestId);
    expect(peekPendingDeliverableSourceJump()).toBeNull();

    const openReq = requestDeliverableOpenRemote({
      serverId: 'srv_offline',
      item: makeItem(),
      deliverable: makeDeliverable(),
      mode: 'download',
    });
    expect(peekPendingDeliverableOpenRemote()?.requestId).toBe(openReq.requestId);
    clearPendingDeliverableOpenRemote(openReq.requestId);
    expect(peekPendingDeliverableOpenRemote()).toBeNull();

    const received: string[] = [];
    const unsub = subscribeDeliverableActionNotice((detail) => received.push(detail.message));
    emitDeliverableActionNotice({ message: 'offline error', tone: 'error' });
    unsub();
    expect(received).toEqual(['offline error']);
  });
});

describe('inspectLocalPathMetadata', () => {
  it('determines real file/dir kind via fsListDir instead of file extensions', async () => {
    const listeners: Array<(msg: Record<string, unknown>) => void> = [];
    const fakeWs = {
      fsListDir: vi.fn((path: string) => {
        const requestId = `req_${Math.random()}`;
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({
              type: 'fs.ls_response',
              requestId,
              path,
              resolvedPath: '/project',
              status: 'ok',
              entries: [
                { name: 'Makefile', isDir: false, size: 512, path: '/project/Makefile' },
                { name: 'release.v1', isDir: true, path: '/project/release.v1' },
              ],
            });
          }
        });
        return requestId;
      }),
      onMessage: vi.fn((cb: (msg: Record<string, unknown>) => void) => {
        listeners.push(cb);
        return () => {
          const idx = listeners.indexOf(cb);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      }),
    } as unknown as WsClient;

    const makefile = await inspectLocalPathMetadata(fakeWs, '/project/Makefile', 'deck_demo_brain');
    expect(makefile).toEqual({ exists: true, isDir: false, sizeBytes: 512, resolvedPath: '/project/Makefile' });

    const releaseDir = await inspectLocalPathMetadata(fakeWs, '/project/release.v1', 'deck_demo_brain');
    expect(releaseDir).toEqual({ exists: true, isDir: true, resolvedPath: '/project/release.v1' });

    const missing = await inspectLocalPathMetadata(fakeWs, '/project/does-not-exist.txt', 'deck_demo_brain');
    expect(missing).toEqual({ exists: false, isDir: false, resolvedPath: '/project/does-not-exist.txt' });
  });

  it('verifies Windows drive letters and UNC share roots against fsListDir instead of trusting syntax', async () => {
    const listeners: Array<(msg: Record<string, unknown>) => void> = [];
    const fakeWs = {
      fsListDir: vi.fn((path: string) => {
        const requestId = `root_${Math.random()}`;
        queueMicrotask(() => {
          for (const listener of listeners) {
            if (path === 'C:\\') {
              listener({ type: 'fs.ls_response', requestId, path, resolvedPath: 'C:\\', status: 'ok', entries: [] });
            } else {
              listener({ type: 'fs.ls_response', requestId, path, status: 'error', error: 'ENOENT' });
            }
          }
        });
        return requestId;
      }),
      onMessage: vi.fn((cb: (msg: Record<string, unknown>) => void) => {
        listeners.push(cb);
        return () => {
          const idx = listeners.indexOf(cb);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      }),
    } as unknown as WsClient;

    expect(await inspectLocalPathMetadata(fakeWs, 'C:\\', 'deck_demo_brain')).toEqual({
      exists: true,
      isDir: true,
      resolvedPath: 'C:\\',
    });
    expect(await inspectLocalPathMetadata(fakeWs, 'Z:\\', 'deck_demo_brain')).toEqual({
      exists: false,
      isDir: false,
      resolvedPath: 'Z:\\',
    });
    expect(await inspectLocalPathMetadata(fakeWs, '\\\\missing\\share', 'deck_demo_brain')).toEqual({
      exists: false,
      isDir: false,
      resolvedPath: '\\\\missing\\share',
    });
    expect(fakeWs.fsListDir).toHaveBeenCalledTimes(3);
  });
});

describe('DeliverablesBar', () => {
  const baseProps = () => ({
    expanded: false,
    onExpandedChange: vi.fn(),
    items: [] as DeliverableRecord[],
    total: 0,
    page: 1,
    totalPages: 1,
    counts: { total: 0, pinned: 0, currentSession: 0 },
    scope: DELIVERABLE_SCOPES.ALL,
    category: 'all' as const,
    pinnedOnly: false,
    query: '',
    loading: false,
    mutating: false,
    error: null,
    currentServerId: 'srv_1',
    currentProjectDir: '/work',
    currentSessionName: 'deck_demo_brain',
    servers: [
      { id: 'srv_1', name: 'Box 1', online: true },
      { id: 'srv_2', name: 'Box 2', online: false },
    ],
    onScopeChange: vi.fn(),
    onCategoryChange: vi.fn(),
    onPinnedOnlyChange: vi.fn(),
    onQueryChange: vi.fn(),
    onPageChange: vi.fn(),
    onOpenItem: vi.fn(),
    onJumpToSource: vi.fn(),
    onUpdate: vi.fn().mockResolvedValue(makeDeliverable()),
    onTogglePin: vi.fn(),
    onDelete: vi.fn().mockResolvedValue(true),
    onRefresh: vi.fn(),
    onDismissError: vi.fn(),
    onClearFocus: vi.fn(),
  });

  it('orders scope tabs SESSION-first, defaults badge to currentSession, and falls back to total without sessionName', () => {
    const props = baseProps();
    const view0 = render(h(DeliverablesBar, props));
    expect(view0.queryByTestId('deliverables-count-sup')).toBeNull();
    cleanup();

    const viewSessionCount = render(h(DeliverablesBar, {
      ...props,
      expanded: true,
      scope: DELIVERABLE_SCOPES.SESSION,
      counts: { total: 42, pinned: 1, currentSession: 7 },
    }));
    expect(viewSessionCount.getByTestId('deliverables-count-sup').textContent).toBe('7');
    const tabLabels = viewSessionCount.getAllByRole('tab').map((el) => el.textContent);
    expect(tabLabels).toEqual([
      'deliverables.scope_session',
      'deliverables.scope_project',
      'deliverables.scope_server',
      'deliverables.scope_all',
    ]);
    expect(viewSessionCount.getAllByRole('tab')[0]!.getAttribute('aria-selected')).toBe('true');
    cleanup();

    const view99 = render(h(DeliverablesBar, { ...props, counts: { total: 150, pinned: 0, currentSession: 99 } }));
    expect(view99.getByTestId('deliverables-count-sup').textContent).toBe('99');
    cleanup();

    const view100 = render(h(DeliverablesBar, { ...props, counts: { total: 150, pinned: 0, currentSession: 100 } }));
    expect(view100.getByTestId('deliverables-count-sup').textContent).toBe('99+');
    cleanup();

    // Without currentSessionName, badge falls back to counts.total
    const viewNoSession = render(h(DeliverablesBar, {
      ...props,
      currentSessionName: null,
      counts: { total: 12, pinned: 0, currentSession: 0 },
    }));
    expect(viewNoSession.getByTestId('deliverables-count-sup').textContent).toBe('12');
  });

  it('clamps --deliverables-panel-max-h to the visible .chat-main and visualViewport bounds on mobile, and cleans up on close/unmount', () => {
    const props = baseProps();
    const wrapper = document.createElement('div');
    wrapper.className = 'chat-main';
    document.body.appendChild(wrapper);

    const origRect = Element.prototype.getBoundingClientRect;
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const vvListeners = new Map<string, Set<EventListener>>();
    const mockVV = {
      height: 700,
      width: 390,
      offsetTop: 0,
      offsetLeft: 0,
      addEventListener: vi.fn((type: string, cb: EventListener) => {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        vvListeners.get(type)?.delete(cb);
      }),
    };
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVV });

    let containerBottom = 560;
    Element.prototype.getBoundingClientRect = function mockGetRect() {
      if (this === wrapper) {
        return { top: 107, left: 0, right: 390, bottom: containerBottom, width: 390, height: containerBottom - 107, x: 0, y: 107, toJSON: () => {} } as DOMRect;
      }
      if ((this as HTMLElement).classList?.contains('deliverables-panel')) {
        return { top: 147, left: 8, right: 382, bottom: 547, width: 374, height: 400, x: 8, y: 147, toJSON: () => {} } as DOMRect;
      }
      return origRect.call(this);
    };

    try {
      const view = render(h(DeliverablesBar, { ...props, expanded: true }), { container: wrapper });
      const panel = view.getByTestId('deliverables-panel') as HTMLElement;
      expect(panel.classList.contains('is-desktop-portal')).toBe(false);
      expect(panel.parentElement).not.toBe(document.body);
      // min(560, 700) - 147 - 8 = 405
      expect(panel.style.getPropertyValue('--deliverables-panel-max-h')).toBe('405px');

      // Keyboard opens -> visualViewport shrinks to 310px -> clamps tightly and enters compact mode
      mockVV.height = 310;
      for (const cb of vvListeners.get('resize') ?? []) cb(new Event('resize'));
      // min(560, 310) - 147 - 8 = 155
      expect(panel.style.getPropertyValue('--deliverables-panel-max-h')).toBe('155px');
      expect(panel.classList.contains('is-compact')).toBe(true);

      // 125% UI zoom (Chromium-scaled visual DOMRects): convert visual px back to layout px (no double-scaling)
      document.documentElement.style.setProperty('--imcodes-ui-zoom', '1.25');
      mockVV.height = 700;
      containerBottom = 700;
      window.dispatchEvent(new Event('imcodes:uiScaleChanged'));
      // (700 / 1.25) - (147 / 1.25) - 8 = 560 - 117.6 - 8 = 434.4 -> floor 434px
      expect(panel.style.getPropertyValue('--deliverables-panel-max-h')).toBe('434px');
      expect(panel.classList.contains('is-compact')).toBe(false);

      // WebKit-style unzoomed DOMRects (offsetHeight matches rect.height while zoom === 1.25)
      Object.defineProperty(panel, 'offsetHeight', { configurable: true, value: 400 });
      mockVV.height = 310;
      for (const cb of vvListeners.get('resize') ?? []) cb(new Event('resize'));
      // min(700, 310 / 1.25=248) - 147 - 8 = 93px
      expect(panel.style.getPropertyValue('--deliverables-panel-max-h')).toBe('93px');
      expect(panel.classList.contains('is-compact')).toBe(true);
      document.documentElement.style.removeProperty('--imcodes-ui-zoom');

      // Closing clears the inline CSS variable, compact flag, and removes visualViewport listeners
      view.rerender(h(DeliverablesBar, { ...props, expanded: false }));
      expect(panel.style.getPropertyValue('--deliverables-panel-max-h')).toBe('');
      expect(panel.classList.contains('is-compact')).toBe(false);
      expect(mockVV.removeEventListener).toHaveBeenCalled();

      view.unmount();
    } finally {
      document.documentElement.style.removeProperty('--imcodes-ui-zoom');
      Element.prototype.getBoundingClientRect = origRect;
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else delete (window as { visualViewport?: unknown }).visualViewport;
      if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth);
      wrapper.remove();
    }
  });

  it('portals wide full-height panel to document.body on desktop, handles zoom/interactions/resize/subcard isolation', () => {
    const props = baseProps();
    const wrapper = document.createElement('div');
    wrapper.className = 'chat-main';
    const titlebar = document.createElement('div');
    titlebar.className = 'chat-titlebar';
    wrapper.appendChild(titlebar);
    document.body.appendChild(wrapper);

    const origRect = Element.prototype.getBoundingClientRect;
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const mockVV = {
      height: 800,
      width: 1280,
      offsetTop: 0,
      offsetLeft: 0,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVV });

    let chatLeft = 240;
    let chatRight = 1280;
    let chatBottom = 720; // smaller than viewport to verify portal is NOT clamped to .chat-main bottom
    let titlebarBottom = 40;
    Element.prototype.getBoundingClientRect = function mockGetRect() {
      if (this === wrapper) {
        return { top: 0, left: chatLeft, right: chatRight, bottom: chatBottom, width: chatRight - chatLeft, height: chatBottom, x: chatLeft, y: 0, toJSON: () => {} } as DOMRect;
      }
      if (this === titlebar) {
        return { top: 0, left: chatLeft, right: chatRight, bottom: titlebarBottom, width: chatRight - chatLeft, height: titlebarBottom, x: chatLeft, y: 0, toJSON: () => {} } as DOMRect;
      }
      if ((this as HTMLElement).classList?.contains('deliverables-panel')) {
        return { top: titlebarBottom + 4, left: chatLeft + 8, right: chatRight - 8, bottom: 788, width: chatRight - chatLeft - 16, height: 788 - titlebarBottom - 4, x: chatLeft + 8, y: titlebarBottom + 4, toJSON: () => {} } as DOMRect;
      }
      return origRect.call(this);
    };

    try {
      const view = render(h(DeliverablesBar, { ...props, expanded: true }), {
        container: titlebar,
        baseElement: document.body,
      });
      let panel = view.getByTestId('deliverables-panel') as HTMLElement;
      expect(titlebar.querySelector('[data-testid="deliverables-panel"]')).toBeNull();
      expect(panel.parentElement).toBe(document.body);
      expect(panel.classList.contains('is-desktop-portal')).toBe(true);
      expect(panel.style.top).toBe('44px');
      expect(panel.style.left).toBe('248px');
      expect(panel.style.right).toBe('auto');
      // Capped at 720px on wide screens (available chat width is 1024px)
      expect(panel.style.width).toBe('720px');
      // 800 - 44 - 12 = 744px (reaches viewport bottom, NOT clamped to chatBottom=720)
      expect(panel.style.getPropertyValue('--deliverables-panel-max-h')).toBe('744px');

      // Narrower desktop chat pane (520px wide -> 504px available) fits inside pane without overflow
      chatRight = 760;
      fireEvent(window, new Event('resize'));
      expect(panel.style.left).toBe('248px');
      expect(panel.style.width).toBe('504px');
      chatRight = 1280;

      // 125% zoom (Chromium-scaled rects): converts visual px back to layout px
      document.documentElement.style.setProperty('--imcodes-ui-zoom', '1.25');
      window.dispatchEvent(new Event('imcodes:uiScaleChanged'));
      // top: round(40/1.25 + 4) = 36, left: round(240/1.25 + 8) = 200, right: round(1280/1.25 - 8) = 1016, available = 816 -> capped at 720
      // vvBottomLayout = 800 / 1.25 = 640, maxH = floor(640 - 36 - 12) = 592
      expect(panel.style.top).toBe('36px');
      expect(panel.style.left).toBe('200px');
      expect(panel.style.width).toBe('720px');
      expect(panel.style.getPropertyValue('--deliverables-panel-max-h')).toBe('592px');
      document.documentElement.style.removeProperty('--imcodes-ui-zoom');

      // Click inside portaled panel keeps it open
      fireEvent.click(panel.querySelector('.deliverables-panel-head')!);
      expect(props.onExpandedChange).not.toHaveBeenCalled();

      // Click on a detached node whose composedPath includes the portaled panel keeps it open
      const detachedChild = document.createElement('button');
      const pathClick = new MouseEvent('click', { bubbles: true });
      Object.defineProperty(pathClick, 'composedPath', { value: () => [detachedChild, panel, document.body, document, window] });
      document.dispatchEvent(pathClick);
      expect(props.onExpandedChange).not.toHaveBeenCalled();

      // Click outside both trigger and panel closes it
      const outside = document.createElement('div');
      document.body.appendChild(outside);
      fireEvent.click(outside);
      expect(props.onExpandedChange).toHaveBeenCalledWith(false);
      outside.remove();

      // Escape closes it
      props.onExpandedChange.mockClear();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(props.onExpandedChange).toHaveBeenCalledWith(false);

      // Resizing across 640px preserves search input focus, selection, and list scroll position
      const origScrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
      const origClientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get() { return (this as HTMLElement).classList?.contains('deliverables-list') ? 1000 : 0; },
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() { return (this as HTMLElement).classList?.contains('deliverables-list') ? 400 : 0; },
      });
      try {
        view.rerender(h(DeliverablesBar, { ...props, query: 'report', expanded: true }));
        panel = view.getByTestId('deliverables-panel') as HTMLElement;
        const desktopSearch = panel.querySelector('.deliverables-filters input[type="search"]') as HTMLInputElement;
        desktopSearch.focus();
        desktopSearch.setSelectionRange(2, 5);
        const desktopList = panel.querySelector('.deliverables-list') as HTMLElement;
        desktopList.scrollTop = 250;

        // Desktop -> mobile
        chatLeft = 0;
        chatRight = 390;
        mockVV.width = 390;
        Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
        fireEvent(window, new Event('resize'));
        panel = view.getByTestId('deliverables-panel') as HTMLElement;
        expect(panel.classList.contains('is-desktop-portal')).toBe(false);
        expect(panel.parentElement).not.toBe(document.body);
        expect(panel.style.top).toBe('');
        expect(panel.style.left).toBe('');
        expect(panel.style.width).toBe('');
        const mobileSearch = panel.querySelector('.deliverables-filters input[type="search"]') as HTMLInputElement;
        expect(mobileSearch.value).toBe('report');
        expect(document.activeElement).toBe(mobileSearch);
        expect(mobileSearch.selectionStart).toBe(2);
        expect(mobileSearch.selectionEnd).toBe(5);
        expect((panel.querySelector('.deliverables-list') as HTMLElement).scrollTop).toBe(250);

        // Mobile -> desktop restores focus, selection, and scroll again
        chatLeft = 240;
        chatRight = 1280;
        mockVV.width = 1280;
        Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
        fireEvent(window, new Event('resize'));
        panel = view.getByTestId('deliverables-panel') as HTMLElement;
        expect(panel.classList.contains('is-desktop-portal')).toBe(true);
        expect(panel.parentElement).toBe(document.body);
        const restoredSearch = panel.querySelector('.deliverables-filters input[type="search"]') as HTMLInputElement;
        expect(restoredSearch.value).toBe('report');
        expect(document.activeElement).toBe(restoredSearch);
        expect(restoredSearch.selectionStart).toBe(2);
        expect(restoredSearch.selectionEnd).toBe(5);
        expect((panel.querySelector('.deliverables-list') as HTMLElement).scrollTop).toBe(250);
      } finally {
        if (origScrollHeightDesc) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeightDesc);
        else delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
        if (origClientHeightDesc) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeightDesc);
        else delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
      }

      // Closing clears inline vars and unmounts cleanly
      view.rerender(h(DeliverablesBar, { ...props, expanded: false }));
      expect(view.queryByTestId('deliverables-panel')).toBeNull();
      view.unmount();

      // Inside .subcard-preview / .subsession-window stays inline even on 1280px desktop
      chatLeft = 240;
      chatRight = 1280;
      mockVV.width = 1280;
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
      for (const hostCls of ['subcard-preview', 'subsession-window']) {
        const subHost = document.createElement('div');
        subHost.className = hostCls;
        document.body.appendChild(subHost);
        const subView = render(h(DeliverablesBar, { ...props, expanded: true }), { container: subHost });
        const subPanel = subView.getByTestId('deliverables-panel') as HTMLElement;
        expect(subPanel.classList.contains('is-desktop-portal'), hostCls).toBe(false);
        expect(subPanel.parentElement, hostCls).not.toBe(document.body);
        subView.unmount();
        subHost.remove();
      }
    } finally {
      document.documentElement.style.removeProperty('--imcodes-ui-zoom');
      Element.prototype.getBoundingClientRect = origRect;
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else delete (window as { visualViewport?: unknown }).visualViewport;
      if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth);
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
      wrapper.remove();
    }
  });

  it('fetches and displays focused deliverable when filtered out of current page and disables deleted-server items', async () => {
    const focused = makeDeliverable({ id: 'del_offpage', title: 'Off-page Pack' });
    const deletedServerRec = makeDeliverable({
      id: 'del_deleted_srv',
      title: 'Ghost Host File',
      serverId: null,
      serverName: null,
      items: [makeItem({ id: 'gi_1', serverId: null, serverName: null, name: 'old.pdf' })],
    });
    apiMocks.getDeliverable.mockResolvedValue(focused);

    const props = {
      ...baseProps(),
      expanded: true,
      focusDeliverableId: 'del_offpage',
      items: [deletedServerRec],
      query: 'filtered',
    };
    const view = render(h(DeliverablesBar, props));
    await waitFor(() => expect(apiMocks.getDeliverable).toHaveBeenCalledWith('del_offpage'));
    await waitFor(() => expect(view.getByTestId('deliverables-focused-card')).toBeTruthy());
    expect(view.getByText('Off-page Pack')).toBeTruthy();

    // Deleted server item shows unavailable badge and disables title button.
    expect(view.getByText('deliverables.serverUnavailable')).toBeTruthy();
    const ghostBtn = view.getByText('Ghost Host File').closest('button')!;
    expect(ghostBtn.disabled).toBe(true);

    // Clearing focus preserves filter state.
    fireEvent.click(view.getByText('deliverables.backToList'));
    expect(props.onClearFocus).toHaveBeenCalledTimes(1);
  });

  it('never falls back from a deleted sub-item serverId to parent serverId, while keeping online child items usable when parent server is deleted', () => {
    const onOpenItem = vi.fn();
    const parentOnlineChildDeleted = makeDeliverable({
      id: 'del_mix_1',
      title: 'Mixed Bundle',
      serverId: 'srv_1',
      serverName: 'Box 1',
      items: [
        makeItem({ id: 'ci_deleted', name: 'ghost-b.pdf', serverId: null, serverName: 'Deleted Box', targetPath: '/work/shared.pdf' }),
        makeItem({ id: 'ci_ok', name: 'live-a.pdf', serverId: 'srv_1', serverName: 'Box 1', targetPath: '/work/live-a.pdf' }),
      ],
    });
    const parentDeletedChildOnline = makeDeliverable({
      id: 'del_mix_2',
      title: 'Orphan Parent Pack',
      serverId: null,
      serverName: null,
      items: [
        makeItem({ id: 'ci_live_2', name: 'still-here.pdf', serverId: 'srv_2', serverName: 'Box 2', targetPath: '/work/still-here.pdf' }),
      ],
    });

    const view = render(h(DeliverablesBar, {
      ...baseProps(),
      expanded: true,
      items: [parentOnlineChildDeleted, parentDeletedChildOnline],
      servers: [
        { id: 'srv_1', name: 'Box 1', online: true },
        { id: 'srv_2', name: 'Box 2', online: true },
      ],
      onOpenItem,
    }));

    // Deleted child chip on online parent MUST be disabled and never open on srv_1.
    const ghostChip = view.getByText('ghost-b.pdf').closest('button')!;
    expect(ghostChip.disabled).toBe(true);
    fireEvent.click(ghostChip);
    expect(onOpenItem).not.toHaveBeenCalled();

    // Online child on deleted parent MUST stay enabled and open normally.
    const orphanTitleBtn = view.getByText('Orphan Parent Pack').closest('button')!;
    expect(orphanTitleBtn.disabled).toBe(false);
    fireEvent.click(orphanTitleBtn);
    expect(onOpenItem).toHaveBeenCalledWith(parentDeletedChildOnline.items[0], parentDeletedChildOnline, 'preview');
    cleanup();

    // Single-item capsule with deleted child server hides Preview button.
    const capsuleSingleDeleted = makeDeliverable({
      id: 'del_cap_del',
      serverId: 'srv_1',
      items: [makeItem({ id: 'cd_1', serverId: null, targetPath: '/work/shared.pdf' })],
    });
    const capView = render(h(DeliverableInlineCapsules, {
      deliverables: [capsuleSingleDeleted],
      onOpenItem,
      onTogglePin: vi.fn(),
      onOpenInPanel: vi.fn(),
    }));
    expect(capView.queryByText('deliverables.preview')).toBeNull();
  });

  it('updates off-page focused card immediately after edit and consecutive pin/unpin toggles', async () => {
    const initial = makeDeliverable({ id: 'del_focus', title: 'Old Title', pinned: false });
    const renamed = makeDeliverable({ id: 'del_focus', title: 'New Title', pinned: false });
    const pinned = makeDeliverable({ id: 'del_focus', title: 'New Title', pinned: true });
    const unpinned = makeDeliverable({ id: 'del_focus', title: 'New Title', pinned: false });

    apiMocks.getDeliverable.mockResolvedValue(initial);
    const onUpdate = vi.fn().mockResolvedValue(renamed);
    const onTogglePin = vi.fn()
      .mockImplementationOnce(async () => {
        broadcastDeliverablesChanged({ action: 'update', deliverable: pinned, id: pinned.id });
        return pinned;
      })
      .mockImplementationOnce(async () => {
        broadcastDeliverablesChanged({ action: 'update', deliverable: unpinned, id: unpinned.id });
        return unpinned;
      });

    const view = render(h(DeliverablesBar, {
      ...baseProps(),
      expanded: true,
      focusDeliverableId: 'del_focus',
      items: [],
      query: 'unrelated-filter',
      onUpdate,
      onTogglePin,
    }));

    await waitFor(() => expect(view.getByTestId('deliverables-focused-card').textContent).toContain('Old Title'));

    // Edit title on off-page focused card.
    fireEvent.click(view.getByText(/deliverables\.edit/));
    fireEvent.input(view.getByLabelText('deliverables.editTitlePlaceholder'), { target: { value: 'New Title' } });
    fireEvent.click(view.getByText('common.save'));
    await waitFor(() => expect(view.getByTestId('deliverables-focused-card').textContent).toContain('New Title'));

    // Pin -> Unpin sequentially must send the updated record state each time.
    const getFocusedBtn = (pattern: RegExp) => {
      const card = view.getByTestId('deliverables-focused-card');
      const btn = Array.from(card.querySelectorAll('button')).find((b) => pattern.test(b.textContent ?? ''));
      expect(btn).toBeTruthy();
      return btn!;
    };
    fireEvent.click(getFocusedBtn(/☆\s*deliverables\.pin/));
    await waitFor(() => expect(view.getByTestId('deliverables-focused-card').textContent).toContain('deliverables.unpin'));
    expect(onTogglePin).toHaveBeenNthCalledWith(1, renamed);

    fireEvent.click(getFocusedBtn(/★\s*deliverables\.unpin/));
    await waitFor(() => expect(view.getByTestId('deliverables-focused-card').textContent).toContain('☆ deliverables.pin'));
    expect(onTogglePin).toHaveBeenNthCalledWith(2, pinned);
  });

  it('renders bundles, offline badge, unsafe URL guard, inline edit, delete-record confirm, jump, and pagination', async () => {
    const bundleItems = Array.from({ length: 5 }, (_, i) => makeItem({
      id: `bi_${i}`,
      name: `asset-${i}.mp4`,
      note: `note-${i}`,
      serverId: 'srv_2',
      serverName: 'Box 2',
      targetPath: `/work/asset-${i}.mp4`,
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.VIDEO,
    }));
    const bundle = makeDeliverable({
      id: 'del_bundle',
      title: 'Promo Pack',
      summary: 'Video assets',
      tags: ['video', 'launch'],
      pinned: true,
      serverId: 'srv_2',
      serverName: 'Box 2',
      sourceEventId: 'evt_src_1',
      items: bundleItems,
    });
    const badUrl = makeDeliverable({
      id: 'del_bad_url',
      title: 'Unsafe',
      items: [makeItem({
        id: 'u1',
        kind: DELIVERABLE_ITEM_KINDS.URL,
        name: 'bad',
        targetPath: null,
        targetUrl: 'javascript:alert(1)',
        mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.URL,
      })],
    });
    const props = {
      ...baseProps(),
      expanded: true,
      items: [bundle, badUrl],
      total: 42,
      page: 2,
      totalPages: 3,
      counts: { total: 42, pinned: 1, currentSession: 2 },
    };

    const view = render(h(DeliverablesBar, props));
    expect(view.getByText('deliverables.offline')).toBeTruthy();

    const unsafeBtn = view.getByText('Unsafe').closest('button')!;
    expect(unsafeBtn.disabled).toBe(true);

    expect(view.getAllByText(/asset-\d\.mp4/)).toHaveLength(4);
    fireEvent.click(view.getByText('deliverables.expandAll({"count":5})'));
    expect(view.getByText('note-4')).toBeTruthy();

    fireEvent.click(view.getByText('deliverables.jumpToSource'));
    expect(props.onExpandedChange).toHaveBeenCalledWith(false);
    expect(props.onJumpToSource).toHaveBeenCalledWith(bundle);

    fireEvent.click(view.getAllByText(/deliverables\.edit/)[0]!);
    const titleInput = view.getByLabelText('deliverables.editTitlePlaceholder') as HTMLInputElement;
    const tagsInput = view.getByLabelText('deliverables.editTagsPlaceholder') as HTMLInputElement;
    fireEvent.input(titleInput, { target: { value: 'Promo Pack v2' } });
    fireEvent.input(tagsInput, { target: { value: 'v2, final' } });
    fireEvent.click(view.getByText('common.save'));
    await waitFor(() => expect(props.onUpdate).toHaveBeenCalledWith('del_bundle', {
      title: 'Promo Pack v2',
      summary: 'Video assets',
      tags: ['v2', 'final'],
    }));

    fireEvent.click(view.getAllByText(/deliverables\.deleteRecord/)[0]!);
    expect(view.getByText('deliverables.deleteRecordOnlyHint')).toBeTruthy();
    fireEvent.click(view.getByText('common.confirm'));
    await waitFor(() => expect(props.onDelete).toHaveBeenCalledWith('del_bundle'));

    fireEvent.click(view.getByText('deliverables.pageNext'));
    expect(props.onPageChange).toHaveBeenCalledWith(3);
    fireEvent.click(view.getByText('deliverables.pagePrev'));
    expect(props.onPageChange).toHaveBeenCalledWith(1);
  });

  it('supports quoting whole deliverables and expanded sub-items, disables unsafe URLs, and hides quote controls without onQuote', () => {
    const localItem = makeItem({
      id: 'q_local',
      kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
      name: 'report.pdf',
      targetPath: '/out/report.pdf',
      serverId: 'srv_2',
      serverName: 'Mac Mini',
      note: 'Final PDF',
    });
    const deletedLocalItem = makeItem({
      id: 'q_deleted',
      kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
      name: 'old.txt',
      targetPath: '/out/old.txt',
      serverId: null,
      serverName: null,
    });
    const cloudDocItem = makeItem({
      id: 'q_doc',
      kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
      name: 'Summary.docx',
      targetPath: null,
      cloudDocId: 'cdoc_xyz789',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.CLOUD_DOC,
    });
    const safeUrlItem = makeItem({
      id: 'q_url',
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: 'Docs',
      targetPath: null,
      targetUrl: 'https://example.com/docs',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.URL,
    });
    const unsafeUrlItem = makeItem({
      id: 'q_bad_url',
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: 'Evil Link',
      targetPath: null,
      targetUrl: 'javascript:alert(1)',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.URL,
    });
    const bundle = makeDeliverable({
      id: 'del_quote_bundle',
      title: 'Release Bundle',
      summary: 'All outputs',
      serverId: 'srv_1',
      items: [localItem, deletedLocalItem, cloudDocItem, safeUrlItem, unsafeUrlItem],
    });
    const singleBadUrl = makeDeliverable({
      id: 'del_quote_bad',
      title: 'Bad Single',
      items: [unsafeUrlItem],
    });

    // Without onQuote, quote buttons are hidden
    const noQuoteView = render(h(DeliverablesBar, {
      ...baseProps(),
      expanded: true,
      items: [bundle],
    }));
    expect(noQuoteView.queryAllByTestId('deliverable-quote-btn')).toHaveLength(0);
    cleanup();

    const onQuote = vi.fn();
    const onExpandedChange = vi.fn();
    const view = render(h(DeliverablesBar, {
      ...baseProps(),
      expanded: true,
      currentServerId: 'srv_1',
      servers: [
        { id: 'srv_1', name: 'Local', online: true },
        { id: 'srv_2', name: 'Mac Mini', online: true },
      ],
      items: [bundle, singleBadUrl],
      onQuote,
      onExpandedChange,
    }));

    const cardQuoteBtns = view.getAllByTestId('deliverable-quote-btn') as HTMLButtonElement[];
    expect(cardQuoteBtns).toHaveLength(2);
    expect(cardQuoteBtns[0]!.disabled).toBe(false);
    expect(cardQuoteBtns[1]!.disabled).toBe(true);

    // Whole bundle quote
    fireEvent.click(cardQuoteBtns[0]!);
    expect(onQuote).toHaveBeenCalledTimes(1);
    const wholeText = onQuote.mock.calls[0]![0] as string;
    expect(wholeText).toContain('Release Bundle');
    expect(wholeText).toContain('All outputs');
    expect(wholeText).toContain('[Mac Mini (srv_2)] /out/report.pdf — Final PDF');
    expect(wholeText).toContain('- /out/old.txt');
    expect(wholeText).not.toContain('[Local (srv_1)] /out/old.txt');
    expect(wholeText).toContain('[CloudDoc: Summary.docx | id=cdoc_xyz789]');
    expect(wholeText).toContain('Docs: https://example.com/docs');
    expect(wholeText).not.toContain('javascript:');
    expect(onExpandedChange).toHaveBeenCalledWith(false);

    // Expand bundle and quote individual sub-items
    fireEvent.click(view.getByText('deliverables.expandAll({"count":5})'));
    const itemQuoteBtns = view.getAllByTestId('deliverable-item-quote-btn') as HTMLButtonElement[];
    expect(itemQuoteBtns).toHaveLength(5);
    expect(itemQuoteBtns[4]!.disabled).toBe(true);

    onQuote.mockClear();
    onExpandedChange.mockClear();
    fireEvent.click(itemQuoteBtns[0]!);
    expect(onQuote).toHaveBeenCalledWith('[Mac Mini (srv_2)] /out/report.pdf — Final PDF');
    expect(onExpandedChange).toHaveBeenCalledWith(false);

    onQuote.mockClear();
    onExpandedChange.mockClear();
    fireEvent.click(itemQuoteBtns[1]!);
    expect(onQuote).toHaveBeenCalledWith('/out/old.txt');
    expect(onExpandedChange).toHaveBeenCalledWith(false);

    onQuote.mockClear();
    onExpandedChange.mockClear();
    fireEvent.click(itemQuoteBtns[2]!);
    expect(onQuote).toHaveBeenCalledWith('[CloudDoc: Summary.docx | id=cdoc_xyz789]');
    expect(onExpandedChange).toHaveBeenCalledWith(false);

    onQuote.mockClear();
    onExpandedChange.mockClear();
    fireEvent.click(itemQuoteBtns[3]!);
    expect(onQuote).toHaveBeenCalledWith('Docs: https://example.com/docs');
    expect(onExpandedChange).toHaveBeenCalledWith(false);

    // Clicking disabled unsafe URL item quote does nothing
    onQuote.mockClear();
    fireEvent.click(itemQuoteBtns[4]!);
    expect(onQuote).not.toHaveBeenCalled();
  });
});

describe('deliverable-quote helpers', () => {
  it('formats local, cross-server, dir, CloudDoc, safe/unsafe URLs, and sanitizes control characters', () => {
    const rec = makeDeliverable({
      id: 'del_fmt',
      title: 'Q4\nSummary',
      summary: 'Final\tnumbers',
      serverId: 'srv_1',
    });
    const localSame = makeItem({ id: 'f1', name: 'a.txt', targetPath: '/work/a.txt', serverId: 'srv_1' });
    const localRemote = makeItem({ id: 'f2', name: 'b.txt', targetPath: '/work/b.txt', serverId: 'srv_2', serverName: null });
    const localDir = makeItem({ id: 'f3', kind: DELIVERABLE_ITEM_KINDS.LOCAL_DIR, name: 'dist', targetPath: '/work/dist', serverId: 'srv_2', serverName: 'Builder' });
    const deletedLocal = makeItem({ id: 'f4', name: 'gone.txt', targetPath: '/work/gone.txt', serverId: null, serverName: null });
    const cloudDoc = makeItem({ id: 'f5', kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC, name: 'Plan.docx', targetPath: null, cloudDocId: 'cdoc_plan123', note: 'v2' });
    const safeUrl = makeItem({ id: 'f6', kind: DELIVERABLE_ITEM_KINDS.URL, name: 'Preview', targetPath: null, targetUrl: 'https://example.com/p' });
    const dataUrl = makeItem({ id: 'f7', kind: DELIVERABLE_ITEM_KINDS.URL, name: 'data:text/html,boom', targetPath: null, targetUrl: 'data:text/html,<script>1</script>' });

    const ctx = { currentServerId: 'srv_1', resolveServerName: (id: string) => (id === 'srv_2' ? 'Build Host' : undefined) };
    expect(formatDeliverableItemQuote(localSame, rec, ctx)).toBe('/work/a.txt');
    expect(formatDeliverableItemQuote(localRemote, rec, ctx)).toBe('[Build Host (srv_2)] /work/b.txt');
    expect(formatDeliverableItemQuote(localDir, rec, ctx)).toBe('[Builder (srv_2)] /work/dist');
    expect(formatDeliverableItemQuote(deletedLocal, rec, ctx)).toBe('/work/gone.txt');
    expect(formatDeliverableItemQuote(cloudDoc, rec, ctx)).toBe('[CloudDoc: Plan.docx | id=cdoc_plan123] — v2');
    expect(formatDeliverableItemQuote(safeUrl, rec, ctx)).toBe('Preview: https://example.com/p');
    expect(formatDeliverableItemQuote(dataUrl, rec, ctx)).toBe('');
    expect(isDeliverableItemQuotable(dataUrl)).toBe(false);
    expect(isDeliverableQuotable(makeDeliverable({ id: 'del_d', items: [dataUrl] }))).toBe(false);

    // Single CloudDoc keeps canonical token intact and sanitizes title/summary newlines
    const singleDocRec = makeDeliverable({ id: 'del_doc', title: 'Plan.docx', summary: 'One\nline', items: [cloudDoc] });
    expect(formatDeliverableQuote(singleDocRec, ctx)).toBe('[CloudDoc: Plan.docx | id=cdoc_plan123] — v2\nOne line');

    // Bundle skips unsafe item with unsafe name completely
    const mixedBundle = makeDeliverable({ id: 'del_mix', title: 'Q4\nSummary', summary: 'Final\tnumbers', items: [localSame, dataUrl, cloudDoc] });
    expect(formatDeliverableQuote(mixedBundle, ctx)).toBe(
      'Q4 Summary\nFinal numbers\n- /work/a.txt\n- [CloudDoc: Plan.docx | id=cdoc_plan123] — v2',
    );
  });

  it('preserves local paths with internal control characters reversibly and blocks unsafe URL schemes anywhere in display text', () => {
    const rec = makeDeliverable({ id: 'del_edge', title: 'Preview (javascript:example)', summary: 'Note (vbscript:msgbox(1))', serverId: 'srv_1' });

    // Local paths containing tab, newline, or surrounding quotes round-trip uniquely via JSON.parse
    const tabPath = '/work/source\tartifact.txt';
    const plainConcat = '/work/sourceartifact.txt';
    const newlinePath = '/work/dir\nline2/report.txt';
    const quotedPath = '"/work/source\\tartifact.txt"';

    const tabQuoted = formatDeliverableItemQuote(
      makeItem({ id: 'p1', name: 'artifact.txt', targetPath: tabPath, serverId: 'srv_2', serverName: 'srv_b' }),
      rec,
      { currentServerId: 'srv_1' },
    );
    expect(tabQuoted).toBe(`[srv_b (srv_2)] ${JSON.stringify(tabPath)}`);
    expect(JSON.parse(tabQuoted.replace(/^\[srv_b \(srv_2\)\] /, ''))).toBe(tabPath);
    expect(tabQuoted).not.toContain(plainConcat);

    const plainQuoted = formatDeliverableItemQuote(
      makeItem({ id: 'p2', name: 'sourceartifact.txt', targetPath: plainConcat, serverId: 'srv_2', serverName: 'srv_b' }),
      rec,
      { currentServerId: 'srv_1' },
    );
    expect(plainQuoted).toBe(`[srv_b (srv_2)] ${plainConcat}`);
    expect(plainQuoted).not.toBe(tabQuoted);

    const nlQuoted = formatDeliverableItemQuote(
      makeItem({ id: 'p3', name: 'report.txt', targetPath: newlinePath, serverId: 'srv_2', serverName: null }),
      rec,
      { currentServerId: 'srv_1' },
    );
    expect(nlQuoted).toBe(`[srv_2] ${JSON.stringify(newlinePath)}`);
    expect(JSON.parse(nlQuoted.replace(/^\[srv_2\] /, ''))).toBe(newlinePath);

    const literalQuoted = formatDeliverableItemQuote(
      makeItem({ id: 'p4', name: 'quoted', targetPath: quotedPath, serverId: 'srv_1' }),
      rec,
      { currentServerId: 'srv_1' },
    );
    expect(literalQuoted).toBe(JSON.stringify(quotedPath));
    expect(JSON.parse(literalQuoted)).toBe(quotedPath);

    // Unsafe schemes embedded with prefixes, parens, mixed case, or tab/zero-width obfuscation are stripped
    const safeHttps = 'https://example.test/deliverable';
    const unsafeDisplayNames = [
      'Preview (javascript:example)',
      'Docs [JAVASCRIPT:alert(1)]',
      'Note (vbscript:msgbox(1))',
      'Preview (data:text/html,<script>1</script>)',
      'Preview (DATA:,hello)',
      'Preview (data:)',
      'Preview (java\tscript:void(0))',
      'Preview (javascript\u200b:void(0))',
    ];
    for (const badName of unsafeDisplayNames) {
      const urlItem = makeItem({
        id: 'u_bad_name',
        kind: DELIVERABLE_ITEM_KINDS.URL,
        name: badName,
        note: 'See (javascript:badnote)',
        targetPath: null,
        targetUrl: safeHttps,
      });
      expect(formatDeliverableItemQuote(urlItem, rec)).toBe(safeHttps);
      const singleRec = makeDeliverable({ id: 'del_u', title: badName, summary: 'Click (data:text/html,x)', items: [urlItem] });
      expect(formatDeliverableQuote(singleRec)).toBe(safeHttps);
      const bundleRec = makeDeliverable({
        id: 'del_ub',
        title: badName,
        summary: 'Safe summary',
        items: [makeItem({ id: 'ok1', name: 'a.txt', targetPath: '/work/a.txt', serverId: 'srv_1' }), urlItem],
      });
      expect(formatDeliverableQuote(bundleRec)).toBe(`Safe summary\n- /work/a.txt\n- ${safeHttps}`);
    }

    // Legitimate display names remain intact
    for (const goodName of ['Data: Q4 Metrics', 'JavaScript Guide', 'metadata:overview', 'API Reference: v2']) {
      const urlItem = makeItem({
        id: 'u_ok_name',
        kind: DELIVERABLE_ITEM_KINDS.URL,
        name: goodName,
        targetPath: null,
        targetUrl: safeHttps,
      });
      expect(formatDeliverableItemQuote(urlItem, rec)).toBe(`${goodName}: ${safeHttps}`);
    }

    // Empty-items deliverable with only unsafe title/summary is not quotable
    expect(isDeliverableQuotable(makeDeliverable({ id: 'del_empty_bad', title: 'Preview (javascript:example)', summary: '', items: [] }))).toBe(false);

    // URL targets with embedded LF, CR, or TAB (ignored by WHATWG URL parser) are rejected everywhere
    const controlCharUrls = [
      'https://example.test/ok\njavascript:alert(1)',
      'https://example.test/ok\r\njavascript:alert(1)',
      'https://example.test/ok\tjavascript:alert(1)',
      'https://example.test/ok\rpath',
    ];
    for (const badTarget of controlCharUrls) {
      const badControlUrlItem = makeItem({
        id: 'u_ctrl',
        kind: DELIVERABLE_ITEM_KINDS.URL,
        name: 'Safe Label',
        targetPath: null,
        targetUrl: badTarget,
      });
      expect(isDeliverableItemQuotable(badControlUrlItem)).toBe(false);
      expect(isDeliverableQuotable(makeDeliverable({ id: 'del_u_ctrl', items: [badControlUrlItem] }))).toBe(false);
      const singleOut = formatDeliverableItemQuote(badControlUrlItem, rec);
      expect(singleOut).toBe('Safe Label');
      expect(singleOut).not.toMatch(/[\r\n\t]|javascript:/i);
      const bundleOut = formatDeliverableQuote(makeDeliverable({
        id: 'del_u_ctrl_b',
        title: 'Mixed',
        summary: '',
        items: [makeItem({ id: 'ok_f', name: 'a.txt', targetPath: '/work/a.txt', serverId: 'srv_1' }), badControlUrlItem],
      }));
      expect(bundleOut).toBe('Mixed\n- /work/a.txt\n- Safe Label');
      expect(bundleOut).not.toContain('https://example.test/ok');
      expect(bundleOut).not.toMatch(/javascript:/i);
    }

    // Normal HTTPS URL remains intact and quotable
    const validHttpsItem = makeItem({
      id: 'u_valid',
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: 'Release Notes',
      targetPath: null,
      targetUrl: 'https://example.test/releases?v=1#top',
    });
    expect(isDeliverableItemQuotable(validHttpsItem)).toBe(true);
    expect(formatDeliverableItemQuote(validHttpsItem, rec)).toBe('Release Notes: https://example.test/releases?v=1#top');
  });
});

describe('DeliverableInlineCapsules', () => {
  it('toggles between compact capsule and expanded bundle card with preview/pin/open-in-panel', () => {
    const items = Array.from({ length: 50 }, (_, i) => makeItem({
      id: `i_${i}`,
      name: `file-${i}.png`,
      note: i === 0 ? 'Hero frame' : '',
      targetPath: `/out/file-${i}.png`,
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.IMAGE,
    }));
    const rec = makeDeliverable({ id: 'del_big', title: 'Big Bundle', summary: 'Fifty renders', pinned: true, items });
    const onOpenItem = vi.fn();
    const onTogglePin = vi.fn();
    const onOpenInPanel = vi.fn();

    const view = render(h(DeliverableInlineCapsules, {
      deliverables: [rec],
      onOpenItem,
      onTogglePin,
      onOpenInPanel,
    }));

    const capsule = view.getByTestId('deliverable-capsule');
    expect(capsule.textContent).toContain('Big Bundle');
    expect(capsule.textContent).toContain('deliverables.fileCount({"count":50})');

    fireEvent.click(capsule.querySelector('.deliverable-capsule-toggle')!);
    expect(view.getByTestId('deliverable-expanded-card')).toBeTruthy();
    expect(view.getByText('Fifty renders')).toBeTruthy();
    expect(view.getByText('Hero frame')).toBeTruthy();
    expect(view.getAllByText(/file-\d+\.png/)).toHaveLength(50);

    fireEvent.click(view.getByText('file-0.png'));
    expect(onOpenItem).toHaveBeenCalledWith(items[0], rec, 'preview');

    fireEvent.click(view.getByText(/deliverables\.unpin/));
    expect(onTogglePin).toHaveBeenCalledWith(rec);

    fireEvent.click(view.getByText('deliverables.openInPanel'));
    expect(onOpenInPanel).toHaveBeenCalledWith(rec);

    fireEvent.click(view.getByText(/deliverables\.collapse/));
    expect(view.queryByTestId('deliverable-expanded-card')).toBeNull();
  });

  it('supports quoting from collapsed capsules, expanded cards, and per-item rows while stopping propagation', () => {
    const localItem = makeItem({ id: 'ci_1', name: 'build.zip', targetPath: '/out/build.zip', serverId: 'srv_1' });
    const cloudDocItem = makeItem({
      id: 'ci_2',
      kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
      name: 'Notes.docx',
      targetPath: null,
      cloudDocId: 'cdoc_notes1',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.CLOUD_DOC,
    });
    const safeUrlItem = makeItem({
      id: 'ci_3',
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: 'Demo',
      targetPath: null,
      targetUrl: 'https://example.com/demo',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.URL,
    });
    const badUrlItem = makeItem({
      id: 'ci_4',
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: 'Bad',
      targetPath: null,
      targetUrl: 'javascript:alert(1)',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.URL,
    });
    const bundle = makeDeliverable({
      id: 'del_cap_q',
      title: 'Cap Bundle',
      items: [localItem, cloudDocItem, safeUrlItem, badUrlItem],
    });
    const badSingle = makeDeliverable({
      id: 'del_cap_bad',
      title: 'Bad Cap',
      items: [badUrlItem],
    });

    // Hidden when quote callbacks are omitted (e.g. preview mode)
    const noQuote = render(h(DeliverableInlineCapsules, {
      deliverables: [bundle],
      onOpenItem: vi.fn(),
      onTogglePin: vi.fn(),
      onOpenInPanel: vi.fn(),
    }));
    expect(noQuote.queryAllByTestId('deliverable-capsule-quote-btn')).toHaveLength(0);
    cleanup();

    const parentClick = vi.fn();
    const onQuoteDeliverable = vi.fn();
    const onQuoteItem = vi.fn();
    const wrapper = document.createElement('div');
    wrapper.addEventListener('click', parentClick);
    document.body.appendChild(wrapper);
    try {
      const view = render(h(DeliverableInlineCapsules, {
        deliverables: [bundle, badSingle],
        onOpenItem: vi.fn(),
        onTogglePin: vi.fn(),
        onOpenInPanel: vi.fn(),
        onQuoteDeliverable,
        onQuoteItem,
      }), { container: wrapper });

      const capQuoteBtns = view.getAllByTestId('deliverable-capsule-quote-btn') as HTMLButtonElement[];
      expect(capQuoteBtns).toHaveLength(2);
      expect(capQuoteBtns[0]!.disabled).toBe(false);
      expect(capQuoteBtns[1]!.disabled).toBe(true);

      fireEvent.click(capQuoteBtns[0]!);
      expect(onQuoteDeliverable).toHaveBeenCalledWith(bundle);
      expect(parentClick).not.toHaveBeenCalled();
      // Should NOT have toggled expanded state
      expect(view.queryByTestId('deliverable-expanded-card')).toBeNull();

      // Expand and quote whole bundle + sub-items
      fireEvent.click(view.getAllByTestId('deliverable-capsule')[0]!.querySelector('.deliverable-capsule-toggle')!);
      const expandedQuoteBtn = view.getByTestId('deliverable-quote-btn') as HTMLButtonElement;
      onQuoteDeliverable.mockClear();
      fireEvent.click(expandedQuoteBtn);
      expect(onQuoteDeliverable).toHaveBeenCalledWith(bundle);
      expect(parentClick).not.toHaveBeenCalled();

      const itemQuoteBtns = view.getAllByTestId('deliverable-item-quote-btn') as HTMLButtonElement[];
      expect(itemQuoteBtns).toHaveLength(4);
      expect(itemQuoteBtns[3]!.disabled).toBe(true);
      fireEvent.click(itemQuoteBtns[1]!);
      expect(onQuoteItem).toHaveBeenCalledWith(cloudDocItem, bundle);
      expect(parentClick).not.toHaveBeenCalled();
      fireEvent.click(itemQuoteBtns[2]!);
      expect(onQuoteItem).toHaveBeenCalledWith(safeUrlItem, bundle);
      onQuoteItem.mockClear();
      fireEvent.click(itemQuoteBtns[3]!);
      expect(onQuoteItem).not.toHaveBeenCalled();
    } finally {
      wrapper.remove();
    }
  });
});

describe('ChatMarkdown deliverable bookmark action', () => {
  it('defers local file/dir classification to fs metadata and tracks savedLocalPaths', () => {
    const md = 'Output [Makefile](file:///project/Makefile), [release.v1](file:///project/release.v1), and [CloudDoc: Plan.md | id=cdoc_abc123]';
    const noCtx = render(h(ChatMarkdown, { text: md, onPathClick: vi.fn(), onCloudDocClick: vi.fn() }));
    expect(noCtx.queryAllByTestId('chat-save-deliverable-btn')).toHaveLength(0);
    cleanup();

    const onSave = vi.fn();
    const savedKeys = new Set([
      deliverableItemIdentityKey({ kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC, cloudDocId: 'cdoc_abc123' }),
    ]);
    const savedLocalPaths = new Set([
      localDeliverablePathLookupKey('srv_1', '/project/Makefile'),
    ]);
    const withCtx = render(
      h(ChatDeliverableBookmarkContext.Provider, {
        value: {
          serverId: 'srv_1',
          savedItemKeys: savedKeys,
          savedLocalPaths,
          saveLabel: 'Save to Deliverables',
          savedLabel: 'Saved to Deliverables',
          onSaveDeliverable: onSave,
        },
      }, h(ChatMarkdown, { text: md, onPathClick: vi.fn(), onCloudDocClick: vi.fn() })),
    );
    const btns = withCtx.getAllByTestId('chat-save-deliverable-btn');
    expect(btns).toHaveLength(3);
    expect(btns[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(btns[1]!.getAttribute('aria-pressed')).toBe('false');
    expect(btns[2]!.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(btns[0]!);
    expect(onSave).toHaveBeenCalledWith({
      kind: 'local_auto',
      name: 'Makefile',
      targetPath: '/project/Makefile',
    });
    fireEvent.click(btns[1]!);
    expect(onSave).toHaveBeenCalledWith({
      kind: 'local_auto',
      name: 'release.v1',
      targetPath: '/project/release.v1',
    });
    fireEvent.click(btns[2]!);
    expect(onSave).toHaveBeenCalledWith({
      kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
      cloudDocId: 'cdoc_abc123',
      name: 'Plan.md',
    });
  });
});

describe('useDeliverables hook', () => {
  it('defaults scope to SESSION (fallback ALL without sessionName), resets scope/page on window switch, loads all session pages past 200 items, clamps page after delete, and ignores stale disable/session writes', async () => {
    apiMocks.listDeliverables.mockImplementation(async (params: { scope?: string; page?: number }) => {
      if (params.scope === DELIVERABLE_SCOPES.SESSION) {
        const p = params.page ?? 1;
        const count = p <= 4 ? 50 : 20;
        const items = Array.from({ length: count }, (_, i) => makeDeliverable({
          id: `s_p${p}_${i}`,
          title: `S${p}-${i}`,
          serverId: 'srv_1',
          items: [makeItem({
            id: `si_${p}_${i}`,
            serverId: p === 1 && i === 0 ? null : 'srv_1',
            targetPath: p === 1 && i === 0 ? '/work/deleted-child.pdf' : `/work/s_${p}_${i}.pdf`,
          })],
        }));
        return {
          items,
          total: 220,
          page: p,
          pageSize: 50,
          totalPages: 5,
          counts: { total: 220, pinned: 0, currentSession: 220 },
        };
      }
      const p = params.page ?? 1;
      return {
        items: [makeDeliverable({ id: `panel_p${p}` })],
        total: p === 1 ? 21 : 21,
        page: p,
        pageSize: 20,
        totalPages: 2,
        counts: { total: 21, pinned: 0, currentSession: 21 },
      };
    });
    apiMocks.deleteDeliverable.mockResolvedValue(true);

    let hookApi!: ReturnType<typeof useDeliverables>;
    function Harness({ enabled = true, serverId = 'srv_1', sessionName = 'deck_demo_brain', refreshSignal = 'init' }: {
      enabled?: boolean;
      serverId?: string | null;
      sessionName?: string | null;
      refreshSignal?: string;
    }) {
      hookApi = useDeliverables({
        serverId,
        sessionName,
        projectDir: '/work',
        enabled,
        refreshSignal,
      });
      return h('div', { 'data-testid': 'state' }, `${hookApi.sessionDeliverables.length}:${hookApi.page}:${hookApi.totalPages}`);
    }

    const view = render(h(Harness, {}));
    // Defaults to SESSION scope when sessionName is set.
    expect(hookApi.scope).toBe(DELIVERABLE_SCOPES.SESSION);
    await waitFor(() => expect(view.getByTestId('state').textContent).toBe('220:1:5'));
    // Deleted child sub-item on online parent must NOT pollute savedLocalPaths for parent server.
    expect(hookApi.savedLocalPaths.has(localDeliverablePathLookupKey('srv_1', '/work/deleted-child.pdf'))).toBe(false);
    expect(hookApi.savedLocalPaths.has(localDeliverablePathLookupKey('srv_1', '/work/s_5_0.pdf'))).toBe(true);

    // Switch to ALL scope (2 pages), move to page 2 and delete last item -> page clamps back to 1.
    hookApi.setScope(DELIVERABLE_SCOPES.ALL);
    await waitFor(() => expect(view.getByTestId('state').textContent).toBe('220:1:2'));
    hookApi.setPage(2);
    await waitFor(() => expect(view.getByTestId('state').textContent).toBe('220:2:2'));
    await hookApi.remove('panel_p2');
    await waitFor(() => expect(hookApi.page).toBe(1));

    // In-place tool.result completion key change triggers debounced refresh.
    const callsBefore = apiMocks.listDeliverables.mock.calls.length;
    view.rerender(h(Harness, { refreshSignal: '10|r:evt_tool:ok:0:d:42' }));
    await waitFor(() => expect(apiMocks.listDeliverables.mock.calls.length).toBeGreaterThan(callsBefore), { timeout: 2_000 });

    // Stale record response after session switch must not pollute the new session,
    // and scope/page immediately reset to SESSION / 1 on window switch.
    hookApi.setScope(DELIVERABLE_SCOPES.ALL);
    hookApi.setPage(2);
    await waitFor(() => expect(hookApi.scope).toBe(DELIVERABLE_SCOPES.ALL));
    let resolveRecord!: (v: unknown) => void;
    apiMocks.recordDeliverable.mockReturnValueOnce(new Promise((res) => { resolveRecord = res; }));
    const recordPromise = hookApi.record({
      title: 'Old Session Item',
      source: DELIVERABLE_SOURCES.MANUAL,
      serverId: 'srv_1',
      sessionName: 'deck_demo_brain',
      items: [{ kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE, name: 'old.txt', targetPath: '/work/old.txt' }],
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 0, pinned: 0, currentSession: 0 },
    });
    view.rerender(h(Harness, { sessionName: 'deck_other_brain' }));
    expect(hookApi.scope).toBe(DELIVERABLE_SCOPES.SESSION);
    expect(hookApi.page).toBe(1);
    await waitFor(() => expect(hookApi.sessionDeliverables).toHaveLength(0));
    resolveRecord({ deliverable: makeDeliverable({ id: 'old_rec', sessionName: 'deck_demo_brain' }), created: true });
    await recordPromise;
    expect(hookApi.sessionDeliverables.some((d) => d.id === 'old_rec')).toBe(false);

    // Without sessionName, scope falls back to ALL.
    view.rerender(h(Harness, { sessionName: null }));
    expect(hookApi.scope).toBe(DELIVERABLE_SCOPES.ALL);

    // Disable cancels in-flight fetch response.
    let resolveSlow!: (v: unknown) => void;
    apiMocks.listDeliverables.mockReturnValueOnce(new Promise((res) => { resolveSlow = res; }));
    void hookApi.refresh();
    view.rerender(h(Harness, { enabled: false }));
    resolveSlow({
      items: [makeDeliverable({ id: 'ghost' })],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });
    await Promise.resolve();
    expect(hookApi.items).toHaveLength(0);
    expect(hookApi.sessionDeliverables).toHaveLength(0);
  });

  it('isolates scope, filters, page, items, and counts per window generation across A -> B -> A without leaking stale responses', async () => {
    const deferredByKey: Record<string, Array<(v: unknown) => void>> = {};
    const calls: Array<{ scope?: string; page?: number; sessionName?: string }> = [];
    const queueDeferred = (key: string) => new Promise((resolve) => {
      if (!deferredByKey[key]) deferredByKey[key] = [];
      deferredByKey[key]!.push(resolve);
    });
    const resolveKey = (key: string, value: unknown) => {
      for (const fn of deferredByKey[key] ?? []) fn(value);
      deferredByKey[key] = [];
    };

    apiMocks.listDeliverables.mockImplementation((params: { scope?: string; page?: number; sessionName?: string }) => {
      calls.push({ scope: params.scope, page: params.page, sessionName: params.sessionName });
      const key = `${params.sessionName ?? ''}:${params.scope ?? ''}:${params.page ?? 0}`;
      return queueDeferred(key);
    });

    let hookApi!: ReturnType<typeof useDeliverables>;
    function Harness({ sessionName }: { sessionName: string }) {
      hookApi = useDeliverables({
        serverId: 'srv_1',
        sessionName,
        projectDir: '/work',
        enabled: true,
      });
      return h('div', { 'data-testid': 'win-state' }, `${hookApi.scope}:${hookApi.page}:${hookApi.counts.currentSession}:${hookApi.items.map((i) => i.id).join(',')}`);
    }

    // 1. Window A starts at SESSION page 1, then user selects ALL page 2 with filters.
    const view = render(h(Harness, { sessionName: 'deck_win_a' }));
    await waitFor(() => expect(deferredByKey['deck_win_a:session:1']?.length).toBeGreaterThan(0));
    resolveKey('deck_win_a:session:1', {
      items: [makeDeliverable({ id: 'a_s1', sessionName: 'deck_win_a' })],
      total: 27,
      page: 1,
      pageSize: 20,
      totalPages: 2,
      counts: { total: 27, pinned: 1, currentSession: 27 },
    });
    await waitFor(() => expect(hookApi.counts.currentSession).toBe(27));

    hookApi.setScope(DELIVERABLE_SCOPES.ALL);
    await waitFor(() => expect(hookApi.scope).toBe(DELIVERABLE_SCOPES.ALL));
    hookApi.setCategory(DELIVERABLE_MEDIA_CATEGORIES.CODE);
    hookApi.setPinnedOnly(true);
    hookApi.setPage(2);
    await waitFor(() => expect(hookApi.page).toBe(2));
    await waitFor(() => expect(deferredByKey['deck_win_a:all:2']?.length).toBeGreaterThan(0));
    resolveKey('deck_win_a:all:2', {
      items: [makeDeliverable({ id: 'a_all_p2', sessionName: 'deck_win_a' })],
      total: 27,
      page: 2,
      pageSize: 20,
      totalPages: 2,
      counts: { total: 27, pinned: 1, currentSession: 27 },
    });
    await waitFor(() => expect(hookApi.items.map((i) => i.id)).toEqual(['a_all_p2']));

    // 2. Switch to Window B while B's response is still pending:
    // scope/page/filters reset immediately and A's items/counts MUST NOT leak.
    calls.length = 0;
    view.rerender(h(Harness, { sessionName: 'deck_win_b' }));
    expect(hookApi.scope).toBe(DELIVERABLE_SCOPES.SESSION);
    expect(hookApi.page).toBe(1);
    expect(hookApi.category).toBe('all');
    expect(hookApi.pinnedOnly).toBe(false);
    expect(hookApi.items).toHaveLength(0);
    expect(hookApi.counts).toEqual({ total: 0, pinned: 0, currentSession: 0 });
    expect(hookApi.loading).toBe(true);
    await waitFor(() => {
      expect(calls.some((c) => c.sessionName === 'deck_win_b' && c.scope === DELIVERABLE_SCOPES.SESSION && c.page === 1)).toBe(true);
    });

    // 3. Switch back to Window A WITHOUT touching B:
    // A MUST NOT resurrect old ALL page 2 or old items/counts, and delayed B MUST be ignored.
    view.rerender(h(Harness, { sessionName: 'deck_win_a' }));
    expect(hookApi.scope).toBe(DELIVERABLE_SCOPES.SESSION);
    expect(hookApi.page).toBe(1);
    expect(hookApi.category).toBe('all');
    expect(hookApi.pinnedOnly).toBe(false);
    expect(hookApi.items).toHaveLength(0);
    expect(hookApi.counts).toEqual({ total: 0, pinned: 0, currentSession: 0 });

    resolveKey('deck_win_b:session:1', {
      items: [makeDeliverable({ id: 'b_stale', sessionName: 'deck_win_b' })],
      total: 99,
      page: 1,
      pageSize: 20,
      totalPages: 2,
      counts: { total: 99, pinned: 0, currentSession: 99 },
    });
    await Promise.resolve();
    expect(hookApi.items).toHaveLength(0);
    expect(hookApi.counts.currentSession).toBe(0);

    await waitFor(() => expect(deferredByKey['deck_win_a:session:1']?.length).toBeGreaterThan(0));
    resolveKey('deck_win_a:session:1', {
      items: [makeDeliverable({ id: 'a_fresh', sessionName: 'deck_win_a' })],
      total: 3,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 27, pinned: 1, currentSession: 3 },
    });
    await waitFor(() => expect(hookApi.items.map((i) => i.id)).toEqual(['a_fresh']));
    expect(hookApi.counts.currentSession).toBe(3);
  });
});

describe('ChatView deliverable entry-point integration', () => {
  it('resolves a cross-session hidden tool.call jump to the owning assistant reply in destination ChatView', async () => {
    showToolCallsPref.value = false;
    apiMocks.listDeliverables.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 0, pinned: 0, currentSession: 0 },
    });

    const events: TimelineEvent[] = [
      { eventId: 'evt_u0', type: 'user.message', ts: 1_000, epoch: 1, seq: 1, sessionId: 'deck_target', source: 'daemon', confidence: 'high', payload: { text: 'First question' } },
      { eventId: 'evt_a0', type: 'assistant.text', ts: 5_000, epoch: 1, seq: 2, sessionId: 'deck_target', source: 'daemon', confidence: 'high', payload: { text: 'First answer', streaming: false } },
      { eventId: 'evt_u1', type: 'user.message', ts: 9_000, epoch: 1, seq: 3, sessionId: 'deck_target', source: 'daemon', confidence: 'high', payload: { text: 'Record deliverable' } },
      { eventId: 'evt_hidden_tool', type: 'tool.call', ts: 10_000, epoch: 1, seq: 4, sessionId: 'deck_target', source: 'daemon', confidence: 'high', payload: { tool: 'record_deliverable', input: {} } },
      { eventId: 'evt_a1', type: 'assistant.text', ts: 14_000, epoch: 1, seq: 5, sessionId: 'deck_target', source: 'daemon', confidence: 'high', payload: { text: 'Saved bundle here', streaming: false } },
    ];

    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_target',
      eventId: 'evt_hidden_tool',
      eventTs: 10_000,
      deliverableId: 'del_hidden_jump',
      source: DELIVERABLE_SOURCES.MCP,
      recordCreatedAt: 10_000,
    });

    const view = render(h(ChatView, {
      events,
      loading: false,
      sessionId: 'deck_target',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));

    await waitFor(() => {
      const target = view.container.querySelector('[data-event-id="evt_a1"]');
      expect(target?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('loads older context before highlighting when a cross-session hidden tool.call is not yet loaded in destination ChatView', async () => {
    showToolCallsPref.value = false;
    const oldDeliverable = makeDeliverable({
      id: 'del_old_jump',
      title: 'Old Turn Bundle',
      source: DELIVERABLE_SOURCES.MCP,
      serverId: 'srv_1',
      sessionName: 'deck_target_old',
      sourceEventId: 'evt_tool_1100',
      sourceEventTs: 1_100,
      createdAt: 1_100,
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [oldDeliverable],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    const newReplyOnly: TimelineEvent[] = [
      { eventId: 'evt_a_8000', type: 'assistant.text', ts: 8_000, epoch: 1, seq: 10, sessionId: 'deck_target_old', source: 'daemon', confidence: 'high', payload: { text: 'New unrelated reply', streaming: false } },
    ];
    const fullWithOldTurn: TimelineEvent[] = [
      { eventId: 'evt_u_900', type: 'user.message', ts: 900, epoch: 1, seq: 1, sessionId: 'deck_target_old', source: 'daemon', confidence: 'high', payload: { text: 'Old question' } },
      { eventId: 'evt_tool_1100', type: 'tool.call', ts: 1_100, epoch: 1, seq: 2, sessionId: 'deck_target_old', source: 'daemon', confidence: 'high', payload: { tool: 'record_deliverable', input: {} } },
      { eventId: 'evt_a_1500', type: 'assistant.text', ts: 1_500, epoch: 1, seq: 3, sessionId: 'deck_target_old', source: 'daemon', confidence: 'high', payload: { text: 'Old owning reply', streaming: false } },
      { eventId: 'evt_u_7900', type: 'user.message', ts: 7_900, epoch: 1, seq: 9, sessionId: 'deck_target_old', source: 'daemon', confidence: 'high', payload: { text: 'New question' } },
      ...newReplyOnly,
    ];

    let view!: ReturnType<typeof render>;
    const onLoadMessageContext = vi.fn(async (eventId: string, eventTs: number) => {
      expect(eventId).toBe('evt_tool_1100');
      expect(eventTs).toBe(1_100);
      view.rerender(h(ChatView, {
        events: fullWithOldTurn,
        loading: false,
        sessionId: 'deck_target_old',
        serverId: 'srv_1',
        workdir: '/project',
        messagePinsEnabled: true,
        onLoadMessageContext,
      }));
      return true;
    });

    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_target_old',
      eventId: 'evt_tool_1100',
      eventTs: 1_100,
      deliverableId: 'del_old_jump',
      source: DELIVERABLE_SOURCES.MCP,
      recordCreatedAt: 1_100,
    });

    view = render(h(ChatView, {
      events: newReplyOnly,
      loading: false,
      sessionId: 'deck_target_old',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      onLoadMessageContext,
    }));

    await waitFor(() => expect(onLoadMessageContext).toHaveBeenCalledWith('evt_tool_1100', 1_100), { timeout: 2_000 });
    expect(view.container.querySelector('[data-event-id="evt_a_8000"]')?.classList.contains('chat-pin-located')).toBe(false);

    await waitFor(() => {
      const oldTarget = view.container.querySelector('[data-event-id="evt_a_1500"]');
      expect(oldTarget?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    expect(view.container.querySelector('[data-event-id="evt_a_8000"]')?.classList.contains('chat-pin-located')).toBe(false);
    const capsules = view.container.querySelectorAll('[data-testid="deliverable-capsule"]');
    expect(capsules).toHaveLength(1);
    expect(view.container.querySelector('[data-event-id="evt_a_8000"]')?.closest('.chat-event.chat-assistant')?.querySelector('[data-testid="deliverable-capsule"]')).toBeNull();
    expect(view.container.querySelector('[data-event-id="evt_a_1500"]')?.closest('.chat-event.chat-assistant')?.querySelector('[data-testid="deliverable-capsule"]')).not.toBeNull();
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('bookmarks a no-extension file via fsListDir real metadata and mounts its inline capsule', async () => {
    showToolCallsPref.value = true;
    apiMocks.listDeliverables.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 0, pinned: 0, currentSession: 0 },
    });
    apiMocks.recordDeliverable.mockImplementation(async (input: Record<string, unknown>) => {
      const rawItems = (input.items as Array<Record<string, unknown>>)[0]!;
      return {
        created: true,
        deliverable: makeDeliverable({
          id: 'del_makefile',
          title: String(input.title),
          source: DELIVERABLE_SOURCES.MANUAL,
          serverId: 'srv_1',
          sessionName: 'deck_bm',
          sourceEventId: String(input.sourceEventId),
          sourceEventTs: Number(input.sourceEventTs),
          items: [makeItem({
            id: 'item_mk',
            deliverableId: 'del_makefile',
            kind: rawItems.kind as DeliverableItem['kind'],
            name: String(rawItems.name),
            targetPath: String(rawItems.targetPath),
            sizeBytes: rawItems.sizeBytes as number | undefined,
            serverId: 'srv_1',
          })],
        }),
      };
    });

    const listeners: Array<(msg: Record<string, unknown>) => void> = [];
    const fakeWs = {
      connected: true,
      fsListDir: vi.fn((path: string) => {
        const requestId = `bm_${Math.random()}`;
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({
              type: 'fs.ls_response',
              requestId,
              path,
              resolvedPath: '/project',
              status: 'ok',
              entries: [{ name: 'Makefile', isDir: false, size: 777, path: '/project/Makefile' }],
            });
          }
        });
        return requestId;
      }),
      onMessage: vi.fn((cb: (msg: Record<string, unknown>) => void) => {
        listeners.push(cb);
        return () => {
          const idx = listeners.indexOf(cb);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      }),
      startProviderAuth: vi.fn(),
    } as unknown as WsClient;

    const events: TimelineEvent[] = [
      {
        eventId: 'evt_mk_msg',
        type: 'assistant.text',
        ts: 20_000,
        epoch: 1,
        seq: 1,
        sessionId: 'deck_bm',
        source: 'daemon',
        confidence: 'high',
        payload: { text: 'Updated [Makefile](file:///project/Makefile)', streaming: false },
      },
    ];

    const view = render(h(ChatView, {
      events,
      loading: false,
      sessionId: 'deck_bm',
      serverId: 'srv_1',
      workdir: '/project',
      ws: fakeWs,
      messagePinsEnabled: true,
      onPreviewFile: vi.fn(),
    }));

    const saveBtn = await waitFor(() => {
      const btn = view.container.querySelector('[data-testid="chat-save-deliverable-btn"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(apiMocks.recordDeliverable).toHaveBeenCalledTimes(1));
    expect(fakeWs.fsListDir).toHaveBeenCalledWith('/project', true, true, expect.any(Object));
    expect(apiMocks.recordDeliverable).toHaveBeenCalledWith(expect.objectContaining({
      source: DELIVERABLE_SOURCES.MANUAL,
      sourceEventId: 'evt_mk_msg',
      items: [expect.objectContaining({
        kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
        targetPath: '/project/Makefile',
        sizeBytes: 777,
      })],
    }));

    await waitFor(() => {
      const capsule = view.container.querySelector('[data-testid="deliverable-capsule"]');
      expect(capsule?.textContent).toContain('Makefile');
    });
  });

  it('enables deliverables and inline capsule quoting independently when messagePinsEnabled is false (floating docs chat mode)', async () => {
    const floatDoc = makeDeliverable({
      id: 'del_float_1',
      title: 'Float Spec.docx',
      serverId: 'srv_1',
      sessionName: 'deck_float',
      sourceEventId: 'evt_float_1',
      sourceEventTs: 20_000,
      items: [makeItem({
        id: 'fi_1',
        kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
        name: 'Float Spec.docx',
        targetPath: null,
        cloudDocId: 'cdoc_float123',
        mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.CLOUD_DOC,
      })],
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [floatDoc],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    const onQuote = vi.fn();
    const events: TimelineEvent[] = [
      {
        eventId: 'evt_float_1',
        type: 'assistant.text',
        ts: 20_000,
        epoch: 1,
        seq: 1,
        sessionId: 'deck_float',
        source: 'daemon',
        confidence: 'high',
        payload: { text: 'Ready: [CloudDoc: Float Spec.docx | id=cdoc_float123]', streaming: false },
      },
    ];

    const view = render(h(ChatView, {
      events,
      loading: false,
      sessionId: 'deck_float',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: false,
      deliverablesEnabled: true,
      onQuote,
    }));

    // Pins stay hidden while deliverables trigger & inline capsule render
    expect(view.queryByTestId('message-pins-trigger')).toBeNull();
    expect(view.getByTestId('deliverables-trigger')).toBeTruthy();

    const capQuoteBtn = await waitFor(() => view.getByTestId('deliverable-capsule-quote-btn'));
    fireEvent.click(capQuoteBtn);
    expect(onQuote).toHaveBeenCalledWith('[CloudDoc: Float Spec.docx | id=cdoc_float123]\nAll final artifacts');

    // Expand inline capsule and quote from footer
    onQuote.mockClear();
    fireEvent.click(view.getByTestId('deliverable-capsule').querySelector('.deliverable-capsule-toggle')!);
    fireEvent.click(view.getByTestId('deliverable-expanded-card').querySelector('[data-testid="deliverable-quote-btn"]')!);
    expect(onQuote).toHaveBeenCalledWith('[CloudDoc: Float Spec.docx | id=cdoc_float123]\nAll final artifacts');
  });

  it('keeps pendingDeliverableSourceJump unconsumed while target ChatView is hidden and locates once visible becomes true', async () => {
    const events: TimelineEvent[] = [
      {
        eventId: 'evt_hidden_src',
        type: 'assistant.text',
        ts: 30_000,
        epoch: 1,
        seq: 1,
        sessionId: 'deck_hidden_target',
        source: 'daemon',
        confidence: 'high',
        payload: { text: 'Located deliverable output', streaming: false },
      },
    ];
    apiMocks.listDeliverables.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 0, pinned: 0, currentSession: 0 },
    });

    const view = render(h(ChatView, {
      events,
      loading: false,
      visible: false,
      sessionId: 'deck_hidden_target',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));

    const jumpReq = requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_hidden_target',
      eventId: 'evt_hidden_src',
      eventTs: 30_000,
      deliverableId: 'del_hidden_1',
      source: DELIVERABLE_SOURCES.MANUAL,
      recordCreatedAt: 30_500,
    });

    // While hidden, the pending jump must NOT be consumed or cleared.
    await new Promise((r) => setTimeout(r, 40));
    expect(peekPendingDeliverableSourceJump()?.requestId).toBe(jumpReq.requestId);
    expect(view.container.querySelector('.chat-pin-located')).toBeNull();

    // Once the kept-alive tab becomes visible, it consumes and highlights the source message.
    view.rerender(h(ChatView, {
      events,
      loading: false,
      visible: true,
      sessionId: 'deck_hidden_target',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));

    await waitFor(() => {
      const target = view.container.querySelector('[data-event-id="evt_hidden_src"]');
      expect(target?.classList.contains('chat-pin-located')).toBe(true);
    });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('forwards cross-server jump for a serverId absent from local deliverableServers instead of rejecting it as offline', async () => {
    const sharedRec = makeDeliverable({
      id: 'del_shared_remote',
      serverId: 'srv_shared_remote',
      serverName: 'Partner Box',
      sessionName: 'deck_shared_b',
      sourceEventId: 'evt_shared_remote_1',
      sourceEventTs: 40_000,
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [sharedRec],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    const view = render(h(ChatView, {
      events: [],
      loading: false,
      visible: true,
      sessionId: 'deck_alpha_brain',
      serverId: 'srv_local',
      workdir: '/project',
      messagePinsEnabled: true,
    }));

    const trigger = await view.findByTestId('deliverables-trigger');
    fireEvent.click(trigger);
    const jumpBtn = await view.findByText('deliverables.jumpToSource');
    fireEvent.click(jumpBtn);

    await waitFor(() => {
      expect(peekPendingDeliverableSourceJump()?.serverId).toBe('srv_shared_remote');
    });
    expect(peekPendingDeliverableSourceJump()?.sessionName).toBe('deck_shared_b');
    expect(peekPendingDeliverableSourceJump()?.eventId).toBe('evt_shared_remote_1');
    expect(view.container.textContent).not.toContain('deliverables.serverOffline');
  });

  it('skips redundant rerenders on initial disabled mount while still clearing loaded state when toggled off', async () => {
    const rec = makeDeliverable({
      id: 'del_toggle_off',
      serverId: 'srv_1',
      sessionName: 'deck_demo_brain',
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [rec],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    let renders = 0;
    let latest: ReturnType<typeof useDeliverables> | null = null;
    function Harness({ enabled }: { enabled: boolean }) {
      renders += 1;
      latest = useDeliverables({ serverId: 'srv_1', sessionName: 'deck_demo_brain', enabled });
      return h('div', { 'data-testid': 'count' }, String(latest.items.length));
    }

    const view = render(h(Harness, { enabled: false }));
    await waitFor(() => expect(apiMocks.listDeliverables).not.toHaveBeenCalled());
    // Initial mount with enabled=false must NOT trigger a second empty-state reset render.
    expect(renders).toBe(1);
    expect(latest!.items).toHaveLength(0);
    expect(latest!.sessionDeliverables).toHaveLength(0);
    expect(latest!.counts).toEqual({ total: 0, pinned: 0, currentSession: 0 });

    // Enabling loads real items and counts.
    view.rerender(h(Harness, { enabled: true }));
    await waitFor(() => expect(latest!.items).toHaveLength(1));
    expect(latest!.sessionDeliverables).toHaveLength(1);
    expect(latest!.counts).toEqual({ total: 1, pinned: 0, currentSession: 1 });

    // Disabling afterwards must still clear items, sessionDeliverables, and counts immediately.
    view.rerender(h(Harness, { enabled: false }));
    await waitFor(() => expect(latest!.items).toHaveLength(0));
    expect(latest!.sessionDeliverables).toHaveLength(0);
    expect(latest!.counts).toEqual({ total: 0, pinned: 0, currentSession: 0 });
    expect(latest!.loading).toBe(false);
    expect(latest!.error).toBeNull();
  });

  it('embeds mid-turn MCP deliverables (new empty eventId and historical mis-bound eventId) inside the final reply bubble and skips task-pair cards', async () => {
    const t170118 = 1_735_117_278_000;
    const t170200 = 1_735_117_320_000;
    const t170300 = 1_735_117_380_000;
    const t170400 = 1_735_117_440_000;
    const t170900 = 1_735_117_740_000;
    const t170905 = 1_735_117_745_000;

    // Unit check: matching and jump resolution agree identically for both new empty-eventId
    // and historical mis-bound MCP deliverables, skipping task-pair notification cards.
    const anchorItems = [
      { key: 'evt_prev_170118', type: 'assistant-block' as const, eventIds: ['evt_prev_170118'], ts: t170118 - 5_000, lastTs: t170118 },
      { key: 'evt_tp_1', type: 'assistant-block' as const, eventIds: ['evt_tp_1'], isTaskPairNotification: true, ts: t170200, lastTs: t170200 },
      { key: 'evt_tp_2', type: 'event' as const, eventId: 'evt_tp_2', eventType: TASK_PAIR_TIMELINE_EVENT, isTaskPairTimelineEvent: true, ts: t170300, lastTs: t170300 },
      { key: 'evt_tp_3', type: 'assistant-block' as const, eventIds: ['evt_tp_3'], isTaskPairNotification: true, ts: t170400, lastTs: t170400 },
      { key: 'evt_final_170905', type: 'assistant-block' as const, eventIds: ['evt_final_170905'], ts: t170905, lastTs: t170905 },
    ];
    const newMcp = makeDeliverable({
      id: 'del_new_mcp',
      title: 'Release APK',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: t170900,
      createdAt: t170900,
    });
    const historicalMisboundMcp = makeDeliverable({
      id: 'del_hist_mcp',
      title: 'Changelog PDF',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: 'evt_prev_170118',
      sourceEventTs: t170118,
      createdAt: t170900,
    });
    const manualOnOld = makeDeliverable({
      id: 'del_manual_old',
      title: 'Manual Old Bookmark',
      source: DELIVERABLE_SOURCES.MANUAL,
      sourceEventId: 'evt_prev_170118',
      sourceEventTs: t170118,
      createdAt: t170900,
    });
    const mapped = matchDeliverablesToTimelineItems(
      [newMcp, historicalMisboundMcp, manualOnOld],
      anchorItems,
      'srv_1',
      'deck_demo_brain',
    );
    expect(mapped.get('evt_final_170905')?.map((d) => d.id).sort()).toEqual(['del_hist_mcp', 'del_new_mcp']);
    expect(mapped.get('evt_prev_170118')?.map((d) => d.id)).toEqual(['del_manual_old']);
    expect(mapped.get('evt_tp_1')).toBeUndefined();
    expect(mapped.get('evt_tp_2')).toBeUndefined();
    expect(mapped.get('evt_tp_3')).toBeUndefined();
    expect(resolveDeliverableAnchorTarget(newMcp, anchorItems, 'srv_1', 'deck_demo_brain')?.eventId).toBe('evt_final_170905');
    expect(resolveDeliverableAnchorTarget(historicalMisboundMcp, anchorItems, 'srv_1', 'deck_demo_brain')?.eventId).toBe('evt_final_170905');
    expect(resolveDeliverableAnchorTarget(manualOnOld, anchorItems, 'srv_1', 'deck_demo_brain')?.eventId).toBe('evt_prev_170118');

    // Historical MCP deliverable pointing to a message with NO newer reply stays attached (never vanishes).
    const loneHistoryItems = anchorItems.slice(0, 1);
    const loneMapped = matchDeliverablesToTimelineItems([historicalMisboundMcp], loneHistoryItems, 'srv_1', 'deck_demo_brain');
    expect(loneMapped.get('evt_prev_170118')?.map((d) => d.id)).toEqual(['del_hist_mcp']);

    // Streaming reply immediately carries the mid-turn deliverable without jumping to the prior reply.
    const streamingItems = [
      anchorItems[0]!,
      { key: 'evt_streaming_170905', type: 'assistant-block' as const, eventIds: ['evt_streaming_170905'], ts: t170905, lastTs: t170905 },
    ];
    expect(matchDeliverablesToTimelineItems([newMcp], streamingItems, 'srv_1', 'deck_demo_brain').get('evt_streaming_170905')?.map((d) => d.id)).toEqual(['del_new_mcp']);

    // Full ChatView DOM verification (screenshot repro + bubble embedding + copy ignore + no-eventId jump button).
    apiMocks.listDeliverables.mockResolvedValue({
      items: [newMcp, historicalMisboundMcp],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 2, pinned: 0, currentSession: 2 },
    });
    const events: TimelineEvent[] = [
      { eventId: 'evt_u_1', type: 'user.message', ts: t170118 - 10_000, source: 'user', confidence: 'high', payload: { text: 'Ship release' } },
      { eventId: 'evt_prev_170118', type: 'assistant.text', ts: t170118, source: 'daemon', confidence: 'high', payload: { text: 'Earlier status update' } },
      { eventId: 'evt_tp_1', type: TASK_PAIR_TIMELINE_EVENT, ts: t170200, source: 'daemon', confidence: 'high', payload: { taskId: 'tsk_1', verb: 'STARTED', title: 'Build APK' } },
      { eventId: 'evt_tp_2', type: TASK_PAIR_TIMELINE_EVENT, ts: t170300, source: 'daemon', confidence: 'high', payload: { taskId: 'tsk_1', verb: 'PASS', title: 'Build APK' } },
      { eventId: 'evt_tp_3', type: TASK_PAIR_TIMELINE_EVENT, ts: t170400, source: 'daemon', confidence: 'high', payload: { taskId: 'tsk_1', verb: 'DONE', title: 'Build APK' } },
      { eventId: 'evt_final_170905', type: 'assistant.text', ts: t170905, source: 'daemon', confidence: 'high', payload: { text: 'Final delivery summary' } },
    ];
    const view = render(h(ChatView, {
      events,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));

    await waitFor(() => expect(view.container.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(2));
    const prevBubble = view.container.querySelector('[data-event-id="evt_prev_170118"]') as HTMLElement;
    const finalBubble = view.container.querySelector('[data-event-id="evt_final_170905"]') as HTMLElement;
    expect(prevBubble.querySelector('[data-testid="deliverable-capsule"]')).toBeNull();
    expect(finalBubble.classList.contains('chat-assistant')).toBe(true);
    const capsuleRow = finalBubble.querySelector('[data-testid="deliverable-capsule-row"]') as HTMLElement;
    expect(capsuleRow).not.toBeNull();
    expect(capsuleRow.classList.contains('is-embedded')).toBe(true);
    expect(finalBubble.contains(capsuleRow)).toBe(true);
    expect(finalBubble.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(2);
    // Copy text ignores embedded deliverable capsule labels/buttons.
    const copied = domNodeToPlainText(finalBubble);
    expect(copied).toContain('Final delivery summary');
    expect(copied).not.toContain('Release APK');
    expect(copied).not.toContain('Changelog PDF');

    // No-sourceEventId MCP deliverable still exposes the jump button and highlights the final bubble.
    fireEvent.click(await view.findByTestId('deliverables-trigger'));
    const cards = await view.findAllByTestId('deliverables-card');
    const newMcpCard = cards.find((card) => card.getAttribute('data-deliverable-id') === 'del_new_mcp')!;
    const jumpBtn = Array.from(newMcpCard.querySelectorAll('button')).find((b) => b.textContent?.includes('deliverables.jumpToSource'))!;
    expect(jumpBtn).toBeTruthy();
    fireEvent.click(jumpBtn);
    await waitFor(() => {
      expect(finalBubble.classList.contains('chat-pin-located')).toBe(true);
    });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('embeds user message deliverables inside .chat-event.chat-user and excludes them from copied text', async () => {
    const userDeliv = makeDeliverable({
      id: 'del_user_msg',
      title: 'User Spec Sheet',
      source: DELIVERABLE_SOURCES.MANUAL,
      sourceEventId: 'evt_u_embed',
      sourceEventTs: 50_000,
      createdAt: 50_000,
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [userDeliv],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });
    const events: TimelineEvent[] = [
      { eventId: 'evt_u_embed', type: 'user.message', ts: 50_000, source: 'user', confidence: 'high', payload: { text: 'Please review this spec' } },
    ];
    const view = render(h(ChatView, {
      events,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));

    await waitFor(() => expect(view.container.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(1));
    const userBubble = view.container.querySelector('[data-event-id="evt_u_embed"]') as HTMLElement;
    expect(userBubble.classList.contains('chat-user')).toBe(true);
    const capsuleRow = userBubble.querySelector('[data-testid="deliverable-capsule-row"]') as HTMLElement;
    expect(capsuleRow).not.toBeNull();
    expect(capsuleRow.classList.contains('is-embedded')).toBe(true);
    expect(userBubble.contains(capsuleRow)).toBe(true);
    const copied = domNodeToPlainText(userBubble);
    expect(copied).toContain('Please review this spec');
    expect(copied).not.toContain('User Spec Sheet');
  });

  it('keeps timestamp-only MCP deliverables unattached until the streaming/final reply appears and honors 1500/1501ms boundary', async () => {
    const baseItems = [
      { key: 'u1', type: 'event' as const, eventId: 'evt_u1', eventType: 'user.message', ts: 1_000, lastTs: 1_000 },
      { key: 'old', type: 'assistant-block' as const, eventIds: ['evt_old'], ts: 2_000, lastTs: 2_000 },
      { key: 'tp1', type: 'assistant-block' as const, eventIds: ['evt_tp1'], isTaskPairNotification: true, ts: 3_000, lastTs: 3_000 },
      { key: 'tp2', type: 'assistant-block' as const, eventIds: ['evt_tp2'], isTaskPairNotification: true, ts: 4_000, lastTs: 4_000 },
      { key: 'tp3', type: 'assistant-block' as const, eventIds: ['evt_tp3'], isTaskPairNotification: true, ts: 5_000, lastTs: 5_000 },
    ];
    const mcpA = makeDeliverable({ id: 'd_9000', title: 'Pack A', source: DELIVERABLE_SOURCES.MCP, sourceEventId: null, sourceEventTs: 9_000, createdAt: 9_000 });
    const mcpB = makeDeliverable({ id: 'd_9200', title: 'Pack B', source: DELIVERABLE_SOURCES.MCP, sourceEventId: null, sourceEventTs: 9_200, createdAt: 9_200 });

    // Before final reply exists: both resolvers return empty/null (never flash on old reply).
    expect(matchDeliverablesToTimelineItems([mcpA, mcpB], baseItems, 'srv_1', 'deck_demo_brain').size).toBe(0);
    expect(resolveDeliverableAnchorTarget(mcpA, baseItems, 'srv_1', 'deck_demo_brain')).toBeNull();

    // Exact 1500ms vs 1501ms tolerance boundary.
    const cand1500 = [
      ...baseItems,
      { key: 'b_7500', type: 'assistant-block' as const, eventIds: ['evt_7500'], ts: 7_400, lastTs: 7_500 },
      { key: 'b_10000', type: 'assistant-block' as const, eventIds: ['evt_10000'], ts: 10_000, lastTs: 10_000 },
    ];
    expect(matchDeliverablesToTimelineItems([mcpA], cand1500, 'srv_1', 'deck_demo_brain').get('b_7500')?.map((d) => d.id)).toEqual(['d_9000']);
    expect(resolveDeliverableAnchorTarget(mcpA, cand1500, 'srv_1', 'deck_demo_brain')?.eventId).toBe('evt_7500');

    const cand1501 = [
      ...baseItems,
      { key: 'b_7499', type: 'assistant-block' as const, eventIds: ['evt_7499'], ts: 7_400, lastTs: 7_499 },
    ];
    expect(matchDeliverablesToTimelineItems([mcpA], cand1501, 'srv_1', 'deck_demo_brain').size).toBe(0);
    expect(resolveDeliverableAnchorTarget(mcpA, cand1501, 'srv_1', 'deck_demo_brain')).toBeNull();
    const cand1501WithFinal = [
      ...cand1501,
      { key: 'b_10000', type: 'assistant-block' as const, eventIds: ['evt_10000'], ts: 10_000, lastTs: 10_000 },
    ];
    expect(matchDeliverablesToTimelineItems([mcpA], cand1501WithFinal, 'srv_1', 'deck_demo_brain').get('b_10000')?.map((d) => d.id)).toEqual(['d_9000']);

    // Candidate ending at 8500 (within 1500ms of 9000) is selected consistently by both resolvers.
    const cand8500 = [
      ...baseItems,
      { key: 'b_8500', type: 'assistant-block' as const, eventIds: ['evt_8500'], ts: 8_200, lastTs: 8_500 },
      { key: 'b_10000', type: 'assistant-block' as const, eventIds: ['evt_10000'], ts: 10_000, lastTs: 10_000 },
    ];
    expect(matchDeliverablesToTimelineItems([mcpA], cand8500, 'srv_1', 'deck_demo_brain').get('b_8500')?.map((d) => d.id)).toEqual(['d_9000']);
    expect(resolveDeliverableAnchorTarget(mcpA, cand8500, 'srv_1', 'deck_demo_brain')?.eventId).toBe('evt_8500');

    // 3-stage real ChatView test: (1) old + task cards only -> (2) streaming=true -> (3) completed.
    apiMocks.listDeliverables.mockResolvedValue({
      items: [mcpA, mcpB],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 2, pinned: 0, currentSession: 2 },
    });
    const stage1Events: TimelineEvent[] = [
      { eventId: 'evt_u1', type: 'user.message', ts: 1_000, source: 'user', confidence: 'high', payload: { text: 'Start' } },
      { eventId: 'evt_old', type: 'assistant.text', ts: 2_000, source: 'daemon', confidence: 'high', payload: { text: 'Old reply' } },
      { eventId: 'evt_tp1', type: TASK_PAIR_TIMELINE_EVENT, ts: 3_000, source: 'daemon', confidence: 'high', payload: { taskId: 'tsk_s', verb: 'STARTED', title: 'Job' } },
      { eventId: 'evt_tp2', type: TASK_PAIR_TIMELINE_EVENT, ts: 4_000, source: 'daemon', confidence: 'high', payload: { taskId: 'tsk_s', verb: 'PASS', title: 'Job' } },
      { eventId: 'evt_tp3', type: TASK_PAIR_TIMELINE_EVENT, ts: 5_000, source: 'daemon', confidence: 'high', payload: { taskId: 'tsk_s', verb: 'DONE', title: 'Job' } },
    ];
    const view = render(h(ChatView, {
      events: stage1Events,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));
    await waitFor(() => expect(apiMocks.listDeliverables).toHaveBeenCalled());
    expect(view.container.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(0);
    expect(view.container.querySelector('[data-event-id="evt_old"]')?.querySelector('[data-testid="deliverable-capsule"]')).toBeNull();

    // Stage 2: final reply starts streaming.
    const stage2Events: TimelineEvent[] = [
      ...stage1Events,
      { eventId: 'evt_final_stream', type: 'assistant.text', ts: 10_000, source: 'daemon', confidence: 'high', payload: { text: 'Summary partial', streaming: true } },
    ];
    view.rerender(h(ChatView, {
      events: stage2Events,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));
    await waitFor(() => expect(view.container.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(2));
    const streamBubble = view.container.querySelector('[data-event-id="evt_final_stream"]') as HTMLElement;
    expect(streamBubble.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(2);
    expect(view.container.querySelector('[data-event-id="evt_old"]')?.querySelector('[data-testid="deliverable-capsule"]')).toBeNull();

    // Stage 3: final reply completes.
    const stage3Events: TimelineEvent[] = [
      ...stage1Events,
      { eventId: 'evt_final_stream', type: 'assistant.text', ts: 10_000, source: 'daemon', confidence: 'high', payload: { text: 'Summary complete', streaming: false } },
    ];
    view.rerender(h(ChatView, {
      events: stage3Events,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
    }));
    await waitFor(() => expect(view.container.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(2));
    const doneBubble = view.container.querySelector('[data-event-id="evt_final_stream"]') as HTMLElement;
    expect(doneBubble.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(2);
  });

  it('widens derived tail (>336 events), loads history by timestamp, handles no-match and cross-session jumps without sourceEventId', async () => {
    // 1. >336 raw events already in eventsProp, target turn sits at the beginning outside default tail.
    const targetRec = makeDeliverable({
      id: 'del_long_ts',
      title: 'Old Turn Pack',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 1_200,
      createdAt: 1_200,
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [targetRec],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });
    const oldTurn: TimelineEvent[] = [
      { eventId: 'evt_old_u0', type: 'user.message', ts: 1_000, source: 'user', confidence: 'high', payload: { text: 'Old ask' } },
      { eventId: 'evt_old_final', type: 'assistant.text', ts: 1_500, source: 'daemon', confidence: 'high', payload: { text: 'Old final answer' } },
    ];
    const recentNoise: TimelineEvent[] = Array.from({ length: 380 }, (_, idx) => ({
      eventId: `evt_noise_${idx}`,
      type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
      ts: 10_000 + idx * 100,
      source: idx % 2 === 0 ? 'user' : 'daemon',
      confidence: 'high',
      payload: { text: `Noise ${idx}` },
    }));
    const longView = render(h(ChatView, {
      events: [...oldTurn, ...recentNoise],
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: false,
    }));
    fireEvent.click(await longView.findByTestId('deliverables-trigger'));
    const longJumpBtn = await longView.findByText('deliverables.jumpToSource');
    fireEvent.click(longJumpBtn);
    await waitFor(() => {
      const target = longView.container.querySelector('[data-event-id="evt_old_final"]');
      expect(target?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });
    expect(longView.container.querySelector('[data-event-id="evt_old_final"]')?.querySelector('[data-testid="deliverable-capsule"]')).not.toBeNull();
    expect(peekPendingDeliverableSourceJump()).toBeNull();
    longView.unmount();

    // 2. Truly unloaded history: calls onLoadMessageContext(null, anchorTs) once and locates after merge.
    const onLoadMessageContext = vi.fn(async (eid: string | null, ts: number) => {
      expect(eid).toBeNull();
      expect(ts).toBe(1_200);
      histView.rerender(h(ChatView, {
        events: [...oldTurn, ...recentNoise.slice(0, 4)],
        loading: false,
        visible: true,
        sessionId: 'deck_demo_brain',
        serverId: 'srv_1',
        workdir: '/project',
        messagePinsEnabled: true,
        hasOlderHistory: true,
        onLoadMessageContext,
      }));
      return true;
    });
    const histView = render(h(ChatView, {
      events: recentNoise.slice(0, 4),
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));
    fireEvent.click(await histView.findByTestId('deliverables-trigger'));
    fireEvent.click(await histView.findByText('deliverables.jumpToSource'));
    await waitFor(() => expect(onLoadMessageContext).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(histView.container.querySelector('[data-event-id="evt_old_final"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
    histView.unmount();

    // 3. No match on server: clears pending jump and shows locateFailed notice.
    const failLoad = vi.fn(async () => false);
    const missView = render(h(ChatView, {
      events: recentNoise.slice(0, 4),
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext: failLoad,
    }));
    fireEvent.click(await missView.findByTestId('deliverables-trigger'));
    fireEvent.click(await missView.findByText('deliverables.jumpToSource'));
    await waitFor(() => expect(failLoad).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(missView.container.textContent).toContain('deliverables.locateFailed');
    });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
    missView.unmount();

    // 4. Cross-session jump request with eventId: null clears by requestId on success.
    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_demo_brain',
      eventId: null,
      eventTs: 1_200,
      deliverableId: 'del_long_ts',
      source: DELIVERABLE_SOURCES.MCP,
      recordCreatedAt: 1_200,
    });
    const crossView = render(h(ChatView, {
      events: oldTurn,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: false,
    }));
    await waitFor(() => {
      expect(crossView.container.querySelector('[data-event-id="evt_old_final"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('locates and highlights a sliding merged assistant block whose leading event was dropped', async () => {
    __resetRunKeysForTests();
    const rec = makeDeliverable({
      id: 'del_sliding_block',
      title: 'Sliding Pack',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 1_005,
      createdAt: 1_005,
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [rec],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });
    const mk = (i: number): TimelineEvent => ({
      eventId: `e${i}`,
      type: 'assistant.text',
      ts: 1_000 + i,
      source: 'daemon',
      confidence: 'high',
      payload: { text: `chunk ${i}` },
    });
    const initial = [mk(0), mk(1), mk(2)];
    const view = render(h(ChatView, {
      events: initial,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: false,
    }));
    await waitFor(() => expect(view.container.querySelector('[data-event-id="e0"]')).not.toBeNull());

    // Drop oldest event `e0`: claimRunKey keeps item.key='e0', while DOM data-event-id shifts to 'e1'.
    view.rerender(h(ChatView, {
      events: [mk(1), mk(2)],
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: false,
    }));
    await waitFor(() => {
      const shifted = view.container.querySelector('[data-event-id="e1"]');
      expect(shifted?.querySelector('[data-testid="deliverable-capsule"]')).not.toBeNull();
    });

    fireEvent.click(await view.findByTestId('deliverables-trigger'));
    fireEvent.click(await view.findByText('deliverables.jumpToSource'));
    await waitFor(() => {
      expect(view.container.querySelector('[data-event-id="e1"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('survives streaming rerenders during timestamp-only context load, supports retries after false/reject, and ignores stale completions', async () => {
    const recA = makeDeliverable({
      id: 'del_race_a',
      title: 'Race Pack A',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 1_200,
      createdAt: 1_200,
    });
    const recB = makeDeliverable({
      id: 'del_race_b',
      title: 'Race Pack B',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 2_200,
      createdAt: 2_200,
    });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [recA, recB],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 2, pinned: 0, currentSession: 2 },
    });

    const recent: TimelineEvent[] = [
      { eventId: 'evt_r1', type: 'assistant.text', ts: 20_000, source: 'daemon', confidence: 'high', payload: { text: 'Recent' } },
    ];
    const oldTurnB: TimelineEvent[] = [
      { eventId: 'evt_ub', type: 'user.message', ts: 2_000, source: 'user', confidence: 'high', payload: { text: 'Ask B' } },
      { eventId: 'evt_fb', type: 'assistant.text', ts: 2_500, source: 'daemon', confidence: 'high', payload: { text: 'Answer B' } },
    ];

    const pendingCalls: Array<{
      ts: number;
      resolve: (v: boolean) => void;
      reject: (e: unknown) => void;
    }> = [];
    const onLoadMessageContext = vi.fn((eid: string | null, ts: number) => {
      expect(eid).toBeNull();
      return new Promise<boolean>((resolve, reject) => {
        pendingCalls.push({ ts, resolve, reject });
      });
    });

    const view = render(h(ChatView, {
      events: recent,
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));

    const clickJump = async (delivId: string) => {
      fireEvent.click(await view.findByTestId('deliverables-trigger'));
      const cards = await view.findAllByTestId('deliverables-card');
      const card = cards.find((c) => c.getAttribute('data-deliverable-id') === delivId)!;
      const btn = Array.from(card.querySelectorAll('button')).find((b) => b.textContent?.includes('deliverables.jumpToSource'))!;
      fireEvent.click(btn);
    };

    // 1. Click A, append a streaming message while load is in-flight, then resolve false -> must fail & clear cleanly.
    await clickJump('del_race_a');
    await waitFor(() => expect(pendingCalls).toHaveLength(1));
    view.rerender(h(ChatView, {
      events: [
        ...recent,
        { eventId: 'evt_stream_mid', type: 'assistant.text', ts: 20_500, source: 'daemon', confidence: 'high', payload: { text: 'Streaming...', streaming: true } },
      ],
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));
    pendingCalls[0]!.resolve(false);
    await waitFor(() => expect(view.container.textContent).toContain('deliverables.locateFailed'));
    expect(peekPendingDeliverableSourceJump()).toBeNull();

    // 2. Retry SAME deliverable A -> must issue a fresh request; reject -> must finalize failure cleanly.
    await clickJump('del_race_a');
    await waitFor(() => expect(pendingCalls).toHaveLength(2));
    pendingCalls[1]!.reject(new Error('network_down'));
    await waitFor(() => expect(onLoadMessageContext).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(peekPendingDeliverableSourceJump()).toBeNull());

    // 3. Start A, replace with B before A settles -> A succeeds FIRST (merging replyA@1500 within 1500ms of B@2200)
    //    -> B must NOT prematurely highlight A; B must wait for its own load and then highlight evt_fb!
    await clickJump('del_race_a');
    await waitFor(() => expect(pendingCalls).toHaveLength(3));
    await clickJump('del_race_b');
    await waitFor(() => expect(pendingCalls).toHaveLength(4));
    expect(pendingCalls[3]!.ts).toBe(2_200);
    // Simulate A's fragment landing before B resolves: replyA@1500 is inside 2200-1500 tolerance!
    const oldTurnA: TimelineEvent[] = [
      { eventId: 'evt_ua', type: 'user.message', ts: 1_000, source: 'user', confidence: 'high', payload: { text: 'Ask A' } },
      { eventId: 'evt_fa', type: 'assistant.text', ts: 1_500, source: 'daemon', confidence: 'high', payload: { text: 'Answer A' } },
    ];
    view.rerender(h(ChatView, {
      events: [...oldTurnA, ...recent],
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));
    pendingCalls[2]!.resolve(true);
    await Promise.resolve();
    expect(view.container.querySelector('[data-event-id="evt_fa"]')?.classList.contains('chat-pin-located')).toBe(false);
    // Now B completes and highlights evt_fb only.
    view.rerender(h(ChatView, {
      events: [...oldTurnA, ...oldTurnB, ...recent],
      loading: false,
      visible: true,
      sessionId: 'deck_demo_brain',
      serverId: 'srv_1',
      workdir: '/project',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));
    pendingCalls[3]!.resolve(true);
    await waitFor(() => {
      expect(view.container.querySelector('[data-event-id="evt_fb"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    expect(view.container.querySelector('[data-event-id="evt_fa"]')?.classList.contains('chat-pin-located')).toBe(false);
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('preserves legacy dual-null MCP records in closed turns while keeping new timestamp-only MCP records unattached', () => {
    const closedTurn = [
      { key: 'u0', type: 'event' as const, eventId: 'evt_u0', eventType: 'user.message', ts: 1_000, lastTs: 1_000 },
      { key: 'b0', type: 'assistant-block' as const, eventIds: ['evt_b0'], ts: 1_900, lastTs: 2_000 },
      { key: 'u1', type: 'event' as const, eventId: 'evt_u1', eventType: 'user.message', ts: 12_000, lastTs: 12_000 },
    ];
    const legacyDualNull = makeDeliverable({
      id: 'del_legacy_dual_null',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: null,
      createdAt: 9_000,
    });
    const newTsOnly = makeDeliverable({
      id: 'del_new_ts_only',
      source: DELIVERABLE_SOURCES.MCP,
      sourceEventId: null,
      sourceEventTs: 9_000,
      createdAt: 9_000,
    });

    const mapped = matchDeliverablesToTimelineItems(
      [legacyDualNull, newTsOnly],
      closedTurn,
      'srv_1',
      'deck_demo_brain',
    );
    expect(mapped.get('b0')?.map((d) => d.id)).toEqual(['del_legacy_dual_null']);
    expect(resolveDeliverableAnchorTarget(legacyDualNull, closedTurn, 'srv_1', 'deck_demo_brain')?.eventId).toBe('evt_b0');
    expect(resolveDeliverableAnchorTarget(newTsOnly, closedTurn, 'srv_1', 'deck_demo_brain')).toBeNull();
  });

  it('never bridges unloaded gaps when coveredRanges are supplied for disjoint fragments', async () => {
    const { mergeLoadedTimelineRanges } = await import('../src/deliverable-capsule-matching.js');
    const ranges = mergeLoadedTimelineRanges(
      mergeLoadedTimelineRanges([{ startTs: 20_000, endTs: Number.POSITIVE_INFINITY }], { startTs: 1_000, endTs: 1_500 }),
      { startTs: 2_000, endTs: 2_500 },
    );
    expect(ranges).toEqual([
      { startTs: 1_000, endTs: 1_500 },
      { startTs: 2_000, endTs: 2_500 },
      { startTs: 20_000, endTs: Number.POSITIVE_INFINITY },
    ]);

    const items = [
      { key: 'ua', type: 'event' as const, eventId: 'ua', eventType: 'user.message', ts: 1_000, lastTs: 1_000 },
      { key: 'fa', type: 'assistant-block' as const, eventIds: ['fa'], ts: 1_500, lastTs: 1_500 },
      { key: 'ur', type: 'event' as const, eventId: 'ur', eventType: 'user.message', ts: 20_000, lastTs: 20_000 },
      { key: 'r', type: 'assistant-block' as const, eventIds: ['r'], ts: 20_100, lastTs: 20_100 },
    ];
    const delivA = makeDeliverable({ id: 'dA', source: DELIVERABLE_SOURCES.MCP, sourceEventId: null, sourceEventTs: 1_200, createdAt: 1_200 });
    const delivB = makeDeliverable({ id: 'dB', source: DELIVERABLE_SOURCES.MCP, sourceEventId: null, sourceEventTs: 2_200, createdAt: 2_200 });
    const partialRanges = [
      { startTs: 1_000, endTs: 1_500 },
      { startTs: 20_000, endTs: Number.POSITIVE_INFINITY },
    ];
    const mapped = matchDeliverablesToTimelineItems([delivA, delivB], items, 'srv_1', 'deck_demo_brain', undefined, {
      hasOlderEvents: true,
      coveredRanges: partialRanges,
    });
    expect(mapped.get('fa')?.map((d) => d.id)).toEqual(['dA']);
    expect(resolveDeliverableAnchorTarget(delivB, items, 'srv_1', 'deck_demo_brain', undefined, {
      hasOlderEvents: true,
      coveredRanges: partialRanges,
    })).toBeNull();

    // LRU accessSeq eviction keeps a newly loaded 17th older fragment and evicts the oldest-accessed one.
    let lruRanges = [{ startTs: 100_000, endTs: Number.POSITIVE_INFINITY }];
    for (let i = 0; i < 16; i += 1) {
      lruRanges = mergeLoadedTimelineRanges(lruRanges, {
        startTs: 10_000 + i * 2_000,
        endTs: 10_500 + i * 2_000,
        accessSeq: i + 1,
      });
    }
    lruRanges = mergeLoadedTimelineRanges(lruRanges, {
      startTs: 1_000,
      endTs: 1_500,
      accessSeq: 17,
    });
    expect(lruRanges.some((r) => r.startTs === 1_000 && r.endTs === 1_500)).toBe(true);
    expect(lruRanges.some((r) => r.startTs === 10_000 && r.endTs === 10_500)).toBe(false);
    expect(lruRanges.filter((r) => r.endTs !== Number.POSITIVE_INFINITY)).toHaveLength(16);
  });

  it('renders category counts in dropdown options and degrades gracefully when byCategory is absent', () => {
    const props = {
      expanded: true,
      onExpandedChange: vi.fn(),
      items: [] as DeliverableRecord[],
      total: 0,
      page: 1,
      totalPages: 1,
      counts: {
        total: 12,
        pinned: 2,
        currentSession: 5,
        byCategory: {
          all: 12,
          bundle: 2,
          video: 3,
          audio: 0,
          image: 5,
          document: 1,
          archive: 0,
          code: 1,
          dir: 0,
          cloud_doc: 2,
          url: 0,
          other: 0,
        },
      },
      scope: DELIVERABLE_SCOPES.ALL,
      category: 'video' as const,
      pinnedOnly: false,
      query: '',
      loading: false,
      mutating: false,
      error: null,
      currentServerId: 'srv_1',
      currentProjectDir: '/work',
      currentSessionName: 'deck_demo_brain',
      onScopeChange: vi.fn(),
      onCategoryChange: vi.fn(),
      onPinnedOnlyChange: vi.fn(),
      onQueryChange: vi.fn(),
      onPageChange: vi.fn(),
      onOpenItem: vi.fn(),
      onJumpToSource: vi.fn(),
      onUpdate: vi.fn().mockResolvedValue(makeDeliverable()),
      onTogglePin: vi.fn(),
      onDelete: vi.fn().mockResolvedValue(true),
      onRefresh: vi.fn(),
      onDismissError: vi.fn(),
      onClearFocus: vi.fn(),
    };
    const withCounts = render(h(DeliverablesBar, props));
    const select = withCounts.getByLabelText('deliverables.categoryLabel') as HTMLSelectElement;
    const optionTexts = Array.from(select.options).map((o) => o.textContent);
    expect(optionTexts).toContain('deliverables.cat_all (12)');
    expect(optionTexts).toContain('deliverables.cat_bundle (2)');
    expect(optionTexts).toContain('deliverables.cat_video (3)');
    expect(optionTexts).toContain('deliverables.cat_image (5)');
    expect(optionTexts).toContain('deliverables.cat_audio (0)');
    expect(optionTexts).toContain('deliverables.cat_cloud_doc (2)');
    expect(optionTexts.every((text) => !text?.includes('undefined') && !text?.includes('NaN'))).toBe(true);

    // Rerender with legacy response omitting byCategory: falls back to plain labels.
    withCounts.rerender(h(DeliverablesBar, {
      ...props,
      counts: { total: 12, pinned: 2, currentSession: 5 },
    }));
    const legacyTexts = Array.from(select.options).map((o) => o.textContent);
    expect(legacyTexts).toContain('deliverables.cat_all');
    expect(legacyTexts).toContain('deliverables.cat_video');
    expect(legacyTexts.every((text) => !text?.includes('('))).toBe(true);
  });

  it('updates byCategory on filter changes and preserves it across background session refreshes', async () => {
    apiMocks.listDeliverables.mockImplementation(async (params: {
      scope?: string;
      category?: string;
      pinnedOnly?: boolean;
      q?: string;
      pageSize?: number;
    }) => {
      // Background session capsule fetch (MAX_PAGE_SIZE, no category/pinnedOnly/query).
      if (params.pageSize === 50 && params.scope === DELIVERABLE_SCOPES.SESSION) {
        return {
          items: [],
          total: 2,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          counts: {
            total: 10,
            pinned: 1,
            currentSession: 2,
            byCategory: { all: 2, video: 1, image: 1 },
          },
        };
      }
      if (params.pinnedOnly) {
        return {
          items: [],
          total: 1,
          page: 1,
          pageSize: 20,
          totalPages: 1,
          counts: {
            total: 10,
            pinned: 1,
            currentSession: 2,
            byCategory: { all: 1, video: 1, image: 0 },
          },
        };
      }
      if (params.scope === DELIVERABLE_SCOPES.ALL) {
        return {
          items: [],
          total: 10,
          page: 1,
          pageSize: 20,
          totalPages: 1,
          counts: {
            total: 10,
            pinned: 1,
            currentSession: 2,
            byCategory: { all: 10, video: 4, image: 6 },
          },
        };
      }
      return {
        items: [],
        total: 2,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        counts: {
          total: 10,
          pinned: 1,
          currentSession: 2,
          byCategory: { all: 2, video: 1, image: 1 },
        },
      };
    });

    let latest: ReturnType<typeof useDeliverables> | null = null;
    function Harness() {
      latest = useDeliverables({ serverId: 'srv_1', sessionName: 'deck_demo_brain', projectDir: '/work', enabled: true });
      return h('div', null, `${latest.counts.byCategory?.all ?? 'none'}:${latest.counts.byCategory?.image ?? 'none'}`);
    }
    render(h(Harness, {}));
    await waitFor(() => expect(latest?.counts.byCategory?.all).toBe(2));

    latest!.setScope(DELIVERABLE_SCOPES.ALL);
    await waitFor(() => expect(latest?.counts.byCategory).toEqual({ all: 10, video: 4, image: 6 }));

    // Trigger background refresh: session fetch returns {all:2,video:1,image:1}, panel fetch returns {all:10,video:4,image:6}.
    // Switch pinnedOnly=true and verify panel counts update cleanly to {all:1,video:1,image:0}.
    latest!.setPinnedOnly(true);
    await waitFor(() => expect(latest?.counts.byCategory).toEqual({ all: 1, video: 1, image: 0 }));

    // Confirm background session fetch alone does not overwrite panel counts.
    await latest!.refresh();
    await waitFor(() => expect(latest?.counts.byCategory).toEqual({ all: 1, video: 1, image: 0 }));
  });

  it('hides stale byCategory while switching filters or on request failure, then shows new counts on retry', async () => {
    let failPinned = true;
    apiMocks.listDeliverables.mockImplementation(async (params: {
      scope?: string;
      category?: string;
      pinnedOnly?: boolean;
      pageSize?: number;
    }) => {
      if (params.pageSize === 50 && params.scope === DELIVERABLE_SCOPES.SESSION) {
        return {
          items: [],
          total: 12,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          counts: { total: 12, pinned: 2, currentSession: 12, byCategory: { all: 12, video: 8 } },
        };
      }
      if (params.pinnedOnly) {
        if (failPinned) {
          throw new Error('network_failure');
        }
        return {
          items: [],
          total: 2,
          page: 1,
          pageSize: 20,
          totalPages: 1,
          counts: { total: 12, pinned: 2, currentSession: 12, byCategory: { all: 2, video: 1 } },
        };
      }
      return {
        items: [],
        total: 12,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        counts: { total: 12, pinned: 2, currentSession: 12, byCategory: { all: 12, video: 8 } },
      };
    });

    let latest: ReturnType<typeof useDeliverables> | null = null;
    function Harness() {
      latest = useDeliverables({ serverId: 'srv_1', sessionName: 'deck_demo_brain', projectDir: '/work', enabled: true });
      return h(DeliverablesBar, {
        expanded: true,
        onExpandedChange: vi.fn(),
        items: latest.items,
        total: latest.total,
        page: latest.page,
        totalPages: latest.totalPages,
        counts: latest.counts,
        scope: latest.scope,
        category: latest.category,
        pinnedOnly: latest.pinnedOnly,
        query: latest.query,
        loading: latest.loading,
        mutating: latest.mutating,
        error: latest.error,
        currentServerId: 'srv_1',
        currentProjectDir: '/work',
        currentSessionName: 'deck_demo_brain',
        onScopeChange: latest.setScope,
        onCategoryChange: latest.setCategory,
        onPinnedOnlyChange: latest.setPinnedOnly,
        onQueryChange: latest.setQuery,
        onPageChange: latest.setPage,
        onOpenItem: vi.fn(),
        onJumpToSource: vi.fn(),
        onUpdate: latest.update,
        onTogglePin: latest.togglePin,
        onDelete: latest.remove,
        onRefresh: () => void latest?.refresh(),
        onDismissError: latest.clearError,
      });
    }

    const view = render(h(Harness, {}));
    const select = () => view.getByLabelText('deliverables.categoryLabel') as HTMLSelectElement;
    const optionTexts = () => Array.from(select().options).map((o) => o.textContent);

    // A succeeds -> shows A counts.
    await waitFor(() => expect(latest?.counts.byCategory).toEqual({ all: 12, video: 8 }));
    expect(optionTexts()).toContain('deliverables.cat_all (12)');
    expect(optionTexts()).toContain('deliverables.cat_video (8)');

    // Switching category keeps the same filter counts visible.
    latest!.setCategory('video');
    await waitFor(() => expect(latest?.category).toBe('video'));
    expect(latest?.counts.byCategory).toEqual({ all: 12, video: 8 });
    expect(optionTexts()).toContain('deliverables.cat_video (8)');

    // Switch to B (pinnedOnly=true) which fails -> error set and NO stale A counts displayed.
    latest!.setPinnedOnly(true);
    await waitFor(() => expect(latest?.error).toBe('network_failure'));
    expect(latest?.pinnedOnly).toBe(true);
    expect(latest?.counts.byCategory).toBeUndefined();
    expect(optionTexts()).toContain('deliverables.cat_all');
    expect(optionTexts()).toContain('deliverables.cat_video');
    expect(optionTexts().every((text) => !text?.includes('('))).toBe(true);

    // Retry B succeeds -> shows B counts.
    failPinned = false;
    await latest!.refresh();
    await waitFor(() => expect(latest?.counts.byCategory).toEqual({ all: 2, video: 1 }));
    expect(latest?.error).toBeNull();
    expect(optionTexts()).toContain('deliverables.cat_all (2)');
    expect(optionTexts()).toContain('deliverables.cat_video (1)');
  });
});

describe('DeliverablesBar foreground overlay interaction & Escape guards', () => {
  const makeOverlayBarProps = (overrides?: Partial<Parameters<typeof DeliverablesBar>[0]>) => ({
    expanded: true,
    onExpandedChange: vi.fn(),
    items: [] as DeliverableRecord[],
    total: 0,
    page: 1,
    totalPages: 1,
    counts: { total: 0, pinned: 0, currentSession: 0 },
    scope: DELIVERABLE_SCOPES.ALL,
    category: 'all' as const,
    pinnedOnly: false,
    query: '',
    loading: false,
    mutating: false,
    error: null,
    currentServerId: 'srv_1',
    currentProjectDir: '/work',
    currentSessionName: 'deck_demo_brain',
    servers: [
      { id: 'srv_1', name: 'Box 1', online: true },
      { id: 'srv_2', name: 'Box 2', online: false },
    ],
    onScopeChange: vi.fn(),
    onCategoryChange: vi.fn(),
    onPinnedOnlyChange: vi.fn(),
    onQueryChange: vi.fn(),
    onPageChange: vi.fn(),
    onOpenItem: vi.fn(),
    onJumpToSource: vi.fn(),
    onUpdate: vi.fn().mockResolvedValue(makeDeliverable()),
    onTogglePin: vi.fn(),
    onDelete: vi.fn().mockResolvedValue(true),
    onRefresh: vi.fn(),
    onDismissError: vi.fn(),
    onClearFocus: vi.fn(),
    ...overrides,
  });

  it('keeps expanded when clicking inside or synchronously closing foreground preview overlays, dialogs, lightbox, and minimized dock', () => {
    const onExpandedChange = vi.fn();
    render(h(DeliverablesBar, makeOverlayBarProps({
      items: [makeDeliverable({ id: 'del_ov_1', title: 'Overlay Item' })],
      onExpandedChange,
    })));

    const cases: Array<{ label: string; create: () => { root: HTMLElement; closeBtn: HTMLButtonElement; bodyEl: HTMLElement } }> = [
      {
        label: 'desktop floating-panel',
        create: () => {
          const root = document.createElement('div');
          root.className = 'floating-panel';
          const bodyEl = document.createElement('div');
          const closeBtn = document.createElement('button');
          root.append(bodyEl, closeBtn);
          document.body.appendChild(root);
          return { root, closeBtn, bodyEl };
        },
      },
      {
        label: 'mobile floating-panel',
        create: () => {
          const root = document.createElement('div');
          root.className = 'floating-panel is-mobile';
          const bodyEl = document.createElement('div');
          const closeBtn = document.createElement('button');
          root.append(bodyEl, closeBtn);
          document.body.appendChild(root);
          return { root, closeBtn, bodyEl };
        },
      },
      {
        label: 'deliverable-file-browser-window',
        create: () => {
          const root = document.createElement('div');
          root.dataset.testid = 'deliverable-file-browser-window';
          const bodyEl = document.createElement('div');
          const closeBtn = document.createElement('button');
          root.append(bodyEl, closeBtn);
          document.body.appendChild(root);
          return { root, closeBtn, bodyEl };
        },
      },
      {
        label: 'minimized-doc-dock',
        create: () => {
          const root = document.createElement('div');
          root.className = 'minimized-doc-dock';
          root.dataset.testid = 'minimized-doc-dock';
          const bodyEl = document.createElement('div');
          const closeBtn = document.createElement('button');
          root.append(bodyEl, closeBtn);
          document.body.appendChild(root);
          return { root, closeBtn, bodyEl };
        },
      },
      {
        label: 'image lightbox',
        create: () => {
          const root = document.createElement('div');
          root.className = 'fb-lightbox';
          root.setAttribute('role', 'dialog');
          root.setAttribute('aria-modal', 'true');
          const bodyEl = document.createElement('img');
          const closeBtn = document.createElement('button');
          root.append(bodyEl, closeBtn);
          document.body.appendChild(root);
          return { root, closeBtn, bodyEl };
        },
      },
      {
        label: 'foreground role=dialog',
        create: () => {
          const root = document.createElement('div');
          root.setAttribute('role', 'dialog');
          const bodyEl = document.createElement('div');
          const closeBtn = document.createElement('button');
          root.append(bodyEl, closeBtn);
          document.body.appendChild(root);
          return { root, closeBtn, bodyEl };
        },
      },
    ];

    for (const c of cases) {
      const { root, closeBtn, bodyEl } = c.create();
      // 1. Clicking inside overlay content keeps deliverables expanded
      fireEvent.click(bodyEl);
      expect(onExpandedChange, `${c.label} inner click`).not.toHaveBeenCalled();

      // 2. Clicking close button that synchronously detaches BOTH the button and the overlay root
      //    before click bubbles to document: target.closest() is null at document phase, so only the
      //    native composedPath() keeps DeliverablesBar expanded.
      let closestAtDocument: Element | null | undefined;
      const docProbe = (ev: MouseEvent) => {
        const t = ev.target;
        closestAtDocument = t instanceof Element
          ? t.closest('.floating-panel, [data-testid="deliverable-file-browser-window"], [data-testid="minimized-doc-dock"], .fb-lightbox, [role="dialog"]')
          : null;
      };
      document.addEventListener('click', docProbe, { once: true });
      closeBtn.addEventListener('click', () => {
        closeBtn.remove();
        root.remove();
      });
      closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(document.body.contains(root), `${c.label} root detached`).toBe(false);
      expect(closeBtn.parentElement, `${c.label} button detached`).toBeNull();
      expect(closestAtDocument, `${c.label} closest() at document`).toBeNull();
      expect(onExpandedChange, `${c.label} synchronous close`).not.toHaveBeenCalled();
    }

    // 3. Clicking ordinary blank area outside closes DeliverablesBar normally
    const chatBlank = document.createElement('div');
    chatBlank.className = 'chat-view';
    document.body.appendChild(chatBlank);
    fireEvent.click(chatBlank);
    expect(onExpandedChange).toHaveBeenCalledWith(false);
    chatBlank.remove();
  });

  it('ignores Escape when a visible foreground overlay is open or just unmounted via composedPath, and closes once minimized or gone', () => {
    const onExpandedChange = vi.fn();
    render(h(DeliverablesBar, makeOverlayBarProps({
      items: [makeDeliverable({ id: 'del_ov_esc', title: 'Escape Item' })],
      onExpandedChange,
    })));

    // 1. Visible floating-panel blocks Escape
    const panel = document.createElement('div');
    panel.className = 'floating-panel';
    const nested = document.createElement('div');
    panel.appendChild(nested);
    document.body.appendChild(panel);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onExpandedChange).not.toHaveBeenCalled();

    // 2. Minimized floating-panel (even with nested dialog inside) does NOT block Escape
    panel.classList.add('is-minimized');
    const hiddenDialog = document.createElement('div');
    hiddenDialog.setAttribute('role', 'dialog');
    panel.appendChild(hiddenDialog);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onExpandedChange).toHaveBeenCalledTimes(1);
    expect(onExpandedChange).toHaveBeenCalledWith(false);

    // 3. Detached overlay in Escape composedPath (closed by its own keydown listener first) still blocks closing DeliverablesBar
    onExpandedChange.mockClear();
    panel.classList.remove('is-minimized');
    panel.remove();
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(escEvent, 'composedPath', {
      value: () => [nested, panel, document.body, document, window],
    });
    document.dispatchEvent(escEvent);
    expect(onExpandedChange).not.toHaveBeenCalled();

    // 4. Plain Escape with no overlay closes DeliverablesBar normally
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onExpandedChange).toHaveBeenCalledTimes(1);
    expect(onExpandedChange).toHaveBeenCalledWith(false);
  });

  it('excludes own host FloatingPanel and role=dialog in nested mini-chat while still respecting independent preview overlays', () => {
    const onExpandedChange = vi.fn();
    const hostPanel = document.createElement('div');
    hostPanel.className = 'floating-panel';
    const hostDialog = document.createElement('div');
    hostDialog.setAttribute('role', 'dialog');
    hostDialog.className = 'cloud-docs-mini-chat';
    const mountPoint = document.createElement('div');
    const msgArea = document.createElement('div');
    msgArea.className = 'chat-msg-area';
    hostDialog.append(mountPoint, msgArea);
    hostPanel.appendChild(hostDialog);
    document.body.appendChild(hostPanel);

    const view = render(
      h(DeliverablesBar, makeOverlayBarProps({
        items: [makeDeliverable({ id: 'del_mini_1', title: 'Mini Chat Item' })],
        onExpandedChange,
      })),
      { container: mountPoint },
    );

    try {
      // 1. Clicking ordinary message area inside own host dialog/FloatingPanel MUST close DeliverablesBar
      fireEvent.click(msgArea);
      expect(onExpandedChange).toHaveBeenCalledTimes(1);
      expect(onExpandedChange).toHaveBeenCalledWith(false);

      // 2. Pressing Escape with only own host dialog/FloatingPanel open MUST close DeliverablesBar
      onExpandedChange.mockClear();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onExpandedChange).toHaveBeenCalledTimes(1);
      expect(onExpandedChange).toHaveBeenCalledWith(false);

      // 3. Opening an independent preview FloatingPanel keeps DeliverablesBar expanded on inner click & Escape
      onExpandedChange.mockClear();
      const previewPanel = document.createElement('div');
      previewPanel.className = 'floating-panel preview-independent';
      const previewBody = document.createElement('div');
      previewPanel.appendChild(previewBody);
      document.body.appendChild(previewPanel);
      try {
        fireEvent.click(previewBody);
        expect(onExpandedChange).not.toHaveBeenCalled();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onExpandedChange).not.toHaveBeenCalled();
      } finally {
        previewPanel.remove();
      }

      // 4. Independent preview nested inside the host dialog also keeps DeliverablesBar expanded
      onExpandedChange.mockClear();
      const nestedPreview = document.createElement('div');
      nestedPreview.setAttribute('role', 'dialog');
      nestedPreview.className = 'nested-independent-preview';
      const nestedPreviewBody = document.createElement('div');
      nestedPreview.appendChild(nestedPreviewBody);
      hostDialog.appendChild(nestedPreview);
      try {
        fireEvent.click(nestedPreviewBody);
        expect(onExpandedChange).not.toHaveBeenCalled();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onExpandedChange).not.toHaveBeenCalled();
      } finally {
        nestedPreview.remove();
      }
    } finally {
      view.unmount();
      hostPanel.remove();
    }
  });
});
