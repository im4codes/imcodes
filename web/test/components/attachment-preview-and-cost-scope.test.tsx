/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { SessionInfo } from '../../src/types.js';
import type { TimelineEvent, WsClient } from '../../src/ws-client.js';

const mockBuildAttachmentDownloadUrl = vi.fn(async () => 'https://download.example/file.png');
const mockDeleteAttachment = vi.fn(async () => undefined);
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
    deleteAttachment: (...args: unknown[]) => mockDeleteAttachment(...(args as [])),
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
  forgetAttachmentPreview,
  getAttachmentPreview,
  getAttachmentPreviewScopeKey,
  rememberAttachmentPreview,
} from '../../src/attachment-preview-cache.js';
import {
  clearCostTracker,
  getMonthlyCost,
  getSessionCost,
  getWeeklyCost,
  recordCost,
} from '../../src/cost-tracker.js';
import {
  buildTargetAccountKey,
  resolveStickyTargetAccountUserId,
  resolveWsCacheAccountUserId,
  type StickyTargetAccountEntry,
} from '../../src/stores/auth-scope.js';
import { ComposerAttachmentBadge } from '../../src/components/ComposerAttachmentBadge.js';
import { ChatView } from '../../src/components/ChatView.js';
import { UsageFooter } from '../../src/components/UsageFooter.js';
import { SessionPane } from '../../src/components/SessionPane.js';
import { SessionControls } from '../../src/components/SessionControls.js';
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
    expect(container.textContent).toContain('$1.25 · wk $1.25 · mo $1.25');
    expect(container.textContent).not.toContain('$4.50');
    expect(container.textContent).not.toContain('$5.75');

    rerender(
      <UsageFooter
        usage={usage}
        sessionName="deck_cd_brain"
        serverId="srv-b"
        externalRelayOrigin={null}
        showCost={true}
      />,
    );
    expect(container.textContent).toContain('$4.50 · wk $4.50 · mo $4.50');
    expect(container.textContent).not.toContain('$1.25');
    expect(container.textContent).not.toContain('$5.75');

    rerender(
      <UsageFooter
        usage={usage}
        sessionName="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin="https://relay-ext.example"
        showCost={true}
      />,
    );
    expect(container.textContent).toContain('$9.90 · wk $9.90 · mo $9.90');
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
    expect(container.textContent).toContain('$2.75 · wk $2.75 · mo $2.75');
    expect(container.textContent).not.toContain('$1.25');

    // Legacy entry with no serverId must be excluded from server-scoped weekly/monthly totals,
    // while unscoped (account-wide) queries keep summing every entry in the account ledger.
    recordCost('legacy-sess', 3.0);
    expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.25, 6);
    expect(getMonthlyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.25, 6);
    expect(getWeeklyCost({ serverId: 'srv-b', externalRelayOrigin: null })).toBeCloseTo(4.5, 6);
    expect(getMonthlyCost({ serverId: 'srv-b', externalRelayOrigin: null })).toBeCloseTo(4.5, 6);
    expect(getWeeklyCost()).toBeCloseTo(8.75, 6);
    expect(getMonthlyCost()).toBeCloseTo(8.75, 6);
  });

  it('resets ComposerAttachmentBadge preview immediately on same-instance relay switch and ignores stale async download URLs', async () => {
    const sharedPath = '/tmp/uploads/switched.png';
    const primaryScope = { externalRelayOrigin: null, serverId: 'srv-a', sessionName: 'deck_cd_brain' };
    const extScope = { externalRelayOrigin: 'https://relay-ext.example', serverId: 'srv-a', sessionName: 'deck_cd_brain' };

    rememberAttachmentPreview(sharedPath, new File(['p'], 'switched.png', { type: 'image/png' }), primaryScope);
    rememberAttachmentPreview(sharedPath, new File(['e'], 'switched.png', { type: 'image/png' }), extScope);
    const urlPrimary = getAttachmentPreview(sharedPath, primaryScope)!;
    const urlExt = getAttachmentPreview(sharedPath, extScope)!;
    expect(urlPrimary).not.toBe(urlExt);

    // Same component instance & same path switches from primary relay to external relay
    const badgeView = render(
      <ComposerAttachmentBadge
        seq={1}
        name="switched.png"
        path={sharedPath}
        attachmentId="att-p"
        serverId="srv-a"
        previewSessionName="deck_cd_brain"
        externalRelayOrigin={null}
        removing={false}
        onRemove={() => {}}
      />,
    );
    fireEvent.click(badgeView.container.querySelector('.attachment-badge-main')!);
    expect(document.body.querySelector('img')?.getAttribute('src')).toBe(urlPrimary);

    badgeView.rerender(
      <ComposerAttachmentBadge
        seq={1}
        name="switched.png"
        path={sharedPath}
        attachmentId="att-e"
        serverId="srv-a"
        previewSessionName="deck_cd_brain"
        externalRelayOrigin="https://relay-ext.example"
        removing={false}
        onRemove={() => {}}
      />,
    );
    // Lightbox closes on target switch and reopening shows strictly the external preview
    expect(document.body.querySelector('img')).toBeNull();
    fireEvent.click(badgeView.container.querySelector('.attachment-badge-main')!);
    expect(document.body.querySelector('img')?.getAttribute('src')).toBe(urlExt);
    badgeView.unmount();

    // Delayed async download URL from primary target MUST NOT overwrite external target after switch
    let resolveStale!: (url: string) => void;
    mockBuildAttachmentDownloadUrl.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveStale = resolve; }),
    );
    const uncachedPath = '/tmp/uploads/delayed.png';
    rememberAttachmentPreview(uncachedPath, new File(['ext-only'], 'delayed.png', { type: 'image/png' }), extScope);
    const delayedExtUrl = getAttachmentPreview(uncachedPath, extScope)!;

    const delayedView = render(
      <ComposerAttachmentBadge
        seq={2}
        name="delayed.png"
        path={uncachedPath}
        attachmentId="att-delayed"
        serverId="srv-a"
        previewSessionName="deck_cd_brain"
        externalRelayOrigin={null}
        removing={false}
        onRemove={() => {}}
      />,
    );
    await act(async () => {
      const badge = delayedView.container.querySelector('.attachment-badge')!;
      const type = 'onpointerenter' in badge ? 'pointerenter' : 'PointerEnter';
      const ev = new MouseEvent(type, { bubbles: false });
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
      badge.dispatchEvent(ev);
      await new Promise((r) => setTimeout(r, 180));
    });
    expect(mockBuildAttachmentDownloadUrl).toHaveBeenCalledTimes(1);

    delayedView.rerender(
      <ComposerAttachmentBadge
        seq={2}
        name="delayed.png"
        path={uncachedPath}
        attachmentId="att-delayed-ext"
        serverId="srv-a"
        previewSessionName="deck_cd_brain"
        externalRelayOrigin="https://relay-ext.example"
        removing={false}
        onRemove={() => {}}
      />,
    );
    await act(async () => {
      resolveStale('https://stale-primary.example/wrong.png');
      await Promise.resolve();
    });
    fireEvent.click(delayedView.container.querySelector('.attachment-badge-main')!);
    expect(document.body.querySelector('img')?.getAttribute('src')).toBe(delayedExtUrl);
    expect(document.body.querySelector('img')?.getAttribute('src')).not.toBe('https://stale-primary.example/wrong.png');
  });

  it('switches ChatView local image previews on same-instance relay change and issues zero fsReadFile calls for mismatched WS', async () => {
    const sharedPath = '/tmp/uploads/same-instance.png';
    rememberAttachmentPreview(sharedPath, new File(['p'], 'same-instance.png', { type: 'image/png' }), {
      externalRelayOrigin: null,
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
    });
    rememberAttachmentPreview(sharedPath, new File(['e'], 'same-instance.png', { type: 'image/png' }), {
      externalRelayOrigin: 'https://relay-ext.example',
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
    });
    const urlPrimary = getAttachmentPreview(sharedPath, { externalRelayOrigin: null, serverId: 'srv-a', sessionName: 'deck_cd_brain' })!;
    const urlExt = getAttachmentPreview(sharedPath, { externalRelayOrigin: 'https://relay-ext.example', serverId: 'srv-a', sessionName: 'deck_cd_brain' })!;

    const msgEvents: TimelineEvent[] = [{
      eventId: 'ev-switch-1',
      sessionId: 'deck_cd_brain',
      ts: 3000,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: {
        text: `#1:(${sharedPath}) Compare`,
        attachments: [{ id: 'att-sw-1', originalName: 'same-instance.png', mime: 'image/png', size: 123, daemonPath: sharedPath }],
      },
    }];
    const wsPrimary = makeWs('srv-a', null, null);
    const wsExt = makeWs('srv-a', 'https://relay-ext.example', null);

    const view = render(
      <ChatView
        events={msgEvents}
        loading={false}
        sessionState="idle"
        sessionId="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin={null}
        ws={wsPrimary}
      />,
    );
    await waitFor(() => {
      expect(view.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe(urlPrimary);
    });

    // Rerender SAME ChatView instance switching to external relay with matching external WS
    view.rerender(
      <ChatView
        events={msgEvents}
        loading={false}
        sessionState="idle"
        sessionId="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin="https://relay-ext.example"
        ws={wsExt}
      />,
    );
    await waitFor(() => {
      expect(view.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe(urlExt);
    });
    view.unmount();

    // Uncached path with mismatched wrong-server WS MUST trigger zero fsReadFile calls
    const uncachedPath = '/tmp/uploads/uncached-wrong-ws.png';
    const uncachedEvents: TimelineEvent[] = [{
      eventId: 'ev-wrong-ws-1',
      sessionId: 'deck_cd_brain',
      ts: 4000,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: {
        text: `#1:(${uncachedPath}) Inspect`,
        attachments: [{ id: 'att-w-1', originalName: 'uncached-wrong-ws.png', mime: 'image/png', size: 123, daemonPath: uncachedPath }],
      },
    }];
    const wsWrong = makeWs('srv-b', null, null);
    const wrongView = render(
      <ChatView
        events={uncachedEvents}
        loading={false}
        sessionState="idle"
        sessionId="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin="https://relay-ext.example"
        ws={wsWrong}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    expect(wsWrong.fsReadFile).not.toHaveBeenCalled();
    expect(Array.from(wrongView.container.querySelectorAll('img')).map((el) => el.getAttribute('src'))).not.toContain(urlPrimary);
    wrongView.unmount();

    // Sanity positive path: matching external WS DOES call fsReadFile for the uncached path
    const wsExtUncached = makeWs('srv-a', 'https://relay-ext.example', null);
    render(
      <ChatView
        events={uncachedEvents}
        loading={false}
        sessionState="idle"
        sessionId="deck_cd_brain"
        serverId="srv-a"
        externalRelayOrigin="https://relay-ext.example"
        ws={wsExtUncached}
      />,
    );
    await waitFor(() => {
      expect(wsExtUncached.fsReadFile).toHaveBeenCalled();
    });
  });

  it('normalizes primary explicitAccountUserId null with absent WS, preserves companion account on disconnect, and rejects wrong WS when only sub.serverId is set', async () => {
    const wsPrimaryNull = makeWs('srv-a', null, null);
    expect(resolveWsCacheAccountUserId(wsPrimaryNull)).toBeUndefined();
    expect(resolveWsCacheAccountUserId(null)).toBeUndefined();

    const sharedPath = '/tmp/uploads/primary-reconnect.png';
    const keyWithNullWs = getAttachmentPreviewScopeKey(sharedPath, {
      externalRelayOrigin: null,
      accountUserId: resolveWsCacheAccountUserId(wsPrimaryNull),
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
    });
    const keyWithoutWs = getAttachmentPreviewScopeKey(sharedPath, {
      externalRelayOrigin: null,
      accountUserId: resolveWsCacheAccountUserId(null),
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
    });
    expect(keyWithNullWs).toBe(keyWithoutWs);

    // SessionPane primary null -> disconnected -> reconnected null must record cost ONCE
    const baseSession: SessionInfo = {
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
    };
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-primary-1', 1.5)]);
    const paneBaseProps = {
      serverId: 'srv-a',
      externalRelayOrigin: null as string | null,
      session: baseSession,
      sessions: [baseSession],
      subSessions: [],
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
    const pane = render(<SessionPane {...paneBaseProps} ws={wsPrimaryNull} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(1.5);
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
    });
    pane.rerender(<SessionPane {...paneBaseProps} ws={null} connected={false} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(1.5);
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
    });
    pane.rerender(<SessionPane {...paneBaseProps} ws={makeWs('srv-a', null, null)} connected={true} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(1.5);
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
      expect(pane.container.textContent).toContain('$1.50 · wk $1.50 · mo $1.50');
    });
    pane.unmount();

    // Companion account disconnect retains companion account identity & never leaks into primary
    clearCostTracker();
    const wsCompanion = makeWs('srv-a', null, 'user-b');
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-comp-1', 2.25)]);
    const compPane = render(<SessionPane {...paneBaseProps} ws={wsCompanion} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null, accountUserId: 'user-b' })).toBe(2.25);
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(0);
    });
    compPane.rerender(<SessionPane {...paneBaseProps} ws={null} connected={false} />);
    await waitFor(() => {
      expect(compPane.container.textContent).toContain('$2.25 · wk $2.25 · mo $2.25');
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null, accountUserId: 'user-b' })).toBeCloseTo(2.25, 6);
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(0);
    });
    compPane.unmount();

    // SubSessionWindow with only sub.serverId (serverId prop undefined) & wrong-server WS must skip recordCost
    clearCostTracker();
    const sub: SubSession = {
      id: 'sub-only-serverid',
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
      type: 'claude-code',
      runtimeType: 'process',
      label: 'Sub A',
      state: 'idle',
      createdAt: 1,
      updatedAt: 1,
    } as SubSession;
    // SubSessionWindow calls useTimeline(sub.sessionName, ws, serverId, ...); keep the event
    // present even when the serverId prop is omitted so the wrong-server WS guard is exercised non-vacuously.
    mockTimelineEvents.set('primary||deck_cd_brain', [makeCostEvent('c-sub-1', 3.25)]);
    const subProps = {
      sub,
      connected: true,
      active: true,
      visible: true,
      serverId: undefined,
      externalRelayOrigin: null as string | null,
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
    const subView = render(<SubSessionWindow {...subProps} ws={makeWs('srv-b', null, 'user-b')} />);
    await act(async () => { await Promise.resolve(); });
    expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(0);
    expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null, accountUserId: 'user-b' })).toBe(0);
    expect(getSessionCost('deck_cd_brain', { serverId: 'srv-b', externalRelayOrigin: null, accountUserId: 'user-b' })).toBe(0);

    subView.rerender(<SubSessionWindow {...subProps} ws={makeWs('srv-a', null, null)} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBe(3.25);
    });
    subView.rerender(<SubSessionWindow {...subProps} ws={makeWs('srv-a', null, null)} sub={{ ...sub, state: 'running' }} />);
    await waitFor(() => {
      expect(subView.container.textContent).toContain('$3.25 · wk $3.25 · mo $3.25');
    });
  });

  it('retains companion account across disconnect and mismatched WS in real SessionControls without touching primary preview, and hides preview when unresolved', async () => {
    const sharedPath = '/tmp/same.png';
    const primaryScope = { externalRelayOrigin: null, serverId: 'srv-a', sessionName: 'deck_cd_brain' };
    const companionScope = { externalRelayOrigin: null, accountUserId: 'acct-srv-a', serverId: 'srv-a', sessionName: 'deck_cd_brain' };

    rememberAttachmentPreview(sharedPath, new File(['primary'], 'same.png', { type: 'image/png' }), primaryScope);
    rememberAttachmentPreview(sharedPath, new File(['companion'], 'same.png', { type: 'image/png' }), companionScope);
    const urlPrimary = getAttachmentPreview(sharedPath, primaryScope)!;
    const urlCompanion = getAttachmentPreview(sharedPath, companionScope)!;
    expect(urlPrimary).not.toBe(urlCompanion);

    sessionStorage.setItem(
      'rcc_draft_attachments_srv-a:session:deck_cd_brain',
      JSON.stringify([{ path: sharedPath, name: 'same.png', seq: 1, id: 'att-comp', serverId: 'srv-a' }]),
    );

    const activeSession: SessionInfo = {
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
      projectDir: '/work/cd',
    };
    const quickData = {
      data: { history: [], commands: [], phrases: [] },
      loaded: true,
      loading: false,
      history: [],
      commands: [],
      phrases: [],
      reload: vi.fn(),
      recordHistory: vi.fn(),
      addCommand: vi.fn(),
      updateCommand: vi.fn(),
      removeCommand: vi.fn(),
      addPhrase: vi.fn(),
      removePhrase: vi.fn(),
      clearHistory: vi.fn(),
      removeHistoryEntry: vi.fn(),
    } as any;
    const makeControlsWs = (sid: string, acct: string | null) => ({
      ...makeWs(sid, null, acct),
      sendSessionMessage: vi.fn(() => true),
      sendSessionCommandUrgent: vi.fn(),
      onSessionMessage: vi.fn(() => () => {}),
      onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
      getDaemonCapabilitySnapshot: vi.fn(() => null),
      isDaemonCapabilityStale: vi.fn(() => false),
    } as unknown as WsClient);

    const baseProps = {
      activeSession,
      inputRef: { current: null },
      quickData,
      onDiff: () => {},
      onHistory: () => {},
      onStopProject: () => {},
      onRestart: () => {},
      onRename: () => {},
      onSettings: () => {},
      serverId: 'srv-a',
      externalRelayOrigin: null as string | null,
    };

    const view = render(<SessionControls {...baseProps} ws={makeControlsWs('srv-a', 'acct-srv-a')} connected={true} />);
    await waitFor(() => {
      expect(view.container.querySelector('.attachment-badge-main')).not.toBeNull();
    });
    fireEvent.click(view.container.querySelector('.attachment-badge-main')!);
    expect(document.body.querySelector('img')?.getAttribute('src')).toBe(urlCompanion);

    // Disconnect: MUST keep companion preview (NOT fall back to primary urlPrimary)
    view.rerender(<SessionControls {...baseProps} ws={null} connected={false} />);
    fireEvent.click(view.container.querySelector('.attachment-badge-main')!);
    expect(document.body.querySelector('img')?.getAttribute('src')).toBe(urlCompanion);

    // Non-null mismatched wrong-server WS: MUST still keep verified companion preview
    view.rerender(<SessionControls {...baseProps} ws={makeControlsWs('srv-b', 'acct-srv-b')} connected={true} />);
    fireEvent.click(view.container.querySelector('.attachment-badge-main')!);
    expect(document.body.querySelector('img')?.getAttribute('src')).toBe(urlCompanion);

    // Removing while mismatched forgets ONLY companion preview; primary stays untouched
    const removeBtn = view.container.querySelector('.attachment-badge-remove') as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();
    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(getAttachmentPreview(sharedPath, companionScope)).toBeUndefined();
    });
    expect(getAttachmentPreview(sharedPath, primaryScope)).toBe(urlPrimary);
    view.unmount();

    // Unresolved cold-start mismatched WS (no prior verified match for srv-a): MUST NOT read primary preview
    sessionStorage.setItem(
      'rcc_draft_attachments_srv-a:session:deck_cd_brain',
      JSON.stringify([{ path: sharedPath, name: 'same.png', seq: 1, id: 'att-unres', serverId: 'srv-a' }]),
    );
    const unresolvedView = render(<SessionControls {...baseProps} ws={makeControlsWs('srv-b', 'acct-srv-b')} connected={true} />);
    await waitFor(() => {
      expect(unresolvedView.container.querySelector('.attachment-badge')).not.toBeNull();
    });
    expect(unresolvedView.container.querySelector('.attachment-badge-main')).toBeNull();
    expect(document.body.querySelector('img')).toBeNull();
    unresolvedView.unmount();

    // Auth epoch change invalidates sticky companion slot so old companion account never leaks across accounts
    const stickyRef: { current: StickyTargetAccountEntry | null } = { current: null };
    const keyA = buildTargetAccountKey(null, 'srv-a', 'deck_cd_brain');
    expect(resolveStickyTargetAccountUserId(stickyRef, { targetKey: keyA, ws: makeControlsWs('srv-a', 'acct-srv-a'), matchedWs: makeControlsWs('srv-a', 'acct-srv-a') })).toEqual({
      accountUserId: 'acct-srv-a',
      resolved: true,
    });
    configureExpectedUserId('user-c');
    expect(resolveStickyTargetAccountUserId(stickyRef, { targetKey: keyA, ws: null, matchedWs: null })).toEqual({
      accountUserId: undefined,
      resolved: true,
    });
    expect(stickyRef.current).toBeNull();
    // Cleanup helper reference sanity
    forgetAttachmentPreview(sharedPath, undefined, primaryScope);
  });

  it('keeps companion cost display on non-null mismatched WS, hides cost when identity is unresolved, and never double-counts equal cumulative totals across A->B->A or eventId changes', async () => {
    const baseSession: SessionInfo = {
      name: 'deck_cd_brain',
      project: 'cd',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
    };
    const paneCommon = {
      externalRelayOrigin: null as string | null,
      session: baseSession,
      sessions: [baseSession],
      subSessions: [],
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

    // Pre-seed primary srv-a ($1.50) and companion user-b srv-a ($2.25)
    recordCost('deck_cd_brain', 1.5, { serverId: 'srv-a', externalRelayOrigin: null });
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-comp-x', 2.25)]);

    const compPane = render(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, 'user-b')} connected={true} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null, accountUserId: 'user-b' })).toBe(2.25);
    });
    compPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, 'user-b')} connected={true} session={{ ...baseSession, state: 'running' }} />);
    await waitFor(() => {
      expect(compPane.container.textContent).toContain('$2.25 · wk $2.25 · mo $2.25');
    });

    // Switch ONLY ws to non-null wrong-server ws(srv-b): MUST keep $2.25 and MUST NOT show primary $1.50
    compPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-b', null, 'acct-srv-b')} connected={true} session={{ ...baseSession, state: 'idle' }} />);
    await act(async () => { await Promise.resolve(); });
    expect(compPane.container.textContent).toContain('$2.25 · wk $2.25 · mo $2.25');
    expect(compPane.container.textContent).not.toContain('$1.50');
    expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
    expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null, accountUserId: 'user-b' })).toBeCloseTo(2.25, 6);
    expect(getWeeklyCost({ serverId: 'srv-b', externalRelayOrigin: null, accountUserId: 'acct-srv-b' })).toBe(0);
    compPane.unmount();

    // Cold-start mismatched WS (never verified srv-a): MUST hide cost rather than displaying primary $1.50
    const unresPane = render(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-b', null, 'acct-srv-b')} connected={true} />);
    await act(async () => { await Promise.resolve(); });
    expect(unresPane.container.querySelector('.session-usage-cost')).toBeNull();
    expect(unresPane.container.textContent).not.toContain('$1.50');
    unresPane.unmount();

    // SubSessionWindow companion mismatch check
    const sub: SubSession = {
      id: 'sub-comp-mismatch',
      serverId: 'srv-a',
      sessionName: 'deck_cd_brain',
      type: 'claude-code',
      runtimeType: 'process',
      label: 'Sub Comp',
      state: 'idle',
      createdAt: 1,
      updatedAt: 1,
    } as SubSession;
    const subBaseProps = {
      sub,
      connected: true,
      active: true,
      visible: true,
      serverId: 'srv-a',
      externalRelayOrigin: null as string | null,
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
    const subView = render(<SubSessionWindow {...subBaseProps} ws={makeWs('srv-a', null, 'user-b')} />);
    await waitFor(() => {
      expect(subView.container.textContent).toContain('$2.25 · wk $2.25 · mo $2.25');
    });
    subView.rerender(<SubSessionWindow {...subBaseProps} ws={makeWs('srv-b', null, 'acct-srv-b')} />);
    await act(async () => { await Promise.resolve(); });
    expect(subView.container.textContent).toContain('$2.25 · wk $2.25 · mo $2.25');
    expect(subView.container.textContent).not.toContain('$1.50');
    subView.unmount();

    // A -> B -> A equal cumulative replay, new eventId equal replay, cumulative growth, and new-run drop
    clearCostTracker();
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-primary-1', 1.5, 1000)]);
    mockTimelineEvents.set('primary|srv-b|deck_cd_brain', [makeCostEvent('c-b-1', 6.0, 1001)]);

    const switchPane = render(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, null)} connected={true} />);
    await waitFor(() => {
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
    });
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-b" ws={makeWs('srv-b', null, null)} connected={true} />);
    await waitFor(() => {
      expect(getWeeklyCost({ serverId: 'srv-b', externalRelayOrigin: null })).toBeCloseTo(6.0, 6);
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
    });
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, null)} connected={true} />);
    await waitFor(() => {
      expect(switchPane.container.textContent).toContain('$1.50 · wk $1.50 · mo $1.50');
    });
    expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
    expect(getMonthlyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);

    // Same cumulative $1.50 with a DIFFERENT eventId MUST still add zero delta
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-primary-2', 1.5, 1002)]);
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, null)} connected={true} session={{ ...baseSession, state: 'running' }} />);
    await act(async () => { await Promise.resolve(); });
    expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);
    expect(getMonthlyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(1.5, 6);

    // Cumulative growth ($1.50 -> $2.25) adds ONLY the $0.75 delta
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-primary-3', 2.25, 1003)]);
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, null)} connected={true} session={{ ...baseSession, state: 'idle' }} />);
    await waitFor(() => {
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(2.25, 6);
      expect(getMonthlyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(2.25, 6);
    });

    // Genuine new run drop ($2.25 -> $0.40) via real SessionPane resets baseline to $0.40;
    // switching A -> B -> A replays $0.40 with zero delta, and growing to $0.75 adds only $0.35.
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-new-run-1', 0.4, 2000)]);
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, null)} connected={true} session={{ ...baseSession, state: 'running' }} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(0.4, 6);
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(2.65, 6);
      expect(getMonthlyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(2.65, 6);
    });

    // Switch A -> B -> A with the same new-run event ($0.40): wk/mo stay $2.65, B stays $6.00
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-b" ws={makeWs('srv-b', null, null)} connected={true} />);
    await waitFor(() => {
      expect(getWeeklyCost({ serverId: 'srv-b', externalRelayOrigin: null })).toBeCloseTo(6.0, 6);
    });
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, null)} connected={true} />);
    await act(async () => { await Promise.resolve(); });
    expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(0.4, 6);
    expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(2.65, 6);
    expect(getMonthlyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(2.65, 6);
    expect(getWeeklyCost({ serverId: 'srv-b', externalRelayOrigin: null })).toBeCloseTo(6.0, 6);

    // Growing new run ($0.40 -> $0.75) adds only the $0.35 delta -> wk/mo $3.00, B unchanged
    mockTimelineEvents.set('primary|srv-a|deck_cd_brain', [makeCostEvent('c-new-run-2', 0.75, 2001)]);
    switchPane.rerender(<SessionPane {...paneCommon} serverId="srv-a" ws={makeWs('srv-a', null, null)} connected={true} session={{ ...baseSession, state: 'idle' }} />);
    await waitFor(() => {
      expect(getSessionCost('deck_cd_brain', { serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(0.75, 6);
      expect(getWeeklyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(3.0, 6);
      expect(getMonthlyCost({ serverId: 'srv-a', externalRelayOrigin: null })).toBeCloseTo(3.0, 6);
      expect(getWeeklyCost({ serverId: 'srv-b', externalRelayOrigin: null })).toBeCloseTo(6.0, 6);
    });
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

  it('skips hidden SessionPane prewarmMount on constrained mobile runtimes while keeping desktop prewarmMount', () => {
    const baseSession: SessionInfo = {
      name: 'deck_prewarm_brain',
      project: 'prewarm',
      role: 'brain',
      agentType: 'claude-code-sdk',
      state: 'idle',
    };
    const commonProps = {
      serverId: 'srv-a',
      externalRelayOrigin: null as string | null,
      ws: null,
      session: baseSession,
      sessions: [baseSession],
      subSessions: [],
      connected: true,
      isActive: false,
      keepAlive: true,
      prewarmMount: true,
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
    const prevAttr = document.documentElement.getAttribute('data-native-platform');
    try {
      document.documentElement.setAttribute('data-native-platform', 'ios');
      const mobileView = render(<SessionPane {...commonProps} />);
      expect(mobileView.container.querySelector('.chat-view')).toBeNull();
      mobileView.unmount();

      document.documentElement.removeAttribute('data-native-platform');
      const desktopView = render(<SessionPane {...commonProps} />);
      expect(desktopView.container.querySelector('.chat-view')).not.toBeNull();
      desktopView.unmount();
    } finally {
      if (prevAttr === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevAttr);
    }
  });
});
