/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { SessionInfo } from '../../src/types.js';
import type { TimelineEvent, WsClient } from '../../src/ws-client.js';

const mockBuildAttachmentDownloadUrl = vi.fn(async () => 'https://download.example/file.png');
const mockGetUserPref = vi.fn(async () => null);
const mockSaveUserPref = vi.fn(async () => undefined);
const mockTimelineEvents = new Map<string, TimelineEvent[]>();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) => {
      if (typeof opts === 'string') return opts;
      if (opts && typeof opts === 'object') {
        if (typeof opts.defaultValue === 'string') return opts.defaultValue;
        if (key.includes('session_cost')) return `${String(opts.cost ?? '')}`;
      }
      return key;
    },
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    buildAttachmentDownloadUrl: (...args: unknown[]) => mockBuildAttachmentDownloadUrl(...(args as [])),
    fetchTimelineHistoryHttp: vi.fn(async () => ({ events: [] })),
    getUserPref: (...args: unknown[]) => mockGetUserPref(...(args as [])),
    saveUserPref: (...args: unknown[]) => mockSaveUserPref(...(args as [])),
  };
});

vi.mock('../../src/hooks/useTimeline.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/useTimeline.js')>();
  return {
    ...actual,
    useTimeline: (
      sessionName: string,
      _ws: unknown,
      serverId?: string | null,
      opts?: { externalRelayOrigin?: string | null },
    ) => {
      const key = `${opts?.externalRelayOrigin ?? 'primary'}|${serverId ?? ''}|${sessionName}`;
      return {
        events: mockTimelineEvents.get(key) ?? [],
        loading: false,
        refreshing: false,
        historyStatus: undefined,
        loadingOlder: false,
        hasOlderHistory: false,
        historyGap: null,
        loadedTimelineRanges: [],
        loadOlder: () => {},
        forceRefresh: () => {},
        addOptimisticMessage: () => {},
        markOptimisticFailed: () => {},
        retryOptimisticMessage: () => {},
      };
    },
  };
});

vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: () => <div data-testid="mock-terminal-view" />,
}));

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => <div data-testid="mock-file-browser" />,
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => <div data-testid="mock-file-browser" />,
}));

vi.mock('../../src/components/StableSessionControls.js', () => ({
  StableSessionControls: () => <div data-testid="mock-session-controls" />,
}));

import { configure, configureExpectedUserId } from '../../src/api.js';
import {
  clearAttachmentPreviewCache,
  getAttachmentPreview,
  rememberAttachmentPreview,
} from '../../src/attachment-preview-cache.js';
import { clearCostTracker, getSessionCost, recordCost } from '../../src/cost-tracker.js';
import { ComposerAttachmentBadge } from '../../src/components/ComposerAttachmentBadge.js';
import { ChatView } from '../../src/components/ChatView.js';
import { UsageFooter } from '../../src/components/UsageFooter.js';
import { SessionPane } from '../../src/components/SessionPane.js';
import { SubSessionWindow } from '../../src/components/SubSessionWindow.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';

function makeWs(serverId: string, externalRelayOrigin: string | null = null, explicitAccountUserId?: string | null): WsClient {
  return {
    connected: true,
    targetsServer: vi.fn((sid: string) => sid === serverId),
    getServerId: vi.fn(() => serverId),
    getExternalRelayOrigin: vi.fn(() => externalRelayOrigin),
    getExplicitAccountUserId: vi.fn(() => explicitAccountUserId),
    onMessage: vi.fn(() => () => {}),
    fsReadFile: vi.fn(() => 'req-1'),
    fsListDir: vi.fn(() => 'req-dir'),
    fsStat: vi.fn(() => 'req-stat'),
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    subscribeTerminal: vi.fn(),
    unsubscribeTerminal: vi.fn(),
    sendInput: vi.fn(),
    sendResize: vi.fn(),
  } as unknown as WsClient;
}

function makeCostEvent(eventId: string, costUsd: number, ts = 1000): TimelineEvent {
  return {
    eventId,
    sessionId: 'deck_cd_brain',
    ts,
    seq: ts,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'usage.update',
    payload: { inputTokens: 100, cacheTokens: 0, contextWindow: 200_000, costUsd, model: 'claude-sonnet-4' },
  };
}

describe('attachment-preview-cache and cost-tracker component scope wiring', () => {
  let blobCounter = 0;

  beforeEach(() => {
    blobCounter = 0;
    mockTimelineEvents.clear();
    localStorage.clear();
    sessionStorage.clear();
    clearAttachmentPreviewCache();
    clearCostTracker();
    configure('https://relay-primary.example');
    configureExpectedUserId('user-a');
    vi.clearAllMocks();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => `blob:https://relay-primary.example/preview-${++blobCounter}`),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    clearAttachmentPreviewCache();
    clearCostTracker();
    configure('');
    configureExpectedUserId(null);
  });

  it('isolates ComposerAttachmentBadge previews by (externalRelayOrigin, accountUserId, serverId, previewSessionName) and never forgets another scope', async () => {
    const fileA = new File(['a'], 'same.png', { type: 'image/png' });
    const fileB = new File(['b'], 'same.png', { type: 'image/png' });
    const fileExt = new File(['ext'], 'same.png', { type: 'image/png' });
    const sharedPath = '/tmp/uploads/same.png';

    const scopeA = { externalRelayOrigin: null, serverId: 'srv-a', sessionName: 'deck_cd_brain' };
    const scopeB = { externalRelayOrigin: null, serverId: 'srv-b', sessionName: 'deck_cd_brain' };
    const scopeExt = { externalRelayOrigin: 'https://relay-ext.example', serverId: 'srv-a', sessionName: 'deck_cd_brain' };

    rememberAttachmentPreview(sharedPath, fileA, scopeA);
    rememberAttachmentPreview(sharedPath, fileB, scopeB);
    rememberAttachmentPreview(sharedPath, fileExt, scopeExt);

    const urlA = getAttachmentPreview(sharedPath, scopeA)!;
    const urlB = getAttachmentPreview(sharedPath, scopeB)!;
    const urlExt = getAttachmentPreview(sharedPath, scopeExt)!;
    expect(new Set([urlA, urlB, urlExt]).size).toBe(3);

    // Mount non-share badge for Server A (uses previewSessionName without share sessionName prop)
    const viewA = render(
      <ComposerAttachmentBadge
        seq={1}
        name="same.png"
        path={sharedPath}
        attachmentId="att-a"
        serverId="srv-a"
        previewSessionName="deck_cd_brain"
        externalRelayOrigin={null}
        removing={false}
        onRemove={() => {}}
      />,
    );
    fireEvent.click(viewA.container.querySelector('.attachment-badge-main')!);
    const imgA = document.body.querySelector('img');
    expect(imgA?.getAttribute('src')).toBe(urlA);

    // Verify forgetAttachmentPreview error path on hover (re-use mock event or direct pointerover)
    viewA.unmount();

    const viewA2 = render(
      <ComposerAttachmentBadge
        seq={1}
        name="same.png"
        path={sharedPath}
        attachmentId="att-a"
        serverId="srv-a"
        previewSessionName="deck_cd_brain"
        externalRelayOrigin={null}
        removing={false}
        onRemove={() => {}}
      />,
    );
    await act(async () => {
      const badge = viewA2.container.querySelector('.attachment-badge')!;
      const type = 'onpointerenter' in badge ? 'pointerenter' : 'PointerEnter';
      const ev = new MouseEvent(type, { bubbles: false });
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
      badge.dispatchEvent(ev);
      await new Promise((r) => setTimeout(r, 180));
    });
    const hoverImgA = document.body.querySelector('.attachment-hover-preview img');
    expect(hoverImgA).not.toBeNull();
    expect(hoverImgA!.getAttribute('src')).toBe(urlA);
    fireEvent.error(hoverImgA!);
    expect(getAttachmentPreview(sharedPath, scopeA)).toBeUndefined();
    expect(getAttachmentPreview(sharedPath, scopeB)).toBe(urlB);
    expect(getAttachmentPreview(sharedPath, scopeExt)).toBe(urlExt);
    viewA2.unmount();

    // External relay badge with identical serverId='srv-a' & path reads strictly ext URL
    const viewExt = render(
      <ComposerAttachmentBadge
        seq={1}
        name="same.png"
        path={sharedPath}
        attachmentId="att-ext"
        serverId="srv-a"
        previewSessionName="deck_cd_brain"
        externalRelayOrigin="https://relay-ext.example"
        removing={false}
        onRemove={() => {}}
      />,
    );
    fireEvent.click(viewExt.container.querySelector('.attachment-badge-main')!);
    expect(document.body.querySelector('img')?.getAttribute('src')).toBe(urlExt);
  });

  it('isolates ChatView local image previews across servers and external relays for identical daemon paths', async () => {
    const sharedPath = '/tmp/uploads/diagram.png';
    rememberAttachmentPreview(sharedPath, new File(['a'], 'diagram.png', { type: 'image/png' }), {
      externalRelayOrigin: null,
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
    });
    rememberAttachmentPreview(sharedPath, new File(['b'], 'diagram.png', { type: 'image/png' }), {
      externalRelayOrigin: null,
      serverId: 'srv-b',
      sessionName: 'deck_cd_brain',
    });
    const urlA = getAttachmentPreview(sharedPath, { externalRelayOrigin: null, serverId: 'srv-a', sessionName: 'deck_cd_brain' })!;
    const urlB = getAttachmentPreview(sharedPath, { externalRelayOrigin: null, serverId: 'srv-b', sessionName: 'deck_cd_brain' })!;

    const msgEvents: TimelineEvent[] = [{
      eventId: 'ev-img-1',
      sessionId: 'deck_cd_brain',
      ts: 2000,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: {
        text: `#1:(${sharedPath}) Check`,
        attachments: [{ id: 'att-img-1', originalName: 'diagram.png', mime: 'image/png', size: 123, daemonPath: sharedPath }],
      },
    }];

    const renderA = render(
      <ChatView
        events={msgEvents}
        loading={false}
        sessionState="idle"
        sessionId="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin={null}
        ws={makeWs('srv-a', null)}
      />,
    );
    await waitFor(() => {
      const img = renderA.container.querySelector('.chat-local-image-preview-img');
      expect(img?.getAttribute('src')).toBe(urlA);
    });
    renderA.unmount();

    // Disconnected external relay with same serverId='srv-a' & no cached preview MUST NOT fall back to primary srv-a blob
    const renderExt = render(
      <ChatView
        events={msgEvents}
        loading={false}
        sessionState="idle"
        sessionId="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin="https://relay-ext.example"
        ws={null}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    const extSrcs = Array.from(renderExt.container.querySelectorAll('img')).map((el) => el.getAttribute('src'));
    expect(extSrcs).not.toContain(urlA);
    expect(extSrcs).not.toContain(urlB);
  });

  it('isolates UsageFooter cost display across servers, external relays, and explicit accounts (including memo updates)', () => {
    recordCost('deck_cd_brain', 1.25, { serverId: 'srv-a', externalRelayOrigin: null });
    recordCost('deck_cd_brain', 4.5, { serverId: 'srv-b', externalRelayOrigin: null });
    recordCost('deck_cd_brain', 9.9, { serverId: 'srv-a', externalRelayOrigin: 'https://relay-ext.example' });
    recordCost('deck_cd_brain', 2.75, { serverId: 'srv-a', externalRelayOrigin: null, accountUserId: 'user-b' });

    const usage = { inputTokens: 100, cacheTokens: 0, contextWindow: 200_000 };
    const { container, rerender } = render(
      <UsageFooter
        usage={usage}
        sessionName="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin={null}
        showCost={true}
      />,
    );
    expect(container.textContent).toContain('$1.25');
    expect(container.textContent).not.toContain('$4.50');

    rerender(
      <UsageFooter
        usage={usage}
        sessionName="deck_cd_brain"
        serverId="srv-b"
        externalRelayOrigin={null}
        showCost={true}
      />,
    );
    expect(container.textContent).toContain('$4.50');
    expect(container.textContent).not.toContain('$1.25');

    rerender(
      <UsageFooter
        usage={usage}
        sessionName="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin="https://relay-ext.example"
        showCost={true}
      />,
    );
    expect(container.textContent).toContain('$9.90');
    expect(container.textContent).not.toContain('$1.25');

    rerender(
      <UsageFooter
        usage={usage}
        sessionName="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin={null}
        accountUserId="user-b"
        showCost={true}
      />,
    );
    expect(container.textContent).toContain('$2.75');
    expect(container.textContent).not.toContain('$1.25');
  });

  it('records and displays isolated costs in SessionPane and SubSessionWindow even when ws is disconnected on external relay', async () => {
    const baseSession: SessionInfo = {
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
    };
    const wsA = makeWs('srv-a', null);
    const wsB = makeWs('srv-b', null);

    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-a', 1.5)]);
    mockTimelineEvents.set('primary|srv-b|deck_cd_brain', [makeCostEvent('c-b', 6.25)]);
    mockTimelineEvents.set('https://relay-ext.example|srv-a|deck_cd_brain', [makeCostEvent('c-ext', 8.75)]);

    const paneA = render(
      <SessionPane
        serverId="srv-a"
        externalRelayOrigin={null}
        session={baseSession}
        sessions={[baseSession]}
        subSessions={[]}
        ws={wsA}
        connected={true}
        isActive={true}
        viewMode="chat"
        quickData={{} as any}
        onFitFn={() => {}}
        onScrollBottomFn={() => {}}
        onFocusFn={() => {}}
        onChatScrollFn={() => {}}
        onInputRef={() => {}}
        onDiff={() => {}}
        onHistory={() => {}}
        onStopProject={() => {}}
        onRestart={() => {}}
        onRename={() => {}}
        onSettings={() => {}}
      />,
    );
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(1.5);
      expect(paneA.container.textContent).toContain('$1.50');
    });
    paneA.unmount();

    const paneBProps = {
      serverId: 'srv-b',
      externalRelayOrigin: null,
      session: baseSession,
      sessions: [baseSession],
      subSessions: [],
      ws: wsB,
      connected: true,
      isActive: true,
      viewMode: 'chat' as const,
      quickData: {} as any,
      onFitFn: () => {},
      onScrollBottomFn: () => {},
      onFocusFn: () => {},
      onChatScrollFn: () => {},
      onInputRef: () => {},
      onDiff: () => {},
      onHistory: () => {},
      onStopProject: () => {},
      onRestart: () => {},
      onRename: () => {},
      onSettings: () => {},
    };
    const paneB = render(<SessionPane {...paneBProps} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-b', externalRelayOrigin: null })).toBe(6.25);
    });
    paneB.rerender(<SessionPane {...paneBProps} session={{ ...baseSession, state: 'running' }} />);
    await waitFor(() => {
      expect(paneB.container.textContent).toContain('$6.25');
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(1.5);
    });
    paneB.unmount();

    const sub: SubSession = {
      id: 'sub-ext',
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
      type: 'claude-code',
      runtimeType: 'process',
      label: 'Ext Sub',
      state: 'idle',
      createdAt: 1,
      updatedAt: 1,
    } as SubSession;
    const subProps = {
      sub,
      ws: null,
      connected: false,
      active: true,
      visible: true,
      serverId: 'srv-a',
      externalRelayOrigin: 'https://relay-ext.example',
      onClose: () => {},
      onMinimize: () => {},
      onViewModeChange: () => {},
      onDiff: () => {},
      onHistory: () => {},
      onRestart: () => {},
      onRename: () => {},
      onSettings: () => {},
      onFocus: () => {},
      onChatScrollFn: () => {},
      onInputRef: () => {},
      sessions: [baseSession],
      subSessions: [sub],
    };
    const subView = render(<SubSessionWindow {...subProps} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: 'https://relay-ext.example' })).toBe(8.75);
    });
    subView.rerender(<SubSessionWindow {...subProps} sub={{ ...sub, state: 'running' }} />);
    await waitFor(() => {
      expect(subView.container.textContent).toContain('$8.75');
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(1.5);
    });
  });
});
